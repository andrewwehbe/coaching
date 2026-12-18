/**
 * The listening waveform's level, from the speech recogniser's own events.
 *
 * Not a volume meter. A real meter needs a second getUserMedia stream next
 * to SpeechRecognition, and that makes Edge and Chrome on Windows (and iOS)
 * return blank transcripts (tested 2026-12-17, see use-voice-capture.ts).
 * So the level is built from real signals the recogniser already gives:
 *
 *   onsoundstart / onsoundend     sound present (low level)
 *   onspeechstart / onspeechend   speech present (high level)
 *   onresult                      words arriving: the growth in heard text
 *                                 since the last result is a burst
 *
 * Silence is a flat line. Some browsers never send the end events, so a
 * "present" flag only counts while there is recent evidence (a start event
 * or a result); after that the level settles on its own.
 *
 * Pure and client-safe: the hook writes events into a VoiceMeter, the
 * waveform calls advanceLevel once per animation frame.
 */

export type VoiceMeter = {
  sound: boolean;
  speech: boolean;
  /** Last onsoundstart / onspeechstart / onresult, ms (performance.now clock). */
  soundAt: number;
  speechAt: number;
  resultAt: number;
  /** Extra height from the latest words, 0..1, decays. */
  burst: number;
  /** Smoothed output, 0..1. */
  level: number;
  /** Time of the last advanceLevel call, 0 = never. */
  at: number;
};

/** Speech level with no fresh words (between words while talking). */
export const SPEECH_FLOOR = 0.3;
/** Sound but no speech (background noise, breathing). */
export const SOUND_LEVEL = 0.12;
/** A result counts as speech for this long. */
export const RESULT_HOLD_MS = 600;
/** speech/sound flags without fresh evidence stop counting after these. */
export const SPEECH_STALE_MS = 1500;
export const SOUND_STALE_MS = 3000;
export const BURST_HALF_LIFE_MS = 250;
export const ATTACK_MS = 50;
export const RELEASE_MS = 280;

export function newMeter(): VoiceMeter {
  return { sound: false, speech: false, soundAt: -Infinity, speechAt: -Infinity, resultAt: -Infinity, burst: 0, level: 0, at: 0 };
}

/** Resets to silence (a new turn or a new recognition session). */
export function resetMeter(m: VoiceMeter): void {
  Object.assign(m, newMeter(), { level: m.level, at: m.at });
}

/**
 * Burst size for a result whose heard text grew by `growth` characters.
 * Any result is real evidence of words; more new text = a bigger burst.
 */
export function burstFor(growth: number): number {
  if (!(growth > 0)) return 0.25;
  return Math.min(1, 0.4 + growth / 15);
}

export function noteSound(m: VoiceMeter, on: boolean, now: number): void {
  m.sound = on;
  if (on) m.soundAt = now;
}

export function noteSpeech(m: VoiceMeter, on: boolean, now: number): void {
  m.speech = on;
  if (on) m.speechAt = now;
}

export function noteResult(m: VoiceMeter, growth: number, now: number): void {
  m.resultAt = now;
  m.burst = Math.max(m.burst, burstFor(growth));
}

/** Where the level is heading right now (before smoothing). */
export function targetLevel(m: VoiceMeter, now: number): number {
  const fresh = now - m.resultAt < RESULT_HOLD_MS;
  const speaking = fresh || (m.speech && now - Math.max(m.speechAt, m.resultAt) < SPEECH_STALE_MS);
  if (speaking) return SPEECH_FLOOR + (1 - SPEECH_FLOOR) * m.burst;
  const sound = m.sound && now - Math.max(m.soundAt, m.speechAt, m.resultAt) < SOUND_STALE_MS;
  return sound ? SOUND_LEVEL : 0;
}

/**
 * One animation frame: decays the burst, eases the level toward the target
 * (fast up, slower down) and returns it. Frame gaps are capped so a tab
 * coming back does not jump.
 */
export function advanceLevel(m: VoiceMeter, now: number): number {
  const dt = m.at ? Math.min(Math.max(now - m.at, 0), 100) : 16;
  m.at = now;
  m.burst *= Math.pow(0.5, dt / BURST_HALF_LIFE_MS);
  if (m.burst < 0.001) m.burst = 0;
  const target = targetLevel(m, now);
  const tau = target > m.level ? ATTACK_MS : RELEASE_MS;
  m.level += (target - m.level) * (1 - Math.exp(-dt / tau));
  if (Math.abs(m.level - target) < 0.001) m.level = target;
  return m.level;
}

/**
 * Bar height (scaleY) for bar i of n at level 0..1. Centre bars tallest;
 * a per-bar wobble, scaled by the level, so talking looks alive and
 * silence stays a flat line. reduced = prefers-reduced-motion: no wobble.
 */
export function barHeight(level: number, i: number, n: number, t: number, reduced: boolean): number {
  const mid = (n - 1) / 2;
  const envelope = 1 - (Math.abs(i - mid) / mid) * 0.7;
  const wobble = reduced ? 1 : 0.55 + 0.45 * Math.abs(Math.sin(t / 95 + i * 1.7) * Math.cos(t / 230 + i * 0.9));
  return Math.max(0.1, Math.min(1, 0.1 + level * envelope * wobble));
}
