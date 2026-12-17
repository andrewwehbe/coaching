'use client';

/**
 * Mic capture for voice logging: live words from the Web Speech API plus a
 * mic-level analyser for the waveform. Stops on release/tap, after
 * SILENCE_STOP_MS without new words, or at MAX_LISTEN_MS.
 *
 * Browser speech recognition is the only transcriber today; see
 * src/lib/voice/server-transcription.ts for the server-side hook.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  MAX_LISTEN_MS,
  NO_SPEECH_STOP_MS,
  SILENCE_STOP_MS,
  VOICE_LANG,
} from '@/lib/voice/config';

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
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/** Off: a parallel mic stream blanks the recogniser's transcripts. */
const ENABLE_LEVEL_METER = false;

function speechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export type CaptureStatus = 'idle' | 'listening' | 'stopping';
export type CaptureProblem = 'denied' | 'no-speech' | 'error' | null;

export function useVoiceCapture(opts: {
  /** Called once per listening turn with the final words (may be empty). */
  onDone: (text: string, problem: CaptureProblem) => void;
}) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [status, setStatus] = useState<CaptureStatus>('idle');
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<CaptureProblem>(null);
  /** Live analyser for the waveform; null when the mic stream is unavailable. */
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);

  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const finalRef = useRef('');
  const interimRef = useRef('');
  const startedAtRef = useRef(0);
  const lastWordAtRef = useRef(0);
  const tickRef = useRef<number | null>(null);
  const endFallbackRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const doneRef = useRef(false);
  const problemRef = useRef<CaptureProblem>(null);
  const onDoneRef = useRef(opts.onDone);
  useEffect(() => {
    onDoneRef.current = opts.onDone;
  });

  useEffect(() => {
    setSupported(speechCtor() != null);
  }, []);

  const releaseAudio = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    setAnalyser(null);
  }, []);

  const clearTimers = useCallback(() => {
    if (tickRef.current != null) window.clearInterval(tickRef.current);
    if (endFallbackRef.current != null) window.clearTimeout(endFallbackRef.current);
    tickRef.current = null;
    endFallbackRef.current = null;
  }, []);

  /** Ends the turn exactly once and hands the words over. */
  const finish = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    clearTimers();
    releaseAudio();
    recRef.current = null;
    setStatus('idle');
    const words = `${finalRef.current} ${interimRef.current}`.replace(/\s+/g, ' ').trim();
    onDoneRef.current(words, problemRef.current);
  }, [clearTimers, releaseAudio]);

  const stop = useCallback(() => {
    const rec = recRef.current;
    if (!rec || doneRef.current) return;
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
    clearTimers();
    try {
      recRef.current?.abort();
    } catch {
      /* already stopped */
    }
    recRef.current = null;
    releaseAudio();
    setStatus('idle');
  }, [clearTimers, releaseAudio]);

  const start = useCallback(() => {
    const Ctor = speechCtor();
    if (!Ctor || recRef.current) return false;
    finalRef.current = '';
    interimRef.current = '';
    doneRef.current = false;
    setText('');
    setProblem(null);
    problemRef.current = null;

    const rec = new Ctor();
    rec.lang = VOICE_LANG;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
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
      lastWordAtRef.current = Date.now();
      setText(`${fin}${interim}`.replace(/\s+/g, ' ').trim());
    };
    rec.onerror = (e) => {
      const p: CaptureProblem =
        e.error === 'not-allowed' || e.error === 'service-not-allowed'
          ? 'denied'
          : e.error === 'no-speech'
            ? 'no-speech'
            : e.error === 'aborted'
              ? null
              : 'error';
      problemRef.current = p;
      setProblem(p);
    };
    rec.onend = () => finish();

    try {
      rec.start();
    } catch {
      setProblem('error');
      return false;
    }
    recRef.current = rec;
    startedAtRef.current = Date.now();
    lastWordAtRef.current = 0;
    setStatus('listening');

    tickRef.current = window.setInterval(() => {
      const now = Date.now();
      const heard = lastWordAtRef.current > 0;
      if (heard && now - lastWordAtRef.current > SILENCE_STOP_MS) stop();
      else if (!heard && now - startedAtRef.current > NO_SPEECH_STOP_MS) stop();
      else if (now - startedAtRef.current > MAX_LISTEN_MS) stop();
    }, 150);

    // Waveform: no second mic stream. Opening one next to the recogniser
    // makes Edge and Chrome on Windows return empty transcripts (tested
    // 2026-12-17: recognition works alone, returns blank finals with a
    // parallel getUserMedia, with or without echo cancellation). iOS had the
    // same problem. The waveform shows its idle animation instead.
    if (ENABLE_LEVEL_METER && navigator.mediaDevices?.getUserMedia) {
      navigator.mediaDevices
        .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
        .then((stream) => {
          if (doneRef.current) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          const Ctx =
            window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!Ctx) return;
          const ctx = new Ctx();
          const node = ctx.createAnalyser();
          node.fftSize = 256;
          node.smoothingTimeConstant = 0.7;
          ctx.createMediaStreamSource(stream).connect(node);
          streamRef.current = stream;
          audioCtxRef.current = ctx;
          setAnalyser(node);
        })
        .catch(() => {
          /* waveform is decoration; recognition can still work */
        });
    }
    return true;
  }, [finish, stop]);

  useEffect(() => () => cancel(), [cancel]);

  return { supported, status, text, problem, analyser, start, stop, cancel };
}
