'use client';

import { useEffect, useRef } from 'react';

const BARS = 21;

/**
 * Live mic waveform: symmetric green bars driven by an AnalyserNode. With
 * no analyser (iOS, or mic stream refused) it breathes gently so the
 * client still sees that it is listening.
 */
export function Waveform({ analyser, active }: { analyser: AnalyserNode | null; active: boolean }) {
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);

  useEffect(() => {
    if (!active) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    let raf = 0;
    const draw = (t: number) => {
      if (analyser && data) analyser.getByteFrequencyData(data);
      for (let i = 0; i < BARS; i++) {
        const el = barsRef.current[i];
        if (!el) continue;
        // Centre bars tallest, like the design.
        const envelope = 1 - Math.abs(i - (BARS - 1) / 2) / ((BARS - 1) / 2) * 0.7;
        let level: number;
        if (data) {
          // Speech energy lives in the low bins; fold them across the bars.
          const bin = 2 + Math.abs(i - (BARS - 1) / 2) * 2;
          level = (data[Math.floor(bin)] ?? 0) / 255;
        } else {
          level = reduced ? 0.25 : 0.2 + 0.18 * Math.sin(t / 260 + i * 0.6);
        }
        const h = Math.max(0.12, Math.min(1, level * 1.4 * envelope + 0.08));
        el.style.transform = `scaleY(${h.toFixed(3)})`;
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [analyser, active]);

  return (
    <div className="flex h-[60px] items-center justify-center gap-[4px]" aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          ref={(el) => {
            barsRef.current[i] = el;
          }}
          className="block h-full w-[5px] origin-center rounded-full bg-primary shadow-[0_0_10px_rgba(34,197,94,0.55)] transition-transform duration-75"
          style={{ transform: 'scaleY(0.15)', opacity: 0.55 + 0.45 * (1 - Math.abs(i - 10) / 10) }}
        />
      ))}
    </div>
  );
}
