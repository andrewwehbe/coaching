/**
 * One-time hints for first-time users: each hint shows once per phone, then
 * never again. Stored in localStorage; any storage failure (private mode,
 * blocked site data) counts as "not seen" for this visit only, and the hint
 * simply shows, so nothing ever breaks over it.
 *
 * Hints on one screen show one at a time, in order (nextHint), never stacked.
 */

export type HintId =
  /** The first time a voice-proposed set turns yellow (far from last time / missing a number). */
  | 'amber'
  /** Overview: what the dots on each card mean. */
  | 'ov-lights'
  /** Overview: what to say into the mic. */
  | 'ov-mic';

const PREFIX = 'hint-seen:';

/** The minimal storage surface used here (localStorage, or a stub in tests). */
export type HintStore = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStore(): HintStore | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function hintSeen(id: HintId, store: HintStore | null = defaultStore()): boolean {
  if (!store) return false;
  try {
    return store.getItem(PREFIX + id) === '1';
  } catch {
    return false;
  }
}

export function markHintSeen(id: HintId, store: HintStore | null = defaultStore()): void {
  if (!store) return;
  try {
    store.setItem(PREFIX + id, '1');
  } catch {
    // Storage full or blocked: the hint may show again next visit. Harmless.
  }
}

/** The first hint in `order` not seen yet (null when all are seen). */
export function nextHint(order: readonly HintId[], seen: (id: HintId) => boolean): HintId | null {
  for (const id of order) if (!seen(id)) return id;
  return null;
}
