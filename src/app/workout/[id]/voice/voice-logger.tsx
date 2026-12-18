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
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';

import { useScrollLock } from '@/components/ui/use-scroll-lock';
import { HOLD_THRESHOLD_MS, MAX_TRANSCRIPT_CHARS } from '@/lib/voice/config';
import { parseLocally } from '@/lib/voice/local-parser';
import { readTypedNumber, splitNumberSegments } from '@/lib/voice/numbers';
import { countLoggable, draftToSetBodies, rowProblem } from '@/lib/voice/payload';
import { flagDraft, rowKey, rowSignature, type PlausibilityFlag } from '@/lib/voice/plausibility';
import type { CtxSet, DraftSet, Unit, VoiceContext, VoiceDraft } from '@/lib/voice/types';
import type { LoggedSet } from '../shared';
import { useVoiceCapture } from './use-voice-capture';
import { Waveform } from './waveform';

export type VoiceExercise = {
  id: string;
  name: string;
  position: number;
  prescribedSets: number | null;
  repMin: number | null;
  repMax: number | null;
  isCardio: boolean;
  sets: LoggedSet[];
  priorSets: LoggedSet[];
};

type Phase = 'listening' | 'thinking' | 'review' | 'text';

/** The server gives Claude 25s; past this the phone reads it itself. */
const PARSE_TIMEOUT_MS = 30_000;

/** Mic presses this soon after the sheet closes are a double tap on Log. */
const REOPEN_GUARD_MS = 500;

