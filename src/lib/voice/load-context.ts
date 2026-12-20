import 'server-only';

import { db } from '@/lib/supabase';
import type { WorkoutContext } from '@/lib/workout-guard';
import type { CtxSet, Unit, VoiceContext, VoiceExercise } from './types';

type SetRow = {
  set_number: number;
  weight: number | null;
  unit: Unit | null;
  reps: number | null;
  cardio_minutes: number | null;
};

const toCtx = (s: SetRow): CtxSet => ({
  setNumber: s.set_number,
  weight: s.weight != null ? Number(s.weight) : null,
  unit: s.unit,
  reps: s.reps,
  minutes: s.cardio_minutes,
});

/**
 * Builds the parser's view of the workout from the database: the day's
 * exercises, the sets logged so far in this workout, and last session's
 * sets (the most recent completed workout of the same day, the same anchor
 * the "all" logger uses).
 *
 * `clientLogged` lets the phone's optimistic state win over the DB, since
 * sets can be queued offline and not yet written.
 */
export async function loadVoiceContext(
  ctx: WorkoutContext,
  opts: {
    /** Omitted (whole-workout parse): the first exercise stands in. */
    currentExerciseId?: string;
    currentSetNumber: number;
    defaultUnit: Unit;
    clientLogged?: Record<string, CtxSet[]>;
  },
): Promise<VoiceContext | null> {
  const supa = db();
  const [{ data: exercises }, { data: logs }, { data: prior }] = await Promise.all([
    supa
      .from('exercises')
      .select('id, position, name, name_key, prescribed_sets, rep_min, rep_max, is_cardio, superset_group')
      .eq('day_id', ctx.workout.dayId)
      .is('archived_at', null)
      .order('position'),
    supa
      .from('exercise_logs')
      .select('exercise_id, sets(set_number, weight, unit, reps, cardio_minutes)')
      .eq('workout_id', ctx.workout.id),
    supa
      .from('workouts')
      .select('id')
      .eq('client_id', ctx.workout.clientId)
      .eq('day_id', ctx.workout.dayId)
      .not('completed_at', 'is', null)
      .neq('id', ctx.workout.id)
      .order('completed_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (!exercises || exercises.length === 0) return null;
  if (opts.currentExerciseId && !exercises.some((e) => e.id === opts.currentExerciseId)) return null;

  const loggedByEx = new Map<string, CtxSet[]>();
  for (const l of logs ?? []) {
    loggedByEx.set(
      l.exercise_id as string,
      ((l.sets as SetRow[] | null) ?? []).map(toCtx).sort((a, b) => a.setNumber - b.setNumber),
    );
  }

  const lastById = new Map<string, CtxSet[]>();
  const lastByKey = new Map<string, CtxSet[]>();
  if (prior) {
    type PriorLog = {
      exercise_id: string;
      exercises: { name_key: string } | { name_key: string }[];
      sets: SetRow[];
    };
    const { data: priorLogs } = (await supa
      .from('exercise_logs')
      .select('exercise_id, exercises:exercises!inner(name_key), sets(set_number, weight, unit, reps, cardio_minutes)')
      .eq('workout_id', prior.id)
      .eq('status', 'completed')) as { data: PriorLog[] | null };
    for (const l of priorLogs ?? []) {
      const sets = (l.sets ?? []).map(toCtx).sort((a, b) => a.setNumber - b.setNumber);
      lastById.set(l.exercise_id, sets);
      const key = Array.isArray(l.exercises) ? l.exercises[0]?.name_key : l.exercises?.name_key;
      if (key) lastByKey.set(key, sets);
    }
  }

  const valid = new Set(exercises.map((e) => e.id as string));
  const out: VoiceExercise[] = exercises.map((e) => {
    const client = opts.clientLogged?.[e.id as string];
    const logged = (client && valid.has(e.id as string) ? client : loggedByEx.get(e.id as string)) ?? [];
    const lastTime = lastById.get(e.id as string) ?? lastByKey.get(e.name_key as string) ?? [];
    const unit =
      [...logged].reverse().find((s) => s.unit)?.unit ??
      [...lastTime].reverse().find((s) => s.unit)?.unit ??
      opts.defaultUnit;
    return {
      id: e.id as string,
      name: e.name as string,
      position: e.position as number,
      prescribedSets: e.prescribed_sets as number | null,
      repMin: e.rep_min as number | null,
      repMax: e.rep_max as number | null,
      isCardio: !!e.is_cardio,
      unit,
      logged,
      lastTime,
      supersetGroup: (e.superset_group as number | null) ?? null,
    };
  });

  return {
    exercises: out,
    currentExerciseId: opts.currentExerciseId ?? (exercises[0].id as string),
    currentSetNumber: opts.currentSetNumber,
  };
}
