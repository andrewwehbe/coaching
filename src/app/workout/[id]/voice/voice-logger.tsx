'use client';

/**
 * Voice logging: the floating mic on the logger and the "Here's what I
 * heard" sheet. Flow: listen (Web Speech, live words + waveform) ->
 * understand (/api/client/voice/parse) -> review and fix (speak again,
 * type a fix, or tap a number) -> confirm. Confirming hands the draft to
 * the logger, which writes it through the normal set route.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';

import { HOLD_THRESHOLD_MS, MAX_TRANSCRIPT_CHARS } from '@/lib/voice/config';
import { parseLocally } from '@/lib/voice/local-parser';
import { splitNumberSegments } from '@/lib/voice/numbers';
import { countLoggable, rowProblem } from '@/lib/voice/payload';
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
  onCommit: (draft: VoiceDraft) => void;
}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('listening');
  const [heard, setHeard] = useState('');
  const [isFixTurn, setIsFixTurn] = useState(false);
  const [draft, setDraft] = useState<VoiceDraft | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const fixTurnRef = useRef(false);
  const draftRef = useRef<VoiceDraft | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const reqRef = useRef(0);
  const openedAtRef = useRef(0);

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
      let next: VoiceDraft | null = null;
      try {
        const logged: Record<string, CtxSet[]> = {};
        for (const e of ctx.exercises) if (e.logged.length) logged[e.id] = e.logged;
        const res = await fetch('/api/client/voice/parse', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workoutId,
            transcript: text.slice(0, MAX_TRANSCRIPT_CHARS),
            currentExerciseId: currentId,
            currentSetNumber,
            defaultUnit,
            draft: base,
            logged,
          }),
        });
        if (res.ok) {
          next = ((await res.json()) as { draft: VoiceDraft }).draft;
        } else if (res.status === 429) {
          const j = await res.json().catch(() => ({}));
          setMessage(j.error ?? 'Too many voice requests. Using the simple reader for now.');
        }
      } catch {
        // Offline or the server is unreachable: read it on the phone.
      }
      if (req !== reqRef.current) return; // a newer turn took over
      next ??= parseLocally(text, ctx, base);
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
        setMessage("The mic didn't start. Type it below instead.");
        setPhase(draftRef.current ? 'review' : 'text');
      }
      return ok;
    },
    [capture, open],
  );

  function close() {
    reqRef.current++;
    capture.cancel();
    setOpen(false);
    draftRef.current = null;
    setDraft(null);
    setHeard('');
    setTyped('');
    setMessage(null);
  }

  function confirm() {
    if (!draft) return;
    onCommit(draft);
    close();
  }

  function submitTyped() {
    const t = typed.trim();
    if (!t) return;
    setTyped('');
    void parse(t, !!draftRef.current);
  }

  const patchSet = (key: string, patch: Partial<DraftSet>) =>
    setDraft((d) =>
      d
        ? {
            ...d,
            sets: d.sets.map((s) => (`${s.exerciseId}:${s.setNumber}` === key ? { ...s, ...patch } : s)),
            // A typed number answers the question about that set.
            questions: d.questions.filter((q) => !(q.exerciseId && `${q.exerciseId}:${q.setNumber}` === key)),
          }
        : d,
    );
  const removeSet = (key: string) =>
    setDraft((d) => (d ? { ...d, sets: d.sets.filter((s) => `${s.exerciseId}:${s.setNumber}` !== key) } : d));

  const loggable = draft ? countLoggable(draft, kinds) : 0;
  const extras = draft ? draft.skips.length + draft.pains.length : 0;
  const confirmLabel =
    loggable > 0 ? `Log ${loggable} set${loggable === 1 ? '' : 's'}` : extras > 0 ? 'Save' : 'Log sets';

  const floating = (
    <>
    {/* Fade behind the mic so scrolled content doesn't fight with it. */}
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-30 h-36 bg-gradient-to-t from-bg via-bg/85 to-transparent"
    />
    <div
      className="pointer-events-none fixed inset-x-0 z-40 flex flex-col items-center gap-2"
      style={{ bottom: 'max(1.25rem, calc(env(safe-area-inset-bottom) + 0.75rem))' }}
    >
      <MicButton
        size={64}
        live={listening}
        disabledSpeech={capture.supported === false}
        onStart={() => beginListening(false)}
        onStop={capture.stop}
      />
      <span className="lab pointer-events-none">
        {capture.supported === false ? 'Type your sets' : 'Hold to talk'}
      </span>
    </div>
    </>
  );

  if (!open) return floating;

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-bg/60 backdrop-blur-[3px]"
        onClick={() => {
          // Ignore the release of the press that opened the sheet, and never
          // drop a draft mid-listen by a stray tap.
          if (phase === 'review' || phase === 'text') {
            if (Date.now() - openedAtRef.current > 600) close();
          }
        }}
        aria-hidden="true"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={`Voice log for ${current?.name ?? 'this exercise'}`}
        className="glass-sheet sheet-rise fixed inset-x-2.5 z-50 mx-auto flex max-h-[88dvh] max-w-md flex-col overflow-hidden"
        style={{ bottom: 'max(0.625rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex-1 overflow-y-auto px-[22px] pt-6 pb-4">
          <SheetHeader phase={phase} name={current?.name ?? ''} isFix={isFixTurn} />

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
              <p className="lab mt-3 text-center">
                {capture.status === 'stopping' ? 'Got it' : 'Release or tap when done'}
              </p>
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
              onPatch={patchSet}
              onRemove={removeSet}
              onRemoveSkip={(id) =>
                setDraft((d) => (d ? { ...d, skips: d.skips.filter((s) => s.exerciseId !== id) } : d))
              }
              onRemovePain={(i) => setDraft((d) => (d ? { ...d, pains: d.pains.filter((_, j) => j !== i) } : d))}
            />
          )}

          {phase === 'text' && (
            <p className="mt-2 text-sm text-muted">
              {capture.supported === false
                ? "Voice isn't available in this browser. Type what you did and I'll fill in the sets."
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
                className="h-12 min-w-0 flex-1 rounded-[14px] border border-white/[0.07] bg-white/[0.04] px-3.5 text-text placeholder:text-faint focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-primary/20"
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

        <div
          className="flex gap-2.5 border-t border-white/[0.06] px-[22px] pt-4"
          style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
        >
          <button type="button" onClick={close} className="btn-glass h-[54px] flex-[0.6] text-base">
            Cancel
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={phase !== 'review' || !draft || (loggable === 0 && extras === 0)}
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

function SheetHeader({ phase, name, isFix }: { phase: Phase; name: string; isFix: boolean }) {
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
  return (
    <p className="lab">
      {phase === 'thinking' ? 'One moment' : phase === 'text' ? `Type it · ${name}` : `Here's what I heard`}
    </p>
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
  onPatch,
  onRemove,
  onRemoveSkip,
  onRemovePain,
}: {
  draft: VoiceDraft;
  exercises: VoiceExercise[];
  currentId: string;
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
      {groups.length > 0 && <p className="lab mt-5 text-center">Tap a number to fix it</p>}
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
      <button type="button" onClick={onRemove} className="lab px-2 py-1 hover:text-text" aria-label={`Remove: ${title}`}>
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
  onPatch,
  onRemove,
}: {
  row: DraftSet;
  isCardio: boolean;
  replaces: LoggedSet | null;
  onPatch: (p: Partial<DraftSet>) => void;
  onRemove: () => void;
}) {
  const problem = rowProblem(row, isCardio);
  return (
    <div className="py-3">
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
              <EditableNumber value={row.weight} label="weight" onChange={(v) => onPatch({ weight: v })} />
              <button
                type="button"
                onClick={() => onPatch({ unit: row.unit === 'kg' ? 'lb' : 'kg' })}
                className="text-[15px] text-muted hover:text-text"
                aria-label={`Unit ${row.unit}, tap to switch`}
              >
                {row.unit}
              </button>
              <span className="px-0.5 text-muted">×</span>
              <EditableNumber value={row.reps} label="reps" integer onChange={(v) => onPatch({ reps: v })} />
            </>
          )}
        </div>
        {problem ? (
          <span className="chip chip-warn">{problem}</span>
        ) : (
          <span className="check-dot" aria-label="Ready to log">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            </svg>
          </span>
        )}
        <button
          type="button"
          onClick={onRemove}
          className="-mr-2 px-2 py-1 text-lg leading-none text-faint hover:text-danger"
          aria-label={`Remove set ${row.setNumber}`}
        >
          ×
        </button>
      </div>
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
  onChange,
}: {
  value: number | null;
  label: string;
  integer?: boolean;
  onChange: (v: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  if (editing) {
    const commit = () => {
      setEditing(false);
      const t = text.trim().replace(',', '.');
      if (t === '') return onChange(null);
      const n = Number(t);
      if (Number.isFinite(n)) onChange(integer ? Math.round(n) : n);
    };
    return (
      <input
        autoFocus
        inputMode={integer ? 'numeric' : 'decimal'}
        value={text}
        aria-label={label}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') setEditing(false);
        }}
        className="num w-[4.5ch] rounded-md border border-primary/50 bg-white/[0.06] px-1 text-[19px] text-text focus:outline-none"
      />
    );
  }
  return (
    <button
      type="button"
      onClick={() => {
        setText(value == null ? '' : String(value));
        setEditing(true);
      }}
      className={`rounded-md px-0.5 underline decoration-white/15 decoration-dotted underline-offset-4 hover:bg-white/[0.05] ${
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
      className={`mic-ring pointer-events-auto shrink-0 text-text ${live ? 'is-live' : ''}`}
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
