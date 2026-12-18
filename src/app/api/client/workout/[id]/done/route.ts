import { NextResponse } from 'next/server';

import { db } from '@/lib/supabase';
import { loadOpenClientWorkout } from '@/lib/workout-guard';
import { insertAlert } from '@/lib/notify';

type Params = Promise<{ id: string }>;

/**
 * A pain report with "continue" made before any set leaves an exercise log
 * reading 'completed' (status is NOT NULL). If no set ever followed, the
 * exercise was not done: on finishing, it becomes 'pain' (stopped for pain).
 * Best effort; finishing never fails on it.
 */
async function settlePainWithoutSets(workoutId: string): Promise<void> {
  const supa = db();
  const { data } = await supa
    .from('exercise_logs')
    .select('id, sets(id)')
    .eq('workout_id', workoutId)
    .eq('status', 'completed')
    .not('pain_reason', 'is', null);
  const ids = (data ?? [])
    .filter((l) => ((l.sets as unknown[] | null) ?? []).length === 0)
    .map((l) => l.id as string);
  if (ids.length) await supa.from('exercise_logs').update({ status: 'pain' }).in('id', ids);
}

export async function POST(_req: Request, props: { params: Params }) {
  const { id } = await props.params;
  const ctx = await loadOpenClientWorkout(id);
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const supa = db();

  await settlePainWithoutSets(ctx.workout.id).catch(() => {});

  const { count } = await supa
    .from('exercise_logs')
    .select('id', { count: 'exact', head: true })
    .eq('workout_id', ctx.workout.id);

  const { error } = await supa
    .from('workouts')
    .update({ completed_at: new Date().toISOString() })
    .eq('id', ctx.workout.id);
  if (error) {
    return NextResponse.json({ error: 'Failed to complete' }, { status: 500 });
  }

  // The coach logging a PT client's session does not need to be told about
  // it — the alert exists to tell the coach what clients did on their own.
  if (ctx.actor === 'client') {
    await insertAlert({
      clientId: ctx.user.id,
      type: 'workout_completed',
      message: `${ctx.user.name} finished a workout (${count ?? 0} exercises).`,
      data: { workout_id: ctx.workout.id },
    });
  }

  return NextResponse.json({ ok: true });
}
