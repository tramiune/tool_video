import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Play, Sparkles, X } from 'lucide-react';

const GUIDE_VIDEO_URL =
  'https://pub-88325969c41441838f0c94b9c1128072.r2.dev/assets/aquaai_huong_dan_video_tu_prompt_v2.mp4';

const STORAGE_PREFIX = 'onboarding_long_video_guide_seen_v1_';
const NEW_ACCOUNT_WINDOW_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 10 * 60 * 1000;

function hasSeenGuide(userId) {
  const key = `${STORAGE_PREFIX}${userId}`;
  try {
    if (window.localStorage.getItem(key) === '1') return true;
  } catch (_) {
    // ignore restricted storage
  }
  try {
    if (window.sessionStorage.getItem(key) === '1') return true;
  } catch (_) {
    // ignore restricted storage
  }
  return false;
}

function markGuideSeen(userId) {
  const key = `${STORAGE_PREFIX}${userId}`;
  try {
    window.localStorage.setItem(key, '1');
  } catch (_) {
    // ignore restricted storage
  }
  try {
    window.sessionStorage.setItem(key, '1');
  } catch (_) {
    // ignore restricted storage
  }
}

export default function OnboardingGuidePopup({ userId, createdAt, blocked = false }) {
  const [showPrompt, setShowPrompt] = useState(false);
  const [showVideo, setShowVideo] = useState(false);
  const [videoAspect, setVideoAspect] = useState('portrait');

  useEffect(() => {
    if (!userId || !createdAt || blocked) return;
    if (typeof window === 'undefined') return;
    if (hasSeenGuide(userId)) return;

    const createdMs = new Date(createdAt).getTime();
    if (Number.isNaN(createdMs)) return;

    const ageMs = Date.now() - createdMs;
    if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > NEW_ACCOUNT_WINDOW_MS) return;

    const timer = window.setTimeout(() => {
      if (hasSeenGuide(userId)) return;
      markGuideSeen(userId);
      setShowPrompt(true);
    }, 1200);

    return () => window.clearTimeout(timer);
  }, [userId, createdAt, blocked]);

  useEffect(() => {
    if (!showPrompt && !showVideo) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setShowPrompt(false);
        setShowVideo(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showPrompt, showVideo]);

  if (typeof document === 'undefined') return null;
  if (!showPrompt && !showVideo) return null;

  if (showVideo) {
    const maxWidth =
      videoAspect === 'landscape' ? '896px' : videoAspect === 'square' ? '576px' : '448px';

    return createPortal(
      <div
        onClick={() => setShowVideo(false)}
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 100070,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0, 0, 0, 0.9)',
          backdropFilter: 'blur(6px)',
          padding: '16px',
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'relative',
            width: '100%',
            maxWidth,
            maxHeight: '92vh',
            background: 'rgba(4, 12, 20, 0.96)',
            borderRadius: '18px',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.7)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            padding: '12px',
          }}
        >
          <div
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              padding: '0 4px 10px 4px',
            }}
          >
            <span
              style={{
                fontSize: '0.85rem',
                fontWeight: 600,
                color: '#a5f3fc',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              Hướng dẫn làm video dài &amp; đồng bộ nhân vật
            </span>
            <button
              type="button"
              onClick={() => setShowVideo(false)}
              aria-label="Đóng video hướng dẫn"
              style={{
                width: '32px',
                height: '32px',
                borderRadius: '999px',
                background: 'rgba(255, 255, 255, 0.1)',
                border: 'none',
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              <X size={16} />
            </button>
          </div>
          <video
            src={GUIDE_VIDEO_URL}
            controls
            controlsList="nodownload"
            autoPlay
            playsInline
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.videoWidth && v.videoHeight) {
                if (v.videoWidth > v.videoHeight) setVideoAspect('landscape');
                else if (v.videoWidth === v.videoHeight) setVideoAspect('square');
                else setVideoAspect('portrait');
              }
            }}
            style={{
              maxHeight: '78vh',
              width: 'auto',
              maxWidth: '100%',
              objectFit: 'contain',
              borderRadius: '12px',
              background: '#000',
            }}
          />
        </div>
      </div>,
      document.body
    );
  }

  return createPortal(
    <div
      onClick={() => setShowPrompt(false)}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 100060,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0, 0, 0, 0.65)',
        backdropFilter: 'blur(3px)',
        padding: '16px',
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="meo3-onboarding-guide-title"
        onClick={(e) => e.stopPropagation()}
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: '384px',
          borderRadius: '18px',
          background: '#041421',
          border: '1px solid rgba(34, 211, 238, 0.32)',
          boxShadow: '0 18px 50px rgba(0, 0, 0, 0.68), 0 0 32px rgba(34, 211, 238, 0.14)',
          padding: '20px',
          color: '#f1f5f9',
          boxSizing: 'border-box',
        }}
      >
        <button
          type="button"
          onClick={() => setShowPrompt(false)}
          aria-label="Đóng"
          style={{
            position: 'absolute',
            top: '14px',
            right: '14px',
            width: '28px',
            height: '28px',
            borderRadius: '999px',
            background: 'rgba(255, 255, 255, 0.06)',
            border: 'none',
            color: '#94a3b8',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          <X size={15} />
        </button>

        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            borderRadius: '999px',
            background: 'rgba(6, 182, 212, 0.16)',
            border: '1px solid rgba(34, 211, 238, 0.3)',
            padding: '4px 10px',
            fontSize: '11px',
            fontWeight: 600,
            color: '#67e8f9',
            marginBottom: '12px',
          }}
        >
          <Sparkles size={12} />
          <span>Hướng dẫn cho bạn mới</span>
        </div>

        <h3
          id="meo3-onboarding-guide-title"
          style={{
            margin: 0,
            paddingRight: '24px',
            fontSize: '1rem',
            fontWeight: 700,
            color: '#ffffff',
            lineHeight: 1.4,
          }}
        >
          Bạn có muốn xem hướng dẫn làm video dài và đồng bộ nhân vật không?
        </h3>

        <p
          style={{
            margin: '8px 0 0 0',
            fontSize: '0.78rem',
            color: 'rgba(203, 213, 225, 0.85)',
            lineHeight: 1.55,
          }}
        >
          Video hướng dẫn ngắn giúp bạn nắm nhanh cách tạo video dài và giữ đồng bộ nhân vật xuyên suốt.
        </p>

        <div
          style={{
            marginTop: '16px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <button
            type="button"
            onClick={() => {
              setShowPrompt(false);
              setShowVideo(true);
            }}
            style={{
              flex: 1,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              borderRadius: '12px',
              background: 'linear-gradient(90deg, #22d3ee 0%, #38bdf8 100%)',
              border: 'none',
              color: '#00131e',
              fontWeight: 700,
              fontSize: '0.86rem',
              padding: '10px 14px',
              boxShadow: '0 0 20px rgba(34, 211, 238, 0.28)',
              cursor: 'pointer',
            }}
          >
            <Play size={15} fill="currentColor" />
            <span>Xem hướng dẫn</span>
          </button>
          <button
            type="button"
            onClick={() => setShowPrompt(false)}
            style={{
              borderRadius: '12px',
              background: 'rgba(255, 255, 255, 0.06)',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              color: '#cbd5e1',
              fontWeight: 500,
              fontSize: '0.86rem',
              padding: '10px 14px',
              cursor: 'pointer',
            }}
          >
            Để sau
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
