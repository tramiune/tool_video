const express = require('express');
const cors = require('cors');
const http = require('http');
const https = require('https');
const { Server: SocketIOServer } = require('socket.io');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const { spawn } = require('child_process');

const config = require('./config');
const { logger, sleep } = require('./utils');
const captchaService = require('./captcha_service');
const browserManager = require('./browser_manager');
const apiClient = require('./api_client');
const { db, auth } = require('./firebase_worker');
const {
  supabase,
  verifySupabaseToken,
  getSupabaseUserSubscription,
  ensureSupabaseProfile,
  processSupabasePayment,
  recordClaimedPaymentToSupabase
} = require('./supabase_client');
const { uploadToR2, deleteFromR2 } = require('./s3_uploader');
const telegram = require('./telegram');
const metaCapi = require('./meta_capi');
const audioClient = require('./audio_client');
const { processAutoToolJob, resumeAutoToolJobs, generateProjectIdea, generateCharacterSuggestions, generateStyleSuggestion, generateScenes, generateCharacterImage, validatePlan } = require('./autotool');
const drama = require('./drama');
const sumo  = require('./sumo');
const { UserVideoLimitProvider, PerUserVideoScheduler } = require('./video_scheduler');
const { generateVideoViaAutoClick, generateImageViaAutoClick, applyWatermarkToFile } = require('./autoclick_video_service');
const { generateVideoViaSnapGen, generateImageViaSnapGen, getActiveGenerationProvider, setGenerationProvider } = require('./snapgen_service');
const chromeProfileManager = require('./chrome_profile_manager');
const promptVideoChain = require('./prompt_video_chain');

process.on("uncaughtException", (err) => { 
  logger.error(`[CRITICAL] Uncaught Exception: ${err.message}`); 
  console.error(err); 
}); 
process.on("unhandledRejection", (reason, promise) => { 
  logger.error(`[CRITICAL] Unhandled Rejection at: ${promise} reason: ${reason}`); 
}); 
const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// ── Extension Bridge WebSocket Server ────────────────────────────────────────
// Chrome extension kết nối tới đây để nhận lệnh download ảnh
const { WebSocketServer } = require('ws');
const EXTENSION_WS_PORT = parseInt(process.env.EXTENSION_WS_PORT || '7788', 10);
const _extWss = new WebSocketServer({ host: '127.0.0.1', port: EXTENSION_WS_PORT });

// Multi-profile support: Map<clientId, ws>
const _extClients = new Map();
let _clientCounter = 0;
const _extPending = new Map(); // id → { resolve, reject, timer, clientId }

// Time-based rotation — default 1h per profile (configurable via env ROTATION_INTERVAL_MINS)
const ROTATION_INTERVAL_MS = parseInt(process.env.ROTATION_INTERVAL_MINS || '60', 10) * 60 * 1000;
const _clientOrder = []; // ordered by first connection time → determines slot assignment

// Returns the clientId scheduled for the current time slot (rotation-aware)
// If that client is offline, falls back to any available client
function pickActiveClient() {
  // Get connected clients in stable connection order
  const connected = _clientOrder.filter(id => {
    const ws = _extClients.get(id);
    return ws && ws.readyState === 1;
  });
  if (connected.length === 0) return null;

  // Single client: no rotation needed
  if (connected.length === 1) {
    const ws = _extClients.get(connected[0]);
    return { clientId: connected[0], ws };
  }

  // Multi-client: pick by time slot
  const slotIndex = Math.floor(Date.now() / ROTATION_INTERVAL_MS) % connected.length;
  const activeId = connected[slotIndex];
  const ws = _extClients.get(activeId);
  return { clientId: activeId, ws };
}

// Keep pickBestClient as alias (used internally for non-rotation fallback)
const pickBestClient = pickActiveClient;

_extWss.on('connection', (ws) => {
  const clientId = `ext_${++_clientCounter}`;
  _extClients.set(clientId, ws);
  _clientOrder.push(clientId); // stable order for rotation slot assignment
  ws._clientId = clientId;
  ws._profileId = null; // filled on HELLO
  const slotMin = Math.round(ROTATION_INTERVAL_MS / 60000);
  logger.success(`[Bridge] Chrome extension connected — clientId: ${clientId} (total: ${_extClients.size}, rotation: ${slotMin}min/profile)`);

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    // Extension gửi tên profile khi mới connect
    if (msg.type === 'HELLO') {
      const profileId = msg.profileId || msg.label || clientId;
      ws._profileId = profileId;

      // Nếu cùng profile đã connect trước → thay slot cũ thay vì push thêm
      let replacedOld = false;
      for (const [oldId, oldWs] of _extClients.entries()) {
        if (oldId === clientId) continue;
        if (oldWs._profileId === profileId) {
          // Thay slot cũ bằng clientId mới
          const idx = _clientOrder.indexOf(oldId);
          if (idx >= 0) _clientOrder.splice(idx, 1, clientId);
          // Xoá slot push lúc connect (chưa có profileId lúc đó)
          const newIdx = _clientOrder.lastIndexOf(clientId);
          if (newIdx !== idx && newIdx >= 0) _clientOrder.splice(newIdx, 1);
          _extClients.delete(oldId);
          replacedOld = true;
          logger.info(`[Bridge] ${clientId} replaced old slot of ${oldId} (profile: ${profileId})`);
          break;
        }
      }
      if (!replacedOld) logger.info(`[Bridge] ${clientId} identified as: ${profileId} (new slot)`);
      return;
    }

    if (msg.type === 'BRIDGE_LOG' && msg.message) {
      logger.info(`[Extension Bridge:${clientId}] ${msg.message}`);
      return;
    }

    if (msg.type === 'TOKEN_SYNC' && msg.token) {
      browserManager.oauthToken = msg.token;
      browserManager.tokenCapturedAt = Date.now();
      logger.success(`[Bridge] Received OAuth token sync from Chrome extension (len: ${msg.token.length})`);
      return;
    }

    if (msg.type === 'TOKEN_RESULT' && _extPending.has(msg.id)) {
      const { resolve, reject, timer } = _extPending.get(msg.id);
      _extPending.delete(msg.id);
      clearTimeout(timer);
      if (msg.ok && msg.token) {
        browserManager.oauthToken = msg.token;
        browserManager.tokenCapturedAt = Date.now();
        resolve(msg.token);
      } else {
        reject(new Error(msg.error || 'Extension has no OAuth token'));
      }
      return;
    }

    if (msg.type === 'CAPTCHA_RESULT' && _extPending.has(msg.id)) {
      const { resolve, reject, timer } = _extPending.get(msg.id);
      _extPending.delete(msg.id);
      clearTimeout(timer);
      if (msg.ok && msg.token) resolve(msg.token);
      else reject(new Error(msg.error || 'Extension failed to solve captcha'));
      return;
    }

    // Extension đã submit xong lên Flow → reset timeout từ lúc này
    if (msg.type === 'TASK_STARTED' && _extPending.has(msg.id)) {
      const pending = _extPending.get(msg.id);
      clearTimeout(pending.timer);
      // Video: 11 phút từ lúc submit; Ảnh: 10 phút từ lúc submit
      const isImage = msg.id.startsWith('img_');
      const newTimeoutMs = isImage ? 600000 : 660000;
      pending.timer = setTimeout(() => {
        _extPending.delete(msg.id);
        pending.reject(new Error(`Timeout sau khi submit (${isImage ? '10 phút' : '11 phút'})`));
      }, newTimeoutMs);
      logger.info(`[Bridge:${clientId}] TASK_STARTED ${msg.id} → reset timeout ${newTimeoutMs / 1000}s`);
      return;
    }

    if ((msg.type === 'TASK_RESULT' || msg.type === 'IMAGE_RESULT' || msg.type === 'VIDEO_RESULT') && _extPending.has(msg.id)) {
      const { resolve, reject, timer } = _extPending.get(msg.id);
      _extPending.delete(msg.id);
      clearTimeout(timer);
      if (msg.ok && (msg.base64 || msg.filePath)) {
        let buffer = null;
        if (msg.filePath) {
          try {
            let targetPath = msg.filePath;
            const downloadsDir = path.join(os.homedir(), 'Downloads');

            // Chờ tối đa 15s (30 x 500ms) để file hoàn tất ghi vào đĩa
            for (let attempt = 0; attempt < 30; attempt++) {
              if (!fs.existsSync(targetPath)) {
                const fallbackPath = path.join(downloadsDir, path.basename(msg.filePath));
                if (fs.existsSync(fallbackPath)) {
                  targetPath = fallbackPath;
                }
              }

              // Chỉ fallback quét file mới nhất nếu đã chờ quá 6s (attempt >= 12) mà vẫn chưa thấy đúng tên file
              if (attempt >= 12 && (!fs.existsSync(targetPath) || (fs.existsSync(targetPath) && fs.statSync(targetPath).size === 0))) {
                try {
                  const files = fs.readdirSync(downloadsDir)
                    .filter(f => !f.endsWith('.crdownload') && (f.endsWith('.mp4') || f.endsWith('.webm') || f.endsWith('.png') || f.endsWith('.jpg') || f.endsWith('.jpeg')))
                    .map(f => {
                      const fullF = path.join(downloadsDir, f);
                      try {
                        const st = fs.statSync(fullF);
                        return { name: f, path: fullF, time: st.mtimeMs, size: st.size };
                      } catch { return null; }
                    })
                    .filter(f => f && (Date.now() - f.time < 20000) && f.size > 0)
                    .sort((a, b) => b.time - a.time);

                  if (files.length > 0) {
                    targetPath = files[0].path;
                  }
                } catch (_) {}
              }

              if (fs.existsSync(targetPath)) {
                const stat = fs.statSync(targetPath);
                if (stat.size > 0) {
                  buffer = fs.readFileSync(targetPath);
                  break;
                }
              }

              await new Promise(r => setTimeout(r, 500));
            }

            if (fs.existsSync(targetPath) && buffer && buffer.length > 0) {
              logger.success(`[Bridge] Đã đọc video/ảnh từ file máy tính: ${targetPath} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
              try {
                fs.unlinkSync(targetPath);
                logger.info(`[Bridge] Đã dọn dẹp xoá file tạm trên máy: ${targetPath}`);
              } catch (delErr) {
                logger.warn(`[Bridge] Không thể xoá file tạm: ${delErr.message}`);
              }
            } else {
              logger.error(`[Bridge] File không tồn tại hoặc 0 bytes trên đường dẫn: ${msg.filePath} (và ${path.join(downloadsDir, path.basename(msg.filePath))})`);
            }
          } catch (readErr) {
            logger.error(`[Bridge] Lỗi đọc file video/ảnh: ${readErr.message}`);
          }
        } else if (msg.base64) {
          buffer = Buffer.from(msg.base64, 'base64');
        }

        if (buffer && buffer.length > 0) {
          resolve({ buffer, mediaId: msg.mediaId, downloadUrl: msg.downloadUrl });
        } else {
          reject(new Error(msg.error || 'Video buffer rỗng hoặc không thể đọc file'));
        }
      } else {
        reject(new Error(msg.error || 'Extension trả về lỗi'));
      }
    }
  });

  ws.on('close', () => {
    _extClients.delete(clientId);
    logger.warn(`[Bridge] Chrome extension ${clientId} disconnected (remaining: ${_extClients.size})`);
    // Chỉ reject pending tasks của client này — client khác không bị ảnh hưởng
    for (const [id, pending] of _extPending.entries()) {
      if (pending.clientId === clientId) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`Extension ${clientId} disconnected during generation`));
        _extPending.delete(id);
      }
    }
  });
  ws.on('error', () => {});
});


async function imageInputToBase64(imgInput) {
  if (!imgInput) return null;
  if (typeof imgInput === 'string') {
    if (imgInput.startsWith('data:image')) return imgInput;
    if (fs.existsSync(imgInput)) {
      try {
        const buf = fs.readFileSync(imgInput);
        return `data:image/jpeg;base64,${buf.toString('base64')}`;
      } catch (_) {}
    }
    if (imgInput.startsWith('http://') || imgInput.startsWith('https://')) {
      try {
        const fetch = (await import('node-fetch')).default || global.fetch;
        const res = await fetch(imgInput);
        if (res.ok) {
          const ab = await res.arrayBuffer();
          const buf = Buffer.from(ab);
          const ct = res.headers.get('content-type') || 'image/jpeg';
          return `data:${ct};base64,${buf.toString('base64')}`;
        }
      } catch (e) {
        logger.warn(`Failed to fetch image URL to base64: ${e.message}`);
      }
    }
  }
  return imgInput;
}

const extensionBridge = {
  get connected() {
    for (const ws of _extClients.values()) {
      if (ws.readyState === 1) return true;
    }
    return false;
  },

  get clientCount() { return _extClients.size; },

  async generateVideo(task, timeoutMs = 330000) {
    const provider = await getActiveGenerationProvider();
    if (provider === 'snapgen') {
      logger.info(`[Bridge] Chạy video task ${task.id} qua SnapGen API (Veo 3.1 Lite)...`);
      return generateVideoViaSnapGen(task);
    }
    logger.info(`[Bridge] Chạy video task ${task.id} qua AutoClick Video Runner (PyAutoGUI)...`);
    return generateVideoViaAutoClick(task);
  },

  async generateImage(task, timeoutMs = 180000) {
    logger.info(`[Bridge] Chạy image task ${task.id} qua AutoClick Image Runner (PyAutoGUI)...`);
    return generateImageViaAutoClick(task);
  },

  isPending(id) {
    return _extPending.has(id);
  },

  cancel(id, reason = 'Task cancelled by user') {
    if (_extPending.has(id)) {
      const pending = _extPending.get(id);
      clearTimeout(pending.timer);
      _extPending.delete(id);
      // Send cancel to the specific client that owns this task
      const ws = _extClients.get(pending.clientId);
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'TASK_CANCEL', id })); } catch (_) {}
      }
      pending.reject(new Error(reason));
      return true;
    }
    return false;
  },

  getToken(timeoutMs = 10000) {
    const client = pickBestClient();
    if (!client) return Promise.reject(new Error('Extension bridge not connected'));
    const id = `tok_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        _extPending.delete(id);
        reject(new Error('Extension bridge token timeout'));
      }, timeoutMs);
      _extPending.set(id, { resolve, reject, timer, clientId: client.clientId });
      client.ws.send(JSON.stringify({ type: 'GET_TOKEN', id }));
    });
  },

  solveCaptcha(action = 'IMAGE_GENERATION', timeoutMs = 25000) {
    const client = pickBestClient();
    if (!client) return Promise.reject(new Error('Extension bridge not connected'));
    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        _extPending.delete(id);
        reject(new Error('Extension bridge captcha timeout'));
      }, timeoutMs);
      _extPending.set(id, { resolve, reject, timer, clientId: client.clientId });
      client.ws.send(JSON.stringify({ type: 'SOLVE_CAPTCHA', id, action }));
    });
  },

  downloadImage(mediaId, prompt = '', targetUrl = null, timeoutMs = 30000) {
    const client = pickBestClient();
    if (!client) return Promise.reject(new Error('Extension bridge not connected'));
    const id = `img_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        _extPending.delete(id);
        reject(new Error('Extension bridge timeout'));
      }, timeoutMs);
      _extPending.set(id, { resolve, reject, timer, clientId: client.clientId });
      client.ws.send(JSON.stringify({ type: 'DOWNLOAD_IMAGE', id, mediaId, prompt, targetUrl }));
    });
  }
};
global.extensionBridge = extensionBridge;

logger.info(`[Bridge] WebSocket server listening on ws://localhost:${EXTENSION_WS_PORT}`);

// ── Bulk AI Studio WebSocket Server ──────────────────────────────────────────
// Flow Bulk AI Studio tool connects here. Server broadcasts prompts → tool runs them.
const BULK_AI_WS_PORT = parseInt(process.env.BULK_AI_WS_PORT || '7789', 10);
const _bulkAiWss = new WebSocketServer({ host: '127.0.0.1', port: BULK_AI_WS_PORT });
const _bulkAiClients = new Set();

_bulkAiWss.on('connection', (ws, req) => {
  _bulkAiClients.add(ws);
  logger.info(`[BulkAI WS] Client connected (total: ${_bulkAiClients.size})`);

  // Send welcome + current queue status
  ws.send(JSON.stringify({ type: 'connected', port: BULK_AI_WS_PORT }));

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      logger.info(`[BulkAI WS] Recv: ${JSON.stringify(msg).slice(0, 100)}`);
    } catch (_) {}
  });

  ws.on('close', () => {
    _bulkAiClients.delete(ws);
    logger.info(`[BulkAI WS] Client disconnected (total: ${_bulkAiClients.size})`);
  });

  ws.on('error', (err) => {
    logger.error(`[BulkAI WS] Error: ${err.message}`);
    _bulkAiClients.delete(ws);
  });
});

logger.info(`[BulkAI WS] Bulk AI Studio WebSocket listening on ws://localhost:${BULK_AI_WS_PORT}`);

// Broadcast một message tới tất cả Bulk AI clients
function bulkAiBroadcast(message) {
  const payload = typeof message === 'string' ? message : JSON.stringify(message);
  for (const ws of _bulkAiClients) {
    try { if (ws.readyState === 1) ws.send(payload); } catch (_) {}
  }
}



// Stream server logs to all connected WebSocket clients (dashboard UI)
logger.onLog((logData) => {
  io.emit('server_log', logData);
});

// Configure file uploads
const upload = multer({ dest: path.join(__dirname, '../uploads/'), limits: { files: 5, fileSize: 100 * 1024 * 1024 } });
const autoToolUpload = multer({
  dest: path.join(__dirname, '../uploads/'),
  limits: { files: 3, fileSize: 10 * 1024 * 1024 }
}).fields([{ name: 'characterImages', maxCount: 3 }]);

const reverseVideoUpload = multer({
  dest: path.join(__dirname, '../uploads/'),
  limits: { files: 1, fileSize: 200 * 1024 * 1024 }
}).single('video');

function parseReverseVideoUpload(req, res, next) {
  reverseVideoUpload(req, res, error => {
    if (!error) return next();
    if (req.file && req.file.path) {
      fs.promises.unlink(req.file.path).catch(() => {});
    }
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        error: 'Video không được vượt quá 200MB! Vui lòng chọn video dưới 200MB và tối đa 60 giây.'
      });
    }
    return res.status(400).json({ error: error.message || 'Không thể tải video lên.' });
  });
}

function probeLocalVideoDurationSec(filePath) {
  return new Promise(resolve => {
    const proc = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ]);
    let out = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      resolve(null);
    }, 10000);
    proc.stdout.on('data', d => { out += d.toString(); });
    proc.on('close', () => {
      clearTimeout(timer);
      const val = parseFloat(out.trim());
      resolve(Number.isFinite(val) && val > 0 ? val : null);
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function parseAutoToolUpload(req, res, next) {
  autoToolUpload(req, res, error => {
    if (!error) return next();
    const files = Object.values(req.files || {}).flat();
    Promise.all(files.map(file => fs.promises.unlink(file.path).catch(() => {}))).finally(() => {
      res.status(400).json({ error: error.message });
    });
  });
}

function parseAutoToolJsonField(value, fieldName) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch (error) {
    throw new Error(`${fieldName} must be a valid JSON array`);
  }
}

function validateAutoToolCharacters(value) {
  const characters = parseAutoToolJsonField(value, 'characters');
  if (characters.length < 1) throw new Error('At least 1 character is required');
  if (characters.length > 3) throw new Error('A maximum of 3 characters is allowed');

  return characters.map((character, index) => {
    if (!character || typeof character !== 'object' || Array.isArray(character)) {
      throw new Error(`Character ${index + 1} must be an object`);
    }
    if (typeof character.name !== 'string' || !character.name.trim()) {
      throw new Error(`Character ${index + 1} name is required`);
    }
    if (character.name.trim().length > 120) throw new Error(`Character ${index + 1} name is too long`);
    if (typeof character.age !== 'string' || character.age.trim().length > 100) {
      throw new Error(`Character ${index + 1} age must be a string of at most 100 characters`);
    }
    if (typeof character.description !== 'string' || character.description.trim().length > 2000) {
      throw new Error(`Character ${index + 1} description must be a string of at most 2000 characters`);
    }
    if (typeof character.imageUrl !== 'string') {
      throw new Error(`Character ${index + 1} imageUrl must be a string`);
    }
    const imageUrl = character.imageUrl.trim();
    if (imageUrl && !/^https?:\/\//i.test(imageUrl)) {
      throw new Error(`Character ${index + 1} imageUrl must be an HTTP URL`);
    }
    return {
      name: character.name.trim(),
      age: character.age.trim(),
      description: character.description.trim(),
      imageUrl
    };
  });
}

// Task state store
const tasks = {};
const imageQueue = [];   // parallel image tasks

// Concurrency config (overridable via env for tuning)
const IMAGE_CONCURRENCY = parseInt(process.env.IMAGE_CONCURRENCY || '10', 10);
let activeImageWorkers = 0;

// ─── GLOBAL GENERATION GATE (anti-throttle / anti-quota-exhaustion) ───────────
// Google Flow throttles when the account sends too many generation requests in a
// short window (PUBLIC_ERROR_USER_REQUESTS_THROTTLED) and blocks models for the
// day once their daily quota is spent (PER_MODEL_DAILY_QUOTA_REACHED).
// Strategy:
//  1. Sliding-window rate limiter: never fire more than N generation triggers per
//     minute across ALL workers, so bursts don't trip Google's user throttle.
//  2. Circuit breaker: on any RESOURCE_EXHAUSTED / 429, open a global backoff
//     window; every worker waits for it to close before the next trigger.
//  3. Requeue instead of fail: throttled tasks go back to pending and retry after
//     the window, instead of dying and burning AutoTool retry attempts.
//  4. Daily-quota model blacklist: models that hit PER_MODEL_DAILY_QUOTA_REACHED
//     are skipped for the rest of the process lifetime (fallback chain moves on).

const RATE_WINDOW_MS = 60 * 1000;
const VIDEO_MAX_PER_WINDOW = parseInt(process.env.VIDEO_MAX_PER_MINUTE || '2', 10);
const IMAGE_MAX_PER_WINDOW = parseInt(process.env.IMAGE_MAX_PER_MINUTE || '4', 10);
const THROTTLE_MAX_BACKOFF_MS = parseInt(process.env.THROTTLE_MAX_BACKOFF_MS || (10 * 60 * 1000), 10);
const videoTriggerTimes = [];
const imageTriggerTimes = [];

const throttleState = {
  video: { until: 0, backoffMs: 30 * 1000 },
  image: { until: 0, backoffMs: 30 * 1000 }
};

const imageQuotaExhaustedModels = new Set();

function isThrottleError(error) {
  const raw = [error?.code, error?.message, error].filter(Boolean).map(String).join(' | ');
  return /RESOURCE_EXHAUSTED|USER_REQUESTS_THROTTLED|\b429\b|quota|UNUSUAL_ACTIVITY|reCAPTCHA evaluation failed/i.test(raw);
}

function isDailyQuotaError(error) {
  return /PER_MODEL_DAILY_QUOTA_REACHED|DAILY_QUOTA|Resource has been exhausted/i.test(String(error?.message || ''));
}

function registerThrottle(type, error) {
  const state = throttleState[type];
  const now = Date.now();
  const wasActive = state.until > now;
  state.backoffMs = Math.min(wasActive ? state.backoffMs * 2 : 30 * 1000, THROTTLE_MAX_BACKOFF_MS);
  state.until = now + state.backoffMs;
  logger.warn(`[Throttle] ${type} circuit ${wasActive ? 'RE-OPENED' : 'OPENED'}: pausing ${type} for ${Math.round(state.backoffMs / 1000)}s (${String(error?.message || error).slice(0, 100)})`);
}

async function waitForThrottleGate(type) {
  const state = throttleState[type];
  while (state.until > Date.now()) {
    const waitMs = state.until - Date.now();
    logger.info(`[Throttle] ${type} circuit open, sleeping ${Math.round(waitMs / 1000)}s...`);
    await sleep(Math.min(waitMs, 15 * 1000));
  }
}

async function acquireGenerationSlot(type) {
  await waitForThrottleGate(type);
  const limit = type === 'video' ? VIDEO_MAX_PER_WINDOW : IMAGE_MAX_PER_WINDOW;
  const arr = type === 'video' ? videoTriggerTimes : imageTriggerTimes;
  const now = Date.now();
  const windowStart = now - RATE_WINDOW_MS;
  while (arr.length && arr[0] < windowStart) arr.shift();
  if (arr.length < limit) {
    arr.push(now);
    return;
  }
  const waitMs = arr[0] + RATE_WINDOW_MS - now;
  logger.info(`[RateLimit] ${type} slot full (${arr.length}/${limit} per minute), waiting ${Math.round(waitMs / 1000)}s...`);
  await sleep(Math.min(waitMs + 500, 15 * 1000));
  await acquireGenerationSlot(type);
}

// Requeue a task after a throttle/429 so it retries when the system calms down,
// instead of being marked failed and burning the user's / AutoTool's attempts.
async function requeueThrottledTask(task, type) {
  const retryCount = Number(task.retryCount) || 0;
  if (retryCount >= 10) {
    const failure = getFriendlyTaskFailure(
      new Error('Hệ thống đang xử lý nhiều yêu cầu cùng lúc. Hãy chờ một lúc rồi thử lại.'),
      type
    );
    task.status = 'failed';
    task.error = failure.message;
    task.errorCode = failure.code || 'THROTTLE_LIMIT';
    await task.docRef.update({ status: 'failed', error: failure.message, errorCode: task.errorCode });
    logger.warn(`[Throttle] ${type} task ${task.id} gave up after ${retryCount} requeues`);
    return;
  }
  task.status = 'pending';
  task.error = null;
  task.errorCode = null;
  task.retryCount = retryCount + 1;
  await task.docRef.update({
    status: 'pending',
    error: null,
    errorCode: null,
    retryCount: retryCount + 1,
    retriedAt: Date.now()
  });
  if (type === 'video') {
    videoScheduler.enqueue(task.id);
  } else {
    imageQueue.push(task.id);
  }
  logger.info(`[Throttle] ${type} task ${task.id} requeued after throttle (retry ${retryCount + 1})`);
}

// ─── SESSION CACHE (anti-account-sharing) ────────────────────────────────────
const SESSION_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const sessionCache = new Map(); // userId -> { sessionId, expiresAt }

function getSessionId(userId) {
  const cached = sessionCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.sessionId;
  return null;
}

function setSessionId(userId, sessionId) {
  sessionCache.set(userId, { sessionId, expiresAt: Date.now() + SESSION_CACHE_TTL_MS });
}

async function validateSession(userId, sessionId, isSupabase = false) {
  if (!userId || !sessionId) return false;
  const cached = sessionCache.get(userId);
  // Nếu cache khớp sessionId gửi lên -> hợp lệ ngay
  if (cached && cached.expiresAt > Date.now() && cached.sessionId === sessionId) return true;
  try {
    if (isSupabase) {
      const { data, error } = await supabase.from('profiles').select('meo3_session_id').eq('id', userId).maybeSingle();
      const stored = data?.meo3_session_id || null;
      if (!stored) {
        sessionCache.set(userId, { sessionId, expiresAt: Date.now() + SESSION_CACHE_TTL_MS });
        return true;
      }
      sessionCache.set(userId, { sessionId: stored, expiresAt: Date.now() + SESSION_CACHE_TTL_MS });
      return stored === sessionId;
    } else {
      const userSnap = await db.collection('users').doc(userId).get();
      const data = userSnap.exists ? userSnap.data() : {};
      const storedSessionId = data.sessionId || null;
      if (!storedSessionId) return true;
      sessionCache.set(userId, { sessionId: storedSessionId, expiresAt: Date.now() + SESSION_CACHE_TTL_MS });
      return storedSessionId === sessionId;
    }
  } catch (err) {
    logger.warn(`[Session] Failed to validate session for ${userId}: ${err.message}`);
    return false;
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseSupabaseUserId(raw) {
  if (!raw) return null;
  const str = String(raw).trim().replace(/^aqua_(?:food_|fashion_)?/, '');
  return UUID_REGEX.test(str) ? str : null;
}

const VIDEO_CONCURRENCY = parseInt(process.env.VIDEO_CONCURRENCY || '10', 10);
const TASK_RETRY_LIMIT = 3;
const userVideoLimits = new UserVideoLimitProvider({
  db,
  ttlMs: Number(process.env.USER_TIER_CACHE_TTL_MS || 2 * 60 * 1000),
  logger
});
const videoScheduler = new PerUserVideoScheduler({
  globalLimit: VIDEO_CONCURRENCY,
  getUserId: taskId => {
    const t = tasks[taskId];
    if (!t) return 'anonymous';
    if (String(t.toolType || '') === 'drama_child_ultra5x') {
      return `__ultra5x_drama_${String(t.userEmail || 'pool').toLowerCase()}`;
    }
    return t.userId || 'anonymous';
  },
  getUserLimit: userId => userVideoLimits.getLimit(userId),
  runTask: taskId => runVideoTask(taskId),
  onError: (error, taskId) => logger.error(`[Video] Scheduler error${taskId ? ` for ${taskId}` : ''}`, error)
});

// Round-robin across video nicks. The 2nd video nick is used only once its
// profile + cookies exist (so it's safe before the user logs it in).
let videoClientRR = 0;
function getVideoClients() {
  const list = [apiClient];
  const useSingleProfile = process.env.SINGLE_PROFILE === 'true';
  if (!useSingleProfile) {
    if (fs.existsSync(config.VIDEO2_COOKIE_FILE) && fs.existsSync(config.VIDEO2_USER_DATA_DIR)) {
      list.push(apiClient.video2);
    }
  }
  return list;
}
function nextVideoClient() {
  const list = getVideoClients();
  videoClientRR = (videoClientRR + 1) % list.length;
  return list[videoClientRR];
}

function getTaskFailureText(error) {
  return [error?.code, error?.message, error].filter(Boolean).map(String).join(' | ');
}

function sanitizeUserErrorText(text, type = 'video') {
  const label = type === 'video' ? 'video' : 'hình ảnh';
  let s = String(text || '').trim();
  if (!s) return `Không tạo được ${label}. Hãy thử lại.`;

  // Xóa HTML tags nếu có
  s = s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  if (/PROMPT_CONTENT_POLICY_VIOLATION|restricted content|sexual content|CONTENT_POLICY|DANGER_FILTER/i.test(s)) {
    return `Không thể tạo ${label} này do câu lệnh hoặc ảnh chưa phù hợp với tiêu chuẩn an toàn của hệ thống. Vui lòng đổi prompt.`;
  }
  if (/503|Site Maintenance|maintenance/i.test(s)) {
    return 'Máy chủ AI đang bảo trì hoặc nâng cấp hệ thống. Vui lòng thử lại sau ít phút.';
  }
  if (/TIMED_OUT|TIMEOUT|timeout|quá thời gian chờ/i.test(s)) {
    return `Hệ thống xử lý quá thời gian chờ tạo ${label}. Vui lòng bấm Thử lại.`;
  }

  s = s
    .replace(/^FLOW_TASK_ERROR\s*\|\s*/i, '')
    .replace(/^FLOW_TASK_ERROR:\s*/i, '')
    .replace(/FLOW_TASK_ERROR/gi, '')
    .replace(/Google\s*Flow/gi, 'Hệ thống AI')
    .replace(/\bFlow\b/g, 'Hệ thống AI')
    .replace(/chính sách an toàn của Google/gi, 'tiêu chuẩn an toàn của hệ thống')
    .replace(/bị Google giới hạn/gi, 'đang bận xử lý nhiều yêu cầu')
    .replace(/Google đang giới hạn tài khoản/gi, 'Hệ thống đang xử lý nhiều yêu cầu')
    .replace(/\bcủa Google\b/gi, 'của hệ thống')
    .replace(/\bGoogle\b/gi, 'hệ thống')
    .replace(/image\.aidancing\.net|audio\.aidancing\.net|aidancing\.net|Aidancing/gi, 'máy chủ AI')
    .replace(/api\.snapgen\.ai|snapgen\.ai|\bsnapgen\b/gi, 'máy chủ AI')
    .replace(/meo3-server|meo3\.cloud|\bmeo3\b/gi, 'hệ thống')
    .replace(/AutoClick[^:]*/gi, 'Hệ thống xử lý')
    .replace(/PyAutoGUI/gi, 'Hệ thống')
    .replace(/tải về máy tính/gi, 'trả về kết quả')
    .replace(/trên đĩa:?.*/gi, '')
    .replace(/sau\s+\d+(\.\d+)?s\.?$/i, '')
    .trim();
  if (!s || /^(Error|Exception|failed|Lỗi\s*:?)/i.test(s)) {
    return `Không tạo được ${label}. Vui lòng thử lại.`;
  }
  return s;
}

function getFriendlyTaskFailure(error, type = 'video') {
  const rawCode = getTaskFailureText(error) || 'TASK_FAILED';
  const label = type === 'video' ? 'video' : 'hình ảnh';

  if (/503|Site Maintenance|maintenance/i.test(rawCode)) {
    return { code: 'SERVER_MAINTENANCE', message: 'Máy chủ AI đang bảo trì hoặc nâng cấp hệ thống. Vui lòng thử lại sau ít phút.' };
  }
  if (/PROMPT_CONTENT_POLICY_VIOLATION|restricted content|sexual content|CONTENT_POLICY/i.test(rawCode)) {
    return { code: 'CONTENT_POLICY_VIOLATION', message: `Nội dung câu lệnh hoặc ảnh chưa phù hợp với tiêu chuẩn an toàn của hệ thống. Vui lòng điều chỉnh lại prompt.` };
  }
  if (/CHILD_DANGER|PUBLIC_ERROR_MINOR/i.test(rawCode)) {
    return { code: rawCode, message: 'Nội dung có yếu tố người chưa thành niên không phù hợp. Hãy đổi ảnh hoặc nội dung.' };
  }
  if (/AUDIO_FILTER|AUDIO_GENERATION_FILTERED/i.test(rawCode)) {
    return { code: rawCode, message: 'Âm thanh bị bộ lọc từ chối. Hãy chỉnh prompt rồi thử lại.' };
  }
  if (/IP_INPUT_IMAGE|IP_PROHIBITED/i.test(rawCode)) {
    return { code: rawCode, message: 'Ảnh đầu vào có thể chứa nội dung được bảo hộ. Hãy đổi ảnh khác.' };
  }
  if (/PROMINENT/i.test(rawCode)) {
    return { code: rawCode, message: 'Ảnh có thể giống người nổi tiếng. Hãy đổi ảnh khác.' };
  }
  if (/PUBLIC_ERROR_SEXUAL/i.test(rawCode)) {
    return { code: rawCode, message: 'Nội dung có yếu tố nhạy cảm và bị bộ lọc từ chối. Hãy đổi ảnh hoặc prompt.' };
  }
  if (/FLOW_TASK_ERROR|từ chối tạo|tiêu chuẩn an toàn|chính sách an toàn|DANGER_FILTER|UNSAFE|INAPPROPRIATE|SAFETY|MEDIA_GENERATION_STATUS_FILTERED/i.test(rawCode)) {
    return {
      code: 'FLOW_TASK_ERROR',
      message: `Không thể tạo ${label} này (hình ảnh hoặc nội dung câu lệnh chưa phù hợp với tiêu chuẩn an toàn của hệ thống). Vui lòng đổi ảnh hoặc điều chỉnh nội dung rồi thử lại.`
    };
  }
  if (/PUBLIC_ERROR_MODEL_ACCESS_DENIED/i.test(rawCode)) {
    return { code: rawCode, message: 'Mẫu AI này tạm thời không khả dụng. Hãy thử lại sau giây lát.' };
  }
  if (/PUBLIC_ERROR_USER_REQUESTS_THROTTLED/i.test(rawCode)) {
    return { code: rawCode, message: 'Bạn đang gửi yêu cầu hơi nhanh. Hãy chờ vài giây rồi thử lại.' };
  }
  if (/Failed to enqueue generation/i.test(rawCode)) {
    return { code: rawCode, message: 'Hệ thống chưa tiếp nhận được lệnh tạo. Hãy bấm Thử lại.' };
  }
  if (/INVALID_ARGUMENT|invalid argument/i.test(rawCode)) {
    return { code: rawCode, message: 'Yêu cầu có tham số không hợp lệ (ảnh hoặc tỷ lệ). Hãy kiểm tra lại rồi thử.' };
  }
  if (/VIDEO_DOWNLOAD_FAILED|IMAGE_URL_CAPTURE_FAILED|IMAGE_UPLOAD_R2_FAILED|Could not capture URL|Upload R2 failed|No successful media generated|không tồn tại trên đĩa|chưa lưu được kết quả/i.test(rawCode)) {
    return { code: rawCode, message: 'Tác phẩm đã xử lý nhưng hệ thống chưa lưu được kết quả. Hãy bấm Thử lại.' };
  }
  if (/Failed to resolve media download link/i.test(rawCode)) {
    return { code: rawCode, message: 'Video đã tạo xong nhưng không tải được kết quả. Hãy bấm Thử lại.' };
  }
  if (/TIMED_OUT|TIMEOUT|timeout|quá thời gian chờ/i.test(rawCode)) {
    return { code: rawCode, message: 'Hệ thống xử lý quá thời gian chờ. Hãy bấm Thử lại.' };
  }
  if (/Generation job finished with state: FAILED/i.test(rawCode)) {
    return { code: rawCode, message: 'Tiến trình tạo bị gián đoạn trên máy chủ. Hãy bấm Thử lại.' };
  }
  if (/UNUSUAL_ACTIVITY|reCAPTCHA|PERMISSION_DENIED/i.test(rawCode)) {
    return { code: rawCode, message: 'Hệ thống đang bận xử lý nhiều yêu cầu. Hãy chờ khoảng 30 giây rồi thử lại.' };
  }
  if (/OAuth token|capture token|UNAUTHENTICATED|UNAUTHORIZED|\b401\b/i.test(rawCode)) {
    return { code: rawCode, message: 'Phiên kết nối của máy chủ tạm thời bị gián đoạn. Hãy thử lại sau.' };
  }
  if (/QUOTA|RESOURCE_EXHAUSTED|\b429\b/i.test(rawCode)) {
    return { code: rawCode, message: 'Hạn mức xử lý của hệ thống đang tạm đầy. Hãy thử lại sau.' };
  }
  if (/Requested entity was not found|\bNOT_FOUND\b|\b404\b/i.test(rawCode)) {
    return { code: rawCode, message: 'Mẫu AI tạm thời không khả dụng. Hãy thử lại sau.' };
  }
  if (/\bINTERNAL\b|Internal error|INTERNAL_ERROR|AutoClick|gặp sự cố/i.test(rawCode)) {
    return { code: rawCode, message: 'Hệ thống đang quá tải hoặc gặp sự cố tạm thời. Hãy bấm Thử lại.' };
  }
  return {
    code: 'TASK_FAILED',
    message: sanitizeUserErrorText(error?.message || String(error || `Không tạo được ${label}. Hãy thử lại.`), type)
  };
}

function isRetryableTaskFailure(task) {
  const rawCode = [task?.errorCode, task?.error].filter(Boolean).map(String).join(' | ');
  if (!rawCode) return false;
  if (/CHILD_DANGER|PUBLIC_ERROR_MINOR|AUDIO_FILTER|AUDIO_GENERATION_FILTERED|IP_INPUT_IMAGE|IP_PROHIBITED|PROMINENT|PUBLIC_ERROR_SEXUAL|DANGER_FILTER|UNSAFE|INAPPROPRIATE|SAFETY|MEDIA_GENERATION_STATUS_FILTERED/i.test(rawCode)) {
    return false;
  }
  return /INTERNAL|TIMED_OUT|TIMEOUT|timeout|VIDEO_DOWNLOAD_FAILED|IMAGE_URL_CAPTURE_FAILED|IMAGE_UPLOAD_R2_FAILED|Generation job finished with state: FAILED|Failed to enqueue generation|Failed to resolve media download link|UNUSUAL_ACTIVITY|reCAPTCHA|PERMISSION_DENIED|OAuth token|capture token|UNAUTHENTICATED|UNAUTHORIZED|\b401\b|QUOTA|RESOURCE_EXHAUSTED|\b429\b|Requested entity was not found|\bNOT_FOUND\b|\b404\b|Could not capture URL|Upload R2 failed|No successful media generated/i.test(rawCode);
}

// CORS: only allow same-origin (legacy UI) + the public web app domain.
// Never allow arbitrary origins to hit the API.
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true); // same-origin / non-browser requests
    if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
      return callback(null, true);
    }
    const allowed = [
      'http://localhost:3456',
      'https://api.meo3.cloud',
      'https://tool-video.pages.dev',
      'https://meo3.cloud'
    ];
    if (allowed.includes(origin)) return callback(null, true);
    return callback(null, false); // don't set CORS headers → browser blocks
  },
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'x-session-token', 'x-api-key']
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── LOCAL-ONLY GUARD ────────────────────────────────────────────────────────
// Sensitive endpoints that can modify Google sessions, burn credits, or upload
// files must only be reachable from the local Mac (or local network). The
// Cloudflare tunnel exposes the API to the internet, so any non-local request
// to these paths is rejected outright.
const LOCAL_ONLY_PATHS = [
  '/api/set-cookies',
  '/api/user-info',
  '/api/token-status',
  '/force-refresh',
  '/captcha',
  '/api/generate-video',
  '/api/generate-image',
  '/api/admin/chrome-profiles',
  '/api/internal/upsert-task',
  '/api/bulk-send',
  '/api/bulk-status'
];

