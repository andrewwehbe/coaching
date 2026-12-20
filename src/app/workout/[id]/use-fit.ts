'use client';

/**
 * One-screen fitting for the workout screens. The screen is exactly one
 * phone tall and never scrolls, so when its content would not fit (a short
 * phone, Safari's toolbars, a long name, many logged sets) it steps down a
 * notch at a time: `data-fit` goes 0, 1, 2 ... up to `max`, and globals.css
 * tightens spacing and type for each step. It settles before paint and
 * re-checks on every render, when the screen or its sections change size
 * (Safari's toolbar, a tool opening) and once the fonts load.
 */

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function useFitLevel<T extends HTMLElement>(
  max: number,
  overflows: (el: T) => boolean,
): (el: T | null) => void {
  const ref = useRef<T>(null);
  const check = useRef(overflows);
  useIsoLayoutEffect(() => {
    check.current = overflows;
  });

  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    let level = 0;
    el.dataset.fit = '0';
    while (level < max && check.current(el)) {
      level += 1;
      el.dataset.fit = String(level);
    }
  }, [max]);

  // After every render: content may have changed (a set logged, a draft).
  useIsoLayoutEffect(() => {
    fit();
  });

  // A callback ref: the screen can mount after this hook does (overview
  // first, logger later), so the watchers attach whenever it appears.
  const detach = useRef<(() => void) | null>(null);
  return useCallback(
    (el: T | null) => {
      detach.current?.();
      detach.current = null;
      ref.current = el;
      if (!el) return;
      let frame = 0;
      const soon = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(fit);
      };
      const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon);
      if (ro) {
        ro.observe(el);
        for (const child of Array.from(el.children)) ro.observe(child);
      }
      window.addEventListener('resize', soon);
      void document.fonts?.ready.then(soon);
      detach.current = () => {
        cancelAnimationFrame(frame);
        ro?.disconnect();
        window.removeEventListener('resize', soon);
      };
      fit();
    },
    [fit],
  );
}

/** The screen's own content is taller than the screen. */
export function screenOverflows(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight + 1;
}

/** Overview: the screen overflows, or a card's content is taller than its card. */
export function overviewOverflows(el: HTMLElement): boolean {
  if (screenOverflows(el)) return true;
  for (const card of Array.from(el.querySelectorAll<HTMLElement>('.ov-card'))) {
    const body = card.querySelector<HTMLElement>('.ov-body');
    if (!body) continue;
    let top = Infinity;
    let bottom = -Infinity;
    for (const part of Array.from(body.children)) {
      const r = part.getBoundingClientRect();
      if (r.height === 0) continue;
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
    }
    // 4px: a little air above and below the card's content.
    if (bottom - top > card.clientHeight - 4) return true;
  }
  return false;
}

/**
 * While a workout screen is up, the page itself never moves: no scroll, no
 * rubber-band bounce (the screen is already exactly one phone tall).
 */
export function useLockPageScroll(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const root = document.documentElement;
    root.classList.add('ws-lock');
    return () => root.classList.remove('ws-lock');
  }, [on]);
}
