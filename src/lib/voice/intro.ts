/**
 * The one-time "New: log by voice" card on /today: who sees it, and the
 * captions burned over Andrew's demo video.
 *
 * Captions are a timed overlay (cue array + timeupdate), not a <track>:
 * iPhone only draws WebVTT tracks in its own fullscreen player, and this
 * video plays inline.
 */

// New file names per recording, so no browser or CDN keeps an old cut.
export const VOICE_INTRO_VIDEO = '/voice-intro/voice-demo-v2.mp4';
export const VOICE_INTRO_POSTER = '/voice-intro/voice-demo-v2-poster.jpg';
/** Stored frame size of the MP4 (upright, portrait). */
export const VOICE_INTRO_ASPECT = '464 / 832';
/** `?voice-intro=1` on /today shows the card again, even when seen. */
export const VOICE_INTRO_FORCE_PARAM = 'voice-intro';

/**
 * Server half of the decision. The client half (the browser must offer
 * SpeechRecognition) runs in the card itself, because only the browser
 * knows; when it says no, the card neither shows nor marks seen.
 */
export function shouldOfferVoiceIntro(input: {
  userType: 'client' | 'coach';
  flagOn: boolean;
  seenAt: string | null | undefined;
  force: boolean;
}): boolean {
  if (input.userType !== 'client') return false;
  if (!input.flagOn) return false;
  if (input.force) return true;
  return !input.seenAt;
}

/** True when the search param asks for the card ("1" only). */
export function isForceParam(value: string | string[] | undefined): boolean {
  const v = Array.isArray(value) ? value[0] : value;
  return v === '1';
}

export type Cue = { start: number; end: number; text: string };

/** Timed to the 2026-12-20 recording (whole-workout voice on the overview). */
export const VOICE_INTRO_CUES: readonly Cue[] = [
  { start: 0.0, end: 2.4, text: 'Hi guys, I want to show you a new feature in the app.' },
  { start: 2.4, end: 4.3, text: 'This is a full body day.' },
  { start: 4.3, end: 6.9, text: 'You can see all the exercises, their sets and reps.' },
  { start: 6.9, end: 8.3, text: "And down here, there's voice mode." },
  { start: 8.3, end: 11.9, text: 'With voice mode I can log any set, anywhere in the workout.' },
  { start: 11.9, end: 14.3, text: 'Any exercise. Multiple exercises, multiple sets.' },
  { start: 14.3, end: 16.0, text: "I'll show you real quick." },
  { start: 16.0, end: 19.6, text: 'On cable pullover I did 60 kilos for six reps on the first set,' },
  { start: 19.6, end: 22.0, text: 'and seven reps on the second set.' },
  { start: 22.0, end: 26.4, text: 'On rope tricep extension I did 75 kilos for nine reps.' },
  { start: 26.4, end: 29.8, text: 'It takes what I said, writes it down, and understands it.' },
  { start: 29.8, end: 34.0, text: 'It figures out which exercise I was talking about.' },
  { start: 34.0, end: 36.5, text: 'It logs them for me. All I have to do is save.' },
  { start: 36.5, end: 39.8, text: "It's very fast. You can log a whole workout at once." },
  { start: 39.8, end: 42.5, text: 'For people who still want to log it themselves,' },
  { start: 42.5, end: 45.1, text: "just tap the exercise and you're back to the normal screen." },
  { start: 45.1, end: 48.0, text: 'Next, previous, all the same.' },
];

/** Caption on screen at `t` seconds, or null between/after cues. */
export function cueAt(t: number, cues: readonly Cue[] = VOICE_INTRO_CUES): string | null {
  for (const c of cues) if (t >= c.start && t < c.end) return c.text;
  return null;
}
