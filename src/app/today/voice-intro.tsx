'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { Button, Sheet } from '@/components/ui';
import {
  VOICE_INTRO_ASPECT,
  VOICE_INTRO_CHECK_CHIP,
  VOICE_INTRO_POSTER,
  VOICE_INTRO_VIDEO,
  checkChipAt,
  cueAt,
} from '@/lib/voice/intro';

function hasSpeechRecognition(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  return !!(w.SpeechRecognition ?? w.webkitSpeechRecognition);
}

function markSeen() {
  // keepalive: "Try it" navigates away right after; the stamp must still land.
  fetch('/api/client/voice/intro-seen', { method: 'POST', keepalive: true }).catch(() => {});
}

/**
 * One-time "New: log by voice" card with Andrew's demo video. The server
 * already decided this client should see it (flag on, client, not seen or
 * ?voice-intro=1); this only adds the browser check: no speech
 * recognition here = the mic would not work, so no card and no stamp.
 */
export function VoiceIntro({ tryHref }: { tryHref: string | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [t, setT] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    if (hasSpeechRecognition()) setOpen(true);
  }, []);

  if (!open) return null;

  function close(next: 'try' | 'dismiss') {
    videoRef.current?.pause();
    markSeen();
    setOpen(false);
    if (next === 'try' && tryHref) router.push(tryHref);
  }

  function toggle() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused || v.ended) {
      if (v.ended) v.currentTime = 0;
      // A tap is a user gesture, so sound is allowed. If the browser still
      // refuses, play muted: the captions carry it.
      v.muted = false;
      v.play().catch(() => {
        v.muted = true;
        v.play().catch(() => {});
      });
    } else {
      v.pause();
    }
  }

  const caption = started ? cueAt(t) : null;
  const chip = started && checkChipAt(t);
  const progress = duration > 0 ? Math.min(1, t / duration) : 0;

  return (
    <Sheet
      title="New: log by voice"
      subtitle="Say your sets out loud. It fills them in, you check, tap Log."
      onClose={() => close('dismiss')}
      titleClassName="font-display text-[26px] leading-none text-text"
      panelClassName="space-y-3!"
    >
      <style>{`
        .vi-frame {
          height: min(calc(100vh - 300px - env(safe-area-inset-top) - env(safe-area-inset-bottom)), 520px);
          height: min(calc(100dvh - 300px - env(safe-area-inset-top) - env(safe-area-inset-bottom)), 520px);
          aspect-ratio: ${VOICE_INTRO_ASPECT};
        }
        .vi-caption { text-shadow: 0 1px 2px rgba(0,0,0,0.9), 0 0 12px rgba(0,0,0,0.6); }
      `}</style>

      <div
        className="vi-frame relative mx-auto max-w-full overflow-hidden rounded-[var(--r-control)] border border-border bg-bg"
        onClick={toggle}
        role="button"
        tabIndex={0}
        aria-label={playing ? 'Pause video' : ended ? 'Watch again' : 'Play video'}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            toggle();
          }
        }}
      >
        <video
          ref={videoRef}
          src={VOICE_INTRO_VIDEO}
          poster={VOICE_INTRO_POSTER}
          playsInline
          preload="metadata"
          className="h-full w-full object-cover"
          onPlay={() => {
            setStarted(true);
            setPlaying(true);
            setEnded(false);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => {
            setPlaying(false);
            setEnded(true);
          }}
          onTimeUpdate={(e) => setT(e.currentTarget.currentTime)}
          onSeeked={(e) => setT(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
        />

        {/* Dim + play button first, so captions and the chip stay bright over it. */}
        {!playing && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/25">
            <span className="flex h-16 w-16 items-center justify-center rounded-full bg-primary text-bg shadow-[0_10px_40px_-8px_rgba(34,197,94,0.8)]">
              {ended ? (
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                </svg>
              ) : (
                <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="translate-x-[2px]">
                  <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.2-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" />
                </svg>
              )}
            </span>
            {ended && <span className="vi-caption text-sm font-semibold text-white">Watch again</span>}
          </div>
        )}

        {chip && (
          <div className="pointer-events-none absolute inset-x-0 top-2.5 flex justify-center px-2.5">
            <p className="flex items-start gap-1.5 rounded-[12px] border border-warn/45 bg-bg/85 px-2.5 py-1.5 text-[12px] font-semibold leading-snug text-warn backdrop-blur-sm">
              <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden="true" />
              {VOICE_INTRO_CHECK_CHIP.text}
            </p>
          </div>
        )}

        {caption && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent px-3 pb-3.5 pt-10">
            <p className="vi-caption text-center text-[15px] font-semibold leading-snug text-white">{caption}</p>
          </div>
        )}

        {started && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[3px] bg-white/15" aria-hidden="true">
            <div className="h-full bg-primary" style={{ width: `${progress * 100}%` }} />
          </div>
        )}
      </div>

      <div className="space-y-2">
        <Button variant="cta" onClick={() => close('try')}>
          Try it
        </Button>
        <Button variant="ghost" className="w-full" onClick={() => close('dismiss')}>
          Got it
        </Button>
      </div>
    </Sheet>
  );
}
