const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { uploadToR2 } = require('./s3_uploader');
const { logger } = require('./utils');

const VALID_PROMPT_VIDEO_DURATIONS = [8, 16, 24, 32, 40, 48];
const MAX_SEGMENT_PROMPT_CHARS = 2800;

const PROMPT_VIDEO_TIER_MAX_DURATION = {
  free: 8,
  hocvien: 8,
  basic_69k: 8,
  standard_99k: 8,
  premium_169k: 16,
  premium_199k: 16,
  pro_299k: 48,
  vip_399k: 48,
  master_499k: 48,
  drama_500k: 48,
  pro_499k: 48,
  master_899k: 48,
  ultra_999k: 48,
  admin: 48
};

function normalizePromptVideoDuration(rawSec) {
  const val = parseInt(rawSec, 10);
  if (Number.isNaN(val) || val <= 8) return 8;
  if (VALID_PROMPT_VIDEO_DURATIONS.includes(val)) return val;
  const clamped = Math.max(8, Math.min(48, Math.round(val / 8) * 8));
  return VALID_PROMPT_VIDEO_DURATIONS.includes(clamped) ? clamped : 8;
}

function getMaxPromptVideoDuration(tier, isAdmin = false) {
  if (isAdmin) return 48;
  return PROMPT_VIDEO_TIER_MAX_DURATION[String(tier || 'free').trim()] || 8;
}

function requiredPackageLabelForDuration(durationSec) {
  if (durationSec <= 16) return 'Gói Premium 199k/tháng trở lên';
  return 'Gói Pro 299k/tháng trở lên';
}

function trimPrompt(str, maxChars = MAX_SEGMENT_PROMPT_CHARS) {
  const s = String(str || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  const cut = s.slice(0, maxChars);
  const lastBreak = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
  return (lastBreak > maxChars * 0.6 ? cut.slice(0, lastBreak) : cut).trim();
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('Empty AI response');
  try {
    return JSON.parse(text);
  } catch (_) {}
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return JSON.parse(fenced[1].trim());
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) return JSON.parse(text.slice(start, end + 1));
  throw new Error(`AI did not return valid JSON: ${text.slice(0, 240)}`);
}

function buildFallbackSegments({ userPrompt, numSegments, aspectRatio, hasStartImage, hasEndImage }) {
  const base = trimPrompt(userPrompt, 1600);
  const orient =
    aspectRatio === '9:16' ? 'vertical 9:16' : aspectRatio === '16:9' ? 'horizontal 16:9' : 'square 1:1';
  const segments = [];
  for (let idx = 0; idx < numSegments; idx++) {
    const seq = idx + 1;
    let stage = '';
    if (seq === 1) {
      stage = hasStartImage
        ? 'Opening segment (0s-8s): Start seamlessly from the attached opening image and establish the subject, setting, lighting, and initial motion.'
        : 'Opening segment (0s-8s): Establish the main subject, setting, atmosphere, and opening action smoothly.';
    } else if (seq === numSegments) {
      stage = hasEndImage
        ? `Final closing segment (${(seq - 1) * 8}s-${seq * 8}s): Continue seamlessly from the exact ending frame of the previous segment with identical character appearance, outfit, environment, and lighting, smoothly transitioning to arrive naturally at the attached ending frame.`
        : `Final closing segment (${(seq - 1) * 8}s-${seq * 8}s): Continue seamlessly from the exact ending frame of the previous segment with identical character appearance, outfit, environment, and lighting, bringing the scene to a smooth, satisfying conclusion.`;
    } else {
      stage =
        `Continuous middle segment ${seq}/${numSegments} (${(seq - 1) * 8}s-${seq * 8}s): ` +
        'Continue directly from the exact ending frame, character pose, outfit, environment, and lighting of the previous segment; ' +
        'advance the motion and story smoothly with natural cinematic flow and zero abrupt jumps.';
    }
    const seqStr = String(seq).padStart(3, '0');
    segments.push(
      trimPrompt(
        `${seqStr}. Continuous 8-second ${orient} video clip (Part ${seq} of ${numSegments}). ${stage} ` +
          `Core concept & visual direction: ${base}. ` +
          'Maintain 100% consistent subject identity, outfit, background, lighting, and art style across segments. ' +
          'Single unified full-bleed continuous shot, no split screen, no camera cuts, no text overlay, no watermark.'
      )
    );
  }
  return segments;
}

