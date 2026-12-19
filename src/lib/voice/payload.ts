/**
 * Draft -> writes. The voice sheet logs through the exact same
 * /api/client/workout/[id]/set body the manual logger sends, so the
 * server, offline queue, PR detection and coach alerts all behave the
 * same whichever way a set was entered.
 */
import type { DraftSet, VoiceDraft } from './types';

/** Same shape the manual logger posts (workout-session.tsx submitSet). */
export type SetBody = {
  exerciseId: string;
  setNumber: number;
  weight?: number | null;
  unit?: 'kg' | 'lb';
  reps?: number | null;
  rir?: number | null;
  cardioMinutes?: number | null;
  /** Bucket-relative storage path of the set's video (the route's videoPath). */
  videoPath?: string;
  notes?: string;
};

/**
 * What the payload needs to know about each exercise. `sets` (already
 * logged) lets a voice correction of a done set keep what voice cannot
 * say: its video, RIR and note (the set route overwrites all three).
 */
export type ExerciseKind = {
  id: string;
  isCardio: boolean;
  sets?: ReadonlyArray<Pick<StateSet, 'setNumber' | 'rir' | 'videoUrl' | 'notes'>>;
};

// Bounds mirror the set route's zod schema (and the DB checks behind it).
const WEIGHT_MIN = -500;
const WEIGHT_MAX = 1500;

export function rowProblem(row: DraftSet, isCardio: boolean): string | null {
  if (!Number.isInteger(row.setNumber) || row.setNumber < 1 || row.setNumber > 20) {
    return 'Set number must be 1 to 20';
  }
  if (isCardio) {
    if (row.minutes == null) return 'Minutes missing';
    if (!Number.isInteger(row.minutes) || row.minutes < 1 || row.minutes > 180) {
      return 'Minutes must be 1 to 180';
    }
    return null;
  }
  if (row.weight == null) return 'Weight missing';
  if (row.reps == null) return 'Reps missing';
  if (!Number.isFinite(row.weight) || row.weight < WEIGHT_MIN || row.weight > WEIGHT_MAX) {
    return 'Weight looks wrong';
  }
  if (!Number.isInteger(row.reps) || row.reps < 1 || row.reps > 200) return 'Reps look wrong';
  return null;
}

export function draftToSetBodies(
  draft: VoiceDraft,
  exercises: ExerciseKind[],
): { bodies: SetBody[]; incomplete: DraftSet[] } {
  const kind = new Map(exercises.map((e) => [e.id, e.isCardio]));
  const logged = new Map(exercises.map((e) => [e.id, e.sets ?? []]));
  const bodies: SetBody[] = [];
  const incomplete: DraftSet[] = [];
  const skipped = new Set(draft.skips.map((s) => s.exerciseId));
  for (const row of draft.sets) {
    const isCardio = kind.get(row.exerciseId);
    if (isCardio === undefined || skipped.has(row.exerciseId) || rowProblem(row, isCardio)) {
      incomplete.push(row);
      continue;
    }
    // A done set being corrected: the set route replaces the whole row, so
    // carry over what this correction did not change.
    const existing = logged.get(row.exerciseId)?.find((s) => s.setNumber === row.setNumber) ?? null;
    const body: SetBody = { exerciseId: row.exerciseId, setNumber: row.setNumber };
    if (isCardio) {
      body.cardioMinutes = row.minutes;
    } else {
      body.weight = row.weight;
      body.unit = row.unit;
      body.reps = row.reps;
      body.rir = existing?.rir ?? null;
    }
    const note = row.note?.trim() || existing?.notes?.trim();
    if (note) body.notes = note.slice(0, 2000);
    if (existing?.videoUrl) body.videoPath = existing.videoUrl;
    bodies.push(body);
  }
  // Within an exercise, lower set numbers first so set 1 lands before set 2
  // (the log_set RPC creates the exercise log on the first write).
  const order = new Map(exercises.map((e, i) => [e.id, i]));
  bodies.sort(
    (a, b) =>
      (order.get(a.exerciseId) ?? 0) - (order.get(b.exerciseId) ?? 0) || a.setNumber - b.setNumber,
  );
  return { bodies, incomplete };
}

/** Logged-set shape of the workout screen (mirrors shared.tsx LoggedSet). */
export type StateSet = {
  setNumber: number;
  weight: number | null;
  unit: 'kg' | 'lb' | null;
  reps: number | null;
  rir: number | null;
  cardioMinutes: number | null;
  videoUrl: string | null;
  notes: string | null;
};

type StateExercise = {
  id: string;
  prescribedSets: number | null;
  logStatus: 'completed' | 'skipped' | 'pain' | null;
  sets: StateSet[];
};

