const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { db } = require('./firebase_worker');
const { supabase, getSupabaseUserSubscription } = require('./supabase_client');
const { uploadToR2 } = require('./s3_uploader');
const { logger, sleep } = require('./utils');
const audioClient = require('./audio_client');

const {
  runChildTaskWithRetry,
  updateScene,
  waitForTask
} = require('./autotool');

const activeJobs = new Set();
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed']);
const TASK_POLL_INTERVAL_MS = Number(process.env.AUTOTOOL_POLL_INTERVAL_MS || 5000);
const IMAGE_TIMEOUT_MS = Number(process.env.AUTOTOOL_IMAGE_TIMEOUT_MS || 30 * 60 * 1000);
const VIDEO_TIMEOUT_MS = Number(process.env.AUTOTOOL_VIDEO_TIMEOUT_MS || 45 * 60 * 1000);
const AUDIO_TIMEOUT_MS = Number(process.env.DRAMA_AUDIO_TIMEOUT_MS || 10 * 60 * 1000);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.AUTOTOOL_DOWNLOAD_TIMEOUT_MS || 10 * 60 * 1000);
const FFMPEG_TIMEOUT_MS = Number(process.env.AUTOTOOL_FFMPEG_TIMEOUT_MS || 10 * 60 * 1000);

const DEFAULT_DRAMA_TOPIC = 'mẹ chồng nàng dâu';
const MAX_SCENES = 6;
const MAX_CHARACTERS = 3;

function extractJson(content) {
  const text = String(content || '').trim();
  try {
    return JSON.parse(text);
  } catch (error) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) return JSON.parse(fenced[1]);
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error(`AI did not return valid JSON. Raw response: ${text.slice(0, 300)}`);
  }
}

async function callDramaAI({ system, user, temperature = 0.8, maxRetries = 3 }) {
  const baseUrl = (process.env.AUTOTOOL_AI_BASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
  const apiUrl = `${baseUrl}${baseUrl.endsWith('/v1') ? '' : '/v1'}/chat/completions`;
  const apiKey = process.env.AUTOTOOL_AI_API_KEY;
  if (!apiKey) throw new Error('AUTOTOOL_AI_API_KEY is not configured');

  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutMs = Number(process.env.AUTOTOOL_SCRIPT_TIMEOUT_MS || 120000);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: process.env.AUTOTOOL_AI_MODEL || 'gemini-3.6-flash',
          temperature,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ]
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`Drama AI request failed (${response.status}): ${body.slice(0, 500)}`);
      }
      const data = await response.json();
      const content = data.choices?.[0]?.message?.content;
      try {
        return extractJson(content);
      } catch (parseError) {
        lastError = parseError;
        logger.warn(`[Drama] AI returned non-JSON on attempt ${attempt}: ${String(content || '').slice(0, 200)}`);
        if (attempt >= maxRetries) throw lastError;
        user += '\n\nQUAN TRỌNG: Phản hồi trước của bạn KHÔNG phải JSON hợp lệ. Hãy chỉ trả về MỘT đối tượng JSON thuần túy đúng schema yêu cầu, không mở đầu, không giải thích, không markdown.';
        await sleep(1000 * attempt);
      }
    } catch (fetchErr) {
      lastError = fetchErr;
      logger.warn(`[Drama] AI call error on attempt ${attempt}/${maxRetries}: ${fetchErr?.message || fetchErr}`);
      if (attempt >= maxRetries) throw lastError;
      await sleep(1500 * attempt);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError || new Error('Drama AI call failed');
}

const DRAMA_ZOOM_PRESETS = {
  no_zoom: {
    id: 'no_zoom',
    shotTypes: ['wide_3', 'wide_3', 'wide_3', 'wide_3', 'wide_3', 'wide_3']
  },
  zoom_1_early: {
    id: 'zoom_1_early',
    shotTypes: ['wide_3', 'wide_3', 'zoom_in_3_to_1', 'zoom_out_1_to_3', 'wide_3', 'wide_3']
  },
  zoom_1_late: {
    id: 'zoom_1_late',
    shotTypes: ['wide_3', 'wide_3', 'wide_3', 'zoom_in_3_to_1', 'zoom_out_1_to_3', 'wide_3']
  },
  zoom_2: {
    id: 'zoom_2',
    shotTypes: ['wide_3', 'zoom_in_3_to_1', 'zoom_out_1_to_3', 'zoom_in_3_to_1', 'zoom_out_1_to_3', 'wide_3']
  }
};

function rollDramaCreativeStyle({ forceZoomMode = null, forceProverbs = null } = {}) {
  let zoomPreset = null;
  if (forceZoomMode && DRAMA_ZOOM_PRESETS[forceZoomMode]) {
    zoomPreset = DRAMA_ZOOM_PRESETS[forceZoomMode];
  } else {
    const r = Math.random();
    if (r < 0.40) zoomPreset = DRAMA_ZOOM_PRESETS.no_zoom;            // 40%: khóa tĩnh cả 6 cảnh, không zoom
    else if (r < 0.60) zoomPreset = DRAMA_ZOOM_PRESETS.zoom_1_early;  // 20%: zoom 1 lần ở Cảnh 3 -> 4
    else if (r < 0.85) zoomPreset = DRAMA_ZOOM_PRESETS.zoom_1_late;   // 25%: zoom 1 lần ở Cảnh 4 -> 5
    else zoomPreset = DRAMA_ZOOM_PRESETS.zoom_2;                      // 15%: zoom 2 lần (Cảnh 2->3 & 4->5)
  }
  const useProverbs = typeof forceProverbs === 'boolean' ? forceProverbs : (Math.random() < 0.55);
  return { zoomPreset, useProverbs };
}

function buildDramaZoomArcInstructions(zoomPreset) {
  const id = zoomPreset?.id || 'zoom_1_late';
  if (id === 'no_zoom') {
    return [
      '- NHỊP GÓC MÁY BẮT BUỘC CHO TẬP NÀY — KHÔNG ZOOM (KHÓA TĨNH TOÀN CẢNH CẢ 6 CẢNH):',
      '  * `shotType` BẮT BUỘC của 6 cảnh: `["wide_3", "wide_3", "wide_3", "wide_3", "wide_3", "wide_3"]` (tuyệt đối KHÔNG đặt zoom_in hay zoom_out trong tập này).',
      '  * CẤU TRÚC KỊCH BẢN VIRAL 6 CẢNH (NHỊP ĐỐI ĐÁP SẮC BÉN, LẬT KÈO HẢ HÊ):',
      '    - Cảnh 1 (index 0, shotType: "wide_3" — HOOK SỐC NGAY GIÂY ĐẦU): Mẹ chồng mở màn bằng yêu sách vô lý hoặc lời móc mỉa cực gắt với vẻ mặt bề trên đắc ý, đánh thẳng vào mâu thuẫn ngay giây đầu.',
      '    - Cảnh 2 (index 1, shotType: "wide_3" — CHỒNG NHU NHƯỢC ĐỔ DẦU VÀO LỬA): Chồng lúng túng né ánh mắt vợ, bênh mẹ khuyên vợ cứ nhịn cho êm cửa êm nhà, đẩy căng thẳng lên cao.',
      '    - Cảnh 3 (index 2, shotType: "wide_3" — MẸ CHỒNG ĐƯỢC ĐÀ LẤN TỚI): Thấy con trai bênh, Mẹ chồng càng tự mãn bồi thêm lời bắt bẻ sắc lẹm ép con dâu phải làm theo ý mình ngay.',
      '    - Cảnh 4 (index 3, shotType: "wide_3" — CON DÂU LẬT KÈO CHẤN ĐỘNG): Con dâu giữ thái độ cực kỳ điềm tĩnh, mỉm cười tự tin nhẹ nhàng nhưng sắc bén, tung ra SỰ THẬT / BẰNG CHỨNG CHẤN ĐỘNG lật ngược 180 độ thế cờ.',
      '    - Cảnh 5 (index 4, shotType: "wide_3" — ĐÒN CHỐT HẠ): Con dâu chốt dứt khoát nguyên tắc sòng phẳng (hoặc Chồng bàng hoàng quay sang nhìn mẹ nhận ra vợ mình luôn gánh vác), khiến Mẹ chồng mắt mở to sững sờ cứng họng.',
      '    - Cảnh 6 (index 5, shotType: "wide_3" — QUAY XE 180 ĐỘ HẢ HÊ): Mẹ chồng lập tức xuống giọng cười gượng quay xe chữa cháy cực duyên; Con dâu mỉm cười nhẹ nhàng đầy bản lĩnh.'
    ];
  }
  if (id === 'zoom_1_early') {
    return [
      '- NHỊP GÓC MÁY BẮT BUỘC CHO TẬP NÀY — ZOOM QUANG HỌC 1 LẦN GIỮA PHIM (CẢNH 3 -> CẢNH 4):',
      '  * `shotType` BẮT BUỘC của 6 cảnh: `["wide_3", "wide_3", "zoom_in_3_to_1", "zoom_out_1_to_3", "wide_3", "wide_3"]`.',
      '  * CẤU TRÚC KỊCH BẢN VIRAL 6 CẢNH:',
      '    - Cảnh 1 (index 0, shotType: "wide_3" — HOOK SỐC NGAY GIÂY ĐẦU): Mẹ chồng mở màn bằng yêu sách vô lý hoặc câu móc mỉa cực sắc với vẻ bề trên đắc ý, đánh thẳng vào mâu thuẫn ngay giây đầu.',
      '    - Cảnh 2 (index 1, shotType: "wide_3" — CHỒNG LÚNG TÚNG BÊNH MẸ): Chồng bối rối khuyên vợ cứ nghe theo ý mẹ cho yên nhà, khiến không khí căng lên đỉnh điểm.',
      '    - Cảnh 3 (index 2, shotType: "zoom_in_3_to_1" — CAO TRÀO LẬT KÈO, ZOOM QUANG HỌC CHẬM MƯỢT): Con dâu điềm tĩnh mỉm cười tự tin, tung ra SỰ THẬT / BẰNG CHỨNG CHẤN ĐỘNG lật ngược 180 độ thế cờ trong lúc máy quay zoom quang học cực chậm, đều tốc độ thẳng vào cận mặt Con dâu.',
      '    - Cảnh 4 (index 3, shotType: "zoom_out_1_to_3" — CHỐT NGUYÊN TẮC + ZOOM LÙI ÊM): BẮT BUỘC VẪN LÀ CON DÂU NÓI nối liền mạch từ giây 0s để chốt dứt khoát nguyên tắc sòng phẳng; máy quay lùi quang học cực êm ra đủ 3 người, lộ Mẹ chồng mắt mở to há hốc mồm và Chồng bàng hoàng.',
      '    - Cảnh 5 (index 4, shotType: "wide_3" — CHỒNG TỈNH NGỘ ĐỨNG VỀ PHÍA VỢ): Chồng ngỡ ngàng nhận ra sự thật, quay sang nhẹ nhàng nhưng dứt khoát nói với mẹ để bảo vệ vợ.',
      '    - Cảnh 6 (index 5, shotType: "wide_3" — QUAY XE 180 ĐỘ HẢ HÊ): Mẹ chồng thấy thế cờ đảo ngược hoàn toàn liền xuống giọng cười gượng quay xe chữa cháy hài hước thâm thúy; Con dâu mỉm cười điềm đạm.'
    ];
  }
  if (id === 'zoom_2') {
    return [
      '- NHỊP GÓC MÁY BẮT BUỘC CHO TẬP NÀY — ZOOM QUANG HỌC 2 LẦN CHO 2 CAO TRÀO ĐỐI ĐẦU (CẢNH 2->3 & CẢNH 4->5):',
      '  * `shotType` BẮT BUỘC của 6 cảnh: `["wide_3", "zoom_in_3_to_1", "zoom_out_1_to_3", "zoom_in_3_to_1", "zoom_out_1_to_3", "wide_3"]`.',
      '  * CẤU TRÚC KỊCH BẢN VIRAL 6 CẢNH:',
      '    - Cảnh 1 (index 0, shotType: "wide_3" — MỞ MÀN CĂNG THẲNG): Chồng lúng túng mở lời truyền đạt yêu sách vô lý của mẹ hoặc khuyên vợ chiều theo mẹ, khiến bầu không khí lập tức căng như dây đàn ngay giây đầu.',
      '    - Cảnh 2 (index 1, shotType: "zoom_in_3_to_1" — CAO TRÀO 1: MẸ CHỒNG RA OAI, ZOOM QUANG HỌC CHẬM MƯỢT): Mẹ chồng nhân đà lên tiếng móc mỉa sắc bén, ép con dâu phải tuân theo ý mình (máy quay zoom quang học cực chậm, đều tốc độ vào cận mặt Mẹ chồng đang nhướng mày bề trên).',
      '    - Cảnh 3 (index 2, shotType: "zoom_out_1_to_3" — MẸ CHỒNG BỒI ĐÒN TỐI HẬU THƯ + ZOOM LÙI ÊM): BẮT BUỘC VẪN LÀ MẸ CHỒNG NÓI nối liền mạch từ giây 0s bồi thêm câu chốt đầy tự đắc trong lúc máy quay lùi quang học cực êm ra toàn cảnh 3 người.',
      '    - Cảnh 4 (index 3, shotType: "zoom_in_3_to_1" — CAO TRÀO 2: CON DÂU LẬT KÈO, ZOOM QUANG HỌC CHẬM MƯỢT): Con dâu cực kỳ điềm tĩnh, mỉm cười bản lĩnh tung ra SỰ THẬT / BẰNG CHỨNG CHẤN ĐỘNG đảo ngược 180 độ thế cờ (máy quay zoom quang học cực chậm, đều tốc độ vào cận mặt Con dâu).',
      '    - Cảnh 5 (index 4, shotType: "zoom_out_1_to_3" — CON DÂU CHỐT HẠ + ZOOM LÙI ÊM): BẮT BUỘC VẪN LÀ CON DÂU NÓI nối liền mạch từ giây 0s chốt dứt khoát nguyên tắc sòng phẳng; máy quay lùi quang học cực êm ra 3 người, lộ Mẹ chồng sững sờ há hốc mồm và Chồng bàng hoàng.',
      '    - Cảnh 6 (index 5, shotType: "wide_3" — QUAY XE 180 ĐỘ HẢ HÊ): Mẹ chồng lập tức xuống giọng cười gượng quay xe chữa cháy hài hước thâm thúy; Con dâu mỉm cười điềm đạm đầy bản lĩnh.'
    ];
  }
  return [
    '- NHỊP GÓC MÁY BẮT BUỘC CHO TẬP NÀY — ZOOM QUANG HỌC 1 LẦN Ở CAO TRÀO LẬT KÈO (CẢNH 4 -> CẢNH 5):',
    '  * `shotType` BẮT BUỘC của 6 cảnh: `["wide_3", "wide_3", "wide_3", "zoom_in_3_to_1", "zoom_out_1_to_3", "wide_3"]`.',
    '  * CẤU TRÚC KỊCH BẢN VIRAL 6 CẢNH:',
    '    - Cảnh 1 (index 0, shotType: "wide_3" — HOOK SỐC NGAY GIÂY ĐẦU): Mẹ chồng mở màn bằng yêu sách vô lý hoặc câu móc mỉa thâm thúy, vẻ mặt bề trên đắc ý, nhướng mày cười mỉa — đánh thẳng vào mâu thuẫn ngay giây đầu.',
    '    - Cảnh 2 (index 1, shotType: "wide_3" — CHỒNG NHU NHƯỢC ĐỔ DẦU VÀO LỬA): Chồng lúng túng né ánh mắt vợ, khuyên vợ cứ nghe theo mẹ cho êm cửa êm nhà, khiến không khí càng căng thẳng.',
    '    - Cảnh 3 (index 2, shotType: "wide_3" — MẸ CHỒNG ĐƯỢC ĐÀ LẤN TỚI): Thấy con trai bênh, Mẹ chồng càng tự mãn bồi thêm câu móc mỉa sắc bén ép con dâu phải nghe lời ngay lập tức.',
    '    - Cảnh 4 (index 3, shotType: "zoom_in_3_to_1" — CAO TRÀO LẬT KÈO, ZOOM QUANG HỌC CHẬM MƯỢT): Con dâu giữ thái độ cực kỳ điềm tĩnh, mỉm cười tự tin nhẹ nhàng nhưng sắc bén, tung ra SỰ THẬT / BẰNG CHỨNG CHẤN ĐỘNG lật ngược 180 độ thế cờ (máy quay zoom quang học cực chậm, đều tốc độ vào cận mặt Con dâu).',
    '    - Cảnh 5 (index 4, shotType: "zoom_out_1_to_3" — ĐÒN CHỐT HẠ + ZOOM LÙI ÊM RA MẸ CHỒNG CỨNG HỌNG): BẮT BUỘC VẪN LÀ CON DÂU NÓI nối liền mạch từ giây 0s chốt dứt khoát nguyên tắc sòng phẳng; máy quay lùi quang học cực êm ra đủ 3 người để lộ Mẹ chồng mắt mở to sững sờ há hốc mồm và Chồng bàng hoàng nhìn mẹ.',
    '    - Cảnh 6 (index 5, shotType: "wide_3" — QUAY XE 180 ĐỘ HẢ HÊ): Mẹ chồng lập tức xuống giọng cười gượng quay xe chữa cháy cực duyên; Con dâu mỉm cười nhẹ nhàng đầy thâm thúy.'
  ];
}

