/**
 * Voice logging knobs. Kept in one place so they are easy to change.
 */

/**
 * Speech recognition language (BCP 47). Clients mix English and Lebanese
 * Arabic; en-US gives the best digit transcription for "72.5 for 7".
 * Try 'ar-LB' here (or make it per client) if Arabic numbers matter more.
 */
export const VOICE_LANG = 'en-US';

/**
 * No pause, length or time limit on listening (Andrew, 2026-12-17: "I don't
 * want any limit"). The person ends it by releasing or tapping the mic. The
 * only guard: a mic left open with nothing said for this long closes.
 */
export const IDLE_STOP_MS = 60_000;

/** A press longer than this is hold-to-talk; shorter is tap-to-toggle. */
export const HOLD_THRESHOLD_MS = 350;

/** Haiku model for parsing. */
export const VOICE_MODEL = 'claude-haiku-5-5';

/**
 * Input-token budget per parse call. Measured with count_tokens on
 * claude-haiku-5-5: the forced tool call (fixed tool-use preamble plus the
 * log_draft schema) is ~970 tokens and the system prompt ~560 before any
 * workout context, so the original 1,500 target cannot hold. A 5-exercise
 * day measures ~1,750 to 1,870; longer days get their context trimmed
 * (other exercises' history first) to stay under this.
 */
export const MAX_PROMPT_TOKENS = 2000;

/**
 * Abuse guard only, not a product limit: about 1,000 spoken words, several
 * minutes of talking. Real logging never gets near it.
 */
export const MAX_TRANSCRIPT_CHARS = 6000;

/**
 * Parse rate limit per client, counted in the database (voice_rate_take,
 * migration 0048) so every serverless instance shares it. A cost guard
 * against a stuck mic loop, far above real logging.
 */
export const RATE_LIMIT_MAX = 20;
export const RATE_LIMIT_WINDOW_SEC = 5 * 60;
export const RATE_LIMIT_DAILY_MAX = 300;

/**
 * Plausibility check on drafted sets (plausibility.ts). A weight more than
 * this fraction above or below the reference (last set today, else last
 * time) gets an amber "Check" the client must tap before logging.
 */
export const PLAUSIBLE_WEIGHT_SWING = 0.4;
/** A weight this many times bigger or smaller reads as a misplaced digit. */
export const PLAUSIBLE_TENFOLD = 7;
/** More reps than this on a non-cardio set gets a check. */
export const PLAUSIBLE_MAX_REPS = 30;

/** Undo window after "Log N sets" before the sets are sent. */
export const UNDO_WINDOW_MS = 4000;

/**
 * Feature flag. Fails closed: anything but the exact string "on" means no
 * mic UI and a 404 from the parse route. NEXT_PUBLIC_ so the client bundle
 * sees it (inlined at build time, so a change needs a rebuild/restart).
 */
export function voiceLoggingEnabled(): boolean {
  return process.env.NEXT_PUBLIC_VOICE_LOGGING === 'on';
}
