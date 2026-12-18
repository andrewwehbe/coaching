'use client';

import { useEffect } from 'react';

/**
 * Stops the page behind an open sheet from scrolling (html overflow hidden
 * while any lock is held, restored when the last one is released). Counted,
 * so a sheet opened over another sheet does not unlock the page early.
 */
let locks = 0;
let saved = '';

export function useScrollLock(active = true) {
  useEffect(() => {
    if (!active) return;
    const html = document.documentElement;
    if (locks === 0) {
      saved = html.style.overflow;
      html.style.overflow = 'hidden';
    }
    locks++;
    return () => {
      locks--;
      if (locks === 0) html.style.overflow = saved;
    };
  }, [active]);
}