async function splitPromptInto8sSegments({
  userPrompt,
  totalSec,
  aspectRatio = '9:16',
  hasStartImage = false,
  hasEndImage = false
}) {
  const cleanPrompt = String(userPrompt || '').trim();
  const dur = normalizePromptVideoDuration(totalSec);
  const numSegments = Math.floor(dur / 8);
  if (numSegments <= 1) return [cleanPrompt];

  const orient =
    aspectRatio === '9:16' ? 'vertical 9:16' : aspectRatio === '16:9' ? 'horizontal 16:9' : 'square 1:1';
  const hasVietnamese = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(cleanPrompt);

  const systemPrompt =
    'Bạn là biên kịch điện ảnh chuyên viết kịch bản văn bản phân cảnh (text storyboard JSON) cho phim ngắn nhiều phân đoạn 8 giây. ' +
    'Bạn CHỈ viết văn bản mô tả kịch bản ở định dạng JSON thuần túy (KHÔNG tạo file video, ảnh hay GIF). ' +
    'Tuân thủ chính xác schema JSON được yêu cầu, không viết thêm lời giải thích hay markdown.';

  const startNote = hasStartImage
    ? '- Phân cảnh 1 mở đầu trực tiếp từ bức ảnh khởi đầu mà người dùng cung cấp (giữ nguyên 100% nhân vật, trang phục, bối cảnh).'
    : '- Phân cảnh 1 thiết lập rõ ràng ngoại hình nhân vật, trang phục, bối cảnh, ánh sáng và phong cách hình ảnh để toàn bộ các phân cảnh sau giữ đồng nhất 100%.';

  const endNote = hasEndImage
    ? `- Phân cảnh ${numSegments} chuyển tiếp mượt mà tiến tới khung hình kết thúc mà người dùng cung cấp.`
    : `- Phân cảnh ${numSegments} khép lại trọn vẹn mạch diễn biến của kịch bản ${dur} giây.`;

  const langNote = hasVietnamese
    ? '- Phần mô tả hình ảnh, góc máy, chuyển động trong trường `prompt` viết bằng TIẾNG ANH điện ảnh sắc nét. ' +
      'Nếu ý tưởng gốc của người dùng có lời thoại, dẫn chuyện hoặc nhân vật nói tiếng Việt, hãy phân bổ lời thoại Tiếng Việt tự nhiên cho từng phân cảnh ' +
      'và ghi kèm `speaking in native Vietnamese language only (ABSOLUTELY NO English speech)` cùng nguyên văn câu thoại Tiếng Việt. ' +
      'Nếu ý tưởng gốc không có lời thoại thì chỉ mô tả hình ảnh & âm thanh bối cảnh tự nhiên.'
    : '- Write vivid cinematic English scene descriptions in each `prompt` field. Preserve any spoken dialogue or narration requested by the user.';

  const userMsg = [
    `Ý tưởng gốc của người dùng: ${cleanPrompt}`,
    `Yêu cầu viết kịch bản văn bản JSON chia thành đúng ${numSegments} phân cảnh nối tiếp nhau (mỗi phân cảnh tương ứng 8 giây, tổng ${dur} giây, khung hình ${orient}).`,
    '',
    'QUY TẮC VIẾT KỊCH BẢN LIỀN MẠCH:',
    startNote,
    endNote,
    langNote,
    `- Giữ NGUYÊN phong cách hình ảnh mà người dùng mong muốn (người thật điện ảnh / hoạt hình 3D CGI / anime / quay sản phẩm / vlog...), đồng nhất 100% khuôn mặt, kiểu tóc, trang phục, bối cảnh, ánh sáng và bảng màu xuyên suốt cả ${numSegments} phân cảnh.`,
    '- Tính nối tiếp liên tục: phân cảnh thứ k (k >= 2) bắt đầu ngay từ đúng tư thế, vị trí, hướng nhìn và góc máy kết thúc của phân cảnh k-1, đẩy chuyển động và diễn biến tiến về phía trước thật tự nhiên (KHÔNG lặp lại từ đầu, KHÔNG nhảy bối cảnh đột ngột trừ khi người dùng yêu cầu đổi cảnh).',
    '- Mỗi phân cảnh có trường `prompt` súc tích, giàu chi tiết điện ảnh (khoảng 350-750 ký tự), là 1 cú máy liền mạch (single unified shot, no split screen, no text overlay, no watermark).',
    '',
    'CHỈ trả về đúng 1 đối tượng JSON duy nhất theo mẫu: {"segments":[{"index":1,"prompt":"..."}]}'
  ].join('\n');

  const baseUrl = String(process.env.AUTOTOOL_AI_BASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
  const apiUrl = `${baseUrl}${baseUrl.endsWith('/v1') ? '' : '/v1'}/chat/completions`;
  const apiKey = process.env.AUTOTOOL_AI_API_KEY || '';
  const model = process.env.AUTOTOOL_AI_MODEL || 'gemini-3.6-flash';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const resp = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify({
          model,
          temperature: 0.65,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMsg }
          ]
        }),
        signal: controller.signal
      });
      if (resp.ok) {
        const data = await resp.json();
        const rawContent = data?.choices?.[0]?.message?.content || '';
        const parsed = extractJsonObject(rawContent);
        if (Array.isArray(parsed?.segments) && parsed.segments.length >= numSegments) {
          const out = [];
          for (let idx = 0; idx < numSegments; idx++) {
            const item = parsed.segments[idx];
            let p = typeof item === 'object' && item !== null ? item.prompt : String(item || '');
            p = trimPrompt(p);
            if (!p) throw new Error(`Empty segment ${idx + 1}`);
            if (!/^\d{1,4}[\.\-_:\s]/.test(p)) {
              p = `${String(idx + 1).padStart(3, '0')}. ${p}`;
            }
            out.push(p);
          }
          return out;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    logger.warn(`[PromptChain] AI split fallback: ${err?.message || err}`);
  }

  return buildFallbackSegments({ userPrompt: cleanPrompt, numSegments, aspectRatio, hasStartImage, hasEndImage });
}

