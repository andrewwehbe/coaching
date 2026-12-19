import type { SupabaseClient } from '@supabase/supabase-js';
import type { Best } from './cue';

/**
 * "Last time" for the workout screen: the most recent completed session in
 * which the client actually did this movement.
 *
 * The workout screen shows three numbers that must agree: the "Last" line,
 * the weight/reps prefilled into the form, and the coaching cue ("Beat
 * 85 kg × 5"). All three come from this one session.
 *
 * Why not "the last workout of this same day"? A program often repeats a
 * movement across days (Leg Extension on Full Body 1, 2 and 3 under one
 * name_key). Anchoring on the same day showed a months-old session as "last
 * time" whenever the lift had been trained more recently on another day,
 * while the cue read a third source (the block's heaviest set). So the
 * screen said "Last 145 kg × 7", prefilled 145, and asked for "Go above
 * 220 kg" with the client's real last session at 70 to 85 kg.
 *
 * Scope: the current program only (same block as the cue always used), so a
 * new program starts clean. Never throws: a failed read just means no
 * history, and the cue falls back to the block / all-time best.
 */

export type PriorSetRow = {
  set_number: number;
  weight: number | null;
  unit: 'kg' | 'lb' | null;
  reps: number | null;
  rir: number | null;
  cardio_minutes: number | null;
  video_url: string | null;
  notes: string | null;
};

export type PriorLogRow = {
  workoutId: string;
  completedAt: string;
  exerciseId: string;
  nameKey: string;
  sets: PriorSetRow[];
};

export type LastSession = {
  workoutId: string;
  completedAt: string;
  /** Sets per exercise row in that workout (a name_key can appear twice). */
  byExerciseId: Map<string, PriorSetRow[]>;
};

/**
 * Pure: per name_key, the most recent workout (by completed_at) holding at
 * least one set of it. Exported for tests.
 */
export function pickLastSessions(rows: PriorLogRow[]): Map<string, LastSession> {
  const sorted = rows
    .filter((r) => (r.sets ?? []).length > 0)
    .slice()
    .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
  const out = new Map<string, LastSession>();
  for (const r of sorted) {
    const cur = out.get(r.nameKey);
    if (cur && cur.workoutId !== r.workoutId) continue; // an older session
    const sets = r.sets.slice().sort((a, b) => a.set_number - b.set_number);
    if (cur) {
      cur.byExerciseId.set(r.exerciseId, sets);
    } else {
      out.set(r.nameKey, {
        workoutId: r.workoutId,
        completedAt: r.completedAt,
        byExerciseId: new Map([[r.exerciseId, sets]]),
      });
    }
  }
  return out;
}

/** The sets of the last session for one exercise row (its own row first). */
export function lastSetsFor(
  sessions: Map<string, LastSession>,
  ex: { id: string; name_key: string },
): PriorSetRow[] {
  const s = sessions.get(ex.name_key);
  if (!s) return [];
  return s.byExerciseId.get(ex.id) ?? s.byExerciseId.values().next().value ?? [];
}

const LB_TO_KG = 0.45359237;
const kg = (w: number, unit: string | null | undefined) => (unit === 'lb' ? w * LB_TO_KG : w);

type SetLike = { weight: number | null; unit: string | null; reps: number | null };

/**
 * The top set of a session: heaviest (kg-normalised), ties to more reps.
 * Same rule as the block best. Null when no set has a weight.
 */
export function topSetOf<T extends SetLike>(sets: T[]): T | null {
  let best: T | null = null;
  for (const s of sets) {
    if (s.weight == null) continue;
    if (best == null) {
      best = s;
      continue;
    }
    const a = kg(Number(s.weight), s.unit);
    const b = kg(Number(best.weight), best.unit);
    if (a > b + 1e-9 || (Math.abs(a - b) <= 1e-9 && (s.reps ?? -1) > (best.reps ?? -1))) best = s;
  }
  return best;
}

/**
 * What the cue is built from. A best the coach pinned by hand wins; else
 * the last session's top set; else (no session yet in this block) the
 * block best, then the all-time best.
 */
export function cueAnchor(opts: {
  pinned: boolean;
  allTime: Best | null;
  lastSets: SetLike[];
  blockBest: Best | null;
}): Best | null {
  if (opts.pinned && opts.allTime) return opts.allTime;
  const top = topSetOf(opts.lastSets);
  if (top) return { weight: Number(top.weight), unit: top.unit, reps: top.reps };
  return opts.blockBest ?? opts.allTime;
}

/**
 * The last-session set a new set is compared with (and prefilled from).
 * A one-set exercise, or a "best set" client, compares with last time's
 * top set: that is the set the cue names. Otherwise set N with set N.
 */
export function priorSetFor<T extends SetLike & { setNumber: number }>(
  prior: T[],
  setNumber: number,
  opts: { prescribedSets: number | null; bestMode?: boolean },
): T | null {
  if (opts.bestMode || opts.prescribedSets === 1) return topSetOf(prior);
  return prior.find((s) => s.setNumber === setNumber) ?? null;
}

/** Loads the last session per name_key within one program. Never throws. */
export async function loadLastSessions(
  supa: SupabaseClient,
  opts: {
    clientId: string;
    programId: string | null | undefined;
    /** The workout on screen (never its own "last time"). */
    excludeWorkoutId?: string;
    nameKeys: string[];
  },
): Promise<Map<string, LastSession>> {
  const { clientId, programId, excludeWorkoutId, nameKeys } = opts;
  if (!programId || nameKeys.length === 0) return new Map();
  try {
    // Recent completed workouts in this program, newest first. 60 covers
    // months of training; an older movement falls back to the block best.
    let wq = supa
      .from('workouts')
      .select('id, completed_at, days!inner(program_id)')
      .eq('client_id', clientId)
      .eq('days.program_id', programId)
      .not('completed_at', 'is', null);
    if (excludeWorkoutId) wq = wq.neq('id', excludeWorkoutId);
    const { data: wkts } = await wq.order('completed_at', { ascending: false }).limit(60);
    const completedAt = new Map(
      (wkts ?? []).map((w) => [w.id as string, String(w.completed_at)]),
    );
    if (completedAt.size === 0) return new Map();

    const { data: logs } = await supa
      .from('exercise_logs')
      .select(
        'workout_id, exercise_id, exercises!inner(name_key), sets(set_number, weight, unit, reps, rir, cardio_minutes, video_url, notes)',
      )
      .in('workout_id', Array.from(completedAt.keys()))
      .in('exercises.name_key', nameKeys)
      .eq('status', 'completed');

    const rows: PriorLogRow[] = [];
    for (const l of (logs ?? []) as Array<{
      workout_id: string;
      exercise_id: string;
      exercises: { name_key: string } | { name_key: string }[] | null;
      sets: PriorSetRow[] | null;
    }>) {
      const nameKey = Array.isArray(l.exercises) ? l.exercises[0]?.name_key : l.exercises?.name_key;
      const at = completedAt.get(l.workout_id);
      if (!nameKey || !at) continue;
      rows.push({ workoutId: l.workout_id, completedAt: at, exerciseId: l.exercise_id, nameKey, sets: l.sets ?? [] });
    }
    return pickLastSessions(rows);
  } catch {
    return new Map();
  }
}
