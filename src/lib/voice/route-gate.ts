/**
 * The gate every voice parse route passes, in this order: feature flag
 * (404), session cookie (401), body (400), workout ownership (401: the
 * session owns this open workout, or is the coach driving a PT client's
 * session), then the per-client rate limit (429, voice_rate_take). Shared
 * by voice/parse and voice/parse-workout so they cannot drift apart.
 */
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import type { z } from 'zod';

import { SESSION_COOKIE } from '@/lib/auth';
import { log as logger } from '@/lib/log';
import { loadOpenClientWorkout, type WorkoutContext } from '@/lib/workout-guard';
import { voiceLoggingEnabled } from './config';
import { rateLimitMessage, takeVoiceToken } from './rate-limit';

export type GateResult<T> = { ok: true; body: T; ctx: WorkoutContext } | { ok: false; response: NextResponse };

export async function gateVoiceRoute<T extends { workoutId: string }>(
  req: Request,
  schema: z.ZodType<T>,
  opts: {
    /** Log event for a bad body. */
    invalidEvent: string;
    /**
     * Status for a rate-limited call. 429 for parse (the sheet reads it on
     * the phone instead); a queued write must not get a 4xx (the offline
     * queue drops 4xx for good), so the log route passes 503.
     */
    limitedStatus?: number;
  },
): Promise<GateResult<T>> {
  if (!voiceLoggingEnabled()) {
    return { ok: false, response: NextResponse.json({ error: 'Not found' }, { status: 404 }) };
  }
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    logger.warn(opts.invalidEvent, { issues: parsed.error.flatten() });
    return { ok: false, response: NextResponse.json({ error: 'Invalid request' }, { status: 400 }) };
  }

  const ctx = await loadOpenClientWorkout(parsed.data.workoutId);
  if (!ctx) return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };

  const rate = await takeVoiceToken(ctx.user.id);
  if (!rate.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: rateLimitMessage(rate.reason) },
        { status: opts.limitedStatus ?? 429, headers: { 'retry-after': String(rate.retryAfterSec) } },
      ),
    };
  }
  return { ok: true, body: parsed.data, ctx };
}