// Produces: title, characters, baseImagePrompt, and scenes.
async function generateDramaScript({ topic, channelType = 'drama', forceZoomMode = null, forceProverbs = null }) {
  const inputTopic = String(topic || '').trim();
  const rolledStyle = channelType === 'sumo'
    ? null
    : rollDramaCreativeStyle({ forceZoomMode, forceProverbs });
  
  let systemPrompt = '';
  let userPrompts = [];
  
  if (channelType === 'sumo') {
    const themePrompt = inputTopic 
      ? `Hãy sáng tạo một kịch bản phim hoạt hình 3D Pixar vui nhộn, giáo dục dinh dưỡng và quảng cáo sản phẩm Gạc Hươu Non Sumo về chủ đề cụ thể: "${inputTopic}".`
      : 'Hãy tự sáng tạo ra một chủ đề kịch bản hoạt hình dinh dưỡng trẻ em 3D Pixar vui nhộn ngẫu nhiên bất kỳ (lười ăn rau, tiêu hóa tốt, chất xơ, vitamin, ăn uống đa dạng...) để quảng cáo sản phẩm Gạc Hươu Non Sumo.';
      
    systemPrompt = 'Bạn là nhà biên kịch phim hoạt hình 3D Pixar xuất chúng, cực kỳ sáng tạo, chuyên viết các câu chuyện vui nhộn, bất ngờ, đầy trí tưởng tượng cho trẻ em Việt Nam kết hợp quảng cáo thương hiệu Gạc Hươu Non SUMO dạng dọc (9:16). '
      + 'Tuân thủ chính xác schema JSON được yêu cầu, không xuất thêm gì khác.';
      
    userPrompts = [
      themePrompt,
      'KỊCH BẢN PHẢI ĐẶC BIỆT SÁNG TẠO, DÍ DỎM, TRÁNH RẬP KHUÔN. Có đúng 3 nhân vật xuất hiện xuyên suốt kịch bản: bé Bin (5 tuổi đáng yêu, mặc áo thun kẻ sọc ngang xanh-cam-trắng và quần đùi xanh), chú hươu Sumo (chuyên gia dinh dưỡng thông thái, đi bằng 2 chân, luôn mặc áo choàng đỏ và thắt nơ đỏ ở cổ - red cape and red bowtie), và nhân vật phụ thứ 3 (Bạn học hoặc Mẹ bé Bin).',
      'YÊU CẦU SÁNG TẠO & PHONG CÁCH KỂ CHUYỆN:',
      '- Bối cảnh đa dạng (Settings): Hãy tự do lựa chọn các địa điểm ngộ nghĩnh khác nhau tùy thuộc vào chủ đề (ví dụ: căn bếp ma thuật rực rỡ, quầy nước trái cây đầy màu sắc, khu rừng rau củ khổng lồ, góc camping mini ngoài sân sau, thế giới tưởng tượng trong mơ của Bin...). ĐỪNG chỉ rập khuôn ở thảm picnic!',
      '- Lời thoại sinh động, ẩn dụ hài hước (Playful Analogies): Tránh thuyết giảng khô khan. Hãy dùng các ví von dễ thương của trẻ em (ví dụ: ví dạ dày như đoàn tàu cần nhiên liệu nhiều màu, ví vitamin như các siêu anh hùng bảo vệ cơ thể khỏi quái vật vi khuẩn...). Lời thoại hài hước, dí dỏm, tạo bất ngờ cho trẻ nhỏ.',
      '- Quảng cáo tự nhiên (Organic Ad placement): Lồng ghép sản phẩm Gạc Hươu Non Sumo một cách tự nhiên vào mạch truyện của cảnh 5 (ví dụ: như một bảo bối năng lượng bỏ túi của hươu Sumo, túi nước ép trái cây kỳ diệu giúp tiếp năng lượng nhanh...).',
      'CẤU TRÚC KỊCH BẢN BẮT BUỘC ĐÚNG 6 CẢNH (MAX_SCENES = 6):',
      '- Cảnh 1 (Hook): Bin có một hành động hoặc tuyên bố gây cười, ngộ nghĩnh hoặc lười ăn/uống lành mạnh. Mẹ hoặc bạn ngạc nhiên. Sumo xuất hiện bất ngờ với hiệu ứng dễ thương.',
      '- Cảnh 2 (Thắc mắc/Tranh luận): Bin hỏi Sumo bằng giọng ngây thơ/bắt bẻ đáng yêu. Sumo dùng hình ảnh ví von hoặc phép so sánh khoa học cực kỳ vui nhộn để trả lời.',
      '- Cảnh 3 (Hậu quả kịch tính nhẹ): Sumo mô tả hoặc mở ra một hình dung ngộ nghĩnh về hậu quả nếu Bin lười làm thói quen tốt (ví dụ: các bạn tế bào trong người đình công, bụng reo réo kêu cứu...). Bin bất ngờ lo lắng nhẹ.',
      '- Cảnh 4 (Giải pháp/Hoạt động vui vẻ): Sumo bày ra một trò chơi, thử thách hoặc phép thuật ngắn để giải quyết vấn đề (ví dụ: thử thách đĩa ăn cầu vồng, trò chơi phân loại siêu quả, thi xem ai uống nước nhanh...). Bin hào hứng tham gia.',
      '- Cảnh 5 (Quảng cáo sản phẩm): Bin tò mò làm sao để luôn đủ chất khi đi học/kén ăn. Sumo giới thiệu GẠC HƯƠU NON SUMO (nhung hươu cô đặc, Vitamin C, Kẽm, FOS, và 5 loại quả nhiệt đới: cam, xoài, ổi, chuối, chanh dây) như một bảo bối năng lượng tiện lợi, thơm ngon cho bé.',
      '- Cảnh 6 (Kết thúc & Tương tác): Bin thay đổi suy nghĩ, tạo dáng đáng yêu cùng Sumo. Bin hướng về camera đố khán giả một câu hỏi vui nhộn liên quan đến chủ đề để kích thích người xem bình luận dưới video.',
      'Trả về JSON đúng dạng, không markdown, không chú thích, đúng hình dạng sau:',
      '{"title":"...","characters":[{"name":"...","age":"...","role":"...","description":"..."}],"baseImagePrompt":"...","scenes":[{"title":"...","description":"...","imagePrompt":"...","endImagePrompt":"...","videoPrompt":"...","dialogue":[{"speaker":"...","text":"..."}]}]}',
      '- title: tiêu đề kịch bản hoạt hình, ngắn gọn, sáng tạo, thu hút trẻ em (tiếng Việt).',
      '- characters: đúng 3 nhân vật như yêu cầu, kèm vai trò và mô tả chi tiết ngoại hình.',
      '- baseImagePrompt: mô tả bối cảnh sáng tạo đã chọn + phong cách hoạt hình 3D Pixar, vertical 9:16.',
      `- scenes: đúng 6 cảnh theo cấu trúc trên. Mỗi cảnh có title, description (mô tả cảnh bằng tiếng Anh), imagePrompt (prompt vẽ ảnh tiếng Anh mô tả khung hình BẮT ĐẦU với bố cục điện ảnh tự nhiên), endImagePrompt (prompt vẽ ảnh tiếng Anh mô tả khung hình KẾT THÚC của cảnh sau 8s thoại, biểu cảm phản ứng và tư thế mới của các nhân vật, giữ nguyên góc máy và bối cảnh để làm frame đầu cho cảnh tiếp theo), videoPrompt (prompt tiếng Anh cho clip 8s mô tả chuyển động cơ thể mượt mà từ khung bắt đầu đến khung kết thúc và mấp máy miệng khi nói thoại), và dialogue (mảng thoại tiếng Việt, mỗi cảnh chỉ được chứa đúng 1 câu thoại duy nhất của nhân vật chính trong cảnh đó, dài từ 25-35 từ để khớp 8 giây).`,
      'YÊU CẦU QUAN TRỌNG VỀ BỐ CỤC ĐIỆN ẢNH & TƯ THẾ NHÂN VẬT (CINEMATIC STAGING & NATURAL POSING):',
      '- TUYỆT ĐỐI KHÔNG ĐỂ CÁC NHÂN VẬT ĐỨNG DÀN HÀNG NGANG (DO NOT POSE CHARACTERS IN A STIFF LINEUP LIKE A GROUP PHOTO):',
      '  * Phân bổ tư thế tự nhiên đa dạng tùy tình huống cảnh: Ví dụ bé Bin có thể ngồi khoanh chân trên thảm chơi đồ chơi, ngồi ở bàn ăn nhìn đĩa rau chán nản, hoặc ngồi trên ghế sofa ôm gối; Sumo đứng gần bên nhiệt tình làm cử chỉ vui nhộn; Mẹ đứng cạnh quầy bếp chuẩn bị đồ ăn hoặc ngồi cạnh Bin trên ghế.',
      '  * Tạo chiều sâu khung hình (Foreground / Midground / Background), nhân vật hướng mắt và tương tác sinh động với nhau hoặc tương tác với đồ vật trong phòng thay vì đứng đơ quay mặt ra trước camera.',
      '- Trong baseImagePrompt, imagePrompt, endImagePrompt và videoPrompt của TẤT CẢ các cảnh, mô tả rõ ràng tư thế tự nhiên cụ thể của từng nhân vật bằng tiếng Anh (ví dụ: "Bin is sitting cross-legged on the colorful playmat examining a toy, while Sumo stands naturally beside him gesturing playfully..."). Do not write or include any text, labels, subtitles, names as text, or words inside the visual outputs. The output must be completely clean and free of any text overlay.',
      '- TUYỆT ĐỐI KHÔNG ĐƯỢC chứa bất kỳ chữ viết, tên nhân vật hiển thị dưới dạng chữ, nhãn tên, phụ đề hay watermark nào trong toàn bộ baseImagePrompt, imagePrompt, endImagePrompt và videoPrompt. Toàn bộ prompt chỉ mô tả hình ảnh và hành động trực quan (No text, no subtitles, no names as labels, no written words on screen, no overlay text).',
      '- Khóa góc máy (Locked camera shot): mô tả camera tĩnh hoặc chuyển động cực kỳ nhẹ (static camera, locked medium shot), tuyệt đối không viết prompt dạng chuyển cảnh, cắt cảnh (no camera cuts, no camera angle changes) để đảm bảo video ghép lại không bị giật, nhảy hình.',
      '- KHUNG HÌNH ĐƠN (Single Shot Only): Toàn bộ imagePrompt và endImagePrompt chỉ mô tả một bức ảnh đơn lẻ duy nhất (single unified camera shot, full bleed 9:16). Tuyệt đối KHÔNG viết prompt dạng chuỗi khung hình, không phân chia frame (no split screen, no collage, no panels, no triptych, no sequence).'
    ];
  } else {
    const { zoomPreset, useProverbs } = rolledStyle;
    const themePrompt = inputTopic 
      ? `Hãy sáng tạo một kịch bản phim hoạt hình 3D CGI drama gia đình Việt Nam ("Mẹ chồng nàng dâu") THẬT SỰ KỊCH TÍNH, SẮC SẢO VÀ LẬT KÈO HẢ HÊ về chủ đề cụ thể: "${inputTopic}".`
      : 'Hãy tự sáng tạo ra một chủ đề phim hoạt hình 3D CGI drama gia đình Việt Nam ("Mẹ chồng nàng dâu") ngẫu nhiên bất kỳ thật cuốn hút kiểu phim giờ vàng VTV (ví dụ: chuyện lương thưởng/chi tiêu gia đình, sổ đỏ/nhà cửa, cỗ bàn/bếp núc, so sánh con dâu với con nhà người ta, chăm sóc bố mẹ chồng, thử lòng nàng dâu...) với màn lật kèo cực hả hê và viết kịch bản dựa trên chủ đề đó.';

    const proverbInstructions = useProverbs
      ? [
          '- PHONG CÁCH LỜI THOẠI BÀ MẸ CHỒNG TẬP NÀY — CÓ LỒNG GHÉP THÀNH NGỮ / TỤC NGỮ VIỆT NAM (TỰ NHIÊN, ĐÚNG NGỮ CẢNH):',
          '  * Trong tập này, Mẹ chồng có chất thâm thúy truyền thống: hãy lồng ghép thật tự nhiên, duyên dáng 1 đến 2 câu thành ngữ, tục ngữ hoặc ca dao Việt Nam vào lời thoại của Mẹ chồng (chọn đúng ngữ cảnh câu chuyện, KHÔNG nhồi nhét gượng gạo và KHÔNG lặp đi lặp lại cùng 1 câu).',
          '  * Gợi ý đa dạng tùy tình huống (tự chọn câu hợp nhất với chủ đề):',
          '    - Lúc ra oai / áp đặt: "Nhập gia tùy tục", "Lấy chồng phải theo nhà chồng", "Của chồng công vợ", "Máu chảy ruột mềm", "Khéo ăn thì no, khéo co thì ấm", "Ăn cây nào rào cây ấy".',
          '    - Lúc móc mỉa / bắt bẻ: "Bằng mặt không bằng lòng", "Khác máu tanh lòng", "Mật ngọt chết ruồi", "Đứng núi này trông núi nọ", "Ăn cơm nhà vác tù và hàng tổng", "Cái nết đánh chết cái đẹp".',
          '    - Lúc quay xe chữa cháy hài hước ở Cảnh 6: "Một giọt máu đào hơn ao nước lã", "Dâu hiền hơn con gái", "Một điều nhịn chín điều lành", "Thuận vợ thuận chồng tát biển Đông cũng cạn", "Gừng càng già càng cay", "Lửa thử vàng, gian nan thử sức".'
        ]
      : [
          '- PHONG CÁCH LỜI THOẠI BÀ MẸ CHỒNG TẬP NÀY — ĐỜI THƯỜNG HIỆN ĐẠI SẮC SẢO (KHÔNG DÙNG THÀNH NGỮ / TỤC NGỮ):',
          '  * Trong tập này, Mẹ chồng nói 100% khẩu ngữ đời thường hiện đại, bắt bẻ sắc bén và châm biếm tự nhiên kiểu phim truyền hình giờ vàng VTV.',
          '  * TUYỆT ĐỐI KHÔNG chèn thành ngữ, tục ngữ hay ca dao (như "Nhập gia tùy tục", "Khác máu tanh lòng", "Một giọt máu đào...", "Dâu hiền hơn con gái...") để các tập phim đa dạng phong cách tự nhiên, không bị lặp motif.'
        ];

    const zoomArcInstructions = buildDramaZoomArcInstructions(zoomPreset);

    systemPrompt = 'Bạn là biên kịch triệu view kiêm đạo diễn phim hoạt hình 3D CGI ngắn dạng dọc (9:16) chủ đề "Mẹ chồng nàng dâu" kịch tính, sắc sảo, lật kèo cực hả hê kiểu phim giờ vàng VTV Việt Nam. '
      + 'Toàn bộ hình ảnh và chuyển động BẮT BUỘC ở phong cách hoạt hình 3D CGI ấm áp tự nhiên (3D animated CGI movie style, stylized 3D cartoon characters with expressive faces and big emotional eyes, tuyệt đối KHÔNG phải người thật / NOT photorealistic, NOT live-action, và KHÔNG dùng từ khóa thương hiệu "Pixar" hay "Disney"). '
      + 'Tuân thủ chính xác schema JSON được yêu cầu, không xuất thêm gì khác.';

    userPrompts = [
      themePrompt,
      'Kịch bản phải mở đầu bằng tình huống gây ức chế ngay từ giây đầu tiên, đối đáp sắc sảo đời thường kiểu VTV, đẩy mâu thuẫn rõ nét rồi Con dâu điềm tĩnh tung sự thật/bằng chứng lật kèo 180 độ cực hả hê khiến Mẹ chồng cứng họng phải quay xe chữa cháy hài hước.',
      ...proverbInstructions,
      ...zoomArcInstructions,
      '- QUY TẮC SỐNG CÒN ĐỂ VƯỢT 100% KIỂM DUYỆT AN TOÀN CỦA GOOGLE VEO 3.1 (POLICY-SAFE DRAMA RULES):',
      '  1. Tuyệt đối KHÔNG dùng từ khóa thương hiệu "Pixar" hoặc "Disney" trong bất kỳ trường tiếng Anh nào (thay toàn bộ bằng "3D animated CGI movie style" hoặc "stylized 3D cartoon").',
      '  2. Trong các prompt tiếng Anh (baseImagePrompt, imagePrompt, endImagePrompt, videoPrompt), TUYỆT ĐỐI KHÔNG dùng các từ mô tả bạo lực, la hét, khóc lóc hoặc đau khổ tiêu cực dễ bị bộ lọc chặn như: crying, tears, tearful, sobbing, weeping, quivering lip, trembling, distressed, scolding, yelling, shouting, screaming, angry, angrily, furious, hostile, cruel, humiliated, suffering, abuse, harsh, sternly, coldly, stiffly, glaring, sad, upset, tense, nervously, slap, hit, fight, violence, kill, die, hate.',
      '  3. Diễn tả sự kịch tính sắc sảo qua NGÔN NGỮ DIỄN XUẤT ĐIỆN ẢNH AN TOÀN:',
      '     - Mẹ chồng bề trên: "composed smug smile, raised eyebrow, confident traditional posture, pointing gently to emphasize her point, firm assertive tone".',
      '     - Mẹ chồng bất ngờ cứng họng: "wide surprised eyes, mouth open in speechless astonishment, awkwardly flustered polite smile".',
      '     - Chồng lúng túng: "hesitant apologetic expression, glancing politely aside, earnest mediating hand gesture".',
      '     - Con dâu bản lĩnh lật kèo: "calm poised composure, confident knowing half-smile, clear steady gaze, speaking calmly and firmly".',
      '  4. Trong lời thoại tiếng Việt (dialogue), giữ trọn sự sắc sảo, móc mỉa thông minh đúng chất mẹ chồng - nàng dâu Việt Nam, nhưng TUYỆT ĐỐI KHÔNG dùng các từ ngữ mắng nhiếc thô tục hay bi lụy dễ bị bộ lọc âm thanh chặn (KHÔNG dùng: "chê bai", "vô dụng", "ăn bám", "khóc", "nước mắt", "tủi thân", "hành hạ", "cay nghiệt", "chấp nhặt", "tội nghiệp", "đàn bà con gái mà...", "mệt trong người lắm rồi", "cút", "nhục", "mất dạy").',
      '- QUY TẮC ZOOM QUANG HỌC SẠCH NHƯ CŨ (CHỐNG VỆT SỌC, GIẬT HÌNH & NHẠC HIỆU ỨNG LẠ):',
      '  * Khi tập có cảnh `zoom_in_3_to_1` hoặc `zoom_out_1_to_3`: CHỈ dùng chuyển động ống kính quang học cực chậm, mượt, đều tốc độ suốt trọn 8 giây (`gentle slow continuous optical lens zoom over the full 8 seconds`). TUYỆT ĐỐI KHÔNG viết các từ khóa gây hiệu ứng giả, vệt quét chia màn hình hay tiếng nhạc giật như: "dramatic zoom", "snap zoom", "crash zoom", "whip zoom", "dramatic contrast", "dramatic sting", "dramatic pause", "shocking effect", "flash", "wipe", "glitch". Ánh sáng phòng luôn ấm áp tự nhiên hài hòa, chỉ có tiếng thoại Tiếng Việt sạch sẽ.',
      '- QUY TẮC BẮT BUỘC 100% NÓI TIẾNG VIỆT (STRICT VIETNAMESE SPEECH ONLY - NO ENGLISH):',
      '  * Toàn bộ nhân vật trong phim BẮT BUỘC chỉ nói TIẾNG VIỆT 100% (native Vietnamese language). TUYỆT ĐỐI KHÔNG chèn bất kỳ từ tiếng Anh nào vào lời thoại `dialogue`.',
      '  * Trong trường `videoPrompt` (viết bằng tiếng Anh để mô tả chuyển động), TUYỆT ĐỐI KHÔNG được dịch lời thoại sang tiếng Anh hoặc viết câu thoại bằng tiếng Anh (vì nếu viết câu thoại tiếng Anh trong `videoPrompt`, AI sẽ đọc tiếng Anh!). Thay vào đó, trong `videoPrompt` luôn ghi rõ: `speaking in native Vietnamese language only (ABSOLUTELY NO English speech)` kèm trích dẫn nguyên văn câu thoại Tiếng Việt.',
      '- QUY TẮC CHỐNG BÓNG THOẠI TRUYỆN TRANH (NO SPEECH BUBBLES IN IMAGES):',
      '  * Trong `baseImagePrompt`, `imagePrompt` và `endImagePrompt`: TUYỆT ĐỐI KHÔNG trích dẫn lời thoại trong ngoặc kép (NEVER put quoted spoken words inside imagePrompt/endImagePrompt!) và KHÔNG mô tả bóng thoại hay chữ viết trên khung hình; chỉ mô tả tư thế, ánh mắt, biểu cảm khuôn mặt và khẩu hình đang nói tự nhiên.',
      'Trả về JSON đúng dạng, không markdown, không chú thích, đúng hình dạng sau:',
      '{"title":"...","characters":[{"name":"...","age":"...","role":"...","description":"..."}],"baseImagePrompt":"...","scenes":[{"title":"...","description":"...","shotType":"...","imagePrompt":"...","endImagePrompt":"...","videoPrompt":"...","dialogue":[{"speaker":"...","text":"..."}]}]}',
      '- title: tiêu đề kịch bản, ngắn gọn, giật tít gây tò mò (tiếng Việt).',
      '- characters: BẮT BUỘC đúng 3 nhân vật gồm: 1) Mẹ chồng (role: "mẹ chồng", phụ nữ lớn tuổi 55-62 tuổi), 2) Con dâu (role: "con dâu", cô gái trẻ 25-27 tuổi, đặt tên thuần nữ như Mai, Lan, Linh, Thảo, Hương, Hà, Trang), và 3) Chồng (role: "chồng", nam 28-30 tuổi). Trường description viết bằng TIẾNG ANH mô tả rõ nhân vật hoạt hình 3D CGI kèm giới tính, độ tuổi, kiểu tóc và trang phục cố định (vd: "3D animated CGI elderly Vietnamese mother-in-law woman, 60yo female, hair in a neat bun, wearing a dark green traditional blouse", "3D animated CGI young Vietnamese daughter-in-law woman, 26yo pretty female with long black ponytail, wearing a pastel pink blouse and skirt", "3D animated CGI young Vietnamese husband man, 29yo male with short hair, wearing a light blue polo shirt").',
      '- baseImagePrompt: prompt tiếng Anh mô tả bối cảnh ngôi nhà Việt Nam theo phong cách hoạt hình 3D CGI (bắt đầu bằng: "3D animated CGI movie style, vertical 9:16: A cozy modern Vietnamese living room and dining area, stylized 3D CGI interior, warm cozy natural afternoon lighting, soft balanced indoor illumination..."). TUYỆT ĐỐI KHÔNG dùng từ "dramatic contrast", "high contrast", "photorealistic", "realistic textures", "Pixar" hay "Disney".',
      `- scenes: đúng ${MAX_SCENES} cảnh. Mỗi cảnh có title, description, shotType (đúng 100% theo mảng shotType bắt buộc của tập này), imagePrompt (prompt tiếng Anh vẽ ảnh 3D CGI khung BẮT ĐẦU, KHÔNG chứa lời thoại trong ngoặc kép), endImagePrompt (prompt tiếng Anh vẽ ảnh 3D CGI khung KẾT THÚC sau 8s, KHÔNG chứa lời thoại trong ngoặc kép), videoPrompt (prompt tiếng Anh cho clip 8 giây nối từ start frame sang end frame), và dialogue (mảng thoại tiếng Việt 100%).`,
      '- QUY TẮC KỸ THUẬT KHI VIẾT CÁC LOẠI `shotType` (để 100% không nhảy nhân vật hay lệch bối cảnh):',
      '  1. Mọi cảnh `wide_3`: Góc máy TOÀN CẢNH / TRUNG CẢNH RỘNG khóa tĩnh thấy đủ 3 người tách biệt rõ ràng theo chiều ngang (Trái / Giữa / Phải có khoảng thở rõ giữa đầu & vai, KHÔNG chồng lấp), tuyệt đối KHÔNG đổi góc máy hay dịch chuyển bàn ghế/đồ ăn.',
      '  2. Mọi cảnh `zoom_in_3_to_1` (luôn đi cặp với `zoom_out_1_to_3` ngay sau):',
      '     - `endImagePrompt`: Máy quay ZOOM QUANG HỌC CHẶT VÀO CẬN MẶT TỪ XƯƠNG QUAI XANH / VAI TRỞ LÊN (`tight head-and-shoulders close-up portrait`, đầu & 2 vai của ĐÚNG nhân vật đang nói chiếm 65-75% chiều rộng khung 9:16; TUYỆT ĐỐI KHÔNG lấy rộng xuống eo, đùi, tay ghế, mặt bàn hay khoảng trống 2 bên để 2 nhân vật kia tự nhiên nằm hẳn ngoài mép khung hình). Giữ nguyên hướng mặt & mảng tường/rèm ngay sau đầu họ, KHÔNG lật phòng.',
      '     - `videoPrompt`: Máy quay zoom quang học cực chậm, mượt, đều tốc độ thẳng vào cận mặt người đang nói; CHỈ mô tả biểu cảm và khẩu hình Tiếng Việt của người nói, ghi rõ 2 nhân vật còn lại ngồi/đứng YÊN TĨNH hoàn toàn tại chỗ cũ (KHÔNG viết hành động đứng dậy, đi lại, khoanh tay hay vung tay cho 2 người kia) để họ trượt mượt ra 2 mép khung hình.',
      '  3. Mọi cảnh `zoom_out_1_to_3` (luôn đứng ngay sau một cảnh `zoom_in_3_to_1`):',
      '     - QUY TẮC VÀNG KHỚP MÔI & CHỐNG NHẢY HÌNH: Người nói của cảnh `zoom_out_1_to_3` BẮT BUỘC LÀ CÙNG NHÂN VẬT đang ở trong khung cận mặt ở cuối cảnh `zoom_in_3_to_1` liền trước (nói tiếp lời chốt/giải thích nối liền mạch từ giây 0s!).',
      '     - `endImagePrompt`: Lùi thẳng về ĐÚNG 100% khung hình toàn cảnh 3 người & bố cục phòng/bàn ghế/đồ vật ban đầu — 2 nhân vật còn lại ngồi/đứng YÊN tại đúng chỗ cũ với biểu cảm sững sờ/lắng nghe (KHÔNG ai bước vào khung hình, KHÔNG cầm thêm tách trà/ấm trà mới).',
      '     - `videoPrompt`: Máy quay lùi quang học cực chậm và đều tốc độ từ cận mặt người đang nói ra toàn cảnh 3 người; 2 người kia hiện dần từ 2 mép trong tư thế đã ngồi/đứng yên (KHÔNG bước vào, KHÔNG nhảy hình, KHÔNG thêm/bớt vật dụng trên bàn).',
      '- YÊU CẦU RÕ RÀNG VỀ GIỚI TÍNH & VAI TRÒ NHÂN VẬT KHI VIẾT PROMPT TIẾNG ANH:',
      '  * Khi viết imagePrompt, endImagePrompt và videoPrompt bằng tiếng Anh, TUYỆT ĐỐI KHÔNG chỉ viết tên riêng tiếng Việt (vì AI tạo ảnh có thể nhầm giới tính con dâu thành đàn ông). BẮT BUỘC mỗi lần nhắc tên nhân vật phải ghi kèm cụm mô tả giới tính + vai trò + trang phục bằng tiếng Anh, ví dụ: "the elderly mother-in-law woman Bà Lan (60yo female in green blouse)", "the young daughter-in-law woman Mai (26yo young woman with long hair in pastel pink blouse)", "the young husband man Huy (29yo man in blue polo shirt)".',
      '- YÊU CẦU QUAN TRỌNG VỀ THOẠI (DIALOGUE):',
      '  * Bắt buộc cảnh nào cũng phải có thoại 100% bằng Tiếng Việt. Mảng dialogue của mỗi cảnh chỉ được phép chứa đúng 1 câu thoại duy nhất của 1 nhân vật (cả 3 nhân vật Mẹ chồng, Con dâu và Chồng đều phải có lượt thoại tự nhiên xuyên suốt 6 cảnh; mọi cặp `zoom_in_3_to_1` -> `zoom_out_1_to_3` BẮT BUỘC dùng CÙNG 1 người nói để khớp môi từ giây 0s).',
      '  * Mỗi câu thoại dài khoảng 24-34 từ tiếng Việt để đọc rõ ràng, sắc sảo, khớp trọn 7 đến 8 giây, tuyệt đối không có từ tiếng Anh nào.',
      'YÊU CẦU QUAN TRỌNG VỀ BỐ CỤC ĐIỆN ẢNH & TƯ THẾ NHÂN VẬT (CINEMATIC STAGING & NATURAL POSING):',
      '- TUYỆT ĐỐI KHÔNG ĐỂ CÁC NHÂN VẬT ĐỨNG DÀN HÀNG NGANG CỨNG NHẮC VÀ TUYỆT ĐỐI KHÔNG ĐỂ ĐẦU/VAI NHÂN VẬT CHỒNG LẤP NHAU.',
      '- PHÂN BỔ VỊ TRÍ RÕ RÀNG CÓ KHOẢNG THỞ NGANG (Clean Horizontal Separation):',
      '  * Bố trí tự nhiên trong phòng khách/phòng ăn: Mẹ chồng ngồi trên ghế sofa bên TRÁI; Con dâu đứng hoặc ngồi thoải mái ở khu vực GIỮA (cách rõ Mẹ chồng và Chồng để khi zoom cận mặt hoàn toàn không vướng vai hay tay của 2 người kia); Chồng ngồi trên ghế bành/ghế ăn bên PHẢI.',
      '  * Tạo chiều sâu khung hình (Layering & Depth) và ngôn ngữ cơ thể hướng về nhau tự nhiên.',
      '- Giữ tính liên tục TUYỆT ĐỐI của bối cảnh, đồ đạc & đạo cụ (STRICT SPATIAL & PROP CONTINUITY — ANTI-DUPLICATE PROPS): Trong TẤT CẢ 6 cảnh, mọi đồ đạc nội thất (bàn ăn/bàn trà, ghế, tủ, cửa sổ, rèm, tranh tường, đèn thả, chậu cây) và mọi vật dụng trên bàn (ấm trà, chén trà, đĩa trái cây, bát, đĩa, nồi) PHẢI ĐỨNG YÊN 100% NẰM TRÊN BÀN TẠI ĐÚNG VỊ TRÍ CŨ. TUYỆT ĐỐI KHÔNG viết hành động cầm/nhấc/rót ấm trà, cầm chén trà, bưng đĩa hay đổi đồ vật trên tay giữa các cảnh (vì AI sẽ làm nhân đôi chén trà hoặc dịch chuyển đồ vật). Nhân vật chỉ diễn xuất bằng biểu cảm khuôn mặt, ánh mắt, gật/lắc đầu và cử chỉ tay không tự nhiên (xòe tay giải thích, đặt tay lên ngực, đan tay lễ phép).',
      '- TUYỆT ĐỐI KHÔNG ĐƯỢC chứa bất kỳ chữ viết, bóng thoại truyện tranh, khung thoại, tên nhân vật hiển thị dưới dạng chữ, nhãn tên, phụ đề hay watermark nào trong toàn bộ baseImagePrompt, imagePrompt, endImagePrompt và videoPrompt (No text, no speech bubbles, no comic balloons, no dialogue boxes, no subtitles, no names as labels, no written words on screen, no overlay text).',
      '- KHUNG HÌNH ĐƠN TRÀN VIỀN 9:16 (Full-bleed Single Shot Only): Toàn bộ imagePrompt và endImagePrompt chỉ mô tả một bức ảnh 3D CGI đơn lẻ duy nhất tràn kín khung dọc 9:16 từ trần nhà xuống sàn nhà (full-bleed vertical 9:16 portrait, no top or bottom blur bars, no letterbox). Tuyệt đối KHÔNG viết prompt dạng chuỗi khung hình, không phân chia frame (no split screen, no collage, no panels, no triptych, no sequence).'
    ];
  }

  const parsed = await callDramaAI({
    system: systemPrompt,
    user: userPrompts.join('\n'),
    temperature: 0.9
  });

  const title = String(parsed.title || '').trim().slice(0, 200);
  if (!title) throw new Error('Drama AI returned an empty title');

  const characters = Array.isArray(parsed.characters) ? parsed.characters.slice(0, MAX_CHARACTERS) : [];
  if (characters.length < 2) throw new Error('Drama AI must return at least 2 characters');

  const scenes = Array.isArray(parsed.scenes) ? parsed.scenes.slice(0, MAX_SCENES) : [];
  if (scenes.length < 3) throw new Error('Drama AI must return at least 3 scenes');

  let sanitizedShotTypes = sanitizeDramaShotTypes(scenes, channelType);
  if (channelType !== 'sumo' && rolledStyle) {
    const presetId = rolledStyle.zoomPreset.id;
    const presetShots = rolledStyle.zoomPreset.shotTypes;
    if (presetId === 'no_zoom') {
      // Đảm bảo tập random "không zoom" giữ 100% wide_3 khóa tĩnh
      sanitizedShotTypes = new Array(scenes.length).fill('wide_3');
    } else if (scenes.length === MAX_SCENES && !sanitizedShotTypes.includes('zoom_in_3_to_1')) {
      // Nếu AI quên gắn shotType zoom dù preset có zoom, chỉ phục hồi cặp zoom khi 2 cảnh đó chung người nói để khớp môi 100%
      const restored = new Array(scenes.length).fill('wide_3');
      for (let i = 1; i < scenes.length - 2; i++) {
        if (presetShots[i] === 'zoom_in_3_to_1' && presetShots[i + 1] === 'zoom_out_1_to_3') {
          const spA = String(scenes[i]?.dialogue?.[0]?.speaker || '').trim().toLowerCase();
          const spB = String(scenes[i + 1]?.dialogue?.[0]?.speaker || '').trim().toLowerCase();
          if (spA && spA === spB) {
            restored[i] = 'zoom_in_3_to_1';
            restored[i + 1] = 'zoom_out_1_to_3';
            i++;
          }
        }
      }
      sanitizedShotTypes = restored;
    }
    logger.info(
      `[Drama] Generated script "${title}" | zoomPreset=${presetId} | actualShots=[${sanitizedShotTypes.join(',')}] | useProverbs=${rolledStyle.useProverbs}`
    );
  }

  return {
    title,
    characters: characters.map((character, index) => ({
      name: String(character?.name || '').trim().slice(0, 120) || `Nhân vật ${index + 1}`,
      age: String(character?.age ?? '').trim().slice(0, 100),
      role: String(character?.role || '').trim().slice(0, 120),
      description: String(character?.description || '').trim().slice(0, 2000),
      voiceIndex: character?.voiceIndex !== undefined && character?.voiceIndex !== null ? Number(character.voiceIndex) : index
    })),
    baseImagePrompt: String(parsed.baseImagePrompt || '').trim().slice(0, 3000),
    scenes: scenes.map((scene, index) => ({
      index,
      title: String(scene?.title || `Cảnh ${index + 1}`).trim().slice(0, 160),
      description: String(scene?.description || '').trim().slice(0, 3000),
      shotType: sanitizedShotTypes[index] || 'wide_3',
      imagePrompt: String(scene?.imagePrompt || '').trim().slice(0, 3000),
      endImagePrompt: String(scene?.endImagePrompt || '').trim().slice(0, 3000),
      videoPrompt: String(scene?.videoPrompt || '').trim().slice(0, 3000),
      dialogue: Array.isArray(scene?.dialogue) ? scene.dialogue.slice(0, 4).map(line => ({
        speaker: String(line?.speaker || '').trim().slice(0, 120),
        text: String(line?.text || '').trim().slice(0, 600)
      })).filter(line => line.text) : []
    }))
  };
}

