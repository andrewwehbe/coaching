'use client';

/**
 * Mic capture for voice logging: live words from the Web Speech API.
 *
 * No length or pause limit: listening ends only when the person releases
 * the mic (hold-to-talk) or taps it again (tap-to-toggle). Browsers end a
 * recognition session on their own after a pause or a minute or so; when
 * that happens we start a new session and keep the words heard so far.
 * The one guard is IDLE_STOP_MS: a mic left open with nothing said for that
 * long closes itself. Leaving the app (hidden tab, locked phone) also ends
 * the turn, keeping the words.
 *
 * Browser speech recognition is the only transcriber today; see
 * src/lib/voice/server-transcription.ts for the server-side hook.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { IDLE_STOP_MS, VOICE_LANG } from '@/lib/voice/config';
import { newMeter, noteResult, noteSound, noteSpeech, resetMeter, type VoiceMeter } from '@/lib/voice/level';

// Minimal Web Speech typings (not in TypeScript's DOM lib).
type SpeechAlternative = { transcript: string };
type SpeechResult = { isFinal: boolean; 0: SpeechAlternative; length: number };
type SpeechResultEvent = { resultIndex: number; results: ArrayLike<SpeechResult> };
type SpeechErrorEvent = { error: string };
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechResultEvent) => void) | null;
  onerror: ((e: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  onsoundstart: (() => void) | null;
  onsoundend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * No volume meter: opening a second mic stream next to the recogniser makes
 * Edge and Chrome on Windows return empty transcripts (tested 2026-12-17:
 * recognition works alone, returns blank finals with a parallel
 * getUserMedia, with or without echo cancellation). iOS had the same
 * problem. The waveform is driven by the recogniser's own sound, speech and
 * result events instead (src/lib/voice/level.ts).
 */

/** Restarts that fail this fast, this many times in a row, end the turn. */
const FAST_FAIL_MS = 1000;
const MAX_FAST_FAILS = 3;

function speechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function join(...parts: string[]): string {
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export type CaptureStatus = 'idle' | 'listening' | 'stopping';

/**
 * Microphone permission, read without prompting. 'prompt' means the browser
 * will ask on first use: the logger asks first, before any listening, so the
 * permission prompt never sits on top of a live recording.
 */
export type MicState = 'granted' | 'denied' | 'prompt';

/** Remembered only where the Permissions API can't answer (older Safari). */
const MIC_OK_KEY = 'voice.micGranted';
function rememberMic(ok: boolean) {
  try {
    if (ok) localStorage.setItem(MIC_OK_KEY, '1');
    else localStorage.removeItem(MIC_OK_KEY);
  } catch {
    /* storage blocked: the Permissions API or the prompt still decide */
  }
}
function rememberedMic(): boolean {
  try {
    return localStorage.getItem(MIC_OK_KEY) === '1';
  } catch {
    return false;
  }
}

/** True where a permission request can be made ahead of listening. */
export function canAskForMic(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}
/**
 * 'denied' = the person (or the browser for this site) refused the mic.
 * 'unavailable' = speech recognition is not offered here at all, e.g. an
 * iPhone home-screen app ("service-not-allowed"), no microphone, or an
 * unsupported language. Different fix, different words in the sheet.
 */
export type CaptureProblem = 'denied' | 'unavailable' | 'no-speech' | 'error' | null;

export function useVoiceCapture(opts: {
  /** Called once per listening turn with the final words (may be empty). */
  onDone: (text: string, problem: CaptureProblem) => void;
}) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [status, setStatus] = useState<CaptureStatus>('idle');
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<CaptureProblem>(null);
  /** Live level for the waveform, from the recogniser's events (read per frame). */
  const meterRef = useRef<VoiceMeter>(newMeter());
  /** Heard-text length of the current session, for the result burst. */
  const heardLenRef = useRef(0);

  const recRef = useRef<SpeechRecognitionLike | null>(null);
  /** Words from earlier recognition sessions in this turn. */
  const keptRef = useRef('');
  /** Final and interim words from the current session. */
  const finalRef = useRef('');
  const interimRef = useRef('');
  const lastActivityRef = useRef(0);
  const sessionStartRef = useRef(0);
  const fastFailsRef = useRef(0);
  const tickRef = useRef<number | null>(null);
  const endFallbackRef = useRef<number | null>(null);
  const stoppingRef = useRef(false);
  const doneRef = useRef(false);
  const problemRef = useRef<CaptureProblem>(null);
  const onDoneRef = useRef(opts.onDone);
  useEffect(() => {
    onDoneRef.current = opts.onDone;
  });

  useEffect(() => {
    setSupported(speechCtor() != null);
  }, []);

  // Mic permission, kept current (it can change in Settings while the page is open).
  const [mic, setMic] = useState<MicState | null>(null);
  useEffect(() => {
    let alive = true;
    let status: PermissionStatus | null = null;
    const sync = () => {
      if (alive && status) setMic(status.state);
    };
    (async () => {
      try {
        status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
        sync();
        status.onchange = sync;
      } catch {
        // No Permissions API for the mic: fall back to what worked before.
        if (alive) setMic(rememberedMic() ? 'granted' : 'prompt');
      }
    })();
    return () => {
      alive = false;
      if (status) status.onchange = null;
    };
  }, []);

  /**
   * Asks for the microphone without recording anything: the stream is
   * released at once (a second live stream next to the recogniser blanks its
   * transcripts, see above). 'unsupported' = no way to ask ahead here.
   */
  const requestMic = useCallback(async (): Promise<MicState | 'unsupported'> => {
    if (!canAskForMic()) return 'unsupported';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      rememberMic(true);
      setMic('granted');
      return 'granted';
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        rememberMic(false);
        setMic('denied');
        return 'denied';
      }
      return 'unsupported';
    }
  }, []);

  const clearTimers = useCallback(() => {
    if (tickRef.current != null) window.clearInterval(tickRef.current);
    if (endFallbackRef.current != null) window.clearTimeout(endFallbackRef.current);
    tickRef.current = null;
    endFallbackRef.current = null;
  }, []);

  const allWords = () => join(keptRef.current, finalRef.current, interimRef.current);

  /** Ends the turn exactly once and hands the words over. */
  const finish = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    clearTimers();
    recRef.current = null;
    resetMeter(meterRef.current);
    setStatus('idle');
    const words = allWords();
    // Words were heard: a late "no-speech" from a restarted session is noise.
    onDoneRef.current(words, words ? (problemRef.current === 'no-speech' ? null : problemRef.current) : problemRef.current);
  }, [clearTimers]);

  /** Opens one recognition session. Returns false if the browser refused. */
  const openSession = useCallback((): boolean => {
    const Ctor = speechCtor();
    if (!Ctor) return false;
    const rec = new Ctor();
    rec.lang = VOICE_LANG;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    finalRef.current = '';
    interimRef.current = '';
    heardLenRef.current = 0;
    resetMeter(meterRef.current);

    const now = () => performance.now();
    rec.onsoundstart = () => noteSound(meterRef.current, true, now());
    rec.onsoundend = () => noteSound(meterRef.current, false, now());
    rec.onspeechstart = () => noteSpeech(meterRef.current, true, now());
    rec.onspeechend = () => noteSpeech(meterRef.current, false, now());
    rec.onresult = (e) => {
      let fin = '';
      let interim = '';
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) fin += r[0].transcript + ' ';
        else interim += r[0].transcript + ' ';
      }
      finalRef.current = fin.trim();
      interimRef.current = interim.trim();
      // New words since the last result = a burst on the waveform.
      const len = finalRef.current.length + interimRef.current.length;
      noteResult(meterRef.current, len - heardLenRef.current, now());
      heardLenRef.current = len;
      lastActivityRef.current = Date.now();
      fastFailsRef.current = 0;
      setText(allWords());
      // Words came through: the mic is allowed.
      rememberMic(true);
    };
    rec.onerror = (e) => {
      if (e.error === 'aborted') return;
      const p: CaptureProblem =
        e.error === 'not-allowed'
          ? 'denied'
          : e.error === 'service-not-allowed' ||
              e.error === 'audio-capture' ||
              e.error === 'language-not-supported'
            ? 'unavailable'
            : e.error === 'no-speech'
              ? 'no-speech'
              : 'error';
      problemRef.current = p;
      setProblem(p);
      if (p === 'denied') {
        rememberMic(false);
        setMic('denied');
      }
      // Permission problems will not fix themselves on a restart.
      if (p === 'denied' || p === 'unavailable') stoppingRef.current = true;
      // Not offered here: show the typing mode from now on.
      if (p === 'unavailable') setSupported(false);
    };
    rec.onend = () => {
      if (doneRef.current) return;
      // Keep this session's words before anything else happens.
      keptRef.current = join(keptRef.current, finalRef.current, interimRef.current);
      finalRef.current = '';
      interimRef.current = '';
      if (stoppingRef.current) {
        finish();
        return;
      }
      // The browser ended the session by itself: listen again.
      const quick = Date.now() - sessionStartRef.current < FAST_FAIL_MS;
      fastFailsRef.current = quick ? fastFailsRef.current + 1 : 0;
      if (fastFailsRef.current >= MAX_FAST_FAILS || !openSession()) finish();
    };

    try {
      rec.start();
    } catch {
      return false;
    }
    recRef.current = rec;
    sessionStartRef.current = Date.now();
    return true;
  }, [finish]);

  const stop = useCallback(() => {
    const rec = recRef.current;
    if (!rec || doneRef.current) return;
    stoppingRef.current = true;
    setStatus('stopping');
    try {
      rec.stop(); // final results arrive, then onend -> finish()
    } catch {
      finish();
      return;
    }
    // Some browsers never fire onend after stop(); do not hang.
    endFallbackRef.current = window.setTimeout(finish, 1200);
  }, [finish]);

  /** Abandons the turn without calling onDone. */
  const cancel = useCallback(() => {
    doneRef.current = true;
    stoppingRef.current = true;
    clearTimers();
    try {
      recRef.current?.abort();
    } catch {
      /* already stopped */
    }
    recRef.current = null;
    resetMeter(meterRef.current);
    setStatus('idle');
  }, [clearTimers]);

  const start = useCallback(() => {
    if (!speechCtor() || recRef.current) return false;
    keptRef.current = '';
    finalRef.current = '';
    interimRef.current = '';
    doneRef.current = false;
    stoppingRef.current = false;
    fastFailsRef.current = 0;
    setText('');
    setProblem(null);
    problemRef.current = null;

    if (!openSession()) {
      setProblem('error');
      return false;
    }
    lastActivityRef.current = Date.now();
    setStatus('listening');

    // Only guard: a mic left open with nothing said for IDLE_STOP_MS.
    tickRef.current = window.setInterval(() => {
      if (Date.now() - lastActivityRef.current > IDLE_STOP_MS) stop();
    }, 1000);
    return true;
  }, [openSession, stop]);

  useEffect(() => () => cancel(), [cancel]);

  // App switched away or the phone locked mid-listen: end the turn and keep
  // the words (they get read like any other turn), instead of the browser
  // ending sessions in the background and us restarting the mic each time.
  useEffect(() => {
    const stopLive = () => {
      if (recRef.current && !doneRef.current && !stoppingRef.current) stop();
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') stopLive();
    };
    const onPageHide = () => stopLive();
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [stop]);

  return { supported, status, text, problem, meter: meterRef, start, stop, cancel, mic, requestMic };
}
