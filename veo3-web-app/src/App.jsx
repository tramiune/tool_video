import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Video, Image as ImageIcon, LogOut, Plus, ArrowRight, Play, X, Loader, Download, Trash2, Upload, AlertCircle, Users, DollarSign, Clock, ArrowLeft, ShieldCheck, ShieldAlert, Check, RotateCcw, Sparkles, Clapperboard, LayoutGrid, ArrowUp, ArrowDown, Volume2, Shirt, Wand2, UtensilsCrossed, ShoppingBag, Box, Lock, ChevronLeft, ChevronRight, MessageSquare, Send, Copy } from 'lucide-react';
import { signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import { collection, addDoc, query, where, onSnapshot, deleteDoc, doc, setDoc, orderBy, limit } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { auth, googleProvider, db, storage } from './lib/firebase';
import { supabase } from './lib/supabase';
import './index.css';
import BeforeAfterPanel from './BeforeAfterPanel';
import OnboardingGuidePopup from './OnboardingGuidePopup';

const safeGetLocalStorage = (key, fallback = null) => {
  try { return window.localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
};
const safeSetLocalStorage = (key, value) => {
  try { window.localStorage.setItem(key, value); } catch (e) { console.warn('localStorage set blocked', e); }
};
const safeRemoveLocalStorage = (key) => {
  try { window.localStorage.removeItem(key); } catch (e) { console.warn('localStorage remove blocked', e); }
};
const safeGetSessionStorage = (key, fallback = null) => {
  try { return window.sessionStorage.getItem(key) || fallback; } catch (e) { return fallback; }
};
const safeSetSessionStorage = (key, value) => {
  try { window.sessionStorage.setItem(key, value); } catch (e) { console.warn('sessionStorage set blocked', e); }
};


const _RAW_API_BASE = import.meta.env.VITE_API_BASE_URL || 'https://api.aquaai.vn/meo3';
const API_BASE = _RAW_API_BASE.includes('api.meo3.cloud') ? 'https://api.aquaai.vn/meo3' : _RAW_API_BASE;

const trackTikTokEvent = (eventName, metadata = {}) => {
  if (safeGetSessionStorage('is_from_tiktok') === 'true') {
    const authUser = auth.currentUser;
    const source = safeGetSessionStorage('webview_source') || 'other';
    fetch(`${API_BASE}/api/track/tiktok-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        eventName: `${eventName}_${source}`,
        uid: authUser ? authUser.uid : null,
        metadata: { ...metadata, source }
      })
    }).catch(err => console.error('[Tracking] Failed to track TikTok event:', err));
  }
};

const MEO3_META_PIXEL_ID = '3081788372015433';
const MEO3_FBP_KEY = 'meo3_fbp_v1';
const MEO3_FBC_KEY = 'meo3_fbc_v1';
const firedMeoPurchaseCodes = new Set();
let lastMeoAdvMatchUid = '';

const readBrowserCookie = (name) => {
  if (typeof document === 'undefined') return '';
  try {
    const match = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/([$?*|{}()[\]\\/+^])/g, '\\$1') + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
};

const getMeoMetaCookies = () => {
  if (typeof window === 'undefined') return { fbp: '', fbc: '' };
  try {
    let fbp = readBrowserCookie('_fbp') || safeGetLocalStorage(MEO3_FBP_KEY) || '';
    if (!fbp) {
      fbp = `fb.1.${Date.now()}.${Math.floor(1000000000 + Math.random() * 9000000000)}`;
    }
    safeSetLocalStorage(MEO3_FBP_KEY, fbp);

    let fbc = readBrowserCookie('_fbc') || '';
    const params = new URLSearchParams(window.location.search);
    const fbclid = (params.get('fbclid') || '').trim();
    if (fbclid) {
      fbc = `fb.1.${Date.now()}.${fbclid}`;
      safeSetLocalStorage(MEO3_FBC_KEY, fbc);
    } else if (!fbc) {
      fbc = safeGetLocalStorage(MEO3_FBC_KEY) || '';
    } else {
      safeSetLocalStorage(MEO3_FBC_KEY, fbc);
    }
    return { fbp, fbc };
  } catch {
    return { fbp: '', fbc: '' };
  }
};

const syncMeoMetaAdvancedMatching = (u) => {
  if (typeof window === 'undefined' || !u?.uid) return;
  if (lastMeoAdvMatchUid === u.uid) return;
  lastMeoAdvMatchUid = u.uid;
  try {
    if (typeof window.fbq === 'function') {
      const matchData = { external_id: u.uid };
      if (u.email) matchData.em = String(u.email).trim().toLowerCase();
      window.fbq('init', MEO3_META_PIXEL_ID, matchData);
    }
  } catch {}
};

const syncMeoMetaContext = ({ user: u = null, paymentCode = '', eventName = '', eventId = '', customData = null } = {}) => {
  if (typeof window === 'undefined') return;
  try {
    const { fbp, fbc } = getMeoMetaCookies();
    fetch(`${API_BASE}/api/meta/context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentCode: paymentCode || '',
        userId: u?.uid || '',
        email: u?.email || '',
        fullName: u?.displayName || '',
        fbp,
        fbc,
        sourceUrl: window.location.href,
        eventName,
        eventId,
        customData,
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
};

const trackMeoFbPurchase = ({ paymentCode = '', tier = '', amount = 0 } = {}) => {
  if (typeof window === 'undefined') return;
  const val = Math.round(Number(amount || 0));
  if (val <= 0) return;

  const code = String(paymentCode || '').trim().toUpperCase();
  const eventId = code || `VE_PUR_${Date.now()}`;
  const dedupeKey = `meo3_meta_pur_${eventId}`;
  if (firedMeoPurchaseCodes.has(eventId)) return;
  if (safeGetLocalStorage(dedupeKey) === '1') {
    firedMeoPurchaseCodes.add(eventId);
    return;
  }
  firedMeoPurchaseCodes.add(eventId);
  safeSetLocalStorage(dedupeKey, '1');

  const pkgId = String(tier || 'meo3_package').trim();
  const payload = {
    value: val,
    currency: 'VND',
    content_name: pkgId,
    content_type: 'product',
    content_ids: [pkgId],
    num_items: 1,
    contents: [{ id: pkgId, quantity: 1, item_price: val }],
    order_id: eventId,
  };

  try {
    window.fbq?.('track', 'Purchase', payload, { eventID: eventId });
  } catch {}
  try {
    window.ttq?.track('CompletePayment', {
      value: val,
      currency: 'VND',
      content_type: 'product',
      content_id: pkgId,
      content_name: pkgId,
      contents: [{ content_id: pkgId, content_name: pkgId, quantity: 1, price: val }],
    }, { event_id: eventId });
  } catch {}
};

const APP_VERSION = 'v2.5.1';
const TASK_RETRY_LIMIT = 3;

const SESSION_STORAGE_KEY = 'meo3_session_id';

function generateSessionId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function getLocalSessionId() {
  let id = safeGetLocalStorage(SESSION_STORAGE_KEY);
  if (!id) {
    id = generateSessionId();
    safeSetLocalStorage(SESSION_STORAGE_KEY, id);
  }
  return id;
}

function clearLocalSessionId() {
  safeRemoveLocalStorage(SESSION_STORAGE_KEY);
}

function resetLocalSessionId() {
  const id = generateSessionId();
  safeSetLocalStorage(SESSION_STORAGE_KEY, id);
  return id;
}

async function initSessionOnServer(user) {
  try {
    const sessionId = getLocalSessionId();
    const token = await user.getIdToken();
    await fetch(`${API_BASE}/api/session/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ sessionId })
    });
  } catch (err) {
    console.warn('Session init failed:', err);
  }
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'X-Session-Token': getLocalSessionId()
  };
}

async function authFetch(user, url, options = {}) {
  const token = await user.getIdToken();
  const res = await fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      ...authHeaders(token)
    }
  });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));
    if (body.error === 'SESSION_EXPIRED') {
      clearLocalSessionId();
      try { await supabase.auth.signOut({ scope: 'local' }); } catch (_) {}
      try { signOut(auth); } catch (_) {}
      alert('Tài khoản của bạn vừa đăng nhập ở một thiết bị khác. Bạn đã bị đăng xuất.');
      window.location.reload();
      throw new Error('Tài khoản đang được đăng nhập ở thiết bị khác. Bạn đã bị đăng xuất.');
    }
  }
  return res;
}

const sanitizeDisplayError = (text) => {
  let s = String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return 'Đã xảy ra sự cố không xác định.';
  if (/PROMPT_CONTENT_POLICY_VIOLATION|restricted content|sexual content|CONTENT_POLICY|DANGER_FILTER/i.test(s)) {
    return 'Không thể tạo tác phẩm này do câu lệnh hoặc ảnh vi phạm tiêu chuẩn an toàn. Vui lòng đổi prompt.';
  }
  if (/503|Site Maintenance|maintenance/i.test(s)) {
    return 'Máy chủ AI đang bảo trì hoặc nâng cấp hệ thống. Vui lòng thử lại sau ít phút.';
  }
  if (/TIMED_OUT|TIMEOUT|timeout|quá thời gian chờ/i.test(s)) {
    return 'Hệ thống xử lý quá thời gian chờ. Vui lòng bấm Thử lại.';
  }
  s = s
    .replace(/^FLOW_TASK_ERROR\s*\|\s*/i, '')
    .replace(/^FLOW_TASK_ERROR:\s*/i, '')
    .replace(/FLOW_TASK_ERROR/gi, '')
    .replace(/Google\s*Flow/gi, 'Hệ thống AI')
    .replace(/\bFlow\b/g, 'Hệ thống AI')
    .replace(/chính sách an toàn của Google/gi, 'tiêu chuẩn an toàn của hệ thống')
    .replace(/bị Google giới hạn/gi, 'đang bận xử lý nhiều yêu cầu')
    .replace(/\bcủa Google\b/gi, 'của hệ thống')
    .replace(/\bGoogle\b/gi, 'hệ thống')
    .replace(/image\.aidancing\.net|aidancing\.net|Aidancing/gi, 'máy chủ AI')
    .replace(/api\.snapgen\.ai|snapgen\.ai|\bsnapgen\b/gi, 'máy chủ AI')
    .replace(/meo3-server|meo3\.cloud|\bmeo3\b/gi, 'hệ thống')
    .replace(/AutoClick[^:]*/gi, 'Hệ thống xử lý')
    .replace(/PyAutoGUI/gi, 'Hệ thống')
    .replace(/tải về máy tính/gi, 'trả về kết quả')
    .replace(/trên đĩa:?.*/gi, '')
    .replace(/sau\s+\d+(\.\d+)?s\.?$/i, '')
    .trim();
  return s || 'Đã xảy ra sự cố trong quá trình tạo tác phẩm. Hãy thử lại.';
};

const getTaskErrorText = (task) => {
  const raw = [task?.errorCode, task?.error].filter(Boolean).map(String).join(' | ');
  if (!raw) return 'Đã xảy ra sự cố không xác định.';
  if (/503|Site Maintenance|maintenance/i.test(raw)) return 'Máy chủ AI đang bảo trì hoặc nâng cấp hệ thống. Vui lòng thử lại sau ít phút.';
  if (/PROMPT_CONTENT_POLICY_VIOLATION|restricted content|sexual content|CONTENT_POLICY/i.test(raw)) {
    return 'Không thể tạo tác phẩm này do câu lệnh hoặc ảnh vi phạm tiêu chuẩn an toàn của hệ thống. Vui lòng điều chỉnh lại prompt.';
  }
  if (/CHILD_DANGER|PUBLIC_ERROR_MINOR/i.test(raw)) return 'Nội dung có yếu tố người chưa thành niên không phù hợp. Hãy đổi ảnh hoặc nội dung.';
  if (/AUDIO_FILTER|AUDIO_GENERATION_FILTERED/i.test(raw)) return 'Âm thanh bị bộ lọc từ chối. Hãy chỉnh prompt rồi thử lại.';
  if (/IP_INPUT_IMAGE|IP_PROHIBITED/i.test(raw)) return 'Ảnh đầu vào có thể chứa nội dung được bảo hộ. Hãy đổi ảnh khác.';
  if (/PROMINENT/i.test(raw)) return 'Ảnh có thể giống người nổi tiếng. Hãy đổi ảnh khác.';
  if (/PUBLIC_ERROR_SEXUAL/i.test(raw)) return 'Nội dung có yếu tố nhạy cảm và bị bộ lọc từ chối. Hãy đổi ảnh hoặc prompt.';
  if (/FLOW_TASK_ERROR|từ chối tạo|tiêu chuẩn an toàn|chính sách an toàn|DANGER_FILTER|UNSAFE|INAPPROPRIATE|SAFETY|MEDIA_GENERATION_STATUS_FILTERED/i.test(raw)) {
    return 'Không thể tạo tác phẩm này (hình ảnh hoặc nội dung câu lệnh chưa phù hợp với tiêu chuẩn an toàn của hệ thống). Vui lòng đổi ảnh hoặc điều chỉnh nội dung rồi thử lại.';
  }
  if (/VIDEO_DOWNLOAD_FAILED|IMAGE_URL_CAPTURE_FAILED|IMAGE_UPLOAD_R2_FAILED|Could not capture URL|Upload R2 failed|No successful media generated|không tồn tại trên đĩa|chưa lưu được kết quả/i.test(raw)) return 'Tác phẩm đã xử lý nhưng hệ thống chưa lưu được kết quả. Hãy bấm Thử lại.';
  if (/TIMED_OUT|TIMEOUT|timeout|quá thời gian chờ/i.test(raw)) return 'Hệ thống xử lý quá thời gian chờ. Hãy bấm Thử lại.';
  if (/Generation job finished with state: FAILED/i.test(raw)) return 'Tiến trình tạo bị gián đoạn trên máy chủ. Hãy bấm Thử lại.';
  if (/UNUSUAL_ACTIVITY|reCAPTCHA|PERMISSION_DENIED/i.test(raw)) return 'Hệ thống đang bận xử lý nhiều yêu cầu. Hãy chờ khoảng 30 giây rồi thử lại.';
  if (/OAuth token|capture token|UNAUTHENTICATED|\b401\b/i.test(raw)) return 'Phiên kết nối của máy chủ tạm thời bị gián đoạn. Hãy thử lại sau.';
  if (/QUOTA|RESOURCE_EXHAUSTED|\b429\b/i.test(raw)) return 'Hạn mức xử lý của hệ thống đang tạm đầy. Hãy thử lại sau.';
  if (/Requested entity was not found|\bNOT_FOUND\b|\b404\b/i.test(raw)) return 'Mẫu AI tạm thời không khả dụng. Hãy thử lại sau.';
  if (/\bINTERNAL\b|Internal error|INTERNAL_ERROR|AutoClick/i.test(raw)) return 'Hệ thống đang quá tải hoặc gặp sự cố tạm thời. Hãy bấm Thử lại.';
  return sanitizeDisplayError(task?.error || raw);
};

const canRetryTask = (task) => {
  if (task?.status !== 'failed' || (Number(task.retryCount) || 0) >= TASK_RETRY_LIMIT) return false;
  const raw = [task.errorCode, task.error].filter(Boolean).map(String).join(' | ');
  if (/CHILD_DANGER|PUBLIC_ERROR_MINOR|AUDIO_FILTER|AUDIO_GENERATION_FILTERED|IP_INPUT_IMAGE|IP_PROHIBITED|PROMINENT|PUBLIC_ERROR_SEXUAL|DANGER_FILTER|UNSAFE|INAPPROPRIATE|SAFETY|MEDIA_GENERATION_STATUS_FILTERED/i.test(raw)) return false;
  return /INTERNAL|TIMED_OUT|TIMEOUT|timeout|VIDEO_DOWNLOAD_FAILED|IMAGE_URL_CAPTURE_FAILED|IMAGE_UPLOAD_R2_FAILED|Generation job finished with state: FAILED|UNUSUAL_ACTIVITY|reCAPTCHA|PERMISSION_DENIED|OAuth token|capture token|UNAUTHENTICATED|\b401\b|QUOTA|RESOURCE_EXHAUSTED|\b429\b|Requested entity was not found|\bNOT_FOUND\b|\b404\b|Could not capture URL|Upload R2 failed|No successful media generated/i.test(raw);
};

const createEmptyAutoToolCharacter = () => ({
  name: '',
  age: '',
  description: '',
  imageUrl: '',
  file: null,
  previewUrl: ''
});

const createEmptyAutoToolScene = () => ({
  title: '',
  imagePrompt: '',
  videoPrompt: ''
});

const EMPTY_AUTO_TOOL_STYLE = {
  artStyle: '',
  colorPalette: '',
  mood: '',
  lighting: '',
  camera: ''
};

const createEmptyDramaCharacter = () => ({
  name: '',
  age: '',
  role: '',
  description: '',
  voiceIndex: 0
});

const createEmptyDramaScene = () => ({
  title: '',
  description: '',
  imagePrompt: '',
  endImagePrompt: '',
  videoPrompt: '',
  startImageUrl: '',
  imageUrl: '',
  endImageUrl: '',
  dialogue: [{ speaker: '', text: '' }]
});

const normalizeDramaScript = (script) => {
  if (!script) return null;
  return {
    ...script,
    id: script.id || null,
    topic: script.topic || '',
    title: script.title || '',
    channelType: script.channelType || 'drama',
    characters: Array.isArray(script.characters) ? script.characters.slice(0, 3).map((character, index) => ({
      name: character.name || '',
      age: character.age ?? '',
      role: character.role || '',
      description: character.description || '',
      voiceIndex: character.voiceIndex !== undefined && character.voiceIndex !== null ? Number(character.voiceIndex) : index
    })) : [],
    baseImagePrompt: script.baseImagePrompt || '',
    scenes: Array.isArray(script.scenes) ? script.scenes.map(scene => ({
      title: scene.title || '',
      description: scene.description || '',
      imagePrompt: scene.imagePrompt || '',
      endImagePrompt: scene.endImagePrompt || '',
      videoPrompt: scene.videoPrompt || '',
      imageUrl: scene.imageUrl || scene.startImageUrl || '',
      startImageUrl: scene.startImageUrl || scene.imageUrl || '',
      endImageUrl: scene.endImageUrl || '',
      videoUrl: scene.videoUrl || '',
      imageTaskId: scene.imageTaskId || '',
      startImageTaskId: scene.startImageTaskId || scene.imageTaskId || '',
      endImageTaskId: scene.endImageTaskId || '',
      videoTaskId: scene.videoTaskId || '',
      imageStatus: scene.imageStatus || '',
      startImageStatus: scene.startImageStatus || scene.imageStatus || '',
      endImageStatus: scene.endImageStatus || '',
      videoStatus: scene.videoStatus || '',
      dialogue: Array.isArray(scene.dialogue) ? scene.dialogue.map(line => ({
        speaker: line.speaker || '',
        text: line.text || ''
      })) : []
    })) : [],
    episodes: Array.isArray(script.episodes) ? script.episodes : [],
    status: script.status || 'draft',
    updatedAt: script.updatedAt || 0
  };
};

const normalizeAutoToolProject = (project) => {
  if (!project) return null;
  const sourceCharacters = Array.isArray(project.characters) ? project.characters : [];
  const imageUrls = Array.isArray(project.characterImageUrls) ? project.characterImageUrls : [];
  return {
    ...project,
    id: project.id || null,
    name: project.name || '',
    overview: project.overview || '',
    mode: project.mode === 'standalone' ? 'standalone' : 'series',
    characters: sourceCharacters.slice(0, 3).map((character, index) => ({
      name: character.name || '',
      age: character.age ?? '',
      description: character.description || '',
      imageUrl: character.imageUrl || imageUrls[index] || '',
      file: null,
      previewUrl: ''
    })),
    characterImageUrls: sourceCharacters.slice(0, 3).map((character, index) => character.imageUrl || imageUrls[index] || ''),
    style: {
      artStyle: project.style?.artStyle || '',
      colorPalette: project.style?.colorPalette || '',
      mood: project.style?.mood || '',
      lighting: project.style?.lighting || '',
      camera: project.style?.camera || ''
    },
    scenes: Array.isArray(project.scenes) ? project.scenes.map(scene => ({
      title: scene.title || '',
      imagePrompt: scene.imagePrompt || '',
      videoPrompt: scene.videoPrompt || ''
    })) : [],
    episodeCount: Number(project.episodeCount) || 0,
    episodes: Array.isArray(project.episodes) ? project.episodes : []
  };
};

let meowPlayedOnce = false;

const playMeowOnce = () => {
  if (meowPlayedOnce) return;
  meowPlayedOnce = true;
  try {
    const audio = new Audio('/meo.mp3');
    audio.play().catch(e => console.log("Audio play blocked by browser:", e));
  } catch (e) {
    console.warn("Audio play failed:", e);
  }
};

const BG_PRESETS = [
  {
    name: 'Ví dụ 1: Phòng ngủ Hàn Quốc sang trọng',
    prompt: 'a luxurious modern Korean-style bedroom with a large floor-to-ceiling window, soft natural daylight, elegant beige and cream tones, minimalist furniture, marble and wood accents, warm LED ambient lighting, and a clean premium aesthetic.'
  },
  {
    name: 'Ví dụ 2: Studio Hàn Quốc sáng trắng',
    prompt: 'a bright minimalist Korean-style studio interior with soft white walls, light wood furniture, sheer curtains, clean styling, subtle decor, and soft daylight coming from a large window.'
  },
  {
    name: 'Ví dụ 3: Căn hộ luxury kiểu khách sạn',
    prompt: 'a luxury hotel-style bedroom with beige marble walls, a large upholstered bed, warm indirect LED lighting, elegant wood panels, floor-to-ceiling curtains, and a refined modern premium atmosphere.'
  },
  {
    name: 'Ví dụ 4: Phòng ngủ view thành phố (Phòng thay đồ luxury)',
    prompt: 'a high-end walk-in closet interior with warm lighting, wood cabinetry, soft beige walls, a large mirror, elegant shelving, and a clean luxury Korean aesthetic.'
  },
  {
    name: 'Ví dụ 5: Background khác hẳn nhưng vẫn sang',
    prompt: 'a high-end walk-in closet interior with warm lighting, wood cabinetry, soft beige walls, a large mirror, elegant shelving, and a clean luxury Korean aesthetic.'
  },
  {
    name: 'Ví dụ 6: Quán cafe ngoài trời kiểu Hàn Quốc',
    prompt: 'a stylish outdoor Korean-style cafe terrace with cream umbrellas, wooden tables, beige chairs, soft natural daylight, green plants, minimalist decor, and a cozy premium lifestyle aesthetic.'
  },
  {
    name: 'Ví dụ 7: Đường phố Seoul buổi chiều',
    prompt: 'a modern Seoul street during golden hour with warm sunlight, clean sidewalks, elegant buildings, neutral beige tones, subtle greenery, soft shadows, and a premium Korean fashion photography vibe.'
  },
  {
    name: 'Ví dụ 8: Ban công luxury view thành phố',
    prompt: 'a luxury apartment balcony with a wide city skyline view, glass railing, beige outdoor sofa, soft natural daylight, minimalist decor, warm wood accents, and a clean high-end Korean lifestyle aesthetic.'
  },
  {
    name: 'Ví dụ 9: Rooftop Hàn Quốc sang trọng',
    prompt: 'a modern Korean rooftop terrace with city view, warm LED ambient lighting, beige lounge seating, green plants, glass railing, soft evening sky, and a clean premium atmosphere.'
  },
  {
    name: 'Ví dụ 10: Sân vườn biệt thự',
    prompt: 'a luxurious villa garden with manicured greenery, stone pathway, beige outdoor furniture, warm natural sunlight, elegant landscaping, soft shadows, and a clean premium resort-like aesthetic.'
  },
  {
    name: 'Ví dụ 11: Lối vào khách sạn 5 sao',
    prompt: 'a luxury hotel entrance walkway with marble flooring, elegant glass doors, warm ambient lighting, beige and gold tones, green plants, clean architecture, and a high-end fashion editorial atmosphere.'
  },
  {
    name: 'Ví dụ 12: Công viên Hàn Quốc mùa xuân',
    prompt: 'a beautiful Korean park in spring with cherry blossom trees, a clean walking path, fresh greenery, soft pastel tones, gentle natural sunlight, and a romantic elegant outdoor atmosphere.'
  },
  {
    name: 'Ví dụ 13: Bãi biển resort sang nhẹ',
    prompt: 'a quiet luxury beachside resort setting with soft white sand, gentle ocean view, cream lounge chairs, beige umbrellas, warm natural sunlight, and a clean elegant premium vacation aesthetic.'
  },
  {
    name: 'Ví dụ 14: Khu phố cổ Hanok Hàn Quốc',
    prompt: 'a charming Korean hanok-style street with traditional wooden architecture, clean stone path, soft daylight, beige and natural wood tones, elegant cultural atmosphere, and a modern premium feel.'
  },
  {
    name: 'Ví dụ 15: Vườn hoa nhẹ nhàng',
    prompt: 'a soft outdoor flower garden with pastel flowers, green bushes, a clean stone pathway, natural daylight, gentle breeze atmosphere, romantic Korean photography style, and a fresh feminine aesthetic.'
  },
  {
    name: 'Ví dụ 16: Phố mua sắm luxury',
    prompt: 'a high-end shopping street with elegant storefronts, clean glass windows, beige stone pavement, soft natural daylight, minimalist luxury branding atmosphere, and a premium Korean street-style fashion vibe.'
  },
  {
    name: 'Ví dụ 17: Cầu thang ngoài trời sang trọng',
    prompt: 'an elegant outdoor staircase with beige stone steps, modern architecture, green plants, soft daylight, clean shadows, marble and wood accents, and a luxurious Korean editorial photography aesthetic.'
  },
  {
    name: 'Ví dụ 18: Khu nghỉ dưỡng trên núi',
    prompt: 'a peaceful luxury mountain resort terrace with wooden flooring, glass railing, soft natural daylight, distant mountain view, beige outdoor furniture, warm neutral tones, and a clean premium retreat atmosphere.'
  },
  {
    name: 'Ví dụ 19: Hồ bơi villa cao cấp',
    prompt: 'a luxury villa poolside setting with a clean blue swimming pool, beige lounge chairs, marble flooring, warm sunlight, minimalist architecture, green plants, and a premium resort-style aesthetic.'
  },
  {
    name: 'Ví dụ 20: Sân trước căn hộ hiện đại',
    prompt: 'a modern Korean apartment outdoor courtyard with clean stone pavement, beige building facade, minimalist landscaping, soft daylight, warm neutral tones, and a refined high-end residential atmosphere.'
  }
];

const MEO_COMPOSER_TOOLS = [
  {
    id: 'text-to-video',
    icon: Wand2,
    accent: '#38bdf8',
    accentBg: 'rgba(56, 189, 248, 0.16)',
    accentBorder: 'rgba(56, 189, 248, 0.38)',
    label: 'Video/Ảnh tự do',
    videoPlaceholder: 'Mô tả video bạn muốn tạo... (Nhấn Ctrl+V dán ảnh trực tiếp)',
    imagePlaceholder: 'Mô tả hình ảnh bạn muốn tạo... (Nhấn Ctrl+V dán ảnh trực tiếp)',
    promptPrefix: '',
    badgeText: '',
  },
  {
    id: 'reverse-video',
    icon: Wand2,
    accent: '#fbbf24',
    accentBg: 'rgba(251, 191, 36, 0.16)',
    accentBorder: 'rgba(251, 191, 36, 0.38)',
    label: 'Tạo Prompt',
    videoPlaceholder: 'Mô tả ý tưởng video bạn muốn làm... (VD: cô gái uống cà phê ngắm mưa lúc hoàng hôn)',
    imagePlaceholder: 'Mô tả ý tưởng hình ảnh bạn muốn tạo...',
    promptPrefix: '',
    badgeText: 'Chế độ Tạo Prompt AI (Trò chuyện AI & Bóc tách Video mẫu)',
  },
  {
    id: 'mother-in-law',
    icon: Clapperboard,
    accent: '#c084fc',
    accentBg: 'rgba(192, 132, 252, 0.16)',
    accentBorder: 'rgba(192, 132, 252, 0.36)',
    label: 'Mẹ chồng nàng dâu',
    videoPlaceholder: 'Nhập tình huống Mẹ chồng nàng dâu... (VD: Mẹ chồng lườm con dâu khi đang ăn cơm)',
    imagePlaceholder: 'Mô tả nhân vật / bối cảnh Mẹ chồng nàng dâu muốn tạo ảnh...',
    promptPrefix: 'Phong cách phim truyền hình Việt Nam, góc máy cận mặt căng thẳng: ',
    badgeText: 'Chế độ Drama gia đình Việt Nam',
  },
  {
    id: 'food-review',
    icon: UtensilsCrossed,
    accent: '#2dd4bf',
    accentBg: 'rgba(45, 212, 191, 0.16)',
    accentBorder: 'rgba(45, 212, 191, 0.36)',
    label: 'Review đồ ăn',
    videoPlaceholder: 'Nhập món ăn muốn review... (VD: Cận cảnh bát phở bò bốc khói nghi ngút, nước dùng sóng sánh)',
    imagePlaceholder: 'Mô tả món ăn muốn tạo ảnh... (VD: Bàn tiệc nướng BBQ Hàn Quốc xèo xèo hấp dẫn)',
    promptPrefix: 'Phong cách food review TikTok, góc máy macro, slow motion, màu sắc rực rỡ, hấp dẫn: ',
    badgeText: 'Chế độ Food Review cận cảnh hấp dẫn',
  },
  {
    id: 'fashion',
    icon: Shirt,
    accent: '#f472b6',
    accentBg: 'rgba(244, 114, 182, 0.16)',
    accentBorder: 'rgba(244, 114, 182, 0.36)',
    label: 'Thời trang trước gương',
    videoPlaceholder: 'Nhập trang phục & người mẫu... (VD: Người mẫu nữ mặc váy dạ hội đỏ bước đi trên sàn catwalk)',
    imagePlaceholder: 'Mô tả bộ trang phục / lookbook thời trang muốn tạo ảnh...',
    promptPrefix: 'Phong cách fashion lookbook, ánh sáng studio mờ ảo, người mẫu chuyên nghiệp: ',
    badgeText: 'Chế độ Thời trang trước gương (Tự thay đồ + Ghép cảnh)',
  },
  {
    id: 'product-ad',
    icon: ShoppingBag,
    accent: '#60a5fa',
    accentBg: 'rgba(96, 165, 250, 0.16)',
    accentBorder: 'rgba(96, 165, 250, 0.36)',
    label: 'Quảng cáo SP',
    videoPlaceholder: 'Nhập sản phẩm cần làm TVC... (VD: Chai nước hoa đặt trên mặt đá, tia nước bắn chậm sang trọng)',
    imagePlaceholder: 'Mô tả sản phẩm & bối cảnh studio muốn tạo ảnh quảng cáo...',
    promptPrefix: 'Phong cách TVC quảng cáo sản phẩm thương mại cao cấp, góc quay điện ảnh, ánh sáng studio sang trọng: ',
    badgeText: 'Chế độ TVC Quảng cáo sản phẩm',
  },
  {
    id: 'pixar-3d',
    icon: Box,
    accent: '#818cf8',
    accentBg: 'rgba(129, 140, 248, 0.16)',
    accentBorder: 'rgba(129, 140, 248, 0.36)',
    label: 'Hoạt hình 3D',
    videoPlaceholder: 'Nhập cảnh hoạt hình 3D... (VD: Chú mèo con mặc áo siêu nhân bay trên bầu trời)',
    imagePlaceholder: 'Mô tả nhân vật hoạt hình 3D Pixar dễ thương...',
    promptPrefix: 'Phong cách hoạt hình 3D Pixar Disney chất lượng cao, nhân vật biểu cảm dễ thương sống động, ánh sáng rực rỡ 4K: ',
    badgeText: 'Chế độ Hoạt hình 3D Pixar',
  },
];

const PROMPT_VIDEO_DURATIONS = [
  { value: 8, label: '8 giây', badge: '1 đoạn', minTierLabel: null },
  { value: 16, label: '16 giây', badge: '2 đoạn', minTierLabel: 'Gói 199k+' },
  { value: 24, label: '24 giây', badge: '3 đoạn', minTierLabel: 'Gói 299k+' },
  { value: 32, label: '32 giây', badge: '4 đoạn', minTierLabel: 'Gói 299k+' },
  { value: 40, label: '40 giây', badge: '5 đoạn', minTierLabel: 'Gói 299k+' },
  { value: 48, label: '48 giây', badge: '6 đoạn', minTierLabel: 'Gói 299k+' },
];

function App() {
  const [activeTab, setActiveTab] = useState(() => safeGetLocalStorage('activeTab') || 'video');
  const [activeComposerToolId, setActiveComposerToolId] = useState('text-to-video');
  const composerToolsScrollRef = useRef(null);
  const [canScrollToolsLeft, setCanScrollToolsLeft] = useState(false);
  const [canScrollToolsRight, setCanScrollToolsRight] = useState(true);
  const updateComposerToolsScroll = useCallback(() => {
    const el = composerToolsScrollRef.current;
    if (!el) return;
    setCanScrollToolsLeft(el.scrollLeft > 4);
    setCanScrollToolsRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);
  useEffect(() => {
    updateComposerToolsScroll();
    const timer = setTimeout(updateComposerToolsScroll, 150);
    window.addEventListener('resize', updateComposerToolsScroll);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('resize', updateComposerToolsScroll);
    };
  }, [updateComposerToolsScroll]);
  const activeComposerTool = MEO_COMPOSER_TOOLS.find(t => t.id === activeComposerToolId) || MEO_COMPOSER_TOOLS[0];
  const [prompt, setPrompt] = useState('');
  const [user, setUser] = useState(null);
  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [aspectRatio, setAspectRatio] = useState(() => safeGetLocalStorage('aspectRatio') || '9:16');
  const [startFile, setStartFile] = useState(null);
  const [endFile, setEndFile] = useState(null);
  const [refFiles, setRefFiles] = useState([]);
  const refFilesRef = useRef([]);
  useEffect(() => { refFilesRef.current = refFiles; }, [refFiles]);
  const [selectedRefUrls, setSelectedRefUrls] = useState([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [retryingTaskId, setRetryingTaskId] = useState(null);
  const [startLibraryUrl, setStartLibraryUrl] = useState(null);
  const [endLibraryUrl, setEndLibraryUrl] = useState(null);
  const [startUploadState, setStartUploadState] = useState(null); // null | 'uploading' | { url }
  const [endUploadState, setEndUploadState] = useState(null);
  const [refUploadStates, setRefUploadStates] = useState([]); // aligned with refFiles: null | 'uploading' | { url }
  const startUploadPromiseRef = useRef(null);
  const endUploadPromiseRef = useRef(null);
  const refUploadPromisesRef = useRef(new Map()); // file -> Promise<url>
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [showRatioMenu, setShowRatioMenu] = useState(false);
  const [showDurationMenu, setShowDurationMenu] = useState(false);
  const [addFileContext, setAddFileContext] = useState('ref'); // 'start' | 'end' | 'ref'
  const [showUserDropdown, setShowUserDropdown] = useState(false);
  const [userTier, setUserTier] = useState('free');
  const [userExpiryDate, setUserExpiryDate] = useState(null);
  const [userTrialVideoUsed, setUserTrialVideoUsed] = useState(false);
  const [userTrialImageUsed, setUserTrialImageUsed] = useState(false);
  const [pendingPayment, setPendingPayment] = useState(null);
  const [currentUserIsAdmin, setCurrentUserIsAdmin] = useState(false);
  const [currentUserHasDramaAccess, setCurrentUserHasDramaAccess] = useState(false);
  const [isAdminView, setIsAdminView] = useState(false);
  const [adminUsersList, setAdminUsersList] = useState([]);
  const [adminSearchQuery, setAdminSearchQuery] = useState('');
  const [adminTaskSearchQuery, setAdminTaskSearchQuery] = useState('');
  const [adminPaymentSearchQuery, setAdminPaymentSearchQuery] = useState('');
  const [adminTab, setAdminTab] = useState('users'); // 'users' | 'payments' | 'tasks'
  const [adminTasksList, setAdminTasksList] = useState([]);
  const [adminTaskFilter, setAdminTaskFilter] = useState('all');
  const [adminTasksLimit, setAdminTasksLimit] = useState(10);
  const [adminPaymentsList, setAdminPaymentsList] = useState([]);
  const [adminPaymentTab, setAdminPaymentTab] = useState('pending');
  const [adminPaymentFilter, setAdminPaymentFilter] = useState('all');
  const [adminPaymentsStats, setAdminPaymentsStats] = useState(null);
  const [adminPaymentsLimit, setAdminPaymentsLimit] = useState(10);
  const [adminUsersLimit, setAdminUsersLimit] = useState(10);
  const [simulateCode, setSimulateCode] = useState('');
  const [simulateAmount, setSimulateAmount] = useState('30000');
  const [simulateLoading, setSimulateLoading] = useState(false);
  const [showPricingModal, setShowPricingModal] = useState(false);
  const [pricingModalFromExpiry, setPricingModalFromExpiry] = useState(false);
  const [pricingModalBanner, setPricingModalBanner] = useState(null);
  const [toastMessage, setToastMessage] = useState(null);
  const toastTimerRef = useRef(null);
  const [limitError, setLimitError] = useState(null);
  const [selectedTierForPay, setSelectedTierForPay] = useState(null);
  const [isAudioView, setIsAudioView] = useState(false);
  const [audioVoices, setAudioVoices] = useState([]);
  const [audioSelectedVoice, setAudioSelectedVoice] = useState(null);
  const [audioText, setAudioText] = useState('');
  const [audioJobs, setAudioJobs] = useState([]);
  const [audioUsage, setAudioUsage] = useState({ used: 0, limit: 0, tier: 'free' });
  const [audioGenerating, setAudioGenerating] = useState(false);
  const [audioLoadingVoices, setAudioLoadingVoices] = useState(false);
  const [audioMsg, setAudioMsg] = useState(null);
  const [audioPreviewVoice, setAudioPreviewVoice] = useState(null);
  const [copiedAudioJobId, setCopiedAudioJobId] = useState(null);
  const [expandedAudioJobId, setExpandedAudioJobId] = useState(null);
  const [qrLoading, setQrLoading] = useState(true);
  const [videoDuration, setVideoDuration] = useState(8);
  const [isVerifyingPayment, setIsVerifyingPayment] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [userProfileLoaded, setUserProfileLoaded] = useState(false);
  const [activeLightboxMedia, setActiveLightboxMedia] = useState(null); // null or { type, mediaUrl, prompt }

  useEffect(() => {
    getMeoMetaCookies();
  }, []);

  // Khóa cuộn trang nền khi mở pop-up bảng giá / QR thanh toán để không bị trôi mất nút đóng (×) trên mobile
  useEffect(() => {
    if (!showPricingModal && !selectedTierForPay) return;
    const prevBodyOverflow = document.body.style.overflow;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevBodyOverflow;
      document.documentElement.style.overflow = prevHtmlOverflow;
    };
  }, [showPricingModal, selectedTierForPay]);

  useEffect(() => {
    if (!user?.uid) return;
    syncMeoMetaAdvancedMatching(user);
    syncMeoMetaContext({ user });
  }, [user?.uid, user?.email, user?.displayName]);

  useEffect(() => {
    if (showPricingModal) {
      trackTikTokEvent('open_pricing');
      const evId = `ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const atcData = {
        content_name: 'Bảng Giá Dịch Vụ meo3',
        content_category: 'Pricing Plans',
        content_type: 'product',
      };
      window.fbq?.('track', 'AddToCart', atcData, { eventID: evId });
      syncMeoMetaContext({ user, eventName: 'AddToCart', eventId: evId, customData: atcData });
      window.ttq?.track('AddToCart', {
        content_name: 'Bảng Giá Dịch Vụ meo3',
        content_category: 'Pricing Plans',
        content_type: 'product'
      });
    }
  }, [showPricingModal]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ref = params.get('ref');
    const utmSource = params.get('utm_source');
    
    let source = null;
    if (ref && ref.endsWith('_webview')) {
      source = ref.replace('_webview', '');
    } else if (utmSource) {
      if (/tiktok/i.test(utmSource)) source = 'tiktok';
      else if (/facebook|fb/i.test(utmSource)) source = 'facebook';
      else if (/zalo/i.test(utmSource)) source = 'zalo';
      else source = utmSource.toLowerCase();
    }

    if (source) {
      safeSetSessionStorage('is_from_tiktok', 'true');
      safeSetSessionStorage('webview_source', source);
      if (!safeGetLocalStorage('tracked_redirect')) {
        safeSetLocalStorage('tracked_redirect', 'true');
        fetch(`${API_BASE}/api/track/redirect?ref=${source}_webview`)
          .catch(err => console.error('Failed to send tracking redirect:', err));
      }
    }
  }, []);
  
  const [isTryOnView, setIsTryOnView] = useState(false);
  const [tryonPersonFile, setTryonPersonFile] = useState(null);
  const [tryonGarmentFile, setTryonGarmentFile] = useState(null);
  const [tryonDescription, setTryonDescription] = useState('');
  const [tryonModel, setTryonModel] = useState('nano_banana_pro');
  const [tryonAspectRatio, setTryonAspectRatio] = useState('9:16');
  const [tryonIsSubmitting, setTryonIsSubmitting] = useState(false);
  const [tryonPreserveBody, setTryonPreserveBody] = useState(true);
  const [tryonToolType, setTryonToolType] = useState('tryon'); // 'tryon' | 'clean_916' | 'swap_face' | 'change_bg' | 'brighten_skin'
  const [tryonSelectedBgPreset, setTryonSelectedBgPreset] = useState(BG_PRESETS[0].prompt);
  const [tryonCustomBgDescription, setTryonCustomBgDescription] = useState('');
  const [isAutoToolView, setIsAutoToolView] = useState(false);
  const [autoToolProjects, setAutoToolProjects] = useState([]);
  const [autoToolProjectsLoading, setAutoToolProjectsLoading] = useState(false);
  const [autoToolProject, setAutoToolProject] = useState(null);
  const [autoToolProjectLoading, setAutoToolProjectLoading] = useState(false);
  const [autoToolStep, setAutoToolStep] = useState(1);
  const [autoToolTopic, setAutoToolTopic] = useState('');
  const [autoToolCharacters, setAutoToolCharacters] = useState([createEmptyAutoToolCharacter()]);
  const [autoToolStyle, setAutoToolStyle] = useState(EMPTY_AUTO_TOOL_STYLE);
  const [autoToolScenes, setAutoToolScenes] = useState([]);
  const [autoToolEpisodeTitle, setAutoToolEpisodeTitle] = useState('');
  const [autoToolSaving, setAutoToolSaving] = useState(false);
  const [autoToolAiLoading, setAutoToolAiLoading] = useState(null);
  const [autoToolCreating, setAutoToolCreating] = useState(false);
  const [autoToolJobId, setAutoToolJobId] = useState(null);
  const [autoToolJob, setAutoToolJob] = useState(null);
  const [autoToolError, setAutoToolError] = useState(null);
  const autoToolCharactersRef = useRef(autoToolCharacters);
  const previousPendingPaymentRef = useRef(undefined);

  const [isDramaView, setIsDramaView] = useState(false);
  const [isToolsView, setIsToolsView] = useState(false);
  const [isMergeVideoView, setIsMergeVideoView] = useState(false);
  const [mergeVideoFiles, setMergeVideoFiles] = useState([]); // Array of { id, file, name, previewUrl }
  const [isMergingVideo, setIsMergingVideo] = useState(false);
  const [mergedVideoUrl, setMergedVideoUrl] = useState(null);
  const [mergeError, setMergeError] = useState(null);
  const [isLibraryPopupOpen, setIsLibraryPopupOpen] = useState(false);
  const [activePreviewIndex, setActivePreviewIndex] = useState(0);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [toolsBtnPosition, setToolsBtnPosition] = useState({ x: window.innerWidth - 73, y: window.innerHeight - 330 });
  const isDraggingToolsBtn = useRef(false);
  const toolsBtnDragStart = useRef({ x: 0, y: 0, posX: 0, posY: 0 });
  const hasDraggedToolsBtn = useRef(false);
  const [dramaScripts, setDramaScripts] = useState([]);
  const [channelType, setChannelType] = useState('drama');
  const [dramaScriptsLoading, setDramaScriptsLoading] = useState(false);
  const [dramaScript, setDramaScript] = useState(null);
  const [dramaScriptSavedState, setDramaScriptSavedState] = useState(null);
  const [dramaScriptLoading, setDramaScriptLoading] = useState(false);
  const [dramaTopic, setDramaTopic] = useState('');
  const [dramaSaving, setDramaSaving] = useState(false);
  const [dramaAiLoading, setDramaAiLoading] = useState(false);
  const [dramaCreating, setDramaCreating] = useState(false);
  const [dramaJobId, setDramaJobId] = useState(null);
  const [dramaJob, setDramaJob] = useState(null);
  const [dramaError, setDramaError] = useState(null);
  const [dramaVoices, setDramaVoices] = useState([]);
  const [dramaSceneBusy, setDramaSceneBusy] = useState({});

  const releaseAutoToolPreviews = () => {
    autoToolCharactersRef.current.forEach(character => {
      if (character.previewUrl) URL.revokeObjectURL(character.previewUrl);
    });
  };

  const applyAutoToolDraft = (project) => {
    releaseAutoToolPreviews();
    const normalized = normalizeAutoToolProject(project);
    if (!normalized) {
      setAutoToolTopic('');
      setAutoToolCharacters([createEmptyAutoToolCharacter()]);
      setAutoToolStyle(EMPTY_AUTO_TOOL_STYLE);
      setAutoToolScenes([]);
      setAutoToolEpisodeTitle('');
      return;
    }
    setAutoToolTopic(normalized.overview || '');
    const characters = normalized.characters.length
      ? normalized.characters
      : [createEmptyAutoToolCharacter()];
    autoToolCharactersRef.current = characters;
    setAutoToolCharacters(characters);
    setAutoToolStyle(normalized.style);
    setAutoToolScenes(normalized.scenes.length ? normalized.scenes : []);
    setAutoToolEpisodeTitle('');
  };

  useEffect(() => {
    autoToolCharactersRef.current = autoToolCharacters;
  }, [autoToolCharacters]);

  useEffect(() => () => {
    autoToolCharactersRef.current.forEach(character => {
      if (character.previewUrl) URL.revokeObjectURL(character.previewUrl);
    });
  }, []);

  // Play cat meow sound once, only on the login screen (when not logged in)
  useEffect(() => {
    if (user) return;

    const handleFirstInteraction = () => {
      playMeowOnce();
      window.removeEventListener('click', handleFirstInteraction);
      window.removeEventListener('touchstart', handleFirstInteraction);
    };

    window.addEventListener('click', handleFirstInteraction);
    window.addEventListener('touchstart', handleFirstInteraction);

    return () => {
      window.removeEventListener('click', handleFirstInteraction);
      window.removeEventListener('touchstart', handleFirstInteraction);
    };
  }, [user]);

  // User Document / Subscription Listener
  useEffect(() => {
    if (!user) {
      setUserTier('free');
      setUserExpiryDate(null);
      setPendingPayment(null);
      setUserProfileLoaded(false);
      previousPendingPaymentRef.current = undefined;
      return;
    }
    previousPendingPaymentRef.current = undefined;

    let isCancelled = false;

    const fetchSubscription = async () => {
      try {
        const token = await user.getIdToken();
        const res = await fetch(`${API_BASE}/api/auth/me`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (!res.ok) throw new Error('Failed to fetch auth/me');
        const json = await res.json();
        if (isCancelled) return;

        const sub = json.subscription || {};
        const emailIsAdmin = user.email && user.email.toLowerCase().includes('traderfinn0312');
        const isAdmin = sub.isAdmin || emailIsAdmin || false;

        setUserTier(sub.tier || 'free');
        setCurrentUserIsAdmin(isAdmin);
        setCurrentUserHasDramaAccess(sub.hasDramaVideoAccess || isAdmin || false);

        if (sub.activePackage?.created_at) {
          const exp = new Date(sub.activePackage.created_at).getTime() + 30 * 24 * 60 * 60 * 1000;
          setUserExpiryDate(exp);
        } else {
          setUserExpiryDate(null);
        }
        setUserProfileLoaded(true);
      } catch (err) {
        console.warn('Fetch subscription error:', err);
        if (!isCancelled) {
          const emailIsAdmin = user.email && user.email.toLowerCase().includes('traderfinn0312');
          setCurrentUserIsAdmin(emailIsAdmin || false);
          setCurrentUserHasDramaAccess(emailIsAdmin || false);
          setUserProfileLoaded(true);
        }
      }
    };

    fetchSubscription();

    // Polling định kỳ kiểm tra gói cước từ Supabase
    const interval = setInterval(fetchSubscription, 10000);

    return () => {
      isCancelled = true;
      clearInterval(interval);
    };
  }, [user]);

  // Listen to hash changes and guard admin-only views.
  useEffect(() => {
    const handleHashChange = () => {
      const hash = window.location.hash;
      const isHashAdmin = hash === '#admin';
      const isHashAutoTool = hash === '#autotool';
      const isHashTryOn = hash === '#tryon';
      const isHashAudio = hash === '#audio';
      const isHashDrama = hash === '#drama';
      const isHashSumo = hash === '#sumo';
      const isHashTools = hash === '#tools';
      const isHashMergeVideo = hash === '#merge-video';
      
      if (isHashAdmin || isHashAutoTool) {
        if (!user) {
          window.location.hash = '';
          setIsAdminView(false);
          setIsAutoToolView(false);
          return;
        }
        if (userProfileLoaded && !currentUserIsAdmin) {
          window.location.hash = '';
          setIsAdminView(false);
          setIsAutoToolView(false);
          alert("Bạn không có quyền truy cập trang quản trị!");
          return;
        }
      }

      if (isHashDrama || isHashSumo) {
        if (!user) {
          window.location.hash = '';
          setIsDramaView(false);
          return;
        }
        if (userProfileLoaded && !currentUserHasDramaAccess) {
          window.location.hash = '';
          setIsDramaView(false);
          setPricingModalBanner('Gói của bạn không có quyền truy cập! Vui lòng đăng ký hoặc nâng cấp gói 499k/1 tháng để được mở hết quyền.');
          setShowPricingModal(true);
          return;
        }
        const targetChannel = isHashSumo ? 'sumo' : 'drama';
        setChannelType(targetChannel);
        setDramaScript(current => {
          if (current) {
            const scriptChannel = current.channelType || 'drama';
            if (scriptChannel !== targetChannel) {
              return null;
            }
          }
          return current;
        });
      }

      if (isHashMergeVideo) {
        if (!user) {
          window.location.hash = '';
          setIsMergeVideoView(false);
          return;
        }
      }

      setIsAdminView(isHashAdmin);
      setIsAutoToolView(isHashAutoTool);
      setIsTryOnView(isHashTryOn);
      setIsAudioView(isHashAudio);
      setIsDramaView(isHashDrama || isHashSumo);
      setIsToolsView(isHashTools);
      setIsMergeVideoView(isHashMergeVideo);

      if (hash && hash !== '') {
        const viewName = isHashAdmin ? 'Quản trị' :
                         isHashAutoTool ? 'Tự động tạo video' :
                         isHashTryOn ? 'Thay đồ hàng loạt (Try-On)' :
                         isHashAudio ? 'Dựng Audio & Lồng tiếng' :
                         isHashDrama ? 'Kênh Mẹ Chồng Nàng Dâu' :
                         isHashSumo ? 'Kênh Gạc Hươu Sumo' :
                         isHashMergeVideo ? 'Ghép nối video' :
                         isHashTools ? 'Danh mục công cụ AI' : 'Trang chủ';
        window.fbq?.('track', 'ViewContent', {
          content_name: viewName,
          content_category: 'AI Tools Platform'
        });
        window.ttq?.track('ViewContent', {
          content_name: viewName,
          content_category: 'AI Tools Platform'
        });
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    handleHashChange();
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [user, userProfileLoaded, currentUserIsAdmin, currentUserHasDramaAccess]);

  // Handle dragging for the floating Tools button
  useEffect(() => {
    const handleMove = (clientX, clientY) => {
      if (!isDraggingToolsBtn.current) return;
      const deltaX = clientX - toolsBtnDragStart.current.x;
      const deltaY = clientY - toolsBtnDragStart.current.y;
      
      if (Math.abs(deltaX) > 5 || Math.abs(deltaY) > 5) {
        hasDraggedToolsBtn.current = true;
      }
      
      // Calculate new position
      let newX = toolsBtnDragStart.current.posX + deltaX;
      let newY = toolsBtnDragStart.current.posY + deltaY;
      
      // Boundaries check (keep it inside viewport, above the bottom input area)
      const btnWidth = 58;
      const btnHeight = 108;
      const bottomLimit = window.innerHeight - 190 - btnHeight - 5; // Sit 5px above the bottom input area
      newX = Math.max(10, Math.min(window.innerWidth - btnWidth - 10, newX));
      newY = Math.max(10, Math.min(bottomLimit, newY));
      
      setToolsBtnPosition({ x: newX, y: newY });
    };

    const onMouseMove = (e) => handleMove(e.clientX, e.clientY);
    const onTouchMove = (e) => {
      if (e.touches && e.touches[0]) {
        handleMove(e.touches[0].clientX, e.touches[0].clientY);
      }
    };

    const onEnd = () => {
      isDraggingToolsBtn.current = false;
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('touchend', onEnd);
    
    // Resize handler to keep button on-screen
    const handleResize = () => {
      setToolsBtnPosition(prev => {
        const btnWidth = 58;
        const btnHeight = 108;
        const bottomLimit = window.innerHeight - 190 - btnHeight - 5;
        const newX = Math.max(10, Math.min(window.innerWidth - btnWidth - 10, prev.x));
        const newY = Math.max(10, Math.min(bottomLimit, prev.y));
        return { x: newX, y: newY };
      });
    };
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  useEffect(() => {
    if (!isAutoToolView || !user || !userProfileLoaded || !currentUserIsAdmin) return;
    let cancelled = false;

    const fetchProjects = async () => {
      setAutoToolProjectsLoading(true);
      setAutoToolError(null);
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/autotool/projects`, {
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
        if (cancelled) return;
        setAutoToolProjects(Array.isArray(data.projects) ? data.projects.map(normalizeAutoToolProject) : []);
        setAutoToolProject(null);
        setAutoToolStep(1);
      } catch (error) {
        console.error('AutoTool projects loading failed:', error);
        if (!cancelled) {
          setAutoToolProjects([]);
          setAutoToolProject(null);
          setAutoToolError(error.message || 'Không thể tải danh sách project AutoTool.');
        }
      } finally {
        if (!cancelled) setAutoToolProjectsLoading(false);
      }
    };

    fetchProjects();
    return () => { cancelled = true; };
  }, [isAutoToolView, user, userProfileLoaded, currentUserIsAdmin]);

  useEffect(() => {
    if (!autoToolJobId || !user) return;
    let cancelled = false;
    let interval = null;

    const fetchJob = async () => {
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/autotool/jobs/${autoToolJobId}`, {
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
        if (!cancelled) {
          setAutoToolJob(data);
          setAutoToolError(null);
          if ((data.status === 'completed' || data.status === 'failed') && interval) {
            clearInterval(interval);
            interval = null;
          }
        }
      } catch (error) {
        console.error('AutoTool job listener failed:', error);
        if (!cancelled) setAutoToolError(error.message || 'Không thể theo dõi tiến trình công việc.');
      }
    };

    fetchJob();
    interval = setInterval(fetchJob, 3000);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [autoToolJobId, user]);

  // Load drama scripts + voices when entering Drama view
  useEffect(() => {
    if (!isDramaView || !user) return;
    let cancelled = false;

    const loadVoices = async () => {
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/audio/voices`, {
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
        if (!cancelled && Array.isArray(data.voices)) setDramaVoices(data.voices);
      } catch (error) {
        console.error('Drama voices load failed:', error);
      }
    };

    const loadScripts = async () => {
      setDramaScriptsLoading(true);
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/drama/scripts`, {
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
        if (!cancelled && Array.isArray(data.scripts)) {
          setDramaScripts(data.scripts.map(script => normalizeDramaScript({ ...script, id: script.id })));
        }
      } catch (error) {
        console.error('Drama scripts load failed:', error);
        if (!cancelled) setDramaError(error.message || 'Không thể tải danh sách kịch bản.');
      } finally {
        if (!cancelled) setDramaScriptsLoading(false);
      }
    };

    loadVoices();
    loadScripts();
    return () => { cancelled = true; };
  }, [isDramaView, user]);

  // Poll drama job progress
  useEffect(() => {
    if (!dramaJobId || !user) return;
    let cancelled = false;
    let interval = null;

    const fetchJob = async () => {
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/drama/jobs/${dramaJobId}`, {
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
        if (!cancelled) {
          setDramaJob(data);
          setDramaError(null);
          if ((data.status === 'completed' || data.status === 'failed') && interval) {
            clearInterval(interval);
            interval = null;
          }
        }
      } catch (error) {
        console.error('Drama job polling failed:', error);
        if (!cancelled) setDramaError(error.message || 'Không thể theo dõi tiến trình công việc.');
      }
    };

    fetchJob();
    interval = setInterval(fetchJob, 3000);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [dramaJobId, user]);

  // Fetch users list in Admin mode (paginated, or full when searching)
  useEffect(() => {
    if (!isAdminView) return;
    const q = adminSearchQuery.trim()
      ? query(collection(db, 'users'), orderBy('createdAt', 'desc'))
      : query(collection(db, 'users'), orderBy('createdAt', 'desc'), limit(adminUsersLimit));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list = [];
        snapshot.forEach(docSnap => {
          list.push({ id: docSnap.id, ...docSnap.data() });
        });
        setAdminUsersList(list);
      },
      (error) => {
        console.error("Admin users listener error:", error);
      }
    );
    return () => unsubscribe();
  }, [isAdminView, adminUsersLimit, adminSearchQuery]);

  // Fetch tasks list in Admin mode (paginated, or full when searching)
  useEffect(() => {
    if (!isAdminView) return;
    const q = adminTaskSearchQuery.trim()
      ? query(collection(db, 'tasks'), orderBy('createdAt', 'desc'))
      : query(collection(db, 'tasks'), orderBy('createdAt', 'desc'), limit(adminTasksLimit));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list = [];
        snapshot.forEach(docSnap => {
          list.push({ id: docSnap.id, ...docSnap.data() });
        });
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        setAdminTasksList(list);
      }, (error) => {
        console.error("Admin tasks listener error:", error);
      });
    return () => unsubscribe();
  }, [isAdminView, adminTasksLimit, adminTaskSearchQuery]);

  // Fetch payments list in Admin mode (paginated, or full when searching)
  useEffect(() => {
    if (!isAdminView) return;
    const q = adminPaymentSearchQuery.trim()
      ? query(collection(db, 'payments'), orderBy('createdAt', 'desc'))
      : query(collection(db, 'payments'), orderBy('createdAt', 'desc'), limit(adminPaymentsLimit));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list = [];
        snapshot.forEach(docSnap => {
          list.push({ id: docSnap.id, ...docSnap.data() });
        });
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        setAdminPaymentsList(list);
      }, (error) => {
        console.error("Admin payments listener error:", error);
      });
    return () => unsubscribe();
  }, [isAdminView, adminPaymentsLimit, adminPaymentSearchQuery]);

  // Fetch aggregate payment stats in Admin mode (single doc, cheap read)
  useEffect(() => {
    if (!isAdminView) return;
    const unsubscribe = onSnapshot(doc(db, 'stats', 'payments'), (docSnap) => {
      setAdminPaymentsStats(docSnap.exists ? docSnap.data() : null);
    }, (error) => {
      console.error("Admin payments stats listener error:", error);
    });
    return () => unsubscribe();
  }, [isAdminView]);

  // Real auto-redirect/success check
  useEffect(() => {
    if (selectedTierForPay && userTier === selectedTierForPay) {
      trackMeoFbPurchase({
        paymentCode: pendingPayment?.code || '',
        tier: selectedTierForPay,
        amount: pendingPayment?.amount || getUpgradeCost(selectedTierForPay),
      });
      setSelectedTierForPay(null);
      setPendingPayment(null);
      setShowPricingModal(false);
      alert("✨ Chúc mừng bạn! Giao dịch thanh toán đã hoàn tất và tài khoản của bạn đã được nâng cấp thành công. Bắt đầu sáng tạo thôi nào! 🎉");
    }
  }, [userTier, selectedTierForPay]);

  // Khi đang mở modal quét QR thanh toán, tăng tốc kiểm tra trạng thái mỗi 2 giây
  useEffect(() => {
    if (!selectedTierForPay || !user) return;
    let cancelled = false;

    const checkPaymentSuccess = async () => {
      try {
        // 1. Kiểm tra trực tiếp trạng thái của mã đơn nạp trên Supabase
        if (pendingPayment && pendingPayment.code) {
          const { data: topup, error: topupErr } = await supabase
            .from('topups')
            .select('status, package_id, amount')
            .eq('transfer_content', pendingPayment.code)
            .maybeSingle();

          if (!cancelled && topup && topup.status === 'success') {
            trackMeoFbPurchase({
              paymentCode: pendingPayment.code,
              tier: topup.package_id || selectedTierForPay,
              amount: Number(topup.amount || pendingPayment.amount || 0),
            });
            setSelectedTierForPay(null);
            setPendingPayment(null);
            setShowPricingModal(false);
            setUserTier(topup.package_id || selectedTierForPay);
            setUserExpiryDate(Date.now() + 30 * 24 * 60 * 60 * 1000);
            alert("✨ Chúc mừng bạn! Giao dịch thanh toán đã hoàn tất và tài khoản của bạn đã được nâng cấp thành công. Bắt đầu sáng tạo thôi nào! 🎉");
            return;
          }
        }

        // 2. Dự phòng kiểm tra qua endpoint auth/me
        const token = await user.getIdToken();
        const res = await fetch(`${API_BASE}/api/auth/me`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (!res.ok) return;
        const json = await res.json();
        if (cancelled) return;

        const sub = json.subscription || {};
        if (sub.tier && (sub.tier === selectedTierForPay || sub.isAdmin)) {
          if (sub.tier === selectedTierForPay) {
            setUserTier(sub.tier);
            if (sub.activePackage?.created_at) {
              const exp = new Date(sub.activePackage.created_at).getTime() + 30 * 24 * 60 * 60 * 1000;
              setUserExpiryDate(exp);
            }
          }
        }
      } catch (e) {
        // bỏ qua lỗi mạng tạm thời trong lúc poll
      }
    };

    const interval = setInterval(checkPaymentSuccess, 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [selectedTierForPay, pendingPayment, user]);

  // Close all dropdowns/popups when clicking outside them
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (ratioMenuRef.current && ratioMenuRef.current.contains(e.target)) return;
      if (durationMenuRef.current && durationMenuRef.current.contains(e.target)) return;
      if (addMenuRef.current && addMenuRef.current.contains(e.target)) return;
      if (userDropdownRef.current && userDropdownRef.current.contains(e.target)) return;
      setShowRatioMenu(false);
      setShowDurationMenu(false);
      setShowAddMenu(false);
      setShowUserDropdown(false);
    };
    document.addEventListener('pointerdown', handleClickOutside);
    return () => document.removeEventListener('pointerdown', handleClickOutside);
  }, []);

  const isSubExpired = !currentUserIsAdmin && userTier !== 'free' && userExpiryDate && userExpiryDate < Date.now();
  const hasUltra5xAccess = currentUserIsAdmin || (!isSubExpired && userTier === 'ultra_999k');
  const hasFullToolAccess =
    currentUserIsAdmin ||
    hasUltra5xAccess ||
    (!isSubExpired &&
      (currentUserHasDramaAccess ||
        userTier === 'master_499k' ||
        userTier === 'drama_500k' ||
        userTier === 'vip_399k'));
  const hasPrompt199kAccess =
    currentUserIsAdmin ||
    hasFullToolAccess ||
    (!isSubExpired &&
      ['premium_169k', 'premium_199k', 'pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'pro_499k', 'master_899k', 'ultra_999k'].includes(userTier));
  const hasPro299kAccess =
    currentUserIsAdmin ||
    hasFullToolAccess ||
    (!isSubExpired &&
      ['pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'pro_499k', 'master_899k', 'ultra_999k'].includes(userTier));
  const maxAllowedVideoDuration = hasPro299kAccess ? 48 : hasPrompt199kAccess ? 16 : 8;
  const hasAnyMonthlyAccess =
    currentUserIsAdmin ||
    hasFullToolAccess ||
    (!isSubExpired && Boolean(userTier && userTier !== 'free'));

  useEffect(() => {
    if (videoDuration > maxAllowedVideoDuration) {
      setVideoDuration(8);
    }
  }, [maxAllowedVideoDuration, videoDuration]);

  // States cho tính năng Tạo Prompt AI (Trò chuyện AI & Tách Prompt từ Video mẫu)
  const [promptGenSubTab, setPromptGenSubTab] = useState('chat');
  const [chatPromptMessages, setChatPromptMessages] = useState([
    {
      role: 'assistant',
      content: 'Xin chào! Tôi là Trợ lý Sáng tạo Prompt chuyên sâu cho Google Veo 3 (8s) và Tạo Ảnh AI. Hãy chia sẻ ý tưởng video của bạn (bối cảnh, nhân vật, hành động, phong cách mong muốn), tôi sẽ phân tích và sinh ra cặp Prompt Ảnh & Prompt Video tối ưu nhất cho bạn!',
    }
  ]);
  const [chatPromptInput, setChatPromptInput] = useState('');
  const [chatPromptInputImage, setChatPromptInputImage] = useState(null);
  const [chatPromptLoading, setChatPromptLoading] = useState(false);
  const chatPromptEndRef = useRef(null);
  const chatPromptFileInputRef = useRef(null);

  const handleChatPromptFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      showAccessDeniedToast('Vui lòng chọn file hình ảnh (JPG, PNG, WebP...)');
      return;
    }
    try {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const rawDataUrl = String(ev.target?.result || '');
        const img = new Image();
        img.onload = () => {
          let { width, height } = img;
          const maxDim = 1280;
          if (width > maxDim || height > maxDim) {
            if (width > height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.drawImage(img, 0, 0, width, height);
              setChatPromptInputImage(canvas.toDataURL('image/jpeg', 0.85));
              return;
            }
          }
          setChatPromptInputImage(rawDataUrl);
        };
        img.onerror = () => setChatPromptInputImage(rawDataUrl);
        img.src = rawDataUrl;
      };
      reader.readAsDataURL(file);
    } catch {
      showAccessDeniedToast('Không thể đọc file ảnh, vui lòng thử lại.');
    }
  };

  const handleSendChatPrompt = async (presetText) => {
    const textToSend = (presetText || chatPromptInput).trim();
    const imageToSend = chatPromptInputImage;
    if ((!textToSend && !imageToSend) || chatPromptLoading) return;
    if (!user?.uid) {
      showAccessDeniedToast('Vui lòng đăng nhập để sử dụng tính năng này.');
      return;
    }
    if (!hasPrompt199kAccess) {
      showAccessDeniedToast('Tính năng Tạo Prompt dành cho Gói Premium 199k/tháng trở lên!');
      setPricingModalBanner('Đăng ký hoặc nâng cấp từ Gói Premium 199k/tháng trở lên để mở khóa tính năng Tạo Prompt & Video thành Prompt!');
      setShowPricingModal(true);
      return;
    }

    const effectiveContent = textToSend || (imageToSend ? 'Tạo prompt ảnh & video từ ảnh mẫu này' : '');
    const newMsgs = [
      ...chatPromptMessages,
      {
        role: 'user',
        content: effectiveContent,
        imageUrl: imageToSend || undefined,
      }
    ];
    setChatPromptMessages(newMsgs);
    setChatPromptInput('');
    setChatPromptInputImage(null);
    if (chatPromptFileInputRef.current) chatPromptFileInputRef.current.value = '';
    setChatPromptLoading(true);

    try {
      const apiMessages = newMsgs.map(m => ({
        role: m.role,
        content: m.content || m.data?.reply || '',
        imageUrl: m.imageUrl || undefined,
      }));

      const res = await authFetch(user, `${API_BASE}/api/drama/chat-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: apiMessages,
          aspectRatio: aspectRatio || '9:16',
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (res.status === 402) {
        const msgText = json?.error || 'Tính năng Tạo Prompt chỉ dành cho Gói Premium 199k/tháng trở lên.';
        setPricingModalBanner(msgText);
        setShowPricingModal(true);
        return;
      }

      if (!res.ok || !json?.ok) {
        const errMsg = json?.error || 'Không thể tạo Prompt lúc này, vui lòng thử lại.';
        showAccessDeniedToast(errMsg);
        return;
      }

      const resData = json.data || {};
      setChatPromptMessages(prev => [
        ...prev,
        {
          role: 'assistant',
          content: resData.reply || 'Đã tạo xong Prompt tối ưu cho Veo 3 8s!',
          data: resData
        }
      ]);
      setTimeout(() => {
        chatPromptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      }, 100);
    } catch (err) {
      showAccessDeniedToast(err?.message || 'Lỗi kết nối khi gửi yêu cầu.');
    } finally {
      setChatPromptLoading(false);
    }
  };

  const handleResetChatPrompt = () => {
    setChatPromptMessages([
      {
        role: 'assistant',
        content: 'Xin chào! Tôi là Trợ lý Sáng tạo Prompt chuyên sâu cho Google Veo 3 (8s) và Tạo Ảnh AI. Hãy chia sẻ ý tưởng video của bạn (bối cảnh, nhân vật, hành động, phong cách mong muốn) hoặc bấm "Kèm ảnh" để gửi ảnh mẫu, tôi sẽ phân tích và sinh ra cặp Prompt Ảnh & Prompt Video tối ưu nhất cho bạn!',
      }
    ]);
    setChatPromptInput('');
    setChatPromptInputImage(null);
    if (chatPromptFileInputRef.current) chatPromptFileInputRef.current.value = '';
  };

  // States cho tính năng Tách Prompt từ Video (reverse-video / rea-video)
  const [reverseVideoFile, setReverseVideoFile] = useState(null);
  const [reverseVideoPreviewUrl, setReverseVideoPreviewUrl] = useState(null);
  const [reverseVideoNote, setReverseVideoNote] = useState('');
  const [reverseVideoAnalyzing, setReverseVideoAnalyzing] = useState(false);
  const [reverseVideoResult, setReverseVideoResult] = useState(null);
  const [reverseVideoError, setReverseVideoError] = useState(null);
  const reverseVideoInputRef = useRef(null);

  const MAX_REVERSE_VIDEO_BYTES = 200 * 1024 * 1024;
  const MAX_REVERSE_VIDEO_DURATION_SEC = 60.5;

  const readVideoDurationSec = (file) =>
    new Promise((resolve) => {
      if (typeof document === 'undefined') return resolve(null);
      const tempUrl = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.preload = 'metadata';
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        try {
          v.removeAttribute('src');
          v.load();
          URL.revokeObjectURL(tempUrl);
        } catch (_) {}
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), 5000);
      v.onloadedmetadata = () => {
        clearTimeout(timer);
        const d = v.duration;
        finish(Number.isFinite(d) && d > 0 ? d : null);
      };
      v.onerror = () => {
        clearTimeout(timer);
        finish(null);
      };
      v.src = tempUrl;
    });

  const handleSelectReverseVideoFile = async (file) => {
    if (reverseVideoPreviewUrl) {
      try {
        URL.revokeObjectURL(reverseVideoPreviewUrl);
      } catch (_) {}
    }
    if (!file) {
      setReverseVideoFile(null);
      setReverseVideoPreviewUrl(null);
      if (reverseVideoInputRef.current) reverseVideoInputRef.current.value = '';
      return;
    }
    if (file.size > MAX_REVERSE_VIDEO_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
      const errMsg = `Video không được vượt quá 200MB (video hiện tại ${sizeMb}MB). Vui lòng chọn video dưới 200MB!`;
      setReverseVideoFile(null);
      setReverseVideoPreviewUrl(null);
      setReverseVideoError(errMsg);
      if (reverseVideoInputRef.current) reverseVideoInputRef.current.value = '';
      showAccessDeniedToast(errMsg);
      return;
    }
    const dur = await readVideoDurationSec(file);
    if (dur !== null && dur > MAX_REVERSE_VIDEO_DURATION_SEC) {
      const errMsg = `Video mẫu chỉ hỗ trợ tối đa 60 giây (video bạn chọn dài ${Math.ceil(dur)} giây). Vui lòng chọn hoặc cắt ngắn video xuống tối đa 60 giây!`;
      setReverseVideoFile(null);
      setReverseVideoPreviewUrl(null);
      setReverseVideoError(errMsg);
      if (reverseVideoInputRef.current) reverseVideoInputRef.current.value = '';
      showAccessDeniedToast(errMsg);
      return;
    }
    setReverseVideoFile(file);
    setReverseVideoPreviewUrl(URL.createObjectURL(file));
    setReverseVideoError(null);
  };

  const handleAnalyzeReverseVideo = async () => {
    if (reverseVideoAnalyzing) return;
    if (!user?.uid) {
      showAccessDeniedToast('Vui lòng đăng nhập để sử dụng tính năng này.');
      return;
    }
    if (!hasPrompt199kAccess) {
      showAccessDeniedToast('Tính năng Video thành Prompt dành cho Gói Premium 199k/tháng trở lên!');
      setPricingModalBanner('Đăng ký hoặc nâng cấp từ Gói Premium 199k/tháng trở lên để mở khóa tính năng Tạo Prompt & Video thành Prompt!');
      setShowPricingModal(true);
      return;
    }
    if (!reverseVideoFile) {
      showAccessDeniedToast('Vui lòng chọn 1 video mẫu (.mp4, .mov, .webm) tối đa 60s để bóc tách Prompt!');
      reverseVideoInputRef.current?.click();
      return;
    }
    if (reverseVideoFile.size > MAX_REVERSE_VIDEO_BYTES) {
      const errMsg = 'Video không được vượt quá 200MB! Vui lòng chọn video dưới 200MB và tối đa 60 giây.';
      setReverseVideoError(errMsg);
      showAccessDeniedToast(errMsg);
      return;
    }
    const durCheck = await readVideoDurationSec(reverseVideoFile);
    if (durCheck !== null && durCheck > MAX_REVERSE_VIDEO_DURATION_SEC) {
      const errMsg = `Video mẫu chỉ hỗ trợ tối đa 60 giây (video bạn chọn dài ${Math.ceil(durCheck)} giây). Vui lòng cắt ngắn video xuống tối đa 60 giây!`;
      setReverseVideoError(errMsg);
      showAccessDeniedToast(errMsg);
      return;
    }
    setReverseVideoAnalyzing(true);
    setReverseVideoError(null);
    try {
      const fd = new FormData();
      fd.append('video', reverseVideoFile);
      fd.append('customNote', reverseVideoNote.trim());
      const res = await authFetch(user, `${API_BASE}/api/drama/reverse-video/analyze`, {
        method: 'POST',
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 402) {
        const msgText = data?.error || 'Tính năng Video thành Prompt chỉ dành cho Gói Premium 199k/tháng trở lên.';
        setPricingModalBanner(msgText);
        setShowPricingModal(true);
        return;
      }
      if (!res.ok || !data?.analysis) {
        const errMsg = data?.error || data?.detail || 'Không thể bóc tách video, vui lòng thử lại.';
        setReverseVideoError(errMsg);
        showAccessDeniedToast(errMsg);
        return;
      }
      setReverseVideoResult(data.analysis);
    } catch (err) {
      const errMsg = err?.message || 'Lỗi kết nối máy chủ khi phân tích video.';
      setReverseVideoError(errMsg);
      showAccessDeniedToast(errMsg);
    } finally {
      setReverseVideoAnalyzing(false);
    }
  };

  const showAccessDeniedToast = (msg) => {
    setToastMessage(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastMessage(null);
    }, 4500);
  };

  // ─── QUICK COMPOSER MULTI-SCENE TOOLS: Mẹ chồng nàng dâu, Review đồ ăn, Thời trang trước gương ───
  const [quickDramaGeneratingScript, setQuickDramaGeneratingScript] = useState(false);
  const [quickDramaCreatingVideo, setQuickDramaCreatingVideo] = useState(false);
  const [quickDramaCancelling, setQuickDramaCancelling] = useState(false);
  const [quickDramaJobId, setQuickDramaJobId] = useState(null);
  const [quickDramaJob, setQuickDramaJob] = useState(null);
  const [quickDramaScript, setQuickDramaScript] = useState(null);
  const [quickDramaError, setQuickDramaError] = useState(null);
  const quickDramaAbortRef = useRef(null);
  const [dramaTrialStatus, setDramaTrialStatus] = useState({
    hasFullAccess: false,
    hasPaidPackage: false,
    trialEligible: false,
    trialUsed: false,
    trialRemaining: 0,
    samplesReady: 0,
    loaded: false,
  });

  const hasDramaTrialRunning = Boolean(
    quickDramaJob &&
      String(quickDramaJob.id || '').startsWith('trial_') &&
      quickDramaJob.status !== 'completed' &&
      quickDramaJob.status !== 'failed'
  );
  const canUseDramaTrial = !hasFullToolAccess && (dramaTrialStatus.trialEligible || hasDramaTrialRunning);
  const hasMotherInLawAccess = hasFullToolAccess || canUseDramaTrial;

  const loadDramaTrialStatus = useCallback(async () => {
    if (!user?.uid) return;
    try {
      const res = await authFetch(user, `${API_BASE}/api/drama/trial-status`);
      if (!res.ok) return;
      const data = await res.json();
      setDramaTrialStatus({
        hasFullAccess: Boolean(data.hasFullAccess),
        hasPaidPackage: Boolean(data.hasPaidPackage),
        trialEligible: Boolean(data.trialEligible),
        trialUsed: Boolean(data.trialUsed),
        trialRemaining: Number(data.trialRemaining || 0),
        samplesReady: Number(data.samplesReady || 0),
        loaded: true,
      });
      if (data.activeTrialJob && !quickDramaJobId) {
        if (data.activeTrialScript) {
          setQuickDramaScript(normalizeDramaScript({ ...data.activeTrialScript, id: data.activeTrialScript.id }));
        }
        setQuickDramaJobId(data.activeTrialJob.id);
        setQuickDramaJob(data.activeTrialJob);
      }
    } catch (_) {}
  }, [user, quickDramaJobId]);

  useEffect(() => {
    loadDramaTrialStatus();
  }, [loadDramaTrialStatus, userTier]);

  useEffect(() => {
    if (activeComposerToolId !== 'mother-in-law' || !user?.uid || quickDramaJobId) return;
    if (!hasFullToolAccess) {
      loadDramaTrialStatus();
      return;
    }
    let cancelled = false;
    const checkRunningDramaJob = async () => {
      try {
        const res = await authFetch(user, `${API_BASE}/api/drama/scripts`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const scripts = data?.scripts || [];
        for (const sc of scripts.slice(0, 2)) {
          if (!sc?.id || cancelled) continue;
          const jobRes = await authFetch(user, `${API_BASE}/api/drama/scripts/${sc.id}/jobs/latest`);
          if (!jobRes.ok || cancelled) continue;
          const jobData = await jobRes.json();
          const job = jobData?.job;
          if (job && job.status !== 'completed' && job.status !== 'failed') {
            setQuickDramaScript(normalizeDramaScript({ ...sc, id: sc.id }));
            setQuickDramaJobId(job.id);
            setQuickDramaJob(job);
            break;
          }
        }
      } catch (_) {}
    };
    checkRunningDramaJob();
    return () => {
      cancelled = true;
    };
  }, [activeComposerToolId, hasFullToolAccess, user?.uid, quickDramaJobId, loadDramaTrialStatus]);

  useEffect(() => {
    if (!quickDramaJobId || !user?.uid) return;
    let cancelled = false;
    let interval = null;
    const isTrialJob = String(quickDramaJobId).startsWith('trial_');

    const pollQuickDramaJob = async () => {
      try {
        const res = await authFetch(user, `${API_BASE}/api/drama/jobs/${quickDramaJobId}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        setQuickDramaJob(data);
        if (Array.isArray(data.scenes) && data.scenes.length > 0 && data.scriptId) {
          setQuickDramaScript((prev) => (prev && prev.id === data.scriptId && prev.scenes?.length > 0)
            ? prev
            : normalizeDramaScript({ ...data, id: data.scriptId }));
        }
        if (data.status === 'completed' || data.status === 'failed') {
          if (interval) {
            clearInterval(interval);
            interval = null;
          }
          if (isTrialJob) {
            loadDramaTrialStatus();
          }
          if (data.status === 'failed') {
            const errMsg = typeof data.error === 'string' ? data.error : 'Tạo video thất bại, vui lòng thử lại.';
            setQuickDramaError(errMsg);
          }
        }
      } catch (_) {}
    };

    pollQuickDramaJob();
    interval = setInterval(pollQuickDramaJob, isTrialJob ? 3000 : 3500);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [quickDramaJobId, user?.uid, loadDramaTrialStatus]);

  const handleQuickDramaStart = async () => {
    if (
      quickDramaGeneratingScript ||
      quickDramaCreatingVideo ||
      (quickDramaJob && quickDramaJob.status !== 'completed' && quickDramaJob.status !== 'failed')
    ) {
      return;
    }

    if (!user?.uid) {
      showAccessDeniedToast('Vui lòng đăng nhập để tạo video.');
      return;
    }
    if (!hasMotherInLawAccess) {
      const msg = dramaTrialStatus.trialUsed
        ? 'Bạn đã sử dụng hết 1/1 lượt dùng thử Mẹ chồng nàng dâu! Đăng ký gói VIP 499k/1 tháng để tạo không giới hạn.'
        : 'Gói của bạn không có quyền truy cập! Đăng ký gói 499k/1 tháng để được mở hết quyền.';
      showAccessDeniedToast(msg);
      setPricingModalBanner(msg);
      setShowPricingModal(true);
      return;
    }

    const abortCtrl = new AbortController();
    quickDramaAbortRef.current = abortCtrl;
    setQuickDramaError(null);
    setQuickDramaJobId(null);
    setQuickDramaJob(null);
    setQuickDramaScript(null);
    setQuickDramaGeneratingScript(true);

    try {
      let startRes = null;
      let lastFetchErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          startRes = await authFetch(user, `${API_BASE}/api/drama/quick-start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ topic: '', channelType: 'drama' }),
            signal: abortCtrl.signal,
          });
          lastFetchErr = null;
          break;
        } catch (fetchErr) {
          if (fetchErr?.name === 'AbortError') throw fetchErr;
          lastFetchErr = fetchErr;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
        }
      }
      if (lastFetchErr || !startRes) {
        throw lastFetchErr || new Error('Mất kết nối tới máy chủ, vui lòng thử lại.');
      }

      const startData = await startRes.json().catch(() => ({}));

      if (startRes.status === 402 || startData.code === 'DRAMA_SUBSCRIPTION_REQUIRED' || startData.code === 'DRAMA_TRIAL_EXHAUSTED') {
        if (startData.code === 'DRAMA_TRIAL_EXHAUSTED') {
          loadDramaTrialStatus();
        }
        setPricingModalBanner(startData.error || 'Gói của bạn không có quyền truy cập! Vui lòng đăng ký hoặc nâng cấp gói 499k/1 tháng để được mở hết quyền.');
        setShowPricingModal(true);
        return;
      }
      if (startData.code === 'DRAMA_JOB_RUNNING' && startData.activeJob) {
        if (startData.activeScript) {
          setQuickDramaScript(normalizeDramaScript({ ...startData.activeScript, id: startData.activeScript.id }));
        }
        setQuickDramaJobId(startData.activeJob.id);
        setQuickDramaJob(startData.activeJob);
        showAccessDeniedToast(startData.error || 'Bạn đang có 1 video đang dựng.');
        return;
      }
      if (!startRes.ok) {
        throw new Error(startData.error || startData.detail || 'Không đủ điều kiện hoặc không thể bắt đầu tạo video.');
      }
      if (abortCtrl.signal.aborted) return;

      setQuickDramaJobId(startData.jobId);
      setQuickDramaJob(
        startData.job || {
          id: startData.jobId,
          scriptId: startData.scriptId || null,
          isTrial: Boolean(startData.isTrial),
          status: startData.status || 'generating_script',
          progress: 8,
          episodeNumber: startData.episodeNumber || 1,
          title: startData.title || 'Đang sáng tác kịch bản Mẹ chồng nàng dâu...',
          scenes: [],
        }
      );
      if (startData.isTrial) {
        loadDramaTrialStatus();
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      const rawMsg = String(err?.message || '');
      const errMsg = /load failed|failed to fetch|networkerror/i.test(rawMsg)
        ? 'Kết nối mạng tạm thời bị gián đoạn, vui lòng bấm Tạo video lại nhé!'
        : (rawMsg || 'Không thể tạo video, vui lòng thử lại.');
      setQuickDramaError(errMsg);
      showAccessDeniedToast(errMsg);
    } finally {
      setQuickDramaGeneratingScript(false);
      setQuickDramaCreatingVideo(false);
    }
  };

  const handleQuickDramaStop = async () => {
    if (quickDramaCancelling) return;
    if (quickDramaAbortRef.current) {
      quickDramaAbortRef.current.abort();
      quickDramaAbortRef.current = null;
    }
    if (!quickDramaJobId) {
      setQuickDramaGeneratingScript(false);
      setQuickDramaCreatingVideo(false);
      setQuickDramaJob(null);
      setQuickDramaError('Đã dừng tạo video.');
      return;
    }

    setQuickDramaCancelling(true);
    try {
      const res = await authFetch(user, `${API_BASE}/api/drama/jobs/${quickDramaJobId}/cancel`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 400) {
        throw new Error(data.error || data.detail || 'Không thể dừng tác vụ.');
      }
      setQuickDramaJobId(null);
      setQuickDramaJob(null);
      setQuickDramaGeneratingScript(false);
      setQuickDramaCreatingVideo(false);
      setQuickDramaError('Đã dừng tạo video theo yêu cầu.');
    } catch (err) {
      showAccessDeniedToast(err?.message || 'Không thể dừng tác vụ.');
    } finally {
      setQuickDramaCancelling(false);
    }
  };

  // ─── FOOD REVIEW (Review đồ ăn) ───
  const [foodReviewFiles, setFoodReviewFiles] = useState([]);
  const [foodReviewPreviewUrls, setFoodReviewPreviewUrls] = useState([]);
  const [foodReviewProductName, setFoodReviewProductName] = useState('');
  const [foodReviewVoices, setFoodReviewVoices] = useState([
    { index: 0, name: 'Giọng Adam', sampleUrl: 'https://pub-4ab82acbfdfa460d9fb6eed5cdca1fc5.r2.dev/voices/voice-sample-1.mp3' },
  ]);
  const [foodReviewVoiceIndex, setFoodReviewVoiceIndex] = useState(0);
  const [foodReviewPlayingSample, setFoodReviewPlayingSample] = useState(false);
  const foodVoiceSampleAudioRef = useRef(null);
  const foodReviewFileInputRef = useRef(null);
  const foodReviewAbortRef = useRef(null);
  const [foodReviewSubmitting, setFoodReviewSubmitting] = useState(false);
  const [foodReviewJobId, setFoodReviewJobId] = useState(null);
  const [foodReviewJob, setFoodReviewJob] = useState(null);
  const [foodReviewError, setFoodReviewError] = useState(null);
  const [foodReviewCancelling, setFoodReviewCancelling] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/api/audio/voices`)
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        const list = res?.data || res?.voices;
        if (cancelled || !Array.isArray(list) || list.length === 0) return;
        setFoodReviewVoices(list);
        const adamVoice = list.find((v) => String(v?.name || '').toLowerCase().includes('adam'));
        if (adamVoice && typeof adamVoice.index === 'number') {
          setFoodReviewVoiceIndex(adamVoice.index);
        } else {
          setFoodReviewVoiceIndex(0);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!hasFullToolAccess || !user?.uid || foodReviewJobId) return;
    let cancelled = false;
    const checkRunningFoodJob = async () => {
      try {
        const res = await authFetch(user, `${API_BASE}/api/drama/food-review/jobs/latest`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const job = data?.job;
        if (job) {
          setFoodReviewJob(job);
          if (job.status !== 'completed' && job.status !== 'failed') {
            setFoodReviewJobId(job.id);
            if (job.productName) setFoodReviewProductName(job.productName);
            if (typeof job.voiceIndex === 'number') setFoodReviewVoiceIndex(job.voiceIndex);
          }
        }
      } catch (_) {}
    };
    checkRunningFoodJob();
    return () => {
      cancelled = true;
    };
  }, [hasFullToolAccess, user?.uid, foodReviewJobId]);

  useEffect(() => {
    if (!foodReviewJobId || !user?.uid) return;
    let cancelled = false;
    let interval = null;

    const pollFoodJob = async () => {
      try {
        const res = await authFetch(user, `${API_BASE}/api/drama/food-review/jobs/${foodReviewJobId}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        setFoodReviewJob(data);
        if (data.status === 'completed' || data.status === 'failed') {
          if (interval) {
            clearInterval(interval);
            interval = null;
          }
          if (data.status === 'failed') {
            const errMsg = typeof data.error === 'string' ? data.error : 'Tạo video Review thất bại, vui lòng thử lại.';
            setFoodReviewError(errMsg);
          }
        }
      } catch (_) {}
    };

    pollFoodJob();
    interval = setInterval(pollFoodJob, 3500);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [foodReviewJobId, user?.uid]);

  const handleFoodReviewFilesChange = (e) => {
    const selected = Array.from(e.target.files || []);
    e.target.value = '';
    if (selected.length === 0) return;
    if (selected.some((f) => String(f?.type || '').startsWith('video/'))) {
      showAccessDeniedToast('Vui lòng chỉ chọn file hình ảnh (JPG, PNG, WEBP) món ăn rõ nét!');
      return;
    }
    const valid = selected.filter((f) => f.size <= 30 * 1024 * 1024);
    setFoodReviewFiles((prev) => {
      const merged = [...prev, ...valid].slice(0, 5);
      setFoodReviewPreviewUrls(merged.map((file) => URL.createObjectURL(file)));
      return merged;
    });
    setFoodReviewError(null);
  };

  const handleRemoveFoodReviewImage = (idx) => {
    setFoodReviewFiles((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      setFoodReviewPreviewUrls(next.map((file) => URL.createObjectURL(file)));
      return next;
    });
  };

  const handlePreviewFoodVoice = () => {
    const selectedVoice = foodReviewVoices.find((v) => v.index === foodReviewVoiceIndex) || foodReviewVoices[0];
    if (!selectedVoice?.sampleUrl) return;
    if (foodVoiceSampleAudioRef.current) {
      foodVoiceSampleAudioRef.current.pause();
      foodVoiceSampleAudioRef.current = null;
      if (foodReviewPlayingSample) {
        setFoodReviewPlayingSample(false);
        return;
      }
    }
    const audio = new Audio(selectedVoice.sampleUrl);
    foodVoiceSampleAudioRef.current = audio;
    setFoodReviewPlayingSample(true);
    audio.onended = () => setFoodReviewPlayingSample(false);
    audio.onerror = () => setFoodReviewPlayingSample(false);
    audio.play().catch(() => setFoodReviewPlayingSample(false));
  };

  const handleFoodReviewStart = async () => {
    const isRunning = Boolean(
      foodReviewSubmitting ||
        (foodReviewJob && foodReviewJob.status !== 'completed' && foodReviewJob.status !== 'failed')
    );
    if (isRunning) return;

    if (!user?.uid) {
      showAccessDeniedToast('Vui lòng đăng nhập để tạo video.');
      return;
    }
    if (!hasFullToolAccess) {
      showAccessDeniedToast('Gói của bạn không có quyền truy cập! Đăng ký gói 499k/1 tháng để được mở hết quyền.');
      setPricingModalBanner('Gói của bạn không có quyền truy cập! Vui lòng đăng ký hoặc nâng cấp gói 499k/1 tháng để được mở hết quyền.');
      setShowPricingModal(true);
      return;
    }
    if (foodReviewFiles.length === 0) {
      const msgTxt = 'Vui lòng chọn ít nhất 1 ảnh đồ ăn/sản phẩm rõ nét!';
      setFoodReviewError(msgTxt);
      return;
    }
    if (!foodReviewProductName.trim()) {
      const msgTxt = 'Vui lòng nhập tên món ăn hoặc sản phẩm cần review!';
      setFoodReviewError(msgTxt);
      return;
    }

    const abortCtrl = new AbortController();
    foodReviewAbortRef.current = abortCtrl;
    setFoodReviewError(null);
    setFoodReviewJobId(null);
    setFoodReviewJob(null);
    setFoodReviewSubmitting(true);

    try {
      const selectedVoice = foodReviewVoices.find((v) => v.index === foodReviewVoiceIndex) || {
        index: 0,
        name: 'Giọng Adam',
      };
      const formData = new FormData();
      formData.append('productName', foodReviewProductName.trim());
      formData.append('voiceIndex', String(selectedVoice.index));
      formData.append('voiceName', selectedVoice.name || 'Giọng Adam');
      foodReviewFiles.forEach((f) => {
        formData.append('images', f);
      });

      const res = await authFetch(user, `${API_BASE}/api/drama/food-review/jobs`, {
        method: 'POST',
        body: formData,
        signal: abortCtrl.signal,
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 402 || data.code === 'DRAMA_SUBSCRIPTION_REQUIRED') {
        setPricingModalBanner('Gói của bạn không có quyền truy cập! Vui lòng đăng ký hoặc nâng cấp gói 499k/1 tháng để được mở hết quyền.');
        setShowPricingModal(true);
        return;
      }
      if (data.code === 'FOOD_REVIEW_JOB_RUNNING' && data.activeJob) {
        setFoodReviewJobId(data.activeJob.id);
        setFoodReviewJob(data.activeJob);
        showAccessDeniedToast(data.error || 'Bạn đang có 1 video Review đồ ăn đang dựng.');
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || data.detail || 'Không thể bắt đầu tạo video Review đồ ăn.');
      }
      if (abortCtrl.signal.aborted) return;

      setFoodReviewJobId(data.jobId);
      setFoodReviewJob(data.job);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      const errMsg = err?.message || 'Không thể tạo video Review đồ ăn, vui lòng thử lại.';
      setFoodReviewError(errMsg);
    } finally {
      setFoodReviewSubmitting(false);
    }
  };

  const handleFoodReviewStop = async () => {
    if (foodReviewCancelling) return;
    if (foodReviewAbortRef.current) {
      foodReviewAbortRef.current.abort();
      foodReviewAbortRef.current = null;
    }
    if (!foodReviewJobId) {
      setFoodReviewSubmitting(false);
      setFoodReviewJob(null);
      setFoodReviewError('Đã dừng tạo video.');
      return;
    }

    setFoodReviewCancelling(true);
    try {
      const res = await authFetch(user, `${API_BASE}/api/drama/food-review/jobs/${foodReviewJobId}/cancel`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 400) {
        throw new Error(data.error || data.detail || 'Không thể dừng tác vụ.');
      }
      setFoodReviewJobId(null);
      setFoodReviewJob(null);
      setFoodReviewSubmitting(false);
      setFoodReviewError('Đã dừng tạo video theo yêu cầu.');
    } catch (err) {
      showAccessDeniedToast(err?.message || 'Không thể dừng tác vụ.');
    } finally {
      setFoodReviewCancelling(false);
    }
  };

  // ─── THỜI TRANG TRƯỚC GƯƠNG (Lần đầu up 1 mẫu lưu sẵn -> Từ lần sau chỉ cần up ảnh trang phục -> Tự thay đồ + Ghép video) ───
  const [fashionModelUrl, setFashionModelUrl] = useState(null);
  const [fashionModelFile, setFashionModelFile] = useState(null);
  const [fashionModelPreviewUrl, setFashionModelPreviewUrl] = useState(null);
  const [fashionModelSaving, setFashionModelSaving] = useState(false);
  const [fashionOutfitFiles, setFashionOutfitFiles] = useState([]);
  const [fashionOutfitPreviewUrls, setFashionOutfitPreviewUrls] = useState([]);
  const [fashionOutfitName, setFashionOutfitName] = useState('');
  const fashionModelInputRef = useRef(null);
  const fashionOutfitInputRef = useRef(null);
  const fashionAbortRef = useRef(null);
  const [fashionSubmitting, setFashionSubmitting] = useState(false);
  const [fashionJobId, setFashionJobId] = useState(null);
  const [fashionJob, setFashionJob] = useState(null);
  const [fashionError, setFashionError] = useState(null);
  const [fashionCancelling, setFashionCancelling] = useState(false);

  useEffect(() => {
    if (!user?.uid) return;
    const storageKey = `meo3_fashion_mirror_model_${user.uid}`;
    const cachedModel = safeGetLocalStorage(storageKey);
    if (cachedModel) {
      setFashionModelUrl(cachedModel);
    }

    let cancelled = false;
    const checkFashionMirrorState = async () => {
      try {
        const res = await authFetch(user, `${API_BASE}/api/drama/fashion-mirror/jobs/latest`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        const remoteModelUrl = data?.modelImageUrl || data?.savedModelUrl;
        if (remoteModelUrl) {
          setFashionModelUrl(remoteModelUrl);
          safeSetLocalStorage(storageKey, remoteModelUrl);
        }
        const job = data?.job;
        if (job) {
          setFashionJob(job);
          if (job.status !== 'completed' && job.status !== 'failed') {
            setFashionJobId(job.id);
            if (job.outfitName) setFashionOutfitName(job.outfitName);
          }
        }
      } catch (_) {}
    };
    checkFashionMirrorState();
    return () => {
      cancelled = true;
    };
  }, [user?.uid]);

  useEffect(() => {
    if (!fashionJobId || !user?.uid) return;
    let cancelled = false;
    let interval = null;

    const pollFashionJob = async () => {
      try {
        const res = await authFetch(user, `${API_BASE}/api/drama/fashion-mirror/jobs/${fashionJobId}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        setFashionJob(data);
        if (data?.modelImageUrl) {
          setFashionModelUrl(data.modelImageUrl);
          safeSetLocalStorage(`meo3_fashion_mirror_model_${user.uid}`, data.modelImageUrl);
        }
        if (data.status === 'completed' || data.status === 'failed') {
          if (interval) {
            clearInterval(interval);
            interval = null;
          }
          if (data.status === 'failed') {
            const errMsg =
              typeof data.error === 'string'
                ? data.error
                : 'Tạo video Thời trang trước gương thất bại, vui lòng thử lại.';
            setFashionError(errMsg);
          }
        }
      } catch (_) {}
    };

    pollFashionJob();
    interval = setInterval(pollFashionJob, 3500);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [fashionJobId, user?.uid]);

  const handleFashionModelFileChange = async (e) => {
    const selected = Array.from(e.target.files || []);
    e.target.value = '';
    if (selected.length === 0) return;
    const file = selected[0];
    if (String(file?.type || '').startsWith('video/')) {
      showAccessDeniedToast('Vui lòng chỉ chọn file hình ảnh (JPG, PNG, WEBP) người mẫu rõ nét!');
      return;
    }
    if (file.size > 30 * 1024 * 1024) {
      showAccessDeniedToast('Ảnh người mẫu không được vượt quá 30MB.');
      return;
    }
    const localPreview = URL.createObjectURL(file);
    setFashionModelFile(file);
    setFashionModelPreviewUrl(localPreview);
    setFashionError(null);

    if (!user?.uid) return;
    setFashionModelSaving(true);
    try {
      const formData = new FormData();
      formData.append('modelImage', file);
      const res = await authFetch(user, `${API_BASE}/api/drama/fashion-mirror/model`, {
        method: 'POST',
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      const savedUrl = data?.modelImageUrl || data?.savedModelUrl;
      if (res.ok && savedUrl) {
        setFashionModelUrl(savedUrl);
        safeSetLocalStorage(`meo3_fashion_mirror_model_${user.uid}`, savedUrl);
      }
    } catch (_) {
    } finally {
      setFashionModelSaving(false);
    }
  };

  const handleFashionOutfitFilesChange = (e) => {
    const selected = Array.from(e.target.files || []);
    e.target.value = '';
    if (selected.length === 0) return;
    if (selected.some((f) => String(f?.type || '').startsWith('video/'))) {
      showAccessDeniedToast('Vui lòng chỉ chọn file hình ảnh (JPG, PNG, WEBP) trang phục!');
      return;
    }
    const valid = selected.filter((f) => f.size <= 30 * 1024 * 1024);
    setFashionOutfitFiles((prev) => {
      const merged = [...prev, ...valid].slice(0, 5);
      setFashionOutfitPreviewUrls(merged.map((file) => URL.createObjectURL(file)));
      return merged;
    });
    setFashionError(null);
  };

  const handleRemoveFashionOutfitImage = (idx) => {
    setFashionOutfitFiles((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      setFashionOutfitPreviewUrls(next.map((file) => URL.createObjectURL(file)));
      return next;
    });
  };

  const handleFashionMirrorStart = async () => {
    const isRunning = Boolean(
      fashionSubmitting ||
        (fashionJob && fashionJob.status !== 'completed' && fashionJob.status !== 'failed')
    );
    if (isRunning) return;

    if (!user?.uid) {
      showAccessDeniedToast('Vui lòng đăng nhập để tạo video.');
      return;
    }
    if (!hasFullToolAccess) {
      showAccessDeniedToast('Gói của bạn không có quyền truy cập! Đăng ký gói 499k/1 tháng để được mở hết quyền.');
      setPricingModalBanner('Gói của bạn không có quyền truy cập! Vui lòng đăng ký hoặc nâng cấp gói 499k/1 tháng để được mở hết quyền.');
      setShowPricingModal(true);
      return;
    }
    if (!fashionModelUrl && !fashionModelFile) {
      const msgTxt = 'Lần đầu sử dụng: Vui lòng chọn 1 ảnh Người mẫu trước! Từ lần sau hệ thống sẽ tự nhớ mẫu này.';
      setFashionError(msgTxt);
      return;
    }
    if (fashionOutfitFiles.length === 0) {
      const msgTxt = 'Vui lòng chọn ít nhất 1 ảnh Trang phục (quần áo / váy) để AI thay đồ cho mẫu!';
      setFashionError(msgTxt);
      return;
    }

    const abortCtrl = new AbortController();
    fashionAbortRef.current = abortCtrl;
    setFashionError(null);
    setFashionJobId(null);
    setFashionJob(null);
    setFashionSubmitting(true);

    try {
      const formData = new FormData();
      formData.append('outfitName', fashionOutfitName.trim() || 'Bộ trang phục mới');
      formData.append('numScenes', '3');
      if (fashionModelFile) {
        formData.append('modelImage', fashionModelFile);
      } else if (fashionModelUrl) {
        formData.append('modelImageUrl', fashionModelUrl);
      }
      fashionOutfitFiles.forEach((f) => {
        formData.append('outfits', f);
      });

      const res = await authFetch(user, `${API_BASE}/api/drama/fashion-mirror/jobs`, {
        method: 'POST',
        body: formData,
        signal: abortCtrl.signal,
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 402 || data.code === 'DRAMA_SUBSCRIPTION_REQUIRED') {
        setPricingModalBanner('Gói của bạn không có quyền truy cập! Vui lòng đăng ký hoặc nâng cấp gói 499k/1 tháng để được mở hết quyền.');
        setShowPricingModal(true);
        return;
      }
      if (data.code === 'FASHION_MIRROR_JOB_RUNNING' && data.activeJob) {
        setFashionJobId(data.activeJob.id);
        setFashionJob(data.activeJob);
        showAccessDeniedToast(data.error || 'Bạn đang có 1 video Thời trang trước gương đang dựng.');
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || data.detail || 'Không thể bắt đầu tạo video Thời trang trước gương.');
      }
      if (abortCtrl.signal.aborted) return;

      const savedUrl = data.modelImageUrl || data.savedModelUrl;
      if (savedUrl) {
        setFashionModelUrl(savedUrl);
        setFashionModelFile(null);
        safeSetLocalStorage(`meo3_fashion_mirror_model_${user.uid}`, savedUrl);
      }
      setFashionJobId(data.jobId);
      setFashionJob(data.job);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      const errMsg = err?.message || 'Không thể tạo video Thời trang trước gương, vui lòng thử lại.';
      setFashionError(errMsg);
    } finally {
      setFashionSubmitting(false);
    }
  };

  const handleFashionMirrorStop = async () => {
    if (fashionCancelling) return;
    if (fashionAbortRef.current) {
      fashionAbortRef.current.abort();
      fashionAbortRef.current = null;
    }
    if (!fashionJobId) {
      setFashionSubmitting(false);
      setFashionJob(null);
      setFashionError('Đã dừng tạo video.');
      return;
    }

    setFashionCancelling(true);
    try {
      const res = await authFetch(user, `${API_BASE}/api/drama/fashion-mirror/jobs/${fashionJobId}/cancel`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 400) {
        throw new Error(data.error || data.detail || 'Không thể dừng tác vụ.');
      }
      setFashionJobId(null);
      setFashionJob(null);
      setFashionSubmitting(false);
      setFashionError('Đã dừng tạo video theo yêu cầu.');
    } catch (err) {
      showAccessDeniedToast(err?.message || 'Không thể dừng tác vụ.');
    } finally {
      setFashionCancelling(false);
    }
  };

  const getUpgradeCost = (targetTier) => {
    const prices = {
      free: 0,
      basic_69k: 69000,
      standard_99k: 99000,
      premium_169k: 199000,
      premium_199k: 199000,
      pro_299k: 299000,
      vip_399k: 399000,
      master_499k: 499000,
      ultra_999k: 999000
    };

    const currentPrice = prices[userTier] || 0;
    const targetPrice = prices[targetTier] || 0;

    const isExpired = !userExpiryDate || userExpiryDate < Date.now();
    if (isExpired) {
      return targetPrice;
    }

    const diff = targetPrice - currentPrice;
    return diff > 0 ? diff : 0;
  };

  const isDramaTrialTask = (t) => t?.toolType === 'drama_trial' || String(t?.id || '').startsWith('trial_');

  const getTodayUsage = () => {
    const startOfDay = new Date().setHours(0,0,0,0);
    const todayTasks = tasks.filter(t => t.createdAt >= startOfDay && t.status !== 'failed' && !isDramaTrialTask(t));
    const videos = todayTasks.filter(t => t.type === 'video').length;
    const images = todayTasks.filter(t => t.type === 'image').length;
    return { videos, images };
  };

  const audioTierLabel = (tier) => {
    return tier === 'ultra_999k' ? 'Ultra 5x (999k)' :
           (tier === 'master_499k' || tier === 'vip_399k') ? 'VIP (499k)' :
           tier === 'pro_299k' ? 'Pro (299k)' :
           tier === 'premium_169k' ? 'Premium' :
           tier === 'basic_69k' ? 'Basic' :
           tier === 'hocvien' ? 'Học viên' : 'Free';
  };

  const audioJobStatusLabel = (status) => {
    return status === 'COMPLETED' ? 'Hoàn tất' :
           status === 'FAILED' ? 'Thất bại' :
           'Đang xử lý';
  };

  // Đếm tổng số video đã tạo từ trước đến nay (all-time), dùng để giới hạn free tier (1 lần duy nhất)
  const getAllTimeVideoCount = () => {
    const count = tasks.filter(t => t.type === 'video' && t.status !== 'failed' && !isDramaTrialTask(t)).length;
    return userTrialVideoUsed ? Math.max(1, count) : count;
  };

  // Đếm tổng số ảnh đã tạo từ trước đến nay (all-time), dùng để giới hạn free tier (1 lần duy nhất)
  const getAllTimeImageCount = () => {
    const count = tasks.filter(t => t.type === 'image' && t.status !== 'failed' && !isDramaTrialTask(t)).length;
    return userTrialImageUsed ? Math.max(1, count) : count;
  };

  const handleUpgradeTier = async (newTier) => {
    if (!user) return;
    try {
      const userDocRef = doc(db, 'users', user.uid);
      
      let newExpiryDate = userExpiryDate;
      const isExpired = !userExpiryDate || userExpiryDate < Date.now();
      if (isExpired) {
        newExpiryDate = Date.now() + 30 * 24 * 60 * 60 * 1000;
      }

      await setDoc(userDocRef, { 
        tier: newTier,
        expiryDate: newExpiryDate,
        updatedAt: Date.now()
      }, { merge: true });
      
      setShowPricingModal(false);
      setPricingModalFromExpiry(false);
    } catch (e) {
      console.error("Upgrade failed:", e);
      alert("Không thể hoàn tất nâng cấp lúc này. Bạn vui lòng thử lại hoặc liên hệ nhóm hỗ trợ Zalo nhé! 🥺");
    }
  };

  const handleSelectTierForPay = async (tierKey) => {
    if (!user) return;
    setQrLoading(true);
    const cost = getUpgradeCost(tierKey);
    trackTikTokEvent('select_tier', { tier: tierKey, cost });
    
    // Nếu đã có giao dịch đang chờ trùng với gói đang chọn thì tái sử dụng, không sinh code mới
    if (pendingPayment && pendingPayment.tier === tierKey && pendingPayment.code) {
      trackTikTokEvent('open_payment_qr', { tier: tierKey, cost });
      setSelectedTierForPay(tierKey);
      const icEventId = `ic_${pendingPayment.code}_${Date.now().toString(36)}`;
      const icPayload = {
        value: cost,
        currency: 'VND',
        content_name: tierKey,
        content_type: 'product',
        content_ids: [tierKey],
        num_items: 1,
      };
      window.fbq?.('track', 'InitiateCheckout', icPayload, { eventID: icEventId });
      syncMeoMetaContext({
        user,
        paymentCode: pendingPayment.code,
        eventName: 'InitiateCheckout',
        eventId: icEventId,
        customData: icPayload,
      });
      window.ttq?.track('InitiateCheckout', {
        value: cost,
        currency: 'VND',
        content_name: tierKey,
        content_type: 'product',
        contents: [
          {
            content_id: tierKey,
            content_name: tierKey,
            quantity: 1,
            price: cost
          }
        ]
      });
      return;
    }
    
    // Sinh mã giao dịch chuẩn e.g. VE123456
    const code = `VE${Math.floor(100000 + Math.random() * 900000)}`;
    const newPending = {
      code,
      tier: tierKey,
      amount: cost,
      createdAt: Date.now()
    };

    setPendingPayment(newPending);
    setSelectedTierForPay(tierKey);

    // 1. Lưu bản ghi pending vào Supabase (hệ thống dùng chung với aquaai.vn)
    try {
      await supabase.from('topups').insert({
        user_id: user.uid,
        package_id: tierKey,
        package_name: `Gói ${tierKey}`,
        amount: cost,
        coins: 0,
        transfer_content: code,
        status: 'pending',
        app: 'meo3',
        created_at: new Date().toISOString()
      });
    } catch (sbErr) {
      console.warn("Failed to insert pending topup into Supabase:", sbErr);
    }

    // 2. Lưu dự phòng vào Firestore để fallback
    try {
      const userDocRef = doc(db, 'users', user.uid);
      await setDoc(userDocRef, {
        pendingPayment: newPending
      }, { merge: true });
    } catch (fsErr) {
      console.warn("Failed to set pending payment in Firestore:", fsErr);
    }

    trackTikTokEvent('open_payment_qr', { tier: tierKey, cost });
    const icEventId = `ic_${code}`;
    const icPayload = {
      value: cost,
      currency: 'VND',
      content_name: tierKey,
      content_type: 'product',
      content_ids: [tierKey],
      num_items: 1,
    };
    window.fbq?.('track', 'InitiateCheckout', icPayload, { eventID: icEventId });
    syncMeoMetaContext({
      user,
      paymentCode: code,
      eventName: 'InitiateCheckout',
      eventId: icEventId,
      customData: icPayload,
    });
    window.ttq?.track('InitiateCheckout', {
      value: cost,
      currency: 'VND',
      content_name: tierKey,
      content_type: 'product',
      contents: [
        {
          content_id: tierKey,
          content_name: tierKey,
          quantity: 1,
          price: cost
        }
      ]
    });
  };

  const handleCopyText = (text) => {
    navigator.clipboard.writeText(text);
    setCopiedText(true);
    setTimeout(() => setCopiedText(false), 2000);
  };

  // Admin Action Handlers
  const handleAdminChangeTier = async (userId, targetTier) => {
    try {
      const userDocRef = doc(db, 'users', userId);
      let newExpiry = null;
      if (targetTier !== 'free') {
        const u = adminUsersList.find(usr => usr.id === userId);
        const currentExpiry = u?.expiryDate;
        const isExpired = !currentExpiry || currentExpiry < Date.now();
        newExpiry = isExpired ? Date.now() + 30 * 24 * 60 * 60 * 1000 : currentExpiry;
      }
      await setDoc(userDocRef, { 
        tier: targetTier, 
        expiryDate: newExpiry 
      }, { merge: true });
      alert(`Đã đổi gói thành công sang ${targetTier}!`);
    } catch (err) {
      console.error(err);
      alert("Lỗi đổi gói: " + err.message);
    }
  };

  const formatLocalDateForInput = (timestamp) => {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return '';
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const handleAdminSetExactExpiry = async (userId, dateString) => {
    try {
      const userDocRef = doc(db, 'users', userId);
      if (!dateString) {
        await setDoc(userDocRef, { expiryDate: null }, { merge: true });
        return;
      }
      const [y, m, d] = dateString.split('-').map(Number);
      const targetDate = new Date(y, m - 1, d, 23, 59, 59, 999);
      const newExpiry = targetDate.getTime();
      await setDoc(userDocRef, { expiryDate: newExpiry }, { merge: true });
    } catch (err) {
      console.error(err);
      alert("Lỗi cập nhật hạn dùng: " + err.message);
    }
  };

  const handleAdminExtendExpiry = async (userId) => {
    try {
      const userDocRef = doc(db, 'users', userId);
      const u = adminUsersList.find(usr => usr.id === userId);
      const currentExpiry = u?.expiryDate || Date.now();
      const newExpiry = Math.max(currentExpiry, Date.now()) + 30 * 24 * 60 * 60 * 1000;
      await setDoc(userDocRef, { expiryDate: newExpiry }, { merge: true });
      alert("Đã gia hạn thêm 30 ngày thành công!");
    } catch (err) {
      console.error(err);
      alert("Lỗi gia hạn: " + err.message);
    }
  };

  const handleAdminToggleAdmin = async (userId, currentStatus) => {
    try {
      const userDocRef = doc(db, 'users', userId);
      await setDoc(userDocRef, { isAdmin: !currentStatus }, { merge: true });
      alert(`Đã thay đổi quyền quản trị thành công!`);
    } catch (err) {
      console.error(err);
      alert("Lỗi phân quyền: " + err.message);
    }
  };

  const handleSimulateWebhook = async () => {
    if (!simulateCode.trim()) return alert("Vui lòng nhập mã giao dịch (VD: ME123456)!");
    setSimulateLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/payment-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          gateway: 'OCB',
          amount: Number(simulateAmount),
          content: `Simulate payment from Admin Panel matching code ${simulateCode.trim().toUpperCase()}`
        })
      });
      const data = await res.json();
      setSimulateLoading(false);
      if (data.success) {
        alert("Giả lập Webhook thành công! Hệ thống đã tự động nâng cấp user.");
        setSimulateCode('');
      } else {
        alert(`Giả lập thất bại: ${data.message}`);
      }
    } catch (err) {
      setSimulateLoading(false);
      console.error(err);
      alert(`Lỗi kết nối API Webhook: ${err.message}`);
    }
  };

  const handleAdminConfirmPayment = async (userId, payment) => {
    if (!payment || !payment.code) return alert("Không có mã giao dịch chờ!");
    setSimulateLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/payment-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gateway: 'OCB',
          amount: Number(payment.amount),
          source: 'admin',
          content: `Admin confirm matching code ${payment.code}`
        })
      });
      const data = await res.json();
      setSimulateLoading(false);
      if (data.success && data.processed > 0) {
        alert(`✅ Đã xác nhận nạp tiền cho ${userId} (${payment.amount?.toLocaleString('vi-VN')}đ) thành công!`);
      } else {
        alert(`Xác nhận thất bại: ${data.message || 'Không tìm thấy user đang chờ mã này'}`);
      }
    } catch (err) {
      setSimulateLoading(false);
      console.error(err);
      alert(`Lỗi kết nối API: ${err.message}`);
    }
  };

  const handleAdminCancelPayment = async (userId) => {
    try {
      const userDocRef = doc(db, 'users', userId);
      await setDoc(userDocRef, { pendingPayment: null }, { merge: true });
      alert("Đã hủy giao dịch chờ thành công!");
    } catch (err) {
      console.error(err);
      alert("Lỗi hủy giao dịch: " + err.message);
    }
  };

  const renderFloatingToolsButton = () => {
    // Only render if user is logged in and profile loaded
    if (!user || !userProfileLoaded) return null;

    const onMouseDown = (e) => {
      // Only handle left clicks
      if (e.button !== 0) return;
      isDraggingToolsBtn.current = true;
      toolsBtnDragStart.current = {
        x: e.clientX,
        y: e.clientY,
        posX: toolsBtnPosition.x,
        posY: toolsBtnPosition.y
      };
      hasDraggedToolsBtn.current = false;
      e.preventDefault();
    };

    const onTouchStart = (e) => {
      if (e.touches && e.touches[0]) {
        isDraggingToolsBtn.current = true;
        toolsBtnDragStart.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          posX: toolsBtnPosition.x,
          posY: toolsBtnPosition.y
        };
        hasDraggedToolsBtn.current = false;
      }
    };

    return (
      <div
        onMouseDown={onMouseDown}
        onTouchStart={onTouchStart}
        style={{
          position: 'fixed',
          left: `${toolsBtnPosition.x}px`,
          top: `${toolsBtnPosition.y}px`,
          zIndex: 99999,
          cursor: 'grab',
          userSelect: 'none',
          touchAction: 'none', // Prevents scrolling while dragging on mobile
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '8px',
          background: 'rgba(20, 20, 25, 0.65)',
          backdropFilter: 'blur(10px)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          borderRadius: '50%',
          boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
          transition: isDraggingToolsBtn.current ? 'none' : 'transform 0.2s'
        }}
        onMouseOver={(e) => {
          if (!isDraggingToolsBtn.current) {
            e.currentTarget.style.transform = 'scale(1.05)';
            e.currentTarget.style.boxShadow = '0 8px 32px rgba(0, 104, 255, 0.2), 0 8px 32px rgba(0, 0, 0, 0.4)';
          }
        }}
        onMouseOut={(e) => {
          e.currentTarget.style.transform = 'scale(1)';
          e.currentTarget.style.boxShadow = '0 8px 32px rgba(0, 0, 0, 0.4)';
        }}
      >
        {/* Zalo Floating Button */}
        <a
          href="https://zalo.me/g/2yqlehs4q8zwgvfvplyd"
          target="_blank"
          rel="noopener noreferrer"
          title="Tham gia nhóm Zalo hỗ trợ"
          onClick={(e) => {
            if (hasDraggedToolsBtn.current) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '42px',
            height: '42px',
            borderRadius: '50%',
            overflow: 'hidden',
            background: 'transparent',
            boxShadow: '0 4px 14px rgba(0, 104, 255, 0.4), 0 2px 5px rgba(0,0,0,0.3)',
            cursor: 'pointer',
            transition: 'transform 0.2s',
            zIndex: 99999
          }}
          onMouseOver={(e) => {
            if (!isDraggingToolsBtn.current) {
              e.currentTarget.style.transform = 'scale(1.1)';
              e.currentTarget.style.filter = 'drop-shadow(0 0 8px rgba(0, 104, 255, 0.5))';
            }
          }}
          onMouseOut={(e) => {
            e.currentTarget.style.transform = 'scale(1)';
            e.currentTarget.style.filter = 'none';
          }}
        >
          <img src="/zalo.svg" alt="Zalo" style={{ width: '100%', height: '100%', objectFit: 'cover', pointerEvents: 'none' }} />
        </a>
      </div>
    );
  };

  const renderAdminView = () => {
    const pendingPaymentsCount = adminUsersList.filter(u => u.pendingPayment && u.pendingPayment.code).length;

    const filteredUsers = adminUsersList.filter(u => {
      const q = adminSearchQuery.trim().toLowerCase();
      if (!q) return true;
      const email = (u.email || '').toLowerCase();
      const id = (u.id || '').toLowerCase();
      return email.includes(q) || id.includes(q);
    });

    const filteredTasks = adminTasksList.filter(t => {
      const q = adminTaskSearchQuery.trim().toLowerCase();
      if (!q) return true;
      const id = (t.id || '').toLowerCase();
      const uid = (t.userId || '').toLowerCase();
      const prompt = (t.prompt || '').toLowerCase();
      return id.includes(q) || uid.includes(q) || prompt.includes(q) || (t.status || '').toLowerCase().includes(q);
    });

    const filteredPayments = adminPaymentsList.filter(p => {
      const q = adminPaymentSearchQuery.trim().toLowerCase();
      if (!q) return true;
      const email = (p.email || '').toLowerCase();
      const code = (p.code || '').toLowerCase();
      const uid = (p.userId || '').toLowerCase();
      const tier = (p.tier || '').toLowerCase();
      return email.includes(q) || code.includes(q) || uid.includes(q) || tier.includes(q);
    });

    return (
      <div className="container admin-view" style={{ maxWidth: '1200px', padding: '40px 20px', display: 'flex', flexDirection: 'column', gap: '32px', minHeight: '100vh', color: '#fff' }}>
        
        {/* Header */}
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <ShieldCheck size={28} style={{ color: '#10b981' }} />
              <h1 style={{ fontSize: '2rem', fontWeight: '800', margin: 0 }}>meo3 Admin Dashboard</h1>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginTop: '6px' }}>
              Quản lý người dùng, phân quyền gói cước và giả lập giao dịch kiểm thử
            </p>
          </div>
          <button 
            onClick={() => {
              window.location.hash = '';
              setIsAdminView(false);
            }}
            className="glass-button" 
            style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 20px', fontSize: '0.85rem' }}
          >
            <ArrowLeft size={16} />
            Quay lại Workspace
          </button>
        </div>

        {/* Admin Tabs */}
        <div className="admin-tabs" style={{ display: 'flex', gap: '8px' }}>
          {[
            { key: 'users', label: '👥 Người dùng', icon: Users },
            { key: 'payments', label: '💰 Nạp tiền', icon: DollarSign },
            { key: 'tasks', label: '🖼️ Tasks', icon: ImageIcon }
          ].map(tab => {
            const Icon = tab.icon;
            const isActive = adminTab === tab.key;
            return (
              <button
                key={tab.key}
                onClick={() => setAdminTab(tab.key)}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 1,
                  gap: '8px',
                  padding: '10px 18px', borderRadius: '10px', cursor: 'pointer',
                  fontSize: '0.85rem', fontWeight: 'bold',
                  background: isActive ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' : 'rgba(255,255,255,0.04)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  color: isActive ? '#fff' : 'var(--text-secondary)',
                  whiteSpace: 'nowrap'
                }}
              >
                <Icon size={16} />
                {tab.label}
                {tab.key === 'payments' && pendingPaymentsCount > 0 && (
                  <span style={{ background: '#ef4444', color: '#fff', borderRadius: '999px', fontSize: '0.65rem', padding: '2px 7px' }}>
                    {pendingPaymentsCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Users Tab */}
        {adminTab === 'users' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '32px', alignItems: 'start' }}>
          
          {/* Left Column - Users Management */}
          <div style={{ gridColumn: 'span 2', display: 'flex', flexDirection: 'column', gap: '20px', background: 'rgba(255,255,255,0.01)', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '20px', padding: '24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <h2 style={{ fontSize: '1.25rem', fontWeight: 'bold', margin: 0 }}>Quản lý Tài khoản</h2>
              <input 
                type="text"
                placeholder="Tìm email khách..."
                value={adminSearchQuery}
                onChange={(e) => setAdminSearchQuery(e.target.value)}
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  color: '#fff',
                  fontSize: '0.8rem',
                  outline: 'none',
                  minWidth: '220px'
                }}
              />
            </div>

            {/* Users Table */}
            <div className="admin-table-wrap" style={{ overflowX: 'auto' }}>
              <table className="admin-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)' }}>
                    <th style={{ padding: '12px 8px' }}>Email</th>
                    <th style={{ padding: '12px 8px' }}>Quyền</th>
                    <th style={{ padding: '12px 8px' }}>Quyền Drama</th>
                    <th style={{ padding: '12px 8px' }}>Gói cước</th>
                    <th style={{ padding: '12px 8px' }}>Hạn dùng</th>
                    <th style={{ padding: '12px 8px', textAlign: 'right' }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredUsers.length === 0 ? (
                    <tr>
                      <td colSpan="6" style={{ padding: '40px 8px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                        Không có người dùng nào khớp từ khóa.
                      </td>
                    </tr>
                  ) : (
                    filteredUsers.map(usr => {
                      const isUserExpired = usr.tier !== 'free' && usr.expiryDate && usr.expiryDate < Date.now();
                      return (
                        <tr key={usr.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                          <td data-label="Email" style={{ padding: '14px 8px', fontWeight: '500', color: usr.id === user.uid ? '#3b82f6' : '#fff' }}>
                            {usr.email}
                            {usr.id === user.uid && <span style={{ fontSize: '0.65rem', marginLeft: '6px', color: '#3b82f6', background: 'rgba(59,130,246,0.1)', padding: '2px 4px', borderRadius: '4px' }}>Tôi</span>}
                            {usr.pendingPayment && (
                              <div style={{ fontSize: '0.65rem', color: '#fbbf24', marginTop: '2px', fontWeight: 'bold' }}>
                                Đang chờ: {usr.pendingPayment.code} ({usr.pendingPayment.amount?.toLocaleString('vi-VN')}đ)
                              </div>
                            )}
                          </td>
                          <td data-label="Quyền" style={{ padding: '14px 8px' }}>
                            <button
                              onClick={() => handleAdminToggleAdmin(usr.id, usr.isAdmin)}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                cursor: 'pointer',
                                padding: 0,
                                display: 'flex',
                                alignItems: 'center'
                              }}
                              title={usr.isAdmin ? "Thu hồi quyền Admin" : "Cấp quyền Admin"}
                            >
                              {usr.isAdmin ? (
                                <span style={{ background: 'rgba(16,185,129,0.1)', color: '#10b981', padding: '2px 6px', borderRadius: '4px', fontSize: '0.68rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <ShieldCheck size={10} /> Admin
                                </span>
                              ) : (
                                <span style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)', padding: '2px 6px', borderRadius: '4px', fontSize: '0.68rem' }}>
                                  User
                                </span>
                              )}
                            </button>
                          </td>
                          <td data-label="Quyền Drama" style={{ padding: '14px 8px' }}>
                            <button
                              onClick={async () => {
                                try {
                                  await setDoc(doc(db, 'users', usr.id), { hasDramaAccess: !usr.hasDramaAccess }, { merge: true });
                                } catch (err) {
                                  console.error("Error toggling drama access:", err);
                                }
                              }}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                cursor: 'pointer',
                                padding: 0,
                                display: 'flex',
                                alignItems: 'center'
                              }}
                              title={usr.hasDramaAccess ? "Thu hồi quyền Drama" : "Cấp quyền Drama"}
                            >
                              {usr.hasDramaAccess ? (
                                <span style={{ background: 'rgba(236,72,153,0.1)', color: '#ec4899', padding: '2px 6px', borderRadius: '4px', fontSize: '0.68rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <Check size={10} /> Có quyền
                                </span>
                              ) : (
                                <span style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)', padding: '2px 6px', borderRadius: '4px', fontSize: '0.68rem' }}>
                                  Không có
                                </span>
                              )}
                            </button>
                          </td>
                          <td data-label="Gói cước" style={{ padding: '14px 8px' }}>
                            <select
                              value={usr.tier || 'free'}
                              onChange={(e) => handleAdminChangeTier(usr.id, e.target.value)}
                              style={{
                                background: '#16161a',
                                border: '1px solid rgba(255,255,255,0.08)',
                                borderRadius: '6px',
                                padding: '4px 6px',
                                color: '#fff',
                                fontSize: '0.75rem',
                                outline: 'none'
                              }}
                            >
                              <option value="free">Free</option>
                              <option value="hocvien">Học viên (30 ảnh/ngày)</option>
                              <option value="basic_69k">Basic (69k - Có logo)</option>
                              <option value="premium_169k">Premium (199k - Có logo)</option>
                              <option value="pro_299k">Pro Xóa Logo (299k - Không logo)</option>
                              <option value="master_499k">Gói VIP Full Quyền (499k - Không logo)</option>
                              <option value="ultra_999k">⚡ Gói Ultra 5x (999k - Nhanh gấp 5 lần)</option>
                            </select>
                          </td>
                          <td data-label="Hạn dùng" style={{ padding: '10px 8px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                              <input
                                type="date"
                                value={formatLocalDateForInput(usr.expiryDate)}
                                onChange={(e) => handleAdminSetExactExpiry(usr.id, e.target.value)}
                                style={{
                                  background: '#16161a',
                                  border: `1px solid ${isUserExpired ? '#ef4444' : 'rgba(255,255,255,0.12)'}`,
                                  borderRadius: '6px',
                                  padding: '4px 6px',
                                  color: isUserExpired ? '#ef4444' : '#fff',
                                  fontSize: '0.75rem',
                                  outline: 'none',
                                  colorScheme: 'dark',
                                  cursor: 'pointer',
                                  width: '130px'
                                }}
                                title="Bấm để chọn chính xác ngày hết hạn"
                              />
                              {usr.expiryDate ? (
                                <span style={{ fontSize: '0.65rem', color: isUserExpired ? '#ef4444' : '#10b981', fontWeight: 'bold' }}>
                                  {isUserExpired ? '⚠️ Đã hết hạn' : `Hết hạn: ${new Date(usr.expiryDate).toLocaleDateString('vi-VN')}`}
                                </span>
                              ) : (
                                <span style={{ fontSize: '0.65rem', color: 'var(--text-secondary)' }}>
                                  {usr.tier === 'free' ? 'Free (Chưa đặt hạn)' : 'Vĩnh viễn'}
                                </span>
                              )}
                            </div>
                          </td>
                          <td data-label="Thao tác" data-actions style={{ padding: '14px 8px', textAlign: 'right' }}>
                            <button
                              onClick={() => handleAdminExtendExpiry(usr.id)}
                              style={{
                                background: 'rgba(255,255,255,0.05)',
                                border: '1px solid rgba(255,255,255,0.08)',
                                borderRadius: '6px',
                                padding: '5px 8px',
                                fontSize: '0.7rem',
                                color: '#3b82f6',
                                cursor: 'pointer',
                                fontWeight: 'bold',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                              title="Cộng thêm 30 ngày vào hạn hiện tại"
                            >
                              <Clock size={10} /> +30 ngày
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            {!adminSearchQuery.trim() && adminUsersList.length >= adminUsersLimit && (
              <div style={{ textAlign: 'center', marginTop: '8px' }}>
                <button
                  onClick={() => setAdminUsersLimit(l => l + 10)}
                  style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: '#ececf1', borderRadius: '10px', padding: '10px 24px', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer' }}
                >
                  ⏬ Tải thêm người dùng (đang hiện {adminUsersList.length})
                </button>
              </div>
            )}
          </div>

          {/* Right Column - Webhook Simulator */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', background: 'rgba(255,255,255,0.01)', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '20px', padding: '24px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertCircle size={20} style={{ color: '#fbbf24' }} />
              <h2 style={{ fontSize: '1.25rem', fontWeight: 'bold', margin: 0 }}>Giả lập SePay Webhook</h2>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', lineHeight: '1.4' }}>
              Sao chép **Mã chuyển khoản đang chờ** (ví dụ: `ME123456`) của User bên bảng và dán vào đây để kiểm thử chức năng tự động nâng cấp qua Webhook ngân hàng.
            </p>

            <div style={{ borderBottom: '1px solid rgba(255,255,255,0.05)', margin: '4px 0' }} />

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Mã chuyển khoản (Chứa prefix ME):</span>
                <input 
                  type="text"
                  placeholder="Ví dụ: ME692841"
                  value={simulateCode}
                  onChange={(e) => setSimulateCode(e.target.value)}
                  style={{
                    background: '#16161a',
                    border: '1px solid rgba(255,255,255,0.08)',
                    borderRadius: '8px',
                    padding: '10px 12px',
                    color: '#fff',
                    fontSize: '0.85rem',
                    outline: 'none',
                    fontWeight: 'bold',
                    fontFamily: 'monospace'
                  }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Số tiền chuyển khoản (đ):</span>
                <select
                  value={simulateAmount}
                  onChange={(e) => setSimulateAmount(e.target.value)}
                  style={{
                    background: '#16161a',
                    border: '1px solid rgba(255,255,255,0.08)',
                    borderRadius: '8px',
                    padding: '10px 12px',
                    color: '#fff',
                    fontSize: '0.85rem',
                    outline: 'none'
                  }}
                >
                  <option value="30000">30,000đ (Bù Basic)</option>
                  <option value="69000">69,000đ (Gói Cơ bản)</option>
                  <option value="199000">199,000đ (Gói Premium)</option>
                  <option value="299000">299,000đ (Gói Pro Xóa Logo)</option>
                  <option value="499000">499,000đ (Gói VIP Full Quyền)</option>
                  <option value="999000">999,000đ (Gói Ultra 5x - Nhanh gấp 5 lần)</option>
                  <option value="500000">500,000đ (Bù VIP 499k &rarr; Ultra 5x 999k)</option>
                  <option value="300000">300,000đ (Bù Premium &rarr; VIP 499k)</option>
                  <option value="200000">200,000đ (Bù Pro 299k &rarr; VIP 499k)</option>
                </select>
              </div>

              <button
                onClick={handleSimulateWebhook}
                disabled={simulateLoading}
                className="glass-button"
                style={{
                  width: '100%',
                  padding: '12px',
                  background: simulateLoading ? 'rgba(255,255,255,0.05)' : 'linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%)',
                  color: simulateLoading ? 'var(--text-secondary)' : '#16161a',
                  border: 'none',
                  borderRadius: '8px',
                  fontSize: '0.85rem',
                  fontWeight: 'bold',
                  cursor: simulateLoading ? 'default' : 'pointer',
                  display: 'flex',
                  justifyContent: 'center',
                  alignItems: 'center',
                  gap: '8px',
                  marginTop: '6px'
                }}
              >
                {simulateLoading ? <Loader size={16} className="spin-loader" /> : <Play size={16} />}
                Gửi tín hiệu Webhook Giả lập
              </button>

            </div>
          </div>

        </div>
        )}

        {/* Payments Tab */}
        {adminTab === 'payments' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', background: 'rgba(255,255,255,0.01)', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '20px', padding: '24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <h2 style={{ fontSize: '1.25rem', fontWeight: 'bold', margin: 0 }}>Quản lý Nạp tiền</h2>
              <input
                type="text"
                placeholder="🔍 Tìm email / mã GD / user / gói..."
                value={adminPaymentSearchQuery}
                onChange={(e) => setAdminPaymentSearchQuery(e.target.value)}
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  color: '#fff',
                  fontSize: '0.8rem',
                  outline: 'none',
                  minWidth: '220px'
                }}
              />
            </div>

            {/* Sub-tabs: Pending / Success */}
            <div style={{ display: 'flex', gap: '8px' }}>
              {[
                { key: 'pending', label: `⏳ Đang chờ (${pendingPaymentsCount})` },
                { key: 'success', label: `✅ Thành công (${adminPaymentsList.length})` }
              ].map(t => (
                <button
                  key={t.key}
                  onClick={() => setAdminPaymentTab(t.key)}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 1,
                    padding: '10px 18px', borderRadius: '10px', cursor: 'pointer',
                    fontSize: '0.85rem', fontWeight: 'bold',
                    background: adminPaymentTab === t.key ? 'linear-gradient(135deg, #10b981 0%, #059669 100%)' : 'rgba(255,255,255,0.04)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    color: adminPaymentTab === t.key ? '#fff' : 'var(--text-secondary)',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {adminPaymentTab === 'pending' && (<>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', lineHeight: '1.4', margin: 0 }}>
              Danh sách user đang có mã giao dịch chờ thanh toán. Khi user chuyển khoản xong, hệ thống tự nhận webhook từ ngân hàng — nếu chưa nhận, bạn có thể bấm <b>Xác nhận</b> để duyệt thủ công, hoặc <b>Hủy</b> nếu giao dịch không hợp lệ.
            </p>

            <h3 style={{ fontSize: '1rem', fontWeight: 'bold', margin: '8px 0 0' }}>⏳ Đang chờ thanh toán</h3>

            <div className="admin-table-wrap" style={{ overflowX: 'auto' }}>
              <table className="admin-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)' }}>
                    <th style={{ padding: '12px 8px' }}>User</th>
                    <th style={{ padding: '12px 8px' }}>Mã giao dịch</th>
                    <th style={{ padding: '12px 8px' }}>Gói nâng cấp</th>
                    <th style={{ padding: '12px 8px' }}>Số tiền</th>
                    <th style={{ padding: '12px 8px' }}>Thời gian chờ</th>
                    <th style={{ padding: '12px 8px', textAlign: 'right' }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingPaymentsCount === 0 ? (
                    <tr>
                      <td colSpan="6" style={{ padding: '20px 8px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                        Không có giao dịch nào đang chờ. 🎉
                      </td>
                    </tr>
                  ) : (
                    adminUsersList
                      .filter(u => u.pendingPayment && u.pendingPayment.code)
                      .map(usr => {
                        const pp = usr.pendingPayment;
                        const waitMs = Date.now() - (pp.createdAt || Date.now());
                        const waitLabel = waitMs > 0 ? `${Math.floor(waitMs / 60000)}p ${Math.floor(waitMs % 60000 / 1000)}s` : 'Vừa mới';
                        return (
                          <tr key={usr.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                            <td data-label="User" style={{ padding: '14px 8px' }}>
                              <div style={{ fontWeight: '500', color: '#fff' }}>{usr.email || usr.id}</div>
                              <div style={{ fontSize: '0.65rem', color: 'var(--text-secondary)' }}>{usr.id}</div>
                            </td>
                            <td data-label="Mã GD" style={{ padding: '14px 8px', fontFamily: 'monospace', fontWeight: 'bold', color: '#fbbf24' }}>{pp.code}</td>
                            <td data-label="Gói" style={{ padding: '14px 8px' }}>{pp.tier}</td>
                            <td data-label="Số tiền" style={{ padding: '14px 8px', fontWeight: 'bold' }}>{Number(pp.amount || 0).toLocaleString('vi-VN')}đ</td>
                            <td data-label="Chờ" style={{ padding: '14px 8px', color: waitMs > 3600000 ? '#ef4444' : 'var(--text-secondary)' }}>{waitLabel}</td>
                            <td data-label="Thao tác" data-actions style={{ padding: '14px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              <button
                                onClick={() => handleAdminConfirmPayment(usr.id, pp)}
                                disabled={simulateLoading}
                                style={{
                                  background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                                  border: 'none', borderRadius: '6px', padding: '6px 12px',
                                  fontSize: '0.72rem', fontWeight: 'bold', color: '#fff',
                                  cursor: 'pointer', marginRight: '6px', display: 'inline-flex', alignItems: 'center', gap: '4px'
                                }}
                              >
                                {simulateLoading ? <Loader size={10} className="spin-loader" /> : <Check size={10} />}
                                Xác nhận
                              </button>
                              <button
                                onClick={() => handleAdminCancelPayment(usr.id)}
                                style={{
                                  background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)',
                                  borderRadius: '6px', padding: '6px 12px', fontSize: '0.72rem',
                                  fontWeight: 'bold', color: '#ef4444', cursor: 'pointer'
                                }}
                              >
                                Hủy
                              </button>
                            </td>
                          </tr>
                        );
                      })
                  )}
                </tbody>
              </table>
            </div>
            </>)}

            {adminPaymentTab === 'success' && (<>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <h3 style={{ fontSize: '1rem', fontWeight: 'bold', margin: 0 }}>✅ Lịch sử nạp thành công</h3>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {[
                  { key: 'all', label: `Tất cả (${filteredPayments.length})` },
                  { key: 'webhook', label: `Webhook (${filteredPayments.filter(p => p.source === 'webhook').length})` },
                  { key: 'admin', label: `Thủ công (${filteredPayments.filter(p => p.source === 'admin').length})` }
                ].map(f => (
                  <button
                    key={f.key}
                    onClick={() => setAdminPaymentFilter(f.key)}
                    style={{
                      padding: '6px 12px', borderRadius: '8px', cursor: 'pointer', fontSize: '0.72rem',
                      fontWeight: 'bold', border: '1px solid rgba(255,255,255,0.08)',
                      background: adminPaymentFilter === f.key ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.03)',
                      color: adminPaymentFilter === f.key ? '#10b981' : 'var(--text-secondary)'
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="admin-table-wrap" style={{ overflowX: 'auto' }}>
              <table className="admin-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)' }}>
                    <th style={{ padding: '10px 8px' }}>User</th>
                    <th style={{ padding: '10px 8px' }}>Mã giao dịch</th>
                    <th style={{ padding: '10px 8px' }}>Gói</th>
                    <th style={{ padding: '10px 8px' }}>Số tiền</th>
                    <th style={{ padding: '10px 8px' }}>Nguồn</th>
                    <th style={{ padding: '10px 8px' }}>Thời gian</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPayments.length === 0 ? (
                    <tr>
                      <td colSpan="6" style={{ padding: '30px 8px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                        {adminPaymentsList.length === 0 ? 'Chưa có giao dịch thành công nào. Các giao dịch webhook từ giờ sẽ được ghi lại ở đây.' : 'Không tìm thấy giao dịch phù hợp.'}
                      </td>
                    </tr>
                  ) : (
                    filteredPayments
                      .filter(p => adminPaymentFilter === 'all' || p.source === adminPaymentFilter)
                      .map(p => (
                      <tr key={p.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                        <td data-label="User" style={{ padding: '10px 8px' }}>
                          <div style={{ fontWeight: '500', color: '#fff' }}>{p.email || '—'}</div>
                          <div style={{ fontSize: '0.65rem', color: 'var(--text-secondary)' }}>{p.userId}</div>
                        </td>
                        <td data-label="Mã GD" style={{ padding: '10px 8px', fontFamily: 'monospace', fontWeight: 'bold', color: '#10b981' }}>{p.code}</td>
                        <td data-label="Gói" style={{ padding: '10px 8px' }}>{p.tier}</td>
                        <td data-label="Số tiền" style={{ padding: '10px 8px', fontWeight: 'bold' }}>{Number(p.amount || 0).toLocaleString('vi-VN')}đ</td>
                        <td data-label="Nguồn" style={{ padding: '10px 8px' }}>
                          <span style={{ background: p.source === 'admin' ? 'rgba(59,130,246,0.1)' : 'rgba(16,185,129,0.1)', color: p.source === 'admin' ? '#3b82f6' : '#10b981', padding: '2px 8px', borderRadius: '999px', fontSize: '0.68rem', fontWeight: 'bold' }}>
                            {p.source === 'admin' ? 'Thủ công' : 'Webhook'}
                          </span>
                        </td>
                        <td data-label="Thời gian" style={{ padding: '10px 8px', fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                          {p.createdAt ? new Date(p.createdAt).toLocaleString('vi-VN') : '-'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {!adminPaymentSearchQuery.trim() && adminPaymentsList.length >= adminPaymentsLimit && (
              <div style={{ textAlign: 'center', marginTop: '8px' }}>
                <button
                  onClick={() => setAdminPaymentsLimit(l => l + 10)}
                  style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: '#ececf1', borderRadius: '10px', padding: '10px 24px', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer' }}
                >
                  ⏬ Tải thêm giao dịch (đang hiện {adminPaymentsList.length})
                </button>
              </div>
            )}
            {adminPaymentsList.length === 0 && (
              <div style={{ textAlign: 'center', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                Các giao dịch webhook từ giờ sẽ được ghi lại ở đây.
              </div>
            )}
            </>)}
          </div>
        )}

        {/* Tasks Tab */}
        {adminTab === 'tasks' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', background: 'rgba(255,255,255,0.01)', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '20px', padding: '24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <h2 style={{ fontSize: '1.25rem', fontWeight: 'bold', margin: 0 }}>Quản lý Tasks</h2>
              <input
                type="text"
                placeholder="🔍 Tìm ID / user / prompt / trạng thái..."
                value={adminTaskSearchQuery}
                onChange={(e) => setAdminTaskSearchQuery(e.target.value)}
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  color: '#fff',
                  fontSize: '0.8rem',
                  outline: 'none',
                  minWidth: '220px'
                }}
              />
            </div>

              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {[
                  { key: 'all', label: `Tất cả (${filteredTasks.length})` },
                  { key: 'pending', label: `Chờ (${filteredTasks.filter(t => t.status === 'pending').length})` },
                  { key: 'processing', label: `Đang xử lý (${filteredTasks.filter(t => t.status === 'generating' || t.status === 'processing').length})` },
                  { key: 'completed', label: `Thành công (${filteredTasks.filter(t => t.status === 'completed').length})` },
                  { key: 'failed', label: `Thất bại (${filteredTasks.filter(t => t.status === 'failed').length})` }
                ].map(f => (
                  <button
                    key={f.key}
                    onClick={() => setAdminTaskFilter(f.key)}
                    style={{
                      padding: '6px 12px', borderRadius: '8px', cursor: 'pointer', fontSize: '0.72rem',
                      fontWeight: 'bold', border: '1px solid rgba(255,255,255,0.08)',
                      background: adminTaskFilter === f.key ? 'rgba(59,130,246,0.2)' : 'rgba(255,255,255,0.03)',
                      color: adminTaskFilter === f.key ? '#3b82f6' : 'var(--text-secondary)'
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

            <div className="admin-table-wrap" style={{ overflowX: 'auto' }}>
              <table className="admin-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)' }}>
                    <th style={{ padding: '10px 8px' }}>Loại</th>
                    <th style={{ padding: '10px 8px' }}>ID</th>
                    <th style={{ padding: '10px 8px' }}>User</th>
                    <th style={{ padding: '10px 8px' }}>Prompt</th>
                    <th style={{ padding: '10px 8px' }}>Trạng thái</th>
                    <th style={{ padding: '10px 8px' }}>Thời gian</th>
                    <th style={{ padding: '10px 8px', textAlign: 'right' }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTasks.length === 0 ? (
                    <tr>
                      <td colSpan="7" style={{ padding: '40px 8px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                        {adminTasksList.length === 0 ? 'Chưa có task nào.' : 'Không tìm thấy task phù hợp.'}
                      </td>
                    </tr>
                  ) : (
                    filteredTasks
                      .filter(t => {
                        if (adminTaskFilter === 'all') return true;
                        if (adminTaskFilter === 'pending') return t.status === 'pending';
                        if (adminTaskFilter === 'processing') return t.status === 'generating' || t.status === 'processing';
                        if (adminTaskFilter === 'completed') return t.status === 'completed';
                        if (adminTaskFilter === 'failed') return t.status === 'failed';
                        return true;
                      })
                      .map(task => {
                        const statusColor = task.status === 'completed' ? '#10b981' : task.status === 'failed' ? '#ef4444' : task.status === 'pending' ? '#fbbf24' : '#3b82f6';
                        return (
                          <tr key={task.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                            <td data-label="Loại" style={{ padding: '10px 8px' }}>{task.type === 'video' ? '🎬' : '🖼️'}</td>
                            <td data-label="ID" style={{ padding: '10px 8px', fontFamily: 'monospace', fontSize: '0.72rem' }}>{task.id}</td>
                            <td data-label="User" style={{ padding: '10px 8px', fontSize: '0.72rem' }}>{task.userId || '-'}</td>
                            <td data-label="Prompt" data-full style={{ padding: '10px 8px', maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-secondary)' }}>
                              {(task.prompt || '').slice(0, 60)}
                            </td>
                            <td data-label="Trạng thái" style={{ padding: '10px 8px' }}>
                              <span style={{ background: `${statusColor}1a`, color: statusColor, padding: '2px 8px', borderRadius: '999px', fontSize: '0.68rem', fontWeight: 'bold' }}>
                                {task.status}
                              </span>
                            </td>
                            <td data-label="Thời gian" style={{ padding: '10px 8px', fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                              {task.createdAt ? new Date(task.createdAt).toLocaleString('vi-VN') : '-'}
                            </td>
                            <td data-label="Thao tác" data-actions style={{ padding: '10px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              {task.error && task.status === 'failed' && (
                                <span title={task.error} style={{ cursor: 'help', color: '#ef4444', fontSize: '0.7rem', marginRight: '8px' }}>⚠️</span>
                              )}
                              <div style={{ display: 'inline-flex', flexDirection: 'column', gap: '5px' }}>
                                <button
                                  onClick={() => handleDeleteTask(task.id)}
                                  style={{
                                    background: 'rgba(239,68,68,0.1)', border: 'none', borderRadius: '6px',
                                    padding: '5px 10px', fontSize: '0.7rem', fontWeight: 'bold', color: '#ef4444', cursor: 'pointer'
                                  }}
                                >
                                  Xóa
                                </button>
                                {canRetryTask(task) && task.userId === user.uid && (
                                  <button
                                    onClick={() => handleRetryTask(task.id)}
                                    disabled={retryingTaskId === task.id}
                                    style={{ background: 'rgba(59,130,246,0.12)', border: 'none', borderRadius: '6px', padding: '5px 10px', fontSize: '0.7rem', fontWeight: 'bold', color: '#60a5fa', cursor: retryingTaskId === task.id ? 'wait' : 'pointer' }}
                                  >
                                    {retryingTaskId === task.id ? 'Đang thử...' : 'Thử lại'}
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                  )}
                </tbody>
              </table>
            </div>
            {!adminTaskSearchQuery.trim() && adminTasksList.length >= adminTasksLimit && (
              <div style={{ textAlign: 'center', marginTop: '8px' }}>
                <button
                  onClick={() => setAdminTasksLimit(l => l + 10)}
                  style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: '#ececf1', borderRadius: '10px', padding: '10px 24px', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer' }}
                >
                  ⏬ Tải thêm task (đang hiện {adminTasksList.length})
                </button>
              </div>
            )}
          </div>
        )}

      </div>
    );
  };

  const updateAutoToolCharacter = (index, field, value) => {
    setAutoToolCharacters(current => current.map((character, characterIndex) => (
      characterIndex === index ? { ...character, [field]: value } : character
    )));
  };

  const updateAutoToolStyle = (field, value) => {
    setAutoToolStyle(current => ({ ...current, [field]: value }));
  };

  const updateAutoToolScene = (index, field, value) => {
    setAutoToolScenes(current => current.map((scene, sceneIndex) => (
      sceneIndex === index ? { ...scene, [field]: value } : scene
    )));
  };

  const handleAutoToolImageSelect = (index, event) => {
    const file = Array.from(event.target.files || []).find(selectedFile => selectedFile.type.startsWith('image/'));
    if (file) {
      setAutoToolCharacters(current => current.map((character, characterIndex) => {
        if (characterIndex !== index) return character;
        if (character.previewUrl) URL.revokeObjectURL(character.previewUrl);
        return { ...character, file, previewUrl: URL.createObjectURL(file) };
      }));
    }
    event.target.value = '';
  };

  const addAutoToolCharacter = () => {
    if (autoToolCharacters.length < 3) {
      setAutoToolCharacters(current => [...current, createEmptyAutoToolCharacter()]);
    }
  };

  const removeAutoToolCharacter = (index) => {
    if (autoToolCharacters.length <= 1) return;
    setAutoToolCharacters(current => {
      const character = current[index];
      if (character?.previewUrl) URL.revokeObjectURL(character.previewUrl);
      return current.filter((_, characterIndex) => characterIndex !== index);
    });
  };

  const addAutoToolScene = () => {
    if (autoToolScenes.length < 6) {
      setAutoToolScenes(current => [...current, createEmptyAutoToolScene()]);
    }
  };

  const removeAutoToolScene = (index) => {
    if (autoToolScenes.length <= 1) return;
    setAutoToolScenes(current => current.filter((_, sceneIndex) => sceneIndex !== index));
  };

  const openAutoToolProject = async (projectId) => {
    if (!user || autoToolSaving || autoToolCreating) return;
    setAutoToolProjectLoading(true);
    setAutoToolError(null);
    setAutoToolJobId(null);
    setAutoToolJob(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/autotool/projects/${projectId}`, {
        headers: authHeaders(token)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      if (!data.project) throw new Error('Máy chủ không trả về project.');
      const project = normalizeAutoToolProject(data.project);
      setAutoToolProject(project);
      applyAutoToolDraft(project);
      setAutoToolStep(1);
    } catch (error) {
      console.error('AutoTool project open failed:', error);
      setAutoToolError(error.message || 'Không thể mở project.');
    } finally {
      setAutoToolProjectLoading(false);
    }
  };

  const closeAutoToolProject = () => {
    if (autoToolSaving || autoToolCreating) return;
    setAutoToolProject(null);
    setAutoToolJobId(null);
    setAutoToolJob(null);
    setAutoToolError(null);
  };

  const createAutoToolProject = async () => {
    const name = autoToolTopic.trim();
    if (!name) {
      setAutoToolError('Vui lòng nhập tên project (chủ đề/series).');
      return;
    }
    if (autoToolSaving) return;
    setAutoToolSaving(true);
    setAutoToolError(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/autotool/projects`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      if (!data.project?.id) throw new Error('Máy chủ không trả về project mới.');
      setAutoToolTopic('');
      await openAutoToolProject(data.project.id);
    } catch (error) {
      console.error('AutoTool project creation failed:', error);
      setAutoToolError(error.message || 'Không thể tạo project.');
    } finally {
      setAutoToolSaving(false);
    }
  };

  const deleteAutoToolProject = async (projectId) => {
    if (autoToolSaving || autoToolCreating) return;
    if (!window.confirm('Xóa project này và toàn bộ cấu hình? Các tập đã tạo vẫn còn trên R2.')) return;
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/autotool/projects/${projectId}`, {
        method: 'DELETE',
        headers: authHeaders(token)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      setAutoToolProjects(current => current.filter(project => project.id !== projectId));
      if (autoToolProject?.id === projectId) setAutoToolProject(null);
    } catch (error) {
      console.error('AutoTool project delete failed:', error);
      setAutoToolError(error.message || 'Không thể xóa project.');
    }
  };

  const runAutoToolAi = async (action, { topic, characterIndex } = {}) => {
    if (!user || !autoToolProject || autoToolSaving || autoToolCreating) return;
    if (autoToolAiLoading) return;
    setAutoToolAiLoading(action);
    setAutoToolError(null);
    try {
      const token = await user.getIdToken();
      const body = topic !== undefined ? { topic } : (characterIndex !== undefined ? { characterIndex } : {});
      const response = await fetch(`${API_BASE}/api/autotool/projects/${autoToolProject.id}/ai/${action}`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);

      if (action === 'idea') {
        const draft = data.draft || {};
        const overview = draft.overview || autoToolTopic;
        setAutoToolTopic(overview);
        const characters = Array.isArray(draft.characters) && draft.characters.length
          ? draft.characters.map(character => ({
              name: character.name || '',
              age: character.age ?? '',
              description: character.description || '',
              imageUrl: '',
              file: null,
              previewUrl: ''
            }))
          : [createEmptyAutoToolCharacter()];
        autoToolCharactersRef.current = characters;
        setAutoToolCharacters(characters);
        setAutoToolStyle({ ...EMPTY_AUTO_TOOL_STYLE, ...(draft.style || {}) });
        setAutoToolProject(current => current ? { ...current, name: draft.name, overview: draft.overview, mode: draft.mode } : current);
      } else if (action === 'characters') {
        const characters = Array.isArray(data.characters) && data.characters.length
          ? data.characters.map(character => ({
              name: character.name || '',
              age: character.age ?? '',
              description: character.description || '',
              imageUrl: '',
              file: null,
              previewUrl: ''
            }))
          : [createEmptyAutoToolCharacter()];
        autoToolCharactersRef.current = characters;
        setAutoToolCharacters(characters);
      } else if (action === 'style') {
        setAutoToolStyle({ ...EMPTY_AUTO_TOOL_STYLE, ...(data.style || {}) });
      } else if (action === 'scenes') {
        const plan = data.plan || {};
        setAutoToolEpisodeTitle(plan.episodeTitle || '');
        setAutoToolScenes(Array.isArray(plan.scenes) && plan.scenes.length
          ? plan.scenes.map(scene => ({
              title: scene.title || '',
              imagePrompt: scene.imagePrompt || '',
              videoPrompt: scene.videoPrompt || ''
            }))
          : [createEmptyAutoToolScene()]);
      } else if (action === 'character-image') {
        if (data.imageUrl && Number.isInteger(characterIndex)) {
          setAutoToolCharacters(current => current.map((character, index) => (
            index === characterIndex ? { ...character, imageUrl: data.imageUrl } : character
          )));
          setAutoToolProject(current => current ? {
            ...current,
            characters: current.characters.map((character, index) => (
              index === characterIndex ? { ...character, imageUrl: data.imageUrl } : character
            )),
            characterImageUrls: current.characterImageUrls.map((url, index) => index === characterIndex ? data.imageUrl : url)
          } : current);
        }
      }
    } catch (error) {
      console.error(`AutoTool AI action "${action}" failed:`, error);
      setAutoToolError(error.message || 'Lỗi khi AI tạo bản nháp.');
    } finally {
      setAutoToolAiLoading(null);
    }
  };

  const handleAutoToolSave = async (fields) => {
    if (!user || !currentUserIsAdmin || autoToolSaving || autoToolCreating || !autoToolProject) return;

    if (fields.scenes) {
      const validScenes = autoToolScenes.length >= 1 && autoToolScenes.length <= 6 && autoToolScenes.every(scene => (
        scene.imagePrompt.trim() && scene.videoPrompt.trim()
      ));
      if (!validScenes) {
        setAutoToolError('Mỗi cảnh cần đủ imagePrompt và videoPrompt (1-6 cảnh).');
        return;
      }
    }

    setAutoToolSaving(true);
    setAutoToolError(null);
    try {
      const token = await user.getIdToken();
      const formData = new FormData();
      const characters = autoToolCharacters.map(character => ({
        name: character.name.trim(),
        age: String(character.age || '').trim(),
        description: character.description.trim(),
        imageUrl: character.imageUrl || ''
      }));
      const imageIndexes = [];

      formData.append('name', fields.name !== undefined ? fields.name : (autoToolProject.name || ''));
      formData.append('overview', fields.overview !== undefined ? fields.overview : (autoToolProject.overview || ''));
      formData.append('mode', fields.mode !== undefined ? fields.mode : (autoToolProject.mode || 'series'));
      formData.append('artStyle', fields.style !== undefined ? autoToolStyle.artStyle : (autoToolProject.style?.artStyle || ''));
      formData.append('colorPalette', fields.style !== undefined ? autoToolStyle.colorPalette : (autoToolProject.style?.colorPalette || ''));
      formData.append('mood', fields.style !== undefined ? autoToolStyle.mood : (autoToolProject.style?.mood || ''));
      formData.append('lighting', fields.style !== undefined ? autoToolStyle.lighting : (autoToolProject.style?.lighting || ''));
      formData.append('camera', fields.style !== undefined ? autoToolStyle.camera : (autoToolProject.style?.camera || ''));
      formData.append('characters', JSON.stringify(characters));
      autoToolCharacters.forEach((character, index) => {
        if (!character.file) return;
        imageIndexes.push(index);
        formData.append('characterImages', character.file);
      });
      formData.append('imageIndexes', JSON.stringify(imageIndexes));
      if (fields.scenes !== undefined) {
        formData.append('scenes', JSON.stringify(autoToolScenes.map(scene => ({
          title: scene.title.trim(),
          imagePrompt: scene.imagePrompt.trim(),
          videoPrompt: scene.videoPrompt.trim()
        }))));
      }

      const response = await fetch(`${API_BASE}/api/autotool/projects/${autoToolProject.id}`, {
        method: 'PUT',
        headers: authHeaders(token),
        body: formData
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      if (!data.project) throw new Error('Máy chủ không trả về project đã lưu.');

      const project = normalizeAutoToolProject({ ...data.project, id: autoToolProject.id });
      setAutoToolProject(project);
      applyAutoToolDraft(project);
      setAutoToolProjects(current => current.map(existing => existing.id === project.id ? project : existing));
      return project;
    } catch (error) {
      console.error('AutoTool project saving failed:', error);
      setAutoToolError(error.message || 'Không thể lưu project.');
    } finally {
      setAutoToolSaving(false);
    }
    return null;
  };

  const handleAutoToolCreateJob = async () => {
    if (!user || !currentUserIsAdmin || !autoToolProject || autoToolSaving || autoToolCreating) return;
    if (!autoToolScenes.length || !autoToolProject.characters.every(character => character.imageUrl)) {
      setAutoToolError('Cần đủ ảnh nhân vật và kịch bản cảnh trước khi tạo tập.');
      return;
    }

    setAutoToolCreating(true);
    setAutoToolError(null);
    setAutoToolJobId(null);
    setAutoToolJob(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/autotool/jobs`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: autoToolProject.id })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      if (!data.jobId) throw new Error('Máy chủ không trả về mã công việc.');

      setAutoToolJobId(data.jobId);
      setAutoToolJob({ status: data.status || 'Đang khởi tạo', episodeNumber: data.episodeNumber });
    } catch (error) {
      console.error('AutoTool job creation failed:', error);
      setAutoToolError(error.message || 'Không thể tạo tập mới. Vui lòng thử lại.');
    } finally {
      setAutoToolCreating(false);
    }
  };

  const createDramaScript = async () => {
    if (dramaSaving) return;
    setDramaSaving(true);
    setDramaError(null);
    try {
      const token = await user.getIdToken();
      const topic = dramaTopic.trim();
      const response = await fetch(`${API_BASE}/api/drama/scripts`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, channelType })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || data.message || `Không thể tạo kịch bản (HTTP ${response.status}).`);
      if (!data.script) throw new Error('Máy chủ chưa trả về kịch bản, vui lòng thử lại.');
      const normalized = normalizeDramaScript({ ...data.script, id: data.script.id });
      setDramaScript(normalized);
      setDramaScriptSavedState(normalized);
      setDramaScripts(current => [normalized, ...current]);
    } catch (error) {
      console.error('Drama script creation failed:', error);
      const rawMsg = String(error?.message || '');
      setDramaError(/load failed|failed to fetch|networkerror/i.test(rawMsg)
        ? 'Kết nối mạng bị gián đoạn khi tạo kịch bản. Vui lòng giữ màn hình sáng và thử lại!'
        : (rawMsg || 'Không thể tạo kịch bản.'));
    } finally {
      setDramaSaving(false);
    }
  };

  const generateDramaScript = async () => {
    if (!user || !dramaScript?.id || dramaAiLoading || dramaSaving) return;
    setDramaAiLoading(true);
    setDramaError(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${dramaScript.id}/ai/generate`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: dramaTopic || dramaScript.topic, channelType })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      if (!data.script) throw new Error('Máy chủ không trả về kịch bản.');
      const normalized = normalizeDramaScript({ ...data.script, id: dramaScript.id });
      setDramaScript(normalized);
      setDramaScriptSavedState(normalized);
      setDramaScripts(current => current.map(script => script.id === dramaScript.id ? normalized : script));
    } catch (error) {
      console.error('Drama AI script generation failed:', error);
      setDramaError(error.message || 'AI chưa tạo được kịch bản. Vui lòng thử lại.');
    } finally {
      setDramaAiLoading(false);
    }
  };

  const saveDramaScript = async (fields = {}) => {
    if (!user || !dramaScript?.id || dramaSaving) return;
    setDramaSaving(true);
    setDramaError(null);
    try {
      const payload = {
        ...fields,
        status: fields.status || 'draft'
      };
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${dramaScript.id}`, {
        method: 'PUT',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      const normalized = normalizeDramaScript({ ...data.script, id: dramaScript.id });
      setDramaScript(normalized);
      setDramaScriptSavedState(normalized);
      setDramaScripts(current => current.map(script => script.id === dramaScript.id ? normalized : script));
    } catch (error) {
      console.error('Drama script save failed:', error);
      setDramaError(error.message || 'Không thể lưu kịch bản.');
    } finally {
      setDramaSaving(false);
    }
  };

  const deleteDramaScript = async (scriptId) => {
    if (!user || dramaSaving) return;
    if (!window.confirm('Xóa kịch bản này? Các video đã tạo vẫn còn trên R2.')) return;
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${scriptId}`, {
        method: 'DELETE',
        headers: authHeaders(token)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      setDramaScripts(current => current.filter(script => script.id !== scriptId));
      if (dramaScript?.id === scriptId) setDramaScript(null);
    } catch (error) {
      console.error('Drama script delete failed:', error);
      setDramaError(error.message || 'Không thể xóa kịch bản.');
    }
  };

  const restoreDramaJob = async (scriptId) => {
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${scriptId}/jobs/latest`, {
        headers: authHeaders(token)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
      if (data.job) {
        setDramaJobId(data.job.id);
        setDramaJob(data.job);
        if (data.job.status === 'completed' || data.job.status === 'failed') {
          setDramaJobId(null);
          setDramaJob(data.job);
        }
      }
    } catch (error) {
      console.error('Drama job restore failed:', error);
    }
  };

  const openDramaScript = async (scriptId) => {
    if (!user || dramaScriptLoading) return;
    setDramaScriptLoading(true);
    setDramaError(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${scriptId}`, {
        headers: authHeaders(token)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      const normalized = normalizeDramaScript({ ...data.script, id: scriptId });
      setDramaScript(normalized);
      setDramaScriptSavedState(normalized);
      setDramaTopic(normalized.topic || '');
      await restoreDramaJob(scriptId);
    } catch (error) {
      console.error('Drama script open failed:', error);
      setDramaError(error.message || 'Không thể mở kịch bản.');
    } finally {
      setDramaScriptLoading(false);
    }
  };

  const closeDramaScript = () => {
    setDramaScript(null);
    setDramaScriptSavedState(null);
    setDramaJobId(null);
    setDramaJob(null);
    setDramaError(null);
    setDramaTopic('');
  };

  const handleDramaCreateJob = async () => {
    if (!user || !dramaScript?.id || dramaCreating) return;
    if (!dramaScript.title || !dramaScript.scenes.length) {
      setDramaError('Cần có tiêu đề và kịch bản cảnh trước khi tạo video.');
      return;
    }
    setDramaCreating(true);
    setDramaError(null);
    setDramaJobId(null);
    setDramaJob(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${dramaScript.id}/jobs`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      if (!data.jobId) throw new Error('Máy chủ không trả về mã công việc.');
      setDramaJobId(data.jobId);
      setDramaJob({ status: data.status || 'Đang khởi tạo', episodeNumber: data.episodeNumber });
    } catch (error) {
      console.error('Drama job creation failed:', error);
      setDramaError(error.message || 'Không thể tạo video. Vui lòng thử lại.');
    } finally {
      setDramaCreating(false);
    }
  };

  const cancelDramaJob = async (jobId) => {
    if (!user || !jobId) return;
    if (window.confirm('Bạn có chắc chắn muốn dừng tác vụ này không?')) {
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/drama/jobs/${jobId}/cancel`, {
          method: 'POST',
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
        
        setDramaJob(prev => prev ? { ...prev, status: 'failed', error: 'Đã dừng chạy.' } : null);
        setDramaJobId(null);
      } catch (error) {
        console.error('Cancel drama job failed:', error);
        setDramaError(error.message || 'Không thể dừng tác vụ.');
      }
    }
  };

  const handleDramaSceneMedia = async (sceneIndex, mediaType) => {
    if (!user || !dramaScript?.id || dramaSceneBusy[`${sceneIndex}:${mediaType}`]) return;
    setDramaSceneBusy(current => ({ ...current, [`${sceneIndex}:${mediaType}`]: true }));
    setDramaError(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(`${API_BASE}/api/drama/scripts/${dramaScript.id}/scenes/${sceneIndex}/${mediaType}`, {
        method: 'POST',
        headers: authHeaders(token)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.message || `Server returned code ${response.status}`);
      setDramaScript(current => {
        const scenes = [...current.scenes];
        scenes[sceneIndex] = {
          ...scenes[sceneIndex],
          [`${mediaType}Status`]: 'processing',
          [`${mediaType}TaskId`]: data.taskId || scenes[sceneIndex][`${mediaType}TaskId`]
        };
        return { ...current, scenes };
      });
    } catch (error) {
      console.error('Drama scene media failed:', error);
      setDramaError(error.message || 'Không thể tạo media cho cảnh này.');
    } finally {
      setDramaSceneBusy(current => ({ ...current, [`${sceneIndex}:${mediaType}`]: false }));
    }
  };

  // Poll the script doc while any scene is processing, to surface media URLs.
  useEffect(() => {
    if (!user || !dramaScript?.id) return;
    const processingScenes = (dramaScript.scenes || []).some(scene =>
      scene.imageStatus === 'processing' || scene.startImageStatus === 'processing' || scene.endImageStatus === 'processing' || scene.videoStatus === 'processing'
    );
    if (!processingScenes) return;
    let cancelled = false;
    let interval = null;

    const fetchScript = async () => {
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/drama/scripts/${dramaScript.id}`, {
          headers: authHeaders(token)
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
        if (cancelled) return;
        const normalized = normalizeDramaScript({ ...data.script, id: dramaScript.id });
        setDramaScript(current => {
          if (!current) return normalized;
          const mergedScenes = (current.scenes || []).map((scene, index) => {
            const remoteScene = normalized.scenes[index];
            if (!remoteScene) return scene;
            return {
              ...scene,
              imageUrl: remoteScene.imageUrl || scene.imageUrl,
              startImageUrl: remoteScene.startImageUrl || scene.startImageUrl || remoteScene.imageUrl || scene.imageUrl,
              endImageUrl: remoteScene.endImageUrl || scene.endImageUrl,
              videoUrl: remoteScene.videoUrl || scene.videoUrl,
              imageTaskId: remoteScene.imageTaskId || scene.imageTaskId,
              startImageTaskId: remoteScene.startImageTaskId || scene.startImageTaskId,
              endImageTaskId: remoteScene.endImageTaskId || scene.endImageTaskId,
              videoTaskId: remoteScene.videoTaskId || scene.videoTaskId,
              imageStatus: remoteScene.imageStatus || scene.imageStatus,
              startImageStatus: remoteScene.startImageStatus || scene.startImageStatus,
              endImageStatus: remoteScene.endImageStatus || scene.endImageStatus,
              videoStatus: remoteScene.videoStatus || scene.videoStatus
            };
          });
          return { ...current, scenes: mergedScenes, updatedAt: normalized.updatedAt };
        });
        const stillProcessing = (normalized.scenes || []).some(scene =>
          scene.imageStatus === 'processing' || scene.startImageStatus === 'processing' || scene.endImageStatus === 'processing' || scene.videoStatus === 'processing'
        );
        if (!stillProcessing && interval) {
          clearInterval(interval);
          interval = null;
        }
      } catch (error) {
        console.error('Drama scene media polling failed:', error);
        if (!cancelled) setDramaError(error.message || 'Không thể theo dõi tiến trình tạo media cảnh.');
      }
    };

    fetchScript();
    interval = setInterval(fetchScript, 4000);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [dramaScript?.id, dramaScript?.scenes, user]);

  const renderToolsView = () => {
    return (
      <div className="container" style={{ maxWidth: '1000px', margin: '0 auto', padding: '40px 20px', display: 'flex', flexDirection: 'column', gap: '32px', color: '#fff' }}>
        
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <LayoutGrid size={28} style={{ color: '#a78bfa' }} />
              <h1 style={{ fontSize: 'clamp(1.8rem, 5vw, 2.2rem)', fontWeight: '800', margin: 0, background: 'linear-gradient(135deg, #a78bfa 0%, #f472b6 100%)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>
                Danh sách công cụ AI
              </h1>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginTop: '6px', margin: 0 }}>
              Khám phá và sử dụng các công cụ AI chuyên nghiệp hỗ trợ sáng tạo nội dung.
            </p>
          </div>
          <button
            type="button"
            onClick={() => { window.location.hash = ''; }}
            className="glass-button"
            style={{ width: '40px', height: '40px', padding: 0, borderRadius: '50%', flexShrink: 0 }}
            title="Quay lại Trang chủ"
          >
            <ArrowLeft size={18} />
          </button>
        </div>

        {/* Title: Công cụ chung */}
        <div style={{ marginTop: '10px' }}>
          <h2 style={{ fontSize: '1.1rem', fontWeight: '800', color: '#a78bfa', margin: '0 0 16px 0', textTransform: 'uppercase', letterSpacing: '0.5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
            🛠️ Công cụ chung
          </h2>
          <div className="common-tools-grid">
            {/* Simple Button 1: Audio Tool */}
            <div 
              className="glass-panel common-tool-card" 
              onClick={() => { window.location.hash = '#audio'; }}
              style={{
                border: '1px solid rgba(16, 185, 129, 0.2)',
                background: 'rgba(16, 185, 129, 0.02)'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-3px)';
                e.currentTarget.style.borderColor = 'rgba(16, 185, 129, 0.6)';
                e.currentTarget.style.boxShadow = '0 8px 25px rgba(16, 185, 129, 0.15)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(16, 185, 129, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
              }}
            >
              <div className="card-info" style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                <span className="card-emoji" style={{ fontSize: '2rem' }}>🎙️</span>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <h3 className="card-title" style={{ fontSize: '1.1rem', fontWeight: '700', margin: 0, color: '#10b981' }}>Audio AI</h3>
                  <p className="card-desc" style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', margin: '4px 0 0 0' }}>Nhân bản giọng đọc AI tiếng Việt</p>
                </div>
              </div>
              <span className="card-arrow" style={{ fontSize: '1.2rem', color: '#10b981' }}>➔</span>
            </div>

            {/* Simple Button 2: Video Merge Tool */}
            <div 
              className="glass-panel common-tool-card" 
              onClick={() => { window.location.hash = '#merge-video'; }}
              style={{
                border: '1px solid rgba(139, 92, 246, 0.2)',
                background: 'rgba(139, 92, 246, 0.02)'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-3px)';
                e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.6)';
                e.currentTarget.style.boxShadow = '0 8px 25px rgba(139, 92, 246, 0.15)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
              }}
            >
              <div className="card-info" style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                <span className="card-emoji" style={{ fontSize: '2rem' }}>🎬</span>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <h3 className="card-title" style={{ fontSize: '1.1rem', fontWeight: '700', margin: 0, color: '#a78bfa' }}>Ghép Video</h3>
                  <p className="card-desc" style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', margin: '4px 0 0 0' }}>Ghép nối các thước phim từ Thư viện</p>
                </div>
              </div>
              <span className="card-arrow" style={{ fontSize: '1.2rem', color: '#a78bfa' }}>➔</span>
            </div>
          </div>
        </div>

        {/* Title: Các dạng kênh */}
        <div style={{ marginTop: '20px' }}>
          <h2 style={{ fontSize: '1.1rem', fontWeight: '800', color: '#f472b6', margin: '0 0 16px 0', textTransform: 'uppercase', letterSpacing: '0.5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
            📺 Các dạng kênh AI
          </h2>
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
            gap: '24px'
          }}>
            {/* Card 2: Drama Tool */}
            <div 
              className="glass-panel" 
              onClick={() => { window.location.hash = '#drama'; }}
              style={{
                padding: 0,
                overflow: 'hidden',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                border: '1px solid rgba(236, 72, 153, 0.2)',
                position: 'relative'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-6px)';
                e.currentTarget.style.borderColor = 'rgba(236, 72, 153, 0.6)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(236, 72, 153, 0.15)';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1.05)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(236, 72, 153, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1)';
              }}
            >
              <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', borderBottom: '1px solid rgba(236, 72, 153, 0.15)' }}>
                <img 
                  src="/drama_tool_preview.jpg" 
                  alt="Drama Tool Preview" 
                  className="tool-img"
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform 0.4s ease' }} 
                />
              </div>
              <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <Clapperboard size={20} style={{ color: '#ec4899' }} />
                  <h3 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: '#ec4899' }}>Xây Kênh Mẹ Chồng Nàng Dâu</h3>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', lineHeight: '1.5', margin: 0, flex: 1 }}>
                  Công cụ tự động hóa xây kênh drama mẹ chồng nàng dâu bằng AI. Tạo kịch bản kịch tính, tự vẽ ảnh và dựng video 9:16 nhép miệng (Lip-Sync) giọng đọc cực hay.
                </p>
                <button 
                  type="button" 
                  className="glass-button"
                  style={{ 
                    width: '100%', 
                    padding: '12px', 
                    background: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)',
                    border: 'none',
                    color: '#fff',
                    fontWeight: 'bold',
                    marginTop: '10px'
                  }}
                >
                  {hasFullToolAccess ? 'Trải nghiệm ngay' : '🔒 Yêu cầu Gói VIP 499k'}
                </button>
              </div>
            </div>

            {/* Card 3: Sumo Deer Tool */}
            <div 
              className="glass-panel" 
              onClick={() => { window.location.hash = '#sumo'; }}
              style={{
                padding: 0,
                overflow: 'hidden',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                border: '1px solid rgba(245, 158, 11, 0.2)',
                position: 'relative'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-6px)';
                e.currentTarget.style.borderColor = 'rgba(245, 158, 11, 0.6)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(245, 158, 11, 0.15)';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1.05)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(245, 158, 11, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1)';
              }}
            >
              <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', borderBottom: '1px solid rgba(245, 158, 11, 0.15)' }}>
                <img 
                  src="/sumo_tool_preview.jpg" 
                  alt="Sumo Tool Preview" 
                  className="tool-img"
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform 0.4s ease' }} 
                />
              </div>
              <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '1.25rem' }}>🦌</span>
                  <h3 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: '#f59e0b' }}>Xây Kênh Gạc Hươu Sumo</h3>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', lineHeight: '1.5', margin: 0, flex: 1 }}>
                  Công cụ tự động hóa xây kênh chia sẻ kiến thức dinh dưỡng cho bé. Sử dụng nhân vật hươu Sumo thông thái và em bé để tạo kịch bản học tập vui nhộn.
                </p>
                <button 
                  type="button" 
                  className="glass-button"
                  style={{ 
                    width: '100%', 
                    padding: '12px', 
                    background: 'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)',
                    border: 'none',
                    color: '#fff',
                    fontWeight: 'bold',
                    marginTop: '10px'
                  }}
                >
                  {hasFullToolAccess ? 'Trải nghiệm ngay' : '🔒 Yêu cầu Gói VIP 499k'}
                </button>
              </div>
            </div>

            {/* Card 4: Fashion Transformation (Thời trang Biến hình) - View Only */}
            <div 
              className="glass-panel" 
              style={{
                padding: 0,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                border: '1px solid rgba(168, 85, 247, 0.2)',
                position: 'relative'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-6px)';
                e.currentTarget.style.borderColor = 'rgba(168, 85, 247, 0.6)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(168, 85, 247, 0.15)';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1.05)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(168, 85, 247, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1)';
              }}
            >
              <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', borderBottom: '1px solid rgba(168, 85, 247, 0.15)' }}>
                <img 
                  src="/transform_preview.jpg" 
                  alt="Thời trang biến hình" 
                  className="tool-img"
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform 0.4s ease' }} 
                />
              </div>
              <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '1.25rem' }}>👗</span>
                  <h3 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: '#a855f7' }}>Thời Trang Biến Hình AI</h3>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', lineHeight: '1.5', margin: 0, flex: 1 }}>
                  Biến hình ảo diệu từ trang phục ngủ, mặc nhà sang các bộ đầm dạ tiệc lộng lẫy phong cách hoạt hình 3D Pixar, tạo clip Before/After triệu view.
                </p>
                <button 
                  type="button" 
                  disabled
                  className="glass-button"
                  style={{ 
                    width: '100%', 
                    padding: '12px', 
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px dashed rgba(168, 85, 247, 0.3)',
                    color: 'rgba(255, 255, 255, 0.4)',
                    fontWeight: 'bold',
                    marginTop: '10px',
                    cursor: 'not-allowed'
                  }}
                >
                  Sắp ra mắt
                </button>
              </div>
            </div>

            {/* Card 5: Accessories & Bags (Giày Dép - Túi Xách) - View Only */}
            <div 
              className="glass-panel" 
              style={{
                padding: 0,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                border: '1px solid rgba(249, 115, 22, 0.2)',
                position: 'relative'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-6px)';
                e.currentTarget.style.borderColor = 'rgba(249, 115, 22, 0.6)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(249, 115, 22, 0.15)';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1.05)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(249, 115, 22, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1)';
              }}
            >
              <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', borderBottom: '1px solid rgba(249, 115, 22, 0.15)' }}>
                <img 
                  src="/accessory_preview.jpg" 
                  alt="Giày dép túi xách" 
                  className="tool-img"
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform 0.4s ease' }} 
                />
              </div>
              <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '1.25rem' }}>👜</span>
                  <h3 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: '#f97316' }}>Giày Dép - Túi Xách AI</h3>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', lineHeight: '1.5', margin: 0, flex: 1 }}>
                  Chỉ cần cung cấp 1 ảnh sản phẩm túi xách, giày dép hoặc đồng hồ để tạo ra hàng loạt các video quảng bá POV 3D cận cảnh, lifestyle ấn tượng.
                </p>
                <button 
                  type="button" 
                  disabled
                  className="glass-button"
                  style={{ 
                    width: '100%', 
                    padding: '12px', 
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px dashed rgba(249, 115, 22, 0.3)',
                    color: 'rgba(255, 255, 255, 0.4)',
                    fontWeight: 'bold',
                    marginTop: '10px',
                    cursor: 'not-allowed'
                  }}
                >
                  Sắp ra mắt
                </button>
              </div>
            </div>

            {/* Card 6: Home Appliances Showroom (Gia dụng Kho Xưởng) - View Only */}
            <div 
              className="glass-panel" 
              style={{
                padding: 0,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                border: '1px solid rgba(59, 130, 246, 0.2)',
                position: 'relative'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-6px)';
                e.currentTarget.style.borderColor = 'rgba(59, 130, 246, 0.6)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(59, 130, 246, 0.15)';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1.05)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(59, 130, 246, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1)';
              }}
            >
              <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', borderBottom: '1px solid rgba(59, 130, 246, 0.15)' }}>
                <img 
                  src="/appliances_preview.jpg" 
                  alt="Gia dụng kho xưởng" 
                  className="tool-img"
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform 0.4s ease' }} 
                />
              </div>
              <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '1.25rem' }}>📺</span>
                  <h3 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: '#3b82f6' }}>Gia Dụng Kho Xưởng AI</h3>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', lineHeight: '1.5', margin: 0, flex: 1 }}>
                  Tự động lên kịch bản, lồng tiếng và sinh video giới thiệu review đồ gia dụng tại kho xưởng, cửa hàng, tủ bếp với bối cảnh chân thực 3D.
                </p>
                <button 
                  type="button" 
                  disabled
                  className="glass-button"
                  style={{ 
                    width: '100%', 
                    padding: '12px', 
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px dashed rgba(59, 130, 246, 0.3)',
                    color: 'rgba(255, 255, 255, 0.4)',
                    fontWeight: 'bold',
                    marginTop: '10px',
                    cursor: 'not-allowed'
                  }}
                >
                  Sắp ra mắt
                </button>
              </div>
            </div>

            {/* Card 7: Snacks & Drinks (Ăn vặt & Đồ uống) - View Only */}
            <div 
              className="glass-panel" 
              style={{
                padding: 0,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                border: '1px solid rgba(236, 72, 153, 0.2)',
                position: 'relative'
              }}
              onMouseOver={(e) => {
                e.currentTarget.style.transform = 'translateY(-6px)';
                e.currentTarget.style.borderColor = 'rgba(236, 72, 153, 0.6)';
                e.currentTarget.style.boxShadow = '0 12px 30px rgba(236, 72, 153, 0.15)';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1.05)';
              }}
              onMouseOut={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.borderColor = 'rgba(236, 72, 153, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                const img = e.currentTarget.querySelector('.tool-img');
                if (img) img.style.transform = 'scale(1)';
              }}
            >
              <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', borderBottom: '1px solid rgba(236, 72, 153, 0.15)' }}>
                <img 
                  src="/snacks_preview.jpg" 
                  alt="Ăn vặt đồ uống" 
                  className="tool-img"
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform 0.4s ease' }} 
                />
              </div>
              <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '1.25rem' }}>🧋</span>
                  <h3 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: '#ec4899' }}>Ăn Vặt & Đồ Uống AI</h3>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem', lineHeight: '1.5', margin: 0, flex: 1 }}>
                  Tạo video review ẩm thực hấp dẫn từ POV cầm cốc trà sữa, mở hộp thức ăn vặt bốc khói, nhai giòn rụm kích thích giác quan.
                </p>
                <button 
                  type="button" 
                  disabled
                  className="glass-button"
                  style={{ 
                    width: '100%', 
                    padding: '12px', 
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px dashed rgba(236, 72, 153, 0.3)',
                    color: 'rgba(255, 255, 255, 0.4)',
                    fontWeight: 'bold',
                    marginTop: '10px',
                    cursor: 'not-allowed'
                  }}
                >
                  Sắp ra mắt
                </button>
              </div>
            </div>

          </div>

        </div>
      </div>
    );
  };

  const renderDramaView = () => {
    const progress = dramaJob?.progress;
    const numericProgress = typeof progress === 'number'
      ? Math.max(0, Math.min(100, progress <= 1 ? progress * 100 : progress))
      : null;
    const scenes = Array.isArray(dramaJob?.scenes) ? dramaJob.scenes : [];
    const jobError = dramaJob?.error;
    const errorText = typeof jobError === 'string'
      ? jobError
      : jobError ? JSON.stringify(jobError) : dramaError;

    const isJobRunning = dramaJob && dramaJob.status !== 'completed' && dramaJob.status !== 'failed';
    const isDramaChanged = JSON.stringify(dramaScript) !== JSON.stringify(dramaScriptSavedState);
    const hasDramaContent = dramaScript && String(dramaScript.title || '').trim() && Array.isArray(dramaScript.scenes) && dramaScript.scenes.length > 0;
    const isSaveEnabled = isDramaChanged && hasDramaContent && !dramaSaving;

    return (
      <div className="container" style={{ maxWidth: '920px', margin: '0 auto', padding: '24px 20px 140px 20px', display: 'flex', flexDirection: 'column', gap: '20px', color: '#fff' }}>
        
        {/* Sticky Header Panel */}
        <div style={{
          position: 'sticky',
          top: 0,
          zIndex: 100,
          background: 'rgba(18,18,20,0.96)',
          backdropFilter: 'blur(16px)',
          margin: '0 -20px',
          padding: '20px 20px 14px 20px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <Sparkles size={28} style={{ color: '#f472b6' }} />
                <h1 style={{ fontSize: 'clamp(1.6rem, 5vw, 2rem)', fontWeight: '800', margin: 0 }}>Drama Tool</h1>
                <span style={{ fontSize: '0.68rem', background: 'linear-gradient(135deg, rgba(236,72,153,0.2) 0%, rgba(139,92,246,0.2) 100%)', color: '#f472b6', border: '1px solid rgba(236,72,153,0.4)', padding: '3px 8px', borderRadius: '6px', fontWeight: 600 }}>v2.6 (Start-End Chaining)</span>
              </div>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px', margin: 0 }}>Tạo video drama gia đình bằng AI.</p>
            </div>
            <button
              type="button"
              onClick={() => { if (dramaScript) closeDramaScript(); else window.location.hash = ''; }}
              className="glass-button"
              style={{ width: '40px', height: '40px', padding: 0, borderRadius: '50%', flexShrink: 0 }}
              title={dramaScript ? "Quay lại danh sách kịch bản" : "Quay lại Workspace"}
            >
              <ArrowLeft size={18} />
            </button>
          </div>

          {/* Sticky Editor Actions Header when script is open */}
          {dramaScript && (
            <div className="glass-panel" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '14px', background: 'rgba(255,255,255,0.01)', border: 'none', margin: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
                <div>
                  <h2 style={{ fontSize: '1.05rem', margin: 0 }}>{dramaScript.title || '(Chưa có tiêu đề)'}</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', margin: '3px 0 0' }}>
                    Chủ đề: {dramaScript.topic || (channelType === 'sumo' ? 'Gạc Hươu Sumo' : 'mẹ chồng nàng dâu')} · {dramaScript.scenes.length} cảnh · {dramaScript.characters.length} nhân vật
                  </p>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '10px' }}>
                <button type="button" className="glass-button" onClick={generateDramaScript} disabled={dramaAiLoading || dramaSaving || isJobRunning} style={{ flex: 1, padding: '12px 18px', background: (dramaAiLoading || isJobRunning) ? undefined : (channelType === 'sumo' ? 'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)' : 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)'), opacity: (dramaAiLoading || dramaSaving || isJobRunning) ? 0.4 : 1, fontSize: '0.82rem' }}>
                  {dramaAiLoading ? <Loader size={15} className="spin-loader" /> : <Sparkles size={15} />} {dramaScript.title ? 'Sinh lại kịch bản' : 'Sinh kịch bản bằng AI'}
                </button>
                <button type="button" className="glass-button" onClick={handleDramaCreateJob} disabled={dramaCreating || !dramaScript.title || !dramaScript.scenes.length || isJobRunning} style={{ flex: 1, padding: '12px 18px', background: (dramaCreating || isJobRunning) ? undefined : 'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)', opacity: (dramaCreating || !dramaScript.title || !dramaScript.scenes.length || isJobRunning) ? 0.4 : 1, fontSize: '0.82rem' }}>
                  {dramaCreating ? <Loader size={15} className="spin-loader" /> : <Video size={15} />} Tạo video ({dramaScript.scenes.length} cảnh)
                </button>
              </div>

              {/* Active Progress panel stays sticky below action buttons */}
              {errorText && (
                <div className="glass-panel" style={{ padding: '10px 12px', borderColor: 'rgba(248,113,113,0.4)', background: 'rgba(248,113,113,0.06)', color: '#fca5a5', fontSize: '0.78rem', margin: 0 }}>
                  {errorText}
                </div>
              )}

              {dramaJob && (
                <div className="glass-panel" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px', borderColor: 'rgba(167,139,250,0.35)', background: 'rgba(167,139,250,0.02)', margin: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Video size={16} style={{ color: '#a78bfa' }} />
                      <span style={{ fontWeight: 'bold', fontSize: '0.85rem' }}>
                        {dramaJob.status === 'completed' ? 'Hoàn thành' :
                         dramaJob.status === 'failed' ? 'Thất bại' : 'Đang tạo video...'} (Tập {dramaJob.episodeNumber || 1})
                      </span>
                      {dramaJob.status !== 'completed' && dramaJob.status !== 'failed' && dramaJobId && (
                        <button
                          type="button"
                          onClick={() => cancelDramaJob(dramaJobId)}
                          style={{
                            padding: '4px 10px',
                            fontSize: '0.72rem',
                            fontWeight: 'bold',
                            background: 'rgba(239, 68, 68, 0.18)',
                            color: '#fca5a5',
                            border: '1px solid rgba(239, 68, 68, 0.4)',
                            borderRadius: '20px',
                            cursor: 'pointer',
                            marginLeft: '10px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px',
                            transition: 'all 0.2s ease-in-out',
                            boxShadow: '0 0 10px rgba(239, 68, 68, 0.1)'
                          }}
                          onMouseOver={(e) => {
                            e.currentTarget.style.background = 'rgba(239, 68, 68, 0.3)';
                            e.currentTarget.style.borderColor = 'rgba(239, 68, 68, 0.6)';
                            e.currentTarget.style.boxShadow = '0 0 14px rgba(239, 68, 68, 0.2)';
                          }}
                          onMouseOut={(e) => {
                            e.currentTarget.style.background = 'rgba(239, 68, 68, 0.18)';
                            e.currentTarget.style.borderColor = 'rgba(239, 68, 68, 0.4)';
                            e.currentTarget.style.boxShadow = '0 0 10px rgba(239, 68, 68, 0.1)';
                          }}
                        >
                          <span style={{ display: 'inline-block', width: '6px', height: '6px', borderRadius: '50%', background: '#ef4444', animation: 'pulse 1.5s infinite' }} />
                          Dừng chạy
                        </button>
                      )}
                    </div>
                    {numericProgress !== null && <span style={{ color: 'var(--text-secondary)', fontSize: '0.75rem' }}>{Math.round(numericProgress)}%</span>}
                  </div>
                  {numericProgress !== null && (
                    <div style={{ height: '6px', borderRadius: '4px', background: 'rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                      <div style={{ height: '100%', borderRadius: '4px', background: 'linear-gradient(90deg, #ec4899, #8b5cf6)', transition: 'width 0.4s', width: `${numericProgress}%` }} />
                    </div>
                  )}
                  {scenes.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '110px', overflowY: 'auto' }}>
                      {scenes.map((scene, index) => {
                        const sceneStatus = scene?.status || 'pending';
                        const isDone = sceneStatus === 'completed';
                        const isFailed = sceneStatus === 'failed';
                        return (
                          <div key={index} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', fontSize: '0.75rem' }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                              {isDone ? <Check size={13} style={{ color: '#34d399', flexShrink: 0 }} />
                                : isFailed ? <X size={13} style={{ color: '#f87171', flexShrink: 0 }} />
                                : <Loader size={13} className="spin-loader" style={{ flexShrink: 0 }} />}
                              <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Cảnh {index + 1}: {scene?.title || ''}</span>
                            </span>
                            <span style={{ color: 'var(--text-secondary)', flexShrink: 0 }}>
                              {isDone ? 'xong' : isFailed ? 'lỗi' : scene?.videoUrl ? 'xong' : scene?.endImageUrl ? 'video...' : (scene?.startImageUrl || scene?.imageUrl) ? 'ảnh cuối...' : 'ảnh đầu...'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {dramaScriptsLoading ? (
          <div className="glass-panel" style={{ minHeight: '180px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', color: 'var(--text-secondary)' }}>
            <Loader size={20} className="spin-loader" /> Đang tải danh sách kịch bản...
          </div>
        ) : !dramaScript ? (
          <section className="glass-panel" style={{ padding: 'clamp(18px, 4vw, 28px)', display: 'flex', flexDirection: 'column', gap: '22px' }}>
            <div>
              <h2 style={{ fontSize: '1.08rem', margin: 0 }}>
                {channelType === 'sumo' ? 'Danh sách kịch bản Gạc Hươu Sumo' : 'Danh sách kịch bản Mẹ Chồng Nàng Dâu'}
              </h2>
            </div>

            <div style={{ 
              display: 'flex', 
              flexDirection: 'column', 
              gap: '10px', 
              padding: '15px', 
              borderRadius: '12px', 
              border: channelType === 'sumo' ? '1px solid rgba(245, 158, 11, 0.25)' : '1px solid rgba(244, 114, 182, 0.25)', 
              background: channelType === 'sumo' ? 'rgba(245, 158, 11, 0.04)' : 'rgba(244, 114, 182, 0.04)' 
            }}>
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={dramaTopic}
                  onChange={(event) => setDramaTopic(event.target.value)}
                  placeholder={channelType === 'sumo' ? "Chủ đề hoạt hình Sumo, ví dụ: bé lười ăn rau" : "Chủ đề kịch bản, ví dụ: mẹ chồng nàng dâu"}
                  className="glass-input"
                  style={{ flex: 1, minWidth: '220px' }}
                  disabled={dramaSaving}
                  onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); createDramaScript(); } }}
                />
                <button 
                  type="button" 
                  className="glass-button" 
                  onClick={createDramaScript} 
                  disabled={dramaSaving} 
                  style={{ 
                    padding: '12px 18px', 
                    background: dramaSaving ? undefined : (channelType === 'sumo' ? 'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)' : 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)'), 
                    opacity: dramaSaving ? 0.5 : 1 
                  }}
                >
                  {dramaSaving ? <Loader size={17} className="spin-loader" /> : <Plus size={17} />} {dramaSaving ? 'Đang tạo bằng AI...' : 'Tạo kịch bản'}
                </button>
              </div>
            </div>

            {(() => {
              const filteredScripts = dramaScripts.filter(s => {
                if (channelType === 'sumo') return s.channelType === 'sumo';
                return s.channelType !== 'sumo';
              });
              if (filteredScripts.length === 0) {
                return (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: '0.85rem', padding: '26px 0' }}>
                    Chưa có kịch bản nào. Tạo kịch bản đầu tiên ở trên.
                  </div>
                );
              }
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {filteredScripts.map(script => (
                    <div key={script.id} className="glass-panel" style={{ padding: '14px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 'bold', fontSize: '0.95rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {script.title || '(Chưa có tiêu đề)'}
                        </div>
                        <div style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', marginTop: '3px' }}>
                          {script.scenes.length} cảnh · {script.characters.length} nhân vật · {new Date(script.updatedAt || Date.now()).toLocaleDateString('vi-VN')}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
                        <button type="button" className="glass-button" onClick={() => openDramaScript(script.id)} style={{ padding: '8px 14px', fontSize: '0.8rem' }}>
                          Mở
                        </button>
                        <button type="button" className="glass-button" onClick={() => deleteDramaScript(script.id)} style={{ padding: '8px 12px', fontSize: '0.8rem', color: '#f87171' }}>
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
          </section>
        ) : (
          <section className="glass-panel" style={{ padding: 'clamp(18px, 4vw, 28px)', display: 'flex', flexDirection: 'column', gap: '22px' }}>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.78rem' }}>Tiêu đề kịch bản</label>
              <input
                type="text"
                value={dramaScript.title}
                onChange={(event) => setDramaScript(current => ({ ...current, title: event.target.value }))}
                placeholder="Tiêu đề kịch bản"
                className="glass-input"
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.78rem' }}>Prompt ảnh gốc (phong cách hình ảnh chung)</label>
              <textarea
                value={dramaScript.baseImagePrompt}
                onChange={(event) => setDramaScript(current => ({ ...current, baseImagePrompt: event.target.value }))}
                placeholder="Ví dụ: A 3D Pixar-style modern Vietnamese house, cinematic lighting, vertical 9:16..."
                className="glass-input"
                rows={3}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.78rem' }}>Nhân vật</label>
              {dramaScript.characters.map((character, characterIndex) => (
                <div key={characterIndex} className="glass-panel" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      value={character.name}
                      onChange={(event) => setDramaScript(current => {
                        const characters = [...current.characters];
                        characters[characterIndex] = { ...characters[characterIndex], name: event.target.value };
                        return { ...current, characters };
                      })}
                      placeholder="Tên nhân vật"
                      className="glass-input"
                      style={{ flex: 1, minWidth: '140px' }}
                    />
                    <input
                      type="text"
                      value={character.role}
                      onChange={(event) => setDramaScript(current => {
                        const characters = [...current.characters];
                        characters[characterIndex] = { ...characters[characterIndex], role: event.target.value };
                        return { ...current, characters };
                      })}
                      placeholder="Vai trò (vd: mẹ chồng)"
                      className="glass-input"
                      style={{ flex: 1, minWidth: '140px' }}
                    />

                  </div>
                  <textarea
                    value={character.description}
                    onChange={(event) => setDramaScript(current => {
                      const characters = [...current.characters];
                      characters[characterIndex] = { ...characters[characterIndex], description: event.target.value };
                      return { ...current, characters };
                    })}
                    placeholder="Mô tả tính cách ngoại hình"
                    className="glass-input"
                    rows={2}
                  />
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label style={{ color: 'var(--text-secondary)', fontSize: '0.78rem' }}>Kịch bản cảnh ({dramaScript.scenes.length})</label>
              </div>
              {dramaScript.scenes.map((scene, sceneIndex) => (
                <div key={sceneIndex} className="glass-panel" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px', borderLeft: '3px solid #f472b6' }}>
                  <input
                    type="text"
                    value={scene.title}
                    onChange={(event) => setDramaScript(current => {
                      const scenes = [...current.scenes];
                      scenes[sceneIndex] = { ...scenes[sceneIndex], title: event.target.value };
                      return { ...current, scenes };
                    })}
                    placeholder={`Cảnh ${sceneIndex + 1}: Tiêu đề`}
                    className="glass-input"
                  />
                  <textarea
                    value={scene.description}
                    onChange={(event) => setDramaScript(current => {
                      const scenes = [...current.scenes];
                      scenes[sceneIndex] = { ...scenes[sceneIndex], description: event.target.value };
                      return { ...current, scenes };
                    })}
                    placeholder="Mô tả hình ảnh cảnh này (tiếng Anh để làm video)"
                    className="glass-input"
                    rows={3}
                  />
                  <textarea
                    value={scene.imagePrompt}
                    onChange={(event) => setDramaScript(current => {
                      const scenes = [...current.scenes];
                      scenes[sceneIndex] = { ...scenes[sceneIndex], imagePrompt: event.target.value };
                      return { ...current, scenes };
                    })}
                    placeholder="Prompt ảnh bắt đầu của cảnh (Start Frame tiếng Anh)"
                    className="glass-input"
                    rows={2}
                  />
                  <textarea
                    value={scene.endImagePrompt || ''}
                    onChange={(event) => setDramaScript(current => {
                      const scenes = [...current.scenes];
                      scenes[sceneIndex] = { ...scenes[sceneIndex], endImagePrompt: event.target.value };
                      return { ...current, scenes };
                    })}
                    placeholder="Prompt ảnh kết thúc của cảnh (End Frame tiếng Anh - mô tả biểu cảm/tư thế phản ứng kết thúc thoại)"
                    className="glass-input"
                    rows={2}
                  />
                  <textarea
                    value={scene.videoPrompt}
                    onChange={(event) => setDramaScript(current => {
                      const scenes = [...current.scenes];
                      scenes[sceneIndex] = { ...scenes[sceneIndex], videoPrompt: event.target.value };
                      return { ...current, scenes };
                    })}
                    placeholder="Prompt video: mô tả chuyển động mượt mà từ Start Frame đến End Frame (tiếng Anh)"
                    className="glass-input"
                    rows={2}
                  />
                  <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
                    {(scene.startImageUrl || scene.imageUrl) && (
                      <div style={{ flex: '1 1 140px', minWidth: '120px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                          <span style={{ color: '#60a5fa', fontSize: '0.74rem', fontWeight: 600 }}>🖼️ Khung đầu (Start)</span>
                          {(scene.startImageStatus === 'processing' || scene.imageStatus === 'processing') && <Loader size={12} className="spin-loader" style={{ color: '#fbbf24' }} />}
                        </div>
                        <img src={scene.startImageUrl || scene.imageUrl} alt={`Cảnh ${sceneIndex + 1} - Start`} style={{ width: '100%', borderRadius: '8px', border: '1px solid rgba(96,165,250,0.3)', opacity: (scene.startImageStatus === 'processing' || scene.imageStatus === 'processing') ? 0.55 : 1 }} />
                      </div>
                    )}
                    {scene.endImageUrl && (
                      <div style={{ flex: '1 1 140px', minWidth: '120px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                          <span style={{ color: '#a78bfa', fontSize: '0.74rem', fontWeight: 600 }}>🏁 Khung cuối (End)</span>
                          {scene.endImageStatus === 'processing' && <Loader size={12} className="spin-loader" style={{ color: '#fbbf24' }} />}
                        </div>
                        <img src={scene.endImageUrl} alt={`Cảnh ${sceneIndex + 1} - End`} style={{ width: '100%', borderRadius: '8px', border: '1px solid rgba(167,139,250,0.3)', opacity: scene.endImageStatus === 'processing' ? 0.55 : 1 }} />
                      </div>
                    )}
                    {scene.videoUrl && (
                      <div style={{ flex: '1 1 200px', minWidth: '160px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                          <span style={{ color: '#34d399', fontSize: '0.74rem', fontWeight: 600 }}>🎬 Clip 8s (Start ➔ End)</span>
                          {scene.videoStatus === 'processing' && <Loader size={12} className="spin-loader" style={{ color: '#fbbf24' }} />}
                        </div>
                        <video controls src={scene.videoUrl} style={{ width: '100%', borderRadius: '8px', maxHeight: '220px', background: '#000', border: '1px solid rgba(52,211,153,0.3)' }} />
                      </div>
                    )}
                    {(scene.imageStatus === 'processing' || scene.startImageStatus === 'processing' || scene.endImageStatus === 'processing' || scene.videoStatus === 'processing') && (
                      <div style={{ flex: '1 1 100%', display: 'flex', alignItems: 'center', gap: '8px', color: '#fbbf24', fontSize: '0.8rem' }}>
                        <Loader size={16} className="spin-loader" />
                        {scene.startImageStatus === 'processing' || scene.imageStatus === 'processing' ? 'Đang tạo ảnh bắt đầu...' :
                         scene.endImageStatus === 'processing' ? 'Đang tạo ảnh kết thúc (I2I)...' : 'Đang tạo video clip 8s...'}
                      </div>
                    )}
                    {(scene.imageStatus === 'failed' || scene.startImageStatus === 'failed') && (
                      <div style={{ flex: '1 1 100%', color: '#f87171', fontSize: '0.78rem' }}>
                        Tạo ảnh bắt đầu thất bại. Vui lòng thử lại.
                      </div>
                    )}
                    {scene.endImageStatus === 'failed' && (
                      <div style={{ flex: '1 1 100%', color: '#f87171', fontSize: '0.78rem' }}>
                        Tạo ảnh kết thúc thất bại. Vui lòng thử lại.
                      </div>
                    )}
                    {scene.videoStatus === 'failed' && (
                      <div style={{ flex: '1 1 100%', color: '#f87171', fontSize: '0.78rem' }}>
                        Tạo video thất bại. Vui lòng thử lại.
                      </div>
                    )}
                  </div>

                  {/* Per-scene media actions */}
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="glass-button"
                      onClick={() => handleDramaSceneMedia(sceneIndex, 'startImage')}
                      disabled={dramaSceneBusy[`${sceneIndex}:startImage`] || isJobRunning}
                      style={{ fontSize: '0.74rem', padding: '6px 12px', background: 'rgba(96,165,250,0.12)', border: '1px solid rgba(96,165,250,0.3)', color: '#60a5fa' }}
                    >
                      {dramaSceneBusy[`${sceneIndex}:startImage`] ? <Loader size={12} className="spin-loader" /> : <Sparkles size={12} />} {scene.startImageUrl || scene.imageUrl ? 'Sinh lại ảnh đầu' : 'Tạo ảnh đầu'}
                    </button>
                    <button
                      type="button"
                      className="glass-button"
                      onClick={() => handleDramaSceneMedia(sceneIndex, 'endImage')}
                      disabled={dramaSceneBusy[`${sceneIndex}:endImage`] || !(scene.startImageUrl || scene.imageUrl) || isJobRunning}
                      style={{ fontSize: '0.74rem', padding: '6px 12px', background: 'rgba(167,139,250,0.12)', border: '1px solid rgba(167,139,250,0.3)', color: '#a78bfa', opacity: !(scene.startImageUrl || scene.imageUrl) ? 0.4 : 1 }}
                      title={!(scene.startImageUrl || scene.imageUrl) ? "Cần có ảnh đầu trước khi tạo ảnh cuối" : ""}
                    >
                      {dramaSceneBusy[`${sceneIndex}:endImage`] ? <Loader size={12} className="spin-loader" /> : <Sparkles size={12} />} {scene.endImageUrl ? 'Sinh lại ảnh cuối' : 'Tạo ảnh cuối (I2I)'}
                    </button>
                    <button
                      type="button"
                      className="glass-button"
                      onClick={() => handleDramaSceneMedia(sceneIndex, 'video')}
                      disabled={dramaSceneBusy[`${sceneIndex}:video`] || !(scene.startImageUrl || scene.imageUrl) || isJobRunning}
                      style={{ fontSize: '0.74rem', padding: '6px 12px', background: 'rgba(52,211,153,0.12)', border: '1px solid rgba(52,211,153,0.3)', color: '#34d399', opacity: !(scene.startImageUrl || scene.imageUrl) ? 0.4 : 1 }}
                    >
                      {dramaSceneBusy[`${sceneIndex}:video`] ? <Loader size={12} className="spin-loader" /> : <Video size={12} />} {scene.videoUrl ? 'Sinh lại video' : 'Tạo video cảnh này'}
                    </button>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <label style={{ color: 'var(--text-secondary)', fontSize: '0.74rem' }}>Lời thoại</label>
                    {(Array.isArray(scene.dialogue) ? scene.dialogue : []).map((line, lineIndex) => (
                      <div key={lineIndex} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <input
                          type="text"
                          value={line.speaker}
                          onChange={(event) => setDramaScript(current => {
                            const scenes = [...current.scenes];
                            const dialogue = [...(scenes[sceneIndex].dialogue || [])];
                            dialogue[lineIndex] = { ...dialogue[lineIndex], speaker: event.target.value };
                            scenes[sceneIndex] = { ...scenes[sceneIndex], dialogue };
                            return { ...current, scenes };
                          })}
                          placeholder="Ai nói (tên nhân vật)"
                          className="glass-input"
                          style={{ flex: 0.3, minWidth: '120px' }}
                        />
                        <input
                          type="text"
                          value={line.text}
                          onChange={(event) => setDramaScript(current => {
                            const scenes = [...current.scenes];
                            const dialogue = [...(scenes[sceneIndex].dialogue || [])];
                            dialogue[lineIndex] = { ...dialogue[lineIndex], text: event.target.value };
                            scenes[sceneIndex] = { ...scenes[sceneIndex], dialogue };
                            return { ...current, scenes };
                          })}
                          placeholder="Lời thoại tiếng Việt"
                          className="glass-input"
                          style={{ flex: 1, minWidth: '220px' }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
              <button 
                type="button" 
                className="glass-button" 
                onClick={() => saveDramaScript({ ...dramaScript, status: 'draft' })} 
                disabled={!isSaveEnabled} 
                style={{ 
                  flex: 1, 
                  padding: '14px 20px', 
                  background: isSaveEnabled ? 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)' : undefined, 
                  opacity: isSaveEnabled ? 1 : 0.4 
                }}
              >
                {dramaSaving ? <Loader size={17} className="spin-loader" /> : <Check size={17} />} {dramaSaving ? 'Đang lưu...' : 'Lưu kịch bản'}
              </button>
            </div>

            {Array.isArray(dramaScript.episodes) && dramaScript.episodes.length > 0 && (
              <div className="glass-panel" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '12px', borderColor: 'rgba(52,211,153,0.35)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <Video size={18} style={{ color: '#34d399' }} />
                  <span style={{ fontWeight: 'bold', fontSize: '0.92rem' }}>Các tập đã hoàn thành</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {dramaScript.episodes.map(episode => (
                    <div key={episode.jobId || episode.number} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 'bold', fontSize: '0.85rem' }}>
                          Tập {episode.number || ''}{episode.title ? `: ${episode.title}` : ''}
                        </span>
                        <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem' }}>
                          {episode.completedAt ? new Date(episode.completedAt).toLocaleString('vi-VN') : ''}
                        </span>
                      </div>
                      {episode.finalUrl && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                          <video controls src={episode.finalUrl} style={{ width: '100%', borderRadius: '12px', maxHeight: '420px', background: '#000' }} />
                          <button
                            type="button"
                            className="glass-button"
                            onClick={() => handleDownload(episode.finalUrl, `tap_${episode.number || 'hoan_chinh'}.mp4`)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: '8px',
                              padding: '10px 14px',
                              background: 'rgba(52,211,153,0.12)',
                              border: '1px solid rgba(52,211,153,0.3)',
                              color: '#34d399',
                              borderRadius: '10px',
                              fontWeight: 'bold',
                              fontSize: '0.8rem',
                              cursor: 'pointer'
                            }}
                          >
                            <Download size={14} /> Tải video Tập {episode.number || ''}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {dramaJob?.finalUrl && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '16px' }}>
                <label style={{ color: channelType === 'sumo' ? '#f59e0b' : '#a78bfa', fontSize: '0.85rem', fontWeight: 'bold' }}>
                  Tác phẩm hoàn chỉnh (Full Video)
                </label>
                <video controls src={dramaJob.finalUrl} style={{ width: '100%', borderRadius: '12px', maxHeight: '420px', background: '#000' }} />
                <button
                  type="button"
                  className="glass-button"
                  onClick={() => handleDownload(dramaJob.finalUrl, `${channelType === 'sumo' ? 'sumo' : 'drama'}_tap_${dramaJob.episodeNumber || 1}.mp4`)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    padding: '12px 18px',
                    background: channelType === 'sumo' ? 'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)' : 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)',
                    color: '#fff',
                    borderRadius: '10px',
                    fontWeight: 'bold',
                    fontSize: '0.85rem',
                    cursor: 'pointer',
                    marginTop: '4px'
                  }}
                >
                  <Download size={16} /> Tải video hoàn chỉnh
                </button>
              </div>
            )}
          </section>
        )}
      </div>
    );
  };

  const renderAutoToolView = () => {
    const progress = autoToolJob?.progress;
    const numericProgress = typeof progress === 'number'
      ? Math.max(0, Math.min(100, progress <= 1 ? progress * 100 : progress))
      : null;
    const scenes = Array.isArray(autoToolJob?.scenes) ? autoToolJob.scenes : [];
    const jobError = autoToolJob?.error;
    const errorText = typeof jobError === 'string'
      ? jobError
      : jobError ? JSON.stringify(jobError) : autoToolError;

    return (
      <div className="container" style={{ maxWidth: '920px', margin: '0 auto', padding: '40px 20px', gap: '24px', color: '#fff' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Video size={28} style={{ color: '#a78bfa' }} />
              <h1 style={{ fontSize: 'clamp(1.6rem, 5vw, 2rem)', fontWeight: '800', margin: 0 }}>AutoTool</h1>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginTop: '6px' }}>Tạo video hoàn chỉnh từ chủ đề và hình ảnh nhân vật.</p>
          </div>
          <button
            type="button"
            onClick={() => { window.location.hash = ''; }}
            className="glass-button"
            style={{ width: '40px', height: '40px', padding: 0, borderRadius: '50%', flexShrink: 0 }}
            title="Quay lại Workspace"
          >
            <ArrowLeft size={18} />
          </button>
        </div>

        {autoToolProjectsLoading ? (
          <div className="glass-panel" style={{ minHeight: '180px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', color: 'var(--text-secondary)' }}>
            <Loader size={20} className="spin-loader" /> Đang tải danh sách project...
          </div>
        ) : !autoToolProject ? (
          <section className="glass-panel" style={{ padding: 'clamp(18px, 4vw, 28px)', display: 'flex', flexDirection: 'column', gap: '22px' }}>
            <div>
              <h2 style={{ fontSize: '1.08rem', margin: 0 }}>Danh sách project</h2>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', margin: '5px 0 0' }}>Mỗi project là một series với cấu hình riêng (nhân vật, style, kịch bản). Các project có thể sinh tập song song.</p>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '15px', borderRadius: '12px', border: '1px solid rgba(167,139,250,0.35)', background: 'rgba(139,92,246,0.07)' }}>
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={autoToolTopic}
                  onChange={(event) => setAutoToolTopic(event.target.value)}
                  placeholder="Tên project mới, ví dụ: Truyền thuyết Rồng Xanh"
                  className="glass-input"
                  style={{ flex: 1, minWidth: '220px' }}
                  disabled={autoToolSaving}
                  onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); createAutoToolProject(); } }}
                />
                <button type="button" className="glass-button" onClick={createAutoToolProject} disabled={autoToolSaving || !autoToolTopic.trim()} style={{ padding: '12px 18px', background: autoToolSaving ? undefined : 'linear-gradient(135deg, #7c3aed 0%, #2563eb 100%)', opacity: autoToolTopic.trim() ? 1 : 0.5 }}>
                  {autoToolSaving ? <Loader size={17} className="spin-loader" /> : <Plus size={17} />} Tạo project
                </button>
              </div>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', margin: 0 }}>Tạo project trước, sau đó vào trong để AI sinh ý tưởng, nhân vật, style và kịch bản.</p>
            </div>

            {autoToolProjects.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: '0.85rem', padding: '26px 0' }}>
                Chưa có project nào. Tạo project đầu tiên để bắt đầu.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {autoToolProjects.map(project => (
                  <div key={project.id} style={{ padding: '15px 16px', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', background: 'rgba(255,255,255,0.025)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '0.92rem' }}>{project.name}</strong>
                        <span style={{ padding: '3px 8px', borderRadius: '999px', background: 'rgba(124,58,237,0.16)', color: '#c4b5fd', fontSize: '0.66rem', fontWeight: '700' }}>{project.mode === 'series' ? 'Series' : 'Tập độc lập'}</span>
                      </div>
                      {project.overview && <div style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', lineHeight: 1.5, marginTop: '5px', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{project.overview}</div>}
                      <div style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', marginTop: '7px', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        <span><Users size={12} style={{ verticalAlign: '-2px' }} /> {project.characters.length} nhân vật</span>
                        <span><ImageIcon size={12} style={{ verticalAlign: '-2px' }} /> {project.scenes.length} cảnh</span>
                        <span><Video size={12} style={{ verticalAlign: '-2px' }} /> {project.episodeCount || 0} tập đã tạo</span>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
                      <button type="button" className="glass-button" onClick={() => openAutoToolProject(project.id)} disabled={autoToolProjectLoading} style={{ padding: '9px 16px' }}>
                        {autoToolProjectLoading ? <Loader size={15} className="spin-loader" /> : <ArrowRight size={15} />} Mở
                      </button>
                      <button type="button" className="glass-button" onClick={() => deleteAutoToolProject(project.id)} disabled={autoToolProjectLoading} style={{ padding: '9px', color: '#f87171' }} aria-label={`Xóa project ${project.name}`}>
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : (
          <section className="glass-panel" style={{ padding: 'clamp(18px, 4vw, 28px)', display: 'flex', flexDirection: 'column', gap: '22px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h2 style={{ fontSize: '1.08rem', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{autoToolProject.name}</h2>
                  <span style={{ padding: '3px 8px', borderRadius: '999px', background: 'rgba(124,58,237,0.16)', color: '#c4b5fd', fontSize: '0.66rem', fontWeight: '700' }}>{autoToolProject.mode === 'series' ? 'Series' : 'Tập độc lập'}</span>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.76rem', margin: '5px 0 0' }}>Đã tạo {autoToolProject.episodeCount || 0} tập · {autoToolProject.characters.length} nhân vật · {autoToolProject.scenes.length} cảnh</p>
              </div>
              <button type="button" className="glass-button" onClick={closeAutoToolProject} disabled={autoToolSaving || autoToolCreating} style={{ padding: '8px 14px', fontSize: '0.78rem' }}><ArrowLeft size={15} /> Danh sách</button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '9px', overflowX: 'auto', paddingBottom: '4px' }}>
              {[
                { step: 1, label: 'Tổng quan', icon: <Video size={15} /> },
                { step: 2, label: 'Nhân vật', icon: <Users size={15} /> },
                { step: 3, label: 'Style', icon: <Sparkles size={15} /> },
                { step: 4, label: 'Sinh cảnh', icon: <ImageIcon size={15} /> },
                { step: 5, label: 'Generate', icon: <Play size={15} /> }
              ].map(item => {
                const isActive = autoToolStep === item.step;
                const isDone = autoToolStep > item.step;
                return (
                  <React.Fragment key={item.step}>
                    {item.step > 1 && <div style={{ height: '1px', flex: 1, minWidth: '8px', background: isDone ? 'rgba(16,185,129,0.5)' : 'rgba(255,255,255,0.1)' }} />}
                    <button
                      type="button"
                      onClick={() => setAutoToolStep(item.step)}
                      disabled={autoToolSaving || autoToolCreating}
                      style={{ display: 'flex', alignItems: 'center', gap: '7px', padding: '8px 14px', borderRadius: '999px', border: 'none', cursor: autoToolSaving || autoToolCreating ? 'default' : 'pointer', background: isActive ? 'rgba(124,58,237,0.18)' : 'rgba(255,255,255,0.04)', color: isActive ? '#c4b5fd' : isDone ? '#10b981' : 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: '700', whiteSpace: 'nowrap' }}
                    >
                      {isDone ? <Check size={15} /> : item.icon}
                      {item.label}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>

            {autoToolStep === 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.84rem', fontWeight: '700' }}>Tổng quan series</span>
                  <button type="button" className="glass-button" onClick={() => runAutoToolAi('idea', { topic: autoToolTopic })} disabled={!!autoToolAiLoading || autoToolSaving || autoToolCreating} style={{ padding: '8px 13px', fontSize: '0.74rem' }}>
                    {autoToolAiLoading === 'idea' ? <Loader size={14} className="spin-loader" /> : <Sparkles size={14} />} AI sinh ý tưởng
                  </button>
                </div>
                <div>
                  <label htmlFor="autotool-name" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Tên project</label>
                  <input
                    id="autotool-name"
                    type="text"
                    value={autoToolProject.name}
                    onChange={(event) => setAutoToolProject(current => current ? { ...current, name: event.target.value } : current)}
                    placeholder="Tên series / chủ đề"
                    className="glass-input"
                    disabled={autoToolSaving || autoToolCreating}
                    required
                  />
                </div>
                <div>
                  <label htmlFor="autotool-overview" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Mô tả / Ý tưởng chính</label>
                  <textarea id="autotool-overview" value={autoToolTopic} onChange={(event) => setAutoToolTopic(event.target.value)} rows={4} placeholder="Mô tả mạch nội dung, bối cảnh, ý tưởng xuyên suốt của series..." className="glass-input" style={{ resize: 'vertical', minHeight: '105px', fontFamily: 'inherit', lineHeight: 1.6 }} disabled={autoToolSaving || autoToolCreating} />
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', margin: '8px 0 0' }}>Bấm "AI sinh ý tưởng" để AI viết thử tổng quan, gợi ý nhân vật và style.</p>
                </div>
                <div>
                  <div style={{ fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Chế độ nội dung</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' }}>
                    {[
                      { value: 'series', label: 'Series', description: 'Các tập nối tiếp cùng mạch nội dung.' },
                      { value: 'standalone', label: 'Tập độc lập', description: 'Mỗi tập là một câu chuyện riêng.' }
                    ].map(option => {
                      const selected = (autoToolProject.mode || 'series') === option.value;
                      return (
                        <button key={option.value} type="button" onClick={() => setAutoToolProject(current => current ? { ...current, mode: option.value } : current)} disabled={autoToolSaving || autoToolCreating} style={{ padding: '12px', textAlign: 'left', borderRadius: '10px', cursor: autoToolSaving || autoToolCreating ? 'default' : 'pointer', background: selected ? 'rgba(124,58,237,0.18)' : 'rgba(255,255,255,0.025)', border: selected ? '1px solid rgba(167,139,250,0.7)' : '1px solid rgba(255,255,255,0.09)', color: '#fff' }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '0.84rem', fontWeight: '700' }}>{selected && <Check size={15} style={{ color: '#a78bfa' }} />}{option.label}</span>
                          <span style={{ display: 'block', color: 'var(--text-secondary)', fontSize: '0.7rem', lineHeight: 1.45, marginTop: '5px' }}>{option.description}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button type="button" className="glass-button" onClick={handleAutoToolSave} disabled={autoToolSaving || autoToolCreating || !autoToolProject.name.trim()} style={{ flex: 1, padding: '13px 20px', background: autoToolSaving ? undefined : 'linear-gradient(135deg, #7c3aed 0%, #2563eb 100%)', opacity: autoToolProject.name.trim() ? 1 : 0.5 }}>
                    {autoToolSaving ? <Loader size={18} className="spin-loader" /> : <Check size={18} />}{autoToolSaving ? 'Đang lưu...' : 'Lưu tổng quan'}
                  </button>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(2)} disabled={autoToolSaving || autoToolCreating || !autoToolProject.name.trim()} style={{ padding: '13px 18px' }}>Tiếp tục <ArrowRight size={17} /></button>
                </div>
              </div>
            )}

            {autoToolStep === 2 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.84rem', fontWeight: '700' }}>Nhân vật ({autoToolCharacters.length}/3)</span>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button type="button" className="glass-button" onClick={() => runAutoToolAi('characters')} disabled={!!autoToolAiLoading || autoToolSaving || autoToolCreating} style={{ padding: '8px 13px', fontSize: '0.74rem' }}>
                      {autoToolAiLoading === 'characters' ? <Loader size={14} className="spin-loader" /> : <Sparkles size={14} />} AI gợi ý
                    </button>
                    {autoToolCharacters.length < 3 && <button type="button" className="glass-button" onClick={addAutoToolCharacter} disabled={autoToolSaving || autoToolCreating} style={{ padding: '8px 13px', fontSize: '0.74rem' }}><Plus size={14} /> Thêm</button>}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {autoToolCharacters.map((character, index) => {
                    const imageSource = character.previewUrl || character.imageUrl;
                    return (
                      <div key={index} style={{ padding: '14px', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', background: 'rgba(255,255,255,0.02)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                          <strong style={{ fontSize: '0.82rem' }}>Nhân vật {index + 1}</strong>
                          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            <button type="button" className="glass-button" onClick={() => runAutoToolAi('character-image', { characterIndex: index })} disabled={!!autoToolAiLoading || autoToolSaving || autoToolCreating || !character.name.trim()} style={{ padding: '6px 11px', fontSize: '0.7rem' }}>
                              {autoToolAiLoading === 'character-image' ? <Loader size={13} className="spin-loader" /> : <Sparkles size={13} />} AI sinh ảnh
                            </button>
                            {autoToolCharacters.length > 1 && <button type="button" onClick={() => removeAutoToolCharacter(index)} disabled={autoToolSaving || autoToolCreating} aria-label={`Xóa nhân vật ${index + 1}`} style={{ display: 'flex', alignItems: 'center', gap: '5px', border: 0, background: 'transparent', color: '#f87171', cursor: 'pointer', fontSize: '0.72rem' }}><Trash2 size={14} /> Xóa</button>}
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 170px) minmax(0, 1fr)', gap: '14px' }}>
                          <label style={{ minHeight: '150px', position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '7px', overflow: 'hidden', border: '1px dashed rgba(167,139,250,0.5)', borderRadius: '10px', background: 'rgba(139,92,246,0.06)', color: '#a78bfa', cursor: autoToolSaving || autoToolCreating ? 'default' : 'pointer', textAlign: 'center' }}>
                            {imageSource ? <img src={imageSource} alt={`Ảnh ${character.name || `nhân vật ${index + 1}`}`} style={{ width: '100%', height: '100%', position: 'absolute', inset: 0, objectFit: 'cover' }} /> : <><Upload size={22} /><span style={{ fontSize: '0.72rem', fontWeight: '700' }}>Chọn ảnh hoặc AI sinh</span></>}
                            {imageSource && <span style={{ position: 'absolute', left: '8px', right: '8px', bottom: '8px', padding: '6px', borderRadius: '7px', background: 'rgba(0,0,0,0.72)', color: '#fff', fontSize: '0.68rem', fontWeight: '700' }}>Thay ảnh</span>}
                            <input type="file" accept="image/*" onChange={(event) => handleAutoToolImageSelect(index, event)} disabled={autoToolSaving || autoToolCreating} style={{ display: 'none' }} />
                          </label>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            <input type="text" value={character.name} onChange={(event) => updateAutoToolCharacter(index, 'name', event.target.value)} placeholder="Tên nhân vật *" className="glass-input" disabled={autoToolSaving || autoToolCreating} required />
                            <input type="text" value={character.age} onChange={(event) => updateAutoToolCharacter(index, 'age', event.target.value)} placeholder="Tuổi (không bắt buộc)" className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                            <textarea value={character.description} onChange={(event) => updateAutoToolCharacter(index, 'description', event.target.value)} rows={3} placeholder="Mô tả ngoại hình, tính cách (không bắt buộc)" className="glass-input" disabled={autoToolSaving || autoToolCreating} style={{ resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(1)} disabled={autoToolSaving || autoToolCreating} style={{ padding: '13px 18px' }}><ArrowLeft size={17} /> Quay lại</button>
                  <button type="button" className="glass-button" onClick={handleAutoToolSave} disabled={autoToolSaving || autoToolCreating || !autoToolCharacters.every(character => character.name.trim())} style={{ flex: 1, padding: '13px 20px', background: autoToolSaving ? undefined : 'linear-gradient(135deg, #7c3aed 0%, #2563eb 100%)', opacity: autoToolCharacters.every(character => character.name.trim()) ? 1 : 0.5 }}>
                    {autoToolSaving ? <Loader size={18} className="spin-loader" /> : <Check size={18} />}{autoToolSaving ? 'Đang lưu...' : 'Lưu nhân vật'}
                  </button>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(3)} disabled={autoToolSaving || autoToolCreating || !autoToolCharacters.every(character => character.name.trim())} style={{ padding: '13px 18px' }}>Tiếp tục <ArrowRight size={17} /></button>
                </div>
              </div>
            )}

            {autoToolStep === 3 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.84rem', fontWeight: '700' }}>Phong cách hình ảnh</span>
                  <button type="button" className="glass-button" onClick={() => runAutoToolAi('style')} disabled={!!autoToolAiLoading || autoToolSaving || autoToolCreating} style={{ padding: '8px 13px', fontSize: '0.74rem' }}>
                    {autoToolAiLoading === 'style' ? <Loader size={14} className="spin-loader" /> : <Sparkles size={14} />} AI gợi ý style
                  </button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                  <div>
                    <label htmlFor="autotool-artstyle" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Art style</label>
                    <input id="autotool-artstyle" type="text" value={autoToolStyle.artStyle} onChange={(event) => updateAutoToolStyle('artStyle', event.target.value)} placeholder="Ví dụ: Anime, Hoạt hình 3D..." className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                  </div>
                  <div>
                    <label htmlFor="autotool-palette" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Bảng màu</label>
                    <input id="autotool-palette" type="text" value={autoToolStyle.colorPalette} onChange={(event) => updateAutoToolStyle('colorPalette', event.target.value)} placeholder="Ví dụ: Xanh lam + vàng ấm" className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                  </div>
                  <div>
                    <label htmlFor="autotool-mood" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Mood</label>
                    <input id="autotool-mood" type="text" value={autoToolStyle.mood} onChange={(event) => updateAutoToolStyle('mood', event.target.value)} placeholder="Ví dụ: Huyền bí, ấm áp..." className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                  </div>
                  <div>
                    <label htmlFor="autotool-lighting" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Ánh sáng</label>
                    <input id="autotool-lighting" type="text" value={autoToolStyle.lighting} onChange={(event) => updateAutoToolStyle('lighting', event.target.value)} placeholder="Ví dụ: Hoàng hôn vàng cam" className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                  </div>
                  <div>
                    <label htmlFor="autotool-camera" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Camera</label>
                    <input id="autotool-camera" type="text" value={autoToolStyle.camera} onChange={(event) => updateAutoToolStyle('camera', event.target.value)} placeholder="Ví dụ: Cận cảnh, góc thấp..." className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(2)} disabled={autoToolSaving || autoToolCreating} style={{ padding: '13px 18px' }}><ArrowLeft size={17} /> Quay lại</button>
                  <button type="button" className="glass-button" onClick={() => handleAutoToolSave({ style: true })} disabled={autoToolSaving || autoToolCreating} style={{ flex: 1, padding: '13px 20px', background: autoToolSaving ? undefined : 'linear-gradient(135deg, #7c3aed 0%, #2563eb 100%)' }}>
                    {autoToolSaving ? <Loader size={18} className="spin-loader" /> : <Check size={18} />}{autoToolSaving ? 'Đang lưu...' : 'Lưu style'}
                  </button>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(4)} disabled={autoToolSaving || autoToolCreating} style={{ padding: '13px 18px' }}>Tiếp tục <ArrowRight size={17} /></button>
                </div>
              </div>
            )}

            {autoToolStep === 4 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.84rem', fontWeight: '700' }}>Kịch bản tập tiếp theo ({autoToolScenes.length}/6)</span>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button type="button" className="glass-button" onClick={() => runAutoToolAi('scenes')} disabled={!!autoToolAiLoading || autoToolSaving || autoToolCreating} style={{ padding: '8px 13px', fontSize: '0.74rem' }}>
                      {autoToolAiLoading === 'scenes' ? <Loader size={14} className="spin-loader" /> : <Sparkles size={14} />} AI sinh cảnh
                    </button>
                    {autoToolScenes.length < 6 && <button type="button" className="glass-button" onClick={addAutoToolScene} disabled={autoToolSaving || autoToolCreating} style={{ padding: '8px 13px', fontSize: '0.74rem' }}><Plus size={14} /> Thêm cảnh</button>}
                  </div>
                </div>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', margin: 0 }}>
                  Bấm "AI sinh cảnh" để AI tạo kịch bản cho tập kế tiếp (dựa trên các tập trước). Bạn có thể chỉnh tay trước khi lưu.
                </p>
                {autoToolEpisodeTitle && (
                  <div>
                    <label htmlFor="autotool-episodetitle" style={{ display: 'block', fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Tên tập (đề xuất)</label>
                    <input id="autotool-episodetitle" type="text" value={autoToolEpisodeTitle} onChange={(event) => setAutoToolEpisodeTitle(event.target.value)} className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                  </div>
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {autoToolScenes.map((scene, index) => (
                    <div key={index} style={{ padding: '14px', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', background: 'rgba(255,255,255,0.02)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                        <strong style={{ fontSize: '0.82rem' }}>Cảnh {index + 1}</strong>
                        {autoToolScenes.length > 1 && <button type="button" onClick={() => removeAutoToolScene(index)} disabled={autoToolSaving || autoToolCreating} aria-label={`Xóa cảnh ${index + 1}`} style={{ display: 'flex', alignItems: 'center', gap: '5px', border: 0, background: 'transparent', color: '#f87171', cursor: 'pointer', fontSize: '0.72rem' }}><Trash2 size={14} /> Xóa</button>}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        <input type="text" value={scene.title} onChange={(event) => updateAutoToolScene(index, 'title', event.target.value)} placeholder="Tên cảnh (không bắt buộc)" className="glass-input" disabled={autoToolSaving || autoToolCreating} />
                        <div>
                          <label htmlFor={`scene-image-${index}`} style={{ display: 'block', fontSize: '0.72rem', fontWeight: '700', color: '#c4b5fd', marginBottom: '6px' }}>Image prompt *</label>
                          <textarea id={`scene-image-${index}`} value={scene.imagePrompt} onChange={(event) => updateAutoToolScene(index, 'imagePrompt', event.target.value)} rows={2} placeholder="Mô tả hình ảnh sẽ tạo cho cảnh này..." className="glass-input" disabled={autoToolSaving || autoToolCreating} style={{ resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} required />
                        </div>
                        <div>
                          <label htmlFor={`scene-video-${index}`} style={{ display: 'block', fontSize: '0.72rem', fontWeight: '700', color: '#93c5fd', marginBottom: '6px' }}>Video prompt *</label>
                          <textarea id={`scene-video-${index}`} value={scene.videoPrompt} onChange={(event) => updateAutoToolScene(index, 'videoPrompt', event.target.value)} rows={2} placeholder="Mô tả chuyển động, hành động trong cảnh..." className="glass-input" disabled={autoToolSaving || autoToolCreating} style={{ resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} required />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(3)} disabled={autoToolSaving || autoToolCreating} style={{ padding: '13px 18px' }}><ArrowLeft size={17} /> Quay lại</button>
                  <button type="button" className="glass-button" onClick={() => handleAutoToolSave({ scenes: true })} disabled={autoToolSaving || autoToolCreating || !autoToolScenes.length} style={{ flex: 1, padding: '13px 20px', background: autoToolSaving ? undefined : 'linear-gradient(135deg, #7c3aed 0%, #2563eb 100%)', opacity: autoToolScenes.length ? 1 : 0.5 }}>
                    {autoToolSaving ? <Loader size={18} className="spin-loader" /> : <Check size={18} />}{autoToolSaving ? 'Đang lưu...' : 'Lưu kịch bản'}
                  </button>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(5)} disabled={autoToolSaving || autoToolCreating || !autoToolScenes.length} style={{ padding: '13px 18px' }}>Tiếp tục <ArrowRight size={17} /></button>
                </div>
              </div>
            )}

            {autoToolStep === 5 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.84rem', fontWeight: '700' }}>Xác nhận trước khi tạo tập</span>
                </div>
                <div style={{ padding: '13px', borderRadius: '10px', background: 'rgba(255,255,255,0.025)', border: '1px solid rgba(255,255,255,0.07)' }}>
                  <div style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', marginBottom: '5px' }}>PROJECT</div>
                  <div style={{ fontSize: '0.86rem', fontWeight: '700' }}>{autoToolProject.name}</div>
                  {autoToolTopic && <div style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', lineHeight: 1.5, marginTop: '5px', whiteSpace: 'pre-wrap' }}>{autoToolTopic}</div>}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
                  {autoToolCharacters.map((character, index) => (
                    <div key={`${character.name}-${index}`} style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, padding: '9px', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.07)' }}>
                      <img src={character.imageUrl} alt={character.name} style={{ width: '48px', height: '48px', borderRadius: '9px', objectFit: 'cover', background: '#121214', flexShrink: 0 }} />
                      <div style={{ minWidth: 0 }}><div style={{ fontSize: '0.8rem', fontWeight: '700', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{character.name}</div>{character.age && <div style={{ color: 'var(--text-secondary)', fontSize: '0.68rem', marginTop: '3px' }}>{character.age} tuổi</div>}</div>
                    </div>
                  ))}
                </div>
                <div style={{ padding: '13px', borderRadius: '10px', background: 'rgba(255,255,255,0.025)', border: '1px solid rgba(255,255,255,0.07)' }}>
                  <div style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', marginBottom: '8px' }}>STYLE</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                    {[
                      autoToolStyle.artStyle && `Art style: ${autoToolStyle.artStyle}`,
                      autoToolStyle.colorPalette && `Màu: ${autoToolStyle.colorPalette}`,
                      autoToolStyle.mood && `Mood: ${autoToolStyle.mood}`,
                      autoToolStyle.lighting && `Ánh sáng: ${autoToolStyle.lighting}`,
                      autoToolStyle.camera && `Camera: ${autoToolStyle.camera}`
                    ].filter(Boolean).map((text, index) => (
                      <span key={index} style={{ padding: '5px 9px', borderRadius: '999px', background: 'rgba(124,58,237,0.14)', color: '#c4b5fd', fontSize: '0.7rem', fontWeight: '600' }}>{text}</span>
                    ))}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '0.82rem', fontWeight: '700', marginBottom: '9px' }}>Kịch bản ({autoToolScenes.length} cảnh)</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {autoToolScenes.map((scene, index) => (
                      <div key={index} style={{ padding: '10px 12px', borderRadius: '9px', border: '1px solid rgba(255,255,255,0.06)', background: 'rgba(255,255,255,0.02)' }}>
                        <div style={{ fontSize: '0.78rem', fontWeight: '700' }}>{index + 1}. {scene.title || `Cảnh ${index + 1}`}</div>
                        <div style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', lineHeight: 1.5, marginTop: '4px' }}>{scene.imagePrompt}</div>
                      </div>
                    ))}
                  </div>
                </div>
                {!autoToolProject.characters.every(character => character.imageUrl) && (
                  <div style={{ display: 'flex', gap: '9px', padding: '12px', borderRadius: '10px', border: '1px solid rgba(245,158,11,0.25)', background: 'rgba(245,158,11,0.08)', color: '#fcd34d', fontSize: '0.8rem', lineHeight: 1.5 }}>
                    <AlertCircle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                    <span>Một số nhân vật chưa có ảnh. Hãy quay lại bước Nhân vật để tạo ảnh trước khi generate.</span>
                  </div>
                )}
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button type="button" className="glass-button" onClick={() => setAutoToolStep(4)} disabled={autoToolSaving || autoToolCreating} style={{ padding: '13px 18px' }}><ArrowLeft size={17} /> Quay lại</button>
                  <button type="button" className="glass-button" onClick={handleAutoToolCreateJob} disabled={autoToolSaving || autoToolCreating || !autoToolProject.characters.every(character => character.imageUrl)} style={{ flex: 1, padding: '14px 20px', background: autoToolCreating ? undefined : 'linear-gradient(135deg, #7c3aed 0%, #2563eb 100%)', opacity: autoToolProject.characters.every(character => character.imageUrl) ? 1 : 0.5 }}>
                    {autoToolCreating ? <Loader size={18} className="spin-loader" /> : <Play size={18} />}{autoToolCreating ? 'Đang tạo công việc...' : 'Generate tập tiếp theo'}
                  </button>
                </div>
              </div>
            )}

            {autoToolError && (
              <div style={{ display: 'flex', gap: '9px', padding: '12px', borderRadius: '10px', border: '1px solid rgba(239,68,68,0.25)', background: 'rgba(239,68,68,0.08)', color: '#fca5a5', fontSize: '0.82rem', lineHeight: 1.5 }}>
                <AlertCircle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                <span>{autoToolError}</span>
              </div>
            )}
          </section>
        )}

        {(autoToolJobId || errorText) && (
          <section className="glass-panel" style={{ padding: 'clamp(18px, 4vw, 28px)', display: 'flex', flexDirection: 'column', gap: '18px' }}>
            {(autoToolJob?.episodeTitle || autoToolJob?.episodeNumber) && (
              <div>
                {autoToolJob.episodeNumber && <div style={{ color: '#a78bfa', fontSize: '0.72rem', fontWeight: '700', marginBottom: '5px' }}>TẬP {autoToolJob.episodeNumber}</div>}
                {autoToolJob.episodeTitle && <h2 style={{ fontSize: '1.12rem', lineHeight: 1.4, margin: 0 }}>{autoToolJob.episodeTitle}</h2>}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <div>
                <div style={{ color: 'var(--text-secondary)', fontSize: '0.72rem', marginBottom: '4px' }}>TRẠNG THÁI</div>
                <div style={{ fontWeight: '700' }}>
                  {autoToolJob?.status || (autoToolJobId ? 'Đang khởi tạo' : 'Lỗi')}
                  {progress !== undefined && progress !== null && ` · ${numericProgress !== null ? `${Math.round(numericProgress)}%` : progress}`}
                </div>
              </div>
              {autoToolJobId && <code style={{ color: 'var(--text-secondary)', fontSize: '0.7rem' }}>{autoToolJobId}</code>}
            </div>

            {numericProgress !== null && (
              <div style={{ height: '7px', overflow: 'hidden', borderRadius: '999px', background: 'rgba(255,255,255,0.08)' }}>
                <div style={{ width: `${numericProgress}%`, height: '100%', borderRadius: 'inherit', background: 'linear-gradient(90deg, #7c3aed, #3b82f6)', transition: 'width 0.3s ease' }} />
              </div>
            )}

            {errorText && (
              <div style={{ display: 'flex', gap: '9px', padding: '12px', borderRadius: '10px', border: '1px solid rgba(239,68,68,0.25)', background: 'rgba(239,68,68,0.08)', color: '#fca5a5', fontSize: '0.82rem', lineHeight: 1.5 }}>
                <AlertCircle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                <span>{errorText}</span>
              </div>
            )}

            {scenes.length > 0 && (
              <div>
                <h2 style={{ fontSize: '1rem', marginBottom: '10px' }}>Các cảnh đã tạo</h2>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {scenes.map((scene, index) => {
                    const attemptOf = (taskId) => {
                      const match = typeof taskId === 'string' ? taskId.match(/_r(\d+)$/) : null;
                      return match ? Number(match[1]) : (taskId ? 1 : null);
                    };
                    const imageAttempt = attemptOf(scene.imageTaskId);
                    const videoAttempt = attemptOf(scene.videoTaskId);
                    const stage = (taskType) => {
                      if (scene[`${taskType}Url`]) return { label: 'Hoàn thành', color: '#10b981', bg: 'rgba(16,185,129,0.14)' };
                      if (scene[`${taskType}TaskId`] && (scene.status === `${taskType}_processing` || scene.status === 'completed')) return { label: 'Đang xử lý', color: '#93c5fd', bg: 'rgba(59,130,246,0.14)' };
                      if (scene.status === 'failed') return { label: 'Lỗi', color: '#fca5a5', bg: 'rgba(239,68,68,0.12)' };
                      return { label: 'Chờ', color: 'var(--text-secondary)', bg: 'rgba(255,255,255,0.06)' };
                    };
                    const imageStage = stage('image');
                    const videoStage = stage('video');
                    return (
                      <div key={scene.id || index} style={{ padding: '13px 14px', border: '1px solid rgba(255,255,255,0.07)', borderRadius: '10px', background: 'rgba(255,255,255,0.025)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap' }}>
                          <div style={{ fontSize: '0.84rem', fontWeight: '700' }}>{scene.title || `Cảnh ${index + 1}`}</div>
                          <div style={{ display: 'flex', gap: '7px', flexWrap: 'wrap' }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 9px', borderRadius: '999px', fontSize: '0.68rem', fontWeight: '700', background: imageStage.bg, color: imageStage.color }}>
                              <ImageIcon size={12} /> Ảnh {imageStage.label}{imageAttempt ? ` · lần ${imageAttempt}` : ''}
                            </span>
                            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 9px', borderRadius: '999px', fontSize: '0.68rem', fontWeight: '700', background: videoStage.bg, color: videoStage.color }}>
                              <Video size={12} /> Video {videoStage.label}{videoAttempt ? ` · lần ${videoAttempt}` : ''}
                            </span>
                          </div>
                        </div>
                        {(scene.prompt || scene.imagePrompt) && (
                          <p style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', lineHeight: 1.55, whiteSpace: 'pre-wrap', marginTop: '7px' }}>
                            {scene.imagePrompt && <strong style={{ color: '#c4b5fd' }}>Ảnh: </strong>}
                            {scene.prompt || scene.imagePrompt}
                          </p>
                        )}
                        {scene.videoPrompt && (
                          <p style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', lineHeight: 1.55, whiteSpace: 'pre-wrap', marginTop: '6px' }}>
                            <strong style={{ color: '#93c5fd' }}>Video: </strong>{scene.videoPrompt}
                          </p>
                        )}
                        {(scene.imageUrl || scene.videoUrl) && (
                          <div style={{ display: 'flex', gap: '10px', marginTop: '9px' }}>
                            {scene.imageUrl && <img src={scene.imageUrl} alt={`Cảnh ${index + 1}`} style={{ width: '64px', height: '114px', borderRadius: '8px', objectFit: 'cover', background: '#121214', flexShrink: 0 }} />}
                            {scene.videoUrl && <video src={scene.videoUrl} controls playsInline preload="metadata" style={{ width: '64px', height: '114px', borderRadius: '8px', objectFit: 'cover', background: '#000', flexShrink: 0 }} />}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {autoToolJob?.finalUrl && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <video src={autoToolJob.finalUrl} controls playsInline style={{ width: '100%', maxHeight: '560px', borderRadius: '12px', background: '#000' }} />
                <button type="button" className="glass-button" onClick={() => handleDownload(autoToolJob.finalUrl, `autotool_${autoToolJobId}.mp4`)}>
                  <Download size={17} /> Tải video
                </button>
              </div>
            )}
          </section>
        )}
      </div>
    );
  };

  const tryonPersonInputRef = useRef(null);
  const tryonGarmentInputRef = useRef(null);

  const compressImageFile = (file, maxDim = 1024, quality = 0.88) => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Không thể đọc file ảnh'));
      reader.onload = (e) => {
        const rawDataUrl = e.target.result;
        const img = new Image();
        img.onerror = () => reject(new Error('File ảnh không hợp lệ'));
        img.onload = () => {
          let { width, height } = img;
          // Nếu ảnh gốc đã là JPEG nhỏ gọn (<= 135 KB) và kích thước <= maxDim thì giữ nguyên không nén lại
          if (
            file.type === 'image/jpeg' &&
            file.size <= 135 * 1024 &&
            width <= maxDim &&
            height <= maxDim &&
            typeof rawDataUrl === 'string'
          ) {
            resolve(rawDataUrl);
            return;
          }
          if (width > maxDim || height > maxDim) {
            if (width > height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
          }
          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve(dataUrl);
        };
        img.src = rawDataUrl;
      };
      reader.readAsDataURL(file);
    });
  };

  const handleTryOnSubmit = async (e) => {
    if (e) e.preventDefault();
    if (!user) {
      alert("Bạn ơi, vui lòng đăng nhập để sử dụng công cụ nhé! 😊");
      return;
    }
    if (!tryonPersonFile) {
      alert("Bạn ơi, vui lòng chọn Ảnh gốc (người mẫu) trước nhé! 😊");
      return;
    }
    if (tryonToolType === 'tryon' && !tryonGarmentFile) {
      alert("Bạn ơi, vui lòng chọn Ảnh trang phục/quần áo muốn thay đổi nhé! 😊");
      return;
    }
    
    // Limits check
    const usage = getTodayUsage();
    const limits = {
      free: { videos: 0, images: 0 },
      hocvien: { videos: 0, images: 30 },
      basic_69k: { videos: 5, images: 10 },
      
      premium_169k: { videos: Infinity, images: Infinity },
      pro_299k: { videos: Infinity, images: Infinity },
      master_499k: { videos: Infinity, images: Infinity },
      ultra_999k: { videos: Infinity, images: Infinity }
    };
    const isExpired = userTier !== 'free' && userExpiryDate && userExpiryDate < Date.now();
    const activeUserTier = isExpired ? 'free' : userTier;
    const currentLimits = limits[activeUserTier] || limits.free;
    if (activeUserTier === 'free') {
      setLimitError({ type: 'image', limit: 0, current: 0, isAllTime: true });
      return;
    } else if (usage.images >= currentLimits.images) {
      setLimitError({ type: 'image', limit: currentLimits.images, current: usage.images });
      return;
    }

    setTryonIsSubmitting(true);
    try {
      // 1. Upload ảnh lên R2/Server lấy URL để không lưu Base64 vào Firestore
      const filesToUpload = [tryonPersonFile];
      if (tryonGarmentFile) filesToUpload.push(tryonGarmentFile);
      let uploadedUrls = [];
      try {
        uploadedUrls = await uploadFilesLocally(filesToUpload);
      } catch (upErr) {
        console.warn('Upload R2/backend failed, fallback sang ảnh nén:', upErr);
      }
      const personDataUrl = (uploadedUrls && uploadedUrls[0])
        ? uploadedUrls[0]
        : await compressImageFile(tryonPersonFile);
      let garmentDataUrl = null;
      if (tryonGarmentFile) {
        garmentDataUrl = (uploadedUrls && uploadedUrls[1])
          ? uploadedUrls[1]
          : await compressImageFile(tryonGarmentFile);
      }

      // 2. Xây dựng prompt & tỉ lệ khung hình cho từng công cụ
      let promptText = '';
      let finalAspectRatio = tryonAspectRatio || '9:16';
      let refImages = [personDataUrl];

      if (tryonToolType === 'clean_916') {
        promptText = `Extend this image to a clean 9:16 vertical portrait. Keep the same person, face, hairstyle, body proportions, pose, dress, lighting, camera angle, and interior exactly as the original. Preserve the original composition and photorealistic quality. Remove all UI overlays, including text, logos, search bar, captions, hashtags, buttons, profile picture, like/comment/share icons, watermark, and any app interface. Naturally reconstruct the hidden background behind the removed elements, matching the surrounding wall panels, furniture, lighting, shadows, and perspective seamlessly. Do not change the woman's appearance, expression, makeup, clothing, or body shape. Do not add or remove objects except those hidden by the overlays. Ultra realistic, DSLR photography, high detail, sharp focus, soft natural skin texture, clean luxury interior, 8K.`;
        finalAspectRatio = '9:16';
      } else if (tryonToolType === 'swap_face') {
        promptText = `Keep the same hairstyle, makeup style, skin tone, age range, body proportions, pose, dress, lighting, camera angle, and luxury interior. Transform the face into a completely new fictional East Asian woman with a unique identity. Change all facial features, including eye shape, eyebrow shape, nose, lips, jawline, cheekbones, face contour, forehead, and facial proportions. Ensure she does not resemble the original person while maintaining the same beauty level and natural appearance. Keep the expression soft and elegant. Preserve the overall fashion vibe and aesthetic, but create a fresh, original identity. Ultra photorealistic, DSLR, 85mm lens, natural skin texture, high detail, realistic pores, soft lighting, 8K.`;
      } else if (tryonToolType === 'change_bg') {
        const bgDescription = (tryonCustomBgDescription && tryonCustomBgDescription.trim()) ? tryonCustomBgDescription.trim() : (tryonSelectedBgPreset || 'a luxurious modern bedroom');
        promptText = `Edit Image A.\n\nImage A is the original reference and the direct edit target.\n\nKeep the same person exactly as in Image A:\n- same face\n- same hairstyle\n- same makeup\n- same glasses and accessories\n- same skin tone\n- same body proportions\n- same pose\n- same clothing\n- same camera angle\n- same framing\n- same lighting direction\n- same image quality and realism\n\nReplace ONLY the background.\n\nCreate a new background: ${bgDescription}.\n\nThe new background must blend naturally with the subject using realistic perspective, shadows, reflections, color matching, and depth. Preserve the subject perfectly and do not change any facial features, expression, body shape, clothing details, or pose.\n\nDo not modify the woman in any way. Do not change her identity. Do not add extra people. Do not alter her hands, arms, hair, outfit, or proportions. Only change the environment behind her.\n\nMaintain an ultra-photorealistic DSLR look, natural skin texture, high detail, shallow depth of field, realistic indoor lighting, clean composition, and premium aesthetic. 8K.`;
      } else if (tryonToolType === 'brighten_skin') {
        promptText = `Edit ONLY the skin tone of the person.\n\nIncrease the skin brightness significantly to achieve a fair, porcelain, Korean-style complexion while keeping it completely natural and realistic.\n\nThe skin should appear smooth, luminous, healthy, and evenly toned, with natural highlights and realistic skin texture. Avoid an overexposed, gray, plastic, or AI-generated look.\n\nDo NOT modify anything else.\n\nKeep exactly the same:\n- Face and identity (highest priority)\n- Facial proportions\n- Eyes\n- Nose\n- Lips\n- Eyebrows\n- Hairstyle\n- Hair color\n- Makeup\n- Facial expression\n- Body shape and proportions\n- Pose\n- Hands and fingers\n- Clothing\n- Accessories\n- Background\n- Camera angle\n- Framing\n- Lighting direction\n- Shadows\n- Image composition\n- Fabric texture\n- Colors of all objects\n\nDo not apply beauty filters, face reshaping, skin smoothing, body slimming, or any enhancement other than making the skin tone much fairer.\n\nThe final image should look exactly like the original photo, with the only visible difference being significantly fairer, brighter, naturally radiant skin.\n\nUltra photorealistic.\nNatural skin texture.\nDSLR quality.\n8K.\nIdentity preservation is the highest priority.`;
      } else {
        // tryon
        const clothDesc = tryonDescription ? tryonDescription.trim() : 'clothing';
        const shouldPreserve = tryonPreserveBody === 'true' || tryonPreserveBody === true;
        if (shouldPreserve) {
          promptText = `A photo of the exact same person from the first reference image in the exact same pose, expression, hair and background, but wearing the exact ${clothDesc} shown in the second reference image. The clothing shape, fabric, and style must match the second reference image exactly. Do NOT transfer any text, watermarks, labels, logos, tags, brand names, or written characters from the second reference image onto the person or anywhere in the image. The person's face, hair, skin, hands, and body must remain exactly as in the first reference image. Photorealistic, high quality.`;
        } else {
          promptText = `A professional studio photo of the person in the first reference image wearing the exact ${clothDesc} from the second reference image. The clothing shape, fabric, and style must match the second reference image exactly. Do NOT transfer any text, watermarks, labels, logos, tags, brand names, or written characters from the second reference image onto the person or anywhere in the image. The person's face, hair, and body proportions must remain exactly as in the first reference image. Photorealistic, high quality.`;
        }
        if (garmentDataUrl) refImages.push(garmentDataUrl);
      }

      // 3. Ghi trực tiếp task vào Supabase tasks
      const taskId = `task_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const { error: insErr } = await supabase.from('tasks').insert({
        id: taskId,
        user_id: user.uid,
        user_email: user.email || 'guest@meo3.cloud',
        prompt: promptText,
        type: 'image',
        status: 'pending',
        media_url: null,
        error: null,
        model: tryonModel || 'nano_banana_pro',
        aspect_ratio: finalAspectRatio,
        reference_images: refImages,
        tool_type: tryonToolType,
        created_at: Date.now(),
        app: 'meo3'
      });
      if (insErr) throw insErr;

      console.log("VTON Task created directly in Supabase:", taskId);
      if (activeUserTier === 'free') {
        setUserTrialImageUsed(true);
      }
      trackTikTokEvent('generate_tryon', { toolType: tryonToolType });
      
      // Reset files & description
      setTryonPersonFile(null);
      setTryonGarmentFile(null);
      setTryonDescription('');
      setTryonCustomBgDescription('');

      // Redirect back to home to see task
      window.location.hash = '';
      setIsTryOnView(false);
    } catch (err) {
      console.error(err);
      alert(`Rất tiếc, hệ thống chưa thể bắt đầu: ${err.message}. Cậu thử lại sau nhé! 🥺`);
    } finally {
      setTryonIsSubmitting(false);
    }
  };

  // ─── AUDIO (VOICE CLONE) TOOL ────────────────────────────────────────────
  const loadAudioVoices = async () => {
    setAudioLoadingVoices(true);
    try {
      const res = await fetch(`${API_BASE}/api/audio/voices`);
      const data = await res.json();
      if (data.voices) {
        setAudioVoices(data.voices);
        if (data.voices.length > 0) {
          setAudioSelectedVoice(prev => prev ?? data.voices[0].voiceIndex);
        }
      }
    } catch (e) {
      console.error('loadAudioVoices failed', e);
    } finally {
      setAudioLoadingVoices(false);
    }
  };

  const loadAudioJobs = async () => {
    if (!user) return;
    try {
      const res = await fetch(`${API_BASE}/api/audio/jobs?userId=${encodeURIComponent(user.uid)}`);
      const data = await res.json();
      if (data.jobs) setAudioJobs(data.jobs);
      if (data.used !== undefined) {
        const tierKey = data.tier || userTier || 'free';
        const isUnlimTier = ['premium_169k', 'premium_199k', 'pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'master_899k', 'ultra_999k'].includes(tierKey);
        const resolvedLimit = (data.limit === null && isUnlimTier) ? 999999 : (data.limit ?? (isUnlimTier ? 999999 : prevLimitFallback(tierKey)));
        setAudioUsage(prev => ({ ...prev, used: data.used, limit: resolvedLimit ?? prev.limit, tier: tierKey }));
      }
    } catch (e) {
      console.error('loadAudioJobs failed', e);
    }
  };

  const prevLimitFallback = (tierKey) => {
    if (['premium_169k', 'premium_199k', 'pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'master_899k', 'ultra_999k'].includes(tierKey)) return 999999;
    if (['hocvien', 'basic_69k', 'standard_99k'].includes(tierKey)) return 5;
    return 0;
  };

  const generateAudio = async () => {
    if (!user) return;
    if (!audioText.trim()) {
      setAudioMsg({ type: 'error', text: 'Vui lòng nhập nội dung cần đọc.' });
      return;
    }
    if (audioSelectedVoice === null || audioSelectedVoice === undefined) {
      setAudioMsg({ type: 'error', text: 'Vui lòng chọn một giọng đọc.' });
      return;
    }
    setAudioMsg(null);
    setAudioGenerating(true);
    try {
      const res = await fetch(`${API_BASE}/api/audio/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user.uid,
          userEmail: user.email || 'guest@meo3.cloud',
          text: audioText,
          voiceIndex: audioSelectedVoice
        })
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 429) {
          setAudioMsg({ type: 'error', text: data.error });
          setAudioUsage(prev => ({ ...prev, used: data.used ?? prev.used, limit: data.limit ?? prev.limit, tier: data.tier ?? prev.tier }));
        } else {
          setAudioMsg({ type: 'error', text: data.error || 'Tạo âm thanh thất bại. Vui lòng thử lại.' });
        }
        return;
      }
      if (data.jobUid) {
        trackTikTokEvent('generate_audio');
        setAudioUsage(prev => ({ ...prev, used: data.used }));
        setAudioText('');
        await loadAudioJobs();
      }
    } catch (e) {
      console.error('generateAudio failed', e);
      setAudioMsg({ type: 'error', text: 'Không thể kết nối máy chủ. Vui lòng thử lại.' });
    } finally {
      setAudioGenerating(false);
    }
  };

  useEffect(() => {
    if (isAudioView) {
      loadAudioVoices();
      loadAudioJobs();
      const iv = setInterval(loadAudioJobs, 5000);
      return () => clearInterval(iv);
    }
  }, [isAudioView, user]);

  const renderAudioView = () => {
    const effectiveTier = audioUsage.tier && audioUsage.tier !== 'free' ? audioUsage.tier : userTier;
    const isUnlimitedAudio = currentUserIsAdmin || ['premium_169k', 'premium_199k', 'pro_299k', 'vip_399k', 'master_499k', 'drama_500k', 'master_899k', 'ultra_999k'].includes(effectiveTier) || (audioUsage.limit ?? 0) >= 9999;
    const remaining = isUnlimitedAudio ? 999999 : Math.max(0, (audioUsage.limit ?? prevLimitFallback(effectiveTier)) - (audioUsage.used ?? 0));

    return (
      <div className="container" style={{ maxWidth: '760px', margin: '0 auto', padding: '40px 20px', display: 'flex', flexDirection: 'column', gap: '24px', minHeight: '100vh', color: '#fff' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span style={{ fontSize: '1.6rem' }}>🎙️</span>
            <h1 style={{ fontSize: '1.6rem', fontWeight: '800', margin: 0 }}>Tạo giọng nói AI</h1>
          </div>
          <button
            onClick={() => {
              window.location.hash = '';
              setIsAudioView(false);
            }}
            className="glass-button"
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '34px', height: '34px', padding: '0', fontSize: '0.8rem', borderRadius: '50%' }}
            title="Quay lại"
          >
            <ArrowLeft size={18} />
          </button>
        </div>

        {/* Text + voice form */}
        <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '16px', padding: '20px' }}>
          <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', display: 'block', marginBottom: '8px' }}>Nội dung cần đọc</label>
          <textarea
            value={audioText}
            onChange={(e) => setAudioText(e.target.value)}
            maxLength={2000}
            rows={4}
            placeholder="Nhập đoạn văn cần lồng tiếng…"
            style={{ width: '100%', background: '#16161a', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', color: '#fff', padding: '12px', fontSize: '0.9rem', resize: 'vertical', outline: 'none' }}
          />

          <label style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', display: 'block', margin: '16px 0 8px' }}>Chọn giọng đọc ({audioLoadingVoices ? 'đang tải…' : `${audioVoices.length} giọng`})</label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '320px', overflowY: 'auto', paddingRight: '4px' }}>
            {audioVoices.map(v => (
              <div
                key={v.voiceIndex}
                onClick={() => setAudioSelectedVoice(v.voiceIndex)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  padding: '8px 12px',
                  background: audioSelectedVoice === v.voiceIndex ? 'rgba(16, 185, 129, 0.12)' : 'rgba(255,255,255,0.03)',
                  border: audioSelectedVoice === v.voiceIndex ? '1px solid #10b981' : '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '8px',
                  color: audioSelectedVoice === v.voiceIndex ? '#10b981' : 'var(--text-secondary)',
                  fontSize: '0.82rem',
                  cursor: 'pointer',
                  transition: 'all 0.15s'
                }}
              >
                <span style={{ fontSize: '0.85rem', flexShrink: 0 }}>{audioSelectedVoice === v.voiceIndex ? '●' : '○'}</span>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.name}</span>
                {v.url && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); setAudioPreviewVoice(audioPreviewVoice === v.voiceIndex ? null : v.voiceIndex); }}
                    title="Nghe thử giọng"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '4px 10px',
                      background: 'rgba(255,255,255,0.06)',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: '6px',
                      color: '#10b981',
                      fontSize: '0.75rem',
                      fontWeight: '600',
                      cursor: 'pointer',
                      flexShrink: 0,
                      transition: 'all 0.15s',
                      minWidth: '54px',
                      justifyContent: 'center'
                    }}
                    onMouseOver={(e) => { e.currentTarget.style.background = 'rgba(16,185,129,0.15)'; }}
                    onMouseOut={(e) => { e.currentTarget.style.background = 'rgba(255,255,255,0.06)'; }}
                  >
                    {audioPreviewVoice === v.voiceIndex ? (
                      <>
                        <span className="spin" style={{ width: '10px', height: '10px', borderTopColor: '#10b981' }} /> Đang phát
                      </>
                    ) : (
                      <>▶ Nghe demo</>
                    )}
                  </button>
                )}
              </div>
            ))}
            {audioLoadingVoices && <div style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', padding: '8px' }}>Đang tải danh sách giọng…</div>}
          </div>

          {audioPreviewVoice !== null && (() => {
            const pv = audioVoices.find(v => v.voiceIndex === audioPreviewVoice);
            if (!pv || !pv.url) return null;
            return (
              <audio
                key={pv.voiceIndex}
                src={pv.url}
                autoPlay
                controls
                onEnded={() => setAudioPreviewVoice(null)}
                onPause={() => setAudioPreviewVoice(null)}
                onError={() => setAudioPreviewVoice(null)}
                style={{ width: '100%', marginTop: '10px', height: '36px' }}
              />
            );
          })()}

          {audioMsg && (
            <div style={{ marginTop: '14px', padding: '10px 14px', borderRadius: '8px', fontSize: '0.82rem', background: audioMsg.type === 'error' ? 'rgba(239,68,68,0.12)' : 'rgba(16,185,129,0.12)', color: audioMsg.type === 'error' ? '#f87171' : '#34d399', border: `1px solid ${audioMsg.type === 'error' ? 'rgba(239,68,68,0.3)' : 'rgba(16,185,129,0.3)'}` }}>
              {audioMsg.text}
            </div>
          )}

          <button
            onClick={generateAudio}
            disabled={audioGenerating || remaining <= 0}
            style={{
              marginTop: '16px',
              width: '100%',
              padding: '13px',
              background: (audioGenerating || remaining <= 0) ? 'rgba(255,255,255,0.05)' : 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
              border: 'none',
              borderRadius: '10px',
              color: (audioGenerating || remaining <= 0) ? 'var(--text-secondary)' : '#fff',
              fontSize: '0.95rem',
              fontWeight: '700',
              cursor: (audioGenerating || remaining <= 0) ? 'default' : 'pointer'
            }}
          >
            {audioGenerating ? '⏳ Đang tạo…' : remaining <= 0 ? 'Bạn đã dùng hết lượt hôm nay' : isUnlimitedAudio ? 'Tạo giọng nói (Không giới hạn)' : `Tạo giọng nói (còn ${remaining} lượt)`}
          </button>
        </div>

        {/* Results */}
        <div>
          <h2 style={{ fontSize: '1.1rem', fontWeight: '700', marginBottom: '12px' }}>Audio của bạn ({audioJobs.length})</h2>
          {audioJobs.length === 0 && (
            <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', padding: '20px', textAlign: 'center' }}>
              Chưa có bản ghi nào. Hãy tạo âm thanh đầu tiên của bạn!
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {audioJobs.map(j => {
              const isExpanded = expandedAudioJobId === j.id;
              const isCopied = copiedAudioJobId === j.id;
              return (
                <div key={j.id} style={{ display: 'flex', flexDirection: 'column', gap: '8px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', padding: '14px 16px' }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
                    <div 
                      style={{ 
                        flex: 1, 
                        fontSize: '0.85rem', 
                        fontWeight: '600', 
                        cursor: 'pointer',
                        wordBreak: 'break-word',
                        whiteSpace: isExpanded ? 'pre-wrap' : 'nowrap',
                        overflow: isExpanded ? 'visible' : 'hidden',
                        textOverflow: isExpanded ? 'clip' : 'ellipsis'
                      }}
                      onClick={() => setExpandedAudioJobId(isExpanded ? null : j.id)}
                      title={isExpanded ? 'Bấm để thu gọn' : 'Bấm để xem chi tiết đầy đủ'}
                    >
                      {j.text}
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        navigator.clipboard.writeText(j.text);
                        setCopiedAudioJobId(j.id);
                        setTimeout(() => setCopiedAudioJobId(null), 1500);
                      }}
                      style={{
                        background: isCopied ? '#10b981' : 'rgba(255,255,255,0.06)',
                        color: '#fff',
                        border: '1px solid rgba(255,255,255,0.1)',
                        borderRadius: '6px',
                        padding: '4px 10px',
                        fontSize: '0.7rem',
                        cursor: 'pointer',
                        transition: 'all 0.2s',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {isCopied ? 'Đã chép ✓' : '📋 Sao chép'}
                    </button>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', borderTop: '1px solid rgba(255,255,255,0.04)', paddingTop: '8px' }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                      {new Date(j.createdAt).toLocaleString('vi-VN')} · {audioJobStatusLabel(j.status)}
                    </div>
                    <div>
                      {j.status === 'COMPLETED' && j.outputUrl ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <audio controls src={j.outputUrl} style={{ height: '36px', maxWidth: '200px' }} />
                          <button
                            onClick={() => handleDownload(j.outputUrl, `audio_${j.id}.mp3`)}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#10b981',
                              fontSize: '0.75rem',
                              whiteSpace: 'nowrap',
                              cursor: 'pointer',
                              fontWeight: '600',
                              padding: '2px 6px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '4px'
                            }}
                          >
                            ⬇ Tải về
                          </button>
                        </div>
                      ) : j.status === 'FAILED' ? (
                        <span style={{ color: '#f87171', fontSize: '0.75rem' }}>Thất bại</span>
                      ) : (
                        <span className="badge proc" style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.72rem' }}>
                          <span className="spin" /> Đang xử lý…
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

        </div>
      </div>
    );
  };

  const renderMergeVideoView = () => {
    const handleSelectFromLibrary = (videoTask) => {
      const newItem = {
        id: Math.random().toString(36).substr(2, 9),
        type: 'remote',
        name: videoTask.prompt ? videoTask.prompt.substring(0, 30) + '...' : `Video #${videoTask.id.substring(0, 5)}`,
        url: videoTask.mediaUrl,
        previewUrl: videoTask.mediaUrl
      };
      setMergeVideoFiles(prev => {
        const next = [...prev, newItem];
        // Auto select the new video as the active preview if it's the first or second video
        if (next.length === 1) {
          setActivePreviewIndex(0);
        }
        return next;
      });
      setIsLibraryPopupOpen(false);
    };

    const handleMoveUp = (index) => {
      if (index === 0) return;
      setMergeVideoFiles(prev => {
        const copy = [...prev];
        const temp = copy[index];
        copy[index] = copy[index - 1];
        copy[index - 1] = temp;
        // Adjust active index accordingly
        if (activePreviewIndex === index) {
          setActivePreviewIndex(index - 1);
        } else if (activePreviewIndex === index - 1) {
          setActivePreviewIndex(index);
        }
        return copy;
      });
    };

    const handleMoveDown = (index) => {
      setMergeVideoFiles(prev => {
        if (index === prev.length - 1) return prev;
        const copy = [...prev];
        const temp = copy[index];
        copy[index] = copy[index + 1];
        copy[index + 1] = temp;
        // Adjust active index accordingly
        if (activePreviewIndex === index) {
          setActivePreviewIndex(index + 1);
        } else if (activePreviewIndex === index + 1) {
          setActivePreviewIndex(index);
        }
        return copy;
      });
    };

    const handleRemoveFile = (index) => {
      setMergeVideoFiles(prev => {
        const next = prev.filter((_, idx) => idx !== index);
        if (activePreviewIndex >= next.length && next.length > 0) {
          setActivePreviewIndex(next.length - 1);
        }
        return next;
      });
    };

    const handleMergeVideos = async () => {
      if (mergeVideoFiles.length < 2) {
        alert("Cậu vui lòng chọn tối thiểu 2 video để thực hiện ghép nhé! 🥺");
        return;
      }

      setIsMergingVideo(true);
      setMergeError(null);
      setMergedVideoUrl(null);

      try {
        const formData = new FormData();
        const itemsMetadata = mergeVideoFiles.map(item => ({
          type: 'remote',
          url: item.url
        }));

        formData.append('items', JSON.stringify(itemsMetadata));

        const token = await user.getIdToken();
        const response = await fetch(`${API_BASE}/api/video/merge`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`
          },
          body: formData
        });

        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || data.message || `Lỗi server: ${response.status}`);
        }

        setMergedVideoUrl(data.url);
      } catch (err) {
        console.error(err);
        setMergeError("Ghép video không thành công: " + err.message);
      } finally {
        setIsMergingVideo(false);
      }
    };

    const handleReset = () => {
      setMergeVideoFiles([]);
      setMergedVideoUrl(null);
      setMergeError(null);
      setActivePreviewIndex(0);
      setIsPreviewPlaying(false);
    };

    const handlePreviewVideoEnded = () => {
      if (activePreviewIndex < mergeVideoFiles.length - 1) {
        setActivePreviewIndex(prev => prev + 1);
        setIsPreviewPlaying(true);
      } else {
        setActivePreviewIndex(0);
        setIsPreviewPlaying(false);
      }
    };

    const completedVideos = tasks.filter(t => t.type === 'video' && t.status === 'completed' && t.mediaUrl);
    const activeVideo = mergeVideoFiles[activePreviewIndex];

    return (
      <div className="container" style={{ maxWidth: '900px', margin: '0 auto', padding: '30px 20px', display: 'flex', flexDirection: 'column', gap: '24px', minHeight: '100vh', color: '#fff' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid rgba(255,255,255,0.06)', paddingBottom: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <img src="/logo.png" alt="meo3 logo" style={{ height: '32px', objectFit: 'contain' }} />
              <span className="logo-text" style={{ fontSize: '1.4rem', fontWeight: 'bold' }}>meo3</span>
              <span style={{ fontSize: '1.2rem', margin: '0 8px', color: 'rgba(255,255,255,0.2)' }}>/</span>
              <span style={{ fontSize: '1.2rem' }}>🎬</span>
              <h1 style={{ fontSize: 'clamp(1.2rem, 4vw, 1.4rem)', fontWeight: '800', margin: 0, background: 'linear-gradient(135deg, #a78bfa 0%, #ec4899 100%)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>
                Ghép Video AI
              </h1>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', marginTop: '6px', margin: 0 }}>
              Ghép nối các thước phim ngắn từ Thư viện của bạn thành một video hoàn thiện.
            </p>
          </div>
          <button
            type="button"
            onClick={() => { window.location.hash = '#tools'; }}
            className="glass-button"
            style={{ width: '40px', height: '40px', padding: 0, borderRadius: '50%', flexShrink: 0 }}
            title="Quay lại danh sách công cụ"
          >
            <ArrowLeft size={18} />
          </button>
        </div>

        {/* Main Work Area: Top Large Video Preview and Controls */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '20px' }}>
          
          {/* Large Video Preview Player */}
          <div className="glass-panel" style={{ padding: '16px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px', background: 'rgba(15, 15, 20, 0.6)', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '16px' }}>
            <div style={{ width: '100%', aspectRatio: '16/9', borderRadius: '12px', overflow: 'hidden', background: '#000', position: 'relative', border: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {mergedVideoUrl ? (
                <video src={mergedVideoUrl} controls style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
              ) : activeVideo ? (
                <video 
                  key={activeVideo.id + "_" + isPreviewPlaying}
                  src={activeVideo.previewUrl} 
                  autoPlay={isPreviewPlaying}
                  playsInline
                  onEnded={handlePreviewVideoEnded}
                  style={{ width: '100%', height: '100%', objectFit: 'contain' }} 
                />
              ) : (
                <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '20px' }}>
                  <span style={{ fontSize: '3rem', display: 'block', marginBottom: '10px' }}>🎬</span>
                  <div style={{ fontSize: '0.9rem', fontWeight: 'bold' }}>Chưa chọn video preview</div>
                  <div style={{ fontSize: '0.78rem', marginTop: '4px' }}>Bấm nút cộng (+) ở thanh timeline phía dưới để thêm cảnh</div>
                </div>
              )}

              {/* Status overlays */}
              {isMergingVideo && (
                <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px', zIndex: 10 }}>
                  <span className="spin" style={{ width: '32px', height: '32px', border: '3px solid #8b5cf6', borderTopColor: 'transparent', borderRadius: '50%' }} />
                  <span style={{ fontSize: '0.9rem', fontWeight: 'bold', color: '#a78bfa' }}>Đang ghép & xuất video...</span>
                </div>
              )}
            </div>

            {/* Play/Pause controls and Stitch Video Trigger Button */}
            <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' }}>
              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  type="button"
                  disabled={!activeVideo || mergedVideoUrl}
                  onClick={() => setIsPreviewPlaying(prev => !prev)}
                  className="glass-button"
                  style={{ padding: '8px 16px', borderRadius: '8px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '6px', cursor: (!activeVideo || mergedVideoUrl) ? 'not-allowed' : 'pointer', opacity: (!activeVideo || mergedVideoUrl) ? 0.4 : 1 }}
                >
                  {isPreviewPlaying ? (
                    <><span>⏸</span> Tạm dừng</>
                  ) : (
                    <><span>▶</span> Phát thử</>
                  )}
                </button>
                {activeVideo && (
                  <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center' }}>
                    Đang xem: {activeVideo.name}
                  </span>
                )}
              </div>

              {/* Export Video button, glowing purple when enabled */}
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                {mergedVideoUrl && (
                  <a 
                    href={`${API_BASE}/api/download?url=${encodeURIComponent(mergedVideoUrl)}&filename=video_ghep_hoan_chinh.mp4`}
                    download="video_ghep_hoan_chinh.mp4"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '10px 20px',
                      background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                      borderRadius: '8px',
                      color: '#fff',
                      fontWeight: 'bold',
                      textDecoration: 'none',
                      boxShadow: '0 4px 15px rgba(16, 185, 129, 0.3)',
                      fontSize: '0.85rem'
                    }}
                  >
                    <Download size={14} /> Tải video đã ghép
                  </a>
                )}

                <button
                  type="button"
                  onClick={handleMergeVideos}
                  disabled={mergeVideoFiles.length < 2 || isMergingVideo}
                  style={{
                    padding: '10px 20px',
                    background: mergeVideoFiles.length >= 2 
                      ? 'linear-gradient(135deg, #8b5cf6 0%, #ec4899 100%)' 
                      : 'rgba(255,255,255,0.05)',
                    border: 'none',
                    borderRadius: '8px',
                    color: mergeVideoFiles.length >= 2 ? '#fff' : 'rgba(255,255,255,0.3)',
                    fontSize: '0.85rem',
                    fontWeight: 'bold',
                    cursor: mergeVideoFiles.length >= 2 ? 'pointer' : 'not-allowed',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    boxShadow: mergeVideoFiles.length >= 2 ? '0 0 15px rgba(139, 92, 246, 0.4)' : 'none',
                    transition: 'all 0.2s',
                    opacity: isMergingVideo ? 0.7 : 1
                  }}
                >
                  <span>⚡</span> Xuất video
                </button>

                {mergeVideoFiles.length > 0 && (
                  <button 
                    onClick={handleReset} 
                    style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.8rem', padding: '10px 14px', cursor: 'pointer' }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>

            {/* Error Message */}
            {mergeError && (
              <div style={{ width: '100%', padding: '10px 14px', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: '8px', color: '#f87171', fontSize: '0.8rem' }}>
                {mergeError}
              </div>
            )}
          </div>

          {/* Bottom Timeline: Horizontal Clips Sequencer */}
          <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px', background: 'rgba(15, 15, 20, 0.4)', borderRadius: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#fff' }}>Timeline: Cảnh phim ghép ({mergeVideoFiles.length})</span>
              <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>Nhấp chọn từng cảnh để xem thử preview ở trên</span>
            </div>

            {/* Timeline container */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', overflowX: 'auto', padding: '10px 4px 14px 4px', minHeight: '120px' }} className="custom-scrollbar">
              {mergeVideoFiles.map((item, index) => {
                const isActive = activePreviewIndex === index;
                return (
                  <div 
                    key={item.id} 
                    onClick={() => { setActivePreviewIndex(index); setIsPreviewPlaying(false); }}
                    style={{
                      flex: '0 0 160px',
                      width: '160px',
                      background: isActive ? 'rgba(139, 92, 246, 0.1)' : 'rgba(255,255,255,0.02)',
                      border: isActive ? '2px solid #8b5cf6' : '1px solid rgba(255,255,255,0.08)',
                      borderRadius: '10px',
                      padding: '8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      cursor: 'pointer',
                      position: 'relative',
                      boxShadow: isActive ? '0 4px 15px rgba(139, 92, 246, 0.2)' : 'none',
                      transition: 'all 0.2s'
                    }}
                  >
                    <div style={{ position: 'absolute', top: '4px', left: '4px', background: 'rgba(0,0,0,0.7)', borderRadius: '4px', padding: '2px 6px', fontSize: '0.7rem', fontWeight: 'bold', color: '#a78bfa', zIndex: 2 }}>
                      #{index + 1}
                    </div>

                    <video src={item.previewUrl} style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', borderRadius: '6px', background: '#000' }} muted playsInline />
                    
                    <div style={{ fontSize: '0.72rem', color: '#fff', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap', lineHeight: '1.2' }}>
                      {item.name}
                    </div>

                    {/* Timeline Controls (Move/Delete) */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '4px', marginTop: '2px' }} onClick={e => e.stopPropagation()}>
                      <div style={{ display: 'flex', gap: '2px' }}>
                        <button
                          type="button"
                          onClick={() => handleMoveUp(index)}
                          disabled={index === 0}
                          style={{ width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'rgba(255,255,255,0.06)', borderRadius: '4px', color: '#fff', cursor: index === 0 ? 'not-allowed' : 'pointer', opacity: index === 0 ? 0.3 : 1 }}
                        >
                          <ArrowLeft size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMoveDown(index)}
                          disabled={index === mergeVideoFiles.length - 1}
                          style={{ width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'rgba(255,255,255,0.06)', borderRadius: '4px', color: '#fff', cursor: index === mergeVideoFiles.length - 1 ? 'not-allowed' : 'pointer', opacity: index === mergeVideoFiles.length - 1 ? 0.3 : 1 }}
                        >
                          <ArrowRight size={12} />
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveFile(index)}
                        style={{ width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'rgba(239, 68, 68, 0.1)', borderRadius: '4px', color: '#ef4444', cursor: 'pointer' }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Add Clip (+) Trigger Button */}
              <button
                type="button"
                onClick={() => setIsLibraryPopupOpen(true)}
                style={{
                  flex: '0 0 100px',
                  height: '100px',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  background: 'rgba(139, 92, 246, 0.05)',
                  border: '2px dashed rgba(139, 92, 246, 0.3)',
                  borderRadius: '10px',
                  color: '#a78bfa',
                  cursor: 'pointer',
                  transition: 'all 0.2s'
                }}
                onMouseOver={e => { e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.6)'; e.currentTarget.style.background = 'rgba(139, 92, 246, 0.1)'; }}
                onMouseOut={e => { e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.3)'; e.currentTarget.style.background = 'rgba(139, 92, 246, 0.05)'; }}
              >
                <Plus size={24} />
                <span style={{ fontSize: '0.72rem', fontWeight: 'bold' }}>Thêm cảnh</span>
              </button>
            </div>
          </div>
        </div>

        {/* Library Picker Popup Modal */}
        {isLibraryPopupOpen && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
            <div className="glass-panel" style={{ width: '90%', maxWidth: '650px', maxHeight: '80vh', padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px', border: '1px solid rgba(255,255,255,0.1)', background: '#121216', position: 'relative' }}>
              
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid rgba(255,255,255,0.08)', paddingBottom: '12px' }}>
                <h3 style={{ fontSize: '1.1rem', fontWeight: '700', margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>🗂️</span> Thư viện video của bạn
                </h3>
                <button
                  type="button"
                  onClick={() => setIsLibraryPopupOpen(false)}
                  style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '4px' }}
                >
                  <X size={20} />
                </button>
              </div>

              {/* Scrollable list of user library items */}
              <div style={{ flex: 1, overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '12px', paddingRight: '4px' }} className="custom-scrollbar">
                {completedVideos.length === 0 ? (
                  <div style={{ gridColumn: '1/-1', textAlign: 'center', padding: '40px', color: 'var(--text-secondary)' }}>
                    <span style={{ fontSize: '2.5rem', display: 'block', marginBottom: '8px' }}>📭</span>
                    <div style={{ fontSize: '0.85rem' }}>Thư viện của cậu đang trống rỗng.</div>
                    <div style={{ fontSize: '0.75rem', marginTop: '4px' }}>Hãy tạo video AI ở Trang chủ trước nhé!</div>
                  </div>
                ) : (
                  completedVideos.map(item => (
                    <div 
                      key={item.id} 
                      onClick={() => handleSelectFromLibrary(item)}
                      style={{
                        background: 'rgba(255,255,255,0.02)',
                        border: '1px solid rgba(255,255,255,0.06)',
                        borderRadius: '8px',
                        padding: '6px',
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                        transition: 'all 0.2s'
                      }}
                      onMouseOver={e => { e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.4)'; e.currentTarget.style.background = 'rgba(255,255,255,0.04)'; }}
                      onMouseOut={e => { e.currentTarget.style.borderColor = 'rgba(255,255,255,0.06)'; e.currentTarget.style.background = 'rgba(255,255,255,0.02)'; }}
                    >
                      <video 
                        src={item.mediaUrl} 
                        style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', borderRadius: '4px', background: '#000' }} 
                        muted 
                        playsInline 
                        onMouseEnter={e => {
                          e.currentTarget.muted = false;
                          e.currentTarget.play().catch(() => {});
                        }}
                        onMouseLeave={e => {
                          e.currentTarget.pause();
                          e.currentTarget.currentTime = 0;
                          e.currentTarget.muted = true;
                        }}
                      />
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap', lineHeight: '1.2' }} title={item.prompt}>
                        {item.prompt || "Video không tên"}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: '12px' }}>
                <button
                  type="button"
                  className="glass-button"
                  onClick={() => setIsLibraryPopupOpen(false)}
                  style={{ padding: '8px 16px', borderRadius: '6px', fontSize: '0.8rem' }}
                >
                  Đóng
                </button>
              </div>

            </div>
          </div>
        )}

      </div>
    );
  };

  const renderTryOnView = () => {
    return (
      <div className="container" style={{ maxWidth: '800px', padding: '40px 20px', display: 'flex', flexDirection: 'column', gap: '28px', minHeight: '100vh', color: '#fff' }}>
        
        {/* Hidden inputs */}
        <input 
          type="file" 
          ref={tryonPersonInputRef} 
          style={{ display: 'none' }} 
          accept="image/*" 
          onChange={(e) => setTryonPersonFile(e.target.files[0] || null)}
        />
        <input 
          type="file" 
          ref={tryonGarmentInputRef} 
          style={{ display: 'none' }} 
          accept="image/*" 
          multiple
          onChange={(e) => setTryonGarmentFile(e.target.files[0] || null)}
        />

        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <ImageIcon size={28} style={{ color: '#3b82f6' }} />
              <h1 style={{ fontSize: '2rem', fontWeight: '800', margin: 0 }}>Công cụ Hình ảnh AI</h1>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginTop: '6px' }}>
              {tryonToolType === 'tryon' && <span>Thay trang phục chuyên nghiệp bằng trí tuệ nhân tạo</span>}
              {tryonToolType === 'clean_916' && <span>Tự động xóa vật thể thừa, logo và mở rộng ảnh sang dọc 9:16</span>}
              {tryonToolType === 'swap_face' && <span>Thay đổi khuôn mặt của người mẫu sang gương mặt mới</span>}
              {tryonToolType === 'change_bg' && <span>Thay đổi phông nền phía sau người mẫu, giữ nguyên người</span>}
              {tryonToolType === 'brighten_skin' && <span>Tự động nâng tone, làm trắng da mịn màng tự nhiên</span>}
            </p>
          </div>
          <button 
            onClick={() => {
              window.location.hash = '';
              setIsTryOnView(false);
            }}
            className="glass-button" 
            style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 20px', fontSize: '0.85rem' }}
          >
            <ArrowLeft size={16} />
            Quay lại
          </button>
        </div>

        {/* Tool Selector Tabs */}
        <div className="tab-selector" style={{ alignSelf: 'flex-start', background: 'rgba(255,255,255,0.02)', padding: '4px', borderRadius: '10px', display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
          <button 
            type="button" 
            className={`tab-btn ${tryonToolType === 'tryon' ? 'active' : ''}`}
            onClick={() => {
              setTryonToolType('tryon');
            }}
            style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', cursor: 'pointer', border: 'none', background: tryonToolType === 'tryon' ? 'rgba(59, 130, 246, 0.2)' : 'transparent', color: tryonToolType === 'tryon' ? '#3b82f6' : 'var(--text-secondary)' }}
          >
            1. Thay đồ AI
          </button>
          <button 
            type="button" 
            className={`tab-btn ${tryonToolType === 'clean_916' ? 'active' : ''}`}
            onClick={() => {
              setTryonToolType('clean_916');
              setTryonAspectRatio('9:16');
            }}
            style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', cursor: 'pointer', border: 'none', background: tryonToolType === 'clean_916' ? 'rgba(59, 130, 246, 0.2)' : 'transparent', color: tryonToolType === 'clean_916' ? '#3b82f6' : 'var(--text-secondary)' }}
          >
            2. Xoá chi tiết & Đổi 9:16
          </button>
          <button 
            type="button" 
            className={`tab-btn ${tryonToolType === 'swap_face' ? 'active' : ''}`}
            onClick={() => {
              setTryonToolType('swap_face');
            }}
            style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', cursor: 'pointer', border: 'none', background: tryonToolType === 'swap_face' ? 'rgba(59, 130, 246, 0.2)' : 'transparent', color: tryonToolType === 'swap_face' ? '#3b82f6' : 'var(--text-secondary)' }}
          >
            3. Đổi khuôn mặt AI
          </button>
          <button 
            type="button" 
            className={`tab-btn ${tryonToolType === 'change_bg' ? 'active' : ''}`}
            onClick={() => {
              setTryonToolType('change_bg');
            }}
            style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', cursor: 'pointer', border: 'none', background: tryonToolType === 'change_bg' ? 'rgba(59, 130, 246, 0.2)' : 'transparent', color: tryonToolType === 'change_bg' ? '#3b82f6' : 'var(--text-secondary)' }}
          >
            4. Thay nền AI
          </button>
          <button 
            type="button" 
            className={`tab-btn ${tryonToolType === 'brighten_skin' ? 'active' : ''}`}
            onClick={() => {
              setTryonToolType('brighten_skin');
            }}
            style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', cursor: 'pointer', border: 'none', background: tryonToolType === 'brighten_skin' ? 'rgba(59, 130, 246, 0.2)' : 'transparent', color: tryonToolType === 'brighten_skin' ? '#3b82f6' : 'var(--text-secondary)' }}
          >
            5. Làm trắng da AI
          </button>
        </div>

        {/* Tryon Container Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '24px' }}>
          
          {/* Card 1: Person Image */}
          <div 
            onClick={() => tryonPersonInputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); e.currentTarget.style.borderColor = '#3b82f6'; }}
            onDragLeave={(e) => { e.preventDefault(); e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)'; }}
            onDrop={(e) => {
              e.preventDefault();
              e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)';
              const file = e.dataTransfer.files[0];
              if (file && file.type.startsWith('image/')) {
                setTryonPersonFile(file);
              }
            }}
            onPaste={(e) => {
              const items = e.clipboardData.items;
              for (let i = 0; i < items.length; i++) {
                if (items[i].type.indexOf('image') !== -1) {
                  const blob = items[i].getAsFile();
                  setTryonPersonFile(blob);
                  break;
                }
              }
            }}
            tabIndex={0}
            style={{ 
              background: 'rgba(255,255,255,0.02)', 
              border: '2px dashed rgba(255,255,255,0.1)', 
              borderRadius: '16px', 
              padding: '24px', 
              display: 'flex', 
              flexDirection: 'column', 
              alignItems: 'center', 
              justifyContent: 'center', 
              minHeight: '260px',
              cursor: 'pointer',
              transition: 'border-color 0.2s',
              textAlign: 'center',
              position: 'relative',
              overflow: 'hidden',
              outline: 'none'
            }}
            onMouseOver={(e) => e.currentTarget.style.borderColor = '#3b82f6'}
            onMouseOut={(e) => e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)'}
          >
            {tryonPersonFile ? (
              <>
                <img 
                  src={URL.createObjectURL(tryonPersonFile)} 
                  alt="Person Preview" 
                  style={{ width: '100%', height: '100%', position: 'absolute', top: 0, left: 0, objectFit: 'contain', background: '#09090b' }} 
                />
                <button 
                  type="button" 
                  onClick={(e) => { e.stopPropagation(); setTryonPersonFile(null); }} 
                  style={{ position: 'absolute', top: '12px', right: '12px', background: 'rgba(239, 68, 68, 0.9)', border: 'none', color: '#fff', width: '24px', height: '24px', borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1rem', fontWeight: 'bold', zIndex: 10 }}
                >
                  ×
                </button>
              </>
            ) : (
              <>
                <Upload size={36} style={{ color: 'var(--text-secondary)', marginBottom: '12px' }} />
                <div style={{ fontSize: '0.95rem', fontWeight: 'bold' }}>1. Tải ảnh người mẫu / model</div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '6px' }}>Hỗ trợ dán (Ctrl+V), Kéo thả hoặc Click để chọn ảnh</div>
              </>
            )}
          </div>

          {/* Card 2: Garment Image */}
          {tryonToolType === 'tryon' && (
            <div 
              onClick={() => tryonGarmentInputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); e.currentTarget.style.borderColor = '#10b981'; }}
              onDragLeave={(e) => { e.preventDefault(); e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)'; }}
              onDrop={(e) => {
                e.preventDefault();
                e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)';
                const files = e.dataTransfer.files;
                const imageFiles = Array.from(files).filter(f => f.type.startsWith('image/'));
                if (imageFiles.length > 0) {
                  // Currently we support single image at backend, set the first one
                  setTryonGarmentFile(imageFiles[0]);
                  if (imageFiles.length > 1) {
                    console.log(`User uploaded ${imageFiles.length} garment files. Prepared for future bulk processing.`);
                  }
                }
              }}
              onPaste={(e) => {
                const items = e.clipboardData.items;
                for (let i = 0; i < items.length; i++) {
                  if (items[i].type.indexOf('image') !== -1) {
                    const blob = items[i].getAsFile();
                    setTryonGarmentFile(blob);
                    break;
                  }
                }
              }}
              tabIndex={0}
              style={{ 
                background: 'rgba(255,255,255,0.02)', 
                border: '2px dashed rgba(255,255,255,0.1)', 
                borderRadius: '16px', 
                padding: '24px', 
                display: 'flex', 
                flexDirection: 'column', 
                alignItems: 'center', 
                justifyContent: 'center', 
                minHeight: '260px',
                cursor: 'pointer',
                transition: 'border-color 0.2s',
                textAlign: 'center',
                position: 'relative',
                overflow: 'hidden',
                outline: 'none'
              }}
              onMouseOver={(e) => e.currentTarget.style.borderColor = '#10b981'}
              onMouseOut={(e) => e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)'}
            >
              {tryonGarmentFile ? (
                <>
                  <img 
                    src={URL.createObjectURL(tryonGarmentFile)} 
                    alt="Garment Preview" 
                    style={{ width: '100%', height: '100%', position: 'absolute', top: 0, left: 0, objectFit: 'contain', background: '#09090b' }} 
                  />
                  <button 
                    type="button" 
                    onClick={(e) => { e.stopPropagation(); setTryonGarmentFile(null); }} 
                    style={{ position: 'absolute', top: '12px', right: '12px', background: 'rgba(239, 68, 68, 0.9)', border: 'none', color: '#fff', width: '24px', height: '24px', borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1rem', fontWeight: 'bold', zIndex: 10 }}
                  >
                    ×
                  </button>
                </>
              ) : (
                <>
                  <Upload size={36} style={{ color: 'var(--text-secondary)', marginBottom: '12px' }} />
                  <div style={{ fontSize: '0.95rem', fontWeight: 'bold' }}>2. Tải ảnh trang phục / quần áo</div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '6px' }}>Hỗ trợ dán (Ctrl+V), Kéo thả nhiều file hoặc Click để chọn</div>
                </>
              )}
            </div>
          )}

        </div>

        {/* Options Panel */}
        <div style={{ background: 'rgba(255,255,255,0.01)', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '16px', padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          
          {tryonToolType === 'tryon' && (
            <div style={{ display: 'none', flexDirection: 'column', gap: '6px' }}>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', fontWeight: '500' }}>Mô tả loại trang phục (ví dụ: "áo thun", "áo hoodie đen", "váy đỏ"):</span>
              <input 
                type="text" 
                placeholder="Nhập mô tả ngắn bằng tiếng Việt hoặc tiếng Anh..."
                value={tryonDescription}
                onChange={(e) => setTryonDescription(e.target.value)}
                style={{ background: '#16161a', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '12px', color: '#fff', fontSize: '0.85rem', outline: 'none' }}
              />
            </div>
          )}

          {tryonToolType === 'change_bg' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', borderLeft: '3px solid #3b82f6', paddingLeft: '14px', marginBottom: '8px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', fontWeight: '500' }}>Chọn phông nền mẫu:</span>
                <select
                  value={tryonSelectedBgPreset}
                  onChange={(e) => {
                    setTryonSelectedBgPreset(e.target.value);
                  }}
                  style={{ background: '#16161a', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '12px', color: '#fff', fontSize: '0.85rem', outline: 'none' }}
                >
                  {BG_PRESETS.map((preset, index) => (
                    <option key={index} value={preset.prompt}>
                      {preset.name}
                    </option>
                  ))}
                  <option value="custom">-- Tự nhập mô tả nền riêng --</option>
                </select>
              </div>

              {(tryonSelectedBgPreset === 'custom' || true) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', fontWeight: '500' }}>Mô tả nền tự do (nếu muốn tự ghi bằng tiếng Việt/tiếng Anh):</span>
                  <input 
                    type="text" 
                    placeholder="Ví dụ: bãi biển Phú Quốc hoàng hôn ấm áp, resort sang trọng..."
                    value={tryonCustomBgDescription}
                    onChange={(e) => setTryonCustomBgDescription(e.target.value)}
                    style={{ background: '#16161a', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '12px', color: '#fff', fontSize: '0.85rem', outline: 'none' }}
                  />
                  <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', margin: '2px 0 0 0' }}>
                    * Nếu chọn phông nền mẫu ở trên và nhập cả mô tả ở đây, hệ thống sẽ ưu tiên mô tả tự do này.
                  </p>
                </div>
              )}
            </div>
          )}

          {tryonToolType === 'tryon' && (
            <div style={{ display: 'none', alignItems: 'center', gap: '10px', background: 'rgba(255,255,255,0.02)', padding: '12px 14px', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.06)' }}>
              <input 
                type="checkbox" 
                id="tryonPreserveBody"
                checked={tryonPreserveBody}
                onChange={(e) => setTryonPreserveBody(e.target.checked)}
                style={{ width: '16px', height: '16px', cursor: 'pointer' }}
              />
              <label htmlFor="tryonPreserveBody" style={{ fontSize: '0.82rem', color: 'rgba(255,255,255,0.9)', cursor: 'pointer', fontWeight: '500', userSelect: 'none' }}>
                Giữ nguyên tư thế, khuôn mặt và nền của ảnh gốc (Preserve pose & background)
              </label>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', fontWeight: '500' }}>Tỷ lệ ảnh đầu ra:</span>
              <select
                value={tryonAspectRatio}
                onChange={(e) => setTryonAspectRatio(e.target.value)}
                disabled={tryonToolType === 'clean_916'}
                style={{ background: '#16161a', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '12px', color: '#fff', fontSize: '0.85rem', outline: 'none', opacity: tryonToolType === 'clean_916' ? 0.5 : 1 }}
              >
                <option value="1:1">1:1 (Ảnh vuông)</option>
                <option value="3:4">3:4 (Ảnh đứng vừa)</option>
                <option value="9:16">9:16 (Ảnh dọc TikTok/Story)</option>
                <option value="4:3">4:3 (Ảnh ngang vừa)</option>
                <option value="16:9">16:9 (Ảnh ngang HD)</option>
              </select>
            </div>

            <div style={{ display: 'none', flexDirection: 'column', gap: '6px' }}>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', fontWeight: '500' }}>Model sinh ảnh:</span>
              <select
                value={tryonModel}
                onChange={(e) => setTryonModel(e.target.value)}
                style={{ background: '#16161a', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '12px', color: '#fff', fontSize: '0.85rem', outline: 'none' }}
              >
                <option value="nano_banana_pro">Gemini Pix 2 (Imagen 3 Pro)</option>
                <option value="nano_banana_2">Narwhal (Imagen 3 Fast)</option>
              </select>
            </div>
          </div>

          <button
            onClick={handleTryOnSubmit}
            disabled={tryonIsSubmitting || !tryonPersonFile || (tryonToolType === 'tryon' && !tryonGarmentFile)}
            className="glass-button"
            style={{
              padding: '14px',
              background: (tryonIsSubmitting || !tryonPersonFile || (tryonToolType === 'tryon' && !tryonGarmentFile)) ? 'rgba(255,255,255,0.05)' : 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: '#fff',
              border: 'none',
              borderRadius: '8px',
              fontSize: '0.95rem',
              fontWeight: 'bold',
              cursor: (tryonIsSubmitting || !tryonPersonFile || (tryonToolType === 'tryon' && !tryonGarmentFile)) ? 'default' : 'pointer',
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              gap: '8px',
              marginTop: '10px'
            }}
          >
            {tryonIsSubmitting ? (
              <>
                <Loader size={16} className="spin-loader" />
                <span>Đang gửi yêu cầu...</span>
              </>
            ) : (
              <>
                <Play size={16} />
                {tryonToolType === 'tryon' && <span>Bắt đầu Thay đồ AI</span>}
                {tryonToolType === 'clean_916' && <span>Bắt đầu Xóa phần thừa</span>}
                {tryonToolType === 'swap_face' && <span>Bắt đầu Đổi khuôn mặt</span>}
                {tryonToolType === 'change_bg' && <span>Bắt đầu Thay nền</span>}
                {tryonToolType === 'brighten_skin' && <span>Bắt đầu Làm trắng da</span>}
              </>
            )}
          </button>

        </div>

      </div>
    );
  };

  // Hidden file inputs
  const startInputRef = useRef(null);
  const endInputRef = useRef(null);
  const refInputRef = useRef(null);
  const promptTextareaRef = useRef(null);
  const bottomControlsRef = useRef(null);
  const ratioMenuRef = useRef(null);
  const durationMenuRef = useRef(null);
  const addMenuRef = useRef(null);
  const userDropdownRef = useRef(null);

  // Auto-resize prompt textarea: grow with content, cap at 70vh, then scroll
  const autosizePrompt = () => {
    const el = promptTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.7) + 'px';
    el.scrollTop = 0;
  };

  useEffect(() => {
    autosizePrompt();
  }, [prompt]);

  useEffect(() => {
    window.addEventListener('resize', autosizePrompt);
    return () => window.removeEventListener('resize', autosizePrompt);
  }, []);

  // Mobile keyboard: lift the fixed bottom controls above the on-screen keyboard
  // using visualViewport (iOS/Android Safari/Chrome). Without this, position:fixed
  // bottom stays hidden behind the keyboard.
  useEffect(() => {
    const wrap = bottomControlsRef.current;
    const vv = window.visualViewport;
    if (!wrap || !vv) return;

    const applyOffset = () => {
      const kbHeight = Math.max(0, window.innerHeight - vv.height);
      const isMobile = window.innerWidth <= 768;
      const baseBottom = isMobile ? 10 : 24;
      wrap.style.bottom = (kbHeight + baseBottom) + 'px';
    };

    applyOffset();
    vv.addEventListener('resize', applyOffset);
    vv.addEventListener('scroll', applyOffset);
    return () => {
      vv.removeEventListener('resize', applyOffset);
      vv.removeEventListener('scroll', applyOffset);
    };
  }, []);

  // Helper map Supabase user to standard App user interface
  const mapSupabaseUser = (session) => {
    if (!session || !session.user) return null;
    const supaUser = session.user;
    return {
      uid: supaUser.id,
      id: supaUser.id,
      email: supaUser.email,
      displayName: supaUser.user_metadata?.full_name || supaUser.user_metadata?.name || supaUser.email?.split('@')[0],
      photoURL: supaUser.user_metadata?.avatar_url || supaUser.user_metadata?.picture || '',
      getIdToken: async () => {
        const cur = (await supabase.auth.getSession()).data?.session;
        return cur?.access_token || session.access_token;
      },
      rawUser: supaUser
    };
  };

  // Auth Listener (Supabase Auth - Shared with aquaai.vn)
  useEffect(() => {
    let mounted = true;

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!mounted) return;
      const mapped = mapSupabaseUser(session);
      setUser(mapped);
      setLoading(false);
      if (mapped) initSessionOnServer(mapped);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!mounted) return;
      const mapped = mapSupabaseUser(session);
      setUser(mapped);
      setLoading(false);
      if (mapped && (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED')) {
        initSessionOnServer(mapped);
      }
    });

    return () => {
      mounted = false;
      subscription?.unsubscribe?.();
    };
  }, []);

  // Realtime session kick-out (chỉ cho phép 1 thiết bị đăng nhập tại 1 thời điểm)
  useEffect(() => {
    if (!user?.uid) return;

    let isKicked = false;
    const kickOut = async () => {
      if (isKicked) return;
      isKicked = true;
      clearLocalSessionId();
      try { await supabase.auth.signOut({ scope: 'local' }); } catch (_) {}
      try { signOut(auth); } catch (_) {}
      alert('Tài khoản của bạn vừa đăng nhập ở một thiết bị khác. Bạn đã bị đăng xuất.');
      window.location.reload();
    };

    const verifyRemoteSession = async () => {
      try {
        const { data } = await supabase
          .from('profiles')
          .select('meo3_session_id')
          .eq('id', user.uid)
          .maybeSingle();
        const local = getLocalSessionId();
        if (data?.meo3_session_id && local && data.meo3_session_id !== local) {
          kickOut();
        }
      } catch (_) {}
    };

    const channel = supabase
      .channel(`meo3-session-${user.uid}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'profiles',
          filter: `id=eq.${user.uid}`
        },
        (payload) => {
          const remote = payload.new?.meo3_session_id;
          const local = getLocalSessionId();
          if (remote && local && remote !== local) {
            kickOut();
          }
        }
      )
      .subscribe();

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        verifyRemoteSession();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      supabase.removeChannel(channel);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [user?.uid]);

  // LocalStorage Persist Sync
  useEffect(() => {
    safeSetLocalStorage('activeTab', activeTab);
  }, [activeTab]);

  useEffect(() => {
    safeSetLocalStorage('aspectRatio', aspectRatio);
  }, [aspectRatio]);

  // Tasks Listener (Supabase Postgres & Realtime)
  useEffect(() => {
    if (!user) {
      setTasks([]);
      return;
    }

    let isMounted = true;
    let channel = null;

    const fetchTasks = async () => {
      try {
        const { data, error } = await supabase
          .from('tasks')
          .select('*')
          .eq('user_id', user.uid)
          .order('created_at', { ascending: false })
          .limit(100);

        if (error) throw error;
        if (isMounted && data) {
          const mapped = data.map(t => ({
            id: t.id,
            userId: t.user_id,
            userEmail: t.user_email,
            prompt: t.prompt,
            type: t.type,
            status: t.status,
            mediaUrl: t.media_url,
            media: t.media || [],
            error: t.error,
            errorCode: t.error_code,
            model: t.model,
            aspectRatio: t.aspect_ratio,
            durationSeconds: t.duration_seconds,
            startImage: t.start_image,
            endImage: t.end_image,
            referenceImages: t.reference_images || [],
            toolType: t.tool_type || null,
            createdAt: Number(t.created_at) || Date.now(),
            progress: t.progress
          }));
          setTasks(mapped);
        }
      } catch (err) {
        console.error("Fetch Supabase tasks error:", err);
      }
    };

    fetchTasks();

    // Lắng nghe Realtime
    try {
      channel = supabase
        .channel(`user-tasks-${user.uid}`)
        .on('postgres_changes', {
          event: '*',
          schema: 'public',
          table: 'tasks',
          filter: `user_id=eq.${user.uid}`
        }, (payload) => {
          if (!isMounted) return;
          const t = payload.new;
          if (payload.eventType === 'INSERT' && t) {
            const mappedTask = {
              id: t.id,
              userId: t.user_id,
              prompt: t.prompt,
              type: t.type,
              status: t.status,
              mediaUrl: t.media_url,
              media: t.media || [],
              error: t.error,
              model: t.model,
              aspectRatio: t.aspect_ratio,
              durationSeconds: t.duration_seconds,
              startImage: t.start_image,
              endImage: t.end_image,
              referenceImages: t.reference_images || [],
              toolType: t.tool_type || null,
              createdAt: Number(t.created_at) || Date.now()
            };
            setTasks(prev => [mappedTask, ...prev.filter(item => item.id !== mappedTask.id)]);
          } else if (payload.eventType === 'UPDATE' && t) {
            setTasks(prev => prev.map(item => {
              if (item.id === t.id) {
                return {
                  ...item,
                  status: t.status,
                  mediaUrl: t.media_url,
                  media: t.media || [],
                  error: t.error,
                  errorCode: t.error_code,
                  progress: t.progress
                };
              }
              return item;
            }));
          } else if (payload.eventType === 'DELETE' && payload.old) {
            setTasks(prev => prev.filter(item => item.id !== payload.old.id));
          }
        })
        .subscribe();
    } catch (e) {
      console.warn("Realtime tasks subscribe failed:", e);
    }

    return () => {
      isMounted = false;
      if (channel) supabase.removeChannel(channel);
    };
  }, [user]);

  const handleLogin = async () => {
    trackTikTokEvent('click_login');
    resetLocalSessionId();
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin
        }
      });
      if (error) throw error;
    } catch (error) {
      console.error("Login failed:", error);
      alert("Đăng nhập chưa thành công. Cậu vui lòng kiểm tra lại kết nối và thử lại nhé! 🔐");
    }
  };

  const handleLogout = async () => {
    clearLocalSessionId();
    try {
      await supabase.auth.signOut();
    } catch (e) {
      console.warn('SignOut error:', e);
    }
    try { signOut(auth); } catch (_) {}
    setUser(null);
  };

  const handleDeleteTask = async (taskId) => {
    try {
      await supabase.from('tasks').delete().eq('id', taskId);
      setTasks(prev => prev.filter(t => t.id !== taskId));
    } catch (e) {
      console.error("Error deleting task:", e);
    }
  };

  const handleRetryTask = async (taskId) => {
    if (!user || retryingTaskId) return;
    setRetryingTaskId(taskId);
    try {
      const response = await authFetch(user, `${API_BASE}/api/tasks/${taskId}/retry`, {
        method: 'POST'
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Server returned code ${response.status}`);
    } catch (error) {
      console.error('Retry task failed:', error);
      alert(error.message || 'Không thể thử lại task lúc này.');
    } finally {
      setRetryingTaskId(null);
    }
  };

  const handleDownload = async (url, filename) => {
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename || 'meo3_media';
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => window.URL.revokeObjectURL(blobUrl), 10000);
    } catch (e) {
      try {
        const downloadUrl = `${API_BASE}/api/download?url=${encodeURIComponent(url)}&filename=${encodeURIComponent(filename)}`;
        const link = document.createElement('a');
        link.href = downloadUrl;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } catch (err) {
        window.open(url, '_blank');
      }
    }
  };

  // Upload files locally to the backend (bypasses Firebase Storage upload issues)
  const uploadFilesLocally = async (files) => {
    if (!files || files.length === 0) return [];
    const formData = new FormData();
    files.forEach(f => formData.append('files', f));

    console.log("Uploading files locally to backend...");
    const res = await fetch(`${API_BASE}/api/upload`, {
      method: 'POST',
      body: formData
    });
    if (!res.ok) throw new Error('Local upload failed: ' + res.statusText);
    const data = await res.json();
    console.log("Local upload success. Paths:", data.filePaths);
    return data.filePaths;
  };

  const uploadSingleFileToBackend = async (file) => {
    const paths = await uploadFilesLocally([file]);
    return paths[0] || null;
  };

  const handleStartFileSelect = (file) => {
    setStartFile(file);
    setStartLibraryUrl(null);
    if (!file) {
      setStartUploadState(null);
      startUploadPromiseRef.current = null;
      return;
    }
    setStartUploadState('uploading');
    startUploadPromiseRef.current = uploadSingleFileToBackend(file)
      .then(url => { setStartUploadState(url ? { url } : null); return url; })
      .catch(() => { setStartUploadState(null); return null; });
  };

  const handleEndFileSelect = (file) => {
    setEndFile(file);
    setEndLibraryUrl(null);
    if (!file) {
      setEndUploadState(null);
      endUploadPromiseRef.current = null;
      return;
    }
    setEndUploadState('uploading');
    endUploadPromiseRef.current = uploadSingleFileToBackend(file)
      .then(url => { setEndUploadState(url ? { url } : null); return url; })
      .catch(() => { setEndUploadState(null); return null; });
  };

  const addRefFiles = (newFiles) => {
    if (!newFiles || newFiles.length === 0) return;
    const startIdx = refFilesRef.current.length;
    setRefFiles(prev => [...prev, ...newFiles]);
    setRefUploadStates(prev => [...prev, ...newFiles.map(() => 'uploading')]);
    newFiles.forEach((file, offset) => {
      const idx = startIdx + offset;
      const p = uploadSingleFileToBackend(file).catch(() => null);
      refUploadPromisesRef.current.set(file, p);
      p.then(url => {
        if (!url) return;
        setRefUploadStates(prev => {
          if (refFilesRef.current[idx] !== file || prev[idx] !== 'uploading') return prev;
          const next = [...prev];
          next[idx] = { url };
          return next;
        });
      });
    });
  };

  // Clipboard Paste (Ctrl+V / Cmd+V) handler for images and image URLs
  const handlePaste = (e) => {
    const items = e.clipboardData?.items;
    let pastedImageFile = null;

    if (items) {
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.indexOf('image') !== -1) {
          pastedImageFile = items[i].getAsFile();
          break;
        }
      }
    }

    if (pastedImageFile) {
      e.preventDefault();
      if (isTryOnView) {
        if (!tryonPersonFile) {
          setTryonPersonFile(pastedImageFile);
        } else {
          setTryonGarmentFile(pastedImageFile);
        }
      } else if (activeTab === 'video') {
        if (!startFile && !startLibraryUrl) {
          handleStartFileSelect(pastedImageFile);
        } else if (!endFile && !endLibraryUrl) {
          handleEndFileSelect(pastedImageFile);
        } else {
          handleStartFileSelect(pastedImageFile);
        }
      } else {
        addRefFiles([pastedImageFile]);
      }
      return;
    }

    // Check if pasted text is an image URL
    const textData = e.clipboardData?.getData('text');
    if (textData && textData.trim().match(/^https?:\/\/.*\.(png|jpg|jpeg|webp|gif|svg)(\?.*)?$/i)) {
      e.preventDefault();
      const imageUrl = textData.trim();
      if (isTryOnView) {
        // Try-on view uses file inputs
      } else if (activeTab === 'video') {
        if (!startFile && !startLibraryUrl) {
          setStartLibraryUrl(imageUrl);
          setStartFile(null);
        } else if (!endFile && !endLibraryUrl) {
          setEndLibraryUrl(imageUrl);
          setEndFile(null);
        } else {
          setStartLibraryUrl(imageUrl);
          setStartFile(null);
        }
      } else {
        setSelectedRefUrls(prev => {
          if (prev.includes(imageUrl)) return prev;
          return [...prev, imageUrl];
        });
      }
    }
  };

  const handleAddFileClick = () => {
    if (addFileContext === 'start') {
      startInputRef.current?.click();
    } else if (addFileContext === 'end') {
      endInputRef.current?.click();
    } else {
      refInputRef.current?.click();
    }
  };

  const handleRemoveRefFile = (index) => {
    setRefFiles(prev => prev.filter((_, i) => i !== index));
    setRefUploadStates(prev => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (!prompt.trim() || !user || isSubmitting) return;

    if (prompt.trim().length > 3500) {
      alert(`Câu lệnh (Prompt) của bạn quá dài (${prompt.trim().length}/3500 ký tự). Vui lòng rút gọn xuống dưới 3500 ký tự để tạo video không bị lỗi nhé!`);
      return;
    }

    // Giới hạn xếp hàng tối đa 3 task đang chờ của 1 user (hệ thống xử lý 1 task tại một thời điểm)
    const userActiveTasks = tasks.filter(t => 
      (t.userId === user.uid || t.user_id === user.uid) && 
      (t.status === 'pending' || t.status === 'processing' || t.status === 'queued' || t.status === 'generating' || t.status === 'rendering')
    ).length;

    const maxConcurrentTasks = hasUltra5xAccess ? 5 : 3;
    if (userActiveTasks >= maxConcurrentTasks) {
      alert(`Bạn chỉ được chạy/xếp hàng tối đa ${maxConcurrentTasks} task cùng lúc. Vui lòng đợi các task cũ chạy xong nhé!`);
      return;
    }

    // Limit checking
    const limits = {
      free: { videos: 0, images: 0 },
      hocvien: { videos: 0, images: 30 },
      basic_69k: { videos: 5, images: 10 },
      standard_99k: { videos: 5, images: 10 },
      premium_169k: { videos: Infinity, images: Infinity },
      premium_199k: { videos: Infinity, images: Infinity },
      pro_299k: { videos: Infinity, images: Infinity },
      vip_399k: { videos: Infinity, images: Infinity },
      master_499k: { videos: Infinity, images: Infinity },
      drama_500k: { videos: Infinity, images: Infinity },
      master_899k: { videos: Infinity, images: Infinity },
      ultra_999k: { videos: Infinity, images: Infinity }
    };

    const isExpired = !currentUserIsAdmin && userTier !== 'free' && userExpiryDate && userExpiryDate < Date.now();

    // Hết hạn gói → mở bảng giá ngay, không cho bỏ qua
    if (isExpired) {
      setPricingModalFromExpiry(true);
      setShowPricingModal(true);
      return;
    }

    const activeUserTier = currentUserIsAdmin ? 'ultra_999k' : (isExpired ? 'free' : userTier);
    const currentLimits = limits[activeUserTier] || limits.free;
    const usage = getTodayUsage();

    if (activeUserTier === 'free' && !currentUserIsAdmin) {
      setLimitError({ type: activeTab === 'video' ? 'video' : 'image', limit: 0, current: 0, isAllTime: true });
      return;
    }

    if (activeTab === 'video') {
      if (usage.videos >= currentLimits.videos) {
        setLimitError({ type: 'video', limit: currentLimits.videos, current: usage.videos });
        return;
      }
      if (videoDuration > maxAllowedVideoDuration) {
        const reqPkg = videoDuration <= 16 ? 'Gói Premium 199k/tháng' : 'Gói Pro 299k/tháng';
        const msg = `Video dài ${videoDuration}s yêu cầu từ ${reqPkg} trở lên (gói hiện tại tối đa ${maxAllowedVideoDuration}s).`;
        showAccessDeniedToast(msg);
        setPricingModalBanner(msg);
        setShowPricingModal(true);
        return;
      }
    }

    if (activeTab === 'image') {
      if (usage.images >= currentLimits.images) {
        setLimitError({ type: 'image', limit: currentLimits.images, current: usage.images });
        return;
      }
    }
    
    if (activeComposerToolId === 'reverse-video' && !hasPrompt199kAccess) {
      showAccessDeniedToast('Tính năng Tạo Prompt & Video thành Prompt dành cho Gói Premium 199k/tháng trở lên!');
      setPricingModalBanner('Đăng ký hoặc nâng cấp từ Gói Premium 199k/tháng trở lên để mở khóa Tạo Prompt & Video thành Prompt!');
      setShowPricingModal(true);
      return;
    }
    if (activeComposerToolId !== 'text-to-video' && activeComposerToolId !== 'reverse-video' && !(activeComposerToolId === 'mother-in-law' && hasMotherInLawAccess) && !hasFullToolAccess) {
      const msg =
        activeComposerToolId === 'mother-in-law' && dramaTrialStatus.trialUsed
          ? 'Bạn đã sử dụng hết 1/1 lượt dùng thử Mẹ chồng nàng dâu! Đăng ký gói 499k/1 tháng để tạo không giới hạn.'
          : 'Gói của bạn không có quyền truy cập! Đăng ký gói 499k/1 tháng để được mở hết quyền.';
      showAccessDeniedToast(msg);
      setPricingModalBanner(msg);
      setShowPricingModal(true);
      return;
    }

    setIsSubmitting(true);
    const rawTrimmedPrompt = prompt.trim();
    const prefix = activeComposerTool?.promptPrefix || '';
    const currentPrompt = prefix && !rawTrimmedPrompt.startsWith(prefix.trim())
      ? `${prefix}${rawTrimmedPrompt}`
      : rawTrimmedPrompt;
    try {
      let startFrameUrl = startLibraryUrl || (startUploadState && startUploadState.url) || null;
      let endFrameUrl = endLibraryUrl || (endUploadState && endUploadState.url) || null;
      let referenceImagesUrls = [];

      console.log("Submitting task. ActiveTab:", activeTab);

      // 1. Upload/await start file locally (video tab)
      if (startFile && activeTab === 'video') {
        if (!startFrameUrl) {
          if (startUploadPromiseRef.current) {
            startFrameUrl = await startUploadPromiseRef.current;
          }
          if (!startFrameUrl) {
            const paths = await uploadFilesLocally([startFile]);
            startFrameUrl = paths[0] || null;
          }
        }
      }

      // 2. Upload/await end file locally (video tab)
      if (endFile && activeTab === 'video') {
        if (!endFrameUrl) {
          if (endUploadPromiseRef.current) {
            endFrameUrl = await endUploadPromiseRef.current;
          }
          if (!endFrameUrl) {
            const paths = await uploadFilesLocally([endFile]);
            endFrameUrl = paths[0] || null;
          }
        }
      }

      // 3. Upload/await reference images locally (image tab)
      referenceImagesUrls = [...selectedRefUrls];
      if (refFiles.length > 0 && activeTab === 'image') {
        for (let i = 0; i < refFiles.length; i++) {
          const file = refFiles[i];
          let url = refUploadStates[i] && refUploadStates[i].url ? refUploadStates[i].url : null;
          if (!url) {
            const p = refUploadPromisesRef.current.get(file);
            if (p) url = await p;
            if (!url) {
              const paths = await uploadFilesLocally([file]);
              url = paths[0] || null;
            }
          }
          if (url) referenceImagesUrls.push(url);
        }
      }

      console.log("Writing task to Supabase tasks...");
      const taskId = `task_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const { error: insErr } = await supabase.from('tasks').insert({
        id: taskId,
        user_id: user.uid,
        user_email: user.email || 'guest@meo3.cloud',
        prompt: currentPrompt.trim(),
        type: activeTab,
        status: 'pending',
        media_url: null,
        error: null,
        model: activeTab === 'video' ? 'veo_3_1_lite' : 'imagen_4',
        aspect_ratio: aspectRatio,
        duration_seconds: activeTab === 'video' ? videoDuration : null,
        start_image: startFrameUrl,
        end_image: endFrameUrl,
        reference_images: referenceImagesUrls,
        created_at: Date.now(),
        app: 'meo3'
      });
      if (insErr) throw insErr;
      console.log("Task successfully written to Supabase! Doc ID:", taskId);
      if (activeUserTier === 'free') {
        if (activeTab === 'video') {
          setUserTrialVideoUsed(true);
        } else if (activeTab === 'image') {
          setUserTrialImageUsed(true);
        }
      }
      trackTikTokEvent(activeTab === 'video' ? 'generate_video' : 'generate_image', { prompt: currentPrompt.trim() });

      // Clear form (keep start/end frames so user can send again)
      setPrompt('');
      setRefFiles([]);
      setRefUploadStates([]);
      refUploadPromisesRef.current = new Map();
      setSelectedRefUrls([]);
    } catch (error) {
      console.error("Error adding task: ", error);
      alert("Rất tiếc, hệ thống gặp một chút sự cố khi gửi yêu cầu tạo: " + error.message + ". Cậu thử lại sau giây lát nhé! 🥺");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (loading) {
    return <div className="container" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh', color: 'var(--text-secondary)' }}>Đang tải...</div>;
  }

  if (!user) {
    return (
      <div style={{ 
        position: 'fixed', 
        top: 0, 
        left: 0, 
        right: 0, 
        bottom: 0, 
        background: '#09090b', 
        display: 'flex', 
        flexDirection: 'column', 
        alignItems: 'center', 
        justifyContent: 'center', 
        overflow: 'hidden',
        zIndex: 99999
      }}>
        {/* Background Ambient Glows */}
        <div className="login-bg-glow-1" />
        <div className="login-bg-glow-2" />

        {/* Login Card */}
        <div style={{
          position: 'relative',
          zIndex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          width: '90%',
          maxWidth: '460px',
          padding: '48px 32px',
          background: 'rgba(255, 255, 255, 0.02)',
          backdropFilter: 'blur(20px)',
          border: '1px solid rgba(255, 255, 255, 0.06)',
          borderRadius: '32px',
          boxShadow: '0 20px 50px rgba(0, 0, 0, 0.5)',
          textAlign: 'center'
        }}>
          {/* Pulsing Glowing Logo Container */}
          <div className="login-logo-container" style={{ 
            background: '#020204', 
            padding: '16px', 
            borderRadius: '24px', 
            border: '1px solid rgba(255,255,255,0.08)',
            marginBottom: '24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}>
            <img src="/logo.png" alt="meo3 logo" style={{ width: '80px', height: '80px', objectFit: 'contain' }} />
          </div>

          {/* Premium Title */}
          <h1 className="logo-text" style={{ 
            fontSize: 'clamp(2.5rem, 8vw, 3.2rem)', 
            marginBottom: '12px', 
            background: 'linear-gradient(135deg, #60a5fa 0%, #a78bfa 50%, #f472b6 100%)', 
            WebkitBackgroundClip: 'text', 
            WebkitTextFillColor: 'transparent', 
            fontWeight: '900',
            letterSpacing: '-0.02em',
            textShadow: '0 0 40px rgba(139, 92, 246, 0.2)'
          }}>
            meo3
          </h1>

          {/* Subtitle */}
          <p style={{ 
            color: 'var(--text-secondary)', 
            marginBottom: '40px', 
            fontSize: '1rem', 
            lineHeight: '1.6',
            maxWidth: '320px',
            fontWeight: '500'
          }}>
            Tạo ảnh và video AI chuyên nghiệp với nền tảng Cloud mạnh mẽ.
          </p>

          {/* In-app Browser warning for TikTok/Facebook ads */}
          {/FBAN|FBAV|Instagram|TikTok|Messenger|Line|Zalo/i.test(navigator.userAgent || navigator.vendor || window.opera) && (
            <div style={{
              background: 'rgba(245, 158, 11, 0.08)',
              border: '1px solid rgba(245, 158, 11, 0.3)',
              borderRadius: '16px',
              padding: '16px',
              marginBottom: '24px',
              textAlign: 'left',
              color: '#fde047',
              fontSize: '0.85rem',
              lineHeight: '1.5',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 'bold', color: '#fbbf24' }}>
                <span>⚠️ LƯU Ý KHI CHẠY TRÊN TIKTOK / FACEBOOK:</span>
              </div>
              <p style={{ margin: 0 }}>
                Trình duyệt mặc định của TikTok/Facebook bị Google chặn không cho đăng nhập Google.
              </p>
              <p style={{ margin: 0, fontWeight: 'bold', color: '#fff' }}>
                👉 Để đăng nhập và thanh toán thành công, vui lòng bấm vào nút ba chấm (...) ở góc trên cùng bên phải và chọn "Mở bằng trình duyệt" (hoặc "Open in Safari / Chrome") nhé!
              </p>
            </div>
          )}

          {/* Premium Google Button */}
          <button className="google-btn-premium" onClick={handleLogin} style={{ width: '100%', justifyContent: 'center' }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
              <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
              <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22c-.87-2.6-2.86-4.53-5.84-4.53z" fill="#FBBC05"/>
              <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" fill="#EA4335"/>
            </svg>
            <span>Đăng nhập bằng Google</span>
          </button>

        </div>
      </div>
    );
  }

  const getSubView = () => {
    if (isAdminView) {
      return renderAdminView();
    }
    if (isAutoToolView) {
      if (userProfileLoaded && currentUserIsAdmin) return renderAutoToolView();
      return <div className="container" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh', color: 'var(--text-secondary)' }}>Đang xác thực quyền quản trị...</div>;
    }
    if (isTryOnView) {
      return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '32px', maxWidth: '1400px', margin: '0 auto' }}>
          <div style={{ flex: '1 1 0', minWidth: 0 }}>
            {renderTryOnView()}
          </div>
          <div className="tryon-ba-panel" style={{ display: 'none', flex: `0 0 ${tryonToolType === 'tryon' ? '540px' : '450px'}`, position: 'sticky', top: '40px', paddingTop: '40px' }}>
            <BeforeAfterPanel toolType={tryonToolType} />
          </div>
        </div>
      );
    }
    if (isToolsView) {
      return renderToolsView();
    }
    if (isAudioView) {
      return renderAudioView();
    }
    if (isDramaView) {
      return renderDramaView();
    }
    if (isMergeVideoView) {
      return renderMergeVideoView();
    }
    return null;
  };

  const subView = getSubView();
  if (subView) {
    return (
      <>
        {subView}
        {renderFloatingToolsButton()}
      </>
    );
  }

  const RATIOS = [
    { value: '16:9', label: '16:9', width: 14, height: 8 },
    { value: '4:3', label: '4:3', width: 14, height: 10.5 },
    { value: '1:1', label: '1:1', width: 14, height: 14 },
    { value: '3:4', label: '3:4', width: 10.5, height: 14 },
    { value: '9:16', label: '9:16', width: 8, height: 14 },
  ];

  return (
    <div className="container">
      {/* Hidden File Inputs */}
      <input 
        type="file" 
        ref={startInputRef} 
        style={{ display: 'none' }} 
        accept="image/*" 
        onChange={(e) => {
          handleStartFileSelect(e.target.files[0] || null);
          e.target.value = '';
        }}
      />
      <input 
        type="file" 
        ref={endInputRef} 
        style={{ display: 'none' }} 
        accept="image/*" 
        onChange={(e) => {
          handleEndFileSelect(e.target.files[0] || null);
          e.target.value = '';
        }}
      />
      <input 
        type="file" 
        ref={refInputRef} 
        style={{ display: 'none' }} 
        multiple 
        accept="image/*" 
        onChange={(e) => {
          addRefFiles(Array.from(e.target.files));
          e.target.value = '';
        }}
      />

      {/* Top Header Bar */}
      <header className="header-container">
        <div className="logo-container" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <img src="/logo.png" alt="meo3 logo" className="logo-image" />
          <span className="logo-text">meo3</span>
          <span style={{ fontSize: '0.65rem', background: 'rgba(236,72,153,0.18)', color: '#f472b6', border: '1px solid rgba(236,72,153,0.35)', padding: '2px 7px', borderRadius: '6px', fontWeight: 'bold' }}>v2.6</span>
        </div>
        
        <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
          {/* Dynamic Subscription Badge & Upgrade Button */}
          <div 
            onClick={() => {
              setPricingModalBanner(null);
              setShowPricingModal(true);
            }}
            style={{ 
              cursor: 'pointer', 
              userSelect: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: '8px'
            }}
            title="Bấm để nâng cấp / thay đổi gói"
          >
            {userTier === 'ultra_999k' && (
              <span style={{ fontSize: '0.68rem', padding: '4px 8px', background: 'linear-gradient(135deg, #f97316 0%, #ef4444 100%)', color: '#fff', borderRadius: '6px', fontWeight: 'bold', boxShadow: '0 0 12px rgba(249, 115, 22, 0.45)' }}>⚡ Ultra 5x</span>
            )}
            {userTier === 'master_499k' && (
              <span style={{ fontSize: '0.68rem', padding: '4px 8px', background: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)', color: '#fff', borderRadius: '6px', fontWeight: 'bold', boxShadow: '0 0 10px rgba(236, 72, 153, 0.35)' }}>VIP Full Quyền</span>
            )}
            {userTier === 'premium_169k' && (
              <span style={{ fontSize: '0.68rem', padding: '4px 8px', background: 'linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%)', color: '#16161a', borderRadius: '6px', fontWeight: 'bold', boxShadow: '0 0 10px rgba(251, 191, 36, 0.3)' }}>Premium</span>
            )}
            
            {/* Highly visible pop-out upgrade button if not Ultra 5x */}
            {userTier !== 'ultra_999k' && (
              <button 
                type="button"
                style={{
                  background: 'linear-gradient(135deg, #3b82f6 0%, #8b5cf6 100%)',
                  border: 'none',
                  borderRadius: '8px',
                  color: '#fff',
                  padding: '5px 12px',
                  fontSize: '0.72rem',
                  fontWeight: 'bold',
                  cursor: 'pointer',
                  boxShadow: '0 0 12px rgba(139, 92, 246, 0.4)',
                  transition: 'transform 0.2s, box-shadow 0.2s',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                  animation: 'pulse 2s infinite'
                }}
                onMouseOver={(e) => {
                  e.currentTarget.style.transform = 'scale(1.05)';
                  e.currentTarget.style.boxShadow = '0 0 18px rgba(139, 92, 246, 0.6)';
                }}
                onMouseOut={(e) => {
                  e.currentTarget.style.transform = 'scale(1)';
                  e.currentTarget.style.boxShadow = '0 0 12px rgba(139, 92, 246, 0.4)';
                }}
              >
                <span style={{ display: 'inline-block', transform: 'scale(1.1)' }}>⚡</span> Nâng cấp
              </button>
            )}
          </div>

          {/* AI Tools Button in Header */}
          <button
            type="button"
            onClick={() => {
              window.location.hash = '#tools';
              setIsToolsView(true);
            }}
            title="Danh sách công cụ AI"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              padding: '6px 14px',
              background: 'linear-gradient(135deg, #8b5cf6 0%, #ec4899 100%)',
              border: 'none',
              borderRadius: '20px',
              color: '#fff',
              cursor: 'pointer',
              transition: 'all 0.2s ease-in-out',
              boxShadow: '0 0 14px rgba(139, 92, 246, 0.4)',
              fontWeight: 'bold',
              height: '32px'
            }}
            onMouseOver={(e) => {
              e.currentTarget.style.transform = 'scale(1.05)';
              e.currentTarget.style.boxShadow = '0 0 20px rgba(236, 72, 153, 0.6)';
            }}
            onMouseOut={(e) => {
              e.currentTarget.style.transform = 'scale(1)';
              e.currentTarget.style.boxShadow = '0 0 14px rgba(139, 92, 246, 0.4)';
            }}
          >
            <LayoutGrid size={14} />
            <span className="header-tool-btn-text" style={{ fontSize: '0.78rem', fontWeight: '800', letterSpacing: '0.3px' }}></span>
          </button>
          {/* Avatar Dropdown Container */}
          <div style={{ position: 'relative' }} ref={userDropdownRef}>
            <div 
              className="avatar-circle" 
              onClick={() => setShowUserDropdown(prev => !prev)}
              style={{ cursor: 'pointer', userSelect: 'none' }}
              title={userExpiryDate ? `Tài khoản: ${user.email || ''}\nGói: ${userTier}\nHạn dùng: ${new Date(userExpiryDate).toLocaleDateString('vi-VN')}` : "Tài khoản"}
            >
              {user.photoURL ? (
                <img src={user.photoURL} alt="User Avatar" />
              ) : (
                <span>{(user.email || 'G')[0].toUpperCase()}</span>
              )}
            </div>

            {showUserDropdown && (
              <div style={{
                position: 'absolute',
                top: '32px',
                right: '0',
                background: 'rgba(20, 20, 25, 0.95)',
                backdropFilter: 'blur(12px)',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: '10px',
                padding: '6px',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                boxShadow: '0 8px 30px rgba(0,0,0,0.5)',
                zIndex: 1000,
                width: '210px'
              }}>
                <div style={{
                  fontSize: '0.75rem',
                  color: 'var(--text-secondary)',
                  padding: '6px 8px',
                  borderBottom: '1px solid rgba(255,255,255,0.05)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}>
                  {user.email || 'Khách dùng thử'}
                </div>

                {/* Card thông tin Gói & Hạn dùng */}
                <div style={{
                  padding: '8px 10px',
                  background: 'rgba(255,255,255,0.04)',
                  borderRadius: '6px',
                  border: '1px solid rgba(255,255,255,0.06)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  fontSize: '0.73rem'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Gói cước:</span>
                    <span style={{
                      fontWeight: '700',
                      color: userTier === 'ultra_999k' ? '#f97316' : userTier === 'master_499k' ? '#ef4444' : userTier === 'pro_299k' ? '#a855f7' : userTier === 'premium_169k' ? '#fbbf24' : userTier === 'basic_69k' ? '#3b82f6' : userTier === 'hocvien' ? '#10b981' : 'var(--text-secondary)'
                    }}>
                      {userTier === 'ultra_999k' ? '⚡ Ultra 5x' : userTier === 'master_499k' ? '🔥 Đặc Quyền' : userTier === 'pro_299k' ? '💎 VIP (Pro)' : userTier === 'premium_169k' ? '👑 Premium' : userTier === 'basic_69k' ? '⚡ Basic' : userTier === 'hocvien' ? '🎓 Học viên' : 'Chưa nâng cấp'}
                    </span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Hạn dùng:</span>
                    {userExpiryDate ? (
                      <span style={{
                        fontWeight: '700',
                        color: userExpiryDate < Date.now() ? '#ef4444' : '#10b981'
                      }}>
                        {new Date(userExpiryDate).toLocaleDateString('vi-VN')}
                        {userExpiryDate < Date.now() && <span style={{ fontSize: '0.65rem', marginLeft: '3px', color: '#ef4444' }}>(Hết hạn)</span>}
                      </span>
                    ) : (
                      <span style={{ color: userTier === 'free' ? 'var(--text-secondary)' : '#10b981', fontWeight: '600' }}>
                        {userTier === 'free' ? 'Cần nâng cấp' : 'Vĩnh viễn'}
                      </span>
                    )}
                  </div>
                </div>
                
                <button
                  type="button"
                  onClick={() => {
                    setShowUserDropdown(false);
                    setShowPricingModal(true);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    width: '100%',
                    padding: '8px 10px',
                    background: 'rgba(59,130,246,0.1)',
                    border: 'none',
                    borderRadius: '6px',
                    color: '#3b82f6',
                    fontSize: '0.75rem',
                    fontWeight: '600',
                    cursor: 'pointer',
                    textAlign: 'left',
                    marginTop: '4px'
                  }}
                >
                  Nâng cấp Gói dịch vụ
                </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShowUserDropdown(false);
                      window.location.hash = '#tryon';
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      width: '100%',
                      padding: '8px 10px',
                      background: 'linear-gradient(135deg, rgba(124, 58, 237, 0.25) 0%, rgba(59, 130, 246, 0.25) 100%)',
                      border: '1px solid rgba(139, 92, 246, 0.4)',
                      borderRadius: '6px',
                      color: '#a78bfa',
                      fontSize: '0.75rem',
                      fontWeight: '700',
                      cursor: 'pointer',
                      textAlign: 'left',
                      marginTop: '4px',
                      boxShadow: '0 0 10px rgba(139, 92, 246, 0.2)',
                      animation: 'pulse 2s infinite'
                    }}
                  >
                    <span style={{ fontSize: '10px' }}>🎓</span>
                    Tool cho học viên
                  </button>

                {currentUserIsAdmin && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setShowUserDropdown(false);
                        window.location.hash = '#autotool';
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        width: '100%',
                        padding: '8px 10px',
                        background: 'rgba(139,92,246,0.12)',
                        border: 'none',
                        borderRadius: '6px',
                        color: '#a78bfa',
                        fontSize: '0.75rem',
                        fontWeight: '600',
                        cursor: 'pointer',
                        textAlign: 'left',
                        marginTop: '4px'
                      }}
                    >
                      <Video size={12} />
                      AutoTool
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setShowUserDropdown(false);
                        window.location.hash = '#admin';
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        width: '100%',
                        padding: '8px 10px',
                        background: 'rgba(16,185,129,0.1)',
                        border: 'none',
                        borderRadius: '6px',
                        color: '#10b981',
                        fontSize: '0.75rem',
                        fontWeight: '600',
                        cursor: 'pointer',
                        textAlign: 'left',
                        marginTop: '4px'
                      }}
                    >
                      <ShieldCheck size={12} />
                      Trang quản trị (Admin)
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setShowUserDropdown(false);
                    handleLogout();
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    width: '100%',
                    padding: '8px 10px',
                    background: 'transparent',
                    border: 'none',
                    borderRadius: '6px',
                    color: '#ef4444',
                    fontSize: '0.78rem',
                    fontWeight: '600',
                    cursor: 'pointer',
                    textAlign: 'left',
                    transition: 'background 0.2s',
                    marginTop: '2px'
                  }}
                  onMouseOver={(e) => e.currentTarget.style.background = 'rgba(239,68,68,0.08)'}
                  onMouseOut={(e) => e.currentTarget.style.background = 'transparent'}
                >
                  <LogOut size={13} />
                  Đăng xuất
                </button>

                <div style={{
                  fontSize: '0.62rem',
                  color: 'rgba(255,255,255,0.28)',
                  textAlign: 'center',
                  padding: '4px 0 2px',
                  borderTop: '1px solid rgba(255,255,255,0.05)',
                  userSelect: 'none'
                }}>
                  {APP_VERSION}
                </div>
              </div>
            )}
          </div>


        </div>
      </header>

      {/* Retention Notice Banner */}
      <div style={{
        margin: '10px 10px 0 10px',
        padding: '8px 12px',
        borderRadius: '10px',
        background: 'rgba(239, 68, 68, 0.08)',
        border: '1px solid rgba(239, 68, 68, 0.15)',
        color: '#fca5a5',
        fontSize: '0.78rem',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
        overflow: 'hidden'
      }}>
        <AlertCircle size={14} style={{ color: '#ef4444', flexShrink: 0 }} />
        <marquee scrollamount="4" style={{ flex: 1, margin: 0, padding: 0 }}>
          <span style={{ fontWeight: '500' }}>
            <strong>Lưu ý quan trọng:</strong> Tất cả ảnh và video chỉ được lưu trữ trên hệ thống trong vòng <strong>24 giờ (1 ngày)</strong>. Vui lòng tải tác phẩm của bạn về thiết bị trước khi bị xóa tự động.
          </span>
        </marquee>
      </div>

      {/* Main Workspace (Full Width Gallery) */}
      <main className="gallery-layout">
        <div className="gallery-grid">
          
          {/* Active Tasks Feed (Generating or Failed Placeholders inside the Grid) */}
          {tasks.filter(t => t.status !== 'completed').map(task => {
            const ratioClass = `ratio-${(task.aspectRatio || '16:9').replace(':', '-')}`;
            return (
              <div key={task.id} className={`gallery-item ${task.type} ${ratioClass}`} style={{ borderStyle: task.status === 'failed' ? 'solid' : 'dashed', borderColor: task.status === 'failed' ? '#ef4444' : 'rgba(255, 255, 255, 0.15)', background: '#121215' }}>
                <div style={{ padding: '20px', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', textAlign: 'center', gap: '12px' }}>
                  {task.status === 'failed' ? (
                    <>
                      <X size={32} color="#ef4444" />
                      <div style={{ fontSize: '0.8rem', color: '#ef4444', fontWeight: 'bold' }}>Tạo thất bại</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', maxHeight: '60px', overflowY: 'auto' }}>
                        {getTaskErrorText(task)}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'center' }}>
                        <button onClick={() => handleDeleteTask(task.id)} className="tab-btn" style={{ fontSize: '0.7rem', padding: '4px 10px', background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', borderRadius: '6px' }}>
                          Xóa
                        </button>
                        {canRetryTask(task) && (
                          <button
                            onClick={() => handleRetryTask(task.id)}
                            disabled={retryingTaskId === task.id}
                            className="tab-btn"
                            style={{ fontSize: '0.7rem', padding: '5px 10px', background: 'rgba(59,130,246,0.12)', color: '#60a5fa', borderRadius: '6px', display: 'flex', alignItems: 'center', gap: '5px', cursor: retryingTaskId === task.id ? 'wait' : 'pointer' }}
                          >
                            {retryingTaskId === task.id ? <Loader size={12} className="spin" /> : <RotateCcw size={12} />}
                            {retryingTaskId === task.id ? 'Đang thử...' : `Thử lại (${Number(task.retryCount) || 0}/${TASK_RETRY_LIMIT})`}
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="spinner" />
                      <div style={{ fontSize: '0.82rem', color: 'var(--text-primary)', fontWeight: '600', padding: '0 8px' }}>
                        {task.status === 'processing'
                          ? (task.error || (Number(task.durationSeconds) > 8 ? `Đang tạo video ${task.durationSeconds}s...` : 'Đang xử lý...'))
                          : (Number(task.durationSeconds) > 8 ? `Đang chờ (${task.durationSeconds}s)...` : 'Đang chờ...')}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontStyle: 'italic', maxWidth: '90%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        "{task.prompt}"
                      </div>
                      <button
                        onClick={() => handleDeleteTask(task.id)}
                        className="tab-btn"
                        style={{ fontSize: '0.7rem', padding: '4px 10px', background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', borderRadius: '6px', marginTop: '4px', cursor: 'pointer' }}
                        title="Hủy task này"
                      >
                        🗑️ Hủy / Xóa
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {/* Completed Media Grid */}
          {tasks.filter(t => t.status === 'completed' && t.mediaUrl).map(task => {
            const ratioClass = `ratio-${(task.aspectRatio || '16:9').replace(':', '-')}`;
            return (
              <div key={task.id} className={`gallery-item ${task.type} ${ratioClass}`}>
                {task.type === 'video' ? (
                  <>
                    <video 
                      src={task.mediaUrl} 
                      loop 
                      muted 
                      playsInline
                      onMouseEnter={(e) => {
                        e.currentTarget.muted = false;
                        e.currentTarget.play().catch(() => {});
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.pause();
                        e.currentTarget.currentTime = 0;
                        e.currentTarget.muted = true;
                      }}
                      onClick={() => setActiveLightboxMedia({ type: 'video', mediaUrl: task.mediaUrl, prompt: task.prompt })}
                      style={{ cursor: 'zoom-in' }}
                    />
                    <div className="video-play-overlay" onClick={() => setActiveLightboxMedia({ type: 'video', mediaUrl: task.mediaUrl, prompt: task.prompt })} style={{ cursor: 'zoom-in' }}>
                      <Play size={16} fill="currentColor" style={{ marginLeft: '2px' }} />
                    </div>
                    {Number(task.durationSeconds) > 8 && (
                      <div style={{ position: 'absolute', top: '8px', left: '8px', padding: '2px 7px', borderRadius: '999px', background: 'rgba(15, 23, 42, 0.78)', border: '1px solid rgba(56, 189, 248, 0.35)', color: '#e0f2fe', fontSize: '0.68rem', fontWeight: '700', display: 'inline-flex', alignItems: 'center', gap: '3px', pointerEvents: 'none', backdropFilter: 'blur(6px)' }}>
                        <Clock size={10} />
                        {task.durationSeconds}s
                      </div>
                    )}
                  </>
                ) : (
                  <img 
                    src={task.mediaUrl} 
                    alt={task.prompt} 
                    loading="lazy" 
                    onClick={() => setActiveLightboxMedia({ type: 'image', mediaUrl: task.mediaUrl, prompt: task.prompt })}
                    style={{ cursor: 'zoom-in' }}
                  />
                )}
                
                {/* Floating Actions in Top-Right Corner */}
                <div className="item-actions-overlay">
                  {/* Add to prompt / start-end frame (Only for Image) */}
                  {task.type === 'image' && (
                    <button 
                      type="button"
                      onClick={() => {
                        if (isTryOnView) {
                          // If in tryon view, set as model image
                          setTryonPersonFile(null); // URL support would need setTryonPersonUrl but we only have File, so we can alert or skip.
                          alert("Cậu hãy tải ảnh trực tiếp từ máy/điện thoại lên để sử dụng công cụ AI nhé! 😉");
                        } else if (activeTab === 'video') {
                          if (!startFile && !startLibraryUrl) {
                            setStartLibraryUrl(task.mediaUrl);
                            setStartFile(null);
                          } else if (!endFile && !endLibraryUrl) {
                            setEndLibraryUrl(task.mediaUrl);
                            setEndFile(null);
                          } else {
                            setStartLibraryUrl(task.mediaUrl);
                            setStartFile(null);
                          }
                        } else {
                          setSelectedRefUrls(prev => {
                            if (prev.includes(task.mediaUrl)) return prev;
                            return [...prev, task.mediaUrl];
                          });
                        }
                      }}
                      className="action-circle-btn" 
                      data-tooltip={activeTab === 'video' ? "Sử dụng làm Start/End frame" : "Thêm vào ảnh tham khảo"}
                    >
                      <Plus size={14} />
                    </button>
                  )}

                  {/* Download */}
                  <button 
                    type="button"
                    onClick={() => handleDownload(task.mediaUrl, `${task.type}_${task.id}${task.type === 'video' ? '.mp4' : '.jpg'}`)}
                    className="action-circle-btn" 
                    data-tooltip="Tải về máy"
                  >
                    <Download size={14} />
                  </button>

                  {/* Delete */}
                  <button 
                    type="button"
                    onClick={() => handleDeleteTask(task.id)} 
                    className="action-circle-btn delete" 
                    data-tooltip="Xóa tác phẩm"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>

                {/* Prompt Info Overlay at the bottom */}
                <div className="item-info-overlay">
                  <div className="item-prompt" title={task.prompt} style={{ fontSize: '0.75rem', fontWeight: '500' }}>{task.prompt}</div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Empty State (outside masonry grid so it centers full-width) */}
        {tasks.length === 0 && (
          <div style={{ 
            display: 'flex', 
            flexDirection: 'column', 
            alignItems: 'center', 
            justifyContent: 'center', 
            width: '100%', 
            minHeight: '50vh', 
            padding: '40px 20px', 
            textAlign: 'center', 
            color: 'var(--text-secondary)' 
          }}>
            <ImageIcon size={48} style={{ opacity: 0.2, marginBottom: '16px' }} />
            <h3 style={{ margin: 0, fontSize: '1.25rem', color: '#fff' }}>Thư viện trống</h3>
            <p style={{ fontSize: '0.9rem', marginTop: '8px', opacity: 0.7 }}>Hãy nhập prompt ở dưới để tạo tác phẩm đầu tiên của bạn!</p>
            <button
              type="button"
              onClick={() =>
                setActiveLightboxMedia({
                  type: 'video',
                  mediaUrl: 'https://pub-88325969c41441838f0c94b9c1128072.r2.dev/assets/aquaai_huong_dan_video_tu_prompt_v2.mp4',
                  prompt: 'Hướng dẫn chi tiết cách tạo Video & Ảnh AI từ câu lệnh (Prompt)',
                })
              }
              style={{
                marginTop: '20px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                borderRadius: '999px',
                background: 'linear-gradient(135deg, rgba(6, 182, 212, 0.22) 0%, rgba(59, 130, 246, 0.22) 100%)',
                border: '1px solid rgba(34, 211, 238, 0.5)',
                padding: '10px 20px',
                fontSize: '0.88rem',
                fontWeight: 700,
                color: '#a5f3fc',
                boxShadow: '0 0 20px rgba(34, 211, 238, 0.22)',
                cursor: 'pointer',
              }}
            >
              <Play size={16} fill="currentColor" style={{ color: '#67e8f9' }} />
              <span>Xem hướng dẫn cách làm</span>
            </button>
          </div>
        )}
      </main>

      {/* Toast Notification */}
      {toastMessage && (
        <div
          style={{
            position: 'fixed',
            top: '20px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 100020,
            background: 'linear-gradient(135deg, rgba(239,68,68,0.95) 0%, rgba(190,24,93,0.95) 100%)',
            color: '#fff',
            padding: '10px 18px',
            borderRadius: '999px',
            fontSize: '0.82rem',
            fontWeight: 700,
            boxShadow: '0 10px 30px rgba(239,68,68,0.45)',
            border: '1px solid rgba(255,255,255,0.2)',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            maxWidth: '92vw',
            textAlign: 'center',
          }}
        >
          <span>🔒</span>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Floating Bottom Controls Wrapper */}
      <div className="bottom-controls-wrapper" ref={bottomControlsRef}>
        
        {/* Input Bar Pill */}
        <form 
          onSubmit={handleSubmit} 
          className="prompt-pill-bar"
          style={{ 
            flexDirection: 'column', 
            alignItems: 'stretch', 
            borderRadius: '20px', 
            padding: '10px 12px', 
            gap: '6px' 
          }}
        >
          {/* Row 0: Horizontal Scrollable Tool Selector (Vuốt ngang chọn công cụ ngay trên thanh nhập) */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '5px',
              borderBottom: '1px solid rgba(255, 255, 255, 0.05)',
              paddingBottom: '7px',
              marginBottom: '2px',
            }}
          >
            <div
              style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
              }}
            >
              {canScrollToolsLeft && (
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    bottom: 0,
                    zIndex: 3,
                    display: 'flex',
                    alignItems: 'center',
                    paddingRight: '10px',
                    background: 'linear-gradient(270deg, rgba(30, 30, 36, 0) 0%, rgba(30, 30, 36, 0.92) 38%, #1e1e24 100%)',
                    pointerEvents: 'none',
                  }}
                >
                  <button
                    type="button"
                    aria-label="Cuộn sang trái"
                    onClick={() => {
                      if (!composerToolsScrollRef.current) return;
                      composerToolsScrollRef.current.scrollBy({ left: -210, behavior: 'smooth' });
                    }}
                    style={{
                      pointerEvents: 'auto',
                      width: '26px',
                      height: '26px',
                      borderRadius: '999px',
                      border: '1px solid rgba(56, 189, 248, 0.35)',
                      background: 'linear-gradient(135deg, rgba(30, 41, 59, 0.95) 0%, rgba(15, 23, 42, 0.95) 100%)',
                      color: '#7dd3fc',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      boxShadow: '0 2px 8px rgba(0, 0, 0, 0.45), 0 0 8px rgba(56, 189, 248, 0.14)',
                      transition: 'all 0.18s ease',
                      flexShrink: 0,
                    }}
                  >
                    <ChevronLeft size={14} strokeWidth={2.4} />
                  </button>
                </div>
              )}

              <div
                ref={composerToolsScrollRef}
                onScroll={updateComposerToolsScroll}
                onWheel={(e) => {
                  if (composerToolsScrollRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    composerToolsScrollRef.current.scrollLeft += e.deltaY;
                  }
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  overflowX: 'auto',
                  scrollbarWidth: 'none',
                  msOverflowStyle: 'none',
                  WebkitOverflowScrolling: 'touch',
                  paddingBottom: '1px',
                  paddingLeft: canScrollToolsLeft ? '32px' : '0px',
                  paddingRight: '36px',
                  transition: 'padding-left 0.15s ease',
                }}
              >
                {MEO_COMPOSER_TOOLS.filter((tool) => tool.id !== 'reverse-video').map((tool) => {
                  const isSelected = activeComposerToolId === tool.id;
                  const isLockedTool =
                    tool.id === 'text-to-video'
                      ? false
                      : tool.id === 'reverse-video'
                      ? !hasPrompt199kAccess
                      : tool.id === 'mother-in-law'
                      ? !hasMotherInLawAccess
                      : !hasFullToolAccess;
                  const ToolIcon = tool.icon;
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      onClick={(e) => {
                        setShowAddMenu(false);
                        setActiveComposerToolId(tool.id);
                        e.currentTarget.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '4px 11px 4px 5px',
                        borderRadius: '999px',
                        fontSize: '0.76rem',
                        fontWeight: isSelected ? 700 : 600,
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                        cursor: 'pointer',
                        transition: 'all 0.18s ease',
                        background: isSelected
                          ? 'linear-gradient(135deg, rgba(59, 130, 246, 0.25) 0%, rgba(6, 182, 212, 0.22) 100%)'
                          : 'rgba(255, 255, 255, 0.035)',
                        border: isSelected
                          ? '1px solid rgba(56, 189, 248, 0.55)'
                          : '1px solid rgba(255, 255, 255, 0.075)',
                        color: isSelected ? '#e0f2fe' : '#cbd5e1',
                        boxShadow: isSelected ? '0 2px 12px rgba(56, 189, 248, 0.2)' : 'none',
                      }}
                    >
                      <span
                        style={{
                          width: '21px',
                          height: '21px',
                          borderRadius: '999px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: isSelected ? 'rgba(56, 189, 248, 0.24)' : tool.accentBg,
                          border: `1px solid ${isSelected ? 'rgba(125, 211, 252, 0.5)' : tool.accentBorder}`,
                          color: isSelected ? '#7dd3fc' : tool.accent,
                          boxShadow: isSelected ? '0 0 8px rgba(56, 189, 248, 0.28)' : 'none',
                          flexShrink: 0,
                        }}
                      >
                        <ToolIcon size={12} strokeWidth={2.2} />
                      </span>
                      <span>{tool.label}</span>
                      {tool.id === 'mother-in-law' && (
                        <span
                          style={{
                            fontSize: '0.58rem',
                            fontWeight: 800,
                            letterSpacing: '0.03em',
                            color: '#fff',
                            background: canUseDramaTrial
                              ? 'linear-gradient(135deg, #10b981 0%, #06b6d4 100%)'
                              : 'linear-gradient(135deg, #f43f5e 0%, #f59e0b 100%)',
                            padding: '1px 6px',
                            borderRadius: '999px',
                            boxShadow: canUseDramaTrial
                              ? '0 0 8px rgba(16, 185, 129, 0.45)'
                              : '0 0 8px rgba(244, 63, 94, 0.45)',
                            lineHeight: 1.35,
                            marginLeft: '1px',
                          }}
                        >
                          {canUseDramaTrial ? 'THỬ 1 LẦN' : 'MỚI'}
                        </span>
                      )}
                      {isLockedTool && (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: '#a78bfa',
                            opacity: 0.9,
                            marginLeft: '1px',
                          }}
                        >
                          <Lock size={11} strokeWidth={2.3} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Nút sang phải cố định ở cuối bên phải để biểu thị còn công cụ phía sau */}
              <div
                style={{
                  position: 'absolute',
                  right: 0,
                  top: 0,
                  bottom: 0,
                  zIndex: 3,
                  display: 'flex',
                  alignItems: 'center',
                  paddingLeft: '12px',
                  background: 'linear-gradient(90deg, rgba(30, 30, 36, 0) 0%, rgba(30, 30, 36, 0.92) 38%, #1e1e24 100%)',
                  pointerEvents: 'none',
                }}
              >
                <button
                  type="button"
                  title={canScrollToolsRight ? 'Xem thêm công cụ bên phải' : 'Quay lại đầu danh sách'}
                  aria-label="Cuộn sang phải"
                  onClick={() => {
                    const el = composerToolsScrollRef.current;
                    if (!el) return;
                    if (el.scrollLeft + el.clientWidth < el.scrollWidth - 6) {
                      el.scrollBy({ left: 210, behavior: 'smooth' });
                    } else {
                      el.scrollTo({ left: 0, behavior: 'smooth' });
                    }
                  }}
                  style={{
                    pointerEvents: 'auto',
                    width: '26px',
                    height: '26px',
                    borderRadius: '999px',
                    border: canScrollToolsRight
                      ? '1px solid rgba(56, 189, 248, 0.48)'
                      : '1px solid rgba(255, 255, 255, 0.14)',
                    background: canScrollToolsRight
                      ? 'linear-gradient(135deg, rgba(56, 189, 248, 0.24) 0%, rgba(59, 130, 246, 0.2) 100%)'
                      : 'rgba(255, 255, 255, 0.06)',
                    color: canScrollToolsRight ? '#7dd3fc' : '#94a3b8',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    boxShadow: canScrollToolsRight
                      ? '0 2px 10px rgba(0, 0, 0, 0.45), 0 0 10px rgba(56, 189, 248, 0.22)'
                      : '0 2px 6px rgba(0, 0, 0, 0.35)',
                    transition: 'all 0.18s ease',
                    flexShrink: 0,
                  }}
                >
                  <ChevronRight size={14} strokeWidth={2.5} />
                </button>
              </div>
            </div>
          </div>

          {/* Nếu Tạo Prompt / Video thành Prompt đang khóa (!hasPrompt199kAccess) -> Hiện thông báo mở khóa ngay trong Composer (giống aquaai.vn) */}
          {activeComposerToolId === 'reverse-video' && !hasPrompt199kAccess ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
                padding: '6px 4px 2px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  color: '#fde68a',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  lineHeight: 1.35,
                  flex: 1,
                  minWidth: '190px',
                }}
              >
                <Lock size={15} style={{ color: '#fbbf24', flexShrink: 0 }} />
                <span>Tính năng Tạo Prompt &amp; Video thành Prompt mở khóa từ Gói Premium 199k/tháng trở lên.</span>
              </div>
              <button
                type="button"
                onClick={() => handleSelectTierForPay('premium_169k')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  padding: '8px 16px',
                  borderRadius: '12px',
                  border: '1px solid rgba(251, 191, 36, 0.5)',
                  background: 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)',
                  color: '#fff',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  boxShadow: '0 4px 14px rgba(245, 158, 11, 0.35)',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                ⚡ Nạp gói từ 199k
              </button>
            </div>
          ) : activeComposerToolId !== 'text-to-video' && activeComposerToolId !== 'reverse-video' && !(activeComposerToolId === 'mother-in-law' && hasMotherInLawAccess) && !hasFullToolAccess ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
                padding: '6px 4px 2px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  color: '#fde68a',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  lineHeight: 1.35,
                  flex: 1,
                  minWidth: '190px',
                }}
              >
                <Lock size={15} style={{ color: '#fbbf24', flexShrink: 0 }} />
                <span>
                  {activeComposerToolId === 'mother-in-law'
                    ? !user?.uid
                      ? 'Đăng nhập để nhận ngay 1 lượt dùng thử miễn phí Mẹ chồng nàng dâu (không cần nạp gói)!'
                      : dramaTrialStatus.trialUsed
                      ? 'Bạn đã dùng hết 1/1 lượt dùng thử Mẹ chồng nàng dâu. Cần nạp gói VIP 499k để tạo không giới hạn.'
                      : 'Gói hiện tại không hỗ trợ tính năng này. Cần nạp gói VIP 499k để mở khóa.'
                    : 'Gói hiện tại không hỗ trợ tính năng này. Cần nạp gói VIP 499k để mở khóa.'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleSelectTierForPay('master_499k')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  padding: '8px 16px',
                  borderRadius: '12px',
                  border: '1px solid rgba(251, 191, 36, 0.5)',
                  background: 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)',
                  color: '#fff',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  boxShadow: '0 4px 14px rgba(245, 158, 11, 0.35)',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                ⚡ Nạp gói VIP 499k
              </button>
            </div>
          ) : activeComposerToolId === 'reverse-video' ? (
            /* Luồng Tạo Prompt AI: 2 chế độ (Trò chuyện AI & Bóc tách Video mẫu) */
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                padding: '4px 2px 2px',
              }}
            >
              {/* Segmented Control chuyển đổi 2 chế độ */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  flexWrap: 'wrap',
                  paddingBottom: '2px',
                }}
              >
                <div
                  style={{
                    display: 'inline-flex',
                    padding: '3px',
                    borderRadius: '12px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.09)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setPromptGenSubTab('chat')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '5px 12px',
                      borderRadius: '9px',
                      fontSize: '0.74rem',
                      fontWeight: 700,
                      border: 'none',
                      cursor: 'pointer',
                      background: promptGenSubTab === 'chat'
                        ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.32) 0%, rgba(234, 88, 12, 0.3) 100%)'
                        : 'transparent',
                      color: promptGenSubTab === 'chat' ? '#fde68a' : '#94a3b8',
                      boxShadow: promptGenSubTab === 'chat' ? '0 1px 6px rgba(245, 158, 11, 0.25)' : 'none',
                    }}
                  >
                    <MessageSquare size={13} />
                    <span>Trò chuyện AI (Tạo Prompt)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPromptGenSubTab('video')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '5px 12px',
                      borderRadius: '9px',
                      fontSize: '0.74rem',
                      fontWeight: 700,
                      border: 'none',
                      cursor: 'pointer',
                      background: promptGenSubTab === 'video'
                        ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.32) 0%, rgba(234, 88, 12, 0.3) 100%)'
                        : 'transparent',
                      color: promptGenSubTab === 'video' ? '#fde68a' : '#94a3b8',
                      boxShadow: promptGenSubTab === 'video' ? '0 1px 6px rgba(245, 158, 11, 0.25)' : 'none',
                    }}
                  >
                    <Video size={13} />
                    <span>Từ Video mẫu (Bóc tách cảnh)</span>
                  </button>
                </div>

                {promptGenSubTab === 'chat' && chatPromptMessages.length > 1 && (
                  <button
                    type="button"
                    onClick={handleResetChatPrompt}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      padding: '4px 10px',
                      borderRadius: '999px',
                      border: '1px solid rgba(255, 255, 255, 0.12)',
                      background: 'rgba(255, 255, 255, 0.04)',
                      color: '#94a3b8',
                      fontSize: '0.68rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    <RotateCcw size={11} />
                    <span>Làm mới đoạn chat</span>
                  </button>
                )}
              </div>

              {promptGenSubTab === 'chat' ? (
                /* CHẾ ĐỘ 1: TRÒ CHUYỆN AI SINH PROMPT VEO 3 8S */
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  {/* Khung tin nhắn cuộn */}
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                      maxHeight: '40vh',
                      overflowY: 'auto',
                      padding: '10px 12px',
                      borderRadius: '14px',
                      background: 'rgba(15, 23, 42, 0.72)',
                      border: '1px solid rgba(251, 191, 36, 0.25)',
                    }}
                  >
                    {chatPromptMessages.length <= 1 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', padding: '4px 2px' }}>
                        <span style={{ fontSize: '0.7rem', color: '#94a3b8', fontWeight: 600 }}>
                          💡 Gợi ý chủ đề nhanh (bấm để thử ngay):
                        </span>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          {[
                            '💄 Quảng cáo son môi đỏ nhung thoa trước gương, thần thái tự tin',
                            '☕ Cô gái ngắm mưa qua cửa kính quán cà phê lúc hoàng hôn',
                            '🍜 Food review bát phở bò bốc khói nghi ngút, cận cảnh sóng sánh',
                            '🏎️ Siêu xe thể thao màu đen drift ven biển hoàng hôn cực ngầu',
                            '🏙️ Flycam lượn qua thành phố tương lai cyberpunk ánh đèn neon',
                          ].map((sug, i) => (
                            <button
                              key={i}
                              type="button"
                              onClick={() => handleSendChatPrompt(sug)}
                              style={{
                                padding: '4px 10px',
                                borderRadius: '999px',
                                border: '1px solid rgba(251, 191, 36, 0.3)',
                                background: 'rgba(251, 191, 36, 0.08)',
                                color: '#fde68a',
                                fontSize: '0.71rem',
                                cursor: 'pointer',
                                textAlign: 'left',
                                lineHeight: 1.3,
                              }}
                            >
                              {sug}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {chatPromptMessages.map((msg, idx) => {
                      const isUser = msg.role === 'user';
                      return (
                        <div
                          key={idx}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: isUser ? 'flex-end' : 'flex-start',
                            gap: '4px',
                          }}
                        >
                          <div
                            style={{
                              maxWidth: isUser ? '85%' : '98%',
                              padding: isUser ? '8px 14px' : '10px 14px',
                              borderRadius: isUser ? '16px 16px 4px 16px' : '16px 16px 16px 4px',
                              background: isUser
                                ? 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)'
                                : 'rgba(30, 41, 59, 0.88)',
                              border: isUser ? 'none' : '1px solid rgba(255, 255, 255, 0.09)',
                              color: '#fff',
                              fontSize: '0.78rem',
                              lineHeight: 1.45,
                            }}
                          >
                            <div>
                              {isUser && msg.imageUrl && (
                                <div style={{ marginBottom: msg.content ? '8px' : '0' }}>
                                  <img
                                    src={msg.imageUrl}
                                    alt="Ảnh mẫu đính kèm"
                                    style={{
                                      maxWidth: '180px',
                                      maxHeight: '180px',
                                      borderRadius: '10px',
                                      objectFit: 'cover',
                                      border: '1px solid rgba(255, 255, 255, 0.4)',
                                      boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                                      display: 'block',
                                    }}
                                  />
                                </div>
                              )}
                              {msg.content && <div>{msg.content}</div>}
                            </div>

                            {/* Nếu AI sinh kịch bản gồm nhiều phân cảnh (cho video dài > 8s) */}
                            {msg.data?.scenes && Array.isArray(msg.data.scenes) && msg.data.scenes.length > 1 ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' }}>
                                <div
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    fontSize: '0.72rem',
                                    fontWeight: 700,
                                    color: '#fde68a',
                                    background: 'rgba(245, 158, 11, 0.15)',
                                    border: '1px solid rgba(245, 158, 11, 0.3)',
                                    padding: '4px 10px',
                                    borderRadius: '999px',
                                    width: 'fit-content',
                                  }}
                                >
                                  <span>🎬 Kịch bản gồm {msg.data.scenes.length} phân cảnh chuẩn Veo 3 (8s/cảnh):</span>
                                </div>

                                {msg.data.scenes.map((scene, sIdx) => {
                                  const sceneNum = scene.sceneIndex || (sIdx + 1);
                                  const sceneTitle = scene.title || `Cảnh ${sceneNum} (${(sceneNum - 1) * 8}-${sceneNum * 8}s)`;
                                  const needsImg = scene.needsInputImage !== false;
                                  return (
                                    <div
                                      key={sIdx}
                                      style={{
                                        padding: '10px',
                                        borderRadius: '12px',
                                        background: 'rgba(15, 23, 42, 0.9)',
                                        border: '1px solid rgba(251, 191, 36, 0.25)',
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: '8px',
                                      }}
                                    >
                                      {/* Tiêu đề phân cảnh */}
                                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                                        <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#fef08a' }}>
                                          📍 {sceneTitle}
                                        </span>
                                        <span
                                          style={{
                                            fontSize: '0.64rem',
                                            fontWeight: 700,
                                            color: needsImg ? '#fde68a' : '#7dd3fc',
                                            background: needsImg ? 'rgba(245, 158, 11, 0.18)' : 'rgba(14, 165, 233, 0.16)',
                                            border: `1px solid ${needsImg ? 'rgba(251, 191, 36, 0.45)' : 'rgba(56, 189, 248, 0.35)'}`,
                                            padding: '1px 8px',
                                            borderRadius: '999px',
                                          }}
                                        >
                                          {needsImg ? '🖼️ Cần Ảnh đầu vào (Image-to-Video)' : '✍️ Chỉ cần chữ (Text-to-Video)'}
                                        </span>
                                      </div>

                                      {/* Prompt Ảnh Start Frame */}
                                      {scene.imagePrompt && (
                                        <div
                                          style={{
                                            padding: '8px 9px',
                                            borderRadius: '9px',
                                            background: 'rgba(15, 23, 42, 0.65)',
                                            border: '1px solid rgba(192, 132, 252, 0.3)',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: '5px',
                                          }}
                                        >
                                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                                            <span style={{ fontSize: '0.69rem', fontWeight: 700, color: '#d8b4fe' }}>
                                              🖼️ Prompt Ảnh Start Frame:
                                            </span>
                                            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(scene.imagePrompt || '');
                                                  showAccessDeniedToast(`✅ Đã copy Prompt Ảnh ${sceneTitle}!`);
                                                }}
                                                style={{
                                                  padding: '2px 8px',
                                                  borderRadius: '999px',
                                                  border: '1px solid rgba(255, 255, 255, 0.16)',
                                                  background: 'rgba(255, 255, 255, 0.08)',
                                                  color: '#f3e8ff',
                                                  fontSize: '0.65rem',
                                                  fontWeight: 600,
                                                  cursor: 'pointer',
                                                  display: 'inline-flex',
                                                  alignItems: 'center',
                                                  gap: '4px',
                                                }}
                                              >
                                                <Copy size={10} /> Copy
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  setActiveComposerToolId('text-to-video');
                                                  setActiveTab('image');
                                                  setPrompt(scene.imagePrompt || '');
                                                  showAccessDeniedToast(`✅ Đã chuyển Prompt Ảnh Cảnh ${sceneNum} sang tab Tạo Ảnh!`);
                                                }}
                                                style={{
                                                  padding: '2px 9px',
                                                  borderRadius: '999px',
                                                  border: '1px solid rgba(192, 132, 252, 0.5)',
                                                  background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.3) 0%, rgba(236, 72, 153, 0.3) 100%)',
                                                  color: '#f3e8ff',
                                                  fontSize: '0.65rem',
                                                  fontWeight: 700,
                                                  cursor: 'pointer',
                                                }}
                                              >
                                                🖼️ Đẩy sang Tạo Ảnh
                                              </button>
                                            </div>
                                          </div>
                                          <div style={{ fontSize: '0.71rem', color: '#e2e8f0', lineHeight: 1.4, userSelect: 'all', wordBreak: 'break-word' }}>
                                            {scene.imagePrompt}
                                          </div>
                                        </div>
                                      )}

                                      {/* Prompt Video Veo 3 8s */}
                                      {scene.videoPrompt && (
                                        <div
                                          style={{
                                            padding: '8px 9px',
                                            borderRadius: '9px',
                                            background: 'rgba(15, 23, 42, 0.65)',
                                            border: '1px solid rgba(56, 189, 248, 0.3)',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: '6px',
                                          }}
                                        >
                                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                              <span style={{ fontSize: '0.69rem', fontWeight: 700, color: '#7dd3fc' }}>
                                                🎬 Prompt Video Veo 3 (8s):
                                              </span>
                                              <span
                                                style={{
                                                  fontSize: '0.62rem',
                                                  fontWeight: 700,
                                                  color: needsImg ? '#fde68a' : '#7dd3fc',
                                                  background: needsImg ? 'rgba(245, 158, 11, 0.2)' : 'rgba(14, 165, 233, 0.16)',
                                                  border: `1px solid ${needsImg ? 'rgba(251, 191, 36, 0.45)' : 'rgba(56, 189, 248, 0.35)'}`,
                                                  padding: '1px 7px',
                                                  borderRadius: '999px',
                                                }}
                                              >
                                                {needsImg ? '🖼️ Dùng ảnh vừa tạo ở trên (Image-to-Video)' : '✍️ Không cần ảnh (Text-to-Video)'}
                                              </span>
                                            </div>
                                            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(scene.videoPrompt || '');
                                                  showAccessDeniedToast(`✅ Đã copy Prompt Video ${sceneTitle}!`);
                                                }}
                                                style={{
                                                  padding: '2px 8px',
                                                  borderRadius: '999px',
                                                  border: '1px solid rgba(255, 255, 255, 0.16)',
                                                  background: 'rgba(255, 255, 255, 0.08)',
                                                  color: '#e0f2fe',
                                                  fontSize: '0.65rem',
                                                  fontWeight: 600,
                                                  cursor: 'pointer',
                                                  display: 'inline-flex',
                                                  alignItems: 'center',
                                                  gap: '4px',
                                                }}
                                              >
                                                <Copy size={10} /> Copy
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  const targetImg = scene.userImageUrl || msg.data?.userImageUrl;
                                                  setActiveComposerToolId('text-to-video');
                                                  setActiveTab('video');
                                                  setPrompt(scene.videoPrompt || '');
                                                  if (targetImg) {
                                                    setStartLibraryUrl(targetImg);
                                                    setStartFile(null);
                                                    showAccessDeniedToast(`✅ Đã nạp Ảnh mẫu & Prompt Cảnh ${sceneNum} sang tab Tạo Video!`);
                                                  } else if (needsImg) {
                                                    showAccessDeniedToast(`✅ Đã chuyển Prompt Video Cảnh ${sceneNum} sang tab Tạo Video! (💡 Nhớ tải ảnh vừa tạo ở trên vào ô Ảnh đầu vào)`);
                                                  } else {
                                                    showAccessDeniedToast(`✅ Đã chuyển Prompt Video Cảnh ${sceneNum} sang tab Tạo Video!`);
                                                  }
                                                }}
                                                style={{
                                                  padding: '2px 9px',
                                                  borderRadius: '999px',
                                                  border: '1px solid rgba(56, 189, 248, 0.5)',
                                                  background: (scene.userImageUrl || msg.data?.userImageUrl)
                                                    ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.3) 0%, rgba(14, 165, 233, 0.4) 100%)'
                                                    : 'linear-gradient(135deg, rgba(14, 165, 233, 0.3) 0%, rgba(37, 99, 235, 0.3) 100%)',
                                                  color: '#e0f2fe',
                                                  fontSize: '0.65rem',
                                                  fontWeight: 700,
                                                  cursor: 'pointer',
                                                }}
                                              >
                                                🎬 {(scene.userImageUrl || msg.data?.userImageUrl) ? '⚡ Nạp Ảnh mẫu + Prompt' : 'Đẩy sang Tạo Video'}
                                              </button>
                                            </div>
                                          </div>

                                          {/* Hướng dẫn chi tiết ảnh đầu vào */}
                                          <div
                                            style={{
                                              fontSize: '0.68rem',
                                              color: needsImg ? '#fef08a' : '#bae6fd',
                                              background: needsImg ? 'rgba(251, 191, 36, 0.08)' : 'rgba(56, 189, 248, 0.08)',
                                              border: `1px dashed ${needsImg ? 'rgba(251, 191, 36, 0.35)' : 'rgba(56, 189, 248, 0.3)'}`,
                                              borderRadius: '7px',
                                              padding: '4px 8px',
                                              lineHeight: 1.4,
                                            }}
                                          >
                                            📌 <strong>Ảnh đầu vào:</strong>{' '}
                                            {scene.inputRequirementNote ||
                                              (needsImg
                                                ? `Dùng ảnh tạo từ "Prompt Ảnh Cảnh ${sceneNum}" ở trên tải vào ô Ảnh đầu vào để video khớp nhân vật & bối cảnh 100%.`
                                                : 'Không bắt buộc ảnh đầu vào (có thể dán trực tiếp Prompt Video này để tạo).')}
                                          </div>

                                          <div style={{ fontSize: '0.71rem', color: '#e2e8f0', lineHeight: 1.4, userSelect: 'all', wordBreak: 'break-word' }}>
                                            {scene.videoPrompt}
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <>
                                {/* Khối Prompt Ảnh (Start Frame) */}
                                {msg.data?.imagePrompt && (
                                  <div
                                    style={{
                                      marginTop: '10px',
                                      padding: '9px 10px',
                                      borderRadius: '10px',
                                      background: 'rgba(15, 23, 42, 0.85)',
                                      border: '1px solid rgba(192, 132, 252, 0.35)',
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: '6px',
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                                      <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#d8b4fe' }}>
                                        🖼️ Prompt Ảnh Start Frame (Tạo ảnh đầu cảnh):
                                      </span>
                                      <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            navigator.clipboard.writeText(msg.data?.imagePrompt || '');
                                            showAccessDeniedToast('✅ Đã copy Prompt Ảnh!');
                                          }}
                                          style={{
                                            padding: '2px 8px',
                                            borderRadius: '999px',
                                            border: '1px solid rgba(255, 255, 255, 0.16)',
                                            background: 'rgba(255, 255, 255, 0.08)',
                                            color: '#f3e8ff',
                                            fontSize: '0.67rem',
                                            fontWeight: 600,
                                            cursor: 'pointer',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '4px',
                                          }}
                                        >
                                          <Copy size={11} /> Copy
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setActiveComposerToolId('text-to-video');
                                            setActiveTab('image');
                                            setPrompt(msg.data?.imagePrompt || '');
                                            showAccessDeniedToast('✅ Đã chuyển Prompt sang tab Tạo Ảnh!');
                                          }}
                                          style={{
                                            padding: '2px 9px',
                                            borderRadius: '999px',
                                            border: '1px solid rgba(192, 132, 252, 0.5)',
                                            background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.3) 0%, rgba(236, 72, 153, 0.3) 100%)',
                                            color: '#f3e8ff',
                                            fontSize: '0.67rem',
                                            fontWeight: 700,
                                            cursor: 'pointer',
                                          }}
                                        >
                                          🖼️ Đẩy sang Tạo Ảnh
                                        </button>
                                      </div>
                                    </div>
                                    <div
                                      style={{
                                        fontSize: '0.72rem',
                                        color: '#e2e8f0',
                                        lineHeight: 1.4,
                                        userSelect: 'all',
                                        wordBreak: 'break-word',
                                      }}
                                    >
                                      {msg.data.imagePrompt}
                                    </div>
                                  </div>
                                )}

                                {/* Khối Prompt Video (Veo 3 8s) */}
                                {msg.data?.videoPrompt && (() => {
                                  const singleNeedsImg = msg.data.needsInputImage !== false;
                                  return (
                                    <div
                                      style={{
                                        marginTop: '8px',
                                        padding: '9px 10px',
                                        borderRadius: '10px',
                                        background: 'rgba(15, 23, 42, 0.85)',
                                        border: '1px solid rgba(56, 189, 248, 0.35)',
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: '6px',
                                      }}
                                    >
                                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                          <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#7dd3fc' }}>
                                            🎬 Prompt Video Veo 3 (Tối ưu 8 giây):
                                          </span>
                                          <span
                                            style={{
                                              fontSize: '0.64rem',
                                              fontWeight: 700,
                                              color: singleNeedsImg ? '#fde68a' : '#7dd3fc',
                                              background: singleNeedsImg ? 'rgba(245, 158, 11, 0.2)' : 'rgba(14, 165, 233, 0.16)',
                                              border: `1px solid ${singleNeedsImg ? 'rgba(251, 191, 36, 0.45)' : 'rgba(56, 189, 248, 0.35)'}`,
                                              padding: '1px 8px',
                                              borderRadius: '999px',
                                            }}
                                          >
                                            {singleNeedsImg ? '🖼️ Dùng ảnh vừa tạo ở trên (Image-to-Video)' : '✍️ Không cần ảnh (Text-to-Video)'}
                                          </span>
                                        </div>
                                        <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              navigator.clipboard.writeText(msg.data?.videoPrompt || '');
                                              showAccessDeniedToast('✅ Đã copy Prompt Video!');
                                            }}
                                            style={{
                                              padding: '2px 8px',
                                              borderRadius: '999px',
                                              border: '1px solid rgba(255, 255, 255, 0.16)',
                                              background: 'rgba(255, 255, 255, 0.08)',
                                              color: '#e0f2fe',
                                              fontSize: '0.67rem',
                                              fontWeight: 600,
                                              cursor: 'pointer',
                                              display: 'inline-flex',
                                              alignItems: 'center',
                                              gap: '4px',
                                            }}
                                          >
                                            <Copy size={11} /> Copy
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              const targetImg = msg.data?.userImageUrl;
                                              setActiveComposerToolId('text-to-video');
                                              setActiveTab('video');
                                              setPrompt(msg.data?.videoPrompt || '');
                                              if (targetImg) {
                                                setStartLibraryUrl(targetImg);
                                                setStartFile(null);
                                                showAccessDeniedToast('✅ Đã nạp Ảnh mẫu & Prompt sang tab Tạo Video!');
                                              } else if (singleNeedsImg) {
                                                showAccessDeniedToast('✅ Đã chuyển Prompt sang tab Tạo Video! (💡 Nhớ tải ảnh vừa tạo ở trên vào ô Ảnh đầu vào nhé)');
                                              } else {
                                                showAccessDeniedToast('✅ Đã chuyển Prompt sang tab Tạo Video!');
                                              }
                                            }}
                                            style={{
                                              padding: '2px 9px',
                                              borderRadius: '999px',
                                              border: '1px solid rgba(56, 189, 248, 0.5)',
                                              background: msg.data?.userImageUrl
                                                ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.3) 0%, rgba(14, 165, 233, 0.4) 100%)'
                                                : 'linear-gradient(135deg, rgba(14, 165, 233, 0.3) 0%, rgba(37, 99, 235, 0.3) 100%)',
                                              color: '#e0f2fe',
                                              fontSize: '0.67rem',
                                              fontWeight: 700,
                                              cursor: 'pointer',
                                            }}
                                          >
                                            🎬 {msg.data?.userImageUrl ? '⚡ Nạp Ảnh mẫu + Prompt' : 'Đẩy sang Tạo Video'}
                                          </button>
                                        </div>
                                      </div>

                                      {/* Hướng dẫn chi tiết ảnh đầu vào */}
                                      <div
                                        style={{
                                          fontSize: '0.69rem',
                                          color: singleNeedsImg ? '#fef08a' : '#bae6fd',
                                          background: singleNeedsImg ? 'rgba(251, 191, 36, 0.08)' : 'rgba(56, 189, 248, 0.08)',
                                          border: `1px dashed ${singleNeedsImg ? 'rgba(251, 191, 36, 0.35)' : 'rgba(56, 189, 248, 0.3)'}`,
                                          borderRadius: '7px',
                                          padding: '4px 8px',
                                          lineHeight: 1.4,
                                        }}
                                      >
                                        📌 <strong>Ảnh đầu vào:</strong>{' '}
                                        {msg.data?.inputRequirementNote ||
                                          (singleNeedsImg
                                            ? 'Dùng ảnh tạo từ "Prompt Ảnh Start Frame" ở trên tải vào ô Ảnh đầu vào để video khớp nhân vật & bối cảnh 100%.'
                                            : 'Không bắt buộc ảnh đầu vào (có thể dán trực tiếp Prompt Video này để tạo).')}
                                      </div>

                                      <div
                                        style={{
                                          fontSize: '0.72rem',
                                          color: '#e2e8f0',
                                          lineHeight: 1.4,
                                          userSelect: 'all',
                                          wordBreak: 'break-word',
                                        }}
                                      >
                                        {msg.data.videoPrompt}
                                      </div>
                                    </div>
                                  );
                                })()}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {chatPromptLoading && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#fbbf24', fontSize: '0.74rem', padding: '4px 6px' }}>
                        <Loader size={14} className="animate-spin" />
                        <span>AI đang phân tích ý tưởng &amp; thiết kế Prompt Veo 3 8s...</span>
                      </div>
                    )}
                    <div ref={chatPromptEndRef} />
                  </div>

                  {/* Thanh nhập chat */}
                  {chatPromptInputImage && (
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '4px 10px',
                        background: 'rgba(245, 158, 11, 0.15)',
                        border: '1px solid rgba(245, 158, 11, 0.45)',
                        borderRadius: '8px',
                        marginBottom: '6px',
                        width: 'fit-content',
                      }}
                    >
                      <img
                        src={chatPromptInputImage}
                        alt="Ảnh đính kèm"
                        style={{
                          width: '32px',
                          height: '32px',
                          objectFit: 'cover',
                          borderRadius: '4px',
                          border: '1px solid rgba(251, 191, 36, 0.6)',
                        }}
                      />
                      <span style={{ fontSize: '0.72rem', color: '#fef08a', fontWeight: 600 }}>
                        Đã đính kèm ảnh mẫu
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setChatPromptInputImage(null);
                          if (chatPromptFileInputRef.current) chatPromptFileInputRef.current.value = '';
                        }}
                        style={{
                          background: 'rgba(0,0,0,0.5)',
                          border: 'none',
                          borderRadius: '50%',
                          width: '18px',
                          height: '18px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: '#f87171',
                          cursor: 'pointer',
                          padding: 0,
                        }}
                        title="Xóa ảnh"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )}

                  <input
                    ref={chatPromptFileInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleChatPromptFileChange}
                    style={{ display: 'none' }}
                  />

                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <button
                      type="button"
                      onClick={() => chatPromptFileInputRef.current?.click()}
                      disabled={chatPromptLoading}
                      title="Kèm ảnh mẫu (chân dung, nhân vật, sản phẩm, trang phục...)"
                      style={{
                        padding: '7px 11px',
                        borderRadius: '999px',
                        border: `1px solid ${chatPromptInputImage ? 'rgba(251, 191, 36, 0.65)' : 'rgba(255, 255, 255, 0.18)'}`,
                        background: chatPromptInputImage ? 'rgba(245, 158, 11, 0.22)' : 'rgba(255, 255, 255, 0.06)',
                        color: chatPromptInputImage ? '#fbbf24' : '#cbd5e1',
                        fontSize: '0.75rem',
                        cursor: chatPromptLoading ? 'default' : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <ImageIcon size={14} />
                      <span style={{ fontSize: '0.72rem', fontWeight: 600 }}>
                        {chatPromptInputImage ? 'Đổi ảnh' : 'Kèm ảnh'}
                      </span>
                    </button>

                    <input
                      type="text"
                      value={chatPromptInput}
                      disabled={chatPromptLoading}
                      onChange={(e) => setChatPromptInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          handleSendChatPrompt();
                        }
                      }}
                      placeholder={
                        chatPromptInputImage
                          ? 'Mô tả thêm hành động, góc máy (hoặc bấm Gửi luôn)...'
                          : 'Nhập ý tưởng video bạn muốn làm (hoặc bấm Kèm ảnh)...'
                      }
                      style={{
                        flex: 1,
                        background: 'rgba(255, 255, 255, 0.05)',
                        border: '1px solid rgba(251, 191, 36, 0.35)',
                        borderRadius: '999px',
                        padding: '7px 14px',
                        color: '#f8fafc',
                        fontSize: '0.78rem',
                        outline: 'none',
                      }}
                    />
                    <button
                      type="button"
                      disabled={chatPromptLoading || (!chatPromptInput.trim() && !chatPromptInputImage)}
                      onClick={() => handleSendChatPrompt()}
                      style={{
                        padding: '7px 16px',
                        borderRadius: '999px',
                        border: '1px solid rgba(251, 191, 36, 0.5)',
                        background:
                          (!chatPromptInput.trim() && !chatPromptInputImage) || chatPromptLoading
                            ? 'rgba(251, 191, 36, 0.15)'
                            : 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)',
                        color:
                          (!chatPromptInput.trim() && !chatPromptInputImage) || chatPromptLoading
                            ? '#94a3b8'
                            : '#fff',
                        fontSize: '0.78rem',
                        fontWeight: 700,
                        cursor:
                          (!chatPromptInput.trim() && !chatPromptInputImage) || chatPromptLoading
                            ? 'default'
                            : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        whiteSpace: 'nowrap',
                        boxShadow:
                          (!chatPromptInput.trim() && !chatPromptInputImage) || chatPromptLoading
                            ? 'none'
                            : '0 2px 10px rgba(245, 158, 11, 0.3)',
                      }}
                    >
                      {chatPromptLoading ? <Loader size={13} className="animate-spin" /> : <Send size={13} />}
                      <span>Gửi</span>
                    </button>
                  </div>
                </div>
              ) : (
                /* CHẾ ĐỘ 2: TỪ VIDEO MẪU */
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <input
                ref={reverseVideoInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/webm,video/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  if (f) handleSelectReverseVideoFile(f);
                  e.target.value = '';
                }}
              />

              {reverseVideoError && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '6px 10px',
                    borderRadius: '10px',
                    background: 'rgba(239, 68, 68, 0.12)',
                    border: '1px solid rgba(248, 113, 113, 0.3)',
                    color: '#fca5a5',
                    fontSize: '0.74rem',
                    fontWeight: 600,
                  }}
                >
                  <span>⚠️ {reverseVideoError}</span>
                  <button
                    type="button"
                    onClick={() => setReverseVideoError(null)}
                    style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer', fontSize: '0.9rem', lineHeight: 1 }}
                  >
                    ×
                  </button>
                </div>
              )}

              {/* Bảng kết quả bóc tách từng cảnh */}
              {reverseVideoResult && Array.isArray(reverseVideoResult.shots) && reverseVideoResult.shots.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                    maxHeight: '44vh',
                    overflowY: 'auto',
                    padding: '8px',
                    borderRadius: '14px',
                    background: 'rgba(15, 23, 42, 0.78)',
                    border: '1px solid rgba(251, 191, 36, 0.3)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      paddingBottom: '4px',
                      borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span
                        style={{
                          fontSize: '0.74rem',
                          fontWeight: 800,
                          color: '#fde68a',
                          background: 'rgba(251, 191, 36, 0.16)',
                          border: '1px solid rgba(251, 191, 36, 0.4)',
                          padding: '2px 9px',
                          borderRadius: '999px',
                        }}
                      >
                        ✨ Đã bóc tách {reverseVideoResult.shotCount || reverseVideoResult.shots.length} cảnh ({reverseVideoResult.analyzedDuration || reverseVideoResult.duration}s • {reverseVideoResult.aspectRatio || '9:16'})
                      </span>
                      <span style={{ fontSize: '0.71rem', color: '#cbd5e1' }}>
                        {reverseVideoResult.videoSummary}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setReverseVideoResult(null)}
                      style={{
                        padding: '3px 9px',
                        borderRadius: '999px',
                        border: '1px solid rgba(255,255,255,0.14)',
                        background: 'rgba(255,255,255,0.06)',
                        color: '#94a3b8',
                        fontSize: '0.68rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Đóng kết quả
                    </button>
                  </div>

                  {reverseVideoResult.recommendedWorkflow && (
                    <div
                      style={{
                        fontSize: '0.71rem',
                        color: '#a7f3d0',
                        background: 'rgba(16, 185, 129, 0.1)',
                        border: '1px solid rgba(16, 185, 129, 0.25)',
                        borderRadius: '10px',
                        padding: '5px 9px',
                        lineHeight: 1.4,
                      }}
                    >
                      💡 <strong>Quy trình gợi ý:</strong> {reverseVideoResult.recommendedWorkflow}
                    </div>
                  )}

                  {reverseVideoResult.shots.map((shot, sIdx) => {
                    const needsImg = shot.needsInputImage !== false;
                    return (
                      <div
                        key={shot.index || sIdx}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '7px',
                          padding: '9px 10px',
                          borderRadius: '12px',
                          background: 'rgba(30, 41, 59, 0.65)',
                          border: '1px solid rgba(255, 255, 255, 0.09)',
                        }}
                      >
                        <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
                          {shot.firstFrameUrl && (
                            <a
                              href={shot.firstFrameUrl}
                              target="_blank"
                              rel="noreferrer"
                              title="Bấm để xem ảnh Frame đầu của cảnh này"
                              style={{
                                width: '56px',
                                height: '74px',
                                borderRadius: '8px',
                                overflow: 'hidden',
                                flexShrink: 0,
                                border: '1px solid rgba(251, 191, 36, 0.45)',
                                background: '#0f172a',
                                display: 'block',
                              }}
                            >
                              <img
                                src={shot.firstFrameUrl}
                                alt={`Cảnh ${shot.index}`}
                                style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                              />
                            </a>
                          )}
                          <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#f8fafc' }}>
                                {shot.title || `Cảnh ${shot.index}`}
                              </span>
                              <span
                                style={{
                                  fontSize: '0.66rem',
                                  fontWeight: 700,
                                  color: '#38bdf8',
                                  background: 'rgba(56, 189, 248, 0.14)',
                                  border: '1px solid rgba(56, 189, 248, 0.3)',
                                  padding: '1px 7px',
                                  borderRadius: '999px',
                                }}
                              >
                                ⏱ {shot.timeRange || `${shot.startSec}s - ${shot.endSec}s`}
                              </span>
                              <span
                                style={{
                                  fontSize: '0.66rem',
                                  fontWeight: 700,
                                  color: needsImg ? '#fde68a' : '#7dd3fc',
                                  background: needsImg ? 'rgba(245, 158, 11, 0.18)' : 'rgba(14, 165, 233, 0.16)',
                                  border: `1px solid ${needsImg ? 'rgba(251, 191, 36, 0.45)' : 'rgba(56, 189, 248, 0.4)'}`,
                                  padding: '1px 8px',
                                  borderRadius: '999px',
                                }}
                              >
                                {needsImg ? '🖼️ Cần Ảnh đầu vào (Image-to-Video)' : '✍️ Chỉ cần Prompt chữ (Text-to-Video)'}
                              </span>
                            </div>
                            {shot.cameraMotion && (
                              <div style={{ fontSize: '0.69rem', color: '#94a3b8' }}>
                                🎥 {shot.cameraMotion}
                              </div>
                            )}
                            {shot.inputRequirementNote && (
                              <div
                                style={{
                                  fontSize: '0.69rem',
                                  color: needsImg ? '#fef08a' : '#bae6fd',
                                  background: needsImg ? 'rgba(251, 191, 36, 0.08)' : 'rgba(56, 189, 248, 0.08)',
                                  borderRadius: '7px',
                                  padding: '3px 7px',
                                  lineHeight: 1.35,
                                }}
                              >
                                📌 <strong>Đầu vào:</strong> {shot.inputRequirementNote}
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Hộp 1: Prompt tạo Ảnh đầu cảnh */}
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                            padding: '6px 8px',
                            borderRadius: '9px',
                            background: 'rgba(15, 23, 42, 0.65)',
                            border: '1px solid rgba(168, 85, 247, 0.28)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#d8b4fe' }}>
                              🖼️ Prompt tạo Ảnh đầu cảnh (Start Frame):
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard.writeText(shot.imagePrompt || '');
                                  showAccessDeniedToast(`✅ Đã copy Prompt Ảnh Cảnh ${shot.index}!`);
                                }}
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  border: '1px solid rgba(255,255,255,0.16)',
                                  background: 'rgba(255,255,255,0.06)',
                                  color: '#e2e8f0',
                                  fontSize: '0.66rem',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                }}
                              >
                                📋 Copy
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (reverseVideoResult.aspectRatio === '9:16' || reverseVideoResult.aspectRatio === '16:9' || reverseVideoResult.aspectRatio === '1:1') {
                                    setAspectRatio(reverseVideoResult.aspectRatio);
                                  }
                                  setActiveComposerToolId('text-to-video');
                                  setActiveTab('image');
                                  setPrompt(shot.imagePrompt || '');
                                }}
                                style={{
                                  padding: '2px 9px',
                                  borderRadius: '999px',
                                  border: '1px solid rgba(192, 132, 252, 0.45)',
                                  background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.28) 0%, rgba(236, 72, 153, 0.24) 100%)',
                                  color: '#f3e8ff',
                                  fontSize: '0.66rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                🖼️ Đẩy sang Tạo Ảnh
                              </button>
                            </div>
                          </div>
                          <div
                            style={{
                              fontSize: '0.69rem',
                              color: '#cbd5e1',
                              lineHeight: 1.38,
                              userSelect: 'all',
                              wordBreak: 'break-word',
                            }}
                          >
                            {shot.imagePrompt}
                          </div>
                        </div>

                        {/* Hộp 2: Prompt tạo Video */}
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                            padding: '6px 8px',
                            borderRadius: '9px',
                            background: 'rgba(15, 23, 42, 0.65)',
                            border: '1px solid rgba(56, 189, 248, 0.28)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#7dd3fc' }}>
                              🎬 Prompt tạo Video (Animation / Camera):
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard.writeText(shot.videoPrompt || '');
                                  showAccessDeniedToast(`✅ Đã copy Prompt Video Cảnh ${shot.index}!`);
                                }}
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  border: '1px solid rgba(255,255,255,0.16)',
                                  background: 'rgba(255,255,255,0.06)',
                                  color: '#e2e8f0',
                                  fontSize: '0.66rem',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                }}
                              >
                                📋 Copy
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (reverseVideoResult.aspectRatio === '9:16' || reverseVideoResult.aspectRatio === '16:9' || reverseVideoResult.aspectRatio === '1:1') {
                                    setAspectRatio(reverseVideoResult.aspectRatio);
                                  }
                                  setActiveComposerToolId('text-to-video');
                                  setActiveTab('video');
                                  setPrompt(shot.videoPrompt || '');
                                }}
                                style={{
                                  padding: '2px 9px',
                                  borderRadius: '999px',
                                  border: '1px solid rgba(56, 189, 248, 0.45)',
                                  background: 'linear-gradient(135deg, rgba(14, 165, 233, 0.28) 0%, rgba(37, 99, 235, 0.24) 100%)',
                                  color: '#e0f2fe',
                                  fontSize: '0.66rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                🎬 Đẩy sang Tạo Video
                              </button>
                              {shot.firstFrameUrl && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (reverseVideoResult.aspectRatio === '9:16' || reverseVideoResult.aspectRatio === '16:9' || reverseVideoResult.aspectRatio === '1:1') {
                                      setAspectRatio(reverseVideoResult.aspectRatio);
                                    }
                                    setStartFile(null);
                                    setStartLibraryUrl(shot.firstFrameUrl);
                                    setActiveComposerToolId('text-to-video');
                                    setActiveTab('video');
                                    setPrompt(shot.videoPrompt || '');
                                  }}
                                  style={{
                                    padding: '2px 9px',
                                    borderRadius: '999px',
                                    border: '1px solid rgba(52, 211, 153, 0.45)',
                                    background: 'linear-gradient(135deg, rgba(16, 185, 129, 0.28) 0%, rgba(5, 150, 105, 0.24) 100%)',
                                    color: '#d1fae5',
                                    fontSize: '0.66rem',
                                    fontWeight: 700,
                                    cursor: 'pointer',
                                  }}
                                >
                                  📌 Dùng kèm Ảnh cắt cảnh này
                                </button>
                              )}
                            </div>
                          </div>
                          <div
                            style={{
                              fontSize: '0.69rem',
                              color: '#cbd5e1',
                              lineHeight: 1.38,
                              userSelect: 'all',
                              wordBreak: 'break-word',
                            }}
                          >
                            {shot.videoPrompt}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Thanh điều khiển chọn video mẫu + ghi chú + nút Bóc tách */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  padding: '2px 4px',
                }}
              >
                <button
                  type="button"
                  disabled={reverseVideoAnalyzing}
                  onClick={() => reverseVideoInputRef.current?.click()}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '6px 12px',
                    borderRadius: '999px',
                    border: reverseVideoFile
                      ? '1px solid rgba(52, 211, 153, 0.5)'
                      : '1px solid rgba(251, 191, 36, 0.45)',
                    background: reverseVideoFile
                      ? 'rgba(16, 185, 129, 0.14)'
                      : 'rgba(251, 191, 36, 0.12)',
                    color: reverseVideoFile ? '#6ee7b7' : '#fde68a',
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    cursor: reverseVideoAnalyzing ? 'default' : 'pointer',
                    maxWidth: '245px',
                    flexShrink: 0,
                  }}
                >
                  <Upload size={13} style={{ flexShrink: 0 }} />
                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {reverseVideoFile ? reverseVideoFile.name : 'Tải video mẫu (≤60s, ≤200MB)'}
                  </span>
                </button>

                {reverseVideoFile && !reverseVideoAnalyzing && (
                  <button
                    type="button"
                    onClick={() => handleSelectReverseVideoFile(null)}
                    title="Xóa video đã chọn"
                    style={{
                      width: '24px',
                      height: '24px',
                      borderRadius: '999px',
                      border: '1px solid rgba(248, 113, 113, 0.35)',
                      background: 'rgba(239, 68, 68, 0.14)',
                      color: '#fca5a5',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  >
                    <X size={12} />
                  </button>
                )}

                <input
                  type="text"
                  value={reverseVideoNote}
                  disabled={reverseVideoAnalyzing}
                  onChange={(e) => setReverseVideoNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleAnalyzeReverseVideo();
                    }
                  }}
                  placeholder="Mô tả thêm về chủ đề / sản phẩm muốn làm lại (tuỳ chọn)..."
                  style={{
                    flex: '1 1 180px',
                    minWidth: '150px',
                    background: 'rgba(255, 255, 255, 0.04)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderRadius: '999px',
                    padding: '6px 12px',
                    color: '#f8fafc',
                    fontSize: '0.76rem',
                    outline: 'none',
                  }}
                />

                <button
                  type="button"
                  disabled={reverseVideoAnalyzing}
                  onClick={handleAnalyzeReverseVideo}
                  style={{
                    padding: '6px 15px',
                    borderRadius: '999px',
                    border: '1px solid rgba(251, 191, 36, 0.5)',
                    background: reverseVideoAnalyzing
                      ? 'rgba(245, 158, 11, 0.25)'
                      : 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)',
                    color: '#fff',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: reverseVideoAnalyzing ? 'default' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    boxShadow: '0 2px 12px rgba(245, 158, 11, 0.3)',
                  }}
                >
                  {reverseVideoAnalyzing ? (
                    <>
                      <Loader size={14} className="spin" />
                      <span>Đang cắt cảnh &amp; tách Prompt...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles size={14} />
                      <span>Bóc tách Prompt</span>
                    </>
                  )}
                </button>
              </div>
                </div>
              )}
            </div>
          ) : activeComposerToolId === 'mother-in-law' ? (
            /* Luồng Mẹ chồng nàng dâu 1 nút duy nhất: Ấn Tạo Video -> Tự tạo kịch bản 6 cảnh -> Tự dựng video luôn */
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                padding: '4px 2px 2px',
              }}
            >
              {(() => {
                const isJobRunning = Boolean(
                  quickDramaJob && quickDramaJob.status !== 'completed' && quickDramaJob.status !== 'failed'
                );
                const isBusyAll = quickDramaGeneratingScript || quickDramaCreatingVideo || isJobRunning;
                const rawProg = Number(quickDramaJob?.progress) || 0;
                const normalizedProg = rawProg > 0 && rawProg <= 1 ? Math.round(rawProg * 100) : Math.round(rawProg);
                const isGeneratingScriptStep = quickDramaGeneratingScript || quickDramaJob?.status === 'generating_script';
                const displayPercent = isGeneratingScriptStep
                  ? 8
                  : quickDramaCreatingVideo
                  ? 14
                  : Math.max(15, Math.min(99, normalizedProg || 15));
                const scenesList =
                  Array.isArray(quickDramaJob?.scenes) && quickDramaJob.scenes.length > 0
                    ? quickDramaJob.scenes
                    : Array.isArray(quickDramaScript?.scenes)
                    ? quickDramaScript.scenes
                    : [];
                const activeSceneIndex = scenesList.findIndex(
                  (s) => s?.status !== 'completed' && !s?.videoUrl
                );

                if (isBusyAll) {
                  return (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        padding: '6px 8px',
                        borderRadius: '14px',
                        background: 'rgba(15, 23, 42, 0.65)',
                        border: '1px solid rgba(56, 189, 248, 0.25)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '7px',
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          <Loader size={15} className="spin-loader" style={{ color: '#38bdf8', flexShrink: 0 }} />
                          <span
                            style={{
                              fontSize: '0.78rem',
                              fontWeight: 700,
                              color: '#e0f2fe',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {isGeneratingScriptStep
                              ? 'Bước 1/2: Đang tự động viết kịch bản 6 cảnh...'
                              : quickDramaCreatingVideo
                              ? `Bước 2/2: Đang khởi tạo dựng phim "${quickDramaScript?.title || 'Mẹ chồng nàng dâu'}"...`
                              : `Đang dựng: ${quickDramaJob?.title || quickDramaScript?.title || 'Mẹ chồng nàng dâu'} (Tập ${quickDramaJob?.episodeNumber || 1})`}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                          <span
                            style={{
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              color: '#38bdf8',
                              background: 'rgba(56, 189, 248, 0.12)',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              border: '1px solid rgba(56, 189, 248, 0.25)',
                            }}
                          >
                            {displayPercent}%
                          </span>
                          <button
                            type="button"
                            disabled={quickDramaCancelling}
                            onClick={handleQuickDramaStop}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '4px 10px',
                              borderRadius: '999px',
                              border: '1px solid rgba(248, 113, 113, 0.45)',
                              background: 'rgba(239, 68, 68, 0.18)',
                              color: '#fca5a5',
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              cursor: quickDramaCancelling ? 'default' : 'pointer',
                              opacity: quickDramaCancelling ? 0.6 : 1,
                            }}
                          >
                            <span
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '999px',
                                background: '#f87171',
                                display: 'inline-block',
                              }}
                            />
                            {quickDramaCancelling ? 'Đang dừng...' : 'Dừng'}
                          </button>
                        </div>
                      </div>

                      <div
                        style={{
                          width: '100%',
                          height: '6px',
                          borderRadius: '999px',
                          background: 'rgba(255, 255, 255, 0.08)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${displayPercent}%`,
                            height: '100%',
                            borderRadius: '999px',
                            background: 'linear-gradient(90deg, #06b6d4 0%, #3b82f6 50%, #ec4899 100%)',
                            transition: 'width 0.4s ease',
                          }}
                        />
                      </div>

                      {scenesList.length > 0 && (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                            gap: '4px 10px',
                            maxHeight: '96px',
                            overflowY: 'auto',
                            paddingTop: '2px',
                          }}
                        >
                          {scenesList.map((sc, idx) => {
                            const scStatus = sc?.status || 'pending';
                            const isDone = scStatus === 'completed' || Boolean(sc?.videoUrl);
                            const isFailed = scStatus === 'failed';
                            const isCurrent = !isDone && !isFailed && idx === activeSceneIndex;
                            const stepText = isDone
                              ? 'Hoàn tất'
                              : isFailed
                              ? 'Lỗi'
                              : sc?.endImageUrl
                              ? 'Đang dựng video...'
                              : sc?.startImageUrl || sc?.imageUrl
                              ? 'Đang tạo ảnh cuối...'
                              : isCurrent
                              ? 'Đang tạo ảnh đầu...'
                              : 'Chờ tới lượt';
                            return (
                              <div
                                key={idx}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: '6px',
                                  fontSize: '0.7rem',
                                  padding: '2px 4px',
                                  borderRadius: '6px',
                                  background: isCurrent ? 'rgba(56, 189, 248, 0.08)' : 'transparent',
                                }}
                              >
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    minWidth: 0,
                                    color: isDone ? '#6ee7b7' : isCurrent ? '#e0f2fe' : '#94a3b8',
                                    fontWeight: isCurrent || isDone ? 600 : 400,
                                  }}
                                >
                                  {isDone ? (
                                    <Check size={12} style={{ color: '#34d399', flexShrink: 0 }} />
                                  ) : isFailed ? (
                                    <X size={12} style={{ color: '#f87171', flexShrink: 0 }} />
                                  ) : isCurrent ? (
                                    <Loader size={12} className="spin-loader" style={{ color: '#38bdf8', flexShrink: 0 }} />
                                  ) : (
                                    <span style={{ width: '12px', textAlign: 'center', color: '#64748b', flexShrink: 0 }}>•</span>
                                  )}
                                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    Cảnh {idx + 1}: {sc?.title || ''}
                                  </span>
                                </span>
                                <span
                                  style={{
                                    flexShrink: 0,
                                    fontSize: '0.66rem',
                                    color: isDone ? '#34d399' : isFailed ? '#f87171' : isCurrent ? '#7dd3fc' : '#64748b',
                                    fontWeight: isCurrent || isDone ? 600 : 400,
                                  }}
                                >
                                  {stepText}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {quickDramaError && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          padding: '6px 10px',
                          borderRadius: '10px',
                          background: 'rgba(239, 68, 68, 0.12)',
                          border: '1px solid rgba(248, 113, 113, 0.3)',
                          color: '#fca5a5',
                          fontSize: '0.74rem',
                          fontWeight: 600,
                        }}
                      >
                        <span>⚠️ {quickDramaError}</span>
                        <button
                          type="button"
                          onClick={() => setQuickDramaError(null)}
                          style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer', fontSize: '0.9rem', lineHeight: 1 }}
                        >
                          ×
                        </button>
                      </div>
                    )}

                    {quickDramaJob && quickDramaJob.status === 'completed' && quickDramaJob.finalUrl && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                          padding: '6px 10px',
                          borderRadius: '11px',
                          background: 'rgba(16, 185, 129, 0.12)',
                          border: '1px solid rgba(52, 211, 153, 0.3)',
                        }}
                      >
                        <span style={{ fontSize: '0.76rem', fontWeight: 600, color: '#6ee7b7', flex: 1, minWidth: '150px' }}>
                          ✅ Đã tạo xong: {quickDramaJob?.title || quickDramaScript?.title || 'Mẹ chồng nàng dâu'}
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() =>
                              setActiveLightboxMedia({
                                type: 'video',
                                mediaUrl: quickDramaJob.finalUrl,
                                prompt: quickDramaJob?.title || quickDramaScript?.title || 'Mẹ chồng nàng dâu',
                              })
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '5px 10px',
                              borderRadius: '9px',
                              border: '1px solid rgba(52, 211, 153, 0.45)',
                              background: 'rgba(16, 185, 129, 0.18)',
                              color: '#6ee7b7',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Play size={12} fill="currentColor" /> Xem
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleDownload(
                                quickDramaJob.finalUrl,
                                `video_me_chong_nang_dau_tap_${quickDramaJob?.episodeNumber || 1}.mp4`
                              )
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '5px 12px',
                              borderRadius: '9px',
                              border: 'none',
                              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                              color: '#fff',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Download size={13} /> Tải Video
                          </button>
                        </div>
                      </div>
                    )}

                    <div style={{ fontSize: '0.75rem', color: canUseDramaTrial ? '#6ee7b7' : '#94a3b8', fontWeight: canUseDramaTrial ? 600 : 400, padding: '2px 2px 0' }}>
                      {canUseDramaTrial
                        ? '🎁 Quà tặng trải nghiệm: Dùng thử miễn phí 1/1 lượt tạo phim Mẹ chồng nàng dâu 6 cảnh hoàn chỉnh!'
                        : '🎬 Tự động viết kịch bản 6 cảnh & dựng video hoàn chỉnh'}
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: hasFullToolAccess ? 'space-between' : 'flex-end',
                        gap: '8px',
                        borderTop: '1px solid rgba(255,255,255,0.05)',
                        paddingTop: '6px',
                      }}
                    >
                      {hasFullToolAccess && (
                        <button
                          type="button"
                          onClick={() => {
                            window.location.hash = '#drama';
                          }}
                          style={{
                            border: '1px solid rgba(251, 191, 36, 0.32)',
                            borderRadius: '999px',
                            padding: '4px 10px',
                            fontSize: '0.7rem',
                            fontWeight: 600,
                            cursor: 'pointer',
                            background: 'rgba(251, 191, 36, 0.12)',
                            color: '#fde68a',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          📜 Xưởng kịch bản
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleQuickDramaStart}
                        aria-label="Tạo video Mẹ chồng nàng dâu"
                        title="Tạo video Mẹ chồng nàng dâu"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '32px',
                          height: '32px',
                          borderRadius: '50%',
                          border: 'none',
                          background: '#3b82f6',
                          color: '#fff',
                          cursor: 'pointer',
                          transition: 'all 0.2s',
                          padding: 0,
                          flexShrink: 0,
                        }}
                      >
                        <ArrowRight size={16} />
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>
          ) : activeComposerToolId === 'food-review' ? (
            /* Luồng Review đồ ăn: Chọn 1 hoặc nhiều ảnh đồ ăn + Tên sản phẩm + Chọn giọng (mặc định Adam) -> Ấn Tạo là viết kịch bản + tạo nhiều video + lồng giọng + ghép lại */
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                padding: '4px 2px 2px',
              }}
            >
              <input
                ref={foodReviewFileInputRef}
                type="file"
                accept="image/*"
                multiple
                style={{ display: 'none' }}
                onChange={handleFoodReviewFilesChange}
              />

              {(() => {
                const isFoodJobRunning = Boolean(
                  foodReviewJob && foodReviewJob.status !== 'completed' && foodReviewJob.status !== 'failed'
                );
                const isFoodBusy = foodReviewSubmitting || isFoodJobRunning;
                const rawProg = Number(foodReviewJob?.progress) || 0;
                const displayPercent = foodReviewSubmitting
                  ? 6
                  : Math.max(8, Math.min(99, Math.round(rawProg) || 10));
                const scenesList = Array.isArray(foodReviewJob?.scenes) ? foodReviewJob.scenes : [];
                const activeSceneIndex = scenesList.findIndex(
                  (s) => s?.status !== 'completed' && !s?.videoUrl
                );

                if (isFoodBusy) {
                  return (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        padding: '6px 8px',
                        borderRadius: '14px',
                        background: 'rgba(15, 23, 42, 0.65)',
                        border: '1px solid rgba(251, 146, 60, 0.35)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '7px',
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          <Loader size={15} className="spin-loader" style={{ color: '#fb923c', flexShrink: 0 }} />
                          <span
                            style={{
                              fontSize: '0.78rem',
                              fontWeight: 700,
                              color: '#ffedd5',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {foodReviewSubmitting
                              ? 'Đang tải ảnh món ăn & khởi tạo kịch bản Review...'
                              : foodReviewJob?.phase || `Đang dựng video Review "${foodReviewJob?.productName || foodReviewProductName}"...`}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                          <span
                            style={{
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              color: '#fdba74',
                              background: 'rgba(251, 146, 60, 0.14)',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              border: '1px solid rgba(251, 146, 60, 0.3)',
                            }}
                          >
                            {displayPercent}%
                          </span>
                          <button
                            type="button"
                            disabled={foodReviewCancelling}
                            onClick={handleFoodReviewStop}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '4px 10px',
                              borderRadius: '999px',
                              border: '1px solid rgba(248, 113, 113, 0.45)',
                              background: 'rgba(239, 68, 68, 0.18)',
                              color: '#fca5a5',
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              cursor: foodReviewCancelling ? 'default' : 'pointer',
                              opacity: foodReviewCancelling ? 0.6 : 1,
                            }}
                          >
                            <span
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '999px',
                                background: '#f87171',
                                display: 'inline-block',
                              }}
                            />
                            {foodReviewCancelling ? 'Đang dừng...' : 'Dừng'}
                          </button>
                        </div>
                      </div>

                      <div
                        style={{
                          width: '100%',
                          height: '6px',
                          borderRadius: '999px',
                          background: 'rgba(255, 255, 255, 0.08)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${displayPercent}%`,
                            height: '100%',
                            borderRadius: '999px',
                            background: 'linear-gradient(90deg, #f97316 0%, #eab308 50%, #10b981 100%)',
                            transition: 'width 0.4s ease',
                          }}
                        />
                      </div>

                      {scenesList.length > 0 && (
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                            maxHeight: '105px',
                            overflowY: 'auto',
                            paddingTop: '2px',
                          }}
                        >
                          {scenesList.map((sc, idx) => {
                            const scStatus = sc?.status || 'pending';
                            const isDone = scStatus === 'completed' || Boolean(sc?.videoUrl);
                            const isFailed = scStatus === 'failed';
                            const isCurrent = !isDone && !isFailed && idx === activeSceneIndex;
                            const stepText = isDone
                              ? 'Hoàn tất'
                              : isFailed
                              ? 'Lỗi'
                              : scStatus === 'start_image_processing'
                              ? 'Đang tạo ảnh đầu...'
                              : scStatus === 'end_image_processing' || scStatus === 'start_image_completed'
                              ? 'Đang tạo ảnh cuối...'
                              : scStatus === 'video_processing' || scStatus === 'end_image_completed'
                              ? 'Đang dựng video 8s...'
                              : scStatus === 'audio_processing'
                              ? 'Đang lồng giọng...'
                              : isCurrent
                              ? 'Đang tạo ảnh & video...'
                              : 'Chờ tới lượt';
                            return (
                              <div
                                key={idx}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: '8px',
                                  fontSize: '0.7rem',
                                  padding: '3px 6px',
                                  borderRadius: '6px',
                                  background: isCurrent ? 'rgba(251, 146, 60, 0.1)' : 'transparent',
                                }}
                              >
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    minWidth: 0,
                                    flex: 1,
                                    color: isDone ? '#6ee7b7' : isCurrent ? '#ffedd5' : '#94a3b8',
                                    fontWeight: isCurrent || isDone ? 600 : 400,
                                  }}
                                >
                                  {isDone ? (
                                    <Check size={12} style={{ color: '#34d399', flexShrink: 0 }} />
                                  ) : isFailed ? (
                                    <X size={12} style={{ color: '#f87171', flexShrink: 0 }} />
                                  ) : isCurrent ? (
                                    <Loader size={12} className="spin-loader" style={{ color: '#fb923c', flexShrink: 0 }} />
                                  ) : (
                                    <span style={{ width: '12px', textAlign: 'center', color: '#64748b', flexShrink: 0 }}>•</span>
                                  )}
                                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {sc?.title || `Cảnh ${idx + 1}`}{sc?.voiceText ? ` — "${sc.voiceText}"` : ''}
                                  </span>
                                </span>
                                <span
                                  style={{
                                    flexShrink: 0,
                                    fontSize: '0.66rem',
                                    color: isDone ? '#34d399' : isFailed ? '#f87171' : isCurrent ? '#fdba74' : '#64748b',
                                    fontWeight: isCurrent || isDone ? 600 : 400,
                                  }}
                                >
                                  {stepText}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
                    {foodReviewError && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          padding: '6px 10px',
                          borderRadius: '10px',
                          background: 'rgba(239, 68, 68, 0.12)',
                          border: '1px solid rgba(248, 113, 113, 0.3)',
                          color: '#fca5a5',
                          fontSize: '0.74rem',
                          fontWeight: 600,
                        }}
                      >
                        <span>⚠️ {foodReviewError}</span>
                        <button
                          type="button"
                          onClick={() => setFoodReviewError(null)}
                          style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer', fontSize: '0.9rem', lineHeight: 1 }}
                        >
                          ×
                        </button>
                      </div>
                    )}

                    {foodReviewJob && foodReviewJob.status === 'completed' && foodReviewJob.finalUrl && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                          padding: '6px 10px',
                          borderRadius: '11px',
                          background: 'rgba(16, 185, 129, 0.12)',
                          border: '1px solid rgba(52, 211, 153, 0.3)',
                        }}
                      >
                        <span style={{ fontSize: '0.76rem', fontWeight: 600, color: '#6ee7b7', flex: 1, minWidth: '150px' }}>
                          ✅ Đã tạo xong Review: {foodReviewJob?.productName || foodReviewProductName}
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() =>
                              setActiveLightboxMedia({
                                type: 'video',
                                mediaUrl: foodReviewJob.finalUrl,
                                prompt: `Review đồ ăn: ${foodReviewJob?.productName || foodReviewProductName || ''}`,
                              })
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '5px 10px',
                              borderRadius: '9px',
                              border: '1px solid rgba(52, 211, 153, 0.45)',
                              background: 'rgba(16, 185, 129, 0.18)',
                              color: '#6ee7b7',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Play size={12} fill="currentColor" /> Xem
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleDownload(
                                foodReviewJob.finalUrl,
                                `video_review_${foodReviewJob?.id || 'final'}.mp4`
                              )
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '5px 12px',
                              borderRadius: '9px',
                              border: 'none',
                              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                              color: '#fff',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Download size={13} /> Tải Video
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Hàng 1: Chọn ảnh đồ ăn + Nhập tên món ăn (tối giản 1 dòng giống aquaai.vn) */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {foodReviewPreviewUrls.map((url, idx) => (
                        <div
                          key={`food-img-${idx}`}
                          style={{ position: 'relative', width: '36px', height: '36px', borderRadius: '8px', flexShrink: 0 }}
                        >
                          <img
                            src={url}
                            alt={`Ảnh món ăn ${idx + 1}`}
                            style={{
                              width: '100%',
                              height: '100%',
                              objectFit: 'cover',
                              borderRadius: '8px',
                              border: '1px solid rgba(251, 146, 60, 0.45)',
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => handleRemoveFoodReviewImage(idx)}
                            style={{
                              position: 'absolute',
                              top: '-4px',
                              right: '-4px',
                              width: '14px',
                              height: '14px',
                              borderRadius: '999px',
                              background: '#ef4444',
                              color: '#fff',
                              border: '1px solid rgba(0,0,0,0.3)',
                              fontSize: '9px',
                              fontWeight: 800,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                              padding: 0,
                              lineHeight: 1,
                            }}
                            title="Xóa ảnh này"
                          >
                            ×
                          </button>
                        </div>
                      ))}

                      {foodReviewFiles.length < 5 && (
                        <button
                          type="button"
                          onClick={() => foodReviewFileInputRef.current?.click()}
                          style={{
                            height: '36px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            padding: '0 10px',
                            borderRadius: '10px',
                            border: '1px dashed rgba(251, 146, 60, 0.45)',
                            background: 'rgba(251, 146, 60, 0.08)',
                            color: '#fdba74',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            cursor: 'pointer',
                            whiteSpace: 'nowrap',
                            flexShrink: 0,
                          }}
                        >
                          <Plus size={13} />
                          <span>{foodReviewFiles.length === 0 ? 'Ảnh món ăn' : `+${foodReviewFiles.length}/5`}</span>
                        </button>
                      )}

                      <input
                        type="text"
                        value={foodReviewProductName}
                        onChange={(e) => setFoodReviewProductName(e.target.value)}
                        placeholder="Tên món ăn (VD: Chân gà sả tắc)..."
                        style={{
                          flex: '1 1 150px',
                          minWidth: '130px',
                          height: '36px',
                          padding: '0 10px',
                          borderRadius: '10px',
                          border: '1px solid rgba(255, 255, 255, 0.1)',
                          background: 'rgba(255, 255, 255, 0.04)',
                          color: '#f8fafc',
                          fontSize: '0.8rem',
                          outline: 'none',
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            handleFoodReviewStart();
                          }
                        }}
                      />
                    </div>

                    {/* Hàng Bottom: Giọng đọc gọn + Nút gửi mũi tên tròn 32x32 */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '6px',
                        borderTop: '1px solid rgba(255,255,255,0.05)',
                        paddingTop: '6px',
                      }}
                    >
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          height: '28px',
                          padding: '0 4px 0 8px',
                          borderRadius: '9px',
                          border: '1px solid rgba(255, 255, 255, 0.1)',
                          background: 'rgba(255, 255, 255, 0.04)',
                          flexShrink: 0,
                        }}
                      >
                        <select
                          value={foodReviewVoiceIndex}
                          onChange={(e) => setFoodReviewVoiceIndex(Number(e.target.value))}
                          style={{
                            background: 'transparent',
                            color: '#7dd3fc',
                            fontSize: '0.72rem',
                            fontWeight: 600,
                            border: 'none',
                            outline: 'none',
                            cursor: 'pointer',
                            maxWidth: '120px',
                          }}
                        >
                          {foodReviewVoices.map((v) => (
                            <option key={v.index} value={v.index} style={{ background: '#0f172a', color: '#f8fafc' }}>
                              {v.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={handlePreviewFoodVoice}
                          title="Nghe thử giọng đọc"
                          style={{
                            width: '20px',
                            height: '20px',
                            borderRadius: '999px',
                            border: 'none',
                            background: foodReviewPlayingSample ? 'rgba(56, 189, 248, 0.28)' : 'transparent',
                            color: '#7dd3fc',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          <Volume2 size={12} />
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={handleFoodReviewStart}
                        aria-label="Tạo video Review đồ ăn"
                        title="Tạo video Review đồ ăn"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '32px',
                          height: '32px',
                          borderRadius: '50%',
                          border: 'none',
                          background: (foodReviewFiles.length > 0 && foodReviewProductName.trim()) ? '#3b82f6' : 'rgba(59, 130, 246, 0.35)',
                          color: (foodReviewFiles.length > 0 && foodReviewProductName.trim()) ? '#fff' : '#dbeafe',
                          cursor: 'pointer',
                          transition: 'all 0.2s',
                          padding: 0,
                          flexShrink: 0,
                        }}
                      >
                        <ArrowRight size={16} />
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>
          ) : activeComposerToolId === 'fashion' ? (
            /* Luồng Thời trang trước gương: Lần đầu up 1 ảnh người mẫu lưu sẵn -> Từ lần sau chỉ cần up ảnh trang phục -> Tự thay đồ + Chọn ngẫu nhiên prompt trước gương + Ghép video */
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                padding: '4px 2px 2px',
              }}
            >
              <input
                ref={fashionModelInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handleFashionModelFileChange}
              />
              <input
                ref={fashionOutfitInputRef}
                type="file"
                accept="image/*"
                multiple
                style={{ display: 'none' }}
                onChange={handleFashionOutfitFilesChange}
              />

              {(() => {
                const isFashionJobRunning = Boolean(
                  fashionJob && fashionJob.status !== 'completed' && fashionJob.status !== 'failed'
                );
                const isFashionBusy = fashionSubmitting || isFashionJobRunning;
                const rawProg = Number(fashionJob?.progress) || 0;
                const displayPercent = fashionSubmitting
                  ? 6
                  : Math.max(8, Math.min(99, Math.round(rawProg) || 10));
                const scenesList = Array.isArray(fashionJob?.scenes) ? fashionJob.scenes : [];
                const activeSceneIndex = scenesList.findIndex(
                  (s) => s?.status !== 'completed' && !s?.videoUrl
                );
                const activeModelThumb = fashionModelPreviewUrl || fashionModelUrl;

                if (isFashionBusy) {
                  return (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        padding: '6px 8px',
                        borderRadius: '14px',
                        background: 'rgba(15, 23, 42, 0.65)',
                        border: '1px solid rgba(244, 114, 182, 0.38)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '7px',
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          <Loader size={15} className="spin-loader" style={{ color: '#f472b6', flexShrink: 0 }} />
                          <span
                            style={{
                              fontSize: '0.78rem',
                              fontWeight: 700,
                              color: '#fce7f3',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {fashionSubmitting
                              ? 'Đang tải ảnh trang phục & khởi tạo Thời trang trước gương...'
                              : fashionJob?.phase || `Đang thay đồ & dựng video "${fashionJob?.outfitName || fashionOutfitName || 'Trang phục mới'}"...`}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                          <span
                            style={{
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              color: '#f9a8d4',
                              background: 'rgba(244, 114, 182, 0.14)',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              border: '1px solid rgba(244, 114, 182, 0.3)',
                            }}
                          >
                            {displayPercent}%
                          </span>
                          <button
                            type="button"
                            disabled={fashionCancelling}
                            onClick={handleFashionMirrorStop}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '4px 10px',
                              borderRadius: '999px',
                              border: '1px solid rgba(248, 113, 113, 0.45)',
                              background: 'rgba(239, 68, 68, 0.18)',
                              color: '#fca5a5',
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              cursor: fashionCancelling ? 'default' : 'pointer',
                              opacity: fashionCancelling ? 0.6 : 1,
                            }}
                          >
                            <span
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '999px',
                                background: '#f87171',
                                display: 'inline-block',
                              }}
                            />
                            {fashionCancelling ? 'Đang dừng...' : 'Dừng'}
                          </button>
                        </div>
                      </div>

                      <div
                        style={{
                          width: '100%',
                          height: '6px',
                          borderRadius: '999px',
                          background: 'rgba(255, 255, 255, 0.08)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${displayPercent}%`,
                            height: '100%',
                            borderRadius: '999px',
                            background: 'linear-gradient(90deg, #ec4899 0%, #a855f7 50%, #10b981 100%)',
                            transition: 'width 0.4s ease',
                          }}
                        />
                      </div>

                      {scenesList.length > 0 && (
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                            maxHeight: '105px',
                            overflowY: 'auto',
                            paddingTop: '2px',
                          }}
                        >
                          {scenesList.map((sc, idx) => {
                            const scStatus = sc?.status || 'pending';
                            const isDone = scStatus === 'completed' || Boolean(sc?.videoUrl);
                            const isFailed = scStatus === 'failed';
                            const isCurrent = !isDone && !isFailed && idx === activeSceneIndex;
                            const stepText = isDone
                              ? 'Hoàn tất'
                              : isFailed
                              ? 'Lỗi'
                              : scStatus === 'start_image_processing'
                              ? 'Đang thay đồ lên mẫu...'
                              : scStatus === 'end_image_processing' || scStatus === 'start_image_completed'
                              ? 'Đang tạo ảnh cuối...'
                              : scStatus === 'video_processing' || scStatus === 'end_image_completed'
                              ? 'Đang dựng video trước gương...'
                              : isCurrent
                              ? 'Đang thay đồ & dựng video...'
                              : 'Chờ tới lượt';
                            return (
                              <div
                                key={idx}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: '8px',
                                  fontSize: '0.7rem',
                                  padding: '3px 6px',
                                  borderRadius: '6px',
                                  background: isCurrent ? 'rgba(244, 114, 182, 0.12)' : 'transparent',
                                }}
                              >
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    minWidth: 0,
                                    flex: 1,
                                    color: isDone ? '#6ee7b7' : isCurrent ? '#fce7f3' : '#94a3b8',
                                    fontWeight: isCurrent || isDone ? 600 : 400,
                                  }}
                                >
                                  {isDone ? (
                                    <Check size={12} style={{ color: '#34d399', flexShrink: 0 }} />
                                  ) : isFailed ? (
                                    <X size={12} style={{ color: '#f87171', flexShrink: 0 }} />
                                  ) : isCurrent ? (
                                    <Loader size={12} className="spin-loader" style={{ color: '#f472b6', flexShrink: 0 }} />
                                  ) : (
                                    <span style={{ width: '12px', textAlign: 'center', color: '#64748b', flexShrink: 0 }}>•</span>
                                  )}
                                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {sc?.title || `Cảnh ${idx + 1}`}{sc?.videoPrompt ? ` — ${sc.videoPrompt}` : ''}
                                  </span>
                                </span>
                                <span
                                  style={{
                                    flexShrink: 0,
                                    fontSize: '0.66rem',
                                    color: isDone ? '#34d399' : isFailed ? '#f87171' : isCurrent ? '#f9a8d4' : '#64748b',
                                    fontWeight: isCurrent || isDone ? 600 : 400,
                                  }}
                                >
                                  {stepText}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
                    {fashionError && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          padding: '6px 10px',
                          borderRadius: '10px',
                          background: 'rgba(239, 68, 68, 0.12)',
                          border: '1px solid rgba(248, 113, 113, 0.3)',
                          color: '#fca5a5',
                          fontSize: '0.74rem',
                          fontWeight: 600,
                        }}
                      >
                        <span>⚠️ {fashionError}</span>
                        <button
                          type="button"
                          onClick={() => setFashionError(null)}
                          style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer', fontSize: '0.9rem', lineHeight: 1 }}
                        >
                          ×
                        </button>
                      </div>
                    )}

                    {fashionJob && fashionJob.status === 'completed' && fashionJob.finalUrl && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                          padding: '6px 10px',
                          borderRadius: '11px',
                          background: 'rgba(16, 185, 129, 0.12)',
                          border: '1px solid rgba(52, 211, 153, 0.3)',
                        }}
                      >
                        <span style={{ fontSize: '0.76rem', fontWeight: 600, color: '#6ee7b7', flex: 1, minWidth: '150px' }}>
                          ✅ Đã tạo xong Thời trang trước gương: {fashionJob?.outfitName || fashionOutfitName || 'Trang phục mới'}
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() =>
                              setActiveLightboxMedia({
                                type: 'video',
                                mediaUrl: fashionJob.finalUrl,
                                prompt: `Thời trang trước gương: ${fashionJob?.outfitName || fashionOutfitName || 'Trang phục mới'}`,
                              })
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '5px 10px',
                              borderRadius: '9px',
                              border: '1px solid rgba(52, 211, 153, 0.45)',
                              background: 'rgba(16, 185, 129, 0.18)',
                              color: '#6ee7b7',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Play size={12} fill="currentColor" /> Xem
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleDownload(
                                fashionJob.finalUrl,
                                `video_thoi_trang_${fashionJob?.id || 'final'}.mp4`
                              )
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '5px 12px',
                              borderRadius: '9px',
                              border: 'none',
                              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                              color: '#fff',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Download size={13} /> Tải Video
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Hàng 1: Lưới 2 ô tối giản (Ảnh người mẫu | Ảnh trang phục) giống aquaai.vn */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px' }}>
                      {/* Ô 1: Ảnh người mẫu mặc định */}
                      <div
                        onClick={() => fashionModelInputRef.current?.click()}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          padding: '7px 9px',
                          borderRadius: '11px',
                          border: activeModelThumb
                            ? '1px solid rgba(52, 211, 153, 0.4)'
                            : '1px dashed rgba(244, 114, 182, 0.4)',
                          background: activeModelThumb
                            ? 'rgba(16, 185, 129, 0.08)'
                            : 'rgba(255, 255, 255, 0.03)',
                          cursor: 'pointer',
                          minWidth: 0,
                        }}
                      >
                        {activeModelThumb ? (
                          <>
                            <img
                              src={activeModelThumb}
                              alt="Mẫu mặc định"
                              style={{ width: '30px', height: '30px', borderRadius: '7px', objectFit: 'cover', flexShrink: 0 }}
                            />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#6ee7b7', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {fashionModelSaving ? 'Đang lưu...' : 'Mẫu đã lưu'}
                              </div>
                              <div style={{ fontSize: '0.64rem', color: '#94a3b8' }}>Chạm để đổi</div>
                            </div>
                          </>
                        ) : (
                          <>
                            <div style={{ width: '30px', height: '30px', borderRadius: '7px', background: 'rgba(244, 114, 182, 0.14)', color: '#f472b6', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                              <Plus size={14} />
                            </div>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#f1f5f9', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                Ảnh người mẫu
                              </div>
                              <div style={{ fontSize: '0.64rem', color: '#94a3b8' }}>Lưu 1 lần đầu</div>
                            </div>
                          </>
                        )}
                      </div>

                      {/* Ô 2: Ảnh trang phục (1-5 ảnh) */}
                      <div
                        onClick={() => { if (fashionOutfitFiles.length < 5) fashionOutfitInputRef.current?.click(); }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '7px 9px',
                          borderRadius: '11px',
                          border: fashionOutfitPreviewUrls.length > 0
                            ? '1px solid rgba(244, 114, 182, 0.45)'
                            : '1px dashed rgba(255, 255, 255, 0.2)',
                          background: fashionOutfitPreviewUrls.length > 0
                            ? 'rgba(244, 114, 182, 0.08)'
                            : 'rgba(255, 255, 255, 0.03)',
                          cursor: fashionOutfitFiles.length < 5 ? 'pointer' : 'default',
                          minWidth: 0,
                          overflow: 'hidden',
                        }}
                      >
                        {fashionOutfitPreviewUrls.length > 0 ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0, flex: 1, overflowX: 'auto' }}>
                            {fashionOutfitPreviewUrls.map((url, idx) => (
                              <div
                                key={`fashion-outfit-${idx}`}
                                style={{ position: 'relative', width: '30px', height: '30px', borderRadius: '7px', flexShrink: 0 }}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <img
                                  src={url}
                                  alt={`Trang phục ${idx + 1}`}
                                  style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '7px' }}
                                />
                                <button
                                  type="button"
                                  onClick={() => handleRemoveFashionOutfitImage(idx)}
                                  style={{
                                    position: 'absolute',
                                    top: '-3px',
                                    right: '-3px',
                                    width: '13px',
                                    height: '13px',
                                    borderRadius: '999px',
                                    background: '#ef4444',
                                    color: '#fff',
                                    border: 'none',
                                    fontSize: '9px',
                                    fontWeight: 800,
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    cursor: 'pointer',
                                    padding: 0,
                                  }}
                                  title="Xóa ảnh trang phục này"
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                            {fashionOutfitFiles.length < 5 && (
                              <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#f9a8d4', whiteSpace: 'nowrap' }}>
                                +{fashionOutfitFiles.length}/5
                              </span>
                            )}
                          </div>
                        ) : (
                          <>
                            <div style={{ width: '30px', height: '30px', borderRadius: '7px', background: 'rgba(244, 114, 182, 0.14)', color: '#f472b6', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                              <Shirt size={14} />
                            </div>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#f1f5f9', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                Ảnh trang phục
                              </div>
                              <div style={{ fontSize: '0.64rem', color: '#94a3b8' }}>Chọn 1–5 ảnh</div>
                            </div>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Hàng 2: Tên trang phục tuỳ chọn gọn + Nút gửi mũi tên tròn 32x32 */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <input
                        type="text"
                        value={fashionOutfitName}
                        onChange={(e) => setFashionOutfitName(e.target.value)}
                        placeholder="Tên trang phục (tuỳ chọn, VD: Set váy tiểu thư)..."
                        style={{
                          flex: 1,
                          minWidth: 0,
                          height: '34px',
                          padding: '0 10px',
                          borderRadius: '10px',
                          border: '1px solid rgba(255, 255, 255, 0.1)',
                          background: 'rgba(255, 255, 255, 0.04)',
                          color: '#f8fafc',
                          fontSize: '0.78rem',
                          outline: 'none',
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            handleFashionMirrorStart();
                          }
                        }}
                      />

                      <button
                        type="button"
                        onClick={handleFashionMirrorStart}
                        aria-label="Tạo video Thời trang trước gương"
                        title="Tạo video Thời trang trước gương"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '32px',
                          height: '32px',
                          borderRadius: '50%',
                          border: 'none',
                          background: (activeModelThumb && fashionOutfitFiles.length > 0) ? '#3b82f6' : 'rgba(59, 130, 246, 0.35)',
                          color: (activeModelThumb && fashionOutfitFiles.length > 0) ? '#fff' : '#dbeafe',
                          cursor: 'pointer',
                          transition: 'all 0.2s',
                          padding: 0,
                          flexShrink: 0,
                        }}
                      >
                        <ArrowRight size={16} />
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>
          ) : (
            <>
          {/* Row 1: Previews for Image Mode (if any) */}
          {activeTab === 'image' && (refFiles.length > 0 || selectedRefUrls.length > 0) && (
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '4px', borderBottom: '1px solid rgba(255, 255, 255, 0.05)', paddingBottom: '8px' }}>
              {selectedRefUrls.map((url, idx) => (
                <div key={`selected-url-${idx}`} className="preview-thumbnail" style={{ width: '42px', height: '42px', borderRadius: '8px' }}>
                  <img src={url} alt="Selected Ref" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  <button type="button" onClick={() => setSelectedRefUrls(prev => prev.filter((_, i) => i !== idx))} className="remove-preview-btn">×</button>
                </div>
              ))}
              {refFiles.map((file, idx) => (
                <div key={idx} className="preview-thumbnail" style={{ width: '42px', height: '42px', borderRadius: '8px' }}>
                  <img src={URL.createObjectURL(file)} alt="Ref File" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  <button type="button" onClick={() => handleRemoveRefFile(idx)} className="remove-preview-btn">×</button>
                  {refUploadStates[idx] === 'uploading' && (
                    <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '2px', borderRadius: '8px', zIndex: 2 }}>
                      <Loader size={12} className="spin-loader" style={{ color: '#fff' }} />
                      <span style={{ fontSize: '7px', color: '#fff', fontWeight: '700' }}>đang tải</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Row 2: Prompt Text Input (Full Width) */}
          <textarea 
            ref={promptTextareaRef}
            rows={1}
            className="prompt-textarea"
            placeholder={activeTab === 'video' ? activeComposerTool.videoPlaceholder : activeComposerTool.imagePlaceholder}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              autosizePrompt();
            }}
            onPaste={handlePaste}
            disabled={isSubmitting}
            style={{ width: '100%', background: 'transparent', border: 'none', outline: 'none', padding: '2px 0', overflowY: 'auto' }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit();
              }
            }}
          />

          {/* Row 3: Action Toolbar */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginTop: '2px', borderTop: '1px solid rgba(255,255,255,0.03)', paddingTop: '6px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: '6px' }} ref={addMenuRef}>
              {activeTab === 'video' ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
                  {/* Start Image Box */}
                  <div 
                    onClick={() => {
                      if (!startFile && !startLibraryUrl) {
                        setAddFileContext('start');
                        setShowAddMenu(true);
                      }
                    }}
                    style={{ 
                      width: '28px', 
                      height: '28px', 
                      borderRadius: '6px', 
                      border: '1px dashed rgba(255, 255, 255, 0.22)',
                      background: (startFile || startLibraryUrl) ? 'none' : 'rgba(255, 255, 255, 0.03)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      position: 'relative',
                      flexShrink: 0
                    }}
                    title="Ảnh bắt đầu (Start)"
                  >
                    {(startFile || startLibraryUrl) ? (
                      <>
                        <img src={startFile ? URL.createObjectURL(startFile) : startLibraryUrl} alt="Start Frame" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '6px' }} />
                        <button type="button" onClick={(e) => { e.stopPropagation(); setStartFile(null); setStartLibraryUrl(null); setStartUploadState(null); startUploadPromiseRef.current = null; }} className="remove-preview-btn">×</button>
                        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: 'rgba(0,0,0,0.6)', color: '#fff', fontSize: '7px', textAlign: 'center', padding: '1px 0', borderBottomLeftRadius: '6px', borderBottomRightRadius: '6px' }}>Start</div>
                        {startUploadState === 'uploading' && (
                          <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '2px', borderRadius: '6px', zIndex: 2 }}>
                            <Loader size={10} className="spin-loader" style={{ color: '#fff' }} />
                            <span style={{ fontSize: '6px', color: '#fff', fontWeight: '700' }}>đang tải</span>
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                        <Plus size={10} style={{ color: 'rgba(255,255,255,0.45)' }} />
                        <span style={{ fontSize: '7px', color: 'rgba(255,255,255,0.45)', fontWeight: 'bold' }}>Start</span>
                      </div>
                    )}
                  </div>

                  {/* End Image Box */}
                  <div 
                    onClick={() => {
                      if (!endFile && !endLibraryUrl) {
                        setAddFileContext('end');
                        setShowAddMenu(true);
                      }
                    }}
                    style={{ 
                      width: '28px', 
                      height: '28px', 
                      borderRadius: '6px', 
                      border: '1px dashed rgba(255, 255, 255, 0.22)',
                      background: (endFile || endLibraryUrl) ? 'none' : 'rgba(255, 255, 255, 0.03)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      position: 'relative',
                      flexShrink: 0
                    }}
                    title="Ảnh kết thúc (End)"
                  >
                    {(endFile || endLibraryUrl) ? (
                      <>
                        <img src={endFile ? URL.createObjectURL(endFile) : endLibraryUrl} alt="End Frame" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '6px' }} />
                        <button type="button" onClick={(e) => { e.stopPropagation(); setEndFile(null); setEndLibraryUrl(null); setEndUploadState(null); endUploadPromiseRef.current = null; }} className="remove-preview-btn">×</button>
                        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: 'rgba(0,0,0,0.6)', color: '#fff', fontSize: '7px', textAlign: 'center', padding: '1px 0', borderBottomLeftRadius: '6px', borderBottomRightRadius: '6px' }}>End</div>
                        {endUploadState === 'uploading' && (
                          <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '2px', borderRadius: '6px', zIndex: 2 }}>
                            <Loader size={10} className="spin-loader" style={{ color: '#fff' }} />
                            <span style={{ fontSize: '6px', color: '#fff', fontWeight: '700' }}>đang tải</span>
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                        <Plus size={10} style={{ color: 'rgba(255,255,255,0.45)' }} />
                        <span style={{ fontSize: '7px', color: 'rgba(255,255,255,0.45)', fontWeight: 'bold' }}>End</span>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <button 
                  type="button" 
                  className="add-file-btn" 
                  onClick={() => {
                    setAddFileContext('ref');
                    setShowAddMenu(prev => !prev);
                  }}
                  disabled={isSubmitting}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '28px', height: '28px', borderRadius: '50%', background: 'rgba(255,255,255,0.04)', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
                  title="Thêm ảnh mẫu/ảnh tham khảo"
                >
                  <Plus size={16} />
                </button>
              )}

              {showAddMenu && (
                <div style={{
                  position: 'absolute',
                  bottom: '44px',
                  left: '0',
                  background: 'rgba(20, 20, 25, 0.96)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '16px',
                  padding: '16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                  boxShadow: '0 12px 40px rgba(0,0,0,0.6)',
                  zIndex: 100,
                  width: '280px',
                  maxHeight: '360px'
                }}>
                  {/* Header */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.85rem', fontWeight: '600', color: '#fff' }}>Thêm tệp đính kèm</span>
                    <button 
                      type="button" 
                      onClick={() => setShowAddMenu(false)}
                      style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: '1rem', padding: 0 }}
                    >
                      ×
                    </button>
                  </div>

                  {/* Device Upload Button */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddMenu(false);
                      handleAddFileClick();
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px',
                      width: '100%',
                      padding: '10px 12px',
                      background: 'rgba(255,255,255,0.04)',
                      border: '1px solid rgba(255,255,255,0.08)',
                      borderRadius: '10px',
                      color: '#fff',
                      fontSize: '0.8rem',
                      fontWeight: '600',
                      cursor: 'pointer',
                      transition: 'background 0.2s'
                    }}
                    onMouseOver={(e) => e.currentTarget.style.background = 'rgba(255,255,255,0.08)'}
                    onMouseOut={(e) => e.currentTarget.style.background = 'rgba(255,255,255,0.04)'}
                  >
                    <Upload size={14} />
                    Tải lên từ thiết bị
                  </button>

                  {/* Divider */}
                  <div style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }} />

                  {/* Library Section */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, minHeight: 0 }}>
                    <span style={{ fontSize: '0.75rem', fontWeight: '500', color: 'var(--text-secondary)' }}>Chọn ảnh đã tạo gần đây:</span>
                    
                    <div style={{ 
                      display: 'grid', 
                      gridTemplateColumns: 'repeat(3, 1fr)', 
                      gap: '8px', 
                      overflowY: 'auto', 
                      flex: 1,
                      paddingRight: '2px'
                    }}>
                      {tasks.filter(t => t.status === 'completed' && t.type === 'image' && t.mediaUrl).length === 0 ? (
                        <div style={{ gridColumn: 'span 3', color: 'var(--text-secondary)', textAlign: 'center', padding: '20px 0', fontSize: '0.75rem' }}>
                          Chưa có ảnh nào trong thư viện
                        </div>
                      ) : (
                        tasks.filter(t => t.status === 'completed' && t.type === 'image' && t.mediaUrl).map((taskTask, idx) => (
                          <div 
                            key={`pop-lib-${idx}`}
                            style={{
                              position: 'relative',
                              aspectRatio: '1/1',
                              borderRadius: '8px',
                              overflow: 'hidden',
                              cursor: 'pointer',
                              border: '1.5px solid rgba(255, 255, 255, 0.05)',
                              transition: 'border-color 0.2s'
                            }}
                            onMouseOver={(e) => e.currentTarget.style.borderColor = '#3b82f6'}
                            onMouseOut={(e) => e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.05)'}
                          >
                            <img src={taskTask.mediaUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                            
                          <div 
                            onClick={() => {
                              if (addFileContext === 'start') {
                                setStartLibraryUrl(taskTask.mediaUrl);
                                setStartFile(null);
                              } else if (addFileContext === 'end') {
                                setEndLibraryUrl(taskTask.mediaUrl);
                                setEndFile(null);
                              } else {
                                setSelectedRefUrls(prev => [...prev, taskTask.mediaUrl]);
                              }
                              setShowAddMenu(false);
                            }}
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              right: 0,
                              bottom: 0,
                              background: 'rgba(0,0,0,0.5)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              opacity: 0,
                              transition: 'opacity 0.2s',
                              color: '#fff',
                              fontSize: '0.65rem',
                              fontWeight: '600'
                            }}
                            onMouseOver={(e) => e.currentTarget.style.opacity = 1}
                            onMouseOut={(e) => e.currentTarget.style.opacity = 0}
                          >
                            Chọn
                          </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="tab-selector" style={{ flexShrink: 0 }}>
              <button 
                type="button"
                className={`tab-btn ${activeTab === 'video' ? 'active' : ''}`}
                onClick={() => setActiveTab('video')}
                disabled={isSubmitting}
                style={{ padding: '4px 8px', fontSize: '0.72rem' }}
              >
                <Video size={12} /> Video
              </button>
              <button 
                type="button"
                className={`tab-btn ${activeTab === 'image' ? 'active' : ''}`}
                onClick={() => setActiveTab('image')}
                disabled={isSubmitting}
                style={{ padding: '4px 8px', fontSize: '0.72rem' }}
              >
                <ImageIcon size={12} /> Ảnh
              </button>
            </div>

            <div style={{ position: 'relative', flexShrink: 0 }} ref={ratioMenuRef}>
              <button
                type="button"
                className={`ratio-chip ${showRatioMenu ? 'active' : ''}`}
                onClick={() => { setShowDurationMenu(false); setShowRatioMenu(prev => !prev); }}
                disabled={isSubmitting}
                title="Chọn tỷ lệ"
                style={{ width: '28px', height: '28px', padding: '4px' }}
              >
                <div className="ratio-box" style={{ width: `${RATIOS.find(r => r.value === aspectRatio)?.width || 14}px`, height: `${RATIOS.find(r => r.value === aspectRatio)?.height || 14}px` }} />
              </button>

              {showRatioMenu && (
                <div style={{
                  position: 'absolute',
                  bottom: '36px',
                  left: '0',
                  background: 'rgba(20, 20, 25, 0.96)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '12px',
                  padding: '8px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  boxShadow: '0 12px 40px rgba(0,0,0,0.6)',
                  zIndex: 100
                }}>
                  {RATIOS.map(r => (
                    <button
                      key={r.value}
                      type="button"
                      onClick={() => { setAspectRatio(r.value); setShowRatioMenu(false); }}
                      disabled={isSubmitting}
                      style={{
                        display: 'flex', alignItems: 'center', gap: '8px',
                        background: aspectRatio === r.value ? 'rgba(59, 130, 246, 0.15)' : 'transparent',
                        border: 'none', borderRadius: '8px', padding: '6px 10px',
                        color: aspectRatio === r.value ? '#3b82f6' : 'var(--text-secondary)',
                        fontSize: '0.78rem', fontWeight: '600', cursor: 'pointer',
                        textAlign: 'left', whiteSpace: 'nowrap'
                      }}
                    >
                      <div className="ratio-box" style={{ width: `${r.width}px`, height: `${r.height}px` }} />
                      {r.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {activeTab === 'video' && (
              <div style={{ position: 'relative', flexShrink: 0 }} ref={durationMenuRef}>
                <button
                  type="button"
                  className={`ratio-chip ${showDurationMenu || videoDuration > 8 ? 'active' : ''}`}
                  onClick={() => { setShowRatioMenu(false); setShowAddMenu(false); setShowDurationMenu(prev => !prev); }}
                  disabled={isSubmitting}
                  title="Chọn thời lượng video (bội 8s)"
                  style={{
                    height: '28px',
                    padding: '0 8px',
                    flexDirection: 'row',
                    gap: '4px',
                    fontSize: '0.72rem',
                    fontWeight: '700',
                    whiteSpace: 'nowrap'
                  }}
                >
                  <Clock size={12} />
                  <span>{videoDuration}s</span>
                </button>

                {showDurationMenu && (
                  <div style={{
                    position: 'absolute',
                    bottom: '36px',
                    right: '0',
                    width: '224px',
                    maxWidth: 'calc(100vw - 28px)',
                    background: 'rgba(20, 20, 25, 0.98)',
                    backdropFilter: 'blur(16px)',
                    border: '1px solid rgba(255,255,255,0.1)',
                    borderRadius: '12px',
                    padding: '8px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    boxShadow: '0 12px 40px rgba(0,0,0,0.68)',
                    zIndex: 110
                  }}>
                    <div style={{ padding: '4px 8px 6px', borderBottom: '1px solid rgba(255,255,255,0.06)', marginBottom: '2px' }}>
                      <div style={{ fontSize: '0.74rem', fontWeight: '700', color: '#f8fafc' }}>Thời lượng video (bội 8s)</div>
                      <div style={{ fontSize: '0.66rem', color: 'var(--text-secondary)', marginTop: '2px' }}>AI tự chia cảnh & nối liền mạch</div>
                    </div>
                    {PROMPT_VIDEO_DURATIONS.map((opt) => {
                      const isLocked = opt.value > maxAllowedVideoDuration;
                      const isSelected = videoDuration === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={isSubmitting || isLocked}
                          onClick={() => {
                            if (isLocked) return;
                            setVideoDuration(opt.value);
                            setShowDurationMenu(false);
                          }}
                          title={isLocked ? `Cần ${opt.minTierLabel} để mở khóa` : `Chọn thời lượng ${opt.label}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            background: isSelected && !isLocked ? 'rgba(59, 130, 246, 0.18)' : 'transparent',
                            border: isSelected && !isLocked ? '1px solid rgba(59, 130, 246, 0.35)' : '1px solid transparent',
                            borderRadius: '8px',
                            padding: '6px 9px',
                            color: isLocked ? 'rgba(148, 163, 184, 0.7)' : isSelected ? '#60a5fa' : '#e2e8f0',
                            fontSize: '0.76rem',
                            fontWeight: '600',
                            cursor: isLocked ? 'not-allowed' : 'pointer',
                            opacity: isLocked ? 0.45 : 1,
                            textAlign: 'left',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                            <span>{opt.label}</span>
                            <span style={{ fontSize: '0.64rem', color: 'var(--text-secondary)', fontWeight: '500' }}>({opt.badge})</span>
                          </span>
                          {isLocked ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', fontSize: '0.64rem', color: '#fbbf24', fontWeight: '700' }}>
                              <Lock size={10} />
                              {opt.minTierLabel}
                            </span>
                          ) : isSelected ? (
                            <Check size={13} />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            </div>

            <button 
              type="submit" 
              className="submit-arrow-btn"
              disabled={!prompt.trim() || isSubmitting}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '32px', height: '32px', borderRadius: '50%', background: prompt.trim() ? '#3b82f6' : 'rgba(255,255,255,0.04)', border: 'none', color: prompt.trim() ? '#fff' : 'rgba(255,255,255,0.2)', cursor: prompt.trim() ? 'pointer' : 'default', transition: 'all 0.2s', padding: 0, flexShrink: 0 }}
            >
              {isSubmitting ? <Loader size={16} className="spin-loader" /> : <ArrowRight size={16} />}
            </button>
          </div>
            </>
          )}
        </form>

      </div>

      {/* Limit Error Alert Modal */}
      {limitError && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(0, 0, 0, 0.75)',
          backdropFilter: 'blur(8px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflowY: 'auto',
          zIndex: 10000,
          padding: '20px'
        }}>
          <div style={{
            background: '#16161a',
            border: '1px solid rgba(239, 68, 68, 0.2)',
            borderRadius: '16px',
            width: '100%',
            maxWidth: '400px',
            margin: 'auto',
            padding: '24px',
            textAlign: 'center',
            boxShadow: '0 20px 50px rgba(0, 0, 0, 0.6)',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px'
          }}>
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <div style={{ width: '48px', height: '48px', borderRadius: '50%', background: 'rgba(239, 68, 68, 0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <AlertCircle size={24} color="#ef4444" />
              </div>
            </div>
            <h3 style={{ margin: 0, fontSize: '1.2rem', color: '#fff', fontWeight: 'bold' }}>
              {limitError.isAllTime ? 'Yêu cầu nâng cấp gói cước' : `Hết lượt tạo ${limitError.type === 'video' ? 'Video' : 'Ảnh'}`}
            </h3>
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: '1.5' }}>
              {limitError.isAllTime
                ? <>Tính năng tạo {limitError.type === 'video' ? 'video' : 'ảnh'} không hỗ trợ tài khoản <strong>Free</strong>. Vui lòng nâng cấp gói để trải nghiệm tính năng này nhé! 🎬</>
                : <>Bạn đã dùng hết {limitError.current}/{limitError.limit} lượt tạo {limitError.type === 'video' ? 'Video' : 'Ảnh'} hôm nay của gói <strong>{userTier === 'free' ? 'Free' : userTier === 'hocvien' ? 'Học viên' : userTier === 'basic_69k' ? 'Cơ Bản' : userTier === 'premium_169k' ? 'Premium' : userTier === 'pro_299k' ? 'VIP (Pro)' : userTier === 'master_499k' ? 'VIP (Full Quyền)' : userTier === 'ultra_999k' ? 'Ultra 5x' : userTier}</strong>.</>
              }
            </p>
            <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
              <button 
                onClick={() => {
                  setLimitError(null);
                  setShowPricingModal(true);
                }}
                style={{ flex: 1, padding: '10px 16px', background: '#3b82f6', border: 'none', borderRadius: '8px', color: '#fff', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer' }}
              >
                Nâng cấp ngay
              </button>
              <button 
                onClick={() => setLimitError(null)}
                style={{ flex: 1, padding: '10px 16px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', color: '#ececf1', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer' }}
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pricing Modal */}
      {showPricingModal && (
        <div
          onClick={() => {
            if (!pricingModalFromExpiry) {
              setShowPricingModal(false);
              setPricingModalBanner(null);
            }
          }}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.84)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            overscrollBehavior: 'none',
            touchAction: 'none',
            zIndex: 9999,
            paddingTop: 'max(12px, env(safe-area-inset-top))',
            paddingBottom: 'max(12px, env(safe-area-inset-bottom))',
            paddingLeft: '12px',
            paddingRight: '12px',
            boxSizing: 'border-box'
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: '#16161a',
              border: (pricingModalFromExpiry || pricingModalBanner) ? '1px solid rgba(239,68,68,0.4)' : '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: '20px',
              width: '100%',
              maxWidth: '1220px',
              maxHeight: '100%',
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              touchAction: 'pan-y',
              boxShadow: (pricingModalFromExpiry || pricingModalBanner) ? '0 25px 60px rgba(239,68,68,0.25)' : '0 25px 60px rgba(0, 0, 0, 0.7)'
            }}
          >
            {/* Banner thông báo không có quyền truy cập công cụ VIP */}
            {pricingModalBanner && !pricingModalFromExpiry && (
              <div style={{
                flexShrink: 0,
                background: 'linear-gradient(135deg, rgba(239,68,68,0.18) 0%, rgba(236,72,153,0.14) 100%)',
                borderBottom: '1px solid rgba(239,68,68,0.28)',
                padding: '10px 18px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px'
              }}>
                <span style={{ fontSize: '1.1rem', flexShrink: 0 }}>🔒</span>
                <div style={{ color: '#fca5a5', fontWeight: 'bold', fontSize: '0.84rem', lineHeight: 1.35 }}>
                  {pricingModalBanner}
                </div>
              </div>
            )}

            {/* Banner hết hạn */}
            {pricingModalFromExpiry && (
              <div style={{
                flexShrink: 0,
                background: 'linear-gradient(135deg, rgba(239,68,68,0.15) 0%, rgba(251,191,36,0.1) 100%)',
                borderBottom: '1px solid rgba(239,68,68,0.2)',
                padding: '10px 18px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px'
              }}>
                <span style={{ fontSize: '1.1rem', flexShrink: 0 }}>⚠️</span>
                <div>
                  <div style={{ color: '#ef4444', fontWeight: 'bold', fontSize: '0.88rem' }}>
                    Gói {userTier === 'basic_69k' ? 'Cơ Bản' : userTier === 'premium_169k' ? 'Premium' : userTier === 'pro_299k' ? 'Pro' : (userTier === 'master_499k' || userTier === 'vip_399k') ? 'VIP' : userTier === 'ultra_999k' ? 'Ultra 5x' : userTier} của bạn đã hết hạn
                  </div>
                  <div style={{ color: 'var(--text-secondary)', fontSize: '0.76rem', marginTop: '2px' }}>
                    Gia hạn hoặc nâng cấp để tiếp tục tạo nội dung
                  </div>
                </div>
              </div>
            )}
            {/* Header (ghim cố định ở đỉnh, luôn nhìn thấy nút ×) */}
            <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '14px 18px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', background: '#16161a', zIndex: 2 }}>
              <div style={{ minWidth: 0 }}>
                <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 'bold', color: '#fff' }}>Bảng Giá Dịch Vụ meo3</h3>
                <span style={{ display: 'block', fontSize: '0.73rem', color: 'var(--text-secondary)', marginTop: '2px', lineHeight: 1.35 }}>Nâng cấp gói Pro xóa logo, VIP mở full công cụ hoặc Ultra 5x chạy 5 luồng nhanh gấp 5 lần</span>
              </div>
              {/* Chỉ hiện nút X khi KHÔNG phải từ expiry */}
              {!pricingModalFromExpiry && (
                <button
                  type="button"
                  aria-label="Đóng bảng giá"
                  onClick={() => { setShowPricingModal(false); setPricingModalFromExpiry(false); setPricingModalBanner(null); }}
                  style={{
                    width: '36px',
                    height: '36px',
                    borderRadius: '999px',
                    background: 'rgba(255, 255, 255, 0.08)',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    color: '#fff',
                    cursor: 'pointer',
                    fontSize: '1.35rem',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                    lineHeight: 1,
                    touchAction: 'manipulation'
                  }}
                >
                  ×
                </button>
              )}
            </div>

            {/* Pricing Grid Scroll Wrapper (tách khỏi display:grid để iOS/Android cuộn mượt hết item cuối) */}
            <div style={{
              flex: '1 1 auto',
              minHeight: 0,
              overflowY: 'auto',
              overflowX: 'hidden',
              WebkitOverflowScrolling: 'touch',
              overscrollBehavior: 'contain',
              touchAction: 'pan-y',
              padding: '16px 16px calc(44px + env(safe-area-inset-bottom)) 16px'
            }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px', alignContent: 'start' }}>
              
              {/* Basic Plan (69k) */}
              <div style={{
                background: 'rgba(255,255,255,0.02)',
                border: userTier === 'basic_69k' ? '2px solid #3b82f6' : '1px solid rgba(255,255,255,0.05)',
                borderRadius: '16px',
                padding: '22px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                position: 'relative'
              }}>
                {userTier === 'basic_69k' && <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.6rem', padding: '2px 6px', background: '#3b82f6', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>Đang dùng</span>}
                <div style={{ fontSize: '1rem', fontWeight: 'bold', color: '#fff' }}>Gói Cơ Bản</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px' }}>
                  <span style={{ fontSize: '1.55rem', fontWeight: '800', color: '#3b82f6' }}>69k</span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>/ tháng</span>
                </div>
                <div style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }} />
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '9px', fontSize: '0.78rem', color: 'var(--text-secondary)', flex: 1 }}>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>✓ 5 Video / ngày (tối đa 8s)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>✓ 10 Ảnh / ngày</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>✓ 5 giọng nói / ngày</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>✓ Hỗ trợ chọn ảnh thư viện</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fb923c', fontWeight: '600' }}>⚠️ Có dính logo (Watermark)</li>
                </ul>
                <button
                  onClick={() => handleSelectTierForPay('basic_69k')}
                  disabled={false}
                  style={{
                    width: '100%',
                    padding: '10px',
                    background: '#3b82f6',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#fff',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer'
                  }}
                >
                  {userTier === 'basic_69k' ? 'Gói hiện tại' : 
                   (userTier === 'premium_169k' || userTier === 'pro_299k' || userTier === 'master_499k' || userTier === 'vip_399k' || userTier === 'ultra_999k') ? 'Gói thấp hơn' : `Nâng cấp ${getUpgradeCost('basic_69k') / 1000}k`}
                </button>
              </div>

              {/* Premium Plan (199k) */}
              <div style={{
                background: 'rgba(255,255,255,0.02)',
                border: userTier === 'premium_169k' ? '2px solid #fbbf24' : '1px solid rgba(255,255,255,0.05)',
                borderRadius: '16px',
                padding: '22px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                position: 'relative',
                boxShadow: '0 8px 30px rgba(251, 191, 36, 0.12)'
              }}>
                {userTier === 'premium_169k' && <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.6rem', padding: '2px 6px', background: '#fbbf24', color: '#16161a', borderRadius: '4px', fontWeight: 'bold' }}>Đang dùng</span>}
                <div style={{ fontSize: '1rem', fontWeight: 'bold', color: '#fff' }}>Gói Premium</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px' }}>
                  <span style={{ fontSize: '1.55rem', fontWeight: '800', color: '#fbbf24' }}>199k</span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>/ tháng</span>
                </div>
                <div style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }} />
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '9px', fontSize: '0.78rem', color: 'var(--text-secondary)', flex: 1 }}>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fbbf24', fontWeight: '700' }}>✓ Không giới hạn Video (tối đa 16s)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fbbf24', fontWeight: '700' }}>✓ Không giới hạn Ảnh</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fbbf24', fontWeight: '700' }}>✓ Không giới hạn Giọng nói</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#38bdf8', fontWeight: '700' }}>✓ Mở khóa Tạo Prompt & Video thành Prompt</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>✓ Hỗ trợ ưu tiên tốc độ cao</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fb923c', fontWeight: '600' }}>⚠️ Có dính logo (Watermark)</li>
                </ul>
                <button
                  onClick={() => handleSelectTierForPay('premium_169k')}
                  disabled={false}
                  style={{
                    width: '100%',
                    padding: '10px',
                    background: 'linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%)',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#16161a',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer'
                  }}
                >
                  {userTier === 'premium_169k' ? 'Gói hiện tại' : 
                   (userTier === 'pro_299k' || userTier === 'master_499k' || userTier === 'vip_399k' || userTier === 'ultra_999k') ? 'Gói thấp hơn' : `Nâng cấp +${getUpgradeCost('premium_169k') / 1000}k`}
                </button>
              </div>

              {/* Pro Plan (299k - Xóa Watermark) */}
              <div style={{
                background: 'linear-gradient(180deg, rgba(16,185,129,0.08) 0%, rgba(6,182,212,0.04) 100%)',
                border: userTier === 'pro_299k' ? '2px solid #10b981' : '1.5px solid rgba(16,185,129,0.4)',
                borderRadius: '16px',
                padding: '22px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                position: 'relative',
                boxShadow: '0 8px 30px rgba(16, 185, 129, 0.16)'
              }}>
                {userTier === 'pro_299k' ? (
                  <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.6rem', padding: '2px 6px', background: '#10b981', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>Đang dùng</span>
                ) : (
                  <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.58rem', padding: '2px 7px', background: 'linear-gradient(135deg, #10b981 0%, #06b6d4 100%)', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>XÓA WATERMARK</span>
                )}
                <div style={{ fontSize: '1rem', fontWeight: 'bold', color: '#fff' }}>Gói Pro</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px' }}>
                  <span style={{ fontSize: '1.55rem', fontWeight: '800', color: '#34d399' }}>299k</span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>/ tháng</span>
                </div>
                <div style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }} />
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '9px', fontSize: '0.78rem', color: 'var(--text-secondary)', flex: 1 }}>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#34d399', fontWeight: '700' }}>✓ Không giới hạn Video (dài đến 48s)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#34d399', fontWeight: '700' }}>✓ Không giới hạn Ảnh</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#34d399', fontWeight: '700' }}>✓ Không giới hạn Giọng nói</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fff', fontWeight: '800' }}>✨ Không dính logo (Xóa Watermark 100%)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#38bdf8', fontWeight: '700' }}>✓ Mở khóa Tạo Prompt & Video thành Prompt</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>✓ Hỗ trợ ưu tiên tốc độ cao</li>
                </ul>
                <button
                  onClick={() => handleSelectTierForPay('pro_299k')}
                  disabled={false}
                  style={{
                    width: '100%',
                    padding: '10px',
                    background: 'linear-gradient(135deg, #10b981 0%, #06b6d4 100%)',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#fff',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    boxShadow: '0 4px 14px rgba(16, 185, 129, 0.3)'
                  }}
                >
                  {userTier === 'pro_299k' ? 'Gói hiện tại' :
                   (userTier === 'master_499k' || userTier === 'vip_399k' || userTier === 'ultra_999k') ? 'Gói thấp hơn' : `Nâng cấp +${getUpgradeCost('pro_299k') / 1000}k`}
                </button>
              </div>

              {/* VIP Plan (499k) */}
              <div style={{
                background: 'linear-gradient(180deg, rgba(236,72,153,0.08) 0%, rgba(139,92,246,0.05) 100%)',
                border: (userTier === 'master_499k' || userTier === 'vip_399k') ? '2px solid #ec4899' : '1.5px solid rgba(236,72,153,0.45)',
                borderRadius: '16px',
                padding: '22px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                position: 'relative',
                boxShadow: '0 8px 32px rgba(236, 72, 153, 0.22)'
              }}>
                {(userTier === 'master_499k' || userTier === 'vip_399k') ? (
                  <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.6rem', padding: '2px 6px', background: '#ec4899', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>Đang dùng</span>
                ) : (
                  <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.58rem', padding: '2px 7px', background: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>MỞ HẾT QUYỀN</span>
                )}
                <div style={{ fontSize: '1rem', fontWeight: 'bold', color: '#fff' }}>Gói VIP</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px' }}>
                  <span style={{ fontSize: '1.55rem', fontWeight: '800', color: '#f472b6' }}>499k</span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>/ tháng</span>
                </div>
                <div style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }} />
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '9px', fontSize: '0.78rem', color: 'var(--text-secondary)', flex: 1 }}>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#f472b6', fontWeight: '700' }}>✓ Không giới hạn Video (dài đến 48s), Ảnh & Giọng nói</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#34d399', fontWeight: '800' }}>✨ Không dính logo (Xóa Watermark 100%)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#f472b6', fontWeight: '700' }}>✓ Mở khóa Tạo Prompt, Video thành Prompt, Mẹ chồng nàng dâu, Review đồ ăn, Thời trang...</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fff', fontWeight: '700' }}>✓ Mở hết quyền toàn bộ công cụ VIP</li>
                </ul>
                <button
                  onClick={() => handleSelectTierForPay('master_499k')}
                  disabled={false}
                  style={{
                    width: '100%',
                    padding: '10px',
                    background: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#fff',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    boxShadow: '0 4px 16px rgba(236, 72, 153, 0.35)'
                  }}
                >
                  {(userTier === 'master_499k' || userTier === 'vip_399k') ? 'Gói hiện tại' :
                   userTier === 'ultra_999k' ? 'Gói thấp hơn' : `Nâng cấp +${getUpgradeCost('master_499k') / 1000}k`}
                </button>
              </div>

              {/* Ultra 5x Plan (999k - Nhanh gấp 5 lần) */}
              <div style={{
                background: 'linear-gradient(180deg, rgba(249,115,22,0.14) 0%, rgba(239,68,68,0.06) 100%)',
                border: userTier === 'ultra_999k' ? '2px solid #f97316' : '1.5px solid rgba(249,115,22,0.55)',
                borderRadius: '16px',
                padding: '22px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                position: 'relative',
                boxShadow: '0 10px 36px rgba(249, 115, 22, 0.28)'
              }}>
                {userTier === 'ultra_999k' ? (
                  <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.6rem', padding: '2px 6px', background: '#f97316', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>Đang dùng</span>
                ) : (
                  <span style={{ position: 'absolute', top: '12px', right: '12px', fontSize: '0.58rem', padding: '2px 7px', background: 'linear-gradient(135deg, #f97316 0%, #ef4444 100%)', color: '#fff', borderRadius: '4px', fontWeight: 'bold' }}>⚡ NHANH GẤP 5 LẦN</span>
                )}
                <div style={{ fontSize: '1rem', fontWeight: 'bold', color: '#fff' }}>Gói Ultra 5x</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px' }}>
                  <span style={{ fontSize: '1.55rem', fontWeight: '800', color: '#fb923c' }}>999k</span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>/ tháng</span>
                </div>
                <div style={{ borderBottom: '1px solid rgba(255,255,255,0.1)' }} />
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '9px', fontSize: '0.78rem', color: 'var(--text-secondary)', flex: 1 }}>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fdba74', fontWeight: '800' }}>⚡ Tốc độ nhanh gấp 5 lần (mở 5 luồng song song)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fbbf24', fontWeight: '700' }}>🚀 Ưu tiên hàng đợi & gen song song Mẹ chồng nàng dâu + Thời trang</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#34d399', fontWeight: '800' }}>✨ Không dính logo (Xóa Watermark 100%)</li>
                  <li style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#fff', fontWeight: '700' }}>✓ Mở full 100% công cụ & không giới hạn Video (dài đến 48s), Ảnh, Giọng nói</li>
                </ul>
                <button
                  onClick={() => handleSelectTierForPay('ultra_999k')}
                  disabled={false}
                  style={{
                    width: '100%',
                    padding: '10px',
                    background: 'linear-gradient(135deg, #f97316 0%, #ef4444 50%, #f59e0b 100%)',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#fff',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    boxShadow: '0 4px 18px rgba(249, 115, 22, 0.42)'
                  }}
                >
                  {userTier === 'ultra_999k' ? 'Gói hiện tại' : `Nâng cấp +${getUpgradeCost('ultra_999k') / 1000}k`}
                </button>
              </div>
            </div>
            </div>
          </div>
        </div>
      )}

      {/* QR Payment Modal */}
      {selectedTierForPay && (
        <div
          onClick={() => setSelectedTierForPay(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.86)',
            backdropFilter: 'blur(10px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            overscrollBehavior: 'none',
            touchAction: 'none',
            zIndex: 10005,
            paddingTop: 'max(12px, env(safe-area-inset-top))',
            paddingBottom: 'max(12px, env(safe-area-inset-bottom))',
            paddingLeft: '12px',
            paddingRight: '12px',
            boxSizing: 'border-box'
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: '#16161a',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: '20px',
              width: '100%',
              maxWidth: '580px',
              maxHeight: '100%',
              minHeight: 0,
              boxShadow: '0 25px 60px rgba(0, 0, 0, 0.7)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              touchAction: 'pan-y'
            }}
          >
            {/* Header */}
            <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '14px 18px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', background: '#16161a' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 'bold', color: '#fff' }}>Thanh toán quét mã QR VietQR</h3>
              <button 
                type="button" 
                aria-label="Đóng thanh toán"
                onClick={() => setSelectedTierForPay(null)}
                style={{
                  width: '36px',
                  height: '36px',
                  borderRadius: '999px',
                  background: 'rgba(255, 255, 255, 0.08)',
                  border: '1px solid rgba(255, 255, 255, 0.14)',
                  color: '#fff',
                  cursor: 'pointer',
                  fontSize: '1.35rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  lineHeight: 1,
                  touchAction: 'manipulation'
                }}
              >
                ×
              </button>
            </div>

            {/* Body */}
            <div style={{ padding: '20px 20px calc(36px + env(safe-area-inset-bottom)) 20px', display: 'flex', flexDirection: 'column', gap: '20px', overflowY: 'auto', overflowX: 'hidden', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', touchAction: 'pan-y', flex: '1 1 auto', minHeight: 0 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '24px', alignItems: 'center', justifyContent: 'center' }}>
                {/* VietQR Code Image */}
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px' }}>
                  <div style={{ padding: '12px', background: '#fff', borderRadius: '16px', boxShadow: '0 8px 30px rgba(0,0,0,0.3)', width: '200px', height: '200px', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {qrLoading && (
                      <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff', borderRadius: '16px' }}>
                        <Loader size={24} className="spin-loader" style={{ color: '#3b82f6' }} />
                      </div>
                    )}
                    <img 
                      src={`https://img.vietqr.io/image/OCB-CASS26030609-compact.png?amount=${getUpgradeCost(selectedTierForPay)}&addInfo=${encodeURIComponent(pendingPayment ? pendingPayment.code : 'VE')}&accountName=VAN%20THI%20HANG`} 
                      alt="VietQR Payment Code" 
                      onLoad={() => setQrLoading(false)}
                      style={{ width: '100%', height: '100%', objectFit: 'contain', opacity: qrLoading ? 0 : 1, transition: 'opacity 0.2s' }} 
                    />
                  </div>
                  <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>Mở App Ngân hàng để quét mã VietQR</span>
                </div>

                {/* Account details */}
                <div style={{ flex: 1, minWidth: '220px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Ngân hàng thụ hưởng:</span>
                    <span style={{ color: '#fff', fontWeight: '600' }}>OCB (Ngân hàng Phương Đông)</span>
                  </div>
                  <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Số tài khoản:</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ color: '#fff', fontWeight: 'bold', fontSize: '0.95rem' }}>CASS26030609</span>
                      <button type="button" onClick={() => handleCopyText('CASS26030609')} style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '4px', padding: '2px 6px', fontSize: '0.65rem', color: '#3b82f6', cursor: 'pointer', fontWeight: 'bold' }}>Copy</button>
                    </div>
                  </div>
                  <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Tên người thụ hưởng:</span>
                    <span style={{ color: '#fff', fontWeight: '600' }}>VAN THI HANG</span>
                  </div>
                  <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Số tiền chuyển khoản:</span>
                    <span style={{ color: '#3b82f6', fontWeight: '800', fontSize: '1.05rem' }}>{getUpgradeCost(selectedTierForPay).toLocaleString('vi-VN')}đ</span>
                  </div>
                  <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ color: 'var(--text-secondary)' }}>Nội dung chuyển khoản (Bắt buộc):</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ color: '#fbbf24', fontWeight: 'bold', fontFamily: 'monospace', fontSize: '0.85rem', background: 'rgba(251,191,36,0.06)', padding: '4px 6px', borderRadius: '4px', border: '1px dashed rgba(251,191,36,0.2)' }}>{pendingPayment ? pendingPayment.code : 'VE'}</span>
                      <button type="button" onClick={() => handleCopyText(pendingPayment ? pendingPayment.code : 'VE')} style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '4px', padding: '2px 6px', fontSize: '0.65rem', color: '#fbbf24', cursor: 'pointer', fontWeight: 'bold' }}>Copy</button>
                    </div>
                  </div>
                </div>
              </div>

              {copiedText && (
                <div style={{ fontSize: '0.75rem', color: '#10b981', textAlign: 'center', fontWeight: '600', padding: '4px', background: 'rgba(16,185,129,0.06)', borderRadius: '6px' }}>Đã sao chép thành công vào khay nhớ tạm!</div>
              )}

              <div style={{ borderBottom: '1px solid rgba(255,255,255,0.05)', marginTop: '8px' }} />

              {/* Waiting status */}
              <div style={{ padding: '12px 20px', background: 'rgba(59,130,246,0.1)', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', border: '1px solid rgba(59,130,246,0.2)' }}>
                <Loader size={20} className="spin-loader" style={{ color: '#3b82f6' }} />
                <span style={{ fontSize: '0.85rem', color: '#3b82f6', fontWeight: '600' }}>Hệ thống đang chờ nhận tiền. Vui lòng giữ nguyên màn hình này. Tự động duyệt trong 1-3 phút.</span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'center' }}>
                <button onClick={() => setSelectedTierForPay(null)} style={{ padding: '10px 20px', background: 'transparent', border: 'none', color: 'var(--text-secondary)', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer', textDecoration: 'underline' }}>Đóng (Sẽ thanh toán sau)</button>
              </div>
            </div>

          </div>
        </div>
      )}

      {/* Lightbox Media Overlay */}
      {activeLightboxMedia && (
        <div 
          onClick={() => setActiveLightboxMedia(null)}
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(5, 5, 8, 0.95)',
            backdropFilter: 'blur(20px)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            overflowY: 'auto',
            zIndex: 20000,
            padding: '16px'
          }}
        >
          {/* Main Wrapper */}
          <div 
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              height: '100%',
              maxWidth: '900px',
              display: 'flex',
              flexDirection: 'column',
              position: 'relative'
            }}
          >
            {/* Header / Actions */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 0', borderBottom: '1px solid rgba(255, 255, 255, 0.05)', marginBottom: '12px' }}>
              <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-secondary)' }}>Chi Tiết Tác Phẩm</span>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button 
                  onClick={() => handleDownload(activeLightboxMedia.mediaUrl, `${activeLightboxMedia.type}_detail.${activeLightboxMedia.type === 'video' ? 'mp4' : 'jpg'}`)}
                  style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', padding: '8px 16px', fontSize: '0.78rem', color: '#fff', cursor: 'pointer', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <Download size={13} /> Tải Xuống
                </button>
                <button 
                  onClick={() => setActiveLightboxMedia(null)}
                  style={{ background: 'rgba(255,255,255,0.06)', border: 'none', borderRadius: '50%', color: 'var(--text-secondary)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', width: '32px', height: '32px' }}
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {/* Media Render Container - Flex: 1 to maximize height */}
            <div style={{ 
              flex: '1', 
              minHeight: 0, 
              width: '100%',
              display: 'flex', 
              alignItems: 'center', 
              justifyContent: 'center',
              background: '#020204',
              borderRadius: '16px',
              padding: '8px'
            }}>
              {activeLightboxMedia.type === 'video' ? (
                <video 
                  src={activeLightboxMedia.mediaUrl} 
                  controls 
                  autoPlay 
                  loop 
                  playsInline 
                  style={{ maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto', objectFit: 'contain', borderRadius: '12px', boxShadow: '0 10px 40px rgba(0,0,0,0.5)' }} 
                />
              ) : (
                <img 
                  src={activeLightboxMedia.mediaUrl} 
                  alt="" 
                  style={{ maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto', objectFit: 'contain', borderRadius: '12px', boxShadow: '0 10px 40px rgba(0,0,0,0.5)' }} 
                />
              )}
            </div>

            {/* Bottom Card for Prompts and Metadata */}
            <div style={{ 
              display: 'flex', 
              flexDirection: 'column', 
              gap: '8px', 
              padding: '16px', 
              background: 'rgba(20, 20, 25, 0.6)', 
              backdropFilter: 'blur(12px)',
              border: '1px solid rgba(255, 255, 255, 0.05)', 
              borderRadius: '16px',
              marginTop: '12px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Mô tả đầy đủ (Prompt)</span>
                <button 
                  onClick={() => {
                    handleCopyText(activeLightboxMedia.prompt);
                    alert("Đã sao chép mô tả (Prompt) vào khay nhớ tạm thành công! 📋");
                  }}
                  style={{ background: 'rgba(59, 130, 246, 0.15)', border: 'none', borderRadius: '6px', color: '#3b82f6', fontSize: '0.72rem', fontWeight: 'bold', padding: '4px 8px', cursor: 'pointer' }}
                >
                  Sao Chép Prompt
                </button>
              </div>
              <div style={{ 
                fontSize: '0.8rem', 
                color: '#ececf1', 
                lineHeight: '1.4',
                maxHeight: '60px',
                overflowY: 'auto',
                fontStyle: 'italic',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word'
              }}>
                "{activeLightboxMedia.prompt}"
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.68rem', color: 'var(--text-secondary)', borderTop: '1px solid rgba(255,255,255,0.03)', paddingTop: '6px', marginTop: '2px' }}>
                <div>Định dạng: <span style={{ color: '#fff', fontWeight: '500' }}>{activeLightboxMedia.type === 'video' ? 'Video (MP4)' : 'Ảnh (JPG)'}</span></div>
                <div>Lưu trữ: <span style={{ color: '#ef4444', fontWeight: 'bold' }}>Dưới 24 giờ</span></div>
              </div>
            </div>

          </div>
        </div>
      )}
      {renderFloatingToolsButton()}
      <OnboardingGuidePopup
        userId={user?.uid || user?.id}
        isHome={Boolean(user && !isAdminView && !isAudioView && !isTryOnView && !isAutoToolView && !isDramaView)}
        blocked={Boolean(showPricingModal || selectedTierForPay || activeLightboxMedia || limitError)}
      />
    </div>
  );
}

export default App;
