'use client';

/**
 * Voice logging: the floating mic on the logger and the "Here's what I
 * heard" sheet. Flow: listen (Web Speech, live words + waveform) ->
 * understand (/api/client/voice/parse) -> review and fix (speak again,
 * type a fix, or tap a number) -> confirm. Confirming hands the draft to
 * the logger, which writes it through the normal set route.
 *
 * No signal (or the parse request fails on the network, or the server rate
 * limits): the local parser runs right here on the phone ("simple mode").
 * The sets still log through the offline queue and sync later.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { useScrollLock } from '@/components/ui/use-scroll-lock';
import { HOLD_THRESHOLD_MS, MAX_TRANSCRIPT_CHARS } from '@/lib/voice/config';
import { parseLocally } from '@/lib/voice/local-parser';
import { readTypedNumber, splitNumberSegments } from '@/lib/voice/numbers';
import { countLoggable, draftToSetBodies, rowProblem } from '@/lib/voice/payload';
import { flagDraft, rowKey, rowSignature, type PlausibilityFlag } from '@/lib/voice/plausibility';
import type { CtxSet, DraftSet, Unit, VoiceContext, VoiceDraft } from '@/lib/voice/types';
import type { LoggedSet } from '../shared';
import { supersetPartnerIdx } from '@/lib/workout-flow';
import { toast } from '@/components/ui';
import { canAskForMic, useVoiceCapture } from './use-voice-capture';

const MIC_BLOCKED = 'The mic is blocked. Allow the microphone for this site, or type it below.';
import { Waveform } from './waveform';

export type VoiceExercise = {
  id: string;
  name: string;
  position: number;
  prescribedSets: number | null;
  repMin: number | null;
  repMax: number | null;
  isCardio: boolean;
  supersetGroup?: number | null;
  sets: LoggedSet[];
  priorSets: LoggedSet[];
};

type Phase = 'listening' | 'thinking' | 'review' | 'text';

/**
 * More draft rows than this (a whole superset: 3 + 3) and short phones get
 * tighter rows and a one-line transcript, so it still fits one screen.
 */
const DENSE_ROWS = 4;

/**
 * The review uses the tight short-phone spacing when there are many rows,
 * or when skips, pain or questions add their lines under the sets: either
 * way it must still fit one iPhone SE screen.
 */
function isTight(draft: VoiceDraft | null): boolean {
  if (!draft) return false;
  return (
    draft.sets.length > DENSE_ROWS || draft.skips.length + draft.pains.length + draft.questions.length > 0
  );
}

/** The server gives Claude 25s; past this the phone reads it itself. */
const PARSE_TIMEOUT_MS = 30_000;

/** Mic presses this soon after the sheet closes are a double tap on Log. */
const REOPEN_GUARD_MS = 500;

/**
 * Why the last turn was read on the phone instead of the server. 'offline'
 * = the phone says it has no signal; 'unreachable' = it says it is online
 * but the request failed or timed out (weak gym signal).
 */
type DeviceReason = 'offline' | 'unreachable' | 'limited' | 'error';

/** A turn the phone parsed itself; written to voice_logs when logged. */
export type OfflineTurn = {
  id: string;
  transcript: string;
  exerciseId: string;
  draft: VoiceDraft;
  createdAt: string;
};

/** What the sheet hands over with a confirmed draft, for voice_logs. */
export type VoiceRecord = {
  /** voice_logs ids the parse route returned for this sheet's turns. */
  ids: string[];
  offline: OfflineTurn[];
};

/** crypto.randomUUID is missing on plain-http LAN testing; v4 by hand then. */
export function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const toCtxSets = (sets: LoggedSet[]): CtxSet[] =>
  sets
    .map((s) => ({ setNumber: s.setNumber, weight: s.weight, unit: s.unit, reps: s.reps, minutes: s.cardioMinutes }))
    .sort((a, b) => a.setNumber - b.setNumber);

/** Exported for the workout overview's voice bar. */
export function buildContext(
  exercises: VoiceExercise[],
  currentId: string,
  currentSetNumber: number,
  defaultUnit: Unit,
): VoiceContext {
  return {
    currentExerciseId: currentId,
    currentSetNumber,
    exercises: exercises.map((e) => {
      const logged = toCtxSets(e.sets);
      const lastTime = toCtxSets(e.priorSets);
      const unit =
        [...logged].reverse().find((s) => s.unit)?.unit ??
        [...lastTime].reverse().find((s) => s.unit)?.unit ??
        defaultUnit;
      return {
        id: e.id,
        name: e.name,
        position: e.position,
        prescribedSets: e.prescribedSets,
        repMin: e.repMin,
        repMax: e.repMax,
        isCardio: e.isCardio,
        unit,
        logged,
        lastTime,
        supersetGroup: e.supersetGroup ?? null,
      };
    }),
  };
}

