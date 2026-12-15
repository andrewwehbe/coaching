import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';

import { SESSION_COOKIE } from '@/lib/auth';
import { log as logger } from '@/lib/log';
import { loadOpenClientWorkout } from '@/lib/workout-guard';
import { claudeAvailable, parseWithClaude } from '@/lib/voice/claude-parser';
import { MAX_TRANSCRIPT_CHARS, voiceLoggingEnabled } from '@/lib/voice/config';
import { loadVoiceContext } from '@/lib/voice/load-context';
import { parseLocally } from '@/lib/voice/local-parser';
import { takeVoiceToken } from '@/lib/voice/rate-limit';
import type { VoiceDraft } from '@/lib/voice/types';

const Unit = z.enum(['kg', 'lb']);
const CtxSet = z.object({
  setNumber: z.number().int().min(1).max(50),
  weight: z.number().min(-500).max(1500).nullable(),
  unit: Unit.nullable(),
  reps: z.number().int().min(0).max(500).nullable(),
  minutes: z.number().int().min(0).max(600).nullable().optional(),
});
const Draft = z.object({
  sets: z
    .array(
      z.object({
        exerciseId: z.string().uuid(),
        setNumber: z.number().int().min(1).max(20),
        weight: z.number().min(-500).max(1500).nullable(),
        unit: Unit,
        reps: z.number().int().min(0).max(500).nullable(),
        minutes: z.number().int().min(0).max(600).nullable(),
        note: z.string().max(500).nullable(),
      }),
    )
    .max(60),
  skips: z.array(z.object({ exerciseId: z.string().uuid(), reason: z.string().max(500) })).max(20),
  pains: z
    .array(
      z.object({
        exerciseId: z.string().uuid(),
        setNumber: z.number().int().min(1).max(20).nullable(),
        note: z.string().max(500),
      }),
    )
    .max(20),
  questions: z
    .array(
      z.object({
        exerciseId: z.string().uuid().nullable(),
        setNumber: z.number().int().nullable(),
        text: z.string().max(300),
      }),
    )
    .max(20),
});

const Body = z.object({
  workoutId: z.string().uuid(),
  transcript: z.string().trim().min(1).max(MAX_TRANSCRIPT_CHARS),
  currentExerciseId: z.string().uuid(),
  currentSetNumber: z.number().int().min(1).max(20),
  defaultUnit: Unit,
  /** Present when the utterance is a correction of an existing draft. */
  draft: Draft.nullable().optional(),
  /** The phone's view of logged sets (may be ahead of the DB when offline). */
  logged: z.record(z.string().uuid(), z.array(CtxSet).max(30)).optional(),
});

/**
 * Voice logging, step 2 of 3: turn a transcript into a draft of sets.
 * (Step 1, speech-to-text, runs in the browser via the Web Speech API;
 * step 3, logging, reuses the normal set route.) Nothing is written here.
 *
 * Claude Haiku parses when ANTHROPIC_API_KEY is set; the deterministic
 * local parser answers when it is not, or when Claude fails.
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

  const rate = takeVoiceToken(createHash('sha256').update(token).digest('hex'));
  if (!rate.ok) {
    return NextResponse.json(
      { error: 'Too many voice requests. Give it a minute, or type your sets.' },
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

  if (claudeAvailable()) {
    const started = Date.now();
    try {
      const result = await parseWithClaude(body.transcript, voiceCtx, draft);
      logger.info('voice.parsed', {
        workoutId: body.workoutId,
        source: 'claude',
        ms: Date.now() - started,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        sets: result.draft.sets.length,
        questions: result.draft.questions.length,
      });
      return NextResponse.json({ draft: result.draft, source: 'claude' });
    } catch (err) {
      logger.error('voice.claude_failed', err, { workoutId: body.workoutId, ms: Date.now() - started });
    }
  }

  const local = parseLocally(body.transcript, voiceCtx, draft);
  logger.info('voice.parsed', { workoutId: body.workoutId, source: 'local', sets: local.sets.length });
  return NextResponse.json({ draft: local, source: 'local' });
}
