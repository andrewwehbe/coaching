import { NextResponse } from 'next/server';
import { z } from 'zod';

import { POST as postPain } from '@/app/api/client/workout/[id]/pain/route';
import { POST as postSet } from '@/app/api/client/workout/[id]/set/route';
import { POST as postSkip } from '@/app/api/client/workout/[id]/skip/route';
import { log as logger } from '@/lib/log';
import { db } from '@/lib/supabase';
import { parseBatchBody, runWorkoutBatch, type BatchResult, type WriteResult } from '@/lib/voice/batch';
import { gateVoiceRoute } from '@/lib/voice/route-gate';
import { queueSummaryPush } from '@/lib/voice/summary-push';
import { claimVoiceLogs, voiceLogsState, writeVoiceLogs } from '@/lib/voice/voice-log';

/** The lenient body (parseBatchBody); only a missing workout id fails it. */
const Body = z.unknown().transform((v, c) => {
  const b = parseBatchBody(v);
  if (!b) {
    c.addIssue({ code: 'custom', message: 'workoutId missing or invalid' });
    return z.NEVER;
  }
  return b;
});

type Handler = (req: Request, props: { params: Promise<{ id: string }> }) => Promise<Response>;

/**
 * Whole-workout voice logging, log step: one request logs sets across the
 * workout's exercises, plus skips and pain, then stamps the voice turns and
 * sends the voice log's ONE coach push. Sent through the offline queue.
 *
 * Every write goes through the EXISTING route handler (set, skip, pain),
 * called in-process with this request's session cookie, so auth (the
 * log_set RPC checks the session again), the exercise-in-workout check,
 * PR detection, note and skip/pain alert rows, and "a skip stays a skip"
 * are the same code as a manual or per-exercise voice log. Order: sets,
 * then skips, then pain (proceed: true), as the voice sheet sends them.
 *
 * Gate: flag (404), session (401), body (400), open-workout ownership
 * (401), rate limit (voice_rate_take, answered 503 not 429 so the offline
 * queue keeps the write instead of dropping it).
 *
 * Idempotent: sets are upserts by set number, skips and pain upserts on
 * the exercise log. A replay whose voice turns (logIds / offline ids) are
 * already stamped logged answers 200 { replay: true } and writes nothing,
 * so alert rows and the push are not repeated. Turns are stamped only
 * after every write succeeded; any transient failure answers 503 and the
 * queue retries the whole (idempotent) batch.
 *
 * Bad items (an exercise not in this workout, out-of-range values, a set
 * missing weight or reps) are dropped and listed in `dropped`; the rest
 * are logged.
 */
export async function POST(req: Request) {
  const gate = await gateVoiceRoute(req, Body, { invalidEvent: 'voice.batch_invalid_payload', limitedStatus: 503 });
  if (!gate.ok) return gate.response;
  const { body, ctx } = gate;
  const workoutId = body.workoutId;
  if (body.dropped.length) {
    logger.warn('voice.batch_items_dropped', { workoutId, dropped: body.dropped.length });
  }

  const turnIds = [...body.logIds, ...body.offline.map((t) => t.id)];
  const state = await voiceLogsState({ ids: turnIds, clientId: ctx.user.id, workoutId });
  if (state.logged > 0) {
    logger.info('voice.batch_replay', { workoutId });
    return NextResponse.json({ ok: true, replay: true, logged: [], skipped: [], pains: [], prs: [], dropped: [] });
  }

  const call = async (handler: Handler, path: string, payload: unknown): Promise<WriteResult> => {
    const res = await handler(
      new Request(new URL(`/api/client/workout/${workoutId}/${path}`, req.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      { params: Promise.resolve({ id: workoutId }) },
    );
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, body: json };
  };

  let result: BatchResult;
  try {
    result = await runWorkoutBatch(body, {
      exercisesOf: async (ids) => {
        const { data, error } = await db()
          .from('exercises')
          .select('id, name, is_cardio')
          .eq('day_id', ctx.workout.dayId)
          .in('id', ids);
        if (error) throw error;
        return new Map(
          (data ?? []).map((r) => [r.id as string, { name: r.name as string, isCardio: !!r.is_cardio }]),
        );
      },
      logSet: (b) => call(postSet, 'set', b),
      skip: (b) => call(postSkip, 'skip', b),
      pain: (b) => call(postPain, 'pain', b),
    });
  } catch (err) {
    logger.error('voice.batch_failed', err, { workoutId });
    return NextResponse.json({ error: 'Could not log right now' }, { status: 503 });
  }

  const summary = {
    logged: result.logged,
    skipped: result.skipped,
    pains: result.pains,
    prs: result.prs,
    dropped: result.dropped,
  };
  if (result.unauthorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (result.failed.length) {
    // Leave the turns unstamped: the queue retries the whole batch, and the
    // writes that did land are upserts.
    logger.error('voice.batch_partial', null, { workoutId, failed: result.failed.length });
    return NextResponse.json({ error: 'Some sets did not save, retrying', failed: result.failed, ...summary }, { status: 503 });
  }

  const saved = result.final.sets.length + result.final.skips.length + result.final.pains.length;
  if (saved > 0) {
    const now = new Date().toISOString();
    const claimed = await claimVoiceLogs({ ids: body.logIds, clientId: ctx.user.id, workoutId, final: result.final });
    if (body.offline.length) {
      await writeVoiceLogs(
        body.offline.map((t) => ({
          id: t.id,
          clientId: ctx.user.id,
          workoutId,
          exerciseId: null,
          transcript: t.transcript,
          draft: t.draft,
          parser: 'offline' as const,
          createdAt: t.createdAt ?? null,
          loggedAt: now,
          final: result.final,
        })),
      );
    }
    // One push per voice log: a racing duplicate that claimed nothing (its
    // twin already stamped the turns) stays quiet.
    const first = claimed > 0 || state.found === 0;
    if (first && ctx.actor === 'client') queueSummaryPush(ctx.user.name, ctx.workout.dayId, result.final);
  }

  logger.info('voice.batch_logged', {
    workoutId,
    sets: result.logged.length,
    skips: result.skipped.length,
    pains: result.pains.length,
    dropped: result.dropped.length,
  });
  return NextResponse.json({ ok: true, ...summary });
}
