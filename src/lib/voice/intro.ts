/**
 * The one-time "New: log by voice" card on /today: who sees it, and the
 * captions burned over Andrew's demo video.
 *
 * Captions are a timed overlay (cue array + timeupdate), not a <track>:
 * iPhone only draws WebVTT tracks in its own fullscreen player, and this
 * video plays inline.
 */

export const VOICE_INTRO_VIDEO = '/voice-intro/voice-demo.mp4';
export const VOICE_INTRO_POSTER = '/voice-intro/voice-demo-poster.jpg';
/** Stored frame size of the MP4 (upright, portrait). */
export const VOICE_INTRO_ASPECT = '720 / 1088';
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

export const VOICE_INTRO_CUES: readonly Cue[] = [
  { start: 0.0, end: 2.2, text: 'Okay guys, I added a new feature to the app.' },
  { start: 2.2, end: 4.2, text: "Look down here, there's a microphone button now." },
  { start: 4.2, end: 9.0, text: 'I can log any weight, any reps, for multiple sets at a time.' },
  { start: 9.0, end: 12.5, text: 'So I did 75 kilos for the first set,' },
  { start: 12.5, end: 16.2, text: 'I had some minor knee pain, I did seven reps,' },
  { start: 16.2, end: 19.0, text: 'on the second set I did 80 kilos for six,' },
  { start: 19.0, end: 21.8, text: 'and on the third set the same weight, but for nine.' },
  { start: 21.8, end: 26.6, text: 'It writes down everything I said and understands it,' },
  { start: 26.6, end: 30.5, text: 'and it actually logs it for me.' },
  { start: 30.5, end: 35.0, text: "Here's what I said and what it understood. It got the pain too." },
  { start: 35.0, end: 39.0, text: 'Tap "It\'s right" to confirm what it heard.' },
  { start: 39.0, end: 43.2, text: "That's all saved. It's much faster now." },
  { start: 43.2, end: 46.2, text: 'You can still type it yourself, whatever is easier.' },
];

/** The amber "Check: last time 190 kg" rows are on screen in this window. */
export const VOICE_INTRO_CHECK_CHIP = {
  start: 30.5,
  end: 38.5,
  text: 'Yellow = far from your last session. Double check it.',
};

/** Caption on screen at `t` seconds, or null between/after cues. */
export function cueAt(t: number, cues: readonly Cue[] = VOICE_INTRO_CUES): string | null {
  for (const c of cues) if (t >= c.start && t < c.end) return c.text;
  return null;
}

export function checkChipAt(t: number): boolean {
  return t >= VOICE_INTRO_CHECK_CHIP.start && t < VOICE_INTRO_CHECK_CHIP.end;
}
