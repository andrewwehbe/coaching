/**
 * Per-client rate limit for the voice parse route, kept in the database so
 * every serverless instance shares it (migration 0048, voice_rate_take).
 * One atomic call checks and counts: a burst window (RATE_LIMIT_MAX per
 * RATE_LIMIT_WINDOW_SEC) plus a daily cap (RATE_LIMIT_DAILY_MAX, Beirut
 * day). A refused call is not counted.
 *
 * If the database call itself fails the parse is allowed (fail open): this
 * is a cost guard, and a DB outage already breaks logging anyway.
 */
import 'server-only';

import { log } from '@/lib/log';
import { db } from '@/lib/supabase';
import { RATE_LIMIT_DAILY_MAX, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_SEC } from './config';

export type VoiceRateResult = {
  ok: boolean;
  retryAfterSec: number;
  /** Which limit refused it. */
  reason: 'burst' | 'day' | null;
};

export async function takeVoiceToken(clientId: string): Promise<VoiceRateResult> {
  try {
    const { data, error } = await db().rpc('voice_rate_take', {
      p_client_id: clientId,
      p_burst_max: RATE_LIMIT_MAX,
      p_burst_secs: RATE_LIMIT_WINDOW_SEC,
      p_daily_max: RATE_LIMIT_DAILY_MAX,
    });
    if (error) throw error;
    const row = (Array.isArray(data) ? data[0] : data) as
      | { allowed: boolean; retry_after_sec: number; reason: string | null }
      | null
      | undefined;
    if (!row) throw new Error('voice_rate_take returned no row');
    return {
      ok: !!row.allowed,
      retryAfterSec: Math.max(0, Number(row.retry_after_sec) || 0),
      reason: row.reason === 'burst' || row.reason === 'day' ? row.reason : null,
    };
  } catch (err) {
    log.error('voice.rate_limit_failed', err, { clientId });
    return { ok: true, retryAfterSec: 0, reason: null };
  }
}

/** The message the review sheet shows on a 429. */
export function rateLimitMessage(reason: VoiceRateResult['reason']): string {
  return reason === 'day'
    ? "That's today's voice limit. Until tomorrow it's read on your phone: check the numbers, then log."
    : "Lots of voice in a row. For a few minutes it's read on your phone: check the numbers, then log.";
}
