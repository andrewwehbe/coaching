'use client';

import { useEffect, useRef, type RefObject } from 'react';

import { advanceLevel, barHeight, type VoiceMeter } from '@/lib/voice/level';

const BARS = 21;

/**
 * Listening waveform: symmetric green bars driven by the speech
 * recogniser's own events (sound, speech, words arriving; see
 * src/lib/voice/level.ts). They move when someone talks and settle to a
 * flat line in silence. Not a volume meter: a second mic stream would blank
 * the transcripts (use-voice-capture.ts).
 *
 * Heights are set from requestAnimationFrame only; no CSS transition on the
 * bars, so nothing fights the frame loop.
 */
export function Waveform({ meter, active }: { meter: RefObject<VoiceMeter>; active: boolean }) {
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);

  useEffect(() => {
    if (!active) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf = 0;
    const draw = (t: number) => {
      const level = advanceLevel(meter.current, t);
      for (let i = 0; i < BARS; i++) {
        const el = barsRef.current[i];
        if (el) el.style.transform = `scaleY(${barHeight(level, i, BARS, t, reduced).toFixed(3)})`;
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [meter, active]);

  return (
    <div className="flex h-[60px] items-center justify-center gap-[4px]" aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          ref={(el) => {
            barsRef.current[i] = el;
          }}
          className="block h-full w-[5px] origin-center rounded-full bg-primary shadow-[0_0_10px_rgba(34,197,94,0.55)]"
          style={{ transform: 'scaleY(0.1)', opacity: 0.55 + 0.45 * (1 - Math.abs(i - 10) / 10) }}
        />
      ))}
    </div>
  );
}