function sanitizeDramaShotTypes(rawScenes, channelType = 'drama') {
  const count = Array.isArray(rawScenes) ? rawScenes.length : 0;
  if (count === 0) return [];
  if (channelType === 'sumo') return new Array(count).fill('wide_3');

  const VALID = new Set(['wide_3', 'zoom_in_3_to_1', 'zoom_out_1_to_3']);
  const hasExplicit = rawScenes.some(s => VALID.has(String(s?.shotType || '').trim().toLowerCase()));
  if (!hasExplicit) {
    return rawScenes.map((_, idx) => (idx === 3 && count >= 6 ? 'zoom_in_3_to_1' : (idx === 4 && count >= 6 ? 'zoom_out_1_to_3' : 'wide_3')));
  }

  // Cho phép linh hoạt 0, 1 hoặc tối đa 2 cặp zoom theo kịch bản AI,
  // nhưng luôn giữ Cảnh đầu & cuối là wide_3 và mọi zoom_in phải đi liền cặp với zoom_out.
  const out = new Array(count).fill('wide_3');
  let zoomPairs = 0;
  let i = 1;
  while (i < count - 2 && zoomPairs < 2) {
    const cur = String(rawScenes[i]?.shotType || '').trim().toLowerCase();
    const next = String(rawScenes[i + 1]?.shotType || '').trim().toLowerCase();
    if (cur === 'zoom_in_3_to_1' && next === 'zoom_out_1_to_3') {
      out[i] = 'zoom_in_3_to_1';
      out[i + 1] = 'zoom_out_1_to_3';
      zoomPairs++;
      i += 2;
      continue;
    }
    i++;
  }
  return out;
}