async function rewriteSegmentPromptSafer(segmentPrompt, segIndex, totalSegments) {
  const baseUrl = String(process.env.AUTOTOOL_AI_BASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
  const apiUrl = `${baseUrl}${baseUrl.endsWith('/v1') ? '' : '/v1'}/chat/completions`;
  const apiKey = process.env.AUTOTOOL_AI_API_KEY || '';
  const model = process.env.AUTOTOOL_AI_MODEL || 'gemini-3.6-flash';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const resp = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify({
          model,
          temperature: 0.4,
          messages: [
            {
              role: 'system',
              content:
                'Bạn là biên tập viên văn bản kịch bản. Hãy viết lại đoạn mô tả văn bản dưới đây bằng tiếng Anh sao cho nhẹ nhàng, ' +
                'an toàn và thân thiện với mọi đối tượng nhưng vẫn giữ nguyên nhân vật, trang phục, bối cảnh và sự liền mạch. ' +
                'CHỈ xuất đúng 1 JSON duy nhất: {"prompt":"..."}'
            },
            {
              role: 'user',
              content: `Đoạn văn bản phân cảnh ${segIndex}/${totalSegments} cần biên tập lại:\n${segmentPrompt}`
            }
          ]
        }),
        signal: controller.signal
      });
      if (resp.ok) {
        const data = await resp.json();
        const parsed = extractJsonObject(data?.choices?.[0]?.message?.content || '');
        let rewritten = trimPrompt(parsed?.prompt || '');
        if (rewritten) {
          if (!/^\d{1,4}[\.\-_:\s]/.test(rewritten)) {
            rewritten = `${String(segIndex).padStart(3, '0')}. ${rewritten}`;
          }
          return rewritten;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    logger.warn(`[PromptChain] Rewrite safer warning (seg ${segIndex}): ${err?.message || err}`);
  }
  return segmentPrompt;
}

