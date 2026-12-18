/**
 * Pure flow rules for the one-set-at-a-time logger (workout-session.tsx),
 * shared by manual logging and voice logging so both move through a
 * workout the same way. Client-safe, no imports.
 *
 * Why "done" is counted here and not read from logStatus: the set route
 * (log_set) flips an exercise to 'completed' on its very FIRST set, so
 * after a reload the server status alone cannot tell "done" from "set 1
 * of 3 logged". Done means the logged sets reached the planned sets, or
 * the exercise was skipped / stopped for pain / closed by the client.
 */

export type FlowStatus = 'completed' | 'skipped' | 'pain' | null;

export type FlowExercise = {
  logStatus: FlowStatus;
  prescribedSets: number | null;
  supersetGroup?: number | null;
  sets: ReadonlyArray<{ setNumber: number }>;
  /** Closed by the client this session ("Done with this exercise"). */
  closed?: boolean;
};

/** Highest logged set number + 1, so a gap ("set 3" said first) never gets overwritten. */
export function nextSetNumber(sets: ReadonlyArray<{ setNumber: number }>): number {
  let max = 0;
  for (const s of sets) if (s.setNumber > max) max = s.setNumber;
  return max + 1;
}

/**
 * True when the client has nothing left to do on this exercise.
 * bestMode: one entry per exercise, so any status means done.
 */
export function isExerciseFinished(e: FlowExercise, bestMode = false): boolean {
  if (e.logStatus === 'skipped' || e.logStatus === 'pain') return true;
  if (e.closed) return true;
  if (bestMode) return e.logStatus != null;
  if (e.prescribedSets != null) return e.sets.length >= e.prescribedSets;
  // No planned count: only the status can say.
  return e.logStatus != null;
}

/** Next unfinished exercise after fromIdx, wrapping; fromIdx if none left. */
export function nextOpenIdx<T>(list: T[], fromIdx: number, finished: (e: T) => boolean): number {
  for (let i = fromIdx + 1; i < list.length; i++) if (!finished(list[i])) return i;
  for (let i = 0; i < fromIdx; i++) if (!finished(list[i])) return i;
  return fromIdx;
}

/**
 * The other half of a superset, if this exercise is in one. Groups are only
 * ever adjacent pairs (the editor enforces it, the save route re-validates
 * it), so the partner is the row above or below. Anything else is solo.
 */
export function supersetPartnerIdx(
  list: ReadonlyArray<Pick<FlowExercise, 'supersetGroup'>>,
  idx: number,
): number | null {
  const me = list[idx];
  if (!me || me.supersetGroup == null) return null;
  for (const j of [idx - 1, idx + 1]) {
    const other = list[j];
    if (other && other.supersetGroup === me.supersetGroup) return j;
  }
  return null;
}

/**
 * Where to go after NEW sets were logged on exercise `idx` (state already
 * updated), and whether to rest. `curDone` says whether this log finished
 * the exercise (counted by the caller, as submitSet does).
 *
 * Superset = strict alternation: A, B, rest, A, B, rest. After a set the
 * next thing is the OTHER lift if it still owes a set this round; otherwise
 * the round is closed, rest starts, and the next round opens on the first
 * half that still has sets left (A before B). When one half runs out of
 * sets the other carries on alone. Solo: rest unless the exercise is done,
 * then move on (no rest before a new exercise).
 */
export function routeAfterLog<T extends FlowExercise>(
  next: T[],
  idx: number,
  curDone: boolean,
  finished: (e: T) => boolean,
): { idx: number; rest: boolean } {
  const cur = next[idx];
  if (!cur) return { idx, rest: false };
  const partnerIdx = supersetPartnerIdx(next, idx);
  if (partnerIdx == null) {
    return curDone ? { idx: nextOpenIdx(next, idx, finished), rest: false } : { idx, rest: true };
  }
  const partner = next[partnerIdx];
  const partnerDone = finished(partner);
  if (!partnerDone && partner.sets.length < cur.sets.length) {
    // Finish the round before resting or moving on, even if this was the
    // last set of this half: the partner still owes a set.
    return { idx: partnerIdx, rest: false };
  }
  const lo = Math.min(idx, partnerIdx);
  const hi = Math.max(idx, partnerIdx);
  const doneAt = (i: number) => (i === idx ? curDone : partnerDone);
  const nextRound = !doneAt(lo) ? lo : !doneAt(hi) ? hi : null;
  if (nextRound != null) return { idx: nextRound, rest: true };
  return { idx: nextOpenIdx(next, idx, finished), rest: false };
}

/**
 * Which exercise a VOICE log should be routed from. One voice log can add
 * sets to both halves of a superset ("pulldown 60 for 10, row 50 for 12"),
 * so routing from the current exercise alone can rest when the partner
 * still owes a set, or hand over when the round is already closed. Route
 * from the half that is furthest ahead instead: routeAfterLog then sends
 * the client to the half that is behind, or rests when the round is even.
 * Null = nothing new on the current exercise or its partner (stay put).
 */
export function voiceRouteFrom(
  next: FlowExercise[],
  idx: number,
  addedIdx: ReadonlySet<number>,
): number | null {
  const partnerIdx = supersetPartnerIdx(next, idx);
  if (partnerIdx == null || !addedIdx.has(partnerIdx)) return addedIdx.has(idx) ? idx : null;
  const mine = next[idx]?.sets.length ?? 0;
  const theirs = next[partnerIdx]?.sets.length ?? 0;
  return theirs > mine ? partnerIdx : idx;
}