function normalizeDramaScript(raw) {
  const script = (raw && typeof raw === 'object') ? raw : {};
  const characters = Array.isArray(script.characters) ? script.characters.slice(0, MAX_CHARACTERS) : [];
  const rawScenes = Array.isArray(script.scenes) ? script.scenes.slice(0, MAX_SCENES) : [];
  const sanitizedShotTypes = sanitizeDramaShotTypes(rawScenes, script.channelType || 'drama');
  return {
    topic: String(script.topic || '').trim().slice(0, 300),
    title: String(script.title || '').trim().slice(0, 200),
    characters: characters.map((character, index) => ({
      name: String(character?.name || '').trim().slice(0, 120) || `Nhân vật ${index + 1}`,
      age: String(character?.age ?? '').trim().slice(0, 100),
      role: String(character?.role || '').trim().slice(0, 120),
      description: String(character?.description || '').trim().slice(0, 2000),
      voiceIndex: character?.voiceIndex !== undefined && character?.voiceIndex !== null ? Number(character.voiceIndex) : index
    })),
    baseImagePrompt: String(script.baseImagePrompt || '').trim().slice(0, 3000),
    scenes: rawScenes.map((scene, index) => ({
      index,
      title: String(scene?.title || `Cảnh ${index + 1}`).trim().slice(0, 160),
      description: String(scene?.description || '').trim().slice(0, 3000),
      shotType: sanitizedShotTypes[index] || 'wide_3',
      imagePrompt: String(scene?.imagePrompt || '').trim().slice(0, 3000),
      endImagePrompt: String(scene?.endImagePrompt || '').trim().slice(0, 3000),
      videoPrompt: String(scene?.videoPrompt || '').trim().slice(0, 3000),
      imageUrl: scene?.imageUrl || scene?.startImageUrl || null,
      startImageUrl: scene?.startImageUrl || scene?.imageUrl || null,
      endImageUrl: scene?.endImageUrl || null,
      videoUrl: scene?.videoUrl || null,
      imageTaskId: scene?.imageTaskId || null,
      startImageTaskId: scene?.startImageTaskId || scene?.imageTaskId || null,
      endImageTaskId: scene?.endImageTaskId || null,
      videoTaskId: scene?.videoTaskId || null,
      imageStatus: scene?.imageStatus || null,
      startImageStatus: scene?.startImageStatus || scene?.imageStatus || null,
      endImageStatus: scene?.endImageStatus || null,
      videoStatus: scene?.videoStatus || null,
      dialogue: Array.isArray(scene?.dialogue) ? scene.dialogue.slice(0, 4).map(line => ({
        speaker: String(line?.speaker || '').trim().slice(0, 120),
        text: String(line?.text || '').trim().slice(0, 600)
      })).filter(line => line.text) : []
    }))
  };
}

// ─── STEP 2: video job ──────────────────────────────────────────────────────
// For each scene: image → 8s video, then generate Vietnamese TTS for the
// dialogue and overlay it on the clip, then concatenate all clips.

async function waitForAudioOutput(jobUid) {
  const deadline = Date.now() + AUDIO_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const jobs = await audioClient.listJobs().catch(() => []);
    const match = jobs.find(job => job.jobUid === jobUid);
    if (match) {
      const status = String(match.status || '');
      if (/FAIL|ERROR/i.test(status)) {
        throw new Error(`Audio generation failed (${status})`);
      }
      if (match.outputUrl) {
        return match.outputUrl.startsWith('http')
          ? match.outputUrl
          : `${audioClient.BASE_URL}${match.outputUrl}`;
      }
    }
    await sleep(TASK_POLL_INTERVAL_MS);
  }
  throw new Error(`Audio generation timed out for ${jobUid}`);
}

async function checkUrlExists(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) return false;
  try {
    const res = await fetch(url, { method: 'HEAD' });
    return res.status !== 404;
  } catch (error) {
    logger.warn(`[Drama] Error checking URL existence for ${url}: ${error.message}`);
    return false;
  }
}

async function generateDialogueAudio(text, voiceIndex = 0) {
  const jobUid = await audioClient.createJob(text, 'vi', Number(voiceIndex));
  await audioClient.startJob(jobUid);
  logger.info(`[Drama] TTS job ${jobUid} started for ${String(text).slice(0, 40)}...`);
  return waitForAudioOutput(jobUid);
}

async function downloadFile(url, destination) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Download failed (${response.status}) for ${url}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    await fsp.writeFile(destination, buffer);
  } finally {
    clearTimeout(timeout);
  }
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const childProcess = spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timeout = setTimeout(() => {
      childProcess.kill('SIGKILL');
      reject(new Error('ffmpeg concatenation timed out'));
    }, FFMPEG_TIMEOUT_MS);
    childProcess.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    childProcess.on('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    childProcess.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr}`));
    });
  });
}

// Overlay an audio file on top of a silent video clip (audio length matches clip).
async function muxAudioIntoTemp(clipPath, audioPath, outputPath) {
  try {
    await runFfmpeg([
      '-y', '-i', clipPath, '-i', audioPath,
      '-filter_complex', '[1:a]apad=pad_dur=1[a]',
      '-map', '0:v', '-map', '[a]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
      '-shortest', '-movflags', '+faststart', outputPath
    ]);
  } catch (error) {
    logger.warn(`[Drama] Fast mux failed (${error.message}), retrying with transcode...`);
    await runFfmpeg([
      '-y', '-i', clipPath, '-i', audioPath,
      '-filter_complex', '[1:a]apad=pad_dur=1[a]',
      '-map', '0:v', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k',
      '-shortest', '-movflags', '+faststart', outputPath
    ]);
  }
}

// If a scene has multiple dialogue lines, merge them into one audio track.
async function mergeDialogues(clipPath, dialogue, tempDir, sceneIndex) {
  if (!Array.isArray(dialogue) || dialogue.length === 0) return null;
  const audioPaths = [];
  for (let lineIndex = 0; lineIndex < dialogue.length; lineIndex++) {
    const line = dialogue[lineIndex];
    if (!line.text) continue;
    const audioPath = path.join(tempDir, `scene${sceneIndex}-line${lineIndex}.wav`);
    const url = await generateDialogueAudio(line.text, line.voiceIndex ?? 0);
    await downloadFile(url, audioPath);
    audioPaths.push(audioPath);
  }
  if (audioPaths.length === 0) return null;
  if (audioPaths.length === 1) return audioPaths[0];

  const mergedPath = path.join(tempDir, `scene${sceneIndex}-merged.m4a`);
  const listPath = path.join(tempDir, `scene${sceneIndex}-list.txt`);
  await fsp.writeFile(listPath, audioPaths.map(audioPath => `file '${audioPath}'`).join('\n'));
  try {
    await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c:a', 'aac', '-b:a', '128k', mergedPath]);
  } catch (error) {
    logger.warn(`[Drama] Audio merge failed (${error.message}), retrying with resample...`);
    await runFfmpeg([
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-ar', '24000', '-ac', '1',
      '-c:a', 'aac', '-b:a', '128k', mergedPath
    ]);
  }
  return mergedPath;
}

