import { NextResponse, after } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';

import { SESSION_COOKIE } from '@/lib/auth';
import { log as logger } from '@/lib/log';
import { db } from '@/lib/supabase';
import { loadClientWorkout } from '@/lib/workout-guard';
import { voiceLoggingEnabled } from '@/lib/voice/config';
import { FinalSchema, OfflineTurnSchema } from '@/lib/voice/schema';
import { markVoiceLogged, writeVoiceLogs } from '@/lib/voice/voice-log';
import { voiceSummaryBody } from '@/lib/voice/summary';
import { sendPushToCoach } from '@/lib/push';

const Body = z.object({
  workoutId: z.string().uuid(),
  /** voice_logs ids the parse route returned for this sheet's turns. */
  ids: z.array(z.string().uuid()).max(20),
  /** Turns parsed on the phone (no signal / rate limited). */
  offline: z.array(OfflineTurnSchema).max(20).default([]),
  final: FinalSchema,
});

/**
 * Voice logging, after "Log N sets": stamps the sheet's voice_logs rows as
 * logged with the sets that were actually sent, and writes the rows for
 * turns the phone parsed on its own. Sent through the offline queue after
 * the sets, so it also arrives late when the gym had no signal.
 *
 * Uses the any-workout guard (not the open-workout one): a queued call can
 * land after the client finished the workout. Bookkeeping only, so it
 * always answers 200 once the caller is allowed.
 *
 * Also sends the voice log's ONE coach push. The set, skip and pain
 * requests of a voice log carry source 'voice', so they write their alert
 * rows without pushing; this call comes after them (same queue, in order)
 * and folds notes, skips and pain into one line. Nothing for the coach in
 * it (plain sets) = no push, as before. The coach logging a PT client gets
 * no push, as with every other alert.
 */
export async function POST(req: Request) {
  if (!voiceLoggingEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    logger.warn('voice.logged_invalid_payload', { issues: parsed.error.flatten() });
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const body = parsed.data;

  const ctx = await loadClientWorkout(body.workoutId);
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const now = new Date().toISOString();
  if (ctx.actor === 'client') queueSummaryPush(ctx.user.name, ctx.workout.dayId, body.final);

  await markVoiceLogged({ ids: body.ids, clientId: ctx.user.id, workoutId: body.workoutId, final: body.final });

  if (body.offline.length) {
    // Only keep exercise ids that belong to this workout's day.
    let known = new Set<string>();
    try {
      const { data } = await db()
        .from('exercises')
        .select('id')
        .eq('day_id', ctx.workout.dayId)
        .in('id', [...new Set(body.offline.map((t) => t.exerciseId))]);
      known = new Set((data ?? []).map((r) => r.id as string));
    } catch (err) {
      logger.error('voice.logged_exercise_check_failed', err, { workoutId: body.workoutId });
    }
    await writeVoiceLogs(
      body.offline.map((t) => ({
        id: t.id,
        clientId: ctx.user.id,
        workoutId: body.workoutId,
        exerciseId: known.has(t.exerciseId) ? t.exerciseId : null,
        transcript: t.transcript,
        draft: t.draft,
        parser: 'offline' as const,
        createdAt: t.createdAt ?? null,
        loggedAt: now,
        final: body.final,
      })),
    );
  }

  return NextResponse.json({ ok: true });
}

/** After the response: one coach push summing up the voice log. */
function queueSummaryPush(clientName: string, dayId: string, final: z.infer<typeof FinalSchema>) {
  const ids = [
    ...new Set([...final.sets, ...final.skips, ...final.pains].map((x) => x.exerciseId)),
  ];
  if (ids.length === 0) return;
  after(async () => {
    try {
      const names = new Map<string, string>();
      const { data } = await db().from('exercises').select('id, name').eq('day_id', dayId).in('id', ids);
      for (const r of data ?? []) names.set(r.id as string, (r.name as string | undefined) ?? 'an exercise');
      const text = voiceSummaryBody({
        clientName,
        final,
        exerciseName: (id) => names.get(id) ?? 'an exercise',
      });
      if (!text) return;
      await sendPushToCoach({ title: 'Voice log', body: text, url: '/coach' });
    } catch (err) {
      logger.error('voice.summary_push_failed', err, {});
    }
  });
}
