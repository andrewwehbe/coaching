'use client';

import { useEffect } from 'react';

/**
 * Phone-only landscape guard. The app is a fixed portrait phone layout and
 * iOS Safari cannot lock orientation from a web page, so a phone turned
 * sideways gets a full-screen "turn your phone upright" cover instead of a
 * broken layout. The page underneath stays mounted (no lost state, timers
 * or mic keep going) and is made inert while the cover shows.
 *
 * Visibility is pure CSS (.orientation-guard in globals.css) so it is right
 * on first paint; this effect only handles inert + the best-effort lock.
 */
export const PHONE_LANDSCAPE_QUERY =
  '(orientation: landscape) and (max-height: 500px) and (pointer: coarse)';

export function OrientationGuard() {
  useEffect(() => {
    // Best effort: works for installed Android PWAs / fullscreen. iOS has no
    // lock() and other browsers reject outside fullscreen; both are fine.
    try {
      const o = screen.orientation as ScreenOrientation & {
        lock?: (o: string) => Promise<void>;
      };
      const p = o?.lock?.('portrait');
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      /* unsupported */
    }

    const mq = window.matchMedia(PHONE_LANDSCAPE_QUERY);
    const guard = document.getElementById('orientation-guard');
    const marked = new Set<Element>();

    const markAll = () => {
      for (const el of Array.from(document.body.children)) {
        if (el === guard || el.tagName === 'SCRIPT' || marked.has(el)) continue;
        if (el.hasAttribute('inert')) continue;
        el.setAttribute('inert', '');
        marked.add(el);
      }
    };
    const clearAll = () => {
      for (const el of marked) el.removeAttribute('inert');
      marked.clear();
    };

    // Portals (sheets, toasts) can mount while sideways: mark them too.
    const observer = new MutationObserver(() => {
      if (mq.matches) markAll();
    });

    const sync = () => {
      if (mq.matches) {
        markAll();
        observer.observe(document.body, { childList: true });
        guard?.setAttribute('aria-hidden', 'false');
      } else {
        observer.disconnect();
        clearAll();
        guard?.setAttribute('aria-hidden', 'true');
      }
    };

    sync();
    mq.addEventListener('change', sync);
    return () => {
      mq.removeEventListener('change', sync);
      observer.disconnect();
      clearAll();
    };
  }, []);

  return (
    <div
      id="orientation-guard"
      className="orientation-guard"
      role="alertdialog"
      aria-modal="true"
      aria-hidden="true"
      aria-labelledby="orientation-guard-title"
    >
      <svg
        width="56"
        height="56"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="orientation-guard-icon"
      >
        <rect x="7" y="2.5" width="10" height="19" rx="2.2" />
        <path d="M11 18.5h2" />
        <path d="M3.5 9.5a8.5 8.5 0 0 1 2.2-4.4" />
        <path d="M3.4 5.4l2.3-.3.3 2.3" />
      </svg>
      <p id="orientation-guard-title" className="orientation-guard-title serif">
        Turn your phone upright
      </p>
    </div>
  );
}
