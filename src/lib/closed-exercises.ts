/**
 * "Done with this exercise" (the set-at-a-time logger) closes an exercise
 * with fewer sets than planned. Nothing on the server says so: the set
 * route marks an exercise 'completed' on its FIRST set, and done is
 * counted from the sets (see workout-flow.ts). So the closed ids are kept
 * on the phone, per workout, and merged back in when the page loads again
 * (iOS reloads a home-screen app after it was in the background).
 *
 * Client-only, best effort: storage can be missing or throw (private
 * mode, blocked site data), and then it behaves as before.
 */

const KEY = 'coaching:closed-exercises';
/** Older entries are dropped on the next write; a workout never runs this long. */
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;

type Store = Record<string, { ids: string[]; at: number }>;

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readStore(): Store {
  try {
    const raw = storage()?.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

/** Exercise ids the client closed in this workout. */
export function readClosed(workoutId: string): Set<string> {
  const ids = readStore()[workoutId]?.ids;
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
}

/** Remembers that the client closed this exercise in this workout. */
export function rememberClosed(workoutId: string, exerciseId: string, now = Date.now()): void {
  try {
    const s = storage();
    if (!s) return;
    const store = readStore();
    for (const [id, entry] of Object.entries(store)) {
      if (!entry || typeof entry.at !== 'number' || now - entry.at > KEEP_MS) delete store[id];
    }
    const ids = readClosed(workoutId);
    ids.add(exerciseId);
    store[workoutId] = { ids: [...ids], at: now };
    s.setItem(KEY, JSON.stringify(store));
  } catch {
    /* storage full or blocked: closing still works for this visit */
  }
}

/** Marks the remembered exercises closed; the same array when nothing changes. */
export function applyClosed<T extends { id: string; closed?: boolean }>(list: T[], closed: ReadonlySet<string>): T[] {
  if (!list.some((e) => closed.has(e.id) && !e.closed)) return list;
  return list.map((e) => (closed.has(e.id) && !e.closed ? { ...e, closed: true } : e));
}