/** Why the last turn was read on the phone instead of the server. */
type DeviceReason = 'offline' | 'limited' | 'error';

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
function uuid(): string {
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

function buildContext(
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
}: {
  workoutId: string;
  exercises: VoiceExercise[];
  currentId: string;
  currentSetNumber: number;
  defaultUnit: Unit;
  onCommit: (draft: VoiceDraft, record: VoiceRecord) => void;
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
              setMessage(j.error ?? 'Lots of voice in a row. Simple mode for now: check the numbers.');
            }
            reason = 'limited';
          } else {
            reason = 'error';
          }
        } catch {
          // fetch throws on a network failure (or our timeout): read it on the phone.
          reason = 'offline';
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
          ? 'The mic is blocked. Allow the microphone for this site, or type it below.'
          : problem === 'unavailable'
            ? "Voice isn't available here (home-screen apps often can't use it). Type it below instead."
            : "I didn't hear anything. Try again, or type it below.",
      );
      setPhase(draftRef.current ? 'review' : 'text');
    },
  });
  const listening = capture.status !== 'idle';

  const beginListening = useCallback(
    (isFix: boolean) => {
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
      className="pointer-events-none fixed inset-x-0 bottom-0 z-30 h-[calc(env(safe-area-inset-bottom)+7rem)] bg-gradient-to-t from-bg via-bg/85 to-transparent short:h-[calc(env(safe-area-inset-bottom)+5rem)]"
    />
    {/* On short screens (iPhone SE) the mic drops its label and sits a bit
        smaller and lower, so it clears the Log button without scrolling. */}
    <div className="pointer-events-none fixed inset-x-0 bottom-[max(1.25rem,calc(env(safe-area-inset-bottom)+0.75rem))] z-40 flex flex-col items-center gap-2 short:bottom-[max(0.75rem,calc(env(safe-area-inset-bottom)+0.5rem))] short:gap-0 select-none [-webkit-touch-callout:none]">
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
        aria-label={`Voice log for ${current?.name ?? 'this exercise'}`}
        className="glass-sheet sheet-rise fixed inset-x-2.5 z-50 mx-auto flex max-w-md flex-col overflow-hidden select-none [-webkit-touch-callout:none]"
        style={{
          // Floats above the home indicator; never taller than the space
          // between the status bar / Dynamic Island and that bottom gap.
          bottom: 'max(0.625rem, env(safe-area-inset-bottom))',
          maxHeight:
            'min(88dvh, calc(100dvh - max(0.625rem, env(safe-area-inset-bottom)) - max(0.625rem, env(safe-area-inset-top)) - 0.5rem))',
        }}
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[22px] pt-6 pb-4">
          <SheetHeader
            phase={phase}
            name={current?.name ?? ''}
            isFix={isFixTurn}
            simpleMode={phase === 'review' ? deviceReason : null}
          />

          {(phase === 'listening' || phase === 'thinking' || heard) && (
            <Transcript
              text={phase === 'listening' ? capture.text : heard}
              placeholder={phase === 'listening' ? 'Say it like: 72.5 for 7, then 7, then 6' : ''}
              dim={phase === 'thinking'}
            />
          )}

          {message && <p className="mt-4 text-sm text-warn">{message}</p>}

          {phase === 'listening' && (
            <div className="mt-8">
              <Waveform analyser={capture.analyser} active />
              {/* The floating mic is hidden under the sheet, so a tap-to-talk
                  turn needs its own stop: this mic, live, stops and reads.
                  Hold-to-talk still ends on release (the press that opened
                  the sheet listens for it on the window). */}
              <div className="mt-4 flex flex-col items-center gap-2">
                <MicButton size={56} live={listening} onStart={() => false} onStop={capture.stop} label="Stop and read it" />
                <p className="lab text-center">
                  {capture.status === 'stopping' ? 'Got it' : 'Release, or tap the mic when done'}
                </p>
              </div>
            </div>
          )}

          {phase === 'thinking' && (
            <p className="lab mt-6 animate-soft-pulse text-primary-hi">Understanding</p>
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

          {phase === 'text' && (
            <p className="mt-2 text-sm text-muted">
              {capture.supported === false
                ? "Voice isn't available here. Type what you did and I'll fill in the sets."
                : 'Type what you did and I will fill in the sets.'}
            </p>
          )}

          {(phase === 'review' || phase === 'text') && (
            <form
              className="mt-5 flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                submitTyped();
              }}
            >
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={draft ? 'Type a fix, like: the last one was 6' : 'Type what you did, like: 72.5 for 7, 7, 6'}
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
            however long the draft gets; only the body above scrolls. */}
        <div className="flex shrink-0 gap-2.5 border-t border-white/[0.06] px-[22px] pt-4 pb-5">
          <button type="button" onClick={close} className="btn-glass h-[54px] flex-[0.6] text-base">
            Cancel
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={phase !== 'review' || !draft || unconfirmed > 0 || (loggable === 0 && extras === 0)}
            className="btn-glow flex-1"
          >
            {confirmLabel}
          </button>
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
  if (!simpleMode) return <p className="lab">{title}</p>;
  // Spelled out, not a hover tooltip: phones cannot hover.
  return (
    <div>
      {/* Wraps as whole labels on narrow phones instead of breaking each in two. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="lab whitespace-nowrap">{title}</p>
        <span className="lab whitespace-nowrap text-muted">
          {simpleMode === 'offline' ? 'Offline: simple mode' : 'Simple mode'}
        </span>
      </div>
      <p className="mt-1.5 text-xs text-muted">
        {simpleMode === 'offline'
          ? "No signal, so I used a simpler reader. Check the numbers. Your sets save when you're back online."
          : 'I used a simpler reader this time. Check the numbers before you log.'}
      </p>
    </div>
  );
}

function Transcript({ text, placeholder, dim }: { text: string; placeholder: string; dim: boolean }) {
  if (!text) {
    return <p className="serif mt-4 text-[26px] leading-[1.2] text-faint">{placeholder}</p>;
  }
  return (
    <p
      className={`serif mt-4 text-[30px] leading-[1.18] text-text transition-opacity ${dim ? 'opacity-60' : ''}`}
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
  const showNames = groups.length > 1 || groups.some((g) => g.ex.id !== currentId);
  const nameOf = (id: string | null) => exercises.find((e) => e.id === id)?.name ?? '';
  const nothing =
    groups.length === 0 && draft.skips.length === 0 && draft.pains.length === 0 && draft.questions.length === 0;

  return (
    <div className="mt-6">
      {groups.map(({ ex, sets }) => (
        <div key={ex.id} className="mb-2">
          {showNames && <p className="lab mb-1 mt-3 text-text">{ex.name}</p>}
          {sets.map((s, i) => (
            <div key={`${s.exerciseId}:${s.setNumber}`}>
              {i > 0 && <div className="hairline" />}
              <DraftRow
                row={s}
                isCardio={ex.isCardio}
                replaces={ex.sets.find((x) => x.setNumber === s.setNumber) ?? null}
                flag={flags.get(rowKey(s)) ?? null}
                onConfirm={() => onConfirmRow(s)}
                onPatch={(p) => onPatch(`${s.exerciseId}:${s.setNumber}`, p)}
                onRemove={() => onRemove(`${s.exerciseId}:${s.setNumber}`)}
              />
            </div>
          ))}
        </div>
      ))}

      {draft.skips.map((s) => (
        <ActionRow
          key={`skip-${s.exerciseId}`}
          tone="muted"
          title={`Skip ${nameOf(s.exerciseId)}`}
          detail={s.reason}
          onRemove={() => onRemoveSkip(s.exerciseId)}
        />
      ))}
      {draft.pains.map((p, i) => (
        <ActionRow
          key={`pain-${i}`}
          tone="warn"
          title={`Pain · ${nameOf(p.exerciseId)}${p.setNumber ? ` set ${p.setNumber}` : ''}`}
          detail={`${p.note}. Your coach will see this.`}
          onRemove={() => onRemovePain(i)}
        />
      ))}
      {draft.questions.map((q, i) => (
        <div key={`q-${i}`} className="mt-3 flex items-start gap-3 rounded-[14px] border border-warn/30 bg-warn/[0.07] px-3.5 py-3">
          <span className="num flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-warn/20 text-xs text-warn">
            ?
          </span>
          <p className="text-sm leading-snug text-text">{q.text}</p>
        </div>
      ))}
      {nothing && <p className="text-sm text-muted">Nothing to log from that. Try again or type it.</p>}
      {groups.length > 0 && <p className="lab mt-5 text-center">Not saved yet · tap a number to fix it</p>}
      {!nothing && <p className="mt-2 text-center text-xs text-muted">Your coach sees what you said.</p>}
    </div>
  );
}

function ActionRow({
  title,
  detail,
  tone,
  onRemove,
}: {
  title: string;
  detail: string;
  tone: 'warn' | 'muted';
  onRemove: () => void;
}) {
  return (
    <div
      className={`mt-3 flex items-start gap-3 rounded-[14px] border px-3.5 py-3 ${
        tone === 'warn' ? 'border-warn/30 bg-warn/[0.07]' : 'border-white/[0.07] bg-white/[0.03]'
      }`}
    >
      <div className="min-w-0 flex-1">
        <p className={`text-sm font-semibold ${tone === 'warn' ? 'text-warn' : 'text-text'}`}>{title}</p>
        <p className="mt-0.5 text-sm text-muted">{detail}</p>
      </div>
      {/* before: inset = a 44px tall hit area, same look. */}
      <button
        type="button"
        onClick={onRemove}
        className="lab relative px-2 py-1 hover:text-text before:absolute before:-inset-x-1 before:-inset-y-3"
        aria-label={`Remove: ${title}`}
      >
        Remove
      </button>
    </div>
  );
}

/** One parsed set. Tap a number to type over it; tap the unit to flip it. */
function DraftRow({
  row,
  isCardio,
  replaces,
  flag,
  onConfirm,
  onPatch,
  onRemove,
}: {
  row: DraftSet;
  isCardio: boolean;
  replaces: LoggedSet | null;
  /** An unconfirmed plausibility flag: amber, needs a tap before logging. */
  flag: PlausibilityFlag | null;
  onConfirm: () => void;
  onPatch: (p: Partial<DraftSet>) => void;
  onRemove: () => void;
}) {
  const problem = rowProblem(row, isCardio);
  const check = problem ? null : flag;
  return (
    <div className={check ? '-mx-2.5 my-1 rounded-[14px] border border-warn/30 bg-warn/[0.07] px-2.5 py-3' : 'py-3'}>
      <div className="flex items-center gap-3">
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
            className="chip chip-warn"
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
      {check && <p className="mt-1 pl-14 text-xs font-semibold text-warn">{check.reason}</p>}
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

function EditableNumber({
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
function MicButton({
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