async function concatenateClips(jobId, clipPaths) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), `drama-${jobId}-`));
  try {
    const concatPath = path.join(tempDir, 'concat.txt');
    const outputPath = path.join(tempDir, 'final.mp4');
    await fsp.writeFile(concatPath, clipPaths.map(clipPath => `file '${clipPath}'`).join('\n'));
    try {
      await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', concatPath, '-c', 'copy', '-movflags', '+faststart', outputPath]);
    } catch (error) {
      logger.warn(`[Drama] Stream-copy concat failed (${error.message}), retrying with transcoding...`);
      await runFfmpeg([
        '-y', '-f', 'concat', '-safe', '0', '-i', concatPath,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=30,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath
      ]);
    }
    const output = await fsp.readFile(outputPath);
    return uploadToR2(output, `meo3/drama/${jobId}.mp4`, 'video/mp4');
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function resolveDramaParallelLimit(job) {
  if (!job) return 1;
  if (Number(job.maxParallel || 0) >= 5) return 5;
  const email = String(job.userEmail || '').toLowerCase();
  if (email.includes('traderfinn0312')) return 5;
  const rawUid = String(job.userId || '').trim();
  if (!rawUid || rawUid === 'anonymous') return 1;
  try {
    const supaSub = await getSupabaseUserSubscription(rawUid, email);
    if (supaSub && (supaSub.isAdmin || supaSub.hasUltra5xAccess || supaSub.tier === 'ultra_999k')) {
      return 5;
    }
  } catch (_) {}
  try {
    const cleanUid = rawUid.replace(/^aqua_(?:food_|fashion_)?/, '');
    if (cleanUid) {
      const userDoc = await db.collection('users').doc(cleanUid).get();
      if (userDoc.exists) {
        const d = userDoc.data() || {};
        const isExpired = Boolean(d.expiryDate && Number(d.expiryDate) < Date.now());
        if (d.isAdmin === true || (!isExpired && d.tier === 'ultra_999k')) {
          return 5;
        }
      }
    }
  } catch (_) {}
  return 1;
}

async function runDramaJob(jobId) {
  const jobRef = db.collection('drama_jobs').doc(jobId);
  let failedSceneIndex = null;
  let completedFinalUrl = null;
  try {
    let snapshot = await jobRef.get();
    if (!snapshot.exists || TERMINAL_JOB_STATUSES.has(snapshot.data().status)) return;
    let job = snapshot.data();
    // Guard: sumo jobs must only be processed by sumo.js, not drama pipeline
    if (job.channelType === 'sumo') return;

    // Async Quick-Start: tự viết kịch bản 6 cảnh ở nền để API phản hồi ngay <0.5s (tránh Safari/iOS timeout "Load failed")
    if (job.status === 'generating_script' || !Array.isArray(job.scenes) || job.scenes.length === 0) {
      logger.info(`[Drama] Generating script in background for quick-start job ${jobId}...`);
      const draft = await generateDramaScript({
        topic: job.topic || '',
        channelType: job.channelType || 'drama'
      });
      const latestSnap = await jobRef.get();
      if (!latestSnap.exists || TERMINAL_JOB_STATUSES.has(latestSnap.data().status)) {
        if (job.scriptId) {
          await db.collection('drama_scripts').doc(job.scriptId).delete().catch(() => {});
        }
        logger.info(`[Drama] Quick-start job ${jobId} was cancelled during script generation.`);
        return;
      }
      const normalized = normalizeDramaScript(draft);
      const nowTs = Date.now();
      const initializedScenes = normalized.scenes.map((scene, index) => ({
        index,
        title: scene.title,
        description: scene.description,
        shotType: scene.shotType || (index === 3 ? 'zoom_in_3_to_1' : (index === 4 ? 'zoom_out_1_to_3' : 'wide_3')),
        imagePrompt: scene.imagePrompt,
        endImagePrompt: scene.endImagePrompt || '',
        videoPrompt: scene.videoPrompt,
        dialogue: scene.dialogue,
        imageUrl: null,
        startImageUrl: null,
        endImageUrl: null,
        imageTaskId: null,
        startImageTaskId: null,
        endImageTaskId: null,
        videoTaskId: null,
        videoUrl: null,
        audioStatus: null,
        status: 'pending',
        error: null
      }));
      if (job.scriptId) {
        await db.collection('drama_scripts').doc(job.scriptId).set({
          userId: job.userId,
          userEmail: job.userEmail || '',
          topic: job.topic || '',
          channelType: job.channelType || 'drama',
          ...normalized,
          episodeCount: job.episodeNumber || 1,
          status: 'draft',
          createdAt: job.createdAt || nowTs,
          updatedAt: nowTs
        }, { merge: true });
      }
      await jobRef.update({
        title: normalized.title,
        characters: normalized.characters,
        baseImagePrompt: normalized.baseImagePrompt,
        scenes: initializedScenes,
        status: 'queued',
        progress: 12,
        updatedAt: nowTs
      });
      logger.success(`[Drama] Background script ready for job ${jobId}: ${normalized.title} (${initializedScenes.length} scenes)`);
      snapshot = await jobRef.get();
      job = snapshot.data();
    }

    const totalSteps = job.scenes.length * 3;
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), `drama-${jobId}-`));
    const clipPaths = [];
    const parallelLimit = await resolveDramaParallelLimit(job);
    logger.info(`[Drama] Job ${jobId} started (${job.scenes.length} scenes, parallelLimit=${parallelLimit})`);

    try {
      // Process scenes with Start-to-End frame chaining:
      // - Scene 1 (index 0): startImage is generated via AI.
      // - Scene N (index > 0): startImage is the endImage of Scene N-1 (chained).
      // - Each scene's endImage is generated via Image-to-Image using its startImage as reference.
      // - Normal tier (parallelLimit = 1): each scene renders video sequentially.
      // - Ultra 5x (parallelLimit = 5): image chain runs seamlessly while scene videos fire immediately in parallel (up to 5 streams)!
      const sceneImagePairs = [];
      const videoPromises = [];
      let activeVideoSlots = 0;
      const videoWaiters = [];
      const acquireVideoSlot = async () => {
        while (activeVideoSlots >= parallelLimit) {
          await new Promise(resolve => videoWaiters.push(resolve));
        }
        activeVideoSlots++;
      };
      const releaseVideoSlot = () => {
        activeVideoSlots = Math.max(0, activeVideoSlots - 1);
        const next = videoWaiters.shift();
        if (next) next();
      };
      let completedVideosCount = 0;
      let firstVideoError = null;

      for (let index = 0; index < job.scenes.length; index++) {
        if (firstVideoError) break;
        failedSceneIndex = index;
        snapshot = await jobRef.get();
        job = snapshot.data();
        if (job.status === 'failed') {
          logger.info(`[Drama] Job ${jobId} aborted in scene ${index + 1} due to cancellation.`);
          return;
        }
        let scene = job.scenes[index];

        // 1. Get or generate the start image for this scene
        let startImageUrl = scene.startImageUrl || scene.imageUrl;
        const startImgExists = await checkUrlExists(startImageUrl);
        if (!startImageUrl || !startImgExists) {
          startImageUrl = null;
          if (index === 0) {
            // Scene 1: Generate initial still image
            const referenceImages = [];
            if (job.channelType === 'sumo') {
              referenceImages.push(
                'https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/bin_character.jpg',
                'https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/sumo_character.jpg'
              );
              const promptLower = String(scene.imagePrompt || '').toLowerCase();
              if (promptLower.includes('mother') || promptLower.includes('mom') || promptLower.includes('mẹ')) {
                referenceImages.push('https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/mother_character.jpg');
              }
              if (promptLower.includes('gac huou non sumo') || promptLower.includes('sumo non') || promptLower.includes('pouch') || promptLower.includes('product') || promptLower.includes('package')) {
                referenceImages.push('https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/sumo_product.jpg');
              }
            }

            const imageResult = await runChildTaskWithRetry({
              jobRef,
              job: { ...job, characters: job.characters || [] },
              sceneIndex: index,
              taskType: 'startImage',
              prompt: buildScenePrompt(job, scene, 'startImage', index),
              extraTaskData: {
                userId: job.userId,
                email: job.userEmail || null,
                type: 'image',
                status: 'pending',
                aspectRatio: '9:16',
                model: 'nano_banana_2',
                count: 1,
                referenceImages,
                dramaJobId: jobId,
                priorityStreams: parallelLimit,
                sceneIndex: index,
                createdAt: Date.now()
              },
              timeoutMs: IMAGE_TIMEOUT_MS,
              stageStatus: 'start_image_processing',
              progressUpdate: {
                status: 'generating',
                currentScene: index + 1,
                progress: parallelLimit > 1 ? 15 : Math.round(((index * 3) / totalSteps) * 100)
              }
            });
            startImageUrl = imageResult.url;
            scene.startImageUrl = startImageUrl;
            scene.imageUrl = startImageUrl;
            await updateScene(jobRef, index, {
              startImageUrl,
              imageUrl: startImageUrl,
              startImageStatus: 'completed',
              imageStatus: 'completed',
              status: 'start_image_completed'
            }, {
              progress: parallelLimit > 1 ? 18 : Math.round(((index * 3 + 0.8) / totalSteps) * 100)
            });
          } else {
            // Scene N (N > 0): Start image chained from endImage of previous scene!
            const prevScene = job.scenes[index - 1];
            startImageUrl = sceneImagePairs[index - 1]?.endImageUrl || prevScene?.endImageUrl || prevScene?.imageUrl || null;
            if (!startImageUrl && prevScene?.videoUrl) {
              // Fallback: extract last frame from previous video if endImageUrl is missing
              logger.info(`[Drama] Extracting last frame from scene ${index} video: ${prevScene.videoUrl}`);
              const prevVideoPath = path.join(tempDir, `prev-clip-${index}.mp4`);
              const lastFramePath = path.join(tempDir, `last-frame-${index}.png`);
              await downloadFile(prevScene.videoUrl, prevVideoPath);
              await runFfmpeg([
                '-y',
                '-sseof', '-0.1',
                '-i', prevVideoPath,
                '-vframes', '1',
                '-q:v', '2',
                lastFramePath
              ]);
              const lastFrameBuffer = await fsp.readFile(lastFramePath);
              startImageUrl = await uploadToR2(lastFrameBuffer, `meo3/images/${jobId}_scene_${index + 1}_start_image.png`, 'image/png');
            }
            if (!startImageUrl) {
              throw new Error(`Cảnh ${index} chưa có ảnh kết thúc hoặc video để làm ảnh bắt đầu cho cảnh ${index + 1}`);
            }
            scene.startImageUrl = startImageUrl;
            scene.imageUrl = startImageUrl;
            await updateScene(jobRef, index, {
              startImageUrl,
              imageUrl: startImageUrl,
              startImageStatus: 'completed',
              imageStatus: 'completed',
              status: 'start_image_completed'
            }, parallelLimit > 1 ? {} : {
              progress: Math.round(((index * 3 + 0.8) / totalSteps) * 100)
            });
            logger.success(`[Drama] Scene ${index + 1} startImage chained from Scene ${index}: ${startImageUrl}`);
          }
        }

        // 2. Generate End Image for this scene via I2I referencing startImageUrl
        snapshot = await jobRef.get();
        job = snapshot.data();
        if (job.status === 'failed') {
          logger.info(`[Drama] Job ${jobId} aborted before end image of scene ${index + 1} due to cancellation.`);
          return;
        }
        scene = job.scenes[index];
        let endImageUrl = scene.endImageUrl;
        const endImgExists = await checkUrlExists(endImageUrl);
        if (!endImageUrl || !endImgExists) {
          const rawShotType = String(scene?.shotType || '').trim().toLowerCase();
          const isZoomOutScene = rawShotType === 'zoom_out_1_to_3' || (!rawShotType && index === 4);
          let endRefImages = [startImageUrl];
          let hasWideAnchor = false;
          if (isZoomOutScene && index > 0) {
            const wideAnchorUrl =
              sceneImagePairs[index - 1]?.startImageUrl ||
              job.scenes[index - 1]?.startImageUrl ||
              job.scenes[index - 1]?.imageUrl ||
              sceneImagePairs[0]?.endImageUrl ||
              job.scenes[0]?.endImageUrl ||
              sceneImagePairs[0]?.startImageUrl ||
              job.scenes[0]?.startImageUrl ||
              job.scenes[0]?.imageUrl ||
              null;
            if (wideAnchorUrl && wideAnchorUrl !== startImageUrl) {
              // Đặt ảnh toàn cảnh gốc (wideAnchorUrl) làm Reference Image 1 để khóa cứng 100% bố cục phòng & đồ đạc,
              // và đặt ảnh cận startImageUrl làm Reference Image 2 để nối biểu cảm/nhân vật mượt mà
              endRefImages = [wideAnchorUrl, startImageUrl];
              hasWideAnchor = true;
            }
          }

          const endImageResult = await runChildTaskWithRetry({
            jobRef,
            job: { ...job, characters: job.characters || [] },
            sceneIndex: index,
            taskType: 'endImage',
            prompt: buildScenePrompt(job, scene, 'endImage', index, { hasWideAnchor }),
            extraTaskData: {
              userId: job.userId,
              email: job.userEmail || null,
              type: 'image',
              status: 'pending',
              aspectRatio: '9:16',
              model: 'nano_banana_2',
              count: 1,
              referenceImages: endRefImages,
              dramaJobId: jobId,
              priorityStreams: parallelLimit,
              sceneIndex: index,
              createdAt: Date.now()
            },
            timeoutMs: IMAGE_TIMEOUT_MS,
            stageStatus: 'end_image_processing',
            progressUpdate: parallelLimit > 1
              ? { status: 'generating', currentScene: index + 1 }
              : {
                  status: 'generating',
                  currentScene: index + 1,
                  progress: Math.round(((index * 3 + 1) / totalSteps) * 100)
                }
          });
          endImageUrl = endImageResult.url;
          scene.endImageUrl = endImageUrl;
          await updateScene(jobRef, index, {
            endImageUrl,
            endImageStatus: 'completed',
            status: 'end_image_completed'
          }, parallelLimit > 1 ? {
            progress: Math.max(20, Math.min(45, Math.round(18 + ((index + 1) / job.scenes.length) * 27)))
          } : {
            progress: Math.round(((index * 3 + 1.8) / totalSteps) * 100)
          });
          logger.success(`[Drama] Scene ${index + 1} endImage generated via I2I: ${endImageUrl}`);
        }

        sceneImagePairs[index] = { startImageUrl, endImageUrl };

        // 3. Generate Video for this scene with startImage & endImage attached
        if (parallelLimit > 1) {
          // Ultra 5x: bắn luôn video cảnh này vào pool chạy song song (tối đa 5 luồng cùng lúc)
          const sceneIdxCopy = index;
          const startImgCopy = startImageUrl;
          const endImgCopy = endImageUrl;
          const sceneObjCopy = { ...scene, startImageUrl: startImgCopy, endImageUrl: endImgCopy };
          const jobCopy = { ...job, characters: job.characters || [] };

          const videoTaskPromise = (async () => {
            await acquireVideoSlot();
            try {
              if (firstVideoError) return;
              const liveSnap = await jobRef.get();
              const liveJob = liveSnap.exists ? liveSnap.data() : null;
              if (!liveJob || liveJob.status === 'failed') {
                logger.info(`[Drama][Ultra 5x] Job ${jobId} aborted before video of scene ${sceneIdxCopy + 1}.`);
                return;
              }
              const liveScene = (liveJob.scenes || [])[sceneIdxCopy] || sceneObjCopy;
              let videoUrl = liveScene.videoUrl;
              const vidExists = await checkUrlExists(videoUrl);
              if (!videoUrl || !vidExists) {
                const videoResult = await runChildTaskWithRetry({
                  jobRef,
                  job: jobCopy,
                  sceneIndex: sceneIdxCopy,
                  taskType: 'video',
                  prompt: buildScenePrompt(jobCopy, liveScene, 'video', sceneIdxCopy),
                  extraTaskData: {
                    userId: job.userId,
                    email: job.userEmail || null,
                    type: 'video',
                    status: 'pending',
                    aspectRatio: '9:16',
                    model: 'veo_3_1_lite',
                    count: 1,
                    durationSeconds: 8,
                    startImage: startImgCopy,
                    endImage: endImgCopy,
                    dramaJobId: jobId,
                    priorityStreams: parallelLimit,
                    sceneIndex: sceneIdxCopy,
                    createdAt: Date.now()
                  },
                  timeoutMs: VIDEO_TIMEOUT_MS,
                  stageStatus: 'video_processing',
                  maxAttempts: 4,
                  progressUpdate: { status: 'generating' }
                });
                completedVideosCount++;
                const pct = Math.min(93, Math.round(45 + (completedVideosCount / job.scenes.length) * 48));
                await updateScene(jobRef, sceneIdxCopy, {
                  videoUrl: videoResult.url,
                  videoStatus: 'completed',
                  status: 'video_completed'
                }, { progress: pct });
                logger.success(`[Drama][Ultra 5x] Scene ${sceneIdxCopy + 1} video completed (${completedVideosCount}/${job.scenes.length}): ${videoResult.url}`);
              } else {
                completedVideosCount++;
              }
            } catch (vidErr) {
              if (!firstVideoError) {
                firstVideoError = vidErr;
                failedSceneIndex = sceneIdxCopy;
              }
              throw vidErr;
            } finally {
              releaseVideoSlot();
            }
          })();
          videoPromises.push(videoTaskPromise);
        } else {
          snapshot = await jobRef.get();
          job = snapshot.data();
          if (job.status === 'failed') {
            logger.info(`[Drama] Job ${jobId} aborted before video of scene ${index + 1} due to cancellation.`);
            return;
          }
          scene = job.scenes[index];
          let videoUrl = scene.videoUrl;
          const vidExists = await checkUrlExists(videoUrl);
          if (!videoUrl || !vidExists) {
            const videoResult = await runChildTaskWithRetry({
              jobRef,
              job: { ...job, characters: job.characters || [] },
              sceneIndex: index,
              taskType: 'video',
              prompt: buildScenePrompt(job, scene, 'video', index),
              extraTaskData: {
                userId: job.userId,
                email: job.userEmail || null,
                type: 'video',
                status: 'pending',
                aspectRatio: '9:16',
                model: 'veo_3_1_lite',
                count: 1,
                durationSeconds: 8,
                startImage: startImageUrl,
                endImage: endImageUrl,
                dramaJobId: jobId,
                sceneIndex: index,
                createdAt: Date.now()
              },
              timeoutMs: VIDEO_TIMEOUT_MS,
              stageStatus: 'video_processing',
              maxAttempts: 4,
              progressUpdate: {
                status: 'generating',
                currentScene: index + 1,
                progress: Math.round(((index * 3 + 2) / totalSteps) * 100)
              }
            });
            scene.videoUrl = videoResult.url;
            await updateScene(jobRef, index, {
              videoUrl: videoResult.url,
              videoStatus: 'completed',
              status: 'video_completed'
            }, {
              progress: Math.round(((index * 3 + 2.8) / totalSteps) * 100)
            });
            logger.success(`[Drama] Scene ${index + 1} video generated: ${videoResult.url}`);
          }
        }
      }

      if (videoPromises.length > 0) {
        logger.info(`[Drama][Ultra 5x] Job ${jobId} đã xong toàn bộ ảnh nối khung — đang chờ ${videoPromises.length} luồng video song song hoàn tất...`);
        const settled = await Promise.allSettled(videoPromises);
        const firstRejected = settled.find(r => r.status === 'rejected');
        if (firstVideoError || firstRejected) {
          throw firstVideoError || firstRejected.reason;
        }
      }

      // Phase 3: dialogue TTS bypassed. Direct clip compilation using Veo3 native audio.
      for (let index = 0; index < job.scenes.length; index++) {
        failedSceneIndex = index;
        snapshot = await jobRef.get();
        job = snapshot.data();
        if (job.status === 'failed') {
          logger.info(`[Drama] Job ${jobId} aborted in Phase 3 scene ${index + 1} due to cancellation.`);
          return;
        }
        const scene = job.scenes[index];
        const clipPath = path.join(tempDir, `clip-${String(index).padStart(2, '0')}.mp4`);
        await downloadFile(scene.videoUrl, clipPath);
        clipPaths.push(clipPath);
        await updateScene(jobRef, index, { audioStatus: 'none', status: 'completed' });
      }

      snapshot = await jobRef.get();
      job = snapshot.data();
      if (job.finalUrl) {
        await jobRef.update({ status: 'completed', progress: 100, completedAt: Date.now(), updatedAt: Date.now() });
        await recordDramaEpisode(jobRef, job).catch(() => {});
        return;
      }
      if (clipPaths.some(clipPath => !clipPath)) throw new Error('Not all scenes have completed video clips');
      await jobRef.update({ status: 'concatenating', currentScene: null, updatedAt: Date.now() });
      const finalUrl = await concatenateClips(jobId, clipPaths);
      await jobRef.update({
        status: 'completed',
        progress: 100,
        finalUrl,
        error: null,
        completedAt: Date.now(),
        updatedAt: Date.now()
      });
      completedFinalUrl = finalUrl;
      const completedJob = { ...job, status: 'completed', progress: 100, finalUrl, completedAt: Date.now() };
      await recordDramaEpisode(jobRef, completedJob).catch((e) => logger.warn(`[Drama] recordDramaEpisode warning: ${e?.message || e}`));
      if (job.userId && !String(job.userId).startsWith('aqua_')) {
        const firstScene = Array.isArray(job.scenes) && job.scenes[0] ? job.scenes[0] : {};
        const now = Date.now();
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (uuidRegex.test(String(job.userId))) {
          try {
            const mergedTaskId = `task_${now}_drama_${Math.random().toString(36).substring(2, 7)}`;
            const { error: supaInsertErr } = await supabase.from('tasks').insert({
              id: mergedTaskId,
              user_id: String(job.userId),
              user_email: job.userEmail || null,
              type: 'video',
              status: 'completed',
              aspect_ratio: '9:16',
              model: 'mother-in-law',
              count: 1,
              duration_seconds: Math.max(16, (Array.isArray(job.scenes) ? job.scenes.length : 6) * 8),
              start_image: firstScene.startImageUrl || firstScene.imageUrl || null,
              prompt: `Phim Mẹ chồng nàng dâu (Tập ${job.episodeNumber || 1}): ${job.title || ''}`,
              media_url: finalUrl,
              media: [{ mediaId: mergedTaskId, status: 'success', url: finalUrl }],
              progress: 100,
              created_at: now,
              updated_at: now,
              app: 'meo3'
            });
            if (supaInsertErr) {
              logger.warn(`[Drama] Supabase merged task insert warning: ${supaInsertErr.message || supaInsertErr}`);
            }
          } catch (e) {
            logger.warn(`[Drama] Supabase merged task insert warning: ${e?.message || e}`);
          }
        }
        try {
          await db.collection('tasks').add({
            userId: job.userId,
            email: job.userEmail || null,
            type: 'video',
            status: 'completed',
            aspectRatio: '9:16',
            model: 'mother-in-law',
            count: 1,
            durationSeconds: Math.max(16, (Array.isArray(job.scenes) ? job.scenes.length : 6) * 8),
            startImage: firstScene.startImageUrl || firstScene.imageUrl || null,
            prompt: `Phim Mẹ chồng nàng dâu (Tập ${job.episodeNumber || 1}): ${job.title || ''}`,
            mediaUrl: finalUrl,
            dramaJobId: jobId,
            isMergedEpisode: true,
            createdAt: now,
            completedAt: now
          });
        } catch (e) {
          logger.warn(`[Drama] Firestore merged task insert warning: ${e?.message || e}`);
        }
      }
      logger.success(`[Drama] Job ${jobId} completed: ${finalUrl}`);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (error) {
    if (completedFinalUrl) {
      logger.warn(`[Drama] Post-completion warning for already-completed job ${jobId}: ${error?.message || error}`);
      return;
    }
    logger.error(`[Drama] Job ${jobId} failed`, error);
    const rawMsg = String(error?.message || 'Tạo video thất bại, vui lòng thử lại.');
    let friendlyMsg = rawMsg;
    if (failedSceneIndex === null && /aborted|timeout|fetch|socket|ECONN|502|504/i.test(rawMsg)) {
      friendlyMsg = 'AI đang bận khi sáng tác kịch bản, vui lòng bấm Tạo video lại sau ít giây nhé!';
    } else if (/supabase|is not a function|TypeError|ReferenceError|SyntaxError|Cannot read propert|aidancing|meo3|flow/i.test(rawMsg)) {
      friendlyMsg = 'Hệ thống gặp sự cố tạm thời khi dựng video, vui lòng bấm Tạo video lại nhé!';
    }
    const update = { status: 'failed', error: friendlyMsg, failedAt: Date.now(), updatedAt: Date.now() };
    await jobRef.set(update, { merge: true }).catch(() => {});
    if (failedSceneIndex === null) {
      // Dọn placeholder script rỗng nếu thất bại ngay lúc viết kịch bản
      try {
        const failedJobSnap = await jobRef.get();
        const sid = failedJobSnap.exists ? failedJobSnap.data()?.scriptId : null;
        if (sid) {
          const sSnap = await db.collection('drama_scripts').doc(sid).get();
          if (sSnap.exists && sSnap.data()?.status === 'generating') {
            await db.collection('drama_scripts').doc(sid).delete().catch(() => {});
          }
        }
      } catch (_) {}
    } else {
      await updateScene(jobRef, failedSceneIndex, { status: 'failed', error: friendlyMsg }).catch(() => {});
    }
  }
}