// API-key protected endpoints: reachable through the tunnel but require a
// shared secret header (used by external scripts like ai_web3/aff).
const API_KEY_PATHS = ['/api/try-on'];
const TRY_ON_API_KEY = process.env.TRY_ON_API_KEY || '';

function isValidApiKey(req) {
  if (!TRY_ON_API_KEY) return false;
  return req.headers['x-api-key'] === TRY_ON_API_KEY
    || req.headers.authorization === TRY_ON_API_KEY
    || req.headers.authorization === `Bearer ${TRY_ON_API_KEY}`;
}

function isLocalRequest(req) {
  // Cloudflare tunnel / Nginx runs on the same host, so remoteAddress is always
  // loopback. Real internet requests carry cf-connecting-ip / x-forwarded-for /
  // x-real-ip headers injected by proxy — their presence means it's NOT local.
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-real-ip']) {
    return false;
  }
  const ip = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

app.use((req, res, next) => {
  if (LOCAL_ONLY_PATHS.some(p => req.path === p || req.path.startsWith(p + '/'))) {
    if (!isLocalRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: endpoint is local-only' });
    }
  }
  if (API_KEY_PATHS.some(p => req.path === p || req.path.startsWith(p + '/'))) {
    if (!isValidApiKey(req)) {
      return res.status(401).json({ error: 'Unauthorized: missing or invalid X-API-Key' });
    }
  }
  next();
});

// Serve static frontend files from 'public' directory
app.use(express.static(path.join(__dirname, '../public')));

// Captcha service endpoints
app.get('/health', (req, res) => {
  res.json(captchaService.getHealth());
});

