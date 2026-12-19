import { NextResponse } from 'next/server';
import { z } from 'zod';

import { db } from '@/lib/supabase';
import { loadOpenClientWorkout } from '@/lib/workout-guard';
import { insertAlert } from '@/lib/notify';
import { quoteClientText } from '@/lib/client-text';

const Body = z.object({
  exerciseId: z.string().uuid(),
  reason: z.string().min(1).max(2000),
  // joint | tendon | muscle — drives the recommender's pain gate (see
  // research brief Q5). Optional for backward compat; null is treated
  // under the conservative joint rule by the recommender.
  pain_type: z.enum(['joint', 'tendon', 'muscle']).nullish(),
  // false (default): pain == skip the exercise; status becomes 'pain' and the
  // workout advances. true: client chose to continue logging this exercise
  // anyway. Status stays 'completed' so the regular /set route can keep
  // upserting sets, but pain_reason is still recorded and the coach is
  // alerted just the same. (exercise_logs.status is NOT NULL, so a pain
  // reported before any set also reads 'completed' here; the logger counts
  // sets to decide "done", and finishing the workout turns a set-less one
  // into 'pain', see settlePainWithoutSets.)
  proceed: z.boolean().optional(),
  // 'voice': alert row only; the voice log sends one summary push.
  source: z.enum(['voice']).optional(),
});

type Params = Promise<{ id: string }>;

export async function POST(req: Request, props: { params: Params }) {
  const { id } = await props.params;
  const ctx = await loadOpenClientWorkout(id);
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  const supa = db();
  const { data: ex } = await supa
    .from('exercises')
    .select('id, day_id, name')
    .eq('id', parsed.data.exerciseId)
    .maybeSingle();
  if (!ex || ex.day_id !== ctx.workout.dayId) {
    return NextResponse.json({ error: 'Exercise not in this workout' }, { status: 400 });
  }

  // "Continue" never undoes a stop: an exercise already skipped or stopped
  // for pain keeps that status and only gains the pain note. Voice sends a
  // log's skips before its pain reports, so "skip leg press, knee hurts"
  // must stay 'skipped', not turn into a set-less 'completed'.
  let status: 'completed' | 'pain' | 'skipped' = parsed.data.proceed ? 'completed' : 'pain';
  if (parsed.data.proceed) {
    const { data: existing } = await supa
      .from('exercise_logs')
      .select('status')
      .eq('workout_id', ctx.workout.id)
      .eq('exercise_id', parsed.data.exerciseId)
      .maybeSingle();
    if (existing?.status === 'skipped' || existing?.status === 'pain') status = existing.status;
  }

  const { error } = await supa
    .from('exercise_logs')
    .upsert(
      {
        workout_id: ctx.workout.id,
        exercise_id: parsed.data.exerciseId,
        status,
        pain_reason: parsed.data.reason,
        pain_type: parsed.data.pain_type ?? null,
      },
      { onConflict: 'workout_id,exercise_id' }
    );
  if (error) {
    return NextResponse.json({ error: 'Failed to log pain' }, { status: 500 });
  }

  // Pain still lands in exercise_logs for the signals engine; only the
  // self-notification is skipped when the coach is the one logging.
  const quote = quoteClientText(parsed.data.reason);
  if (ctx.actor === 'client') await insertAlert({
    clientId: ctx.user.id,
    type: 'pain',
    message: quote
      ? `${ctx.user.name} reported pain on ${ex.name}: ${quote}`
      : `${ctx.user.name} reported pain on ${ex.name}.`,
    data: {
      workout_id: ctx.workout.id,
      exercise_id: parsed.data.exerciseId,
      exercise_name: ex.name,
      reason: parsed.data.reason,
      pain_type: parsed.data.pain_type ?? null,
    },
    push: parsed.data.source !== 'voice',
  });

  return NextResponse.json({ ok: true });
}