export function bodyToStateSet(body: SetBody): StateSet {
  return {
    setNumber: body.setNumber,
    weight: body.weight ?? null,
    unit: body.unit ?? null,
    reps: body.reps ?? null,
    rir: body.rir ?? null,
    cardioMinutes: body.cardioMinutes ?? null,
    videoUrl: body.videoPath ?? null,
    notes: body.notes ?? null,
  };
}

/**
 * The optimistic state change a confirmed voice draft makes, matching a
 * manual save: sets upsert by set number, and an exercise flips to
 * 'completed' once it reaches its prescribed set count.
 */
export function applyBodiesToState<T extends StateExercise>(
  state: T[],
  bodies: SetBody[],
  skippedIds: string[] = [],
): T[] {
  const byEx = new Map<string, SetBody[]>();
  for (const b of bodies) byEx.set(b.exerciseId, [...(byEx.get(b.exerciseId) ?? []), b]);
  const skipped = new Set(skippedIds);
  return state.map((e) => {
    if (skipped.has(e.id)) return { ...e, logStatus: 'skipped' as const };
    const mine = byEx.get(e.id);
    if (!mine) return e;
    let sets = e.sets.slice();
    for (const b of mine) {
      const s = bodyToStateSet(b);
      const i = sets.findIndex((x) => x.setNumber === s.setNumber);
      if (i >= 0) sets[i] = s;
      else sets.push(s);
    }
    sets = sets.sort((a, b) => a.setNumber - b.setNumber);
    const done = e.prescribedSets != null && sets.length >= e.prescribedSets;
    return {
      ...e,
      sets,
      logStatus: done ? ('completed' as const) : e.logStatus,
    };
  });
}

/**
 * Undo of a voice log: takes back ONLY what the voice log did, so anything
 * logged by hand during the undo window stays. Each voice set is removed
 * (or, if it corrected a done set, that set's old values come back); a
 * voice skip and a voice pain flag are restored to before; an exercise the
 * voice sets finished goes back to open unless it is still complete.
 */
export function revertVoiceBodies<T extends StateExercise & { painReportedAndContinuing?: boolean }>(
  state: T[],
  before: T[],
  bodies: SetBody[],
  skippedIds: string[] = [],
  painIds: string[] = [],
): T[] {
  const prevById = new Map(before.map((e) => [e.id, e]));
  const skipped = new Set(skippedIds);
  const pained = new Set(painIds);
  const byEx = new Map<string, SetBody[]>();
  for (const b of bodies) byEx.set(b.exerciseId, [...(byEx.get(b.exerciseId) ?? []), b]);
  return state.map((e) => {
    const prev = prevById.get(e.id);
    const mine = byEx.get(e.id);
    if (!prev || (!mine && !skipped.has(e.id) && !pained.has(e.id))) return e;
    let sets = e.sets;
    if (mine) {
      sets = e.sets.slice();
      for (const b of mine) {
        const old = prev.sets.find((s) => s.setNumber === b.setNumber);
        const i = sets.findIndex((s) => s.setNumber === b.setNumber);
        if (old) {
          if (i >= 0) sets[i] = old;
          else sets.push(old);
        } else if (i >= 0) {
          sets.splice(i, 1);
        }
      }
      sets.sort((a, b) => a.setNumber - b.setNumber);
    }
    let logStatus = e.logStatus;
    if (skipped.has(e.id)) {
      logStatus = prev.logStatus;
    } else if (
      mine &&
      e.logStatus === 'completed' &&
      prev.logStatus !== 'completed' &&
      !(e.prescribedSets != null && sets.length >= e.prescribedSets)
    ) {
      logStatus = prev.logStatus;
    }
    const out = { ...e, sets, logStatus };
    if (pained.has(e.id)) out.painReportedAndContinuing = prev.painReportedAndContinuing;
    return out;
  });
}

/** A sent set as the voice/logged route records it. */
export type FinalSet = SetBody & { voiceNote?: boolean };

/**
 * The `final.sets` of the voice/logged call: the bodies that were sent,
 * each marked `voiceNote` when its note was said in this voice log. A
 * correction of a done set carries the set's old note forward (see
 * draftToSetBodies); that one is not marked, so the coach's summary push
 * never quotes an old note as new.
 */
export function toFinalSets(bodies: SetBody[], draft: VoiceDraft): FinalSet[] {
  const said = new Set(
    draft.sets.filter((r) => r.note?.trim()).map((r) => `${r.exerciseId}:${r.setNumber}`),
  );
  return bodies.map((b) =>
    b.notes && said.has(`${b.exerciseId}:${b.setNumber}`) ? { ...b, voiceNote: true } : b,
  );
}

/** Number of sets a draft will log (for the "Log N sets" button). */
export function countLoggable(draft: VoiceDraft, exercises: ExerciseKind[]): number {
  return draftToSetBodies(draft, exercises).bodies.length;
}