function resolveVoiceIndex(characters, speakerName) {
  const name = String(speakerName || '').trim().toLowerCase();
  const character = characters.find(character => String(character.name || '').trim().toLowerCase() === name);
  if (character && character.voiceIndex !== undefined && character.voiceIndex !== null) {
    return Number(character.voiceIndex);
  }
  const index = characters.findIndex(character => String(character.name || '').trim().toLowerCase() === name);
  return index >= 0 ? index : 0;
}

function getCharacterPositionLabel(job, scene, speakerName) {
  const name = String(speakerName || '').trim().toLowerCase();
  const characters = Array.isArray(job.characters) ? job.characters : [];
  const charObj = characters.find(c => String(c.name || '').trim().toLowerCase() === name);
  
  // 1. Determine descriptor (gender/age)
  let descriptor = 'person';
  if (charObj) {
    const role = String(charObj.role || '').toLowerCase();
    const desc = String(charObj.description || '').toLowerCase();
    const charName = String(charObj.name || '').toLowerCase();
    
    if (role.includes('mẹ') || role.includes('bà') || charName.includes('bà') || desc.includes('bà') || desc.includes('elderly woman') || desc.includes('old woman')) {
      descriptor = 'elderly woman';
    } else if (role.includes('con dâu') || role.includes('vợ') || charName.includes('lan') || role.includes('nữ') || desc.includes('young woman') || desc.includes('girl')) {
      descriptor = 'young woman';
    } else if (role.includes('chồng') || role.includes('con trai') || charName.includes('huy') || role.includes('nam') || desc.includes('young man') || desc.includes('boy')) {
      descriptor = 'young man';
    } else if (role.includes('bố') || role.includes('cha') || role.includes('ông') || desc.includes('elderly man') || desc.includes('old man')) {
      descriptor = 'elderly man';
    } else if (role.includes('nữ') || desc.includes('woman') || desc.includes('female')) {
      descriptor = 'woman';
    } else if (role.includes('nam') || desc.includes('man') || desc.includes('male')) {
      descriptor = 'man';
    }
  }

  // 2. Find position & posture from scene text
  const fullText = [
    scene.videoPrompt,
    scene.imagePrompt,
    scene.description,
    job.baseImagePrompt
  ].filter(Boolean).join(' ').toLowerCase();

  let position = '';
  const nameIdx = fullText.indexOf(name);
  if (nameIdx >= 0) {
    const windowText = fullText.slice(Math.max(0, nameIdx - 40), Math.min(fullText.length, nameIdx + 60));
    if (windowText.includes('left')) {
      position = 'on the left side';
    } else if (windowText.includes('right')) {
      position = 'on the right side';
    } else if (windowText.includes('sofa') || windowText.includes('couch')) {
      position = 'on the sofa';
    } else if (windowText.includes('table')) {
      position = 'by the table';
    } else if (windowText.includes('counter')) {
      position = 'by the counter';
    }
  }

  if (!position) {
    if (fullText.includes(`${name} on the left`) || fullText.includes('on the left')) {
      position = 'on the left side';
    } else if (fullText.includes(`${name} on the right`) || fullText.includes('on the right')) {
      position = 'on the right side';
    }
  }

  if (!position && charObj) {
    const charIdx = characters.indexOf(charObj);
    position = charIdx === 0 ? 'on the left' : 'on the right';
  }

  // Detect posture: sitting, leaning, kneeling, or standing
  let posture = 'standing';
  const charContext = nameIdx >= 0 
    ? fullText.slice(Math.max(0, nameIdx - 50), Math.min(fullText.length, nameIdx + 80))
    : fullText;
  if (charContext.includes('sit') || charContext.includes('seated') || charContext.includes('sofa') || charContext.includes('couch') || charContext.includes('chair') || charContext.includes('armchair')) {
    posture = 'sitting';
  } else if (charContext.includes('lean')) {
    posture = 'leaning';
  } else if (charContext.includes('kneel')) {
    posture = 'kneeling';
  }

  return `the ${descriptor} ${posture} ${position || 'in the scene'}`.replace(/\s+/g, ' ').trim();
}

