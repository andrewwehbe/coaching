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
 *
 * Negative loads (counterweighted machines) and bodyweight (0) are real
 * history too. A zero reference is skipped (nothing to compare a swing
 * against, so a bodyweight exercise never flags every set); a negative one
 * is compared on the signed difference, so "20" said for a "-20" machine
 * is caught.
 */
import { PLAUSIBLE_MAX_REPS, PLAUSIBLE_TENFOLD, PLAUSIBLE_WEIGHT_SWING } from './config';
import type { CtxSet, DraftSet, VoiceExercise } from './types';

export type PlausibilityFlag = {
  kind: 'weight' | 'tenfold' | 'reps' | 'unit';
  /** Short, shown on the row: "Check: last time 70 kg". */
  reason: string;
};

/** Smallest reference a signed swing is measured against (kg). */
const NEGATIVE_FLOOR_KG = 10;

type HistoryExercise = Pick<VoiceExercise, 'isCardio' | 'unit' | 'logged' | 'lastTime'>;

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2))));

function reference(
  row: DraftSet,
  ex: HistoryExercise,
): { set: CtxSet & { weight: number }; label: string } | null {
  const usable = (s: CtxSet): s is CtxSet & { weight: number } =>
    s.weight != null && s.weight !== 0 && (s.unit ?? ex.unit) === row.unit;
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
  if (w > 0 && r > 0) {
    if (w / r >= PLAUSIBLE_TENFOLD || r / w >= PLAUSIBLE_TENFOLD) {
      return { kind: 'tenfold', reason: `Check: ${said}` };
    }
    if (Math.abs(w - r) / r > PLAUSIBLE_WEIGHT_SWING) {
      return { kind: 'weight', reason: `Check: ${said}` };
    }
    return null;
  }
  // A sign or a zero is involved: signed difference against the size of the
  // reference, with a floor so small counterweights (-5 -> -8) do not flag.
  const floor = row.unit === 'lb' ? NEGATIVE_FLOOR_KG * 2.2 : NEGATIVE_FLOOR_KG;
  if (Math.abs(w - r) / Math.max(Math.abs(r), floor) > PLAUSIBLE_WEIGHT_SWING) {
    return { kind: 'weight', reason: `Check: ${said}` };
  }
  return null;
}

/**
 * The same check in plain words for a first-time user, saying what was heard
 * and what it is compared with: "You said 5.25 kg. Earlier today: 50 kg."
 * Null when the row looks fine.
 */
export function explainPlausibility(row: DraftSet, ex: HistoryExercise): string | null {
  const flag = checkPlausibility(row, ex);
  if (!flag) return null;
  if (flag.kind === 'unit') {
    return row.unit ? `You said ${row.unit}. You usually log ${ex.unit}.` : 'Kg or lb? Tap the unit to pick.';
  }
  if (flag.kind === 'reps') return `${row.reps} reps is a lot for one set.`;
  const ref = row.weight != null ? reference(row, ex) : null;
  if (!ref || row.weight == null) return flag.reason;
  const when = ref.label === 'last time' ? 'Last time' : 'Earlier today';
  return `You said ${fmt(row.weight)} ${row.unit}. ${when}: ${fmt(ref.set.weight)} ${row.unit}.`;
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