function fmt(n: number | null): string {
  if (n == null) return '?';
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

export function VoiceLogger({
  workoutId,
  exercises,
  currentId,
  currentSetNumber,
  defaultUnit,
  onCommit,
  dockStart,
  dockEnd,
}: {
  workoutId: string;
  exercises: VoiceExercise[];
  currentId: string;
  currentSetNumber: number;
  defaultUnit: Unit;
  onCommit: (draft: VoiceDraft, record: VoiceRecord) => void;
  /** Quiet actions either side of the floating mic (pain, skip). */
  dockStart?: ReactNode;
  dockEnd?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('listening');
  const [heard, setHeard] = useState('');
  const [isFixTurn, setIsFixTurn] = useState(false);
  const [draft, setDraft] = useState<VoiceDraft | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [deviceReason, setDeviceReason] = useState<DeviceReason | null>(null);
  /** Flagged rows the client confirmed: row key -> the numbers they confirmed. */
  const [confirmed, setConfirmed] = useState<Map<string, string>>(() => new Map());
  const turnsRef = useRef<{ ids: string[]; offline: OfflineTurn[] }>({ ids: [], offline: [] });
  const fixTurnRef = useRef(false);
  const draftRef = useRef<VoiceDraft | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const reqRef = useRef(0);
  const openedAtRef = useRef(0);
  const closedAtRef = useRef(0);
  useScrollLock(open);

  const current = exercises.find((e) => e.id === currentId) ?? exercises[0];
  // A superset is logged as a pair, so the sheet names both halves.
  const sheetName = useMemo(() => {
    const i = exercises.indexOf(current);
    const pair = supersetPartnerIdx(exercises, i);
    if (pair == null) return current?.name ?? '';
    const [a, b] = pair < i ? [exercises[pair], current] : [current, exercises[pair]];
    return `${a.name} + ${b.name}`;
  }, [exercises, current]);
  const kinds = useMemo(() => exercises.map((e) => ({ id: e.id, isCardio: e.isCardio })), [exercises]);

  const parse = useCallback(
    async (text: string, isFix: boolean) => {
      const req = ++reqRef.current;
      const base = isFix ? draftRef.current : null;
      setHeard(text);
      setIsFixTurn(isFix);
      setMessage(null);
      setPhase('thinking');
      const ctx = buildContext(exercises, currentId, currentSetNumber, defaultUnit);
      const transcript = text.slice(0, MAX_TRANSCRIPT_CHARS);
      let next: VoiceDraft | null = null;
      let logId: string | null = null;
      // No signal: don't wait on a request that cannot work.
      let reason: DeviceReason | null =
        typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : null;
      if (!reason) {
        // Weak gym signal can leave a request hanging with onLine still
        // true; past the server's own Claude budget, read it on the phone.
        const abort = new AbortController();
        const timer = window.setTimeout(() => abort.abort(), PARSE_TIMEOUT_MS);
        try {
          const logged: Record<string, CtxSet[]> = {};
          for (const e of ctx.exercises) if (e.logged.length) logged[e.id] = e.logged;
          const res = await fetch('/api/client/voice/parse', {
            method: 'POST',
            signal: abort.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              workoutId,
              transcript,
              currentExerciseId: currentId,
              currentSetNumber,
              defaultUnit,
              draft: base,
              logged,
            }),
          });
          if (res.ok) {
            const j = (await res.json()) as { draft: VoiceDraft; logId?: string };
            next = j.draft;
            logId = j.logId ?? null;
          } else if (res.status === 429) {
            const j = await res.json().catch(() => ({}));
            if (req === reqRef.current) {
              // The one message for a 429 (the header adds none for 'limited').
              setMessage(j.error ?? 'Lots of voice in a row. Read on your phone. Check the numbers, then log.');
            }
            reason = 'limited';
          } else {
            reason = 'error';
          }
        } catch {
          // fetch throws on a network failure (or our timeout): read it on the phone.
          // Only say "Offline" when the phone itself says so.
          reason = typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'unreachable';
        } finally {
          window.clearTimeout(timer);
        }
      }
      if (req !== reqRef.current) return; // a newer turn took over
      if (!next) {
        next = parseLocally(transcript, ctx, base);
        turnsRef.current.offline.push({
          id: uuid(),
          transcript,
          exerciseId: currentId,
          draft: next,
          createdAt: new Date().toISOString(),
        });
      } else if (logId) {
        turnsRef.current.ids.push(logId);
      }
      setDeviceReason(logId ? null : reason);
      draftRef.current = next;
      setDraft(next);
      setPhase('review');
    },
    [exercises, currentId, currentSetNumber, defaultUnit, workoutId],
  );

  const capture = useVoiceCapture({
    onDone: (text, problem) => {
      if (text) {
        void parse(text, fixTurnRef.current);
        return;
      }
      setMessage(
        problem === 'denied'
          ? MIC_BLOCKED
          : problem === 'unavailable'
            ? "Voice isn't available here (home-screen apps often can't use it). Type it below instead."
            : "I didn't hear anything. Try again, or type it below.",
      );
      setPhase(draftRef.current ? 'review' : 'text');
    },
  });
  const listening = capture.status !== 'idle';

  /** A mic permission request is on screen (one at a time). */
  const askingMicRef = useRef(false);
  /** Asking ahead failed for a reason other than "no": just listen next time. */
  const skipMicAskRef = useRef(false);

  const beginListening = useCallback(
    (isFix: boolean) => {
      // First use: ask for the microphone before listening. Otherwise the
      // browser's prompt opens over a live recording, a held press keeps
      // recording while the person reaches for Allow, and the turn ends in
      // a scramble. Once allowed, the next tap or hold talks as usual.
      if (capture.supported !== false && capture.mic !== 'granted' && !skipMicAskRef.current && canAskForMic()) {
        if (capture.mic === 'denied') {
          if (!open) openedAtRef.current = Date.now();
          setOpen(true);
          setMessage(MIC_BLOCKED);
          setPhase(draftRef.current ? 'review' : 'text');
          return false;
        }
        if (askingMicRef.current) return false;
        askingMicRef.current = true;
        void capture.requestMic().then((result) => {
          askingMicRef.current = false;
          if (result === 'granted') {
            toast('Microphone on. Tap or hold the mic to talk.');
          } else if (result === 'denied') {
            if (!open) openedAtRef.current = Date.now();
            setOpen(true);
            setMessage(MIC_BLOCKED);
            setPhase(draftRef.current ? 'review' : 'text');
          } else {
            skipMicAskRef.current = true;
          }
        });
        return false;
      }
      fixTurnRef.current = isFix && !!draftRef.current;
      if (!open) openedAtRef.current = Date.now();
      setOpen(true);
      setMessage(null);
      if (capture.supported === false) {
        setPhase(draftRef.current ? 'review' : 'text');
        return false;
      }
      const ok = capture.start();
      if (ok) {
        if (!fixTurnRef.current) setHeard('');
        setPhase('listening');
      } else {
        setMessage("Voice isn't available here right now. Type it below instead.");
        setPhase(draftRef.current ? 'review' : 'text');
      }
      return ok;
    },
    [capture, open],
  );

  function close() {
    reqRef.current++;
    capture.cancel();
    closedAtRef.current = Date.now();
    setOpen(false);
    draftRef.current = null;
    setDraft(null);
    setHeard('');
    setTyped('');
    setMessage(null);
    setDeviceReason(null);
    setConfirmed(new Map());
    turnsRef.current = { ids: [], offline: [] };
  }

  function confirm() {
    // The ref, not the render's `draft`: a number typed a moment ago must
    // log as typed even if this tap arrives before the re-render.
    const latest = draftRef.current;
    if (!latest || unconfirmed > 0) return;
    onCommit(latest, { ids: [...turnsRef.current.ids], offline: [...turnsRef.current.offline] });
    close();
  }

  /** Every draft edit goes through here so draftRef is never behind. */
  const updateDraft = (fn: (d: VoiceDraft) => VoiceDraft) => {
    const d = draftRef.current;
    if (!d) return;
    const next = fn(d);
    draftRef.current = next;
    setDraft(next);
  };

  function submitTyped() {
    const t = typed.trim();
    if (!t) return;
    setTyped('');
    void parse(t, !!draftRef.current);
  }

  const patchSet = (key: string, patch: Partial<DraftSet>) => {
    const row = draftRef.current?.sets.find((s) => rowKey(s) === key);
    // Editing a flagged row counts as checking it.
    if (row) setConfirmed((m) => new Map(m).set(key, rowSignature({ ...row, ...patch })));
    updateDraft((d) => ({
      ...d,
      sets: d.sets.map((s) => (rowKey(s) === key ? { ...s, ...patch } : s)),
      // A typed number answers the question about that set.
      questions: d.questions.filter((q) => !(q.exerciseId && `${q.exerciseId}:${q.setNumber}` === key)),
    }));
  };
  const removeSet = (key: string) => updateDraft((d) => ({ ...d, sets: d.sets.filter((s) => rowKey(s) !== key) }));
  const confirmRow = (row: DraftSet) => setConfirmed((m) => new Map(m).set(rowKey(row), rowSignature(row)));

  // Impossible-looking numbers (vs this exercise's history) need a tap first.
  const historyCtx = useMemo(
    () => buildContext(exercises, currentId, currentSetNumber, defaultUnit),
    [exercises, currentId, currentSetNumber, defaultUnit],
  );
  const flags = useMemo(() => {
    const all = draft ? flagDraft(draft.sets, historyCtx.exercises) : new Map<string, PlausibilityFlag>();
    const open = new Map<string, PlausibilityFlag>();
    for (const s of draft?.sets ?? []) {
      const f = all.get(rowKey(s));
      if (f && confirmed.get(rowKey(s)) !== rowSignature(s)) open.set(rowKey(s), f);
    }
    return open;
  }, [draft, historyCtx, confirmed]);
  // Only rows that would actually be logged hold the button.
  const unconfirmed = draft
    ? draftToSetBodies(draft, kinds).bodies.filter((b) => flags.has(rowKey(b))).length
    : 0;

  const loggable = draft ? countLoggable(draft, kinds) : 0;
  const extras = draft ? draft.skips.length + draft.pains.length : 0;
  const confirmLabel =
    unconfirmed > 0
      ? `Check ${unconfirmed} set${unconfirmed === 1 ? '' : 's'} first`
      : loggable > 0
        ? `Log ${loggable} set${loggable === 1 ? '' : 's'}`
        : extras > 0
          ? 'Save'
          : 'Log sets';

  const floating = (
    <>
    {/* Fade behind the mic so scrolled content doesn't fight with it. Sized
        to the mic and its label (plus the home-indicator inset) so it does
        not dim the Log button sitting just above. */}
    <div
      aria-hidden="true"
      data-dock-fade
      className="pointer-events-none fixed inset-x-0 bottom-0 z-30 h-[calc(env(safe-area-inset-bottom)+7rem)] bg-gradient-to-t from-bg via-bg/85 to-transparent short:h-[calc(env(safe-area-inset-bottom)+5rem)]"
    />
    {/* On short screens (iPhone SE) the mic drops its label and sits a bit
        smaller and lower, so it clears the Log button without scrolling.
        The screen's quiet actions (pain, skip) sit either side of it. */}
    <div data-dock className="pointer-events-none fixed inset-x-0 bottom-[max(1.25rem,calc(env(safe-area-inset-bottom)+0.75rem))] z-40 flex flex-col items-center gap-2 short:bottom-[max(0.75rem,calc(env(safe-area-inset-bottom)+0.5rem))] short:gap-0 select-none [-webkit-touch-callout:none]">
      <div className="mx-auto grid w-full max-w-md grid-cols-[1fr_auto_1fr] items-center gap-3 px-6">
        <div className="justify-self-start">{dockStart}</div>
        <div className="short:-mt-3 short:origin-bottom short:scale-[0.8125]">
          <MicButton
            size={64}
            live={listening}
            disabledSpeech={capture.supported === false}
            // A quick second tap on "Log N sets" lands on this mic as it
            // reappears: ignore presses right after the sheet closes.
            onStart={() => (Date.now() - closedAtRef.current < REOPEN_GUARD_MS ? false : beginListening(false))}
            onStop={capture.stop}
          />
        </div>
        <div className="justify-self-end">{dockEnd}</div>
      </div>
      <span className="lab pointer-events-none short:hidden">
        {capture.supported === false ? 'Type your sets' : 'Tap or hold to talk'}
      </span>
    </div>
    </>
  );

  if (!open) return floating;

  return (
    <>
      <div
        className="fixed inset-0 z-50 touch-none bg-bg/60 backdrop-blur-[3px] select-none [-webkit-touch-callout:none]"
        onClick={() => {
          // Ignore the release of the press that opened the sheet. A stray
          // tap never drops anything: not mid-listen, and not a parsed
          // draft (Cancel is the way out of that).
          if ((phase === 'review' || phase === 'text') && !draftRef.current) {
            if (Date.now() - openedAtRef.current > 600) close();
          }
        }}
        aria-hidden="true"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={`Voice log for ${sheetName || 'this exercise'}`}
        className="glass-sheet sheet-rise fixed inset-x-2.5 z-50 mx-auto flex max-w-md flex-col overflow-hidden select-none [-webkit-touch-callout:none]"
        style={{
          // Floats above the home indicator; never taller than the space
          // between the status bar / Dynamic Island and that bottom gap.
          bottom: 'max(0.625rem, env(safe-area-inset-bottom))',
          maxHeight:
            'min(88dvh, calc(100dvh - max(0.625rem, env(safe-area-inset-bottom)) - max(0.625rem, env(safe-area-inset-top)) - 0.5rem))',
        }}
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pt-6 pb-4 short:pt-5">
          <SheetHeader
            phase={phase}
            name={sheetName}
            isFix={isFixTurn}
            simpleMode={phase === 'review' ? deviceReason : null}
          />

          {/* No live words while listening (Andrew, 12-18): just the
              listening state. What was heard shows once they stop. */}
          {phase !== 'listening' && (phase === 'thinking' || heard) && (
            <Transcript
              text={heard}
              placeholder=""
              dim={phase === 'thinking'}
              tight={isTight(draft)}
              // Once the words are read, the sets matter more: long
              // transcripts fold to a few lines (tap to read them all).
              clamp={phase === 'review' || phase === 'text'}
            />
          )}

          {message && <p className="mt-3 text-sm text-warn">{message}</p>}

          {phase === 'listening' && (
            <div className="mt-6">
              <Waveform meter={capture.meter} active />
              {/* The floating mic is hidden under the sheet, so a tap-to-talk
                  turn needs its own stop: this mic, live, stops and reads.
                  Hold-to-talk still ends on release (the press that opened
                  the sheet listens for it on the window). */}
              <div className="mt-3 flex flex-col items-center gap-2">
                <MicButton size={56} live={listening} onStart={() => false} onStop={capture.stop} label="Stop and read it" />
                <p className="lab text-center">
                  {capture.status === 'stopping' ? 'Got it' : 'Release, or tap the mic when done'}
                </p>
              </div>
            </div>
          )}

          {phase === 'thinking' && (
            <p className="lab mt-4 animate-soft-pulse text-primary-hi">Understanding</p>
          )}

          {phase === 'review' && draft && (
            <DraftView
              draft={draft}
              exercises={exercises}
              currentId={currentId}
              flags={flags}
              onConfirmRow={confirmRow}
              onPatch={patchSet}
              onRemove={removeSet}
              onRemoveSkip={(id) => updateDraft((d) => ({ ...d, skips: d.skips.filter((s) => s.exerciseId !== id) }))}
              onRemovePain={(i) => updateDraft((d) => ({ ...d, pains: d.pains.filter((_, j) => j !== i) }))}
            />
          )}

          {phase === 'text' && capture.supported === false && !message && (
            <p className="mt-3 text-sm text-muted">Voice isn&apos;t available here. Type it instead.</p>
          )}

          {(phase === 'review' || phase === 'text') && (
            <form
              className={`mt-4 flex items-center gap-2 ${isTight(draft) ? 'short:mt-2' : 'short:mt-3'}`}
              onSubmit={(e) => {
                e.preventDefault();
                submitTyped();
              }}
            >
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={draft ? 'Type a fix' : 'Type what you did, like: 72.5 for 7, 7, 6'}
                aria-label={draft ? 'Type a fix' : 'Type what you did'}
                maxLength={MAX_TRANSCRIPT_CHARS}
                autoFocus={phase === 'text'}
                className="h-12 min-w-0 flex-1 rounded-[14px] border border-white/[0.07] bg-white/[0.04] px-3.5 text-text placeholder:text-faint focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-primary/20 select-text [-webkit-touch-callout:default]"
              />
              <button type="submit" disabled={!typed.trim()} className="btn-glass h-12 px-4 text-sm">
                {draft ? 'Fix' : 'Go'}
              </button>
              {capture.supported !== false && (
                <MicButton
                  size={48}
                  live={listening}
                  onStart={() => beginListening(true)}
                  onStop={capture.stop}
                  label={draft ? 'Say a fix' : 'Talk'}
                />
              )}
            </form>
          )}
        </div>

        {/* The sheet itself already sits above the home indicator, so the
            footer needs no extra inset. shrink-0 keeps Cancel/Log on screen
            however long the draft gets; only the body above scrolls. One
            green button; Cancel is quiet text (44px+ tall). Nothing to log
            before there is a draft, so the button only comes with the sets. */}
        <div className="flex shrink-0 items-center gap-3 border-t border-white/[0.06] px-6 pt-3 pb-4">
          <button
            type="button"
            onClick={close}
            data-act="sheet-cancel"
            className={`h-[54px] px-3 text-base font-semibold text-muted hover:text-text transition-colors ${
              phase === 'review' ? '-ml-3' : 'w-full'
            }`}
          >
            Cancel
          </button>
          {phase === 'review' && (
            <button
              type="button"
              onClick={confirm}
              disabled={phase !== 'review' || !draft || unconfirmed > 0 || (loggable === 0 && extras === 0)}
              className="btn-glow flex-1"
            >
              {confirmLabel}
            </button>
          )}
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function SheetHeader({
  phase,
  name,
  isFix,
  simpleMode,
}: {
  phase: Phase;
  name: string;
  isFix: boolean;
  simpleMode: DeviceReason | null;
}) {
  if (phase === 'listening') {
    return (
      <div className="flex items-center gap-2">
        <span className="live-dot" />
        <span className="lab text-primary-hi">
          {isFix ? 'Listening for your fix' : 'Listening'} · {name}
        </span>
      </div>
    );
  }
  const title = phase === 'thinking' ? 'One moment' : phase === 'text' ? `Type it · ${name}` : `Here's what I heard`;
  const notice = deviceNotice(simpleMode);
  return (
    <div>
      {/* Wraps as whole labels on narrow phones instead of breaking each in two. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="lab whitespace-nowrap">{title}</p>
        {/* The privacy fact, once, where the words are shown. */}
        {phase === 'review' && <span className="lab whitespace-nowrap text-faint/80">Coach sees this</span>}
      </div>
      {/* Spelled out, not a hover tooltip: phones cannot hover. */}
      {notice && (
        <p className="mt-2 text-xs text-muted">
          <span className="font-semibold text-text">{notice.lead} </span>
          {notice.rest}
        </p>
      )}
    </div>
  );
}

/**
 * The one line saying the phone read this turn itself. Null for a 429:
 * the server's limit message already says it, once.
 */
function deviceNotice(reason: DeviceReason | null): { lead: string; rest: string } | null {
  switch (reason) {
    case 'offline':
      return { lead: 'Offline.', rest: "Check the numbers; they save when you're back online." };
    case 'unreachable':
      return { lead: "Couldn't reach the server.", rest: 'Read on your phone, check the numbers.' };
    case 'error':
      return { lead: 'Read on your phone.', rest: 'Check the numbers, then log.' };
    default:
      return null;
  }
}

function Transcript({
  text,
  placeholder,
  dim,
  clamp,
  tight = false,
}: {
  text: string;
  placeholder: string;
  dim: boolean;
  /** Fold to a few lines with a fade; a tap shows it all. */
  clamp: boolean;
  /** A long draft (a whole superset) follows: one line on short phones. */
  tight?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  const folded = clamp && !expanded;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !folded) return;
    setOverflows(el.scrollHeight - el.clientHeight > 2);
  }, [text, folded]);

  if (!text) {
    return <p className="serif mt-4 text-[26px] leading-[1.2] text-faint">{placeholder}</p>;
  }
  const fade = folded && overflows ? 'linear-gradient(to bottom, #000 calc(100% - 1.3em), transparent)' : undefined;
  const body = (
    <p
      ref={ref}
      className={`serif mt-4 text-[30px] leading-[1.18] text-text transition-opacity ${dim ? 'opacity-60' : ''} ${
        folded ? `line-clamp-3 ${tight ? 'short:line-clamp-1' : 'short:line-clamp-2'}` : ''
      }`}
      style={fade ? { maskImage: fade, WebkitMaskImage: fade } : undefined}
      aria-live="polite"
    >
      “
      {splitNumberSegments(text).map((p, i) =>
        p.num ? (
          <span key={i} className="text-primary-hi">
            {p.text}
          </span>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
      ”
    </p>
  );
  if (!clamp || (!overflows && !expanded)) return body;
  return (
    <button
      type="button"
      onClick={() => setExpanded((v) => !v)}
      aria-expanded={expanded}
      aria-label={expanded ? 'Fold what I heard' : 'Show all of what I heard'}
      className="block w-full text-left"
    >
      {body}
    </button>
  );
}

/**
 * One line for a check that every flagged row of an exercise shares
 * ("All 3 are far from last time (190 kg). Check before logging."), so the
 * same amber reason is not printed under each row. Null when rows differ.
 */
function sharedCheck(
  sets: DraftSet[],
  flags: Map<string, PlausibilityFlag>,
  isCardio: boolean,
): { text: string; keys: Set<string> } | null {
  const flagged = sets.filter((s) => !rowProblem(s, isCardio) && flags.has(rowKey(s)));
  if (flagged.length < 2) return null;
  const reason = flags.get(rowKey(flagged[0]))!.reason;
  if (!flagged.every((s) => flags.get(rowKey(s))!.reason === reason)) return null;
  const nums = flagged.map((s) => s.setNumber);
  const who =
    flagged.length === sets.length
      ? flagged.length === 2
        ? 'Both'
        : `All ${flagged.length}`
      : `Sets ${nums.slice(0, -1).join(', ')} and ${nums[nums.length - 1]}`;
  const detail = reason.replace(/^Check:\s*/, '');
  const far = detail.match(/^(last time|earlier today) (.+)$/);
  return {
    text: far ? `${who} are far from ${far[1]} (${far[2]}). Check before logging.` : `${who}: ${detail}`,
    keys: new Set(flagged.map(rowKey)),
  };
}

function DraftView({
  draft,
  exercises,
  currentId,
  flags,
  onConfirmRow,
  onPatch,
  onRemove,
  onRemoveSkip,
  onRemovePain,
}: {
  draft: VoiceDraft;
  exercises: VoiceExercise[];
  currentId: string;
  flags: Map<string, PlausibilityFlag>;
  onConfirmRow: (row: DraftSet) => void;
  onPatch: (key: string, patch: Partial<DraftSet>) => void;
  onRemove: (key: string) => void;
  onRemoveSkip: (exerciseId: string) => void;
  onRemovePain: (index: number) => void;
}) {
  const groups = exercises
    .map((e) => ({ ex: e, sets: draft.sets.filter((s) => s.exerciseId === e.id).sort((a, b) => a.setNumber - b.setNumber) }))
    .filter((g) => g.sets.length > 0);
  // Names whenever anything in the draft is not the current exercise (a
  // superset's second half, a pain on the partner), so nothing is ambiguous.
  const showNames =
    groups.length > 1 ||
    groups.some((g) => g.ex.id !== currentId) ||
    draft.pains.some((p) => p.exerciseId !== currentId);
  const nameOf = (id: string | null) => exercises.find((e) => e.id === id)?.name ?? '';
  const nothing =
    groups.length === 0 && draft.skips.length === 0 && draft.pains.length === 0 && draft.questions.length === 0;
  const notes = draft.skips.length + draft.pains.length + draft.questions.length;

  return (
    <div className="mt-4">
      {groups.map(({ ex, sets }) => {
        const shared = sharedCheck(sets, flags, ex.isCardio);
        return (
          <div key={ex.id} className="mt-3 first:mt-0 short:mt-2">
            {showNames && <p className="lab mb-1 text-text">{ex.name}</p>}
            {shared && <p className="mb-1 text-[13px] font-semibold leading-snug text-warn">{shared.text}</p>}
            {sets.map((s, i) => (
              <div key={`${s.exerciseId}:${s.setNumber}`}>
                {i > 0 && <div className="hairline" />}
                <DraftRow
                  row={s}
                  dense={isTight(draft)}
                  isCardio={ex.isCardio}
                  replaces={ex.sets.find((x) => x.setNumber === s.setNumber) ?? null}
                  flag={flags.get(rowKey(s)) ?? null}
                  reasonShown={shared?.keys.has(rowKey(s)) ?? false}
                  onConfirm={() => onConfirmRow(s)}
                  onPatch={(p) => onPatch(`${s.exerciseId}:${s.setNumber}`, p)}
                  onRemove={() => onRemove(`${s.exerciseId}:${s.setNumber}`)}
                />
              </div>
            ))}
          </div>
        );
      })}

      {notes > 0 && (
        <div
          className={`space-y-1 short:space-y-0 ${groups.length ? 'mt-3 border-t border-white/[0.06] pt-2 short:mt-2 short:pt-1' : ''}`}
        >
          {draft.skips.map((s) => (
            <NoteRow
              key={`skip-${s.exerciseId}`}
              mark="–"
              tone="muted"
              title={`Skip ${nameOf(s.exerciseId)}`}
              detail={s.reason}
              onRemove={() => onRemoveSkip(s.exerciseId)}
            />
          ))}
          {draft.pains.map((p, i) => (
            <NoteRow
              key={`pain-${i}`}
              mark="!"
              tone="warn"
              title={`Pain${showNames ? ` · ${nameOf(p.exerciseId)}` : ''}${p.setNumber ? ` · set ${p.setNumber}` : ''}`}
              detail={p.note}
              onRemove={() => onRemovePain(i)}
            />
          ))}
          {draft.questions.map((q, i) => (
            <NoteRow key={`q-${i}`} mark="?" tone="warn" title="" detail={q.text} />
          ))}
        </div>
      )}
      {nothing && <p className="text-sm text-muted">Nothing to log from that. Try again or type it.</p>}
    </div>
  );
}

/** A skip, a pain flag or a question: one compact row, mark + words (+ Remove). */
function NoteRow({
  mark,
  title,
  detail,
  tone,
  onRemove,
}: {
  mark: string;
  title: string;
  detail: string;
  tone: 'warn' | 'muted';
  onRemove?: () => void;
}) {
  return (
    // 40px rows on short phones; Remove keeps its 44px hit area (before:).
    <div className="flex min-h-11 items-center gap-3 short:min-h-10">
      <span
        className={`num flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full text-xs ${
          tone === 'warn' ? 'bg-warn/20 text-warn' : 'bg-white/[0.08] text-muted'
        }`}
        aria-hidden="true"
      >
        {mark}
      </span>
      <p className="min-w-0 flex-1 text-sm leading-snug line-clamp-2">
        {title && <span className={`font-semibold ${tone === 'warn' ? 'text-warn' : 'text-text'}`}>{title}: </span>}
        <span className={title ? 'text-muted' : 'text-text'}>{detail}</span>
      </p>
      {onRemove && (
        // before: inset = a 44px tall hit area, same look.
        <button
          type="button"
          onClick={onRemove}
          data-act="quiet-sm"
          className="lab relative px-1 py-1 hover:text-text before:absolute before:-inset-x-2 before:-inset-y-3"
          aria-label={`Remove: ${title}`}
        >
          Remove
        </button>
      )}
    </div>
  );
}

/** One parsed set. Tap a number to type over it; tap the unit to flip it. */
function DraftRow({
  row,
  dense,
  isCardio,
  replaces,
  flag,
  reasonShown,
  onConfirm,
  onPatch,
  onRemove,
}: {
  row: DraftSet;
  /** Many rows: tighter on short phones. */
  dense: boolean;
  isCardio: boolean;
  replaces: LoggedSet | null;
  /** An unconfirmed plausibility flag: amber, needs a tap before logging. */
  flag: PlausibilityFlag | null;
  /** The flag's reason is already said once above the rows. */
  reasonShown: boolean;
  onConfirm: () => void;
  onPatch: (p: Partial<DraftSet>) => void;
  onRemove: () => void;
}) {
  const problem = rowProblem(row, isCardio);
  const check = problem ? null : flag;
  return (
    <div className={dense ? 'py-2 short:py-1' : 'py-2'}>
      <div className="flex min-h-7 items-center gap-3">
        <span className="lab w-11 shrink-0 text-text">Set {row.setNumber}</span>
        <div className="num flex min-w-0 flex-1 items-baseline gap-1 text-[19px]">
          {isCardio ? (
            <>
              <EditableNumber value={row.minutes} label="minutes" integer onChange={(v) => onPatch({ minutes: v })} />
              <span className="text-[15px] text-muted">min</span>
            </>
          ) : (
            <>
              <EditableNumber
                value={row.weight}
                label="weight"
                hitClassName="before:-left-3 before:-right-0.5"
                onChange={(v) => onPatch({ weight: v })}
              />
              {/* Hit area 44px tall; sideways it only reaches over the gap
                  and the "×", never over a number. */}
              <button
                type="button"
                onClick={() => onPatch({ unit: row.unit === 'kg' ? 'lb' : 'kg' })}
                className="relative text-[15px] text-muted hover:text-text before:absolute before:-inset-y-3 before:-left-0.5 before:-right-2.5"
                aria-label={`Unit ${row.unit}, tap to switch`}
              >
                {row.unit}
              </button>
              <span className="px-0.5 text-muted">×</span>
              <EditableNumber
                value={row.reps}
                label="reps"
                integer
                hitClassName="before:-left-2.5 before:-right-5"
                onChange={(v) => onPatch({ reps: v })}
              />
            </>
          )}
        </div>
        {problem ? null : check ? (
          <button
            type="button"
            onClick={onConfirm}
            // The chip is 24px tall; the before: layer makes the hit area
            // 48px without changing the look, like the row's other buttons.
            className="chip chip-warn relative before:absolute before:-inset-x-1 before:-inset-y-3"
            aria-label={`${check.reason}. Tap if set ${row.setNumber} is right`}
          >
            It&apos;s right
          </button>
        ) : (
          <span className="check-dot" aria-label="Ready to log">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            </svg>
          </span>
        )}
        {/* 44px hit area that grows up, down and right (into the sheet's
            padding), only a little left: "It's right" sits to the left. */}
        <button
          type="button"
          onClick={onRemove}
          className="relative -mr-2 px-2 py-1 text-lg leading-none text-faint hover:text-danger before:absolute before:-inset-y-3 before:-left-1.5 before:-right-3"
          aria-label={`Remove set ${row.setNumber}`}
        >
          ×
        </button>
      </div>
      {/* Problems and checks read as a line under the row: a chip in the
          row does not fit next to the numbers on a 375px phone. */}
      {problem && <p className="mt-1 pl-14 text-xs font-semibold text-warn">{problem}</p>}
      {check && !reasonShown && <p className="mt-1 pl-14 text-xs font-semibold text-warn">{check.reason}</p>}
      {(row.note || replaces) && (
        <p className="mt-1 pl-14 text-xs text-muted">
          {replaces && (
            <span className="text-warn">
              Replaces {fmt(replaces.weight)} {replaces.unit ?? ''} × {fmt(replaces.reps)}
              {row.note ? ' · ' : ''}
            </span>
          )}
          {row.note}
        </p>
      )}
    </div>
  );
}

export function EditableNumber({
  value,
  label,
  integer,
  hitClassName = 'before:-inset-x-2',
  onChange,
}: {
  value: number | null;
  label: string;
  integer?: boolean;
  /** Sideways reach of the 44px-tall invisible hit area (before: insets). */
  hitClassName?: string;
  onChange: (v: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const original = useRef<number | null>(null);
  if (editing) {
    // Every valid keystroke goes straight into the draft: iPhone number
    // pads have no Return key, and tapping Log may not blur this first.
    // Leaving the box (blur, Enter) only ends editing.
    return (
      <input
        autoFocus
        inputMode={integer ? 'numeric' : 'decimal'}
        value={text}
        aria-label={label}
        onChange={(e) => {
          setText(e.target.value);
          const v = readTypedNumber(e.target.value, integer);
          if (v !== undefined) onChange(v);
        }}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') setEditing(false);
          if (e.key === 'Escape') {
            onChange(original.current);
            setEditing(false);
          }
        }}
        className="num w-[6ch] rounded-md border border-primary/50 bg-white/[0.06] px-1 text-[19px] text-text focus:outline-none select-text [-webkit-touch-callout:default]"
      />
    );
  }
  return (
    <button
      type="button"
      onClick={() => {
        original.current = value;
        setText(value == null ? '' : String(value));
        setEditing(true);
      }}
      className={`relative rounded-md px-0.5 underline decoration-white/15 decoration-dotted underline-offset-4 hover:bg-white/[0.05] before:absolute before:-inset-y-3 ${hitClassName} ${
        value == null ? 'text-warn' : 'text-text'
      }`}
      aria-label={`${label} ${value ?? 'missing'}, tap to edit`}
    >
      {fmt(value)}
    </button>
  );
}

/**
 * Mic with both gestures: press and hold to talk (release stops), or a
 * quick tap to start and another tap to stop. Keyboard: Enter/Space toggles.
 */
export function MicButton({
  size,
  live,
  disabledSpeech,
  label,
  onStart,
  onStop,
}: {
  size: number;
  live: boolean;
  disabledSpeech?: boolean;
  label?: string;
  onStart: () => boolean | void;
  onStop: () => void;
}) {
  function down(e: PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const at = Date.now();
    const stopOnUp = live;
    const started = live ? false : onStart() !== false;
    // Listen for the release on the window: pressing the mic opens the
    // sheet, which can replace this button before the finger lifts.
    const up = () => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (stopOnUp) onStop();
      else if (started && Date.now() - at > HOLD_THRESHOLD_MS) onStop(); // hold released
      // else: a tap, keep listening until the next tap or silence
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  const icon = (
    <svg width={size * 0.32} height={size * 0.4} viewBox="0 0 24 30" aria-hidden="true">
      <rect x="7" y="1" width="10" height="17" rx="5" fill="currentColor" />
      <path d="M3 14a9 9 0 0018 0M12 23v5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
    </svg>
  );
  const typeIcon: ReactNode = (
    <svg width={size * 0.36} height={size * 0.36} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="2.5" y="6" width="19" height="12" rx="2.5" stroke="currentColor" strokeWidth="1.8" fill="none" />
      <path d="M6 10h1M9.5 10h1M13 10h1M16.5 10h1M7 14h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );

  return (
    <button
      type="button"
      className={`mic-ring pointer-events-auto shrink-0 select-none text-text ${live ? 'is-live' : ''}`}
      style={{ width: size, height: size }}
      aria-label={
        label ??
        (disabledSpeech
          ? 'Type your sets'
          : live
            ? 'Stop listening'
            : 'Voice log. Hold to talk, or tap to start and tap again to stop')
      }
      aria-pressed={live}
      onPointerDown={down}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => {
        // Keyboard activation only (pointer presses are handled above).
        if (e.detail !== 0) return;
        if (live) onStop();
        else onStart();
      }}
    >
      {disabledSpeech ? typeIcon : icon}
    </button>
  );
}
