import { randomUUID } from 'node:crypto';
import { NextResponse, after } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';

import { SESSION_COOKIE } from '@/lib/auth';
import { log as logger } from '@/lib/log';
import { loadOpenClientWorkout } from '@/lib/workout-guard';
import { claudeAvailable, parseWithClaude } from '@/lib/voice/claude-parser';
import { MAX_TRANSCRIPT_CHARS, VOICE_MODEL, voiceLoggingEnabled } from '@/lib/voice/config';
import { loadVoiceContext } from '@/lib/voice/load-context';
import { parseLocally } from '@/lib/voice/local-parser';
import { rateLimitMessage, takeVoiceToken } from '@/lib/voice/rate-limit';
import { CtxSetSchema, DraftSchema, UnitSchema } from '@/lib/voice/schema';
import type { VoiceDraft } from '@/lib/voice/types';
import { writeVoiceLogs, type VoiceLogInsert } from '@/lib/voice/voice-log';

const Body = z.object({
  workoutId: z.string().uuid(),
  transcript: z.string().trim().min(1).max(MAX_TRANSCRIPT_CHARS),
  currentExerciseId: z.string().uuid(),
  currentSetNumber: z.number().int().min(1).max(20),
  defaultUnit: UnitSchema,
  /** Present when the utterance is a correction of an existing draft. */
  draft: DraftSchema.nullable().optional(),
  /** The phone's view of logged sets (may be ahead of the DB when offline). */
  logged: z.record(z.string().uuid(), z.array(CtxSetSchema).max(30)).optional(),
});

/**
 * Voice logging, step 2 of 3: turn a transcript into a draft of sets.
 * (Step 1, speech-to-text, runs in the browser via the Web Speech API;
 * step 3, logging, reuses the normal set route.) No sets are written here.
 *
 * Claude Haiku parses when ANTHROPIC_API_KEY is set; the deterministic
 * local parser answers when it is not, or when Claude fails.
 *
 * Every parse is kept in voice_logs (written after the response, never
 * blocking or failing the parse); the response carries its id so the sheet
 * can mark it logged when the client confirms.
 */
export async function POST(req: Request) {
  if (!voiceLoggingEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    logger.warn('voice.invalid_payload', { issues: parsed.error.flatten() });
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const body = parsed.data;

  // Ownership: the session must own this (open) workout, or be the coach
  // driving a PT client's session. Same guard as skip/pain.
  const ctx = await loadOpenClientWorkout(body.workoutId);
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const rate = await takeVoiceToken(ctx.user.id);
  if (!rate.ok) {
    return NextResponse.json(
      { error: rateLimitMessage(rate.reason) },
      { status: 429, headers: { 'retry-after': String(rate.retryAfterSec) } },
    );
  }

  const voiceCtx = await loadVoiceContext(ctx, {
    currentExerciseId: body.currentExerciseId,
    currentSetNumber: body.currentSetNumber,
    defaultUnit: body.defaultUnit,
    clientLogged: body.logged,
  });
  if (!voiceCtx) {
    return NextResponse.json({ error: 'Exercise not in this workout' }, { status: 400 });
  }

  // Drop anything in the incoming draft that does not belong to this workout.
  const known = new Set(voiceCtx.exercises.map((e) => e.id));
  const draft: VoiceDraft | null = body.draft
    ? {
        sets: body.draft.sets.filter((s) => known.has(s.exerciseId)),
        skips: body.draft.skips.filter((s) => known.has(s.exerciseId)),
        pains: body.draft.pains.filter((p) => known.has(p.exerciseId)),
        questions: [],
      }
    : null;

  const logId = randomUUID();
  const keep = (row: Omit<VoiceLogInsert, 'id' | 'clientId' | 'workoutId' | 'exerciseId' | 'transcript'>) => {
    // Keeping the record must never break the parse.
    try {
      after(() =>
        writeVoiceLogs([
          {
            id: logId,
            clientId: ctx.user.id,
            workoutId: body.workoutId,
            exerciseId: body.currentExerciseId,
            transcript: body.transcript,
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
      const result = await parseWithClaude(body.transcript, voiceCtx, draft);
      const ms = Date.now() - started;
      logger.info('voice.parsed', {
        workoutId: body.workoutId,
        source: 'claude',
        ms,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        sets: result.draft.sets.length,
        questions: result.draft.questions.length,
      });
      keep({
        draft: result.draft,
        parser: 'claude',
        model: VOICE_MODEL,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        latencyMs: ms,
      });
      return NextResponse.json({ draft: result.draft, source: 'claude', logId });
    } catch (err) {
      logger.error('voice.claude_failed', err, { workoutId: body.workoutId, ms: Date.now() - started });
    }
  }

  const started = Date.now();
  const local = parseLocally(body.transcript, voiceCtx, draft);
  logger.info('voice.parsed', { workoutId: body.workoutId, source: 'local', sets: local.sets.length });
  keep({ draft: local, parser: 'local', latencyMs: Date.now() - started });
  return NextResponse.json({ draft: local, source: 'local', logId });
}
