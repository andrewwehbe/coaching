/**
 * Basic per-session rate limit for the voice parse route: a sliding window
 * kept in memory. Per server instance only (serverless instances do not
 * share it), which is fine as a cost guard against a stuck mic loop, not
 * as abuse protection. Swap for a DB counter if voice goes to production
 * at scale.
 */
import { RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS } from './config';

const hits = new Map<string, number[]>();

export function takeVoiceToken(
  key: string,
  now: number = Date.now(),
  max: number = RATE_LIMIT_MAX,
  windowMs: number = RATE_LIMIT_WINDOW_MS,
): { ok: boolean; retryAfterSec: number } {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return { ok: false, retryAfterSec: Math.ceil((windowMs - (now - recent[0])) / 1000) };
  }
  recent.push(now);
  hits.set(key, recent);
  // Keep the map from growing without bound.
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  }
  return { ok: true, retryAfterSec: 0 };
}

/** Test helper. */
export function resetVoiceRateLimit(): void {
  hits.clear();
}
