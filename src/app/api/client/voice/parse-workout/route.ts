import { randomUUID } from 'node:crypto';
import { NextResponse, after } from 'next/server';
import { z } from 'zod';

import { log as logger } from '@/lib/log';
import { claudeAvailable, parseWorkoutVoice } from '@/lib/voice/claude-parser';
import { MAX_TRANSCRIPT_CHARS, VOICE_MODEL } from '@/lib/voice/config';
import { loadVoiceContext } from '@/lib/voice/load-context';
import { gateVoiceRoute } from '@/lib/voice/route-gate';
import { CtxSetSchema, UnitSchema } from '@/lib/voice/schema';
import { writeVoiceLogs, type VoiceLogInsert } from '@/lib/voice/voice-log';
import { parseWorkoutLocally } from '@/lib/voice/workout-local-parser';
import { workoutParseToDraft, WorkoutParseSchema, type WorkoutParse } from '@/lib/voice/workout-parse';

const Body = z.object({
  workoutId: z.string().uuid(),
  transcript: z.string().trim().min(1).max(MAX_TRANSCRIPT_CHARS),
  defaultUnit: UnitSchema,
  /** Present when the utterance corrects the review screen's current draft. */
  draft: WorkoutParseSchema.nullable().optional(),
  /** The phone's view of logged sets (may be ahead of the DB when offline). */
  logged: z.record(z.string().uuid(), z.array(CtxSetSchema).max(30)).optional(),
});

/**
 * Whole-workout voice logging, parse step: one transcript about any
 * exercises of the workout becomes a WorkoutParse (workout-parse.ts). No
 * sets are written here; the review screen confirms, then logs through
 * voice/log-workout.
 *
 * Same gate as voice/parse (flag, session, body, ownership, rate limit,
 * route-gate.ts). Haiku parses when ANTHROPIC_API_KEY is set; the local
 * workout parser answers when it is not, or when Haiku fails. Every parse
 * is kept in voice_logs (exercise_id null: it is about the whole workout);
 * the response carries its id for voice/log-workout's logIds.
 */
export async function POST(req: Request) {
  const gate = await gateVoiceRoute(req, Body, { invalidEvent: 'voice.workout_invalid_payload' });
  if (!gate.ok) return gate.response;
  const { body, ctx } = gate;

  const voiceCtx = await loadVoiceContext(ctx, {
    currentSetNumber: 1,
    defaultUnit: body.defaultUnit,
    clientLogged: body.logged,
  });
  if (!voiceCtx) return NextResponse.json({ error: 'No exercises in this workout' }, { status: 400 });
  const wctx = { exercises: voiceCtx.exercises };

  // Drop anything in the incoming draft that does not belong to this workout.
  const known = new Map(voiceCtx.exercises.map((e) => [e.id, e.name]));
  const draft: WorkoutParse | null = body.draft
    ? {
        items: body.draft.items
          .filter((it) => known.has(it.exerciseId))
          .map((it) => ({ ...it, exerciseName: known.get(it.exerciseId)! })),
        unmatched: [],
      }
    : null;

  const logId = randomUUID();
  const keep = (parse: WorkoutParse, row: Omit<VoiceLogInsert, 'id' | 'clientId' | 'workoutId' | 'exerciseId' | 'transcript' | 'draft'>) => {
    // Keeping the record must never break the parse.
    try {
      after(() =>
        writeVoiceLogs([
          {
            id: logId,
            clientId: ctx.user.id,
            workoutId: body.workoutId,
            exerciseId: null,
            transcript: body.transcript,
            draft: workoutParseToDraft(parse),
            ...row,
          },
        ]).catch((err) => logger.error('voice.log_insert_failed', err, { workoutId: body.workoutId })),
      );
    } catch (err) {
      logger.error('voice.log_schedule_failed', err, { workoutId: body.workoutId });
    }
  };

  if (claudeAvailable()) {
    const started = Date.now();
    try {
      const result = await parseWorkoutVoice(body.transcript, wctx, draft);
      const ms = Date.now() - started;
      logger.info('voice.workout_parsed', {
        workoutId: body.workoutId,
        source: 'claude',
        ms,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        items: result.parse.items.length,
        unmatched: result.parse.unmatched.length,
        question: !!result.parse.question,
      });
      keep(result.parse, {
        parser: 'claude',
        model: VOICE_MODEL,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        latencyMs: ms,
      });
      return NextResponse.json({ parse: result.parse, source: 'claude', logId });
    } catch (err) {
      logger.error('voice.workout_claude_failed', err, { workoutId: body.workoutId, ms: Date.now() - started });
    }
  }

  const started = Date.now();
  const local = parseWorkoutLocally(body.transcript, wctx, draft);
  logger.info('voice.workout_parsed', { workoutId: body.workoutId, source: 'local', items: local.items.length });
  keep(local, { parser: 'local', latencyMs: Date.now() - started });
  return NextResponse.json({ parse: local, source: 'local', logId });
}