function runCmd(bin, args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function probeVideoDuration(filePath) {
  try {
    const { stdout } = await runCmd(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      20000
    );
    const d = parseFloat(String(stdout || '').trim());
    return Number.isFinite(d) ? d : 0;
  } catch (_) {
    return 0;
  }
}

async function extractLastFrameToR2(localVideoPath, taskId, segIndex) {
  const framePath = path.join(os.tmpdir(), `meo3_chain_last_${taskId}_${segIndex}_${Date.now()}.jpg`);
  try {
    let ok = false;
    for (const sseof of ['-0.12', '-0.35', '-0.8']) {
      try {
        await runCmd('ffmpeg', ['-y', '-sseof', sseof, '-i', localVideoPath, '-vframes', '1', '-q:v', '2', framePath], 45000);
        const st = await fsp.stat(framePath).catch(() => null);
        if (st && st.size > 1000) {
          ok = true;
          break;
        }
      } catch (_) {}
    }
    if (!ok) throw new Error(`Không thể trích khung hình cuối của đoạn ${segIndex}`);
    const buf = await fsp.readFile(framePath);
    const key = `meo3/inputs/chain_${taskId}_s${segIndex}_last_${Date.now()}.jpg`;
    return await uploadToR2(buf, key, 'image/jpeg');
  } finally {
    await fsp.rm(framePath, { force: true }).catch(() => {});
  }
}

async function concatVideoClips(clipPaths, outputPath) {
  if (!Array.isArray(clipPaths) || clipPaths.length === 0) throw new Error('Danh sách clip rỗng');
  if (clipPaths.length === 1) {
    await fsp.copyFile(clipPaths[0], outputPath);
    return;
  }
  const expectedMinDur = Math.max(6, clipPaths.length * 6);
  const listPath = path.join(os.tmpdir(), `meo3_concat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.txt`);
  try {
    await fsp.writeFile(
      listPath,
      clipPaths.map(p => `file '${String(p).replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8'
    );
    // 1. Ưu tiên nối nhanh stream-copy
    try {
      await runCmd('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-movflags', '+faststart', outputPath], 120000);
      const st = await fsp.stat(outputPath).catch(() => null);
      const dur = st && st.size > 10000 ? await probeVideoDuration(outputPath) : 0;
      if (dur >= expectedMinDur) return;
    } catch (copyErr) {
      logger.warn(`[PromptChain] Stream-copy concat fallback: ${copyErr.message}`);
    }
    // 2. Fallback transcode chuẩn đồng bộ fps/audio
    await runCmd(
      'ffmpeg',
      [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=24,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
        '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart',
        outputPath
      ],
      240000
    );
  } finally {
    await fsp.rm(listPath, { force: true }).catch(() => {});
  }
}

async function downloadFileToPath(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Tải clip thất bại (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(destPath, buf);
}

module.exports = {
  VALID_PROMPT_VIDEO_DURATIONS,
  normalizePromptVideoDuration,
  getMaxPromptVideoDuration,
  requiredPackageLabelForDuration,
  buildFallbackSegments,
  splitPromptInto8sSegments,
  rewriteSegmentPromptSafer,
  extractLastFrameToR2,
  concatVideoClips,
  downloadFileToPath
};
