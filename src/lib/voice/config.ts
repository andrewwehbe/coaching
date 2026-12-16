/**
 * Voice logging knobs. Kept in one place so they are easy to change.
 */

/**
 * Speech recognition language (BCP 47). Clients mix English and Lebanese
 * Arabic; en-US gives the best digit transcription for "72.5 for 7".
 * Try 'ar-LB' here (or make it per client) if Arabic numbers matter more.
 */
export const VOICE_LANG = 'en-US';

/** Stop listening after this long without new speech. */
export const SILENCE_STOP_MS = 1500;

/** Give up if nothing at all is heard for this long after opening the mic. */
export const NO_SPEECH_STOP_MS = 7000;

/** Hard cap on one listening turn. */
export const MAX_LISTEN_MS = 30000;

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

/** Longest transcript we accept. */
export const MAX_TRANSCRIPT_CHARS = 400;

/** Basic per-session rate limit for the parse route. */
export const RATE_LIMIT_MAX = 20;
export const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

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