app.get('/captcha', async (req, res) => {
  const action = req.query.action || 'IMAGE_GENERATION';
  try {
    const token = await captchaService.solveCaptcha(action);
    res.json({ captcha: token });
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

app.post('/force-refresh', (req, res) => {
  const count = captchaService.forceRefresh();
  res.json({ refreshed: count });
});

// Rest API Endpoints
app.get('/api/token-status', async (req, res) => {
  const hasToken = !!browserManager.oauthToken;
  const age = browserManager.tokenCapturedAt ? Math.round((Date.now() - browserManager.tokenCapturedAt) / 1000) : 0;
  res.json({ hasToken, age });
});

// Debug: extension bridge & rotation status
app.get('/api/ext-status', (req, res) => {
  const connected = _clientOrder.filter(id => {
    const ws = _extClients.get(id);
    return ws && ws.readyState === 1;
  });
  const slotIndex = connected.length > 1
    ? Math.floor(Date.now() / ROTATION_INTERVAL_MS) % connected.length
    : 0;
  const activeClientId = connected[slotIndex] || null;
  const pendingByClient = {};
  for (const { clientId } of _extPending.values()) {
    pendingByClient[clientId] = (pendingByClient[clientId] || 0) + 1;
  }
  const slotMinutes = Math.round(ROTATION_INTERVAL_MS / 60000);
  const currentSlot  = Math.floor(Date.now() / ROTATION_INTERVAL_MS);
  const nextSlotInMs = (currentSlot + 1) * ROTATION_INTERVAL_MS - Date.now();
  res.json({
    totalConnected: connected.length,
    clients: connected.map((id, i) => ({
      clientId: id,
      profileId: _extClients.get(id)?._profileId || '(chưa HELLO)',
      isActive: i === slotIndex,
      pendingTasks: pendingByClient[id] || 0,
    })),
    activeClientId,
    activeProfileId: _extClients.get(activeClientId)?._profileId || null,
    rotationIntervalMins: slotMinutes,
    currentSlot,
    nextRotationInSecs: Math.round(nextSlotInMs / 1000),
    clientOrder: _clientOrder,
    totalPending: _extPending.size,
  });
});

// ── Bulk AI Studio WS API ─────────────────────────────────────────────────────
// POST /api/bulk-send — nhận danh sách prompt, broadcast từng dòng tới Bulk AI tool
// Body: { prompts: ["9:16|prompt1", "prompt2", ...], delayMs: 500 }
app.post('/api/bulk-send', (req, res) => {
  const { prompts = [], delayMs = 500, ratio = '9:16' } = req.body || {};
  if (!Array.isArray(prompts) || prompts.length === 0) {
    return res.status(400).json({ ok: false, error: 'prompts array is empty' });
  }
  if (_bulkAiClients.size === 0) {
    return res.status(503).json({ ok: false, error: 'No Bulk AI tool connected on ws://localhost:7789' });
  }

  // Broadcast từng prompt với delay để tool xử lý tuần tự
  (async () => {
    for (let i = 0; i < prompts.length; i++) {
      let line = String(prompts[i]).trim();
      // Nếu chưa có ratio prefix → thêm vào
      if (!line.includes('|')) line = `${ratio}|${line}`;
      bulkAiBroadcast(line);
      logger.info(`[BulkAI] Sent prompt ${i + 1}/${prompts.length}: "${line.slice(0, 60)}"`);
      if (i < prompts.length - 1) await new Promise(r => setTimeout(r, delayMs));
    }
  })();

  res.json({ ok: true, sent: prompts.length, clients: _bulkAiClients.size });
});

// GET /api/bulk-status — trạng thái kết nối Bulk AI WS
app.get('/api/bulk-status', (req, res) => {
  res.json({
    wsPort: BULK_AI_WS_PORT,
    wsUrl: `ws://localhost:${BULK_AI_WS_PORT}`,
    connectedClients: _bulkAiClients.size,
  });
});

// ── Admin Chrome Profiles Management API ──────────────────────────────────────
app.get('/api/admin/chrome-profiles', (req, res) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const state = refresh
      ? chromeProfileManager.scanChromeProfiles()
      : chromeProfileManager.getProfilesState();
    const openWindows = chromeProfileManager.getOpenChromeWindows();
    res.json({ ok: true, ...state, openWindows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/chrome-profiles/refresh', (req, res) => {
  try {
    const state = chromeProfileManager.scanChromeProfiles();
    const openWindows = chromeProfileManager.getOpenChromeWindows();
    res.json({ ok: true, ...state, openWindows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/chrome-profiles/update', async (req, res) => {
  try {
    const state = await chromeProfileManager.updateProfileConfig(req.body || {});
    const openWindows = chromeProfileManager.getOpenChromeWindows();
    res.json({ ok: true, ...state, openWindows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/chrome-profiles/create', async (req, res) => {
  try {
    const state = await chromeProfileManager.createChromeBox(req.body || {});
    const openWindows = chromeProfileManager.getOpenChromeWindows();
    res.json({ ok: true, ...state, openWindows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/chrome-profiles/delete', async (req, res) => {
  try {
    const state = await chromeProfileManager.deleteChromeBox(req.body || {});
    const openWindows = chromeProfileManager.getOpenChromeWindows();
    res.json({ ok: true, ...state, openWindows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/user-info', async (req, res) => {
  try {
    const projectId = await apiClient.ensureProject();
    const data = await apiClient.getProjectData(projectId);
    res.json({
      userTier: apiClient.userTier,
      paygateTier: apiClient.paygateTier,
      projectId: apiClient.projectId,
      modelConfig: data.modelConfig,
      userData: data.userData
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const TIKTOK_LOG_FILE = path.join(__dirname, '../tiktok_events_summary.json');

// Initialize log file if it doesn't exist
if (!fs.existsSync(TIKTOK_LOG_FILE)) {
  fs.writeFileSync(TIKTOK_LOG_FILE, JSON.stringify({
    summary: {},
    uniqueUsers: {},
    recentLogs: []
  }, null, 2));
}

function logTikTokEvent(eventName, ip, uid, metadata = {}) {
  try {
    let data = { summary: {}, uniqueUsers: {}, recentLogs: [] };
    try {
      const content = fs.readFileSync(TIKTOK_LOG_FILE, 'utf8');
      data = JSON.parse(content);
    } catch (e) {
      logger.error('Failed to parse tiktok log file, resetting:', e.message);
    }

    if (!data.summary) data.summary = {};
    if (!data.uniqueUsers) data.uniqueUsers = {};
    if (!data.recentLogs) data.recentLogs = [];

    // Increment summary count
    data.summary[eventName] = (data.summary[eventName] || 0) + 1;

    // Track unique user identifier
    const userIdentifier = uid || ip || 'unknown';
    if (!data.uniqueUsers[eventName]) {
      data.uniqueUsers[eventName] = [];
    }
    if (!data.uniqueUsers[eventName].includes(userIdentifier)) {
      data.uniqueUsers[eventName].push(userIdentifier);
    }

    // Append to logs
    data.recentLogs.unshift({
      timestamp: new Date().toISOString(),
      eventName,
      ip,
      uid,
      metadata
    });

    if (data.recentLogs.length > 1000) {
      data.recentLogs = data.recentLogs.slice(0, 1000);
    }

    fs.writeFileSync(TIKTOK_LOG_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    logger.error('Failed to write tiktok event log:', err.message);
  }
}

app.get('/api/track/redirect', async (req, res) => {
  const { ref } = req.query;
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const userAgent = req.headers['user-agent'] || 'unknown';
  const platform = /iphone|ipad|ipod/i.test(userAgent) ? 'iOS' : /android/i.test(userAgent) ? 'Android' : 'Desktop';
  const referrer = req.headers['referer'] || 'unknown';

  const isInApp = /FBAN|FBAV|Instagram|Messenger|TikTok|Zalo/i.test(userAgent);

  logger.info(`[Tracking] User hit redirect route: ref=${ref}, IP=${ip}, Platform=${platform}, isInApp=${isInApp}`);
  
  // Log event in local file (always)
  logTikTokEvent(isInApp ? 'land_webview' : 'land', ip, null, { ref, platform, referrer });



  res.json({ success: true });
});

app.post('/api/track/login', async (req, res) => {
  const { uid, email, displayName, source } = req.body;
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const userAgent = req.headers['user-agent'] || 'unknown';
  const platform = /iphone|ipad|ipod/i.test(userAgent) ? 'iOS' : /android/i.test(userAgent) ? 'Android' : 'Desktop';

  const isGuest = !email || email === 'no-email';
  const sourceName = source ? source.toUpperCase() : 'TIKTOK';
  const userType = isGuest ? '(DÙNG THỬ ẨN DANH)' : '';

  logger.info(`[Tracking] ${sourceName} user logged in successfully: uid=${uid}, email=${email}, name=${displayName}`);
  logTikTokEvent(isGuest ? 'login_guest_success' : 'login_success', ip, uid, { email, displayName, platform, source });

  try {
    const lines = [
      `🔑 <b>USER ${sourceName} ${userType} ĐĂNG NHẬP THÀNH CÔNG</b>`,
      `👤 User ID: <code>${uid}</code>`,
      `📧 Email: <code>${email || 'Khách dùng thử'}</code>`,
      `📛 Tên: <b>${displayName || 'Khách dùng thử'}</b>`,
      `💻 Thiết bị: <b>${platform}</b>`,
      `📡 IP: <code>${ip}</code>`
    ];
    await telegram.sendMessage(lines.join('\n'));
  } catch (e) {
    logger.error('Failed to send telegram login tracking:', e.message);
  }

  res.json({ success: true });
});

app.post('/api/track/tiktok-event', async (req, res) => {
  const { eventName, uid, metadata } = req.body;
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  logTikTokEvent(eventName, ip, uid, metadata);
  res.json({ success: true });
});

app.get('/tiktok-report', (req, res) => {
  try {
    if (!fs.existsSync(TIKTOK_LOG_FILE)) {
      return res.send('<h1 style="font-family: sans-serif; text-align: center; margin-top: 100px; color: #475569;">Chưa có dữ liệu sự kiện TikTok nào được ghi nhận.</h1>');
    }
    const data = JSON.parse(fs.readFileSync(TIKTOK_LOG_FILE, 'utf8'));
    
    // Build event list rows
    const events = Object.keys(data.summary || {}).map(name => {
      const total = data.summary[name] || 0;
      const unique = data.uniqueUsers[name] ? data.uniqueUsers[name].length : 0;
      return `
        <tr>
          <td><strong>${name}</strong></td>
          <td>${total}</td>
          <td>${unique}</td>
        </tr>
      `;
    }).join('');

    const recentRows = (data.recentLogs || []).slice(0, 100).map(log => {
      return `
        <tr>
          <td>${new Date(log.timestamp).toLocaleString('vi-VN')}</td>
          <td><span class="badge">${log.eventName}</span></td>
          <td><code>${log.ip}</code></td>
          <td><code>${log.uid || '-'}</code></td>
          <td><pre>${JSON.stringify(log.metadata || {})}</pre></td>
        </tr>
      `;
    }).join('');

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>TikTok Ads Funnel Report</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #0f172a; color: #f8fafc; padding: 24px; }
          .container { max-width: 1000px; margin: 0 auto; }
          h1 { color: #f1f5f9; border-bottom: 1px solid #334155; padding-bottom: 12px; }
          table { width: 100%; border-collapse: collapse; margin-top: 20px; background: #1e293b; border-radius: 8px; overflow: hidden; }
          th, td { padding: 12px 16px; text-align: left; border-bottom: 1px solid #334155; }
          th { background: #334155; color: #cbd5e1; font-weight: 600; }
          tr:hover { background: rgba(255, 255, 255, 0.02); }
          .badge { background: #3b82f6; padding: 4px 8px; border-radius: 4px; font-size: 0.8rem; font-weight: bold; }
          pre { margin: 0; font-size: 0.8rem; color: #94a3b8; max-width: 400px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
          .summary-card { display: flex; gap: 16px; margin-bottom: 24px; }
          .card { background: #1e293b; padding: 20px; border-radius: 8px; flex: 1; border: 1px solid #334155; }
          .card h3 { margin: 0 0 8px 0; color: #94a3b8; font-size: 0.9rem; }
          .card p { margin: 0; font-size: 1.8rem; font-weight: bold; color: #38bdf8; }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>📊 Báo cáo phễu quảng cáo TikTok Ads (meo3)</h1>
          
          <div class="summary-card">
            <div class="card">
              <h3>Lượt click vào web (Land)</h3>
              <p>${data.summary['land'] || 0} (${data.uniqueUsers['land'] ? data.uniqueUsers['land'].length : 0} unique)</p>
            </div>
            <div class="card">
              <h3>Bấm nút Đăng nhập</h3>
              <p>${data.summary['click_login'] || 0} (${data.uniqueUsers['click_login'] ? data.uniqueUsers['click_login'].length : 0} unique)</p>
            </div>
            <div class="card">
              <h3>Đăng nhập thành công</h3>
              <p>${data.summary['login_success'] || 0} (${data.uniqueUsers['login_success'] ? data.uniqueUsers['login_success'].length : 0} unique)</p>
            </div>
          </div>

          <h2>📌 Thống kê số lượng sự kiện</h2>
          <table>
            <thead>
              <tr>
                <th>Tên sự kiện</th>
                <th>Tổng số lượt bấm (Clicks)</th>
                <th>Số người duy nhất (Unique)</th>
              </tr>
            </thead>
            <tbody>
              ${events}
            </tbody>
          </table>

          <h2 style="margin-top: 40px;">🕒 100 Sự kiện gần đây nhất</h2>
          <table>
            <thead>
              <tr>
                <th>Thời gian</th>
                <th>Sự kiện</th>
                <th>Địa chỉ IP</th>
                <th>User ID (Firebase)</th>
                <th>Chi tiết dữ liệu</th>
              </tr>
            </thead>
            <tbody>
              ${recentRows}
            </tbody>
          </table>
        </div>
      </body>
      </html>
    `;
    res.send(html);
  } catch (err) {
    res.status(500).send('Error rendering report: ' + err.message);
  }
});

// Set Cookies dynamically
app.post('/api/set-cookies', async (req, res) => {
  const { cookies } = req.body;
  if (!cookies) {
    return res.status(400).json({ error: 'Missing cookies parameter' });
  }

  try {
    const serialized = typeof cookies === 'string' ? cookies : JSON.stringify(cookies);
    fs.writeFileSync(config.COOKIE_FILE, serialized, 'utf-8');
    logger.info('Cookies updated successfully. Injecting into browser...');
    
    // Sync to Firestore
    try {
      await db.collection('settings').doc('cookies').set({
        cookies: serialized,
        updatedAt: new Date().toISOString()
      }, { merge: true });
      logger.info('Cookies synced to Firestore settings/cookies');
    } catch (dbErr) {
      logger.warn('Failed to sync cookies to Firestore:', dbErr);
    }
    
    if (browserManager.browser && browserManager.cdp) {
      await browserManager.injectCookies();
      await browserManager.refreshSession();
    } else {
      logger.info('Browser not initialized yet. Cookies will be injected on startup.');
    }

    res.json({ success: true, message: 'Cookies updated and injected successfully' });
  } catch (err) {
    res.status(500).json({ error: `Failed to update cookies: ${err.message}` });
  }
});

// AI Image Tools endpoint: handles try-on, clean & extend 9:16, or swap face
app.post('/api/try-on', upload.fields([
  { name: 'personImage', maxCount: 1 },
  { name: 'garmentImage', maxCount: 1 }
]), async (req, res) => {
  const { userId, model, aspectRatio, description, preserve, toolType, bgPreset, bgCustom } = req.body;
  if (!req.files || !req.files['personImage']) {
    return res.status(400).json({ error: 'Missing personImage file' });
  }

  try {
    const personFile = req.files['personImage'][0];
    
    // Upload person to R2
    logger.info(`Image Tool: Uploading person image to R2...`);
    const personBuffer = fs.readFileSync(personFile.path);
    const personExt = path.extname(personFile.originalname) || '.jpg';
    const personKey = `meo3/inputs/${uuidv4()}${personExt}`;
    const personUrl = await uploadToR2(personBuffer, personKey, 'image/jpeg');
    
    // Delete temp person file
    try { fs.unlinkSync(personFile.path); } catch (e) {}

    let garmentUrl = null;
    if (req.files['garmentImage'] && req.files['garmentImage'][0]) {
      const garmentFile = req.files['garmentImage'][0];
      logger.info(`Image Tool: Uploading garment image to R2...`);
      const garmentBuffer = fs.readFileSync(garmentFile.path);
      const garmentExt = path.extname(garmentFile.originalname) || '.jpg';
      const garmentKey = `meo3/inputs/${uuidv4()}${garmentExt}`;
      garmentUrl = await uploadToR2(garmentBuffer, garmentKey, 'image/jpeg');
      
      // Delete temp garment file
      try { fs.unlinkSync(garmentFile.path); } catch (e) {}
    }

    let promptText;
    let refImages = [personUrl];
    let finalAspectRatio = aspectRatio || '9:16';

    if (toolType === 'clean_916') {
      // Tool 2: Clean and Extend to 9:16
      promptText = `Extend this image to a clean 9:16 vertical portrait. Keep the same person, face, hairstyle, body proportions, pose, dress, lighting, camera angle, and interior exactly as the original. Preserve the original composition and photorealistic quality. Remove all UI overlays, including text, logos, search bar, captions, hashtags, buttons, profile picture, like/comment/share icons, watermark, and any app interface. Naturally reconstruct the hidden background behind the removed elements, matching the surrounding wall panels, furniture, lighting, shadows, and perspective seamlessly. Do not change the woman's appearance, expression, makeup, clothing, or body shape. Do not add or remove objects except those hidden by the overlays. Ultra realistic, DSLR photography, high detail, sharp focus, soft natural skin texture, clean luxury interior, 8K.`;
      finalAspectRatio = '9:16';
    } else if (toolType === 'swap_face') {
      // Tool 3: Face swap
      promptText = `Keep the same hairstyle, makeup style, skin tone, age range, body proportions, pose, dress, lighting, camera angle, and luxury interior. Transform the face into a completely new fictional East Asian woman with a unique identity. Change all facial features, including eye shape, eyebrow shape, nose, lips, jawline, cheekbones, face contour, forehead, and facial proportions. Ensure she does not resemble the original person while maintaining the same beauty level and natural appearance. Keep the expression soft and elegant. Preserve the overall fashion vibe and aesthetic, but create a fresh, original identity. Ultra photorealistic, DSLR, 85mm lens, natural skin texture, high detail, realistic pores, soft lighting, 8K.`;
    } else if (toolType === 'change_bg') {
      // Tool 4: Change Background
      const bgDescription = (bgCustom && bgCustom.trim()) ? bgCustom.trim() : (bgPreset || 'a luxurious modern bedroom');
      promptText = `Edit Image A.

Image A is the original reference and the direct edit target.

Keep the same person exactly as in Image A:
- same face
- same hairstyle
- same makeup
- same glasses and accessories
- same skin tone
- same body proportions
- same pose
- same clothing
- same camera angle
- same framing
- same lighting direction
- same image quality and realism

Replace ONLY the background.

Create a new background: ${bgDescription}.

The new background must blend naturally with the subject using realistic perspective, shadows, reflections, color matching, and depth. Preserve the subject perfectly and do not change any facial features, expression, body shape, clothing details, or pose.

Do not modify the woman in any way. Do not change her identity. Do not add extra people. Do not alter her hands, arms, hair, outfit, or proportions. Only change the environment behind her.

Maintain an ultra-photorealistic DSLR look, natural skin texture, high detail, shallow depth of field, realistic indoor lighting, clean composition, and premium aesthetic. 8K.`
    } else if (toolType === 'brighten_skin') {
      // Tool 5: Brighten skin
      promptText = `Edit ONLY the skin tone of the person.

Increase the skin brightness significantly to achieve a fair, porcelain, Korean-style complexion while keeping it completely natural and realistic.

The skin should appear smooth, luminous, healthy, and evenly toned, with natural highlights and realistic skin texture. Avoid an overexposed, gray, plastic, or AI-generated look.

Do NOT modify anything else.

Keep exactly the same:
- Face and identity (highest priority)
- Facial proportions
- Eyes
- Nose
- Lips
- Eyebrows
- Hairstyle
- Hair color
- Makeup
- Facial expression
- Body shape and proportions
- Pose
- Hands and fingers
- Clothing
- Accessories
- Background
- Camera angle
- Framing
- Lighting direction
- Shadows
- Image composition
- Fabric texture
- Colors of all objects

Do not apply beauty filters, face reshaping, skin smoothing, body slimming, or any enhancement other than making the skin tone much fairer.

The final image should look exactly like the original photo, with the only visible difference being significantly fairer, brighter, naturally radiant skin.

Ultra photorealistic.
Natural skin texture.
DSLR quality.
8K.
Identity preservation is the highest priority.`;
    } else {
      // Tool 1: Virtual Try-On
      if (!garmentUrl) {
        return res.status(400).json({ error: 'Missing garmentImage file for tryon tool type' });
      }
      refImages.push(garmentUrl);
      
      const clothDesc = description ? description.trim() : 'clothing';
      const shouldPreserve = preserve === 'true' || preserve === true;
      if (shouldPreserve) {
        promptText = `A photo of the exact same person from start_frame in the exact same pose, expression, hair and background, but wearing the exact ${clothDesc} from end_frame. The clothing shape, fabric, and style must match end_frame exactly. Do NOT transfer any text, watermarks, labels, logos, tags, brand names, or written characters from end_frame onto the person or anywhere in the image. The person's face, hair, skin, hands, and body must remain exactly as in start_frame. Photorealistic, high quality.`;
      } else {
        promptText = `A professional studio photo of the person in start_frame wearing the exact ${clothDesc} from end_frame. The clothing shape, fabric, and style must match end_frame exactly. Do NOT transfer any text, watermarks, labels, logos, tags, brand names, or written characters from end_frame onto the person or anywhere in the image. The person's face, hair, and body proportions must remain exactly as in start_frame. Photorealistic, high quality.`;
      }
    }

    // Save task primarily to Supabase
    const now = Date.now();
    const taskId = `task_${now}_${Math.random().toString(36).substring(2, 9)}`;
    const parsedUserId = parseSupabaseUserId(userId);

    const taskData = {
      id: taskId,
      user_id: parsedUserId,
      type: 'image',
      status: 'pending',
      prompt: promptText,
      aspect_ratio: finalAspectRatio,
      model: model || 'nano_banana_pro',
      reference_images: refImages,
      created_at: now,
      tool_type: toolType || 'tryon',
      app: 'meo3'
    };

    markServerAuthorizedTask(taskId);
    const { error: insErr } = await supabase.from('tasks').insert(taskData);
    if (insErr) {
      logger.error(`[Supabase Task] Insert error for ${taskId}: ${insErr.message}`);
    }

    processSupabaseTask({
      ...taskData,
      referenceImages: refImages,
      userId: userId || 'anonymous',
      _serverAuthorized: true
    });

    logger.success(`Image Tool Task successfully created via Supabase: ${taskId} (${toolType || 'tryon'})`);
    res.json({ success: true, taskId, status: 'queued' });
  } catch (err) {
    logger.error('Image Tool API failed', err);
    telegram.notifyError('Image Tool API failed', err).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

// API lấy & cấu hình chế độ tạo Media (SnapGen API vs AutoClick PyAutoGUI)
app.get('/api/system/mode', async (req, res) => {
  try {
    const mode = await getActiveGenerationProvider();
    res.json({ success: true, mode });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function hasValidServiceKey(req) {
  const expected = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const incoming = String(req.headers['x-service-key'] || '').trim();
  if (!expected || !incoming) return false;
  const crypto = require('crypto');
  const a = Buffer.from(incoming, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/system/mode', async (req, res) => {
  try {
    let authorized = isLocalRequest(req) || hasValidServiceKey(req);
    if (!authorized) {
      const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
      if (match) {
        const supaUser = await verifySupabaseToken(match[1]);
        const email = String(supaUser?.email || '').trim().toLowerCase();
        if (email === 'traderfinn0312@gmail.com') {
          authorized = true;
        }
      }
    }
    if (!authorized) {
      return res.status(403).json({ error: 'Forbidden: Admin access required' });
    }

    const mode = req.body?.mode;
    if (!mode || !['snapgen', 'autoclick'].includes(mode)) {
      return res.status(400).json({ error: 'Mode phải là "snapgen" hoặc "autoclick"' });
    }
    const updated = await setGenerationProvider(mode);
    res.json({ success: true, mode: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── LEGACY WEB UI COMPAT ROUTES ────────────────────────────────────────────
// These mirror the old meo3 web server API so the legacy public/index.html
// (VEO3 Flow Studio) can create tasks that the Supabase worker processes.

app.post('/api/generate-video', upload.fields([{ name: 'startImage', maxCount: 1 }, { name: 'endImage', maxCount: 1 }]), async (req, res) => {
  try {
    const prompt = String(req.body.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });

    const targetUserId = req.body.userId || 'aquaai';
    const parsedUserId = parseSupabaseUserId(targetUserId);

    if (targetUserId && targetUserId !== 'anonymous' && targetUserId !== 'aquaai' && parsedUserId) {
      let activeCount = 0;
      try {
        const { count } = await supabase
          .from('tasks')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', parsedUserId)
          .in('status', ['pending', 'processing', 'queued', 'generating', 'rendering'])
          .gte('created_at', Date.now() - 20 * 60 * 1000);
        activeCount = count || 0;
      } catch (_) {}
      if (activeCount >= 3) {
        return res.status(429).json({
          error: 'CONCURRENCY_LIMIT: Bạn chỉ được xếp hàng tối đa 3 task cùng lúc. Vui lòng đợi task trước hoàn thành nhé!'
        });
      }
    }

    const startImage = req.files?.startImage?.[0]?.path || req.body.startImage || null;
    const endImage = req.files?.endImage?.[0]?.path || req.body.endImage || null;
    const now = Date.now();
    const taskId = `task_${now}_${Math.random().toString(36).substring(2, 9)}`;

    const taskData = {
      id: taskId,
      user_id: parsedUserId,
      user_email: req.body.userEmail || null,
      type: 'video',
      status: 'pending',
      prompt,
      aspect_ratio: String(req.body.aspectRatio || '16:9'),
      model: String(req.body.model || 'veo_3_1_lite'),
      count: parseInt(req.body.count, 10) || 1,
      duration_seconds: parseInt(req.body.durationSeconds, 10) || 8,
      start_image: startImage,
      end_image: endImage,
      watermark_text: req.body.watermarkText !== undefined ? String(req.body.watermarkText) : null,
      created_at: now,
      app: String(targetUserId).startsWith('aqua') ? 'aquaai' : 'meo3'
    };

    // 1. Ghi chính vào Supabase tasks
    markServerAuthorizedTask(taskId);
    const { error: insErr } = await supabase.from('tasks').insert(taskData);
    if (insErr) {
      logger.error(`[Supabase Task] Insert error for ${taskId}: ${insErr.message}`);
    }

    // 2. Đưa ngay vào hàng đợi xử lý của server (100% Supabase, không qua Firestore)
    processSupabaseTask({
      ...taskData,
      userId: targetUserId,
      _serverAuthorized: true
    });

    logger.success(`Video task created via Supabase: ${taskId} ("${prompt.substring(0, 20)}...")`);
    res.json({ success: true, taskId, status: 'queued' });
  } catch (err) {
    logger.error('Generate-video failed', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate-image', upload.single('referenceImage'), async (req, res) => {
  try {
    const prompt = String(req.body.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });

    const targetUserId = req.body.userId || 'aquaai';
    const parsedUserId = parseSupabaseUserId(targetUserId);

    if (targetUserId && targetUserId !== 'anonymous' && targetUserId !== 'aquaai' && parsedUserId) {
      let activeCount = 0;
      try {
        const { count } = await supabase
          .from('tasks')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', parsedUserId)
          .in('status', ['pending', 'processing', 'queued', 'generating', 'rendering'])
          .gte('created_at', Date.now() - 20 * 60 * 1000);
        activeCount = count || 0;
      } catch (_) {}
      if (activeCount >= 3) {
        return res.status(429).json({
          error: 'CONCURRENCY_LIMIT: Bạn chỉ được xếp hàng tối đa 3 task cùng lúc. Vui lòng đợi task trước hoàn thành nhé!'
        });
      }
    }

    const referenceImage = req.file?.path || req.body.referenceImage || null;
    let referenceImages = [];
    if (Array.isArray(req.body.referenceImages)) {
      referenceImages = req.body.referenceImages.filter(Boolean);
    } else if (typeof req.body.referenceImages === 'string' && req.body.referenceImages.trim()) {
      try {
        const parsed = JSON.parse(req.body.referenceImages);
        if (Array.isArray(parsed)) referenceImages = parsed.filter(Boolean);
        else referenceImages = [req.body.referenceImages.trim()];
      } catch {
        referenceImages = [req.body.referenceImages.trim()];
      }
    }
    if (referenceImage && !referenceImages.includes(referenceImage)) {
      referenceImages.unshift(referenceImage);
    }

    const now = Date.now();
    const taskId = `task_${now}_${Math.random().toString(36).substring(2, 9)}`;

    const taskData = {
      id: taskId,
      user_id: parsedUserId,
      user_email: req.body.userEmail || null,
      type: 'image',
      status: 'pending',
      prompt,
      aspect_ratio: String(req.body.aspectRatio || '1:1'),
      model: String(req.body.model || 'nano_banana_pro'),
      count: parseInt(req.body.count, 10) || 1,
      reference_images: referenceImages,
      watermark_text: req.body.watermarkText !== undefined ? String(req.body.watermarkText) : null,
      created_at: now,
      app: String(targetUserId).startsWith('aqua') ? 'aquaai' : 'meo3'
    };

    // 1. Ghi chính vào Supabase tasks
    markServerAuthorizedTask(taskId);
    const { error: insErr } = await supabase.from('tasks').insert(taskData);
    if (insErr) {
      logger.error(`[Supabase Task] Insert error for ${taskId}: ${insErr.message}`);
    }

    // 2. Đưa ngay vào hàng đợi xử lý của server (100% Supabase, không qua Firestore)
    processSupabaseTask({
      ...taskData,
      referenceImages,
      userId: targetUserId,
      _serverAuthorized: true
    });

    logger.success(`Image task created via Supabase: ${taskId} ("${prompt.substring(0, 20)}...")`);
    res.json({ success: true, taskId, status: 'queued' });
  } catch (err) {
    logger.error('Generate-image failed', err);
    res.status(500).json({ error: err.message });
  }
});

// Task status endpoint (100% Supabase + in-memory RAM cache)
app.get('/api/status/:taskId', async (req, res) => {
  try {
    const taskId = req.params.taskId;
    const statusMap = { pending: 'queued', processing: 'generating' };

    const memTask = tasks[taskId];
    const { data: supaTask } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', taskId)
      .maybeSingle();

    if (supaTask) {
      const effectiveStatus = (memTask && (memTask.status === 'completed' || memTask.status === 'failed') && supaTask.status !== memTask.status)
        ? memTask.status
        : supaTask.status;
      const effectiveMediaUrl = supaTask.media_url || memTask?.mediaUrl || null;
      const effectiveMedia = (Array.isArray(supaTask.media) && supaTask.media.length > 0)
        ? supaTask.media
        : (Array.isArray(memTask?.media) && memTask.media.length > 0
          ? memTask.media
          : (effectiveMediaUrl ? [{ mediaId: supaTask.id, status: 'success', url: effectiveMediaUrl }] : []));

      return res.json({
        id: supaTask.id,
        type: supaTask.type || 'image',
        prompt: supaTask.prompt || '',
        aspectRatio: supaTask.aspect_ratio || '1:1',
        model: supaTask.model || '',
        status: statusMap[effectiveStatus] || effectiveStatus,
        progress: supaTask.progress || memTask?.progress || null,
        error: supaTask.error || memTask?.error || null,
        media: effectiveMedia,
        createdAt: Number(supaTask.created_at) || null
      });
    }

    if (memTask) {
      return res.json({
        id: memTask.id,
        type: memTask.type || 'image',
        prompt: memTask.prompt || '',
        aspectRatio: memTask.aspectRatio || '1:1',
        model: memTask.model || '',
        status: statusMap[memTask.status] || memTask.status,
        progress: memTask.progress || null,
        error: memTask.error || null,
        media: memTask.media || (memTask.mediaUrl ? [{ mediaId: memTask.id, status: 'success', url: memTask.mediaUrl }] : []),
        createdAt: memTask.createdAt || null
      });
    }

    return res.status(404).json({ error: 'Task not found' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Retrieve task status and output details (100% Supabase + in-memory RAM cache)
app.get('/api/tasks/:id', async (req, res) => {
  try {
    const taskId = req.params.id;
    const memTask = tasks[taskId];

    const { data: supaTask } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', taskId)
      .maybeSingle();

    if (supaTask) {
      const effectiveStatus = (memTask && (memTask.status === 'completed' || memTask.status === 'failed') && supaTask.status !== memTask.status)
        ? memTask.status
        : supaTask.status;
      const effectiveMediaUrl = supaTask.media_url || memTask?.mediaUrl || null;
      const effectiveMedia = (Array.isArray(supaTask.media) && supaTask.media.length > 0)
        ? supaTask.media
        : (Array.isArray(memTask?.media) && memTask.media.length > 0
          ? memTask.media
          : (effectiveMediaUrl ? [{ mediaId: supaTask.id, status: 'success', url: effectiveMediaUrl }] : []));

      return res.json({
        id: supaTask.id,
        userId: supaTask.user_id,
        userEmail: supaTask.user_email,
        prompt: supaTask.prompt,
        type: supaTask.type,
        status: effectiveStatus,
        aspectRatio: supaTask.aspect_ratio,
        model: supaTask.model,
        mediaUrl: effectiveMediaUrl,
        media: effectiveMedia,
        error: supaTask.error || memTask?.error || null,
        errorCode: supaTask.error_code || memTask?.errorCode || null,
        progress: supaTask.progress || memTask?.progress || null,
        createdAt: Number(supaTask.created_at) || Date.now(),
        updatedAt: Number(supaTask.updated_at) || Date.now()
      });
    }

    if (memTask) {
      return res.json({
        id: memTask.id,
        userId: memTask.userId,
        userEmail: memTask.userEmail,
        prompt: memTask.prompt,
        type: memTask.type,
        status: memTask.status,
        aspectRatio: memTask.aspectRatio,
        model: memTask.model,
        mediaUrl: memTask.mediaUrl || null,
        media: memTask.media || (memTask.mediaUrl ? [{ mediaId: memTask.id, status: 'success', url: memTask.mediaUrl }] : []),
        error: memTask.error || null,
        errorCode: memTask.errorCode || null,
        progress: memTask.progress || 0,
        createdAt: memTask.createdAt || Date.now(),
        updatedAt: Date.now()
      });
    }

    return res.status(404).json({ error: 'Task not found' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function requireUser(req, res, next) {
  try {
    const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Missing authorization token' });
    const token = match[1];

    // 1. Thử xác thực qua Supabase Auth (dùng chung tài khoản với aquaai.vn)
    try {
      const supaUser = await verifySupabaseToken(token);
      if (supaUser) {
        req.authUser = {
          uid: supaUser.uid,
          email: supaUser.email || null,
          isSupabase: true
        };

        // Session validation (anti-account-sharing cho Supabase trên meo3)
        const sessionToken = req.headers['x-session-token'];
        if (sessionToken) {
          const valid = await validateSession(supaUser.uid, sessionToken, true);
          if (!valid) {
            return res.status(401).json({ error: 'SESSION_EXPIRED', message: 'Tài khoản đang được đăng nhập ở thiết bị khác.' });
          }
        }

        return next();
      }
    } catch (_) {}

    // 2. Fallback xác thực qua Firebase Auth cũ
    const decoded = await auth.verifyIdToken(token);
    req.authUser = { uid: decoded.uid, email: decoded.email || null, isSupabase: false };

    // Session validation (anti-account-sharing cho Firebase)
    const sessionToken = req.headers['x-session-token'];
    if (sessionToken) {
      const valid = await validateSession(decoded.uid, sessionToken, false);
      if (!valid) {
        return res.status(401).json({ error: 'SESSION_EXPIRED', message: 'Tài khoản đang được đăng nhập ở thiết bị khác.' });
      }
    }

    next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid authorization token' });
  }
}

// ─── AUTH / ME (hỗ trợ kiểm tra user và subscription liên thông) ─────────────
app.get('/api/auth/me', requireUser, async (req, res) => {
  try {
    if (req.authUser.isSupabase) {
      const sub = await getSupabaseUserSubscription(req.authUser.uid, req.authUser.email);
      return res.json({
        success: true,
        user: req.authUser,
        subscription: sub,
        isSupabase: true
      });
    }

    // Firebase fallback
    const userSnapshot = await db.collection('users').doc(req.authUser.uid).get();
    const userData = userSnapshot.exists ? userSnapshot.data() : {};
    return res.json({
      success: true,
      user: req.authUser,
      data: userData,
      isSupabase: false
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── SESSION INIT (anti-account-sharing) ─────────────────────────────────────
app.post('/api/session/init', requireUser, async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: 'Missing sessionId' });
    }
    const userId = req.authUser.uid;
    if (req.authUser.isSupabase) {
      await supabase.from('profiles').update({ meo3_session_id: sessionId }).eq('id', userId);
    } else {
      await db.collection('users').doc(userId).set({ sessionId }, { merge: true });
    }
    setSessionId(userId, sessionId);
    logger.info(`[Session] Initialized session for user ${userId} (${req.authUser.isSupabase ? 'Supabase' : 'Firebase'})`);
    res.json({ success: true });
  } catch (err) {
    logger.error('[Session] Init error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks/:id/retry', requireUser, async (req, res) => {
  try {
    const taskId = req.params.id;
    const { data: supaTask, error: fetchErr } = await supabase.from('tasks').select('*').eq('id', taskId).maybeSingle();
    if (fetchErr) {
      return res.status(500).json({ error: fetchErr.message });
    }
    if (!supaTask) {
      return res.status(404).json({ error: 'Task not found' });
    }
    if (supaTask.user_id && supaTask.user_id !== req.authUser.uid) {
      return res.status(403).json({ error: 'You cannot retry this task' });
    }
    if (supaTask.status !== 'failed') {
      return res.status(409).json({ error: 'Only failed tasks can be retried' });
    }
    if (!isRetryableTaskFailure({ error: supaTask.error, errorCode: supaTask.error_code })) {
      return res.status(400).json({ error: 'Lỗi này cần đổi ảnh hoặc nội dung và không thể thử lại tự động.' });
    }
    const retryCount = Number(supaTask.retry_count) || 0;
    if (retryCount >= TASK_RETRY_LIMIT) {
      return res.status(429).json({ error: `Task đã đạt giới hạn ${TASK_RETRY_LIMIT} lần thử lại.` });
    }
    markServerAuthorizedTask(taskId);
    await supabase.from('tasks').update({
      status: 'pending',
      media_url: null,
      error: null,
      error_code: null,
      retry_count: retryCount + 1,
      updated_at: Date.now()
    }).eq('id', taskId);

    processSupabaseTask({
      ...supaTask,
      status: 'pending',
      retry_count: retryCount + 1,
      _serverAuthorized: true
    });
    logger.info(`Supabase task ${taskId} queued for retry (${retryCount + 1}/${TASK_RETRY_LIMIT})`);
    return res.json({ success: true, taskId, status: 'pending', retryCount: retryCount + 1 });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
});

async function requireAdmin(req, res, next) {
  try {
    const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Missing authorization token' });
    const token = match[1];
    const ADMIN_EMAILS = ['traderfinn0312@gmail.com'];

    // 1. Thử xác thực qua Supabase
    try {
      const supaUser = await verifySupabaseToken(token);
      if (supaUser) {
        const email = String(supaUser.email || '').toLowerCase();
        if (!ADMIN_EMAILS.includes(email)) {
          return res.status(403).json({ error: 'Admin access required' });
        }
        req.authUser = { uid: supaUser.uid, email: supaUser.email, isSupabase: true, isAdmin: true, isSuperAdmin: true };
        return next();
      }
    } catch (_) {}

    // 2. Fallback xác thực qua Firebase
    const decoded = await auth.verifyIdToken(token);
    const userSnapshot = await db.collection('users').doc(decoded.uid).get();
    const userData = userSnapshot.exists ? userSnapshot.data() : {};
    const email = String(decoded.email || userData.email || '').toLowerCase();
    if (userData.isAdmin !== true && !ADMIN_EMAILS.includes(email)) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    req.authUser = { uid: decoded.uid, email: decoded.email || userData.email || null, isSupabase: false, isAdmin: true, isSuperAdmin: true };
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid authorization token' });
  }
}

async function requireDramaAccess(req, res, next) {
  try {
    const aquaUid = req.headers['x-aqua-user-id'];
    if (aquaUid) {
      const hasSub = req.headers['x-aqua-drama-sub'] === '1';
      const hasUltra = req.headers['x-aqua-ultra-5x'] === '1';
      req.authUser = {
        uid: String(aquaUid),
        email: String(req.headers['x-aqua-user-email'] || 'aqua@aquaai.vn'),
        isAdmin: false,
        isSuperAdmin: false,
        hasUltra5xAccess: hasUltra,
        hasDramaVideoAccess: hasSub || hasUltra
      };
      return next();
    }
    const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Missing authorization token' });
    const token = match[1];

    // 1. Thử xác thực qua Supabase và kiểm tra subscription
    try {
      const supaUser = await verifySupabaseToken(token);
      if (supaUser) {
        const sub = await getSupabaseUserSubscription(supaUser.uid, supaUser.email);
        req.authUser = {
          uid: supaUser.uid,
          email: supaUser.email || null,
          isAdmin: sub.isAdmin,
          isSuperAdmin: sub.isSuperAdmin,
          hasUltra5xAccess: Boolean(sub.hasUltra5xAccess || sub.isAdmin),
          hasDramaVideoAccess: sub.hasDramaVideoAccess,
          hasPromptToolAccess: Boolean(sub.hasPromptToolAccess || sub.hasDramaVideoAccess),
          hasMonthlySubAccess: sub.hasMonthlySubAccess,
          tier: sub.tier,
          noWatermark: sub.noWatermark,
          isSupabase: true
        };
        return next();
      }
    } catch (_) {}

    // 2. Fallback xác thực qua Firebase cũ
    const decoded = await auth.verifyIdToken(token);
    const userSnapshot = await db.collection('users').doc(decoded.uid).get();
    const userData = userSnapshot.exists ? userSnapshot.data() : {};
    const email = String(decoded.email || userData.email || '').toLowerCase();
    const ADMIN_EMAILS = ['traderfinn0312@gmail.com'];
    const isAdmin = userData.isAdmin === true || ADMIN_EMAILS.includes(email);
    const isActiveUltra5xTier =
      userData.tier === 'ultra_999k' &&
      (!userData.expiryDate || Number(userData.expiryDate) > Date.now());
    const hasUltra5xAccess = isAdmin || isActiveUltra5xTier;
    const isActiveDramaTier =
      ['ultra_999k', 'drama_500k', 'master_499k', 'vip_399k', 'pro_499k', 'master_899k'].includes(userData.tier) &&
      (!userData.expiryDate || Number(userData.expiryDate) > Date.now());
    const hasDramaVideoAccess = isAdmin || userData.hasDramaAccess === true || isActiveDramaTier;
    const isActivePrompt199kTier =
      ['premium_169k', 'premium_199k', 'pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'pro_499k', 'master_899k', 'ultra_999k'].includes(userData.tier) &&
      (!userData.expiryDate || Number(userData.expiryDate) > Date.now());
    const hasPromptToolAccess = isAdmin || hasDramaVideoAccess || isActivePrompt199kTier;
    const isActiveMonthlyTier =
      Boolean(userData.tier && userData.tier !== 'free') &&
      (!userData.expiryDate || Number(userData.expiryDate) > Date.now());
    const hasMonthlySubAccess = isAdmin || hasDramaVideoAccess || isActiveMonthlyTier;
    req.authUser = {
      uid: decoded.uid,
      email: decoded.email || userData.email || null,
      isAdmin,
      isSuperAdmin: isAdmin,
      hasUltra5xAccess,
      hasDramaVideoAccess,
      hasPromptToolAccess,
      hasMonthlySubAccess,
      isSupabase: false
    };
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid authorization token' });
  }
}

function getStartOfDayVnMs() {
  const vnOffsetMs = 7 * 60 * 60 * 1000;
  const nowVn = new Date(Date.now() + vnOffsetMs);
  nowVn.setUTCHours(0, 0, 0, 0);
  return nowVn.getTime() - vnOffsetMs;
}

app.get('/api/autotool/profile', requireAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('autotool_profiles').doc(req.authUser.uid).get();
    if (!snapshot.exists) return res.json({ profile: null });
    return res.json({ profile: { ...snapshot.data(), id: snapshot.id } });
  } catch (error) {
    logger.error('AutoTool profile lookup failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.put('/api/autotool/profile', requireAdmin, parseAutoToolUpload, async (req, res) => {
  const files = req.files?.characterImages || [];
  try {
    const channelTopic = String(req.body?.channelTopic || '').trim();
    if (!channelTopic) return res.status(400).json({ error: 'channelTopic is required' });
    if (channelTopic.length > 5000) return res.status(400).json({ error: 'channelTopic is too long' });

    const mode = req.body?.mode;
    if (mode !== 'series' && mode !== 'standalone') {
      return res.status(400).json({ error: 'mode must be series or standalone' });
    }

    let characters;
    let imageIndexes;
    try {
      characters = validateAutoToolCharacters(req.body?.characters);
      imageIndexes = parseAutoToolJsonField(req.body?.imageIndexes ?? '[]', 'imageIndexes');
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    if (imageIndexes.length !== files.length) {
      return res.status(400).json({ error: 'imageIndexes must match the uploaded characterImages files' });
    }
    if (files.some(file => !String(file.mimetype || '').startsWith('image/'))) {
      return res.status(400).json({ error: 'characterImages must contain only image files' });
    }
    if (imageIndexes.some(index => !Number.isInteger(index) || index < 0 || index >= characters.length)) {
      return res.status(400).json({ error: 'Each imageIndexes value must identify an existing character' });
    }
    if (new Set(imageIndexes).size !== imageIndexes.length) {
      return res.status(400).json({ error: 'Each character may receive at most one uploaded image' });
    }
    const uploadedCharacterIndexes = new Set(imageIndexes);
    if (characters.some((character, index) => !character.imageUrl && !uploadedCharacterIndexes.has(index))) {
      return res.status(400).json({ error: 'Every character must have an image' });
    }

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex];
      const extension = path.extname(file.originalname) || '.jpg';
      const key = `meo3/autotool/characters/${req.authUser.uid}/${uuidv4()}${extension}`;
      const buffer = await fs.promises.readFile(file.path);
      characters[imageIndexes[fileIndex]].imageUrl = await uploadToR2(buffer, key, file.mimetype || 'image/jpeg');
    }
    if (characters.some(character => !character.imageUrl)) {
      return res.status(400).json({ error: 'Every character must have an image' });
    }

    const profileRef = db.collection('autotool_profiles').doc(req.authUser.uid);
    const profile = await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(profileRef);
      const existing = snapshot.exists ? snapshot.data() : {};
      const now = Date.now();
      const data = {
        userId: req.authUser.uid,
        userEmail: req.authUser.email,
        channelTopic,
        mode,
        characters,
        characterImageUrls: characters.map(character => character.imageUrl),
        episodeCount: Number.isInteger(existing.episodeCount) ? existing.episodeCount : 0,
        createdAt: existing.createdAt ?? now,
        updatedAt: now
      };
      transaction.set(profileRef, data);
      return data;
    });
    return res.json({ success: true, profile: { ...profile, id: profileRef.id } });
  } catch (error) {
    logger.error('AutoTool profile update failed', error);
    return res.status(500).json({ error: error.message });
  } finally {
    await Promise.all(files.map(file => fs.promises.unlink(file.path).catch(() => {})));
  }
});

app.get('/api/autotool/jobs/:id', requireAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('autotool_jobs').doc(req.params.id).get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool job not found' });
    return res.json({ id: snapshot.id, ...snapshot.data() });
  } catch (error) {
    logger.error('AutoTool job lookup failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// ─── AUTOTOOL PROJECTS (multi-project / multi-series) ──────────────────────
function normalizeAutoToolProject(raw) {
  const project = (raw && typeof raw === 'object') ? raw : {};
  const characters = Array.isArray(project.characters) ? project.characters.slice(0, 3) : [];
  return {
    name: String(project.name || '').trim().slice(0, 200),
    overview: String(project.overview || '').trim().slice(0, 3000),
    mode: project.mode === 'standalone' ? 'standalone' : 'series',
    characters: characters.map((character, index) => ({
      name: String(character?.name || '').trim().slice(0, 120) || `Character ${index + 1}`,
      age: String(character?.age ?? '').trim().slice(0, 100),
      description: String(character?.description || '').trim().slice(0, 2000),
      imageUrl: String(character?.imageUrl || '').trim()
    })),
    characterImageUrls: Array.isArray(project.characterImageUrls)
      ? project.characterImageUrls.map(url => String(url || '').trim())
      : characters.map(character => character.imageUrl),
    style: {
      artStyle: String(project.style?.artStyle || '').trim().slice(0, 500),
      colorPalette: String(project.style?.colorPalette || '').trim().slice(0, 500),
      mood: String(project.style?.mood || '').trim().slice(0, 500),
      lighting: String(project.style?.lighting || '').trim().slice(0, 500),
      camera: String(project.style?.camera || '').trim().slice(0, 500)
    },
    scenes: Array.isArray(project.scenes) ? project.scenes.slice(0, 6).map(scene => ({
      title: String(scene?.title || 'Scene').trim().slice(0, 160),
      imagePrompt: String(scene?.imagePrompt || '').trim(),
      videoPrompt: String(scene?.videoPrompt || '').trim()
    })) : [],
    episodeCount: Number(project.episodeCount) || 0,
    episodes: Array.isArray(project.episodes) ? project.episodes.slice(0, 50) : []
  };
}

app.get('/api/autotool/projects', requireAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('autotool_projects').where('userId', '==', req.authUser.uid).get();
    const projects = snapshot.docs
      .map(document => ({ id: document.id, ...normalizeAutoToolProject(document.data()), updatedAt: document.data().updatedAt || 0 }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return res.json({ projects });
  } catch (error) {
    logger.error('AutoTool projects list failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/autotool/projects', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Project name is required' });
    if (name.length > 200) return res.status(400).json({ error: 'Project name is too long' });
    const ref = db.collection('autotool_projects').doc();
    const now = Date.now();
    const data = {
      ...normalizeAutoToolProject({ name }),
      userId: req.authUser.uid,
      userEmail: req.authUser.email,
      createdAt: now,
      updatedAt: now
    };
    await ref.set(data);
    logger.info(`[AutoTool] Created project "${name}" for ${req.authUser.email}`);
    return res.status(201).json({ success: true, project: { id: ref.id, ...data, updatedAt: now } });
  } catch (error) {
    logger.error('AutoTool project creation failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/autotool/projects/:id', requireAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('autotool_projects').doc(req.params.id).get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    const data = snapshot.data();
    if (data.userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });
    return res.json({ project: { id: snapshot.id, ...normalizeAutoToolProject(data), updatedAt: data.updatedAt || 0 } });
  } catch (error) {
    logger.error('AutoTool project lookup failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.put('/api/autotool/projects/:id', requireAdmin, parseAutoToolUpload, async (req, res) => {
  const files = req.files?.characterImages || [];
  try {
    const ref = db.collection('autotool_projects').doc(req.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    if (snapshot.data().userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });

    const current = snapshot.data();
    const next = {
      name: String(req.body?.name ?? current.name ?? '').trim().slice(0, 200),
      overview: String(req.body?.overview ?? current.overview ?? '').trim().slice(0, 3000),
      mode: req.body?.mode === 'standalone' || current.mode === 'standalone' ? 'standalone' : 'series',
      style: {
        artStyle: String(req.body?.artStyle ?? current.style?.artStyle ?? '').trim().slice(0, 500),
        colorPalette: String(req.body?.colorPalette ?? current.style?.colorPalette ?? '').trim().slice(0, 500),
        mood: String(req.body?.mood ?? current.style?.mood ?? '').trim().slice(0, 500),
        lighting: String(req.body?.lighting ?? current.style?.lighting ?? '').trim().slice(0, 500),
        camera: String(req.body?.camera ?? current.style?.camera ?? '').trim().slice(0, 500)
      },
      scenes: null
    };

    let characters = current.characters || [];
    if (req.body?.characters !== undefined) {
      try {
        characters = validateAutoToolCharacters(req.body.characters);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }

    if (req.body?.scenes !== undefined) {
      let scenes;
      try {
        scenes = typeof req.body.scenes === 'string' ? JSON.parse(req.body.scenes) : req.body.scenes;
        if (!Array.isArray(scenes) || scenes.length < 1 || scenes.length > 6) {
          return res.status(400).json({ error: 'scenes must be a JSON array of 1-6 scenes' });
        }
        scenes = scenes.map(scene => ({
          title: String(scene?.title || 'Scene').trim().slice(0, 160),
          imagePrompt: String(scene?.imagePrompt || '').trim(),
          videoPrompt: String(scene?.videoPrompt || '').trim()
        }));
        if (scenes.some(scene => !scene.imagePrompt || !scene.videoPrompt)) {
          return res.status(400).json({ error: 'Every scene must have imagePrompt and videoPrompt' });
        }
        next.scenes = scenes;
      } catch (error) {
        return res.status(400).json({ error: `Invalid scenes JSON: ${error.message}` });
      }
    }

    let imageIndexes = [];
    if (req.body?.imageIndexes !== undefined) {
      try {
        imageIndexes = parseAutoToolJsonField(req.body.imageIndexes ?? '[]', 'imageIndexes');
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }
    if (imageIndexes.length !== files.length) {
      return res.status(400).json({ error: 'imageIndexes must match the uploaded characterImages files' });
    }
    if (files.some(file => !String(file.mimetype || '').startsWith('image/'))) {
      return res.status(400).json({ error: 'characterImages must contain only image files' });
    }
    if (imageIndexes.some(index => !Number.isInteger(index) || index < 0 || index >= characters.length)) {
      return res.status(400).json({ error: 'Each imageIndexes value must identify an existing character' });
    }
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex];
      const extension = path.extname(file.originalname) || '.jpg';
      const key = `meo3/autotool/characters/${req.authUser.uid}/${uuidv4()}${extension}`;
      const buffer = await fs.promises.readFile(file.path);
      characters[imageIndexes[fileIndex]].imageUrl = await uploadToR2(buffer, key, file.mimetype || 'image/jpeg');
    }

    const data = {
      ...next,
      characters,
      characterImageUrls: characters.map(character => character.imageUrl),
      episodeCount: Number(current.episodeCount) || 0,
      episodes: Array.isArray(current.episodes) ? current.episodes : [],
      userId: current.userId,
      userEmail: current.userEmail,
      createdAt: current.createdAt || Date.now(),
      updatedAt: Date.now()
    };
    data.scenes = next.scenes !== null ? next.scenes : (Array.isArray(current.scenes) ? current.scenes : []);
    await ref.set(data);
    logger.info(`[AutoTool] Saved project "${data.name}"`);
    return res.json({ success: true, project: { id: ref.id, ...normalizeAutoToolProject(data), updatedAt: data.updatedAt } });
  } catch (error) {
    logger.error('AutoTool project update failed', error);
    return res.status(500).json({ error: error.message });
  } finally {
    await Promise.all(files.map(file => fs.promises.unlink(file.path).catch(() => {})));
  }
});

app.delete('/api/autotool/projects/:id', requireAdmin, async (req, res) => {
  try {
    const ref = db.collection('autotool_projects').doc(req.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    if (snapshot.data().userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });
    await ref.delete();
    logger.info(`[AutoTool] Deleted project ${req.params.id}`);
    return res.json({ success: true });
  } catch (error) {
    logger.error('AutoTool project delete failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// AI draft endpoints: each returns a rough draft the user can review & adjust.
app.post('/api/autotool/projects/:id/ai/idea', requireAdmin, async (req, res) => {
  try {
    const topic = String(req.body?.topic || '').trim();
    if (!topic) return res.status(400).json({ error: 'topic is required' });
    if (topic.length > 5000) return res.status(400).json({ error: 'topic is too long' });
    const draft = await generateProjectIdea({ topic });
    logger.success(`[AutoTool] AI drafted project idea from topic`);
    return res.json({ success: true, draft });
  } catch (error) {
    logger.error('AutoTool AI idea draft failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/autotool/projects/:id/ai/characters', requireAdmin, async (req, res) => {
  try {
    const ref = db.collection('autotool_projects').doc(req.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    if (snapshot.data().userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });
    const project = normalizeAutoToolProject(snapshot.data());
    const characters = await generateCharacterSuggestions(project);
    logger.success(`[AutoTool] AI suggested ${characters.length} character(s)`);
    return res.json({ success: true, characters });
  } catch (error) {
    logger.error('AutoTool AI character draft failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/autotool/projects/:id/ai/style', requireAdmin, async (req, res) => {
  try {
    const ref = db.collection('autotool_projects').doc(req.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    if (snapshot.data().userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });
    const project = normalizeAutoToolProject(snapshot.data());
    const style = await generateStyleSuggestion(project);
    logger.success(`[AutoTool] AI suggested a visual style`);
    return res.json({ success: true, style });
  } catch (error) {
    logger.error('AutoTool AI style draft failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/autotool/projects/:id/ai/scenes', requireAdmin, async (req, res) => {
  try {
    const ref = db.collection('autotool_projects').doc(req.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    if (snapshot.data().userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });
    const project = normalizeAutoToolProject(snapshot.data());
    if (!project.name || !project.overview) {
      return res.status(400).json({ error: 'Save the project overview before generating scenes' });
    }
    if (project.characters.some(character => !character.imageUrl)) {
      return res.status(400).json({ error: 'Every character needs an image (AI-generated or uploaded) before generating scenes' });
    }
    const priorContext = await getAutoToolEpisodeContext(req.authUser.uid, { ...project, id: req.params.id });
    const plan = await generateScenes(project, priorContext);
    await ref.update({ scenes: plan.scenes, episodeTitleDraft: plan.episodeTitle, updatedAt: Date.now() });
    logger.success(`[AutoTool] AI drafted ${plan.scenes.length} scene(s) for project "${project.name}"`);
    return res.json({ success: true, plan });
  } catch (error) {
    logger.error('AutoTool AI scene draft failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/autotool/projects/:id/ai/character-image', requireAdmin, async (req, res) => {
  const characterIndex = Number(req.body?.characterIndex);
  try {
    const ref = db.collection('autotool_projects').doc(req.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    if (snapshot.data().userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });
    const project = normalizeAutoToolProject(snapshot.data());
    if (!Number.isInteger(characterIndex) || characterIndex < 0 || characterIndex >= project.characters.length) {
      return res.status(400).json({ error: 'characterIndex is out of range' });
    }
    const character = project.characters[characterIndex];
    if (!character.name) return res.status(400).json({ error: 'Character needs a name before generating an image' });
    const imageUrl = await generateCharacterImage(
      { ...project, id: req.params.id, userId: snapshot.data().userId },
      character,
      characterIndex
    );
    const currentCharacters = Array.isArray(snapshot.data().characters) ? snapshot.data().characters.map(c => ({ ...c })) : [];
    while (currentCharacters.length <= characterIndex) currentCharacters.push({});
    currentCharacters[characterIndex] = {
      ...currentCharacters[characterIndex],
      name: String(currentCharacters[characterIndex]?.name || character.name || '').trim().slice(0, 120),
      age: String(currentCharacters[characterIndex]?.age ?? character.age ?? '').trim().slice(0, 100),
      description: String(currentCharacters[characterIndex]?.description || character.description || '').trim().slice(0, 2000),
      imageUrl,
      imageStatus: 'generated'
    };
    await ref.update({
      characters: currentCharacters,
      characterImageUrls: currentCharacters.map(c => String(c?.imageUrl || '').trim()),
      updatedAt: Date.now()
    });
    logger.success(`[AutoTool] Saved generated character image for "${character.name}"`);
    return res.json({ success: true, imageUrl });
  } catch (error) {
    logger.error('AutoTool AI character image failed', error);
    return res.status(500).json({ error: error.message });
  }
});

async function getAutoToolEpisodeContext(userId, project) {
  if (!userId) return '';
  const snapshot = await db.collection('autotool_jobs')
    .where('projectId', '==', project.id)
    .limit(50)
    .get();
  return snapshot.docs
    .map(document => document.data())
    .filter(episode => episode.status === 'completed')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 10)
    .map(episode => {
      const scenes = (Array.isArray(episode.scenes) ? episode.scenes : []).map(scene => {
        const title = String(scene.title || 'Untitled scene').slice(0, 120);
        const imagePrompt = String(scene.imagePrompt || '').replace(/\s+/g, ' ').slice(0, 120);
        const videoPrompt = String(scene.videoPrompt || '').replace(/\s+/g, ' ').slice(0, 120);
        return `${title} [image: ${imagePrompt}; video: ${videoPrompt}]`;
      }).join(' | ');
      return `Episode ${episode.episodeNumber || '?'} - ${episode.episodeTitle || 'Untitled'}${scenes ? `: ${scenes}` : ''}`;
    })
    .join('\n');
}

app.post('/api/autotool/jobs', requireAdmin, async (req, res) => {
  try {
    const projectId = String(req.body?.projectId || '').trim();
    if (!projectId) {
      return res.status(400).json({ error: 'projectId is required' });
    }
    const projectRef = db.collection('autotool_projects').doc(projectId);
    const projectSnapshot = await projectRef.get();
    if (!projectSnapshot.exists) return res.status(404).json({ error: 'AutoTool project not found' });
    const projectData = projectSnapshot.data();
    if (projectData.userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });

    const project = normalizeAutoToolProject(projectData);
    if (!project.name || !project.overview) {
      return res.status(400).json({ error: 'Complete the project idea before generating an episode' });
    }
    if (!Array.isArray(project.scenes) || project.scenes.length < 1) {
      return res.status(400).json({ error: 'Generate and save the scene plan before creating an episode' });
    }
    if (project.characters.some(character => !character.imageUrl)) {
      return res.status(400).json({ error: 'Every character needs an image before generating an episode' });
    }

    const jobRef = db.collection('autotool_jobs').doc();
    let episodeNumber;
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(projectRef);
      if (!snapshot.exists) throw Object.assign(new Error('AutoTool project not found'), { statusCode: 404 });
      const current = snapshot.data();
      episodeNumber = (Number(current.episodeCount) || 0) + 1;
      const now = Date.now();
      transaction.update(projectRef, { episodeCount: episodeNumber, updatedAt: now });
      transaction.set(jobRef, {
        userId: req.authUser.uid,
        userEmail: req.authUser.email,
        projectId,
        projectName: project.name,
        channelTopic: project.overview,
        topic: project.name,
        mode: project.mode,
        characters: project.characters,
        characterImageUrls: project.characterImageUrls,
        scenes: project.scenes.map((scene, index) => ({
          index,
          title: scene.title,
          imagePrompt: scene.imagePrompt,
          videoPrompt: scene.videoPrompt,
          imageTaskId: null,
          imageUrl: null,
          videoTaskId: null,
          videoUrl: null,
          status: 'pending',
          error: null
        })),
        episodeNumber,
        episodeTitle: null,
        status: 'queued',
        progress: 0,
        currentScene: null,
        finalUrl: null,
        error: null,
        createdAt: now,
        updatedAt: now
      });
    });
    processAutoToolJob(jobRef.id);
    return res.status(202).json({ success: true, jobId: jobRef.id, status: 'queued', episodeNumber });
  } catch (error) {
    logger.error('AutoTool job creation failed', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// ─── DRAMA SCRIPTS (mẹ chồng nàng dâu / family drama) ──────────────────────
app.get('/api/drama/scripts', requireDramaAccess, async (req, res) => {
  try {
    const snapshot = await db.collection('drama_scripts').where('userId', '==', req.authUser.uid).get();
    let scripts = snapshot.docs.map(document => ({ 
      id: document.id, 
      ...drama.normalizeDramaScript(document.data()), 
      channelType: document.data().channelType || 'drama',
      updatedAt: document.data().updatedAt || 0 
    }));

    const hasSumo = scripts.some(s => s.channelType === 'sumo');
    if (!hasSumo && !String(req.authUser.uid || '').startsWith('aqua_')) {
      const ref = db.collection('drama_scripts').doc();
      const now = Date.now();
      const defaultSumoScript = {
        userId: req.authUser.uid,
        userEmail: req.authUser.email,
        topic: 'Ăn đa dạng - Gạc Hươu Sumo',
        channelType: 'sumo',
        title: 'BIN CÓ THỂ ĂN MỘT MÓN MỖI NGÀY KHÔNG?',
        characters: [
          { name: 'Bin', age: '5', role: 'Nhân vật chính', description: 'Bé trai 5 tuổi đáng yêu, năng động, lười ăn rau.', voiceIndex: 0 },
          { name: 'Sumo', age: 'Chưa rõ', role: 'Chuyên gia dinh dưỡng', description: 'Chú hươu Sumo thông thái, đi bằng hai chân, vui tính.', voiceIndex: 1 },
          { name: 'Bạn', age: '5', role: 'Bạn học', description: 'Bạn học cùng lớp của Bin.', voiceIndex: 2 }
        ],
        baseImagePrompt: 'Pixar-style 3D animation, beautiful sunny Vietnamese school picnic in a green park, children sitting on picnic blankets with colorful lunch boxes. Bin, a cute 5-year-old Vietnamese boy, proudly holds up his favorite food and makes a confident funny expression. His classmates look surprised and curious. Chú hươu Sumo approaches from behind with a playful but serious expression, standing upright like a friendly nutrition expert. Colorful fruits, vegetables, rice, eggs and other foods visible on the picnic table. Bright natural sunlight, cinematic composition, playful educational atmosphere, high-quality 3D animation.',
        status: 'draft',
        createdAt: now,
        updatedAt: now,
        scenes: [
          {
            index: 0,
            title: 'Hook: Bin tuyên bố gây sốc',
            description: 'Pixar-style 3D animation, beautiful sunny school picnic. Bin holds up favorite food, Sumo standing behind upright like a nutrition expert.',
            imagePrompt: 'Pixar-style 3D animation, beautiful sunny Vietnamese school picnic in a green park, children sitting on picnic blankets with colorful lunch boxes. Bin, a cute 5-year-old Vietnamese boy, proudly holds up his favorite food and makes a confident funny expression. His classmates look surprised and curious. Chú hươu Sumo approaches from behind with a playful but serious expression, standing upright like a friendly nutrition expert. Colorful fruits, vegetables, rice, eggs and other foods visible on the picnic table. Bright natural sunlight, cinematic composition, playful educational atmosphere, high-quality 3D animation. No injury, no illness, no medical emergency, no frightening imagery. IMPORTANT CHARACTER CONSISTENCY: Do not change the appearance, details, colors, clothing, proportions, facial features, accessories, antlers, ears, eyes, body shape, or any body parts of Bin and Chú hươu Sumo throughout the entire video. Keep both characters exactly identical in every scene. Chú hươu Sumo must always stand upright and walk ONLY on TWO LEGS.',
            videoPrompt: 'Duration: exactly 8 seconds. Vertical 9:16. Start with a close-up of colorful lunch boxes being opened during a school picnic. Camera quickly moves toward Bin as he confidently raises his favorite food and announces his decision. His classmates react with surprise. Sumo enters from behind and stops beside Bin, giving him a playful serious look. Dialogue: Bin: "Tớ quyết định rồi! Từ hôm nay tớ chỉ ăn món tớ thích thôi!" Bạn: "Ngày nào cũng ăn một món á?" Bin: "Đúng! Vừa ngon vừa khỏi phải suy nghĩ!" Sumo: "Khoan đã Bin! Đây chính là lúc dinh dưỡng bắt đầu có chuyện đấy!" IMPORTANT: Keep Bin and Sumo exactly identical throughout the video. Sumo must ONLY stand and walk on TWO LEGS.',
            dialogue: [
              { speaker: 'Bin', text: 'Tớ quyết định rồi! Từ hôm nay tớ chỉ ăn món tớ thích thôi!' },
              { speaker: 'Bạn', text: 'Ngày nào cũng ăn một món á?' },
              { speaker: 'Bin', text: 'Đúng! Vừa ngon vừa khỏi phải suy nghĩ!' },
              { speaker: 'Sumo', text: 'Khoan đã Bin! Đây chính là lúc dinh dưỡng bắt đầu có chuyện đấy!' }
            ]
          },
          {
            index: 1,
            title: 'Bin bắt bẻ Sumo',
            description: 'Pixar-style 3D animation, school picnic. Bin and Sumo sit opposite each other beside food groups: rice, bread, eggs, vegetables, fruits.',
            imagePrompt: 'Pixar-style 3D animation, school picnic in a bright green park. Bin and Chú hươu Sumo sit opposite each other beside a colorful picnic table. Sumo points toward different food groups arranged on the table: rice, bread, eggs, fish, milk, vegetables and tropical fruits. Above each food group are simple colorful educational icons representing carbohydrate, protein, fat, vitamins, minerals and fiber. Bin looks surprised and fascinated. Warm sunlight, playful science education atmosphere, cinematic 3D animation. IMPORTANT CHARACTER CONSISTENCY: Do not change the appearance, details, colors, clothing, proportions, facial features, accessories, antlers, ears, eyes, body shape, or any body parts of Bin and Chú hươu Sumo throughout the entire video. Keep both characters exactly identical in every scene. Chú hươu Sumo must always stand upright and walk ONLY on TWO LEGS.',
            videoPrompt: 'Duration: exactly 8 seconds. Vertical 9:16. Bin looks skeptical and points toward his favorite food. Sumo calmly points toward different food groups on the picnic table. As Sumo explains, simple colorful nutrition icons appear one by one above the foods. Bin becomes increasingly interested. Dialogue: Bin: "Món tớ thích cũng có dinh dưỡng mà! Vậy tại sao phải ăn nhiều thứ?" Sumo: "Vì không có một loại thực phẩm nào cung cấp tất cả dưỡng chất mà cơ thể cần." Bin: "Vậy cơ thể tớ giống một đội có nhiều thành viên à?" Sumo: "Chính xác!"',
            dialogue: [
              { speaker: 'Bin', text: 'Món tớ thích cũng có dinh dưỡng mà! Vậy tại sao phải ăn nhiều thứ?' },
              { speaker: 'Sumo', text: 'Vì không có một loại thực phẩm nào cung cấp tất cả dưỡng chất mà cơ thể cần.' },
              { speaker: 'Bin', text: 'Vậy cơ thể tớ giống một đội có nhiều thành viên à?' },
              { speaker: 'Sumo', text: 'Chính xác!' }
            ]
          },
          {
            index: 2,
            title: 'Hậu quả kịch tính nhẹ',
            description: 'Pixar-style 3D animation, picnic park. Sumo points toward a friendly colorful educational diagram of a tummy showing digest process. Bin is looking at the tummy diagram with a surprised realization face.',
            imagePrompt: 'Pixar-style 3D animation, picnic park. Chú hươu Sumo points toward a friendly colorful educational diagram of a happy tummy showing digest process. Bin is looking at the tummy diagram with a surprised realization face. Warm soft light, clean 3D illustration. IMPORTANT CHARACTER CONSISTENCY: Do not change the appearance, details, colors, clothing, proportions, facial features, accessories, antlers, ears, eyes, body shape, or any body parts of Bin and Chú hươu Sumo throughout the entire video. Keep both characters exactly identical in every scene. Chú hươu Sumo must always stand upright and walk ONLY on TWO LEGS.',
            videoPrompt: 'Duration: exactly 8 seconds. Vertical 9:16. Sumo explains the tummy digestive system while pointing to the diagram. Bin listens with growing concern, realizing that only eating one food makes his tummy work too hard. Dialogue: Sumo: "Nếu chỉ ăn một món yêu thích, cơ thể sẽ thiếu chất xơ và vitamin, bụng của Bin sẽ lười biếng và tiêu hóa rất vất vả đấy!" Bin: "A! Tớ không muốn bụng tớ bị đau đâu!"',
            dialogue: [
              { speaker: 'Sumo', text: 'Nếu chỉ ăn một món yêu thích, cơ thể sẽ thiếu chất xơ và vitamin, bụng của Bin sẽ lười biếng và tiêu hóa rất vất vả đấy!' },
              { speaker: 'Bin', text: 'A! Tớ không muốn bụng tớ bị đau đâu!' }
            ]
          },
          {
            index: 3,
            title: 'Thử thách đĩa ăn cầu vồng',
            description: 'Pixar-style 3D animation, school picnic challenge. A large clean plate with rice, egg, vegetables, fruits.',
            imagePrompt: 'Pixar-style 3D animation, colorful school picnic challenge. A large clean plate sits on a picnic table. Bin excitedly chooses different foods and places them onto the plate: rice, egg, green vegetables and colorful tropical fruits. Chú hươu Sumo stands beside him like a friendly nutrition coach, smiling and guiding Bin. The plate gradually becomes colorful and balanced-looking. Bright sunlight, fun educational challenge, cinematic Pixar-quality 3D animation, vibrant but natural colors. IMPORTANT CHARACTER CONSISTENCY: Do not change the appearance, details, colors, clothing, proportions, facial features, accessories, antlers, ears, eyes, body shape, or any body parts of Bin and Chú hươu Sumo throughout the entire video. Keep both characters exactly identical in every scene. Chú hươu Sumo must always stand upright and walk ONLY on TWO LEGS.',
            videoPrompt: 'Duration: exactly 8 seconds. Vertical 9:16. Sumo places an empty plate in front of Bin like a fun challenge. Bin excitedly chooses different foods and places them onto the plate one by one: rice, egg, green vegetables and colorful fruits. Camera briefly zooms out to reveal the colorful plate. Dialogue: Sumo: "Thử thách nhé! Bin hãy chọn đồ ăn để tạo một chiếc đĩa thật đa dạng." Bin: "Thế này đủ chưa?" Sumo: "Đẹp rồi! Quan trọng là ăn đa dạng và phù hợp với nhu cầu của mỗi bé." Bin: "Khó hơn tớ tưởng!" IMPORTANT: Keep all characters identical. Sumo must ONLY stand and walk on TWO LEGS.',
            dialogue: [
              { speaker: 'Sumo', text: 'Thử thách nhé! Bin hãy chọn đồ ăn để tạo một chiếc đĩa thật đa dạng.' },
              { speaker: 'Bin', text: 'Thế này đủ chưa?' },
              { speaker: 'Sumo', text: 'Đẹp rồi! Quan trọng là ăn đa dạng và phù hợp với nhu cầu của mỗi bé.' },
              { speaker: 'Bin', text: 'Khó hơn tớ tưởng!' }
            ]
          },
          {
            index: 4,
            title: 'Sumo đưa gói Gạc Hươu Non',
            description: 'Pixar-style 3D animation, child nutrition scene. Sumo holds a pouch of Gạc Hươu Non Sumo, Bin looks curious.',
            imagePrompt: 'Pixar-style 3D animation, premium children\'s nutrition scene at a sunny school picnic. Bin sits beside a colorful picnic table while Chú hươu Sumo stands beside him holding one clearly visible pouch of GẠC HƯƠU NON SUMO. Keep the product packaging clean, premium and visually consistent. Around the product are five tropical fruit icons: orange, mango, guava, banana and passion fruit, together with simple Vitamin C, Zinc and fructooligosaccharide educational symbols. Bin looks curious and interested. Warm natural sunlight, premium children\'s nutrition advertising style, cinematic 3D animation. IMPORTANT CHARACTER AND PRODUCT CONSISTENCY: Do not change the appearance, details, colors, clothing, proportions, facial features, accessories, antlers, ears, eyes, body shape, or any body parts of Bin and Chú hươu Sumo throughout the entire video. Keep both characters exactly identical in every scene. Keep GẠC HƯƠU NON SUMO packaging visually consistent and unchanged. Chú hươu Sumo must always stand upright and walk ONLY on TWO LEGS.',
            videoPrompt: 'Duration: exactly 8 seconds. Vertical 9:16. Bin looks at his colorful plate and asks Sumo a question. Sumo takes one GẠC HƯƠU NON SUMO pouch and presents it to Bin. Camera makes a short clean product close-up. Five tropical fruit icons appear around the pouch. Dialogue: Bin: "Có hôm tớ ăn uống chưa được đa dạng thì sao?" Sumo: "Vẫn nên cố gắng duy trì bữa ăn đa dạng. Ngoài ra, bố mẹ có thể lựa chọn thêm sản phẩm dinh dưỡng phù hợp với độ tuổi." Sumo: "Gạc Hươu Non SUMO có nhung hươu cô đặc, Vitamin C, Kẽm, Fructooligosaccharides và hỗn hợp trái cây nhiệt đới." Bin: "Cam, xoài, ổi, chuối và chanh dây đúng không?" Sumo: "Đúng rồi!" IMPORTANT: Product packaging must remain visually consistent. Keep Bin and Sumo exactly identical. Sumo must ONLY stand and walk on TWO LEGS.',
            dialogue: [
              { speaker: 'Bin', text: 'Có hôm tớ ăn uống chưa được đa dạng thì sao?' },
              { speaker: 'Sumo', text: 'Vẫn nên cố gắng duy trì bữa ăn đa dạng. Ngoài ra, bố mẹ có thể lựa chọn thêm sản phẩm dinh dưỡng phù hợp với độ tuổi.' },
              { speaker: 'Sumo', text: 'Gạc Hươu Non SUMO có nhung hươu cô đặc, Vitamin C, Kẽm, Fructooligosaccharides và hỗn hợp trái cây nhiệt đới.' },
              { speaker: 'Bin', text: 'Cam, xoài, ổi, chuối và chanh dây đúng không?' },
              { speaker: 'Sumo', text: 'Đúng rồi!' }
            ]
          },
          {
            index: 5,
            title: 'Cú chốt gây tranh luận',
            description: 'Pixar-style 3D animation, ending picnic. Bin points to camera, Sumo stands beside smiling.',
            imagePrompt: 'Pixar-style 3D animation, beautiful sunny school picnic ending. Bin stands beside a colorful picnic table with a diverse plate of food. His favorite food is also visible beside the plate. Chú hươu Sumo stands next to Bin with a proud friendly smile. Bin points directly toward the camera with a playful challenging expression. Behind them are floating colorful food icons and a large glowing number "3". Several classmates look curious and excited. Cinematic golden sunlight, energetic educational children\'s content, high-quality Pixar-style 3D animation. IMPORTANT CHARACTER CONSISTENCY: Do not change the appearance, details, colors, clothing, proportions, facial features, accessories, antlers, ears, eyes, body shape, or any body parts of Bin and Chú hươu Sumo throughout the entire video. Keep both characters exactly identical in every scene. Chú hươu Sumo must always stand upright and walk ONLY on TWO LEGS.',
            videoPrompt: 'Duration: exactly 8 seconds. Vertical 9:16. Bin looks at the colorful plate, then looks at his favorite food and smiles. Bin turns toward Sumo with a confident expression. Sumo nods proudly. Bin then turns directly toward the camera and points playfully at the audience. A large colorful number "3" appears behind him. Dialogue: Bin: "Tớ vẫn ăn món mình thích, nhưng sẽ không chỉ ăn mỗi món đó nữa!" Sumo: "Đấy mới là Bin thông minh!" Bin: "Nếu chỉ được chọn 3 món ăn để ăn trong một ngày, bạn sẽ chọn món gì?" Sumo: "Để xem ai chọn được chiếc đĩa thông minh nhất nhé!" IMPORTANT: Keep all characters identical. Sumo must ONLY stand and walk on TWO LEGS.',
            dialogue: [
              { speaker: 'Bin', text: 'Tớ vẫn ăn món mình thích, nhưng sẽ không chỉ ăn mỗi món đó nữa!' },
              { speaker: 'Sumo', text: 'Đấy mới là Bin thông minh!' },
              { speaker: 'Bin', text: 'Nếu chỉ được chọn 3 món ăn để ăn trong một ngày, bạn sẽ chọn món gì?' },
              { speaker: 'Sumo', text: 'Để xem ai chọn được chiếc đĩa thông minh nhất nhé!' }
            ]
          }
        ]
      };
      await ref.set(defaultSumoScript);
      logger.success(`[Drama/Sumo] Auto-prepopulated default Sumo script for ${req.authUser.email}`);
      scripts.unshift({ id: ref.id, ...defaultSumoScript });
    }

    const sortedScripts = scripts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return res.json({ scripts: sortedScripts });
  } catch (error) {
    logger.error('Drama script list failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/drama/scripts', requireDramaAccess, async (req, res) => {
  try {
    if (req.body?.checkVideoEligibility) {
      if (!req.authUser.hasDramaVideoAccess) {
        return res.status(402).json({
          error: 'Gói hiện tại không hỗ trợ tính năng này. Cần nâng cấp Gói VIP 399k/tháng để mở khóa!',
          code: 'DRAMA_SUBSCRIPTION_REQUIRED'
        });
      }
      const startOfDayMs = getStartOfDayVnMs();
      const jobsSnap = await db.collection('drama_jobs').where('userId', '==', req.authUser.uid).get();
      const allJobs = jobsSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const activeJob = allJobs.find(jd => jd.status && jd.status !== 'completed' && jd.status !== 'failed');
      if (activeJob) {
        return res.status(429).json({
          error: 'Bạn đang có 1 video Mẹ chồng nàng dâu đang dựng. Vui lòng đợi hoàn tất hoặc bấm Dừng!',
          code: 'DRAMA_JOB_RUNNING',
          activeJob
        });
      }
      if (!req.authUser.isSuperAdmin) {
        const todayEpisodes = allJobs.filter(jd => Number(jd.createdAt || 0) >= startOfDayMs && jd.status !== 'failed').length;
        if (todayEpisodes >= 20) {
          return res.status(429).json({
            error: 'Bạn đã tạo đủ 20/20 tập phim Mẹ chồng nàng dâu hôm nay. Vui lòng quay lại vào ngày mai nhé!',
            code: 'DRAMA_DAILY_LIMIT'
          });
        }
      }
    }

    const topic = String(req.body?.topic || '').trim();
    const channelType = String(req.body?.channelType || 'drama').trim();

    // Route to sumo or drama module
    const isSumo = channelType === 'sumo';
    const draft = isSumo
      ? await sumo.generateSumoScript({ topic, episodeNumber: 1 })
      : await drama.generateDramaScript({ topic, channelType });
    const normalize = isSumo ? sumo.normalizeSumoScript : drama.normalizeDramaScript;

    const ref = db.collection('drama_scripts').doc();
    const now = Date.now();
    const data = {
      userId: req.authUser.uid,
      userEmail: req.authUser.email,
      topic,
      channelType,
      ...normalize(draft),
      status: 'draft',
      createdAt: now,
      updatedAt: now
    };
    await ref.set(data);
    logger.success(`[${isSumo ? 'Sumo' : 'Drama'}] Created script for ${req.authUser.email}: ${draft.title}`);
    return res.status(201).json({ success: true, script: { id: ref.id, ...data } });
  } catch (error) {
    logger.error('Script creation failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// ─── MẸ CHỒNG NÀNG DÂU: KHO 5 TẬP MẪU & CHẾ ĐỘ DÙNG THỬ MIỄN PHÍ 1 LẦN (5 PHÚT) ───
const DRAMA_TRIAL_SAMPLES_PATH = path.resolve(__dirname, 'drama_trial_samples.json');
const DRAMA_TRIAL_STATE_PATH = path.resolve(__dirname, 'drama_trial_state.json');
const DRAMA_TRIAL_DURATION_SEC = Number(process.env.DRAMA_TRIAL_DURATION_SEC || 300);
let _dramaSamplesCache = { mtimeMs: 0, episodes: [] };

function loadDramaTrialSamples() {
  try {
    if (!fs.existsSync(DRAMA_TRIAL_SAMPLES_PATH)) return [];
    const st = fs.statSync(DRAMA_TRIAL_SAMPLES_PATH);
    if (st.mtimeMs !== _dramaSamplesCache.mtimeMs) {
      const raw = JSON.parse(fs.readFileSync(DRAMA_TRIAL_SAMPLES_PATH, 'utf8'));
      const eps = Array.isArray(raw) ? raw : (Array.isArray(raw?.episodes) ? raw.episodes : []);
      _dramaSamplesCache = {
        mtimeMs: st.mtimeMs,
        episodes: eps.filter(ep => ep && ep.finalUrl && Array.isArray(ep.scenes) && ep.scenes.length >= 1)
      };
    }
    return _dramaSamplesCache.episodes;
  } catch (_) {
    return [];
  }
}

function loadDramaTrialState() {
  try {
    if (fs.existsSync(DRAMA_TRIAL_STATE_PATH)) {
      const d = JSON.parse(fs.readFileSync(DRAMA_TRIAL_STATE_PATH, 'utf8'));
      if (d && typeof d === 'object') {
        d.usedByUser = d.usedByUser || {};
        d.jobs = d.jobs || {};
        d.rrIndex = Number(d.rrIndex || 0);
        return d;
      }
    }
  } catch (_) {}
  return { usedByUser: {}, jobs: {}, rrIndex: 0 };
}

function saveDramaTrialState(state) {
  try {
    const tmp = `${DRAMA_TRIAL_STATE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, DRAMA_TRIAL_STATE_PATH);
  } catch (e) {
    logger.warn(`[Drama Trial] Failed to save state: ${e.message}`);
  }
}

function findDramaTrialSample(jobRec, samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  if (jobRec.sampleId) {
    const byId = samples.find(ep => ep.sampleId === jobRec.sampleId);
    if (byId) return byId;
  }
  if (jobRec.sampleSlot) {
    const bySlot = samples.find(ep => ep.slot === jobRec.sampleSlot);
    if (bySlot) return bySlot;
  }
  return samples[0];
}

async function hasAnyPaidPackageForDramaTrial(authUser) {
  if (!authUser) return false;
  if (authUser.isAdmin || authUser.isSuperAdmin || authUser.hasDramaVideoAccess || authUser.hasMonthlySubAccess || authUser.hasPromptToolAccess) {
    return true;
  }
  if (authUser.isSupabase) {
    try {
      const { data } = await supabase
        .from('topups')
        .select('id')
        .eq('user_id', authUser.uid)
        .eq('status', 'success')
        .limit(1);
      if (Array.isArray(data) && data.length > 0) return true;
    } catch (_) {}
  }
  return false;
}

function buildSimulatedDramaTrialJob(jobRec, sample) {
  const nowMs = Date.now();
  const startedMs = Number(jobRec.startedAt || nowMs);
  const durSec = Math.max(3, Number(jobRec.durationSec || DRAMA_TRIAL_DURATION_SEC));
  const elapsed = Math.max(0, (nowMs - startedMs) / 1000);
  const ratio = Math.min(1, elapsed / durSec);
  const sampleScenes = Array.isArray(sample.scenes) ? sample.scenes : [];
  const numScenes = Math.max(1, sampleScenes.length);

  if (jobRec.status === 'failed') {
    return {
      id: jobRec.jobId,
      scriptId: jobRec.scriptId,
      isTrial: true,
      episodeNumber: 1,
      title: sample.title || 'Mẹ chồng nàng dâu',
      characters: sample.characters || [],
      status: 'failed',
      progress: Number(jobRec.lastProgress || 0),
      currentScene: null,
      scenes: [],
      finalUrl: null,
      error: jobRec.error || 'Đã dừng bởi người dùng',
      createdAt: startedMs,
      updatedAt: nowMs
    };
  }

  if (ratio < 0.12) {
    return {
      id: jobRec.jobId,
      scriptId: jobRec.scriptId,
      isTrial: true,
      episodeNumber: 1,
      title: 'Đang sáng tác kịch bản Mẹ chồng nàng dâu...',
      characters: [],
      status: 'generating_script',
      progress: 8,
      currentScene: null,
      scenes: [],
      finalUrl: null,
      error: null,
      createdAt: startedMs,
      updatedAt: nowMs
    };
  }

  if (ratio < 0.90) {
    const genFrac = (ratio - 0.12) / (0.90 - 0.12);
    const sceneFloat = genFrac * numScenes;
    const activeIdx = Math.min(numScenes - 1, Math.floor(sceneFloat));
    const inSceneFrac = sceneFloat - activeIdx;

    const builtScenes = sampleScenes.map((sc, idx) => {
      const scNum = sc.index || (idx + 1);
      const baseSc = {
        index: scNum,
        title: sc.title || `Cảnh ${scNum}`,
        description: sc.description || '',
        shotType: sc.shotType || '',
        dialogue: sc.dialogue || []
      };
      const startUrl = sc.startImageUrl || sc.imageUrl || null;
      const endUrl = sc.endImageUrl || null;
      const vidUrl = sc.videoUrl || null;

      if (idx < activeIdx) {
        return {
          ...baseSc,
          startImageUrl: startUrl,
          imageUrl: startUrl,
          endImageUrl: endUrl,
          videoUrl: vidUrl,
          status: 'completed',
          startImageStatus: 'completed',
          imageStatus: 'completed',
          endImageStatus: 'completed',
          videoStatus: 'completed'
        };
      }
      if (idx === activeIdx) {
        if (idx === 0 && inSceneFrac < 0.28) {
          return {
            ...baseSc,
            startImageUrl: null,
            imageUrl: null,
            endImageUrl: null,
            videoUrl: null,
            status: 'start_image_processing',
            startImageStatus: 'processing',
            imageStatus: 'processing'
          };
        }
        if (inSceneFrac < 0.58) {
          return {
            ...baseSc,
            startImageUrl: startUrl,
            imageUrl: startUrl,
            endImageUrl: null,
            videoUrl: null,
            status: 'end_image_processing',
            startImageStatus: 'completed',
            imageStatus: 'completed',
            endImageStatus: 'processing'
          };
        }
        return {
          ...baseSc,
          startImageUrl: startUrl,
          imageUrl: startUrl,
          endImageUrl: endUrl,
          videoUrl: null,
          status: 'video_processing',
          startImageStatus: 'completed',
          imageStatus: 'completed',
          endImageStatus: 'completed',
          videoStatus: 'processing'
        };
      }
      return {
        ...baseSc,
        startImageUrl: null,
        imageUrl: null,
        endImageUrl: null,
        videoUrl: null,
        status: 'pending'
      };
    });

    return {
      id: jobRec.jobId,
      scriptId: jobRec.scriptId,
      isTrial: true,
      episodeNumber: 1,
      title: sample.title || 'Mẹ chồng nàng dâu',
      characters: sample.characters || [],
      status: 'generating',
      progress: Math.min(92, Math.max(14, Math.round(14 + genFrac * 78))),
      currentScene: activeIdx + 1,
      scenes: builtScenes,
      finalUrl: null,
      error: null,
      createdAt: startedMs,
      updatedAt: nowMs
    };
  }

  const completedScenes = sampleScenes.map((sc, idx) => {
    const scNum = sc.index || (idx + 1);
    const startUrl = sc.startImageUrl || sc.imageUrl || null;
    return {
      index: scNum,
      title: sc.title || `Cảnh ${scNum}`,
      description: sc.description || '',
      shotType: sc.shotType || '',
      dialogue: sc.dialogue || [],
      startImageUrl: startUrl,
      imageUrl: startUrl,
      endImageUrl: sc.endImageUrl || null,
      videoUrl: sc.videoUrl || null,
      status: 'completed',
      startImageStatus: 'completed',
      imageStatus: 'completed',
      endImageStatus: 'completed',
      videoStatus: 'completed'
    };
  });

  if (ratio < 1) {
    return {
      id: jobRec.jobId,
      scriptId: jobRec.scriptId,
      isTrial: true,
      episodeNumber: 1,
      title: sample.title || 'Mẹ chồng nàng dâu',
      characters: sample.characters || [],
      status: 'concatenating',
      progress: 96,
      currentScene: null,
      scenes: completedScenes,
      finalUrl: null,
      error: null,
      createdAt: startedMs,
      updatedAt: nowMs
    };
  }

  return {
    id: jobRec.jobId,
    scriptId: jobRec.scriptId,
    isTrial: true,
    episodeNumber: 1,
    title: sample.title || 'Mẹ chồng nàng dâu',
    characters: sample.characters || [],
    status: 'completed',
    progress: 100,
    currentScene: null,
    scenes: completedScenes,
    finalUrl: sample.finalUrl,
    error: null,
    createdAt: startedMs,
    completedAt: startedMs + Math.round(durSec * 1000),
    updatedAt: nowMs
  };
}

async function syncTrialMediaToMeo3Tasks(authUser, simJob) {
  if (!authUser || !authUser.uid || String(authUser.uid).startsWith('aqua_') || !simJob) return;
  try {
    const scenes = Array.isArray(simJob.scenes) ? simJob.scenes : [];
    const baseMs = Number(simJob.createdAt || Date.now());
    const nowMs = Date.now();
    const uid = String(authUser.uid);
    const email = authUser.email || null;
    const rows = [];

    const pushRow = ({ id, type, model, prompt, mediaUrl, startImage = null, durationSeconds = null, createdAt }) => {
      if (!mediaUrl) return;
      rows.push({
        id,
        user_id: uid,
        user_email: email,
        type,
        status: 'completed',
        prompt,
        aspect_ratio: '9:16',
        model,
        count: 1,
        duration_seconds: durationSeconds,
        start_image: startImage,
        end_image: null,
        reference_images: [],
        media: [{ url: mediaUrl, status: 'success', mediaId: id }],
        media_url: mediaUrl,
        tool_type: 'drama_trial',
        progress: 100,
        retry_count: 0,
        created_at: createdAt,
        updated_at: nowMs,
        app: 'meo3'
      });
    };

    scenes.forEach((sc, idx) => {
      const scNum = sc.index || (idx + 1);
      const scTitle = sc.title || `Cảnh ${scNum}`;
      const startImg = sc.startImageUrl || sc.imageUrl || null;
      const endImg = sc.endImageUrl || null;
      const vidUrl = sc.videoUrl || null;
      if (idx === 0 && startImg) {
        pushRow({
          id: `${simJob.id}_s${scNum}_start`,
          type: 'image',
          model: 'nano_banana_2',
          prompt: `Cảnh ${scNum} (Ảnh đầu) — ${scTitle}`,
          mediaUrl: startImg,
          startImage: startImg,
          createdAt: baseMs + (idx * 3 + 1) * 1000
        });
      }
      if (endImg) {
        pushRow({
          id: `${simJob.id}_s${scNum}_end`,
          type: 'image',
          model: 'nano_banana_2',
          prompt: `Cảnh ${scNum} (Ảnh cuối) — ${scTitle}`,
          mediaUrl: endImg,
          startImage: startImg,
          createdAt: baseMs + (idx * 3 + 2) * 1000
        });
      }
      if (vidUrl) {
        pushRow({
          id: `${simJob.id}_s${scNum}_vid`,
          type: 'video',
          model: 'mother-in-law',
          prompt: `Cảnh ${scNum} (8s) — ${scTitle}`,
          mediaUrl: vidUrl,
          startImage: startImg,
          durationSeconds: 8,
          createdAt: baseMs + (idx * 3 + 3) * 1000
        });
      }
    });

    if (simJob.status === 'completed' && simJob.finalUrl) {
      const firstStart = scenes[0]?.startImageUrl || scenes[0]?.imageUrl || null;
      pushRow({
        id: `${simJob.id}_final`,
        type: 'video',
        model: 'mother-in-law',
        prompt: `Phim Mẹ chồng nàng dâu (Tập ${simJob.episodeNumber || 1}): ${simJob.title || ''}`,
        mediaUrl: simJob.finalUrl,
        startImage: firstStart,
        durationSeconds: Math.max(16, scenes.length * 8),
        createdAt: baseMs + (scenes.length * 3 + 4) * 1000
      });
    }

    if (rows.length === 0) return;

    // Chỉ chèn những item chưa có trong Supabase `tasks` để tránh spam Realtime UPDATE ở mỗi lượt poll 3s
    const ids = rows.map(r => r.id);
    const { data: existingRows } = await supabase
      .from('tasks')
      .select('id')
      .in('id', ids);
    const existingSet = new Set((existingRows || []).map(r => r.id));
    const toInsert = rows.filter(r => !existingSet.has(r.id));
    if (toInsert.length > 0) {
      const { error: insErr } = await supabase
        .from('tasks')
        .upsert(toInsert, { onConflict: 'id', ignoreDuplicates: true });
      if (insErr) {
        logger.warn(`[DramaTrial] Failed to sync trial media to Supabase tasks: ${insErr.message}`);
      }
    }
  } catch (err) {
    logger.warn(`[DramaTrial] syncTrialMediaToMeo3Tasks error: ${err?.message || err}`);
  }
}

app.get('/api/drama/trial-status', requireDramaAccess, async (req, res) => {
  try {
    const uid = String(req.authUser.uid);
    const hasFull = Boolean(req.authUser.hasDramaVideoAccess);
    const hasPaid = hasFull || await hasAnyPaidPackageForDramaTrial(req.authUser);
    const samples = loadDramaTrialSamples();
    const state = loadDramaTrialState();
    const usedInfo = state.usedByUser[uid];
    let trialUsed = false;
    let activeTrialJob = null;
    let activeTrialScript = null;

    if (usedInfo && !usedInfo.cancelled) {
      trialUsed = true;
      const jrec = usedInfo.jobId ? state.jobs[usedInfo.jobId] : null;
      if (jrec && jrec.status !== 'completed' && jrec.status !== 'failed') {
        const sample = findDramaTrialSample(jrec, samples);
        if (sample) {
          const sim = buildSimulatedDramaTrialJob(jrec, sample);
          if (sim.status === 'completed') {
            jrec.status = 'completed';
            usedInfo.completedAt = Date.now();
            saveDramaTrialState(state);
            await syncTrialMediaToMeo3Tasks(req.authUser, sim);
          } else {
            activeTrialJob = sim;
            activeTrialScript = {
              id: sim.scriptId,
              title: sim.title,
              characters: sim.characters,
              scenes: sim.scenes
            };
          }
        }
      }
    }

    const trialEligible = !hasFull && !trialUsed && samples.length > 0;
    return res.json({
      hasFullAccess: hasFull,
      hasPaidPackage: hasPaid,
      trialEligible,
      trialUsed,
      trialRemaining: (hasFull || trialUsed) ? 0 : 1,
      activeTrialJob,
      activeTrialScript,
      trialDurationSec: DRAMA_TRIAL_DURATION_SEC,
      samplesReady: samples.length
    });
  } catch (error) {
    logger.error('Drama trial-status failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// Async Quick-Start 1 nút cho Mẹ chồng nàng dâu: trả về ngay jobId (<0.3s), viết kịch bản 6 cảnh + dựng phim hoàn toàn ở nền
app.post('/api/drama/quick-start', requireDramaAccess, async (req, res) => {
  try {
    const uid = String(req.authUser.uid);
    const forceTrial = Boolean(req.body?.forceTrial) && Boolean(req.authUser.isSuperAdmin || req.authUser.isAdmin);
    if (!req.authUser.hasDramaVideoAccess || forceTrial) {
      const samples = loadDramaTrialSamples();
      if (samples.length === 0) {
        return res.status(503).json({
          error: 'Kho 5 tập phim mẫu Mẹ chồng nàng dâu đang được hoàn thiện, vui lòng thử lại sau ít phút nhé!',
          code: 'DRAMA_TRIAL_SAMPLES_NOT_READY'
        });
      }
      const state = loadDramaTrialState();
      const usedInfo = !forceTrial ? state.usedByUser[uid] : null;
      if (usedInfo && !usedInfo.cancelled) {
        const prevRec = usedInfo.jobId ? state.jobs[usedInfo.jobId] : null;
        if (prevRec && prevRec.status !== 'completed' && prevRec.status !== 'failed') {
          const sample = findDramaTrialSample(prevRec, samples);
          if (sample) {
            const sim = buildSimulatedDramaTrialJob(prevRec, sample);
            if (sim.status !== 'completed') {
              return res.status(429).json({
                error: 'Bạn đang có 1 video Mẹ chồng nàng dâu dùng thử đang dựng. Vui lòng đợi hoàn tất!',
                code: 'DRAMA_JOB_RUNNING',
                activeJob: sim,
                activeScript: {
                  id: sim.scriptId,
                  title: sim.title,
                  characters: sim.characters,
                  scenes: sim.scenes
                }
              });
            }
            prevRec.status = 'completed';
            usedInfo.completedAt = Date.now();
            saveDramaTrialState(state);
            await syncTrialMediaToMeo3Tasks(req.authUser, sim);
          }
        }
        return res.status(402).json({
          error: 'Bạn đã sử dụng hết 1/1 lượt dùng thử Mẹ chồng nàng dâu. Vui lòng nâng cấp Gói VIP 499k/tháng để tạo không giới hạn!',
          code: 'DRAMA_TRIAL_EXHAUSTED'
        });
      }

      const picked = samples[state.rrIndex % samples.length];
      state.rrIndex = Number(state.rrIndex || 0) + 1;
      const now = Date.now();
      const jobId = `trial_${uuidv4().replace(/-/g, '').slice(0, 14)}`;
      const scriptId = `trial_script_${uuidv4().replace(/-/g, '').slice(0, 10)}`;
      const durSec = (req.authUser.isAdmin && req.body?.trialDurationSec)
        ? Number(req.body.trialDurationSec)
        : DRAMA_TRIAL_DURATION_SEC;

      const jobRec = {
        jobId,
        scriptId,
        userId: uid,
        userEmail: req.authUser.email || 'user@meo3.cloud',
        sampleId: picked.sampleId,
        sampleSlot: picked.slot,
        startedAt: now,
        durationSec: durSec,
        status: 'generating_script',
        error: null
      };
      state.jobs[jobId] = jobRec;
      if (!forceTrial) {
        state.usedByUser[uid] = {
          jobId,
          sampleId: picked.sampleId,
          sampleSlot: picked.slot,
          startedAt: now,
          completedAt: null,
          cancelled: false
        };
      }
      saveDramaTrialState(state);
      const simJob = buildSimulatedDramaTrialJob(jobRec, picked);
      return res.status(202).json({
        success: true,
        jobId,
        scriptId,
        isTrial: true,
        status: simJob.status,
        episodeNumber: 1,
        title: simJob.title,
        job: simJob
      });
    }

    const startOfDayMs = getStartOfDayVnMs();
    const jobsSnap = await db.collection('drama_jobs').where('userId', '==', req.authUser.uid).get();
    const allJobs = jobsSnap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const activeJob = allJobs.find(jd => jd.status && jd.status !== 'completed' && jd.status !== 'failed');
    if (activeJob) {
      let activeScript = null;
      if (activeJob.scriptId) {
        const sSnap = await db.collection('drama_scripts').doc(activeJob.scriptId).get().catch(() => null);
        if (sSnap && sSnap.exists) activeScript = { id: sSnap.id, ...sSnap.data() };
      }
      return res.status(429).json({
        error: 'Bạn đang có 1 video Mẹ chồng nàng dâu đang dựng. Vui lòng đợi hoàn tất hoặc bấm Dừng!',
        code: 'DRAMA_JOB_RUNNING',
        activeJob,
        activeScript
      });
    }
    if (!req.authUser.isSuperAdmin) {
      const todayEpisodes = allJobs.filter(jd => Number(jd.createdAt || 0) >= startOfDayMs && jd.status !== 'failed').length;
      if (todayEpisodes >= 20) {
        return res.status(429).json({
          error: 'Bạn đã tạo đủ 20/20 tập phim Mẹ chồng nàng dâu hôm nay. Vui lòng quay lại vào ngày mai nhé!',
          code: 'DRAMA_DAILY_LIMIT'
        });
      }
    }

    const topic = String(req.body?.topic || '').trim();
    const channelType = String(req.body?.channelType || 'drama').trim() || 'drama';
    const now = Date.now();

    const scriptRef = db.collection('drama_scripts').doc();
    const jobRef = db.collection('drama_jobs').doc();
    const placeholderTitle = 'Đang sáng tác kịch bản Mẹ chồng nàng dâu...';

    const scriptDoc = {
      userId: req.authUser.uid,
      userEmail: req.authUser.email,
      topic,
      channelType,
      title: placeholderTitle,
      characters: [],
      baseImagePrompt: '',
      scenes: [],
      episodeCount: 1,
      status: 'generating',
      createdAt: now,
      updatedAt: now
    };
    const jobDoc = {
      userId: req.authUser.uid,
      userEmail: req.authUser.email,
      isAdmin: req.authUser.isAdmin || false,
      scriptId: scriptRef.id,
      topic,
      channelType,
      title: placeholderTitle,
      characters: [],
      baseImagePrompt: '',
      scenes: [],
      episodeNumber: 1,
      status: 'generating_script',
      progress: 8,
      currentScene: null,
      finalUrl: null,
      error: null,
      createdAt: now,
      updatedAt: now
    };

    await Promise.all([scriptRef.set(scriptDoc), jobRef.set(jobDoc)]);
    drama.processDramaJob(jobRef.id);
    logger.info(`[Drama] Quick-start queued async job ${jobRef.id} (script ${scriptRef.id}) for ${req.authUser.email}`);
    return res.status(202).json({
      success: true,
      jobId: jobRef.id,
      scriptId: scriptRef.id,
      status: 'generating_script',
      episodeNumber: 1,
      title: placeholderTitle,
      job: { id: jobRef.id, ...jobDoc }
    });
  } catch (error) {
    logger.error('Drama quick-start failed', error);
    return res.status(500).json({ error: error.message });
  }
});


app.post('/api/drama/scripts/:id/ai/generate', requireDramaAccess, async (req, res) => {
  try {
    const scriptRef = db.collection('drama_scripts').doc(req.params.id);
    const snapshot = await scriptRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Script not found' });
    const current = snapshot.data();
    if (current.userId !== req.authUser.uid) return res.status(403).json({ error: 'Forbidden' });

    const channelType = String(req.body?.channelType || current.channelType || 'drama').trim();
    const isSumo = channelType === 'sumo';
    const topic = String(req.body?.topic || current.topic || '').trim();
    const draft = isSumo
      ? await sumo.generateSumoScript({ topic, episodeNumber: (Number(current.episodeCount) || 0) + 1 })
      : await drama.generateDramaScript({ topic, channelType });
    const normalize = isSumo ? sumo.normalizeSumoScript : drama.normalizeDramaScript;

    const now = Date.now();
    const updated = { ...normalize({ ...current, ...draft }), channelType, updatedAt: now };
    await scriptRef.update(updated);
    logger.success(`[${isSumo ? 'Sumo' : 'Drama'}] AI script regen for ${req.authUser.email}: ${draft.title}`);
    return res.json({ success: true, script: { id: scriptRef.id, ...updated } });
  } catch (error) {
    logger.error('Script AI generation failed', error);
    return res.status(500).json({ error: error.message });
  }
});


app.get('/api/drama/scripts/:id', requireDramaAccess, async (req, res) => {
  try {
    const snapshot = await db.collection('drama_scripts').doc(req.params.id).get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama script not found' });
    if (snapshot.data().userId !== req.authUser.uid && !req.authUser.isAdmin) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    return res.json({ script: { id: snapshot.id, ...drama.normalizeDramaScript(snapshot.data()), updatedAt: snapshot.data().updatedAt || 0 } });
  } catch (error) {
    logger.error('Drama script lookup failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.put('/api/drama/scripts/:id', requireDramaAccess, async (req, res) => {
  try {
    const scriptRef = db.collection('drama_scripts').doc(req.params.id);
    const snapshot = await scriptRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama script not found' });
    const current = snapshot.data();
    if (current.userId !== req.authUser.uid && !req.authUser.isAdmin) return res.status(403).json({ error: 'Forbidden' });

    const now = Date.now();
    const updated = {
      ...drama.normalizeDramaScript({ ...current, ...req.body }),
      status: String(req.body?.status || current.status || 'draft'),
      updatedAt: now
    };
    await scriptRef.update(updated);
    return res.json({ success: true, script: { id: scriptRef.id, ...updated } });
  } catch (error) {
    logger.error('Drama script update failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.delete('/api/drama/scripts/:id', requireDramaAccess, async (req, res) => {
  try {
    const scriptRef = db.collection('drama_scripts').doc(req.params.id);
    const snapshot = await scriptRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama script not found' });
    if (snapshot.data().userId !== req.authUser.uid && !req.authUser.isAdmin) return res.status(403).json({ error: 'Forbidden' });
    await scriptRef.delete();
    return res.json({ success: true });
  } catch (error) {
    logger.error('Drama script delete failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// Drama video job: creates an episode from an approved script.
app.post('/api/drama/scripts/:id/jobs', requireDramaAccess, async (req, res) => {
  try {
    if (!req.authUser.hasDramaVideoAccess) {
      return res.status(402).json({
        error: 'Vui lòng đăng ký Gói Mẹ Chồng Nàng Dâu (500k/tháng) để tạo video!',
        code: 'DRAMA_SUBSCRIPTION_REQUIRED'
      });
    }

    const scriptRef = db.collection('drama_scripts').doc(req.params.id);
    const snapshot = await scriptRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama script not found' });
    const scriptData = snapshot.data();
    if (scriptData.userId !== req.authUser.uid && !req.authUser.isAdmin) return res.status(403).json({ error: 'Forbidden' });

    // Enforce max 20 episodes per day (GMT+7)
    if (!req.authUser.isSuperAdmin) {
      const startOfDayMs = getStartOfDayVnMs();
      const jobsSnap = await db.collection('drama_jobs').where('userId', '==', req.authUser.uid).get();
      const todayEpisodes = jobsSnap.docs.filter(d => {
        const jd = d.data();
        return Number(jd.createdAt || 0) >= startOfDayMs && jd.status !== 'failed';
      }).length;
      if (todayEpisodes >= 20) {
        return res.status(429).json({
          error: 'Bạn đã tạo đủ 20/20 tập phim hôm nay (tối đa 20 tập/ngày). Vui lòng quay lại vào ngày mai nhé!',
          code: 'DRAMA_DAILY_LIMIT'
        });
      }
    }

    const script = scriptData.channelType === 'sumo'
      ? sumo.normalizeSumoScript(scriptData)
      : drama.normalizeDramaScript(scriptData);
    if (!script.title) return res.status(400).json({ error: 'Generate a script before creating a video' });
    if (!Array.isArray(script.scenes) || script.scenes.length < 1) {
      return res.status(400).json({ error: 'Generate and save the scene plan before creating a video' });
    }

    const isSumo = scriptData.channelType === 'sumo';
    const jobRef = db.collection('drama_jobs').doc();
    let episodeNumber;
    await db.runTransaction(async transaction => {
      const transactionSnapshot = await transaction.get(scriptRef);
      if (!transactionSnapshot.exists) throw Object.assign(new Error('Script not found'), { statusCode: 404 });
      const current = transactionSnapshot.data();
      episodeNumber = (Number(current.episodeCount) || 0) + 1;
      const now = Date.now();
      transaction.update(scriptRef, { episodeCount: episodeNumber, updatedAt: now });
      transaction.set(jobRef, {
        userId: req.authUser.uid,
        userEmail: req.authUser.email,
        isAdmin: req.authUser.isAdmin || false,
        scriptId: req.params.id,
        channelType: scriptData.channelType || 'drama',
        title: script.title,
        characters: script.characters,
        baseImagePrompt: script.baseImagePrompt,
        scenes: script.scenes.map((scene, index) => ({
          index,
          title: scene.title,
          description: scene.description,
          imagePrompt: scene.imagePrompt,
          endImagePrompt: scene.endImagePrompt || '',
          videoPrompt: scene.videoPrompt,
          dialogue: scene.dialogue,
          imageUrl: scene.imageUrl || scene.startImageUrl || null,
          startImageUrl: scene.startImageUrl || scene.imageUrl || null,
          endImageUrl: scene.endImageUrl || null,
          imageTaskId: scene.imageTaskId || null,
          startImageTaskId: scene.startImageTaskId || null,
          endImageTaskId: scene.endImageTaskId || null,
          videoTaskId: scene.videoTaskId || null,
          videoUrl: scene.videoUrl || null,
          audioStatus: null,
          status: 'pending',
          error: null
        })),
        episodeNumber,
        status: 'queued',
        progress: 0,
        currentScene: null,
        finalUrl: null,
        error: null,
        createdAt: now,
        updatedAt: now
      });
    });
    if (isSumo) sumo.processSumoJob(jobRef.id);
    else drama.processDramaJob(jobRef.id);
    return res.status(202).json({ success: true, jobId: jobRef.id, status: 'queued', episodeNumber });
  } catch (error) {
    logger.error('Drama job creation failed', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Generate a single scene's still image or video independently. Persists the
// result (imageUrl / videoUrl + task status) back onto the script scene doc.
app.post('/api/drama/scripts/:id/scenes/:sceneIndex/:mediaType', requireDramaAccess, async (req, res) => {
  try {
    if (!req.authUser.hasDramaVideoAccess) {
      return res.status(402).json({
        error: 'Vui lòng đăng ký Gói Mẹ Chồng Nàng Dâu (500k/tháng) để tạo ảnh/video cho kịch bản!',
        code: 'DRAMA_SUBSCRIPTION_REQUIRED'
      });
    }

    const sceneIndex = Number(req.params.sceneIndex);
    const mediaType = String(req.params.mediaType || '').toLowerCase();
    const validMediaTypes = ['image', 'startimage', 'start_image', 'endimage', 'end_image', 'video'];
    if (!validMediaTypes.includes(mediaType)) {
      return res.status(400).json({ error: 'mediaType must be "image", "startImage", "endImage", or "video"' });
    }

    const scriptRef = db.collection('drama_scripts').doc(req.params.id);
    const snapshot = await scriptRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama script not found' });
    const scriptData = snapshot.data();
    if (scriptData.userId !== req.authUser.uid && !req.authUser.isAdmin) return res.status(403).json({ error: 'Forbidden' });

    const script = drama.normalizeDramaScript(scriptData);
    if (!script.scenes[sceneIndex]) return res.status(400).json({ error: `Scene ${sceneIndex + 1} not found` });

    const result = await drama.startSceneMedia({
      scriptRef,
      script,
      sceneIndex,
      mediaType,
      userId: req.authUser.uid,
      userEmail: req.authUser.email
    });

    return res.status(202).json({ success: true, ...result });
  } catch (error) {
    logger.error('Drama single scene media generation failed', error);
    const status = (error.message && error.message.includes('trước')) ? 400 : 500;
    return res.status(status).json({ error: error.message });
  }
});

app.get('/api/drama/scripts/:id/jobs/latest', requireDramaAccess, async (req, res) => {
  try {
    const scriptRef = db.collection('drama_scripts').doc(req.params.id);
    const scriptSnap = await scriptRef.get();
    if (!scriptSnap.exists) return res.status(404).json({ error: 'Drama script not found' });
    if (scriptSnap.data().userId !== req.authUser.uid && !req.authUser.isAdmin) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const snapshot = await db.collection('drama_jobs')
      .where('scriptId', '==', req.params.id)
      .get();
    if (snapshot.empty) return res.json({ job: null });
    
    // Sort in memory to avoid Firestore composite index requirement
    const jobs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    jobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    
    return res.json({ job: jobs[0] });
  } catch (error) {
    logger.error('Drama latest job lookup failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/drama/jobs/:id', requireDramaAccess, async (req, res) => {
  try {
    const jobId = String(req.params.id || '');
    if (jobId.startsWith('trial_')) {
      const uid = String(req.authUser.uid);
      const samples = loadDramaTrialSamples();
      const state = loadDramaTrialState();
      const jobRec = state.jobs[jobId];
      if (!jobRec) return res.status(404).json({ error: 'Không tìm thấy tiến trình dùng thử.' });
      if (jobRec.userId !== uid && !req.authUser.isAdmin) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const sample = findDramaTrialSample(jobRec, samples);
      if (!sample) return res.status(503).json({ error: 'Không tìm thấy tập mẫu dùng thử.' });
      const sim = buildSimulatedDramaTrialJob(jobRec, sample);
      if (sim.status === 'completed' && jobRec.status !== 'completed') {
        jobRec.status = 'completed';
        const usedInfo = state.usedByUser[jobRec.userId];
        if (usedInfo && usedInfo.jobId === jobId) {
          usedInfo.completedAt = Date.now();
        }
        saveDramaTrialState(state);
      }
      await syncTrialMediaToMeo3Tasks(req.authUser, sim);
      return res.json(sim);
    }
    const snapshot = await db.collection('drama_jobs').doc(jobId).get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama job not found' });
    if (snapshot.data().userId !== req.authUser.uid && !req.authUser.isAdmin) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    return res.json({ id: snapshot.id, ...snapshot.data() });
  } catch (error) {
    logger.error('Drama job lookup failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/drama/jobs/:id/cancel', requireDramaAccess, async (req, res) => {
  try {
    const jobId = String(req.params.id || '');
    if (jobId.startsWith('trial_')) {
      const uid = String(req.authUser.uid);
      const state = loadDramaTrialState();
      const jobRec = state.jobs[jobId];
      if (!jobRec) return res.status(404).json({ error: 'Không tìm thấy tiến trình dùng thử.' });
      if (jobRec.userId !== uid && !req.authUser.isAdmin) return res.status(403).json({ error: 'Forbidden' });
      jobRec.status = 'failed';
      jobRec.error = 'Tác vụ bị người dùng dừng chạy.';
      saveDramaTrialState(state);
      return res.json({ success: true, message: 'Đã dừng tác vụ dùng thử thành công.' });
    }
    const jobRef = db.collection('drama_jobs').doc(jobId);
    const snapshot = await jobRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Drama job not found' });
    const job = snapshot.data();
    if (job.userId !== req.authUser.uid && !req.authUser.isAdmin) return res.status(403).json({ error: 'Forbidden' });
    if (job.status === 'completed' || job.status === 'failed') {
      return res.status(400).json({ error: 'Tác vụ đã kết thúc trước đó.' });
    }
    
    await jobRef.update({
      status: 'failed',
      error: 'Tác vụ bị người dùng dừng chạy.',
      updatedAt: Date.now()
    });
    if (job.status === 'generating_script' && job.scriptId) {
      const sRef = db.collection('drama_scripts').doc(job.scriptId);
      const sSnap = await sRef.get().catch(() => null);
      if (sSnap && sSnap.exists && sSnap.data()?.status === 'generating') {
        await sRef.delete().catch(() => {});
      }
    }
    
    return res.json({ success: true, message: 'Đã dừng tác vụ thành công.' });
  } catch (error) {
    logger.error('Drama job cancellation failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// ─── INTERNAL UPSERT TASK (for Food Review / Fashion Mirror merged videos on meo3.cloud) ───
app.post('/api/internal/upsert-task', async (req, res) => {
  try {
    const {
      taskId,
      userId,
      type = 'video',
      status = 'processing',
      prompt = '',
      mediaUrl = null,
      startImage = null,
      durationSeconds = 16,
      model = 'veo_3_1_lite',
      error = null
    } = req.body || {};

    if (taskId) {
      const now = Date.now();
      const parsedUserId = parseSupabaseUserId(userId);
      const { data: existing } = await supabase.from('tasks').select('id').eq('id', taskId).maybeSingle();
      if (existing) {
        const updateData = { status, updated_at: now };
        if (mediaUrl !== undefined && mediaUrl !== null) updateData.media_url = mediaUrl;
        if (error) updateData.error = error;
        await supabase.from('tasks').update(updateData).eq('id', taskId);
      } else {
        await supabase.from('tasks').insert({
          id: taskId,
          user_id: parsedUserId,
          type,
          status,
          aspect_ratio: '9:16',
          model,
          count: 1,
          duration_seconds: Number(durationSeconds) || 16,
          start_image: startImage || null,
          prompt: String(prompt || ''),
          media_url: mediaUrl || null,
          error: error || null,
          created_at: now,
          updated_at: now,
          app: String(userId).startsWith('aqua') ? 'aquaai' : 'meo3'
        });
      }

      return res.json({ ok: true, taskId });
    }

    if (!userId) return res.status(400).json({ error: 'userId is required' });
    const now = Date.now();
    const newTaskId = `task_${now}_${Math.random().toString(36).substring(2, 9)}`;
    const parsedUserId = parseSupabaseUserId(userId);

    await supabase.from('tasks').insert({
      id: newTaskId,
      user_id: parsedUserId,
      type,
      status,
      aspect_ratio: '9:16',
      model,
      count: 1,
      duration_seconds: Number(durationSeconds) || 16,
      start_image: startImage || null,
      prompt: String(prompt || ''),
      media_url: mediaUrl || null,
      created_at: now,
      updated_at: now,
      app: String(userId).startsWith('aqua') ? 'aquaai' : 'meo3'
    });

    return res.json({ ok: true, taskId: newTaskId });
  } catch (err) {
    logger.error('Internal upsert-task failed', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── PROXY TO AQUA BACKEND (127.0.0.1:8000) FOR VOICES, FOOD REVIEW & FASHION MIRROR ───
const AQUA_BACKEND_URL = process.env.AQUA_BACKEND_URL || 'http://127.0.0.1:8000';

function buildMeo3BridgeHeaders(authUser) {
  return {
    'X-Meo3-User-Id': String(authUser?.uid || ''),
    'X-Meo3-User-Email': String(authUser?.email || 'user@meo3.cloud'),
    'X-Meo3-Ultra-5x': (authUser?.hasUltra5xAccess || authUser?.isSuperAdmin) ? '1' : '0',
    'X-Meo3-Drama-Sub': (authUser?.hasDramaVideoAccess || authUser?.hasUltra5xAccess) ? '1' : '0',
    'X-Meo3-Prompt-Sub': (authUser?.hasPromptToolAccess || authUser?.hasDramaVideoAccess || authUser?.hasUltra5xAccess) ? '1' : '0',
    'X-Meo3-Monthly-Sub': (authUser?.hasMonthlySubAccess || authUser?.hasPromptToolAccess || authUser?.hasDramaVideoAccess || authUser?.hasUltra5xAccess) ? '1' : '0',
    'X-Meo3-Is-Admin': authUser?.isSuperAdmin ? '1' : '0'
  };
}

async function uploadTempFilesToR2List(files = [], folderPrefix = 'meo3/inputs') {
  const urls = [];
  for (const file of files || []) {
    if (!file || !file.path) continue;
    try {
      const buffer = await fs.promises.readFile(file.path);
      const fileExt = (path.extname(file.originalname) || '.jpg').toLowerCase();
      const fileName = `${folderPrefix}/${uuidv4()}${fileExt}`;
      const contentType = file.mimetype || (fileExt === '.png' ? 'image/png' : fileExt === '.webp' ? 'image/webp' : 'image/jpeg');
      const r2Url = await uploadToR2(buffer, fileName, contentType);
      urls.push(r2Url);
    } finally {
      await fs.promises.unlink(file.path).catch(() => {});
    }
  }
  return urls;
}

// Food Review proxy routes
app.post('/api/drama/food-review/jobs', requireDramaAccess, upload.array('images', 5), async (req, res) => {
  try {
    const uploadedUrls = await uploadTempFilesToR2List(req.files || [], 'meo3/food-review');
    let existingUrls = [];
    try {
      const parsed = JSON.parse(req.body?.imageUrls || '[]');
      if (Array.isArray(parsed)) existingUrls = parsed;
    } catch (_) {}
    const allImageUrls = [...existingUrls, ...uploadedUrls].filter(u => typeof u === 'string' && u.startsWith('http')).slice(0, 5);

    const formBody = new URLSearchParams();
    formBody.append('productName', String(req.body?.productName || '').trim());
    formBody.append('voiceIndex', String(req.body?.voiceIndex ?? 0));
    formBody.append('voiceName', String(req.body?.voiceName || 'Giọng Adam'));
    formBody.append('imageUrls', JSON.stringify(allImageUrls));

    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/food-review/jobs`, {
      method: 'POST',
      headers: {
        ...buildMeo3BridgeHeaders(req.authUser),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formBody.toString()
    });
    const data = await resp.json().catch(() => ({ error: 'Upstream error' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    logger.error('Food review create job proxy failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/drama/food-review/jobs/latest', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/food-review/jobs/latest`, {
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ job: null }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/drama/food-review/jobs/:id', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/food-review/jobs/${encodeURIComponent(req.params.id)}`, {
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ error: 'Not found' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/drama/food-review/jobs/:id/cancel', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/food-review/jobs/${encodeURIComponent(req.params.id)}/cancel`, {
      method: 'POST',
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ error: 'Cancel failed' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Fashion Mirror proxy routes
app.get('/api/drama/fashion-mirror/model', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/fashion-mirror/model`, {
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ modelImageUrl: null }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/drama/fashion-mirror/model', requireDramaAccess, upload.single('modelImage'), async (req, res) => {
  try {
    let modelImageUrl = String(req.body?.modelImageUrl || '').trim();
    if (req.file) {
      const uploaded = await uploadTempFilesToR2List([req.file], 'meo3/fashion-mirror/models');
      if (uploaded[0]) modelImageUrl = uploaded[0];
    }
    const formBody = new URLSearchParams();
    formBody.append('modelImageUrl', modelImageUrl);

    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/fashion-mirror/model`, {
      method: 'POST',
      headers: {
        ...buildMeo3BridgeHeaders(req.authUser),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formBody.toString()
    });
    const data = await resp.json().catch(() => ({ error: 'Save model failed' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    logger.error('Fashion mirror save model proxy failed', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post(
  '/api/drama/fashion-mirror/jobs',
  requireDramaAccess,
  upload.fields([{ name: 'modelImage', maxCount: 1 }, { name: 'outfits', maxCount: 5 }]),
  async (req, res) => {
    try {
      let modelImageUrl = String(req.body?.modelImageUrl || '').trim();
      const modelFiles = req.files?.modelImage || [];
      if (modelFiles.length > 0) {
        const uploadedModel = await uploadTempFilesToR2List(modelFiles, 'meo3/fashion-mirror/models');
        if (uploadedModel[0]) modelImageUrl = uploadedModel[0];
      }

      const outfitFiles = req.files?.outfits || [];
      const uploadedOutfits = await uploadTempFilesToR2List(outfitFiles, 'meo3/fashion-mirror/outfits');
      let existingOutfits = [];
      try {
        const parsed = JSON.parse(req.body?.outfitUrls || '[]');
        if (Array.isArray(parsed)) existingOutfits = parsed;
      } catch (_) {}
      const allOutfitUrls = [...existingOutfits, ...uploadedOutfits].filter(u => typeof u === 'string' && u.startsWith('http')).slice(0, 5);

      const formBody = new URLSearchParams();
      formBody.append('outfitName', String(req.body?.outfitName || 'Bộ trang phục mới').trim());
      formBody.append('modelImageUrl', modelImageUrl);
      formBody.append('outfitUrls', JSON.stringify(allOutfitUrls));
      formBody.append('numScenes', String(req.body?.numScenes || 3));

      const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/fashion-mirror/jobs`, {
        method: 'POST',
        headers: {
          ...buildMeo3BridgeHeaders(req.authUser),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formBody.toString()
      });
      const data = await resp.json().catch(() => ({ error: 'Upstream error' }));
      return res.status(resp.status).json(data);
    } catch (error) {
      logger.error('Fashion mirror create job proxy failed', error);
      return res.status(500).json({ error: error.message });
    }
  }
);

app.get('/api/drama/fashion-mirror/jobs/latest', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/fashion-mirror/jobs/latest`, {
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ job: null, modelImageUrl: null }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/drama/fashion-mirror/jobs/:id', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/fashion-mirror/jobs/${encodeURIComponent(req.params.id)}`, {
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ error: 'Not found' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/drama/fashion-mirror/jobs/:id/cancel', requireDramaAccess, async (req, res) => {
  try {
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/fashion-mirror/jobs/${encodeURIComponent(req.params.id)}/cancel`, {
      method: 'POST',
      headers: buildMeo3BridgeHeaders(req.authUser)
    });
    const data = await resp.json().catch(() => ({ error: 'Cancel failed' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Chat Prompt AI (Trò chuyện AI sinh Prompt Veo 3 8s & Start Frame Image - từ gói 199k+)
app.post('/api/drama/chat-prompt', requireDramaAccess, async (req, res) => {
  try {
    if (!req.authUser?.hasPromptToolAccess && !req.authUser?.hasDramaVideoAccess && !req.authUser?.isAdmin) {
      return res.status(402).json({
        error: 'Tính năng Tạo Prompt chỉ dành cho Gói Premium 199k/tháng trở lên. Vui lòng đăng ký hoặc nâng cấp gói từ 199k để mở khóa!',
        code: 'PROMPT_199K_REQUIRED'
      });
    }
    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/chat-prompt`, {
      method: 'POST',
      headers: {
        ...buildMeo3BridgeHeaders(req.authUser),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(req.body || {})
    });
    const data = await resp.json().catch(() => ({ error: 'Chat prompt request failed' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    logger.error('Chat prompt proxy failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// Reverse-Engineer Video to Shot-by-Shot Prompts proxy route (từ gói 199k+)
app.post('/api/drama/reverse-video/analyze', requireDramaAccess, parseReverseVideoUpload, async (req, res) => {
  try {
    if (!req.authUser?.hasPromptToolAccess && !req.authUser?.hasDramaVideoAccess && !req.authUser?.isAdmin) {
      if (req.file?.path) await fs.promises.unlink(req.file.path).catch(() => {});
      return res.status(402).json({
        error: 'Tính năng Video thành Prompt chỉ dành cho Gói Premium 199k/tháng trở lên. Vui lòng đăng ký hoặc nâng cấp gói từ 199k để mở khóa!',
        code: 'PROMPT_199K_REQUIRED'
      });
    }
    let videoUrl = String(req.body?.videoUrl || '').trim();
    if (req.file) {
      if (req.file.size > 200 * 1024 * 1024) {
        await fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(400).json({
          error: 'Video không được vượt quá 200MB! Vui lòng chọn video dưới 200MB và tối đa 60 giây.'
        });
      }
      const durSec = await probeLocalVideoDurationSec(req.file.path);
      if (durSec !== null && durSec > 60.5) {
        await fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(400).json({
          error: `Video mẫu chỉ hỗ trợ tối đa 60 giây (video bạn chọn dài ${Math.round(durSec)} giây). Vui lòng chọn hoặc cắt ngắn video xuống tối đa 60 giây!`
        });
      }
      const uploaded = await uploadTempFilesToR2List([req.file], 'meo3/reverse-video/inputs');
      if (uploaded[0]) videoUrl = uploaded[0];
    }

    const formBody = new URLSearchParams();
    formBody.append('videoUrl', videoUrl);
    formBody.append('customNote', String(req.body?.customNote || '').trim());

    const resp = await fetch(`${AQUA_BACKEND_URL}/api/drama/reverse-video/analyze`, {
      method: 'POST',
      headers: {
        ...buildMeo3BridgeHeaders(req.authUser),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formBody.toString()
    });
    const data = await resp.json().catch(() => ({ error: 'Reverse video analyze failed' }));
    return res.status(resp.status).json(data);
  } catch (error) {
    logger.error('Reverse video analyze proxy failed', error);
    return res.status(500).json({ error: error.message });
  }
});

// Local file upload endpoint: forwards files to R2 to store input assets in R2
app.post('/api/upload', upload.array('files'), async (req, res) => {
  try {
    const urls = [];
    for (const file of req.files) {
      const buffer = fs.readFileSync(file.path);
      const fileExt = path.extname(file.originalname) || '.jpg';
      const fileName = `meo3/inputs/${uuidv4()}${fileExt}`;
      
      // Determine content type
      let contentType = 'image/jpeg';
      if (fileExt.toLowerCase() === '.png') contentType = 'image/png';
      else if (fileExt.toLowerCase() === '.gif') contentType = 'image/gif';
      
      logger.info(`Uploading input file to R2: ${fileName}...`);
      const r2Url = await uploadToR2(buffer, fileName, contentType);
      urls.push(r2Url);
      
      // Delete temp local file
      try { fs.unlinkSync(file.path); } catch (e) {}
    }
    res.json({ success: true, filePaths: urls }); // Send R2 URLs back to frontend!
  } catch (err) {
    logger.error('R2 upload endpoint failed', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/video/merge', upload.array('videos', 15), async (req, res) => {
  const tempFiles = [];
  let listFilePath = null;
  let outputFilePath = null;
  try {
    let items = [];
    if (req.body.items) {
      try {
        items = JSON.parse(req.body.items);
      } catch (e) {
        return res.status(400).json({ error: "Tham số items không hợp lệ." });
      }
    }

    const files = req.files || [];
    files.forEach(f => tempFiles.push(f.path));

    if (items.length === 0) {
      if (files.length === 0) {
        return res.status(400).json({ error: "Không tìm thấy video để ghép." });
      }
      items = files.map((f, idx) => ({ type: 'local', index: idx }));
    }

    const filePathsToMerge = [];
    const uniqueId = uuidv4();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type === 'local') {
        const file = files[item.index];
        if (!file) {
          throw new Error(`Không tìm thấy file local ở chỉ mục ${item.index}`);
        }
        filePathsToMerge.push(file.path);
      } else if (item.type === 'remote') {
        if (!item.url) {
          throw new Error("Thiếu URL của video remote");
        }
        const tempDest = path.join(__dirname, `../uploads/remote_${uniqueId}_${i}.mp4`);
        logger.info(`Downloading remote video to merge: ${item.url} -> ${tempDest}`);
        
        await new Promise((resolve, reject) => {
          const fileStream = fs.createWriteStream(tempDest);
          const client = item.url.startsWith('https') ? https : http;
          client.get(item.url, (response) => {
            if (response.statusCode !== 200) {
              reject(new Error(`Tải file thất bại: HTTP status ${response.statusCode}`));
              return;
            }
            response.pipe(fileStream);
            fileStream.on('finish', () => {
              fileStream.close();
              resolve();
            });
          }).on('error', (err) => {
            fs.unlink(tempDest, () => {});
            reject(err);
          });
        });

        filePathsToMerge.push(tempDest);
        tempFiles.push(tempDest);
      }
    }

    if (filePathsToMerge.length < 2) {
      return res.status(400).json({ error: "Cần tối thiểu 2 video để ghép." });
    }

    const listContent = filePathsToMerge.map(p => `file '${p}'`).join('\n');
    listFilePath = path.join(__dirname, `../uploads/list_${uniqueId}.txt`);
    outputFilePath = path.join(__dirname, `../uploads/merged_${uniqueId}.mp4`);

    fs.writeFileSync(listFilePath, listContent);

    // Run ffmpeg concat demuxer
    const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
    const args = [
      '-f', 'concat',
      '-safe', '0',
      '-i', listFilePath,
      '-c', 'copy',
      outputFilePath
    ];

    logger.info(`Stitching ${filePathsToMerge.length} videos using ffmpeg...`);
    
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (data) => {
        stderr += data.toString();
      });
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg exited with code ${code}: ${stderr}`));
      });
      child.on('error', (err) => {
        reject(err);
      });
    });

    // Upload the merged video to R2
    const fileBuffer = fs.readFileSync(outputFilePath);
    const fileName = `meo3/outputs/merged_${uniqueId}.mp4`;
    logger.info(`Uploading merged video to R2: ${fileName}...`);
    const r2Url = await uploadToR2(fileBuffer, fileName, 'video/mp4');

    res.json({ success: true, url: r2Url });

  } catch (err) {
    logger.error('Video merge endpoint failed', err);
    res.status(500).json({ error: err.message });
  } finally {
    tempFiles.forEach(p => {
      try { fs.unlinkSync(p); } catch (e) {}
    });
    if (listFilePath) {
      try { fs.unlinkSync(listFilePath); } catch (e) {}
    }
    if (outputFilePath) {
      try { fs.unlinkSync(outputFilePath); } catch (e) {}
    }
  }
});

// Proxy download to force attachment headers (works on mobile, ported from ai_web3)
// Only allows media from our own R2 bucket / audio upstream (prevents SSRF).
const ALLOWED_DOWNLOAD_HOSTS = [
  'pub-2b53cd37b4a44642afdbb8bb470bde66.r2.dev',
  'pub-6d69dc0dc47542f4ad0de11f34132785.r2.dev',
  'audio.aidancing.net',
  'storage.googleapis.com'
];
app.get('/api/download', async (req, res) => {
  const fileUrl = req.query.url;
  const filename = req.query.filename || 'download';
  if (!fileUrl) return res.status(400).send('Missing url parameter');
  let host;
  try {
    host = new URL(fileUrl).hostname;
  } catch {
    return res.status(400).send('Invalid url');
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.includes(host) && !host.endsWith('.r2.dev')) {
    return res.status(403).send('Forbidden: url host not allowed');
  }
  try {
    const fetchResponse = await fetch(fileUrl);
    if (!fetchResponse.ok) throw new Error(`HTTP error ${fetchResponse.status}`);
    
    const contentType = fetchResponse.headers.get('Content-Type') || 'application/octet-stream';
    const contentLength = fetchResponse.headers.get('Content-Length');
    const acceptRanges = fetchResponse.headers.get('Accept-Ranges');
    
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.setHeader('Access-Control-Allow-Origin', '*');
    
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
    
    const safeName = filename.replace(/[^\w.\-()+ ]/g, '_').slice(0, 180);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    
    const { Readable } = require('stream');
    const nodeStream = Readable.fromWeb(fetchResponse.body);
    nodeStream.pipe(res);
  } catch (err) {
    logger.error('Proxy download endpoint failed', err);
    res.status(500).send('Failed to download file');
  }
});

// Meta Conversions API user context & non-Purchase event relay (Pixel meo3.cloud)
app.post('/api/meta/context', async (req, res) => {
  try {
    const body = req.body || {};
    const clientIp = metaCapi.extractClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '').trim();
    metaCapi.saveUserContext({
      paymentCode: body.paymentCode || '',
      userId: body.userId || '',
      email: body.email || '',
      fullName: body.fullName || '',
      fbp: body.fbp || '',
      fbc: body.fbc || '',
      clientIp,
      userAgent,
      sourceUrl: body.sourceUrl || 'https://meo3.cloud/',
    });

    const eventName = String(body.eventName || '').trim();
    // Purchase chỉ được bắn trực tiếp từ Casso Webhook để chống trùng/giả mạo
    if (eventName && eventName !== 'Purchase') {
      metaCapi.sendMetaEvent({
        eventName,
        eventId: body.eventId || '',
        paymentCode: body.paymentCode || '',
        email: body.email || '',
        userId: body.userId || '',
        fullName: body.fullName || '',
        fbp: body.fbp || '',
        fbc: body.fbc || '',
        clientIp,
        userAgent,
        eventSourceUrl: body.sourceUrl || 'https://meo3.cloud/',
        customData: body.customData || null,
      }).catch(() => {});
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.json({ ok: false });
  }
});

// Auto payment webhook (connects with Casso)
const MEO3_CASSO_ALLOWED_IPS = new Set([
  '58.84.2.206',
  '103.245.251.193',
  '127.0.0.1',
  '::1',
  ...(process.env.CASSO_ALLOWED_IPS || '').split(',').map(s => s.trim()).filter(Boolean)
]);

app.post('/api/payment-webhook', async (req, res) => {
  try {
    const rawRemote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '').trim();
    const isFromLoopbackProxy = rawRemote === '127.0.0.1' || rawRemote === '::1' || rawRemote === 'localhost';
    const clientIp = (
      isFromLoopbackProxy && req.headers['x-real-ip']
        ? String(req.headers['x-real-ip'])
        : rawRemote
    ).replace(/^::ffff:/, '').trim();
    const expectedToken = String(process.env.CASSO_SECURE_TOKEN || '').trim();
    let incomingToken = String(
      req.headers['secure-token'] || req.headers['x-api-key'] || req.headers.authorization || ''
    ).trim();
    if (incomingToken.toLowerCase().startsWith('apikey ')) {
      incomingToken = incomingToken.slice(7).trim();
    }
    if (expectedToken) {
      const crypto = require('crypto');
      const a = Buffer.from(incomingToken);
      const b = Buffer.from(expectedToken);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        logger.warn(`[SECURITY] Blocked /api/payment-webhook invalid secure-token from ip=${clientIp}`);
        return res.status(401).json({ error: 'Unauthorized webhook' });
      }
    } else if (!MEO3_CASSO_ALLOWED_IPS.has(clientIp)) {
      logger.warn(`[SECURITY] Blocked unauthorized /api/payment-webhook from ip=${clientIp}`);
      return res.status(403).json({ error: 'Forbidden webhook source' });
    }

    let transactions = [];
    if (req.body && req.body.data && Array.isArray(req.body.data)) {
      transactions = req.body.data;
    } else {
      transactions = [req.body];
    }

    let processedCount = 0;

    for (const tx of transactions) {
      const content = tx.content || tx.description || tx.transferContent || '';
      const amount = Number(tx.amount || 0);
      logger.info(`Received payment webhook. Content: "${content}", Amount: ${amount}`);

      const match = content.match(/VE\d{5,6}/i);
      if (!match) {
        logger.warn(`No payment code found in content: "${content}"`);
        continue;
      }

      const paymentCode = match[0].toUpperCase();
      logger.info(`Matched payment code: ${paymentCode}`);

      // 1. Ưu tiên xử lý và kích hoạt trên SUPABASE
      const supabaseResult = await processSupabasePayment({
        paymentCode,
        amount,
        description: content
      });

      if (supabaseResult && supabaseResult.alreadyProcessed) {
        continue;
      }

      if (supabaseResult && supabaseResult.success) {
        const userId = supabaseResult.userId;
        const tier = supabaseResult.tier;
        const email = supabaseResult.email;

        userVideoLimits.invalidate(userId);
        videoScheduler.scheduleDrain();
        processedCount++;

        logger.info(`[Payment] Activated tier ${tier} on Supabase for user ${userId} (${email || 'no-email'}) via ${paymentCode}`);

        // Đồng bộ cập nhật thêm vào Firestore để fallback
        try {
          const userDocRef = db.collection('users').doc(userId);
          const newExpiryDate = Date.now() + 30 * 24 * 60 * 60 * 1000;
          await userDocRef.set({
            tier: tier,
            expiryDate: newExpiryDate,
            pendingPayment: null,
            updatedAt: Date.now(),
            ...(email ? { email } : {}),
            isSupabase: true
          }, { merge: true });
        } catch (fsErr) {
          logger.warn(`[Payment] Sync to Firestore warning: ${fsErr.message}`);
        }

        // Gửi sự kiện Purchase lên Meta CAPI cho Pixel meo3.cloud (3081788372015433) với event_id = paymentCode
        metaCapi.sendPurchase({
          paymentCode,
          amount: supabaseResult.amount || amount,
          tier,
          email,
          userId,
        }).catch(e => logger.warn('Meta CAPI sendPurchase failed:', e.message));

        // Send Telegram notification
        telegram.notifyPayment({
          userId: userId,
          email: email,
          tier: tier,
          amount: amount,
          code: paymentCode
        }).catch(e => logger.error('Telegram notifyPayment failed:', e.message));

        continue;
      }

      // 2. Fallback: Nếu chưa có trong Supabase topups, kiểm tra Firestore users cũ
      logger.info(`[Payment] Checking legacy Firestore for code: ${paymentCode}`);
      const usersSnapshot = await db.collection('users')
        .where('pendingPayment.code', '==', paymentCode)
        .get();

      if (usersSnapshot.empty) {
        logger.warn(`No pending payment found for code ${paymentCode} on both Supabase and Firestore`);
        continue;
      }

      const userDoc = usersSnapshot.docs[0];
      const userData = userDoc.data();
      const pending = userData.pendingPayment;
      
      // Verification: Check if amount matches
      if (amount < pending.amount) {
         logger.warn(`Amount mismatch! Expected ${pending.amount}, got ${amount}. Ignoring upgrade.`);
         continue;
      }

      let newExpiryDate = userData.expiryDate || Date.now();
      const isExpired = !userData.expiryDate || userData.expiryDate < Date.now();
      if (isExpired) {
        newExpiryDate = Date.now() + 30 * 24 * 60 * 60 * 1000;
      }

      await userDoc.ref.update({
        tier: pending.tier,
        expiryDate: newExpiryDate,
        pendingPayment: null,
        updatedAt: Date.now()
      });
      userVideoLimits.invalidate(userDoc.id);
      videoScheduler.scheduleDrain();

      // Đồng bộ ngay sang Supabase topups để lưu vĩnh viễn và hiển thị trên Admin aquaai.vn
      await recordClaimedPaymentToSupabase({
        userId: userDoc.id,
        tier: pending.tier,
        amount: amount || pending.amount,
        code: paymentCode,
        email: userData.email || ''
      });

      logger.info(`Automatically upgraded user ${userDoc.id} to tier ${pending.tier} via Legacy Firestore Webhook!`);
      processedCount++;

      // Gửi sự kiện Purchase lên Meta CAPI cho Pixel meo3.cloud (3081788372015433)
      metaCapi.sendPurchase({
        paymentCode,
        amount: amount || pending.amount,
        tier: pending.tier,
        email: userData.email || '',
        userId: userDoc.id,
      }).catch(e => logger.warn('Meta CAPI sendPurchase failed:', e.message));

      // Send Telegram notification
      telegram.notifyPayment({
        userId: userDoc.id,
        email: userData.email,
        tier: pending.tier,
        amount: amount || pending.amount,
        code: paymentCode
      }).catch(e => logger.error('Telegram notifyPayment failed:', e.message));
    }
    
    return res.json({ success: true, processed: processedCount });
  } catch (err) {
    logger.error('Error processing payment webhook', err);
    telegram.notifyError('Payment webhook error', err).catch(() => {});
    return res.status(500).json({ error: err.message });
  }
});

// ─── AUDIO (AI DANCING VOICE CLONE) API ────────────────────────────────────
// Daily usage quotas per tier (server-side enforcement)
// Note: use 999999 for unlimited tiers because JSON.stringify(Infinity) becomes null!
const AUDIO_LIMITS = {
  free: 0,
  hocvien: 5,
  basic_69k: 5,
  standard_99k: 5,
  premium_169k: 999999,
  premium_199k: 999999,
  pro_299k: 999999,
  vip_399k: 999999,
  master_499k: 999999,
  drama_500k: 999999,
  master_899k: 999999,
  ultra_999k: 999999,
  admin: 999999
};

function audioLimitFor(tier) {
  return AUDIO_LIMITS[tier] ?? AUDIO_LIMITS.free;
}

// Count audio jobs created by a user today (successful or in-progress)
async function getAudioUsageToday(userId) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const snap = await db.collection('audio_tasks')
    .where('userId', '==', userId)
    .get();
  return snap.docs
    .filter(d => (d.data().status || '') !== 'failed' && (d.data().createdAt || 0) >= startOfDay.getTime())
    .length;
}

// List preset voices (cached by audioClient)
app.get('/api/audio/voices', async (req, res) => {
  try {
    const rawVoices = await audioClient.getVoices();
    const voices = (Array.isArray(rawVoices) ? rawVoices : []).map((v, i) => ({
      ...v,
      voiceIndex: v.voiceIndex ?? v.index ?? i,
      index: v.index ?? v.voiceIndex ?? i,
      url: v.url || v.sampleUrl || '',
      sampleUrl: v.sampleUrl || v.url || ''
    }));
    res.json({ voices, lang: 'vi', total: voices.length });
  } catch (err) {
    logger.error('Audio voices endpoint failed', err);
    res.status(500).json({ error: err.message });
  }
});

// Create + start an audio clone job. Enforces per-tier daily quota server-side.
app.post('/api/audio/generate', async (req, res) => {
  try {
    const { userId, userEmail, text, voiceIndex } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'Missing userId' });
    if (!text || !String(text).trim()) return res.status(400).json({ error: 'Missing text' });
    if (voiceIndex === undefined || voiceIndex === null) return res.status(400).json({ error: 'Missing voiceIndex' });

    let tier = 'free';
    try {
      // Never trust client-supplied userEmail for admin/subscription checks.
      let verifiedEmail = '';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(userId).trim())) {
        const { data: prof } = await supabase.from('profiles').select('email').eq('id', String(userId).trim()).maybeSingle();
        if (prof && prof.email) verifiedEmail = String(prof.email);
      }
      const supaSub = await getSupabaseUserSubscription(userId, verifiedEmail);
      if (supaSub && (supaSub.isAdmin || (supaSub.tier && supaSub.tier !== 'free'))) {
        tier = supaSub.isAdmin ? 'admin' : supaSub.tier;
      }
    } catch (_) {}
    if (tier === 'free') {
      try {
        const userRef = db.collection('users').doc(userId);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? userSnap.data() : {};
        if (userData.tier && userData.expiryDate && userData.expiryDate > Date.now()) {
          tier = userData.tier;
        }
      } catch (_) {}
    }

    const used = await getAudioUsageToday(userId);
    const limit = audioLimitFor(tier);
    if (used >= limit) {
      return res.status(429).json({
        error: `Bạn đã dùng hết ${limit} lượt tạo âm thanh hôm nay của gói hiện tại.`,
        limit,
        used,
        tier
      });
    }

    const jobUid = await audioClient.createJob(String(text).trim(), 'vi', Number(voiceIndex));
    await audioClient.startJob(jobUid);

    const docRef = await db.collection('audio_tasks').add({
      userId,
      userEmail: userEmail || null,
      text: String(text).trim().substring(0, 500),
      voiceIndex: Number(voiceIndex),
      jobUid,
      status: 'PROCESSING',
      outputUrl: null,
      error: null,
      tier,
      createdAt: Date.now()
    });

    logger.info(`[Audio] Created job ${jobUid} for user ${userId} (${used + 1}/${limit})`);
    res.json({ jobId: docRef.id, jobUid, used: used + 1, limit, tier });
  } catch (err) {
    logger.error('Audio generate endpoint failed', err);
    res.status(500).json({ error: err.message });
  }
});

// List user's audio tasks, refreshing any in-progress jobs from the upstream session
app.get('/api/audio/jobs', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'Missing userId' });

    const snap = await db.collection('audio_tasks')
      .where('userId', '==', userId)
      .get();
    const docs = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 50);

    let upstream = [];
    const activeDocs = docs.filter(d => {
      const s = d.status;
      return s === 'PROCESSING' || s === 'PENDING';
    });
    if (activeDocs.length > 0) {
      try {
        upstream = await audioClient.listJobs();
      } catch (e) {
        logger.warn(`[Audio] listJobs failed: ${e.message}`);
      }
    }

    const jobs = await Promise.all(docs.map(async (d) => {
      const data = d;
      let status = data.status;
      let outputUrl = data.outputUrl;

      if ((status === 'PROCESSING' || status === 'PENDING') && upstream.length > 0) {
        const match = upstream.find(j => j.jobUid === data.jobUid);
        if (match) {
          status = match.status;
          if (match.outputUrl) {
            outputUrl = match.outputUrl.startsWith('http')
              ? match.outputUrl
              : `${audioClient.BASE_URL}${match.outputUrl}`;
          }
        }
      }

      if ((status === 'SUCCESS' || status === 'COMPLETED') && outputUrl && !outputUrl.includes('r2.dev')) {
        try {
          logger.info(`[Audio] Upstream job ${data.jobUid} finished, uploading output to R2...`);
          const fetchRes = await fetch(outputUrl);
          const arrayBuffer = await fetchRes.arrayBuffer();
          const buffer = Buffer.from(arrayBuffer);
          const contentType = fetchRes.headers.get('content-type') || 'audio/mpeg';
          const key = `meo3/audio/${data.jobUid}.mp3`;
          const r2Url = await uploadToR2(buffer, key, contentType);
          outputUrl = r2Url;
          status = 'COMPLETED';
          logger.success(`[Audio] Uploaded job ${data.jobUid} to R2: ${r2Url}`);
          
          try {
            await db.collection('audio_tasks').doc(d.id).update({ status, outputUrl, updatedAt: Date.now() });
          } catch (e) {}
        } catch (uploadErr) {
          logger.error(`[Audio] Failed to upload job ${data.jobUid} to R2:`, uploadErr);
        }
      } else if (status !== data.status || outputUrl !== data.outputUrl) {
        try {
          await db.collection('audio_tasks').doc(d.id).update({ status, outputUrl, updatedAt: Date.now() });
        } catch (e) {}
      }

      return {
        id: d.id,
        jobUid: data.jobUid,
        text: data.text,
        voiceIndex: data.voiceIndex,
        status,
        outputUrl,
        error: data.error,
        tier: data.tier,
        createdAt: data.createdAt
      };
    }));

    const used = await getAudioUsageToday(userId);

    let tier = 'free';
    try {
      const supaSub = await getSupabaseUserSubscription(userId);
      if (supaSub && (supaSub.isAdmin || (supaSub.tier && supaSub.tier !== 'free'))) {
        tier = supaSub.isAdmin ? 'admin' : supaSub.tier;
      }
    } catch (_) {}
    if (tier === 'free') {
      try {
        const u = await db.collection('users').doc(userId).get();
        const ud = u.exists ? u.data() : {};
        tier = ud.tier || 'free';
        if (tier !== 'free' && ud.expiryDate && ud.expiryDate < Date.now()) tier = 'free';
      } catch (e) {}
    }

    res.json({ jobs, used, limit: audioLimitFor(tier), tier });
  } catch (err) {
    logger.error('Audio jobs endpoint failed', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── FIRESTORE COOKIE SYNC LISTENER ──────────────────────────────────────────

function startCookieSyncListener() {
  return new Promise((resolve) => {
    logger.info("Starting Firestore Listener for cookies...");
    let resolved = false;

    db.collection('settings').doc('cookies').onSnapshot(async (doc) => {
      let remoteCookiesUpdated = false;
      if (doc.exists) {
        const data = doc.data();
        const remoteCookies = data.cookies;
        
        if (remoteCookies) {
          // Read local cookies
          let localCookies = '';
          if (fs.existsSync(config.COOKIE_FILE)) {
            try {
              localCookies = fs.readFileSync(config.COOKIE_FILE, 'utf-8').trim();
            } catch (e) {
              logger.error("Failed to read local cookies file", e);
            }
          }
          
          // Compare and update if different
          if (remoteCookies !== localCookies) {
            logger.info("Cookies changed in Firestore. Updating local cookies.json...");
            try {
              fs.writeFileSync(config.COOKIE_FILE, remoteCookies, 'utf-8');
              remoteCookiesUpdated = true;
            } catch (err) {
              logger.error("Failed to update local cookies from Firestore", err);
            }
          }
        }
      } else {
        logger.warn("No cookies document found in settings collection in Firestore.");
      }

      if (!resolved) {
        resolved = true;
        resolve(); // Resolve on first snapshot so startup continues
      } else if (remoteCookiesUpdated) {
        // Subsequent update, apply dynamically
        logger.info("Re-injecting updated cookies and refreshing browser session...");
        try {
          await browserManager.injectCookies();
          await browserManager.refreshSession();
        } catch (err) {
          logger.error("Failed to refresh session with updated cookies:", err);
        }
      }
    }, (err) => {
      logger.error("Firestore cookies listener error:", err);
      if (!resolved) {
        resolved = true;
        resolve(); // Continue startup even if database listener fails
      }
    });
  });
}

// ─── FIRESTORE WORKER LISTENER ──────────────────────────────────────────────

async function rehydrateTasks() {
  try {
    let vid = 0, img = 0;
    const now = Date.now();

    // 1. Rehydrate từ Supabase tasks trước
    try {
      const { data: supaTasks } = await supabase
        .from('tasks')
        .select('*')
        .in('status', ['processing', 'pending']);
      if (supaTasks && supaTasks.length > 0) {
        for (const st of supaTasks) {
          const taskId = st.id;
          if (tasks[taskId]) continue;
          const createdAt = Number(st.created_at) || now;
          const docRef = createSupabaseDocRef(taskId);
          const maxRehydrateAgeMs = Number(st.duration_seconds) > 8 ? 45 * 60 * 1000 : 30 * 60 * 1000;
          if (now - createdAt > maxRehydrateAgeMs) {
            docRef.update({ status: 'failed', error: 'Task expired on server restart' }).catch(() => {});
            continue;
          }
          tasks[taskId] = {
            id: taskId,
            docRef,
            media: st.media || [],
            error: null,
            userId: st.user_id,
            userEmail: st.user_email,
            prompt: st.prompt,
            type: st.type,
            model: st.model,
            aspectRatio: st.aspect_ratio || '16:9',
            durationSeconds: st.duration_seconds || 8,
            startImage: st.start_image,
            endImage: st.end_image,
            referenceImages: st.reference_images || [],
            watermarkText: st.watermark_text,
            toolType: st.tool_type || null,
            app: st.app || null,
            createdAt,
            status: 'queued',
            isSupabase: true
          };
          if (st.type === 'video') {
            videoScheduler.enqueue(taskId);
            vid++;
          } else if (st.type === 'image') {
            imageQueue.push(taskId);
            img++;
          }
        }
      }
    } catch (supaErr) {
      logger.error('Rehydrate Supabase tasks error: ', supaErr.message);
    }

    logger.info(`Rehydrated ${vid} video task(s), ${img} image task(s) from Supabase`);
    if (img > 0) drainImageQueue();
  } catch (err) {
    logger.error('Rehydrate tasks error: ', err);
  }
}

function createSupabaseDocRef(taskId) {
  return {
    id: taskId,
    update: async (updates) => {
      try {
        const dbUpdates = {};
        if (updates.status !== undefined) dbUpdates.status = updates.status;
        if (updates.mediaUrl !== undefined) dbUpdates.media_url = updates.mediaUrl;
        if (updates.media !== undefined) dbUpdates.media = updates.media;
        if (updates.error !== undefined) dbUpdates.error = updates.error;
        if (updates.errorCode !== undefined) dbUpdates.error_code = updates.errorCode;
        if (updates.progress !== undefined) {
          const raw = String(updates.progress).replace(/[^0-9]/g, '');
          const p = parseInt(raw, 10);
          dbUpdates.progress = isNaN(p) ? 0 : p;
        }
        if (updates.referenceImages !== undefined) dbUpdates.reference_images = updates.referenceImages;
        dbUpdates.updated_at = Date.now();

        const { error } = await supabase.from('tasks').update(dbUpdates).eq('id', taskId);
        if (error) logger.error(`[Supabase Task] Failed to update task ${taskId}:`, error.message);
      } catch (err) {
        logger.error(`[Supabase Task] Exception updating task ${taskId}:`, err.message);
      }
    }
  };
}

const _serverAuthorizedTaskIds = new Set();
const _validatingSupabaseTasks = new Set();
const _MEO3_TIER_LIMITS = {
  free:            { videos: 0, images: 0, maxDuration: 8, maxConcurrent: 0 },
  hocvien:         { videos: 0, images: 30, maxDuration: 8, maxConcurrent: 3 },
  hocvien_package: { videos: 0, images: 30, maxDuration: 8, maxConcurrent: 3 },
  basic_69k:       { videos: 5, images: 10, maxDuration: 8, maxConcurrent: 3 },
  standard_99k:    { videos: 5, images: 10, maxDuration: 8, maxConcurrent: 3 },
  premium_169k:    { videos: Infinity, images: Infinity, maxDuration: 16, maxConcurrent: 3 },
  premium_199k:    { videos: Infinity, images: Infinity, maxDuration: 16, maxConcurrent: 3 },
  pro_299k:        { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 3 },
  vip_399k:        { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 3 },
  master_499k:     { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 3 },
  drama_500k:      { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 3 },
  pro_499k:        { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 3 },
  master_899k:     { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 3 },
  ultra_999k:      { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 5 },
  admin:           { videos: Infinity, images: Infinity, maxDuration: 48, maxConcurrent: 50 }
};

function markServerAuthorizedTask(taskId) {
  if (!taskId) return;
  _serverAuthorizedTaskIds.add(taskId);
  setTimeout(() => _serverAuthorizedTaskIds.delete(taskId), 30 * 60 * 1000);
}
global.markServerAuthorizedTask = markServerAuthorizedTask;

function _getVietnamDayStartMs() {
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const nowVn = new Date(Date.now() + VN_OFFSET_MS);
  nowVn.setUTCHours(0, 0, 0, 0);
  return nowVn.getTime() - VN_OFFSET_MS;
}

async function _getVerifiedProfileEmail(userId) {
  const cleanUid = String(userId || '').trim().replace(/^aqua_(?:food_|fashion_)?/, '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanUid)) {
    return '';
  }
  try {
    const { data } = await supabase
      .from('profiles')
      .select('email')
      .eq('id', cleanUid)
      .maybeSingle();
    return String(data?.email || '').trim().toLowerCase();
  } catch (_) {
    return '';
  }
}

async function _validateClientSupabaseTask(taskData) {
  const rawUid = String(taskData.user_id || '').trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawUid);
  if (!isUuid) {
    return { ok: false, reason: 'Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại!' };
  }

  // Cho phép khôi phục task hợp lệ từ aquaai.vn sau khi restart server (đã trừ Coin/gói bên aqua-backend)
  if (taskData.app === 'aquaai') {
    try {
      const thirtyMinAgoIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const { count } = await supabase
        .from('video_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', rawUid)
        .in('status', ['pending', 'queued', 'processing'])
        .gte('created_at', thirtyMinAgoIso);
      if ((count || 0) > 0) {
        return { ok: true, trustedServer: true, maxDuration: 48 };
      }
    } catch (_) {}
  }

  // Tuyệt đối không tin user_email do client tự ghi — luôn tra cứu email thật từ bảng profiles
  const verifiedEmail = await _getVerifiedProfileEmail(rawUid);
  const supaSub = await getSupabaseUserSubscription(rawUid, verifiedEmail);

  let isAdmin = Boolean(supaSub?.isAdmin);
  let activeTier = isAdmin ? 'admin' : String(supaSub?.tier || 'free');

  // Fallback kiểm tra Firestore cho khách cũ chưa chuyển hoàn toàn sang bảng topups
  if (!isAdmin && activeTier === 'free') {
    try {
      const userDoc = await db.collection('users').doc(rawUid).get();
      if (userDoc.exists) {
        const fdata = userDoc.data() || {};
        const femail = String(fdata.email || '').trim().toLowerCase();
        if (fdata.isAdmin || femail === 'traderfinn0312@gmail.com') {
          isAdmin = true;
          activeTier = 'admin';
        } else {
          const expired = Boolean(fdata.expiryDate && Number(fdata.expiryDate) < Date.now());
          if (!expired && fdata.tier && fdata.tier !== 'free') {
            activeTier = String(fdata.tier);
          }
        }
      }
    } catch (_) {}
  }

  if (isAdmin) {
    return { ok: true, verifiedEmail, isAdmin: true, activeTier: 'admin', maxDuration: 48 };
  }

  const limits = _MEO3_TIER_LIMITS[activeTier] || _MEO3_TIER_LIMITS.free;
  const isVideo = taskData.type === 'video';
  const dailyLimit = isVideo ? limits.videos : limits.images;

  if (dailyLimit <= 0) {
    return {
      ok: false,
      reason: activeTier === 'free'
        ? 'Tài khoản của bạn chưa có gói cước hoạt động hoặc gói đã hết hạn. Vui lòng nâng cấp gói để tiếp tục!'
        : 'Gói hiện tại của bạn chưa hỗ trợ tạo video. Vui lòng nâng cấp gói để tiếp tục!'
    };
  }

  // Kiểm tra hạn mức ngày theo giờ Việt Nam (GMT+7), loại trừ lỗi/dùng thử/chính task hiện tại
  if (Number.isFinite(dailyLimit)) {
    try {
      const dayStartMs = _getVietnamDayStartMs();
      const { data: todayRows } = await supabase
        .from('tasks')
        .select('id, status, tool_type')
        .eq('user_id', rawUid)
        .eq('type', isVideo ? 'video' : 'image')
        .gte('created_at', dayStartMs)
        .limit(500);
      const usedCount = (todayRows || []).filter(r =>
        r.id !== taskData.id
        && r.status !== 'failed'
        && r.status !== 'error'
        && r.tool_type !== 'drama_trial'
      ).length;
      if (usedCount >= dailyLimit) {
        return {
          ok: false,
          reason: `Bạn đã dùng hết hạn mức ${dailyLimit} ${isVideo ? 'video' : 'ảnh'}/ngày của gói hiện tại. Vui lòng quay lại vào ngày mai hoặc nâng cấp gói!`
        };
      }
    } catch (qErr) {
      logger.warn(`[TaskGuard] Daily quota query error for ${rawUid}: ${qErr.message}`);
    }
  }

  // Kiểm tra số tác vụ chạy song song tối đa
  const maxConcurrent = limits.maxConcurrent || 3;
  try {
    let memActive = 0;
    for (const tid in tasks) {
      const t = tasks[tid];
      if (
        tid !== taskData.id
        && t
        && String(t.userId || '') === rawUid
        && ['queued', 'generating', 'pending', 'processing', 'rendering'].includes(t.status)
      ) {
        memActive++;
      }
    }
    if (memActive >= maxConcurrent) {
      return {
        ok: false,
        reason: `Bạn chỉ được xếp hàng tối đa ${maxConcurrent} tác vụ cùng lúc. Vui lòng đợi tác vụ trước hoàn thành!`
      };
    }
  } catch (_) {}

  return {
    ok: true,
    verifiedEmail,
    isAdmin: false,
    activeTier,
    maxDuration: limits.maxDuration || 8
  };
}

function _enqueueValidatedSupabaseTask(taskData, docRef, opts = {}) {
  const taskId = taskData.id;
  if (tasks[taskId] && tasks[taskId].status !== 'failed') return;

  const rawDuration = Number(taskData.duration_seconds) || 8;
  const finalDuration = opts.maxDuration ? Math.min(Math.max(8, rawDuration), opts.maxDuration) : rawDuration;

  tasks[taskId] = {
    id: taskId,
    docRef,
    media: taskData.media || [],
    error: null,
    userId: taskData.userId || taskData.user_id,
    userEmail: opts.verifiedEmail !== undefined ? opts.verifiedEmail : (taskData.user_email || ''),
    _emailVerified: Boolean(opts.emailVerified),
    isAdmin: Boolean(opts.isAdmin),
    prompt: taskData.prompt,
    type: taskData.type,
    model: taskData.model,
    aspectRatio: taskData.aspect_ratio || '16:9',
    durationSeconds: finalDuration,
    startImage: taskData.start_image,
    endImage: taskData.end_image,
    referenceImages: taskData.referenceImages || taskData.reference_images || [],
    watermarkText: opts.preserveWatermarkText ? taskData.watermark_text : undefined,
    toolType: taskData.tool_type || null,
    app: taskData.app || null,
    createdAt: Number(taskData.created_at) || Date.now(),
    status: 'queued',
    isSupabase: true
  };

  if (taskData.type === 'video') {
    videoScheduler.enqueue(taskId);
    logger.info(`Task queued from Supabase: ${taskId} (type: video, prompt: "${String(taskData.prompt || '').substring(0, 20)}...")`);
  } else {
    imageQueue.push(taskId);
    logger.info(`Task queued from Supabase: ${taskId} (type: image, prompt: "${String(taskData.prompt || '').substring(0, 20)}...")`);
    drainImageQueue();
  }
}

function processSupabaseTask(taskData) {
  const taskId = taskData?.id;
  if (!taskId) return;
  if ((tasks[taskId] && tasks[taskId].status !== 'failed') || _validatingSupabaseTasks.has(taskId)) {
    return;
  }

  const rawPromptLen = String(taskData.prompt || '').trim().length;
  const docRef = createSupabaseDocRef(taskId);

  if (rawPromptLen > 3500) {
    const errMsg = `Câu lệnh (Prompt) của bạn quá dài (${rawPromptLen}/3500 ký tự). Vui lòng rút gọn xuống dưới 3500 ký tự để tạo video không bị lỗi!`;
    logger.warn(`[Supabase Task] Rejected overly long prompt (${rawPromptLen} chars) for task ${taskId}`);
    docRef.update({ status: 'failed', error: errMsg }).catch(() => {});
    return;
  }

  const rawUserId = String(taskData.userId || taskData.user_id || '').trim();
  const isServerAuthorized = Boolean(
    taskData._serverAuthorized === true
    || _serverAuthorizedTaskIds.has(taskId)
    || rawUserId.startsWith('aqua_')
    || rawUserId === 'aquaai'
  );

  if (isServerAuthorized) {
    _enqueueValidatedSupabaseTask(taskData, docRef, {
      preserveWatermarkText: true,
      emailVerified: false
    });
    return;
  }

  // Client-inserted task (meo3.cloud): xác thực gói cước, hạn mức ngày, đồng thời & chống giả mạo email/watermark trên server
  _validatingSupabaseTasks.add(taskId);
  _validateClientSupabaseTask(taskData)
    .then((verdict) => {
      if (!verdict || !verdict.ok) {
        const reason = verdict?.reason || 'Không đủ quyền thực hiện tác vụ này.';
        logger.warn(`[SECURITY][TaskGuard] Rejected Supabase task ${taskId} (user=${taskData.user_id}, type=${taskData.type}): ${reason}`);
        docRef.update({ status: 'failed', error: reason }).catch(() => {});
        return;
      }
      _enqueueValidatedSupabaseTask(taskData, docRef, {
        verifiedEmail: verdict.verifiedEmail !== undefined ? verdict.verifiedEmail : (taskData.user_email || ''),
        emailVerified: verdict.verifiedEmail !== undefined,
        isAdmin: Boolean(verdict.isAdmin),
        maxDuration: verdict.maxDuration,
        preserveWatermarkText: Boolean(verdict.trustedServer)
      });
    })
    .catch((err) => {
      logger.error(`[TaskGuard] Validation exception for ${taskId}: ${err.message}`);
      docRef.update({ status: 'failed', error: 'Lỗi xác thực quyền sử dụng. Vui lòng thử lại sau!' }).catch(() => {});
    })
    .finally(() => {
      _validatingSupabaseTasks.delete(taskId);
    });
}

async function checkPendingSupabaseTasks() {
  try {
    const { data, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(50);

    if (data && data.length > 0) {
      for (const t of data) {
        processSupabaseTask(t);
      }
    }
  } catch (err) {
    logger.warn('[Supabase Listener] Poll error:', err.message);
  }
}

function startSupabaseListener() {
  logger.info("Starting Supabase Listener for tasks...");

  // 1. Quét ngay khi khởi động
  checkPendingSupabaseTasks();

  // 2. Lắng nghe Realtime qua Supabase WebSocket
  supabase
    .channel('tasks-backend-worker')
    .on('postgres_changes', {
      event: 'INSERT',
      schema: 'public',
      table: 'tasks'
    }, (payload) => {
      if (payload.new && payload.new.status === 'pending') {
        processSupabaseTask(payload.new);
      }
    })
    .subscribe();

  // 3. Polling dự phòng mỗi 5s đề phòng websocket bị rớt mạng
  setInterval(checkPendingSupabaseTasks, 5000);
}

// ─── IMAGE WORKER (concurrent, per-user limit & Ultra 5x priority) ──────────
let _drainingImageQueue = false;
let _pendingImageDrain = false;

function drainImageQueue() {
  if (_drainingImageQueue) {
    _pendingImageDrain = true;
    return;
  }
  void _drainImageQueueAsync().catch(err => logger.error('[Image] drainImageQueue error:', err));
}

async function _drainImageQueueAsync() {
  if (_drainingImageQueue) {
    _pendingImageDrain = true;
    return;
  }
  _drainingImageQueue = true;
  const maxConcurrentImages = parseInt(process.env.IMAGE_CONCURRENCY || '10', 10);
  try {
    do {
      _pendingImageDrain = false;
      while (activeImageWorkers < maxConcurrentImages && imageQueue.length > 0) {
        // Đếm số tác vụ ảnh đang chạy theo từng user (chuẩn hóa bỏ tiền tố aqua_)
        const activeCountByUser = new Map();
        for (const tid in tasks) {
          const t = tasks[tid];
          if (t && t.type === 'image' && t.status === 'generating' && !t.isAdmin && t.userId && t.userId !== 'anonymous') {
            const normUid = String(t.userId).trim().replace(/^aqua_(?:food_|fashion_)?/, '') || String(t.userId);
            activeCountByUser.set(normUid, (activeCountByUser.get(normUid) || 0) + 1);
          }
        }

        let chosenIndex = -1;
        let fallbackIndex = -1;

        for (let i = 0; i < imageQueue.length; i++) {
          const taskId = imageQueue[i];
          const task = tasks[taskId];
          if (!task) {
            imageQueue.splice(i, 1);
            i--;
            continue;
          }

          const isAdmin = task.isAdmin === true;
          const userId = task.userId;
          let userLimit = isAdmin ? 5 : 1;
          if (!isAdmin && userId && userId !== 'anonymous') {
            try {
              userLimit = Math.max(1, Number(await userVideoLimits.getLimit(userId)) || 1);
            } catch (_) {
              userLimit = 1;
            }
          } else if (String(task.toolType || '') === 'drama_child_ultra5x') {
            userLimit = 5;
          }

          const normUid = userId && userId !== 'anonymous'
            ? (String(userId).trim().replace(/^aqua_(?:food_|fashion_)?/, '') || String(userId))
            : null;
          const activeForUser = normUid ? (activeCountByUser.get(normUid) || 0) : 0;

          if (!isAdmin && normUid && activeForUser >= userLimit) {
            continue;
          }

          // Ưu tiên hàng đợi cho user Ultra 5x (userLimit >= 5) lên trước gói thường
          if (userLimit >= 5) {
            chosenIndex = i;
            break;
          }
          if (fallbackIndex === -1) {
            fallbackIndex = i;
          }
        }

        const pickIdx = chosenIndex !== -1 ? chosenIndex : fallbackIndex;
        if (pickIdx === -1) break;

        const [taskId] = imageQueue.splice(pickIdx, 1);
        const task = tasks[taskId];
        if (!task) continue;

        activeImageWorkers++;
        task.status = 'generating';

        runImageTask(taskId).finally(() => {
          activeImageWorkers = Math.max(0, activeImageWorkers - 1);
          drainImageQueue();
        });
      }
    } while (_pendingImageDrain && activeImageWorkers < maxConcurrentImages && imageQueue.length > 0);
  } finally {
    _drainingImageQueue = false;
  }
}

// Helper function to process image input (downloads URLs or uploads file paths)
async function processImageInput(imgInput, client = apiClient) {
  if (!imgInput) return null;
  if (typeof imgInput === 'string' && imgInput.startsWith('http')) {
    logger.info(`Fetching image URL: ${imgInput}`);
    const res = await fetch(imgInput);
    if (!res.ok) throw new Error(`Failed to fetch image: ${res.statusText}`);
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return await client.uploadImage(buffer);
  } else if (typeof imgInput === 'string' && fs.existsSync(imgInput)) {
    const mediaId = await client.uploadImage(imgInput);
    try { fs.unlinkSync(imgInput); } catch (e) {}
    return mediaId;
  }
  return imgInput; // Return as-is if it's already a mediaId or something else
}

const NO_WATERMARK_TIERS = new Set(['pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'master_899k', 'ultra_999k']);

async function resolveTaskWatermarkText(task) {
  if (!task) return null;
  // Tuyệt đối không gắn watermark vào các ảnh/video trung gian của Drama / AutoTool
  if (task.dramaJobId || task.dramaScriptId || task.autoToolJobId) return null;
  // Nếu task đã được chỉ định rõ watermarkText (ví dụ từ aquaai.vn gửi sang)
  if (task.watermarkText !== undefined && task.watermarkText !== null) {
    return String(task.watermarkText).trim() || null;
  }
  const uid = String(task.userId || '').trim();
  if (!uid || uid.startsWith('aqua_') || uid === 'aquaai' || uid === 'anonymous') {
    return null;
  }
  try {
    const verifiedEmail = task._emailVerified
      ? String(task.userEmail || '').trim().toLowerCase()
      : await _getVerifiedProfileEmail(uid);
    // 1. Kiểm tra subscription từ Supabase trước (hỗ trợ toàn bộ tài khoản meo3.cloud đăng nhập/nạp qua Supabase)
    try {
      const supaSub = await getSupabaseUserSubscription(uid, verifiedEmail);
      if (supaSub) {
        if (supaSub.isAdmin || supaSub.noWatermark) {
          return null;
        }
        if (NO_WATERMARK_TIERS.has(supaSub.tier)) {
          return null;
        }
      }
    } catch (supaErr) {
      logger.warn(`[Watermark] Lỗi kiểm tra Supabase cho user ${uid}: ${supaErr.message}`);
    }

    // 2. Kiểm tra Firestore (cho tài khoản Firebase cũ)
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const data = userDoc.data() || {};
      const email = String(data.email || '').toLowerCase();
      if (data.isAdmin || email.includes('traderfinn0312')) return null;
      const isExpired = Boolean(data.expiryDate && data.expiryDate < Date.now());
      const activeTier = isExpired ? 'free' : String(data.tier || 'free');
      if (NO_WATERMARK_TIERS.has(activeTier)) return null;
      return 'meo3.cloud';
    }
    return 'meo3.cloud';
  } catch (err) {
    logger.warn(`[Watermark] Không thể kiểm tra gói của user ${uid}: ${err.message}`);
    return null;
  }
}

async function resolveUserPromptVideoMaxDuration(task) {
  if (!task) return 8;
  const uid = String(task.userId || '').trim();
  if (!uid || uid === 'anonymous') return 8;
  const email = task._emailVerified
    ? String(task.userEmail || '').trim().toLowerCase()
    : await _getVerifiedProfileEmail(uid);
  if (email === 'traderfinn0312@gmail.com') return 48;
  let bestMax = 8;
  try {
    try {
      const supaSub = await getSupabaseUserSubscription(uid, email);
      if (supaSub) {
        if (supaSub.isAdmin || supaSub.hasDramaVideoAccess) {
          return 48;
        }
        const d = promptVideoChain.getMaxPromptVideoDuration(supaSub.tier, Boolean(supaSub.isAdmin));
        if (d > bestMax) bestMax = d;
        if (supaSub.hasPromptToolAccess && bestMax < 16) bestMax = 16;
      }
    } catch (supaErr) {
      logger.warn(`[PromptDuration] Supabase check error for ${uid}: ${supaErr.message}`);
    }
    try {
      const userDoc = await db.collection('users').doc(uid).get();
      if (userDoc.exists) {
        const data = userDoc.data() || {};
        const docEmail = String(data.email || '').toLowerCase();
        const isAdmin = Boolean(data.isAdmin || docEmail.includes('traderfinn0312'));
        const isExpired = Boolean(data.expiryDate && data.expiryDate < Date.now());
        if (isAdmin || (!isExpired && data.hasDramaAccess)) {
          return 48;
        }
        const activeTier = isExpired ? 'free' : String(data.tier || 'free');
        const d = promptVideoChain.getMaxPromptVideoDuration(activeTier, isAdmin);
        if (d > bestMax) bestMax = d;
      }
    } catch (fsErr) {
      logger.warn(`[PromptDuration] Firestore check error for ${uid}: ${fsErr.message}`);
    }
  } catch (err) {
    logger.warn(`[PromptDuration] Tier check error for ${uid}: ${err.message}`);
  }
  return bestMax;
}

async function runImageTask(taskId) {
  const task = tasks[taskId];
  if (!task) return;

  try {
    await task.docRef.update({ status: 'processing' });
    task.status = 'generating';

    // Chạy trực tiếp qua AutoClick Image Runner (PyAutoGUI) ở nửa màn hình bên phải (800, 27, 800x873)
    logger.info(`[Image] Dispatching task ${taskId} to AutoClick Image Runner (active workers: ${activeImageWorkers})...`);
    try {
      // Chuyển đổi các ảnh reference dạng Base64/Data URL hoặc HTTP ngoài domain meo3 R2 lên R2 có CORS
      let resolvedRefs = [];
      const rawRefs = task.referenceImages || (task.referenceImage ? [task.referenceImage] : []);
      for (let i = 0; i < rawRefs.length; i++) {
        const refItem = rawRefs[i];
        if (typeof refItem === 'string' && refItem.startsWith('data:image')) {
          try {
            const base64Data = refItem.split(',')[1] || refItem;
            const buffer = Buffer.from(base64Data, 'base64');
            const ext = refItem.includes('png') ? '.png' : '.jpg';
            const r2Key = `meo3/inputs/${taskId}_ref_${i}_${Date.now()}${ext}`;
            const r2Url = await uploadToR2(buffer, r2Key, ext === '.png' ? 'image/png' : 'image/jpeg');
            logger.info(`[Image Task] Uploaded Base64 ref image ${i} to R2: ${r2Url}`);
            resolvedRefs.push(r2Url);
          } catch (r2Err) {
            logger.error(`[Image Task] Failed to upload Base64 ref to R2: ${r2Err.message}`);
            resolvedRefs.push(refItem);
          }
        } else if (typeof refItem === 'string' && refItem.startsWith('http') && !refItem.includes('pub-6d69dc0dc47542f4ad0de11f34132785.r2.dev')) {
          try {
            const fetchRes = await fetch(refItem);
            if (!fetchRes.ok) throw new Error(`HTTP ${fetchRes.status}`);
            const arrBuf = await fetchRes.arrayBuffer();
            const buffer = Buffer.from(arrBuf);
            const contentType = fetchRes.headers.get('content-type') || 'image/jpeg';
            const ext = contentType.includes('png') ? '.png' : '.jpg';
            const r2Key = `meo3/inputs/${taskId}_ref_${i}_${Date.now()}${ext}`;
            const r2Url = await uploadToR2(buffer, r2Key, contentType);
            logger.info(`[Image Task] Re-uploaded external ref image ${i} to CORS R2: ${r2Url}`);
            resolvedRefs.push(r2Url);
          } catch (r2Err) {
            logger.error(`[Image Task] Failed to re-upload external ref to R2: ${r2Err.message}`);
            resolvedRefs.push(refItem);
          }
        } else {
          resolvedRefs.push(refItem);
        }
      }
      task.referenceImages = resolvedRefs;
      if (task.docRef) {
        task.docRef.update({ referenceImages: resolvedRefs }).catch(() => {});
      }

      const provider = 'autoclick';
      const watermarkText = await resolveTaskWatermarkText(task);
      logger.info(`[Image] Dispatching task ${taskId} using AutoClick Image Runner (PyAutoGUI)...`);

      const result = await generateImageViaAutoClick({
        id: taskId,
        seq: task.seq,
        prompt: task.prompt,
        model: task.model || 'nano_banana_pro',
        aspectRatio: task.aspectRatio || '9:16',
        referenceImages: resolvedRefs,
        sceneIndex: task.sceneIndex !== undefined ? task.sceneIndex : null,
        projectId: task.projectId || process.env.GFLOW_PROJECT_1 || null,
        watermarkText
      });

      const r2Url = result.r2Url || result.url || await uploadToR2(result.buffer, `meo3/images/${taskId}_${Date.now()}.jpg`, 'image/jpeg');
      logger.success(`[Image] Task ${taskId} completed via [${provider.toUpperCase()}] → ${r2Url}`);

      const finalMedia = [{ mediaId: result.mediaId || taskId, status: 'success', url: r2Url }];
      await task.docRef.update({
        status: 'completed',
        mediaUrl: r2Url,
        media: finalMedia,
        progress: '100%',
        completedAt: Date.now(),
        error: null,
        errorCode: null
      });
      task.status = 'completed';
      task.mediaUrl = r2Url;
      task.media = finalMedia;
      return;
    } catch (e) {
      if (e.message?.includes('cancel') || e.message?.includes('deleted')) {
        logger.info(`[Image] Task ${taskId} cancelled cleanly.`);
        return;
      }
      logger.error(`[Image] AutoClick Image Runner failed for ${taskId}: ${e.message}`);
      throw e;
    }

    logger.info(`[Image] Starting task: ${taskId} (active workers: ${activeImageWorkers})`);

    // Upload reference images if any (supports array task.referenceImages)
    let promptMapping = '';
    if (Array.isArray(task.referenceImages) && task.referenceImages.length > 0) {
      task.referenceImages.forEach((imgUrl, idx) => {
        if (typeof imgUrl === 'string') {
          if (imgUrl.includes('bin_character')) {
            promptMapping += ` Use input_file_${idx}.png as the character design reference for Bin.`;
          } else if (imgUrl.includes('sumo_character')) {
            promptMapping += ` Use input_file_${idx}.png as the character design reference for Chú hươu Sumo (the deer character wearing red cape and red bowtie).`;
          } else if (imgUrl.includes('mother_character')) {
            promptMapping += ` Use input_file_${idx}.png as the character design reference for the mother (Mẹ).`;
          } else if (imgUrl.includes('sumo_product')) {
            promptMapping += ` Use input_file_${idx}.png as the design and packaging reference for the Gạc Hươu Non Sumo product pouch.`;
          }
        }
      });

      const mediaIds = [];
      for (const imgInput of task.referenceImages) {
        const mediaId = await processImageInput(imgInput, imageClient);
        if (mediaId) mediaIds.push(mediaId);
      }
      task.referenceImages = mediaIds;
    } else if (task.referenceImage) {
      // Legacy single reference image fallback
      const mediaId = await processImageInput(task.referenceImage, imageClient);
      task.referenceImages = mediaId ? [mediaId] : [];
    }

    const finalPrompt = task.prompt + (promptMapping ? `\n\nIMPORTANT REFERENCE MAPPING:${promptMapping}` : '');

    let chosenModel = task.model || 'nano_banana_pro';
    let imageModels = ['nano_banana_pro', 'nano_banana_2', 'nano_banana_2_lite'];
    if (Array.isArray(task.referenceImages) && task.referenceImages.length > 0) {
      chosenModel = 'nano_banana_pro';
      imageModels = ['nano_banana_pro', 'nano_banana_2', 'nano_banana_2_lite'];
    }
    // Ensure the chosen model is tried first, then fallbacks (skip models that
    // already exhausted their daily quota so we don't waste attempts).
    const imageModelsToTry = [chosenModel, ...imageModels.filter(m => m !== chosenModel)]
      .filter(m => !imageQuotaExhaustedModels.has(m));

    let genRes = null;
    let lastError = null;

    for (const modelKey of imageModelsToTry) {
      try {
        await acquireGenerationSlot('image');
        logger.info(`[Image] Attempting generation with model: ${modelKey}`);
        genRes = await imageClient.generateImage(finalPrompt, {
          aspectRatio: task.aspectRatio,
          model: modelKey,
          count: task.count,
          referenceImages: task.referenceImages
        });
        if (genRes && genRes.media && genRes.media.length > 0) {
          logger.success(`[Image] Generation succeeded with model: ${modelKey}`);
          break; // Successfully triggered and generated!
        }
      } catch (err) {
        if (isDailyQuotaError(err)) {
          imageQuotaExhaustedModels.add(modelKey);
          logger.warn(`[Image] Model ${modelKey} hit daily quota; blacklisting for today. Trying next fallback model...`);
        } else if (isThrottleError(err)) {
          registerThrottle('image', err);
          await requeueThrottledTask(task, 'image');
          return;
        } else {
          logger.warn(`[Image] Model ${modelKey} failed: ${err.message}. Trying next fallback model...`);
        }
        lastError = err;
      }
    }

    if (!genRes || !genRes.media || genRes.media.length === 0) {
      throw new Error(lastError ? lastError.message : "All image models failed to generate media");
    }

    const generatedImages = genRes.media || [];
    const finalMedia = [];

    for (const item of generatedImages) {
      const name = item.name;
      let targetUrl = item.image?.generatedImage?.fifeUrl || null;

      if (!targetUrl) {
        try {
          targetUrl = await imageClient.getMediaUrl(name);
        } catch (e) {
          const mediaStatus = item.mediaMetadata?.mediaStatus || {};
          const failureCode = [
            mediaStatus.error?.message,
            mediaStatus.mediaGenerationFailureReason,
            ...(mediaStatus.failureReasons || []),
            mediaStatus.mediaGenerationStatus,
            `IMAGE_URL_CAPTURE_FAILED: ${e.message}`
          ].filter(Boolean).join(', ');
          const failure = getFriendlyTaskFailure({ code: failureCode, message: failureCode }, 'image');
          finalMedia.push({ mediaId: name, status: 'failed', error: failure.message, errorCode: failure.code });
          continue;
        }
      }

      // Download image: thử extension bridge trước, fallback về CDP nếu extension offline
      let lastImgErr = null;

      // Thử Extension Bridge (nhanh hơn, không cần CDP)
      if (extensionBridge.connected) {
        try {
          logger.info(`[Image] Trying extension bridge download for ${name}...`);
          const buffer = await extensionBridge.downloadImage(name, task.prompt, targetUrl, 30000);
          const fileName = `meo3/images/${taskId}_${Date.now()}.jpg`;
          const r2Url = await uploadToR2(buffer, fileName, 'image/jpeg');
          finalMedia.push({ mediaId: name, status: 'success', url: r2Url });
          logger.success(`[Image] Extension bridge download OK → ${r2Url}`);
          continue; // next item
        } catch (e) {
          logger.warn(`[Image] Extension bridge failed: ${e.message}, falling back to CDP...`);
        }
      }

      // Fallback: CDP <img> element capture + got-scraping (cũ)
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (attempt > 1) logger.info(`[Image] Download retry ${attempt}/3 for ${taskId}...`);
          logger.info(`[Image] Capturing URL via <img> CDP (attempt ${attempt}/3)...`);

          // Capture the signed flow-content.google URL via CDP element interception
          const signedUrl = await imageClient._captureImageUrlViaElement(name);
          if (!signedUrl) throw new Error('Could not capture image URL via <img> element');

          logger.info(`[Image] Downloading captured URL via got-scraping...`);
          const { gotScraping } = await import('got-scraping');
          const token = await imageClient.browserManager.getOAuthToken();
          const response = await gotScraping({
            url: signedUrl,
            responseType: 'buffer',
            followRedirect: true,
            timeout: { request: 20000 },
            headers: { 'Authorization': `Bearer ${token}` }
          });

          if (response.statusCode !== 200) {
            throw new Error(`HTTP ${response.statusCode}`);
          }

          const buffer = response.body;
          const fileName = `meo3/images/${taskId}_${Date.now()}.jpg`;
          const r2Url = await uploadToR2(buffer, fileName, 'image/jpeg');
          finalMedia.push({ mediaId: name, status: 'success', url: r2Url });
          lastImgErr = null;
          break;
        } catch (e) {
          lastImgErr = e;
          logger.warn(`[Image] Download attempt ${attempt}/3 failed: ${e.message}`);
          if (attempt < 3) await sleep(3000 * attempt);
        }
      }


      if (lastImgErr) {
        const failure = getFriendlyTaskFailure({
          code: `IMAGE_UPLOAD_R2_FAILED: ${lastImgErr.message}`,
          message: `IMAGE_UPLOAD_R2_FAILED: ${lastImgErr.message}`
        }, 'image');
        finalMedia.push({ mediaId: name, status: 'failed', error: failure.message, errorCode: failure.code });
      }
    }

    task.media = finalMedia;
    task.status = 'completed';
    const successfulUrl = finalMedia.find(m => m.status === 'success')?.url || null;

    if (successfulUrl) {
      await task.docRef.update({ status: 'completed', mediaUrl: successfulUrl });
      logger.success(`[Image] Task ${taskId} completed and saved to Firestore! URL: ${successfulUrl}`);
    } else {
      const failedItems = finalMedia.filter(media => media.status !== 'success');
      const priorityFailure = failedItems.find(media => !isRetryableTaskFailure(media)) || failedItems[0];
      const failureError = new Error(priorityFailure?.error || 'Không tạo được ảnh. Hãy thử lại.');
      failureError.code = [...new Set(failedItems.map(media => media.errorCode).filter(Boolean))].join(' | ')
        || 'NO_SUCCESSFUL_IMAGE';
      throw failureError;
    }

  } catch (err) {
    logger.error(`[Image] Task ${taskId} failed`, err);
    const failure = getFriendlyTaskFailure(err, 'image');
    task.status = 'failed';
    task.error = failure.message;
    task.errorCode = failure.code;
    await task.docRef.update({ status: 'failed', error: failure.message, errorCode: failure.code });

    // Send Telegram notification
    telegram.notifyTaskFailed({
      taskId,
      type: 'image',
      userId: task.userId,
      prompt: task.prompt,
      error: failure.message,
      errorCode: failure.code
    }).catch(e => logger.error('Telegram notifyTaskFailed (image) failed:', e.message));
  }

  // Anti-spam Cooldown: Sleep for 10 to 15 seconds to avoid triggering Google's UNUSUAL_ACTIVITY
  const cooldown = 10000 + Math.floor(Math.random() * 5000);
  logger.info(`[Image] Cooldown active. Waiting ${Math.round(cooldown/1000)}s before worker takes next task...`);
  await sleep(cooldown);
}

// ─── VIDEO WORKER (concurrent, with per-user tier limits) ────────────────────

function getVideoFailure(item) {
  const mediaStatus = item.mediaMetadata?.mediaStatus || {};
  const codes = [
    mediaStatus.error?.message,
    mediaStatus.mediaGenerationFailureReason,
    ...(mediaStatus.failureReasons || []),
    ...(mediaStatus.audioGenerationFailures || []),
    mediaStatus.mediaGenerationStatus
  ].filter(Boolean);
  const rawCode = codes.join(', ') || 'VIDEO_GENERATION_FAILED';
  return getFriendlyTaskFailure({ code: rawCode, message: rawCode }, 'video');
}

async function runVideoTask(taskId) {
  const task = tasks[taskId];
  if (!task) return;

  try {
    await task.docRef.update({ status: 'processing' });
    task.status = 'generating';

    // Cơ chế AutoClick Video mới (PyAutoGUI + Poll Downloads 5 phút + Upload R2 + Xóa file)
    const provider = await getActiveGenerationProvider();
    logger.info(`[Video] Dispatching task ${taskId} using provider: [${provider.toUpperCase()}]...`);
    try {
      const watermarkText = await resolveTaskWatermarkText(task);
      const requestedDur = promptVideoChain.normalizePromptVideoDuration(task.durationSeconds);
      const isMeoPromptMultiSegment =
        requestedDur > 8 &&
        !task.dramaJobId &&
        !task.dramaScriptId &&
        !task.autoToolJobId &&
        !String(task.toolType || '').includes('_child') &&
        task.app !== 'aquaai' &&
        !String(task.userId || '').startsWith('aqua_') &&
        task.userId !== 'aquaai';

      if (isMeoPromptMultiSegment) {
        const maxAllowedDur = await resolveUserPromptVideoMaxDuration(task);
        if (requestedDur > maxAllowedDur) {
          throw new Error(
            `Thời lượng video ${requestedDur}s chỉ mở từ ${promptVideoChain.requiredPackageLabelForDuration(requestedDur)}. Gói hiện tại của bạn hỗ trợ tối đa ${maxAllowedDur}s!`
          );
        }

        const numSegments = Math.floor(requestedDur / 8);
        logger.info(`[VideoChain] Task ${taskId} bắt đầu tạo video ${requestedDur}s (${numSegments} đoạn 8s)...`);
        await task.docRef.update({
          status: 'processing',
          error: `Đang chia kịch bản ${numSegments} đoạn (${requestedDur}s)...`,
          progress: '5%'
        });

        const segmentPrompts = await promptVideoChain.splitPromptInto8sSegments({
          userPrompt: task.prompt,
          totalSec: requestedDur,
          aspectRatio: task.aspectRatio || '9:16',
          hasStartImage: Boolean(task.startImage),
          hasEndImage: Boolean(task.endImage)
        });
        logger.info(`[VideoChain] Task ${taskId} đã tách ${segmentPrompts.length} đoạn prompt.`);

        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `meo3-chain-${taskId.slice(-8)}-`));
        const clipPaths = [];
        let chainedStartImg = task.startImage || null;
        try {
          for (let segIdx = 0; segIdx < segmentPrompts.length; segIdx++) {
            const segNum = segIdx + 1;
            const isLastSeg = segNum === numSegments;

            // Kiểm tra user có vừa bấm Hủy/Xóa task trên Supabase không để dừng sớm không tốn credit
            try {
              const { data: liveRow } = await supabase.from('tasks').select('id,status').eq('id', taskId).maybeSingle();
              if (!liveRow || liveRow.status === 'cancelled' || liveRow.status === 'failed') {
                logger.info(`[VideoChain] Task ${taskId} đã bị hủy trước đoạn ${segNum}/${numSegments}.`);
                return;
              }
            } catch (_) {}

            const pct = Math.min(88, Math.round(10 + (segIdx / numSegments) * 78));
            await task.docRef.update({
              status: 'processing',
              error: `Đang tạo đoạn ${segNum}/${numSegments} (${requestedDur}s)...`,
              progress: `${pct}%`
            });

            let curPrompt = segmentPrompts[segIdx];
            let curEndImg = isLastSeg && task.endImage ? task.endImage : null;
            let segResult = null;
            let lastSegErr = null;

            for (let segTry = 1; segTry <= 2; segTry++) {
              try {
                const segTaskId = `${taskId}_s${segNum}${segTry > 1 ? `_r${segTry}` : ''}`;
                const curProvider = await getActiveGenerationProvider();
                if (curProvider === 'snapgen') {
                  segResult = await generateVideoViaSnapGen({
                    id: segTaskId,
                    prompt: curPrompt,
                    aspectRatio: task.aspectRatio || '9:16',
                    startImage: chainedStartImg,
                    endImage: curEndImg,
                    watermarkText: null
                  });
                } else {
                  segResult = await Promise.race([
                    generateVideoViaAutoClick({
                      id: segTaskId,
                      prompt: curPrompt,
                      model: 'veo_3_1_t2v_lite_low_priority',
                      aspectRatio: task.aspectRatio || '9:16',
                      startImage: chainedStartImg,
                      endImage: curEndImg,
                      sceneIndex: segIdx,
                      projectId: task.projectId || process.env.GFLOW_PROJECT_1 || null,
                      watermarkText: null
                    }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Hết thời gian chờ hệ thống tạo video. Vui lòng thử lại.')), 450 * 1000))
                  ]);
                }
                if (segResult?.r2Url) break;
              } catch (segErr) {
                lastSegErr = segErr;
                const msg = String(segErr?.message || '');
                if (msg.includes('cancel') || msg.includes('deleted')) throw segErr;
                logger.warn(`[VideoChain] Task ${taskId} đoạn ${segNum}/${numSegments} lần ${segTry} lỗi: ${msg}`);
                if (segTry >= 2) throw segErr;
                if (curEndImg) curEndImg = null;
                if (/an toàn|nhạy cảm|vi phạm|policy|chưa phù hợp|bản quyền/i.test(msg)) {
                  curPrompt = await promptVideoChain.rewriteSegmentPromptSafer(curPrompt, segNum, numSegments);
                }
              }
            }

            if (!segResult?.r2Url) {
              throw lastSegErr || new Error(`Không tạo được đoạn ${segNum}/${numSegments}`);
            }

            const localClip = path.join(tmpDir, `clip_${segNum}.mp4`);
            await promptVideoChain.downloadFileToPath(segResult.r2Url, localClip);
            clipPaths.push(localClip);

            if (!isLastSeg) {
              chainedStartImg = await promptVideoChain.extractLastFrameToR2(localClip, taskId, segNum);
              logger.info(`[VideoChain] Task ${taskId} nối khung cuối đoạn ${segNum} -> ${chainedStartImg}`);
            }
          }

          await task.docRef.update({
            status: 'processing',
            error: `Đang ghép hoàn thiện video ${requestedDur}s...`,
            progress: '92%'
          });

          const stitchedPath = path.join(tmpDir, `final_${requestedDur}s.mp4`);
          await promptVideoChain.concatVideoClips(clipPaths, stitchedPath);

          if (watermarkText) {
            applyWatermarkToFile(stitchedPath, watermarkText, 'video');
          }

          const finalBuf = await fs.promises.readFile(stitchedPath);
          const finalUrl = await uploadToR2(finalBuf, `meo3/videos/${taskId}_${Date.now()}.mp4`, 'video/mp4');
          logger.success(`[VideoChain] Task ${taskId} (${requestedDur}s) hoàn thành → ${finalUrl}`);

          const finalMedia = [{ mediaId: taskId, status: 'success', url: finalUrl }];
          await task.docRef.update({
            status: 'completed',
            mediaUrl: finalUrl,
            media: finalMedia,
            progress: '100%',
            completedAt: Date.now(),
            error: null,
            errorCode: null
          });
          task.status = 'completed';
          task.mediaUrl = finalUrl;
          task.media = finalMedia;
          return;
        } finally {
          await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      let result;
      if (provider === 'snapgen') {
        result = await generateVideoViaSnapGen({
          id: taskId,
          prompt: task.prompt,
          aspectRatio: task.aspectRatio || '9:16',
          startImage: task.startImage,
          endImage: task.endImage,
          watermarkText
        });
      } else {
        result = await Promise.race([
          generateVideoViaAutoClick({
            id: taskId,
            prompt: task.prompt,
            model: 'veo_3_1_t2v_lite_low_priority',
            aspectRatio: task.aspectRatio || '9:16',
            startImage: task.startImage,
            endImage: task.endImage,
            sceneIndex: task.sceneIndex !== undefined ? task.sceneIndex : null,
            projectId: task.projectId || process.env.GFLOW_PROJECT_1 || null,
            watermarkText
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Hết thời gian chờ hệ thống tạo video. Vui lòng thử lại.')), 450 * 1000))
        ]);
      }

      const r2Url = result.r2Url;
      logger.success(`[Video] Task ${taskId} completed via [${provider.toUpperCase()}] → ${r2Url}`);

      const finalMedia = [{ mediaId: result.mediaId || taskId, status: 'success', url: r2Url }];
      await task.docRef.update({
        status: 'completed',
        mediaUrl: r2Url,
        media: finalMedia,
        progress: '100%',
        completedAt: Date.now(),
        error: null,
        errorCode: null
      });
      task.status = 'completed';
      task.mediaUrl = r2Url;
      task.media = finalMedia;
      return;
    } catch (e) {
      if (e.message?.includes('cancel') || e.message?.includes('deleted')) {
        logger.info(`[Video] Task ${taskId} cancelled cleanly.`);
        return;
      }
      logger.error(`[Video] AutoClick Video Runner failed for ${taskId}: ${e.message}`);
      throw e;
    }

    const vc = nextVideoClient();
    logger.info(`[Video] Starting task execution: ${taskId} via nick ${vc.label} (active workers: ${videoScheduler.activeCount}, user workers: ${videoScheduler.activeForUser(task.userId || 'anonymous')})`);

    // 1. Upload start/end images if they are filepaths or URLs
    task.startImage = await processImageInput(task.startImage, vc);
    task.endImage = await processImageInput(task.endImage, vc);

    // Only use the forced Veo 3.1 Lite (Lower Priority) model without fallback as requested
    const videoModelsToTry = ['veo_3_1_lite'];

    // Stagger generation triggers with a small random delay so concurrent workers
    // don't fire reCAPTCHA + generation requests at the exact same instant
    // (avoids Google PUBLIC_ERROR_UNUSUAL_ACTIVITY blocks).
    const genDelay = 5000 + Math.floor(Math.random() * 5000);
    logger.info(`[Video] Staggering generation trigger by ${Math.round(genDelay/1000)}s...`);
    await sleep(genDelay);

    let genRes = null;
    let lastError = null;

    for (const modelKey of videoModelsToTry) {
      try {
        await acquireGenerationSlot('video');
        logger.info(`[Video] Attempting generation with model: ${modelKey}`);
        genRes = await vc.generateVideo(task.prompt, {
          aspectRatio: task.aspectRatio,
          model: modelKey,
          count: task.count,
          startImage: task.startImage,
          endImage: task.endImage,
          durationSeconds: task.durationSeconds,
          voice: task.voice
        });
        if (genRes && genRes.media && genRes.media.length > 0) {
          logger.success(`[Video] Generation request triggered with model: ${modelKey}`);
          break; // Successfully triggered!
        }
      } catch (err) {
        if (isThrottleError(err)) {
          registerThrottle('video', err);
          await requeueThrottledTask(task, 'video');
          return;
        }
        logger.warn(`[Video] Model ${modelKey} failed to trigger: ${err.message}. Trying next fallback model...`);
        lastError = err;
      }
    }

    if (!genRes || !genRes.media || genRes.media.length === 0) {
      throw new Error(lastError ? lastError.message : "All video models failed to trigger");
    }

    const rawMedia = genRes.media || [];
    if (rawMedia.length === 0) {
      throw new Error('Google Labs returned 0 media tasks to generate');
    }

    const mediaToPoll = rawMedia.map(m => ({
      name: m.name,
      projectId: m.projectId || vc.projectId
    }));

    // 3. Poll for status
    logger.info(`Polling status for ${mediaToPoll.length} items...`);
    const pollRes = await vc.waitForVideos(mediaToPoll, {
      onProgress: (statusData, elapsed) => {
        task.progress = `${elapsed}s elapsed`;
        logger.info(`[Video] Task ${taskId} polling progress: ${elapsed}s`);
      }
    });

    // 4. Resolve download links and upload to R2
    const finalMedia = [];
    for (const item of pollRes.media) {
      logger.info(`Media check response item: ${JSON.stringify(item)}`);
      const genStatus = item.mediaMetadata?.mediaStatus?.mediaGenerationStatus || 
                        item.mediaMetadata?.generationStatus || 
                        item.status?.state;
      if (genStatus === 'MEDIA_GENERATION_STATUS_SUCCESSFUL' || genStatus === 'GENERATION_STATUS_SUCCESSFUL' || genStatus === 'SUCCESSFUL') {
        const projectId = item.projectId;
        const workflowId = item.workflowId;
        const downloadUrl = await vc.getMediaUrl(item.name, 'MEDIA_URL_TYPE_VIDEO', { projectId, workflowId });

        // Download with retry (up to 3 attempts)
        let lastDlErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            if (attempt > 1) logger.info(`[Video] Download retry ${attempt}/3 for ${taskId}...`);

            logger.info(`Downloading video via got-scraping (attempt ${attempt}/3)...`);
            const { gotScraping } = await import('got-scraping');
            const token = await vc.browserManager.getOAuthToken();
            const response = await gotScraping({
              url: downloadUrl,
              responseType: 'buffer',
              headers: {
                'Authorization': `Bearer ${token}`
              }
            });
            const buffer = response.body;

            const fileName = `meo3/videos/${taskId}_${Date.now()}.mp4`;
            logger.info(`Uploading video to R2 as ${fileName} (Size: ${buffer.length} bytes)...`);
            const r2Url = await uploadToR2(buffer, fileName, 'video/mp4');

            finalMedia.push({
              mediaId: item.name,
              status: 'success',
              url: r2Url
            });
            lastDlErr = null;
            break;
          } catch (dlErr) {
            lastDlErr = dlErr;
            logger.warn(`[Video] Download attempt ${attempt}/3 failed: ${dlErr.message}`);
            if (attempt < 3) await sleep(3000 * attempt);
          }
        }

        if (lastDlErr) {
          finalMedia.push({
            mediaId: item.name,
            status: 'url_failed',
            error: 'Video đã tạo nhưng tải xuống thất bại. Hãy thử lại.',
            errorCode: `VIDEO_DOWNLOAD_FAILED: ${lastDlErr.message}`
          });
        }
      } else {
        const failure = getVideoFailure(item);
        finalMedia.push({
          mediaId: item.name,
          status: 'failed',
          error: failure.message,
          errorCode: failure.code
        });
      }
    }

    task.media = finalMedia;
    task.status = 'completed';
    const successfulUrl = finalMedia.find(m => m.status === 'success')?.url || null;

    if (successfulUrl) {
      await task.docRef.update({ status: 'completed', mediaUrl: successfulUrl });
      logger.success(`[Video] Task ${taskId} completed and saved to Firestore! URL: ${successfulUrl}`);
    } else {
      const failedItems = finalMedia.filter(media => media.status !== 'success');
      const priorityFailure = failedItems.find(media => media.errorCode?.includes('PROMINENT'))
        || failedItems.find(media => media.errorCode?.includes('IP_'))
        || failedItems[0];
      const failureError = new Error(priorityFailure?.error || 'Không tạo được video. Hãy thử lại.');
      failureError.code = [...new Set(failedItems.map(media => media.errorCode).filter(Boolean))].join(' | ');
      throw failureError;
    }

  } catch (err) {
    logger.error(`[Video] Task ${taskId} failed`, err);
    const failure = getFriendlyTaskFailure(err, 'video');
    task.status = 'failed';
    task.error = failure.message;
    task.errorCode = failure.code;
    await task.docRef.update({ status: 'failed', error: failure.message, errorCode: failure.code });

    // Send Telegram notification
    telegram.notifyTaskFailed({
      taskId,
      type: 'video',
      userId: task.userId,
      prompt: task.prompt,
      error: failure.message,
      errorCode: failure.code
    }).catch(e => logger.error('Telegram notifyTaskFailed (video) failed:', e.message));
  }

  // Anti-spam Cooldown: Sleep for 10 to 15 seconds to avoid triggering Google's UNUSUAL_ACTIVITY
  const cooldown = 10000 + Math.floor(Math.random() * 5000);
  logger.info(`[Video] Cooldown active. Waiting ${Math.round(cooldown/1000)}s before worker takes next task...`);
  await sleep(cooldown);
}


// Cleanup expired tasks on Supabase (meo3: >24h, aquaai: >72h) & Cloudflare R2
async function cleanupOldTasks() {
  const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const threeDaysAgo = Date.now() - 72 * 60 * 60 * 1000;
  logger.info(`Running periodic Supabase tasks cleanup (meo3 < ${new Date(oneDayAgo).toISOString()}, aquaai < ${new Date(threeDaysAgo).toISOString()})...`);
  try {
    let totalTasksDeleted = 0;
    const r2Base = (process.env.R2_PUBLIC_BASE || '').replace(/\/+$/, '');

    for (const [cutoff, isAqua] of [[oneDayAgo, false], [threeDaysAgo, true]]) {
      while (true) {
        let query = supabase
          .from('tasks')
          .select('id, type, media_url, start_image, end_image, media, app')
          .lt('created_at', cutoff)
          .not('id', 'like', '__%')
          .limit(300);
        if (isAqua) {
          query = query.eq('app', 'aquaai');
        } else {
          query = query.neq('app', 'aquaai');
        }

        const { data: rows, error } = await query;
        if (error || !rows || rows.length === 0) break;

        const idsToDelete = [];
        for (const row of rows) {
          // Bảo vệ tuyệt đối các bản ghi cấu hình hệ thống (__system_config__, __motion_engine_config__, ...)
          if (!row?.id || String(row.id).startsWith('__') || row.type === 'config' || row.app === 'all') {
            continue;
          }
          idsToDelete.push(row.id);
          const filesToDelete = [];
          if (row.media_url) filesToDelete.push(row.media_url);
          if (row.start_image && typeof row.start_image === 'string') filesToDelete.push(row.start_image);
          if (row.end_image && typeof row.end_image === 'string') filesToDelete.push(row.end_image);
          if (Array.isArray(row.media)) {
            for (const m of row.media) {
              if (m && m.url) filesToDelete.push(m.url);
            }
          }

          for (const url of filesToDelete) {
            if (r2Base && typeof url === 'string' && url.startsWith(`${r2Base}/`)) {
              const fileKey = url.slice(r2Base.length + 1);
              const isOurFolder =
                fileKey.startsWith('meo3/') ||
                fileKey.startsWith('aqua/') ||
                fileKey.startsWith('outputs/') ||
                fileKey.startsWith('inputs/');
              if (isOurFolder) {
                try {
                  await deleteFromR2(fileKey);
                } catch (_) {}
              }
            }
          }
        }

        if (idsToDelete.length > 0) {
          await supabase.from('tasks').delete().in('id', idsToDelete);
          totalTasksDeleted += idsToDelete.length;
        } else {
          break;
        }
        if (rows.length < 300) break;
      }
    }

    if (totalTasksDeleted > 0) {
      logger.success(`Successfully deleted ${totalTasksDeleted} expired tasks from Supabase and matching media files from Cloudflare R2.`);
    } else {
      logger.info('No expired tasks to clean up.');
    }
  } catch (err) {
    logger.error('Error during expired tasks cleanup', err);
  }
}

function scheduleDailyCleanup() {
  // Chạy ngay sau khi khởi động 15 giây để dọn sạch các task đã quá hạn
  setTimeout(() => {
    cleanupOldTasks().catch(err => logger.error('Startup cleanup failed', err));
  }, 15000);

  // Quét dọn định kỳ mỗi 1 tiếng (3600s)
  setInterval(() => {
    cleanupOldTasks().catch(err => logger.error('Hourly cleanup failed', err));
  }, 60 * 60 * 1000);
}

// Start HTTP + Socket.io Server
captchaService.attach(io);

// Start Cookie Sync & Supabase Task Queue (100% Supabase tasks, Firestore tasks listener disabled)
startCookieSyncListener().then(() => {
  rehydrateTasks().then(() => {
    startSupabaseListener();
    resumeAutoToolJobs().catch(err => logger.error('[AutoTool] Resume failed', err));
    drama.resumeDramaJobs().catch(err => logger.error('[Drama] Resume failed', err));
    sumo.resumeSumoJobs().catch(err => logger.error('[Sumo] Resume failed', err));
  });

  // Run cleanup once per day at 23:50 server time
  scheduleDailyCleanup(23, 50);

  // Background Chrome spawning is disabled: using Flow Extension Bridge (Port 7788) on user's main Chrome
  logger.info('[Browser] Puppeteer background Chrome auto-spawn disabled (Flow Extension Bridge mode)');

  // Schedule automatic 30-minute Google Flow tab refresh to keep session + cookies alive
  const THIRTY_MINUTES_MS = 30 * 60 * 1000;
  setInterval(async () => {
    logger.info("[Scheduled Task] Refreshing Google Flow session to keep cookies fresh...");
    try {
      await browserManager.refreshSession();
      logger.info("[Scheduled Task] Google Flow session refresh done");
    } catch (refreshErr) {
      logger.warn("[Scheduled Task] Google Flow session refresh failed:", refreshErr.message);
    }
  }, THIRTY_MINUTES_MS);
});

server.listen(config.PORT, () => {
  logger.success(`VEO3 API Server (Worker Mode) running on port ${config.PORT}`);
  logger.info(`Web socket listener attached for Chrome Extension`);
});
