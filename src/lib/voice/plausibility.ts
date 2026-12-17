/**
 * Catches impossible numbers in a voice draft before they are logged:
 * "750 for 8" when last time was 75, "7 kilos" on a 70 kg lift, 45 reps,
 * pounds on a kilo exercise. Pure and client-safe (runs in the review
 * sheet). A flagged row shows an amber "Check: ..." and needs a tap (or an
 * edit) before "Log N sets" will log it.
 *
 * The reference weight is the exercise's own history: the latest set done
 * this session (not the one being replaced), else the same set last time,
 * else last time's last set.
 */
import { PLAUSIBLE_MAX_REPS, PLAUSIBLE_TENFOLD, PLAUSIBLE_WEIGHT_SWING } from './config';
import type { CtxSet, DraftSet, VoiceExercise } from './types';

export type PlausibilityFlag = {
  kind: 'weight' | 'tenfold' | 'reps' | 'unit';
  /** Short, shown on the row: "Check: last time 70 kg". */
  reason: string;
};

type HistoryExercise = Pick<VoiceExercise, 'isCardio' | 'unit' | 'logged' | 'lastTime'>;

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2))));

function reference(
  row: DraftSet,
  ex: HistoryExercise,
): { set: CtxSet & { weight: number }; label: string } | null {
  const usable = (s: CtxSet): s is CtxSet & { weight: number } =>
    s.weight != null && s.weight > 0 && (s.unit ?? ex.unit) === row.unit;
  const today = [...ex.logged]
    .filter((s) => s.setNumber !== row.setNumber)
    .sort((a, b) => a.setNumber - b.setNumber)
    .filter(usable);
  if (today.length) return { set: today[today.length - 1], label: 'earlier today' };
  const sameSet = ex.lastTime.find((s) => s.setNumber === row.setNumber);
  if (sameSet && usable(sameSet)) return { set: sameSet, label: 'last time' };
  const last = [...ex.lastTime].sort((a, b) => a.setNumber - b.setNumber).filter(usable);
  if (last.length) return { set: last[last.length - 1], label: 'last time' };
  return null;
}

/** Null when the row looks fine. Incomplete rows are left to rowProblem. */
export function checkPlausibility(row: DraftSet, ex: HistoryExercise): PlausibilityFlag | null {
  if (ex.isCardio) return null;
  if (row.weight != null) {
    if (!row.unit) return { kind: 'unit', reason: 'Check: kg or lb?' };
    if (row.unit !== ex.unit) return { kind: 'unit', reason: `Check: ${row.unit}, usually ${ex.unit}` };
  }
  if (row.reps != null && row.reps > PLAUSIBLE_MAX_REPS) {
    return { kind: 'reps', reason: `Check: ${row.reps} reps` };
  }
  if (row.weight == null) return null;
  const ref = reference(row, ex);
  if (!ref) return null;
  const w = row.weight;
  const r = ref.set.weight;
  const said = `${ref.label} ${fmt(r)} ${row.unit}`;
  if (w > 0 && (w / r >= PLAUSIBLE_TENFOLD || r / w >= PLAUSIBLE_TENFOLD)) {
    return { kind: 'tenfold', reason: `Check: ${said}` };
  }
  if (Math.abs(w - r) / r > PLAUSIBLE_WEIGHT_SWING) {
    return { kind: 'weight', reason: `Check: ${said}` };
  }
  return null;
}

/** Row key used by the review sheet. */
export const rowKey = (s: { exerciseId: string; setNumber: number }) => `${s.exerciseId}:${s.setNumber}`;

/**
 * What a confirmation is tied to: confirming "750 x 8" does not carry over
 * if a later fix turns it into "75 x 80".
 */
export const rowSignature = (s: DraftSet) => `${s.weight}|${s.unit}|${s.reps}`;

/** Flags for every row of a draft, keyed by rowKey. */
export function flagDraft(
  sets: DraftSet[],
  exercises: Array<HistoryExercise & { id: string }>,
): Map<string, PlausibilityFlag> {
  const byId = new Map(exercises.map((e) => [e.id, e]));
  const out = new Map<string, PlausibilityFlag>();
  for (const s of sets) {
    const ex = byId.get(s.exerciseId);
    if (!ex) continue;
    const f = checkPlausibility(s, ex);
    if (f) out.set(rowKey(s), f);
  }
  return out;
}