function sanitizeDramaPromptForFlow(rawText) {
  return String(rawText || '')
    .replace(/\b(photorealistic|realistic textures|realistic lighting|live-action|photograph)\b/gi, '3D animated CGI')
    .replace(/\b(3D\s+)?(Disney\/Pixar|Pixar\/Disney|Pixar|Disney)\b/gi, '3D animated CGI')
    .replace(/\b(3D\s+animated\s+CGI\s*){2,}/gi, '3D animated CGI ')
    .replace(/\b(quivering\s+lips?|trembling\s+lips?)\b/gi, 'expressive speaking lips')
    .replace(/\b(crying|weeping|sobbing|in\s+tears|holding\s+back\s+tears|wiping\s+tears|tears|tearfully|tearful)\b/gi, 'expressive emotional look')
    .replace(/\b(scolding|yelling|shouting|screaming|berating|insulting|humiliating|abusing|bullying)\b/gi, 'speaking expressively')
    .replace(/\b(furious|furiously|angry|angrily|hostile|cruel|fierce|glaring)\b/gi, 'serious composed')
    .replace(/\b(sternly|coldly|harshly|stiffly|bitterly)\b/gi, 'attentively')
    .replace(/\b(stern|harsh|cold|bitter)\b/gi, 'serious')
    .replace(/\b(distressed|humiliated|ashamed|suffering|miserable|heartbroken|devastated)\b/gi, 'thoughtful')
    .replace(/\b(nervously|anxiously|fearfully|timidly|sadly)\b/gi, 'politely')
    .replace(/\b(nervous|anxious|fearful|timid|tense|upset|sad)\b/gi, 'attentive')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeDialogueForFlow(rawDialogue) {
  return String(rawDialogue || '')
    .replace(/đàn bà con gái mà/gi, 'làm dâu trong nhà mà')
    .replace(/chê bai/gi, 'nhắc nhở')
    .replace(/vô dụng/gi, 'vụng về')
    .replace(/ăn bám/gi, 'phụ thuộc')
    .replace(/hành hạ/gi, 'làm khó')
    .replace(/cay nghiệt/gi, 'khắt khe')
    .replace(/chấp nhặt/gi, 'để ý')
    .replace(/tội nghiệp/gi, 'thương')
    .replace(/tủi thân/gi, 'chạnh lòng')
    .replace(/khóc lóc|rơi nước mắt/gi, 'buồn lòng')
    .replace(/cút khỏi/gi, 'ra khỏi')
    .replace(/mất dạy|ngu dốt/gi, 'thiếu ý tứ')
    .trim();
}

function stripQuotedDialogueForStillImage(rawText) {
  return String(rawText || '')
    // Xóa lời thoại trích dẫn trong ngoặc kép để model vẽ ảnh TUYỆT ĐỐI không sinh bóng thoại truyện tranh
    .replace(/(?:saying|speaking|exclaiming|replying|declaring|asking|whispering|stating|adding)?\s*[:,]?\s*["“«][^"”»]*[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ][^"”»]*["”»]/gi, '')
    .replace(/(?:saying|speaking|exclaiming|replying|declaring|asking|whispering|stating)\s*[:,]?\s*["“«][^"”»]{4,350}["”»]/gi, 'speaking expressively')
    .replace(/["“«][^"”»]{25,350}["”»]/g, '')
    .replace(/\b(speech\s+bubbles?|comic\s+balloons?|talk\s+bubbles?|dialogue\s+box(?:es)?|thought\s+bubbles?|caption\s+box(?:es)?)\b/gi, '')
    .replace(/\s+([.,;!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeLightingForWarmNatural(rawText) {
  return String(rawText || '')
    .replace(/\b(dramatic\s+contrast|high[- ]contrast|dramatic\s+lighting|dramatic\s+shadows?|moody\s+shadows?)\b/gi, 'warm cozy balanced natural lighting')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeVideoMotionForCleanLens(rawText, isZoomScene = false) {
  let out = String(rawText || '')
    .replace(/\b(dramatic\s+zoom|snap\s+zoom|crash\s+zoom|whip\s+zoom|sudden\s+zoom|quick\s+zoom)\b/gi, 'gentle steady optical zoom')
    .replace(/\b(dramatic\s+pauses?|dramatic\s+sting|shocking\s+effect|flash\s+cut|wipe\s+transition|split[- ]screen\s+wipe)\b/gi, 'composed natural moment')
    .replace(/\b(dramatic\s+contrast|high[- ]contrast|dramatic\s+lighting)\b/gi, 'warm cozy balanced natural lighting');
  if (isZoomScene) {
    out = out.replace(/\bdramatic\b/gi, 'composed');
  }
  return out.replace(/\s+/g, ' ').trim();
}

function getCharacterEnglishTag(charObj, index = 0) {
  if (!charObj) return '3D animated CGI character';
  const role = String(charObj.role || '').toLowerCase();
  const name = String(charObj.name || '').toLowerCase();
  const age = String(charObj.age || '').trim();
  const desc = sanitizeDramaPromptForFlow(charObj.description || '');

  let roleEn = '';
  if (role.includes('mẹ chồng') || role.includes('mẹ') || role.includes('bà') || name.startsWith('bà ')) {
    roleEn = `elderly Vietnamese mother-in-law, ${age || '60'}yo female`;
  } else if (role.includes('con dâu') || role.includes('nàng dâu') || role.includes('vợ')) {
    roleEn = `young Vietnamese daughter-in-law, ${age || '26'}yo pretty female`;
  } else if (role.includes('chồng') || role.includes('con trai') || role.includes('nam')) {
    roleEn = `young Vietnamese husband, ${age || '29'}yo male`;
  } else if (index === 0) {
    roleEn = `elderly Vietnamese mother-in-law, ${age || '60'}yo female`;
  } else if (index === 1) {
    roleEn = `young Vietnamese daughter-in-law, ${age || '26'}yo young female`;
  } else {
    roleEn = `Vietnamese family member, ${age || '29'}yo`;
  }

  // Strip redundant style/role prefix from desc so hairstyle & EXACT OUTFIT COLOR are NEVER truncated!
  const hasAsciiDesc = desc && /[a-zA-Z]{4,}/.test(desc) && !/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(desc);
  if (hasAsciiDesc) {
    const compactDesc = desc
      .replace(/^3D\s+animated\s+CGI\s+/i, '')
      .replace(/^(elderly|young)\s+Vietnamese\s+(mother-in-law|daughter-in-law|husband)(\s+(woman|man))?[,\s]*/i, '')
      .replace(/^\d{2}yo\s+(pretty\s+)?(young\s+)?(female|male)(\s+(woman|man))?[,\s]*(with\s+)?/i, '')
      .trim();
    return `${charObj.name} (${roleEn} — ${trimPromptText(compactDesc || desc, 130)})`;
  }
  return `${charObj.name} (${roleEn})`;
}

function trimPromptText(str, maxLen) {
  const s = String(str || '').replace(/\s+/g, ' ').trim();
  if (!maxLen || s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastBreak = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
  return (lastBreak > maxLen * 0.6 ? cut.slice(0, lastBreak) : cut).trim();
}

function enrichPromptWithCharacterRoles(rawPrompt, characters) {
  let text = sanitizeDramaPromptForFlow(rawPrompt);
  if (!Array.isArray(characters) || characters.length === 0) return text;

  // Chỉ bổ sung nhãn vai trò tiếng Anh NGOÀI dấu ngoặc kép lời thoại tiếng Việt
  const segments = text.split(/("[^"]*")/g);
  for (let i = 0; i < segments.length; i += 2) {
    let seg = segments[i];
    characters.forEach((c) => {
      const rawName = String(c?.name || '').trim();
      if (!rawName) return;
      const role = String(c?.role || '').toLowerCase();
      const age = String(c?.age || '').trim();
      let shortTag = '';
      if (role.includes('mẹ chồng') || role.includes('mẹ') || rawName.toLowerCase().startsWith('bà ')) {
        shortTag = `the ${age || '60'}yo elderly mother-in-law woman`;
      } else if (role.includes('con dâu') || role.includes('nàng dâu') || role.includes('vợ')) {
        shortTag = `the ${age || '26'}yo young female daughter-in-law woman`;
      } else if (role.includes('chồng') || role.includes('con trai')) {
        shortTag = `the ${age || '29'}yo young husband man`;
      }
      if (!shortTag) return;

      const escaped = rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escaped}\\b(?!\\s*\\()`, 'i');
      if (regex.test(seg)) {
        seg = seg.replace(regex, `${rawName} (${shortTag})`);
      }
    });
    segments[i] = seg;
  }
  return segments.join('');
}

function findSpeakerCharacterTag(characters, speakerName) {
  if (!Array.isArray(characters) || characters.length === 0 || !speakerName) return '';
  const target = String(speakerName).trim().toLowerCase();
  const idx = characters.findIndex((c) => {
    const n = String(c?.name || '').trim().toLowerCase();
    const r = String(c?.role || '').trim().toLowerCase();
    return n && (n === target || n.includes(target) || target.includes(n) || (r && (r === target || target.includes(r))));
  });
  if (idx < 0) return '';
  return getCharacterEnglishTag(characters[idx], idx);
}

function buildScenePrompt(job, scene, mediaType, sceneIndex = null, options = {}) {
  const MAX_FLOW_PROMPT_CHARS = 3350;
  const baseImagePrompt = trimPromptText(
    sanitizeLightingForWarmNatural(sanitizeDramaPromptForFlow(job.baseImagePrompt || '')),
    420
  );
  const characters = Array.isArray(job.characters) ? job.characters.filter(c => String(c.name || '').trim()) : [];
  const characterManifest = characters.map((c, idx) => getCharacterEnglishTag(c, idx)).join('; ');
  const hasWideAnchor = Boolean(options && options.hasWideAnchor);

  const actualIndex = (sceneIndex !== null && sceneIndex !== undefined)
    ? Number(sceneIndex)
    : (scene?.sceneIndex !== undefined ? Number(scene.sceneIndex) : (scene?.index !== undefined ? Number(scene.index) : 0));

  const rawShotType = String(scene?.shotType || '').trim().toLowerCase();
  const isZoomIn3To1 = rawShotType === 'zoom_in_3_to_1' || (!rawShotType && actualIndex === 3);
  const isZoomOut1To3 = rawShotType === 'zoom_out_1_to_3' || (!rawShotType && actualIndex === 4);

  const dialogues = Array.isArray(scene.dialogue) ? scene.dialogue : [];
  const dialogueLines = dialogues.map(line => {
    const positionLabel = getCharacterPositionLabel(job, scene, line.speaker);
    const safeLineText = sanitizeDialogueForFlow(line.text);
    return `- [${positionLabel} speaking aloud in 100% native Vietnamese language (Tiếng Việt), NO English]: "${safeLineText}"`;
  }).join('\n');
  const firstSpeakerName = dialogues.length > 0 ? String(dialogues[0].speaker || '').trim() : '';
  const firstSpeakerTag = findSpeakerCharacterTag(characters, firstSpeakerName);
  const firstVietnameseLine = dialogues.length > 0 ? sanitizeDialogueForFlow(dialogues[0].text) : '';

  const parts = [];
  const normalizedType = String(mediaType || '').toLowerCase();
  const isImageTask = normalizedType === 'image' || normalizedType === 'startimage' || normalizedType === 'start_image';
  const isEndImageTask = normalizedType === 'endimage' || normalizedType === 'end_image';

  if (isImageTask) {
    const startAction = trimPromptText(
      enrichPromptWithCharacterRoles(
        sanitizeLightingForWarmNatural(stripQuotedDialogueForStillImage(scene.imagePrompt || scene.description || '')),
        characters
      ),
      850
    );
    if (isZoomOut1To3) {
      parts.push('3D animated CGI movie style, full-bleed vertical 9:16 portrait, TIGHT HEAD-AND-SHOULDERS CLOSE-UP PORTRAIT focused on 1 SINGLE CHARACTER:');
      parts.push(startAction);
      if (baseImagePrompt) parts.push(`Environment: ${baseImagePrompt}`);
      parts.push('Framing: Tight head-and-shoulders close-up (cropped at collarbone/upper chest, head and shoulders filling 65-75% of frame width) in the cozy Vietnamese room. Expressive 3D CGI cartoon face and big emotional eyes, warm balanced natural lighting. Stylized 3D CGI film look only, NOT real human photography.');
    } else {
      parts.push('3D animated CGI movie style, full-bleed vertical 9:16 portrait filling 100% edge-to-edge, expressive 3D cartoon characters:');
      parts.push(startAction);
      if (baseImagePrompt) parts.push(`Environment: ${baseImagePrompt}`);
      if (characterManifest) {
        parts.push(`Characters visible (all 3 family members clearly shown): ${characterManifest}.`);
      }
      parts.push('Cinematic staging with clean horizontal separation: Position all 3 characters naturally across the room with clear breathing space between heads and shoulders (LEFT: elderly mother-in-law seated on sofa; CENTER: young daughter-in-law cleanly in the middle with NO body overlap; RIGHT: young husband seated on armchair). Keep all teapot, cups, and fruit plate resting neatly on the table (empty expressive hands). No stiff lineup. Stylized 3D CGI film look only, NOT real human photography.');
    }
    // Anti-split, anti-collage, anti-triptych, anti-letterbox, anti-speech-bubble guard
    parts.push('Single unified full-bleed vertical 9:16 3D animated CGI shot edge-to-edge. ABSOLUTELY NO blur bars, NO letterbox, NO split screen, NO collage, NO multi-panel, NO triptych, NO duplicate characters, NO borders, NO speech bubbles, NO comic balloons, NO dialogue boxes, NO captions, NO text.');
  } else if (isEndImageTask) {
    const rawEndPrompt = String(scene.endImagePrompt || '').trim() || String(scene.videoPrompt || scene.description || '').trim();
    const cleanedEndAction = trimPromptText(
      enrichPromptWithCharacterRoles(
        sanitizeLightingForWarmNatural(stripQuotedDialogueForStillImage(rawEndPrompt)),
        characters
      )
        .replace(/^(3D\s+animated\s+CGI\s+movie\s+style(?:\d+:\d+|[^:])*:\s*)+/i, '')
        .replace(/^(Same\s+exact\s+3D\s+animated\s+CGI(?:\d+:\d+|[^:])*:\s*)+/i, '')
        .replace(/^((A\s+)?(steady\s+|warm\s+|cozy\s+)?(tight\s+)?(head-and-shoulders|medium\s+close-up|medium-full|medium|wide|close-up|locked)\s+(close-up\s+)?(shot|portrait|framing)\s+(of|inside|in|revealing|showing|focused\s+solely\s+on|focused\s+on)\s+)/i, '')
        .trim(),
      750
    );

    if (isZoomOut1To3) {
      if (hasWideAnchor) {
        parts.push(
          'STRICT PIXEL-LOCKED IMAGE-TO-IMAGE EDIT OF REFERENCE IMAGE 1 (MASTER WIDE ROOM SHOT) WITH EXPRESSION CONTINUITY FROM REFERENCE IMAGE 2 (CLOSE-UP START FRAME) — 3D animated CGI movie style, full-bleed vertical 9:16: ' +
          'Keep 100% of Reference Image 1\'s exact camera angle, left-to-right orientation, walls, window, curtains, hanging lamps, wall frames, plants, sofa, armchairs, table, rug, and EVERY SINGLE teapot, cup, dish, plate, and utensil RESTING ON THE TABLE in their EXACT pixel positions. ' +
          'DO NOT move, shift, rotate, mirror, duplicate, pick up, add, or remove ANY furniture or tabletop items (NEVER put extra teacups or teapots in hands). ' +
          'Keep all 3 characters in their EXACT seats/standing spots and outfits from Reference Image 1 (matching the close-up character in Reference Image 2).'
        );
      } else {
        parts.push(
          'CAMERA ZOOM-OUT IMAGE-TO-IMAGE EXPANSION FROM 1-PERSON START FRAME TO ALL 3 CHARACTERS (3D animated CGI, full-bleed vertical 9:16): ' +
          'Pull camera straight back along the EXACT SAME optical axis and left-to-right orientation (NEVER mirror room or move furniture/dishes) so all 3 family characters appear in their exact spots.'
        );
      }
      if (characterManifest) {
        parts.push(`All 3 characters (identical faces, hairstyles, outfits, original left/center/right spots): ${characterManifest}.`);
      }
      parts.push(
        `ONLY update facial expressions, eye gaze, and empty-hand/head gestures (ALL tabletop cups, teapot, dishes stay untouched on table): ${cleanedEndAction}`
      );
      parts.push(
        'Single unified full-bleed vertical 9:16 3D CGI wide shot with 100% locked furniture and untouched table props. NO blur bars, NO letterbox, NO split screen, NO collage, NO borders, NO speech bubbles, NO comic balloons, NO dialogue boxes, NO captions, NO text.'
      );
    } else if (isZoomIn3To1) {
      const targetSubjectClause = firstSpeakerTag
        ? `FOCUS SUBJECT (ONLY THIS 1 CHARACTER IN FRAME): ${firstSpeakerTag}. `
        : '';
      parts.push(
        'STRICT TIGHT HEAD-AND-SHOULDERS OPTICAL TELEPHOTO ZOOM-IN (2.8x–3.2x PURE LENS CROP) FROM THE REFERENCE WIDE SHOT TO 1 SINGLE CHARACTER — 3D animated CGI movie style, full-bleed vertical 9:16: ' +
        targetSubjectClause +
        'Treat the reference start image as a COMPLETELY FROZEN 3D FILM SET. Zoom the telephoto lens straight IN to a TIGHT HEAD-AND-SHOULDERS CLOSE-UP PORTRAIT framed ONLY from the UPPER CHEST / COLLARBONE UP to just above the top of their head, so this 1 character\'s head and upper shoulders fill 65%–75% of the vertical 9:16 frame width. ' +
        'CRITICAL ANTI-ERASE CROP RULE: ABSOLUTELY DO NOT frame a wide or waist-up shot showing lap, thighs, chair armrests, sofa cushions beside them, coffee/dining table, or wide empty room margins where another character stood! Zoom in TIGHTLY enough onto ONLY this character\'s head and upper shoulders that the other 2 family members naturally fall 100% outside the left and right viewport edges. ' +
        'SPATIAL & ORIENTATION LOCK: Keep 100% of this character\'s exact 3D CGI face, hairstyle, outfit, facing direction, and ONLY the narrow strip of background directly behind their head (soft shallow bokeh). NEVER mirror left-to-right, NEVER orbit behind them.'
      );
      parts.push(
        `ONLY update this 1 character's expressive facial look, emotional eyes, and mouth posture inside the tight head-and-shoulders crop: ${cleanedEndAction}`
      );
      parts.push(
        'Single unified full-bleed vertical 9:16 3D CGI tight head-and-shoulders close-up portrait (collarbone up, 65-75% frame width). NO waist/lap/table/armrests, NO blur bars, NO letterbox, NO split screen, NO collage, NO borders, NO speech bubbles, NO comic balloons, NO dialogue boxes, NO captions, NO text.'
      );
    } else {
      parts.push(
        'STRICT PIXEL-LOCKED IMAGE-TO-IMAGE EDIT OF THE REFERENCE START FRAME (3D animated CGI movie style, full-bleed vertical 9:16): ' +
        'Keep 100% of the EXACT same locked camera angle, left-to-right room orientation, walls, window, curtains, lamps, wall frames, plants, sofa, chairs, table, rug, and EVERY SINGLE teapot, cup, dish, bowl, plate, and utensil RESTING UNTOUCHED ON THE TABLE in their EXACT pixel positions. ' +
        'ABSOLUTELY DO NOT redraw, shift, rotate, duplicate, pick up, add, remove, or swap ANY furniture, chairs, tabletop props, wall decor, or character seating/standing positions (NEVER spawn extra teacups in hands or lift teapot off table).'
      );
      parts.push(
        `ONLY update facial expressions, eye gaze, head tilt, and subtle empty-hand gestures: ${cleanedEndAction}`
      );
      parts.push(
        'Single unified full-bleed vertical 9:16 3D CGI shot matching 100% of locked room composition and untouched table props. NO blur bars, NO letterbox, NO split screen, NO collage, NO borders, NO speech bubbles, NO comic balloons, NO dialogue boxes, NO captions, NO text.'
      );
    }
  } else {
    // Video prompt
    // Strip any accidental English quoted sentences & dramatic VFX triggers so Veo3 speaks 100% Vietnamese with clean optical lens motion
    const isZoomScene = isZoomIn3To1 || isZoomOut1To3;
    const cleanedVideoAction = trimPromptText(
      sanitizeVideoMotionForCleanLens(
        enrichPromptWithCharacterRoles(scene.videoPrompt || scene.description || '', characters)
          .replace(/"[^a-zA-Zàáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]*[a-zA-Z]{3,}[^àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ"]*"/g, '')
          .trim(),
        isZoomScene
      ),
      700
    );

    parts.push('3D animated CGI movie style, vertical 9:16:');
    parts.push(cleanedVideoAction);
    if (baseImagePrompt) parts.push(`Environment: ${baseImagePrompt}`);
    if (characterManifest) parts.push(`Characters: ${characterManifest}`);
    if (dialogueLines) {
      parts.push(`Vietnamese Spoken Dialogue (100% native Vietnamese - Tiếng Việt, natural 3D CGI lip-sync):\n${dialogueLines}`);
    }
    if (firstVietnameseLine) {
      parts.push(`MANDATORY VIETNAMESE AUDIO RULE: The speaking character MUST speak 100% in native Vietnamese (Tiếng Việt), saying: "${firstVietnameseLine}". ABSOLUTELY NO English speech or English words.`);
    } else {
      parts.push('MANDATORY VIETNAMESE AUDIO RULE: Characters must only speak 100% native Vietnamese (Tiếng Việt). ABSOLUTELY NO English speech.');
    }
    if (isZoomOut1To3) {
      parts.push(
        'Camera Movement & Anti-Glitch Character Stability: Pure, silky-smooth, constant-speed optical camera zoom-out (pull-back) over the full 8 seconds, pulling straight back from the tight head-and-shoulders close-up start frame of the speaking character to the exact 3-character wide end frame. ' +
        'CRITICAL STABILITY & OUTFIT RULE: STRICTLY ONLY THESE 3 CHARACTERS IN THE ROOM (NEVER spawn a 4th person or extra figure). Speaking character stays calmly in their exact spot speaking from 0s to 8s. As lens pulls back, the other 2 family members glide smoothly into view from left and right edges ALREADY calmly seated/standing motionless in their EXACT original places wearing their EXACT SAME OUTFIT COLORS & FACES as the end frame (NEVER change shirt color, NEVER add glasses, NOBODY walks into frame, NOBODY jumps, teleports, or stands up, NO cups/teapots move off table). All furniture and tabletop items 100% stationary. Warm cozy balanced room lighting & clean spoken Vietnamese voice only — ZERO split-screen wipe, ZERO vertical transition line, ZERO flash cut, ZERO VFX overlay, ZERO suspense bass sting, NO speech bubbles, NO comic balloons, NO on-screen text.'
      );
    } else if (isZoomIn3To1) {
      parts.push(
        'Camera Movement & Anti-Glitch Character Stability: Pure, silky-smooth, constant-speed optical camera zoom-in (push-in) over the full 8 seconds, pushing straight from the 3-character wide start frame into the tight head-and-shoulders close-up end frame of ONLY the speaking character. ' +
        'CRITICAL STABILITY RULE: STRICTLY ONLY THESE 3 CHARACTERS IN THE ROOM (NEVER spawn any 4th person, bystander, or extra figure in the background or kitchen). The other 2 non-speaking characters MUST stay completely calm, still, and motionless in their exact starting seated/standing poses from frame 0 (NO standing up, NO walking, NO crossing/uncrossing arms, NO shifting sideways, NO sudden movements) so they smoothly glide off left and right edges as the lens zooms tightly onto the speaker\'s face. Zero morphing, warping, popping, or teleporting; all furniture and tabletop items 100% motionless. Warm cozy balanced room lighting & clean spoken Vietnamese voice only — ZERO split-screen wipe, ZERO vertical transition line, ZERO flash cut, ZERO VFX overlay, ZERO suspense bass sting, NO speech bubbles, NO comic balloons, NO on-screen text.'
      );
    } else {
      parts.push(
        'Camera Movement & Stability: 100% LOCKED STATIC TRIPOD CAMERA (zero zoom, zero pan, zero tilt) smoothly transitioning from start frame to end frame over 8s. STRICTLY ONLY THESE 3 CHARACTERS (NO 4th person or background extra). All 3 characters remain strictly in their exact original seats/standing spots with identical outfits; non-speaking characters listen calmly with subtle breathing, blinking, and gentle nods (NO walking, NO sudden jumps). Every tabletop item (teapot, cups, fruit plate, dishes) stays 100% resting motionless on table. Clean natural room ambience & spoken Vietnamese voice only — ZERO flash cut, ZERO VFX overlay, NO speech bubbles, NO comic balloons, NO on-screen text.'
      );
    }
  }

  // Hard guardrail: ensure total prompt NEVER exceeds Flow's 3500-char limit (shrink verbose middle parts first so critical tail rules stay 100% intact)
  let joined = sanitizeDramaPromptForFlow(parts.join('\n'));
  if (joined.length > MAX_FLOW_PROMPT_CHARS) {
    let trimmedParts = parts.map((p, idx) => {
      if (p.startsWith('Environment:')) return trimPromptText(p, 200);
      if (idx === 1 && p.length > 420) return trimPromptText(p, 420);
      return p;
    });
    joined = sanitizeDramaPromptForFlow(trimmedParts.join('\n'));
    if (joined.length > MAX_FLOW_PROMPT_CHARS) {
      trimmedParts = trimmedParts.map((p, idx) => {
        if (p.startsWith('Characters:') || p.startsWith('Characters visible') || p.startsWith('All 3 characters')) return trimPromptText(p, 300);
        if (idx === 1 && p.length > 280) return trimPromptText(p, 280);
        return p;
      });
      joined = sanitizeDramaPromptForFlow(trimmedParts.join('\n'));
    }
    if (joined.length > MAX_FLOW_PROMPT_CHARS) {
      joined = trimPromptText(joined, MAX_FLOW_PROMPT_CHARS);
    }
  }

  let finalPrompt = joined;
  if (actualIndex !== null && actualIndex !== undefined && !isNaN(Number(actualIndex))) {
    const seqStr = String(Number(actualIndex) + 1).padStart(3, '0') + '.';
    if (!finalPrompt.match(/^\d{1,4}[\.\-_:\s]/)) {
      finalPrompt = `${seqStr} ${finalPrompt}`;
    }
  }
  return finalPrompt;
}

// ─── SINGLE-SCENE MEDIA GENERATION ─────────────────────────────────────────
// Generate just one scene's still image or video independently, persisting the
// result (imageUrl/videoUrl) back onto the drama_scripts scene document.
function sceneTaskId(scriptId, sceneIndex, mediaType) {
  return `${scriptId}_scene_${sceneIndex + 1}_${mediaType}`;
}

// Validates the request, marks the scene as processing, then spawns the
// generation in the background. Returns immediately with the deterministic
// taskId so the frontend can poll the script doc / task for progress.
async function startSceneMedia({
  scriptRef, script, sceneIndex, mediaType, userId, userEmail
}) {
  const scene = script.scenes[sceneIndex];
  if (!scene) throw new Error(`Cảnh ${sceneIndex + 1} không tồn tại`);

  const rawType = String(mediaType || '').toLowerCase();
  const normalizedType = (rawType === 'startimage' || rawType === 'start_image')
    ? 'startImage'
    : (rawType === 'endimage' || rawType === 'end_image')
      ? 'endImage'
      : (rawType === 'video')
        ? 'video'
        : 'image';

  const taskId = sceneTaskId(scriptRef.id, sceneIndex, normalizedType);

  if (normalizedType === 'video' && !scene.imageUrl && !scene.startImageUrl) {
    throw new Error('Cảnh chưa có ảnh bắt đầu. Vui lòng tạo ảnh cho cảnh này trước.');
  }
  if (normalizedType === 'endImage' && !scene.imageUrl && !scene.startImageUrl) {
    throw new Error('Cảnh chưa có ảnh bắt đầu. Vui lòng tạo ảnh bắt đầu trước khi tạo ảnh kết thúc.');
  }

  const updateFields = {
    [`${normalizedType}TaskId`]: taskId,
    [`${normalizedType}Status`]: 'processing',
    status: `${normalizedType}_processing`,
    error: null
  };
  if (normalizedType === 'image' || normalizedType === 'startImage') {
    updateFields.imageTaskId = taskId;
    updateFields.imageStatus = 'processing';
  }

  await updateScene(scriptRef, sceneIndex, updateFields);

  generateSceneMedia({ scriptRef, script, sceneIndex, mediaType: normalizedType, userId, userEmail })
    .catch((error) => {
      logger.error(`[Drama] Scene ${sceneIndex + 1} ${normalizedType} failed: ${error.message}`);
    });

  return { taskId, mediaType: normalizedType, status: 'processing' };
}

async function generateSceneMedia({
  scriptRef, script, sceneIndex, mediaType, userId, userEmail
}) {
  const scene = script.scenes[sceneIndex];
  if (!scene) throw new Error(`Cảnh ${sceneIndex + 1} không tồn tại`);

  const job = {
    ...script,
    characters: script.characters || [],
    baseImagePrompt: script.baseImagePrompt || ''
  };

  const rawType = String(mediaType || '').toLowerCase();

  try {
    if (rawType === 'image' || rawType === 'startimage' || rawType === 'start_image') {
      const referenceImages = [];
      if (script.channelType === 'sumo') {
        referenceImages.push(
          'https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/bin_character.jpg',
          'https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/sumo_character.jpg'
        );
        const promptLower = String(scene.imagePrompt || '').toLowerCase();
        if (promptLower.includes('mother') || promptLower.includes('mom') || promptLower.includes('mẹ')) {
          referenceImages.push('https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/mother_character.jpg');
        }
        if (promptLower.includes('gac huou non sumo') || promptLower.includes('sumo non') || promptLower.includes('pouch') || promptLower.includes('product') || promptLower.includes('package')) {
          referenceImages.push('https://pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev/sumo_product.jpg');
        }
      }

      const imageResult = await runChildTaskWithRetry({
        jobRef: scriptRef,
        job,
        sceneIndex,
        taskType: 'startImage',
        prompt: buildScenePrompt(job, scene, 'startImage', sceneIndex),
        extraTaskData: {
          userId,
          email: userEmail || null,
          type: 'image',
          status: 'pending',
          aspectRatio: '9:16',
          model: 'nano_banana_2',
          count: 1,
          referenceImages,
          dramaScriptId: scriptRef.id,
          sceneIndex,
          createdAt: Date.now()
        },
        timeoutMs: IMAGE_TIMEOUT_MS,
        stageStatus: 'start_image_processing'
      });
      await updateScene(scriptRef, sceneIndex, {
        imageUrl: imageResult.url,
        startImageUrl: imageResult.url,
        imageStatus: 'completed',
        startImageStatus: 'completed',
        status: 'start_image_completed'
      });
      return { url: imageResult.url, taskId: imageResult.taskId, mediaType: 'startImage' };
    }

    if (rawType === 'endimage' || rawType === 'end_image') {
      const startImg = scene.startImageUrl || scene.imageUrl;
      if (!startImg) {
        throw new Error('Cần có ảnh bắt đầu trước khi tạo ảnh kết thúc.');
      }

      const rawShotType = String(scene?.shotType || '').trim().toLowerCase();
      const isZoomOutScene = rawShotType === 'zoom_out_1_to_3' || (!rawShotType && sceneIndex === 4);
      let endRefImages = [startImg];
      let hasWideAnchor = false;
      if (isZoomOutScene && sceneIndex > 0 && Array.isArray(script.scenes)) {
        const wideAnchorUrl =
          script.scenes[sceneIndex - 1]?.startImageUrl ||
          script.scenes[sceneIndex - 1]?.imageUrl ||
          script.scenes[0]?.endImageUrl ||
          script.scenes[0]?.startImageUrl ||
          script.scenes[0]?.imageUrl ||
          null;
        if (wideAnchorUrl && wideAnchorUrl !== startImg) {
          endRefImages = [wideAnchorUrl, startImg];
          hasWideAnchor = true;
        }
      }

      const endImageResult = await runChildTaskWithRetry({
        jobRef: scriptRef,
        job,
        sceneIndex,
        taskType: 'endImage',
        prompt: buildScenePrompt(job, scene, 'endImage', sceneIndex, { hasWideAnchor }),
        extraTaskData: {
          userId,
          email: userEmail || null,
          type: 'image',
          status: 'pending',
          aspectRatio: '9:16',
          model: 'nano_banana_2',
          count: 1,
          referenceImages: endRefImages,
          dramaScriptId: scriptRef.id,
          sceneIndex,
          createdAt: Date.now()
        },
        timeoutMs: IMAGE_TIMEOUT_MS,
        stageStatus: 'end_image_processing'
      });
      await updateScene(scriptRef, sceneIndex, {
        endImageUrl: endImageResult.url,
        endImageStatus: 'completed',
        status: 'end_image_completed'
      });
      return { url: endImageResult.url, taskId: endImageResult.taskId, mediaType: 'endImage' };
    }

    const videoResult = await runChildTaskWithRetry({
      jobRef: scriptRef,
      job,
      sceneIndex,
      taskType: 'video',
      prompt: buildScenePrompt(job, scene, 'video', sceneIndex),
      extraTaskData: {
        userId,
        email: userEmail || null,
        type: 'video',
        status: 'pending',
        aspectRatio: '9:16',
        model: 'veo_3_1_lite',
        count: 1,
        durationSeconds: 8,
        startImage: scene.startImageUrl || scene.imageUrl,
        endImage: scene.endImageUrl || null,
        dramaScriptId: scriptRef.id,
        sceneIndex,
        createdAt: Date.now()
      },
      timeoutMs: VIDEO_TIMEOUT_MS,
      stageStatus: 'video_processing'
    });
    await updateScene(scriptRef, sceneIndex, {
      videoUrl: videoResult.url,
      videoStatus: 'completed',
      status: 'completed'
    });
    return { url: videoResult.url, taskId: videoResult.taskId, mediaType: 'video' };
  } catch (error) {
    await updateScene(scriptRef, sceneIndex, {
      [`${mediaType}Status`]: 'failed',
      status: 'failed',
      error: error.message
    }).catch(() => {});
    throw error;
  }
}

async function recordDramaEpisode(jobRef, job) {
  const scriptId = job?.scriptId;
  if (!scriptId) return;
  const scriptRef = db.collection('drama_scripts').doc(scriptId);
  const snapshot = await scriptRef.get();
  if (!snapshot.exists) return;
  const episodes = Array.isArray(snapshot.data().episodes) ? snapshot.data().episodes : [];
  const record = {
    number: job.episodeNumber || episodes.length + 1,
    title: job.title || `Tập ${job.episodeNumber || episodes.length + 1}`,
    jobId: jobRef.id,
    finalUrl: job.finalUrl || null,
    completedAt: job.completedAt || Date.now()
  };
  const existingIndex = episodes.findIndex(episode => episode.jobId === jobRef.id);
  if (existingIndex !== -1) episodes[existingIndex] = record;
  else episodes.push(record);
  await scriptRef.update({ episodes, updatedAt: Date.now() });
  logger.success(`[Drama] Episode history recorded for script ${scriptId}`);
}

function processDramaJob(jobId) {
  if (activeJobs.has(jobId)) return false;
  activeJobs.add(jobId);
  runDramaJob(jobId).finally(() => activeJobs.delete(jobId));
  return true;
}

async function resumeDramaJobs() {
  const snapshot = await db.collection('drama_jobs').get();
  let resumed = 0;
  for (const document of snapshot.docs) {
    const data = document.data();
    if (data.channelType === 'sumo') continue; // sumo jobs handled by sumo.js
    if (!TERMINAL_JOB_STATUSES.has(data.status) && processDramaJob(document.id)) resumed++;
  }
  logger.info(`[Drama] Resumed ${resumed} nonterminal job(s)`);
  return resumed;
}

module.exports = {
  generateDramaScript,
  normalizeDramaScript,
  sanitizeDramaShotTypes,
  rollDramaCreativeStyle,
  processDramaJob,
  resumeDramaJobs,
  startSceneMedia,
  buildScenePrompt,
  sceneTaskId,
  MAX_SCENES,
  MAX_CHARACTERS
};
