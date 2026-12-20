'use client';

/**
 * Workout overview: the screen a workout opens on. Every exercise as a card
 * on one screen that never scrolls (4 to 15+ exercises), one light per
 * planned set (green = logged, grey = still to do), and the voice mic at the
 * bottom. Tapping a card opens the set logger on that exercise.
 *
 * Voice here covers the whole workout ("leg extension 145 for 7, 150 for 6,
 * pulldown 60 for 10 twice"). What it heard is proposed right on the cards:
 * only the cards it names light up (the rest dim), each with its proposed
 * sets as outlined chips. Tap a chip to fix it. "Save N sets" logs them
 * through the logger's usual voice path (held writes, Undo).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

import { Sheet, toast } from '@/components/ui';
import { hintSeen, markHintSeen, nextHint, type HintId } from '@/lib/hints';
import { MAX_TRANSCRIPT_CHARS } from '@/lib/voice/config';
import { parseLocally } from '@/lib/voice/local-parser';
import { parseWorkoutLocally } from '@/lib/voice/workout-local-parser';
import { countLoggable, draftToSetBodies } from '@/lib/voice/payload';
import { explainPlausibility, flagDraft, rowKey, rowSignature } from '@/lib/voice/plausibility';
import type { DraftSet, Unit, VoiceDraft } from '@/lib/voice/types';
import { nextSetNumber } from '@/lib/workout-flow';
import { fmtNum, lastShort } from './logger-parts';
import { SessionChrome } from './shared';
import { buildContext, EditableNumber, MicButton, uuid, type OfflineTurn, type VoiceRecord } from './voice/voice-logger';
import { canAskForMic, useVoiceCapture } from './voice/use-voice-capture';
import { Waveform } from './voice/waveform';
import { workoutParseToDraft, type WorkoutParse, type WorkoutUnmatched } from '@/lib/voice/workout-parse';
import type { ExerciseState } from './workout-session';
import { overviewOverflows, useFitLevel } from './use-fit';

const MIC_BLOCKED = 'The mic is blocked. Allow the microphone for this site, or type it instead.';
const PARSE_TIMEOUT_MS = 30_000;

type Phase = 'idle' | 'listening' | 'thinking' | 'pending' | 'text';

type Pending = {
  draft: VoiceDraft;
  unmatched: WorkoutUnmatched[];
};

export function WorkoutOverview({
  workoutId,
  dayLabel,
  exercises,
  finished,
  highlightId,
  completedCount,
  onOpen,
  onEnd,
  online,
  pending: pendingWrites,
  voiceOn,
  defaultUnit,
  onCommit,
  parseWorkout,
  initialPending,
}: {
  workoutId: string;
  dayLabel: string;
  exercises: ExerciseState[];
  finished: (e: ExerciseState) => boolean;
  /** The exercise to do now (lit on its card). */
  highlightId: string | null;
  completedCount: number;
  onOpen: (exerciseId: string) => void;
  onEnd: () => void;
  online: boolean;
  pending: number;
  voiceOn: boolean;
  defaultUnit: Unit;
  onCommit: (draft: VoiceDraft, record: VoiceRecord) => void;
  /** DEV PREVIEW: a canned whole-workout parse instead of the server. */
  parseWorkout?: (transcript: string) => Promise<WorkoutParse>;
  /** DEV PREVIEW: open with this parse already proposed on the cards. */
  initialPending?: WorkoutParse;
}) {
  const [phase, setPhase] = useState<Phase>(initialPending ? 'pending' : 'idle');
  const [heard, setHeard] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState<Pending | null>(() =>
    initialPending
      ? { draft: workoutParseToDraft(initialPending), unmatched: initialPending.unmatched }
      : null,
  );
  const [editKey, setEditKey] = useState<string | null>(null);
  const [pickFor, setPickFor] = useState<number | null>(null);
  const [confirmed, setConfirmed] = useState<Map<string, string>>(() => new Map());
  const turnsRef = useRef<{ ids: string[]; offline: OfflineTurn[] }>({ ids: [], offline: [] });
  const reqRef = useRef(0);
  // Steps type and spacing down until every card's content fits its card.
  const screenRef = useFitLevel<HTMLElement>(3, overviewOverflows);

  const ctxFor = useCallback(
    (currentId: string) => {
      const ex = exercises.find((e) => e.id === currentId) ?? exercises[0];
      return buildContext(exercises, ex?.id ?? '', nextSetNumber(ex?.sets ?? []), defaultUnit);
    },
    [exercises, defaultUnit],
  );
  const anchorId = highlightId ?? exercises[0]?.id ?? '';

  const parse = useCallback(
    async (text: string) => {
      const req = ++reqRef.current;
      setHeard(text);
      setMessage(null);
      setPhase('thinking');
      const transcript = text.slice(0, MAX_TRANSCRIPT_CHARS);
      const ctx = ctxFor(anchorId);
      let next: Pending | null = null;
      if (parseWorkout) {
        const result = await parseWorkout(transcript);
        next = { draft: workoutParseToDraft(result), unmatched: result.unmatched };
      } else if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        // The whole-workout parse route (Haiku, or its own local parser).
        const abort = new AbortController();
        const timer = window.setTimeout(() => abort.abort(), PARSE_TIMEOUT_MS);
        try {
          const logged: Record<string, typeof ctx.exercises[number]['logged']> = {};
          for (const e of ctx.exercises) if (e.logged.length) logged[e.id] = e.logged;
          const res = await fetch('/api/client/voice/parse-workout', {
            method: 'POST',
            signal: abort.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workoutId, transcript, defaultUnit, draft: null, logged }),
          });
          if (res.ok) {
            const j = (await res.json()) as { parse: WorkoutParse; logId?: string | null };
            next = { draft: workoutParseToDraft(j.parse), unmatched: j.parse.unmatched ?? [] };
            if (j.logId) turnsRef.current.ids.push(j.logId);
          } else if (res.status === 429) {
            const j = await res.json().catch(() => ({}));
            setMessage(j.error ?? 'Lots of voice in a row. Read on your phone. Check the numbers, then save.');
          }
        } catch {
          // Network failure or our timeout: read it on the phone below.
        } finally {
          window.clearTimeout(timer);
        }
      }
      if (req !== reqRef.current) return;
      if (!next) {
        // No signal, or the server failed: the phone reads it itself.
        const local = parseWorkoutLocally(transcript, { exercises: ctx.exercises });
        const draft = workoutParseToDraft(local);
        turnsRef.current.offline.push({
          id: uuid(),
          transcript,
          exerciseId: ctx.currentExerciseId,
          draft,
          createdAt: new Date().toISOString(),
        });
        next = { draft, unmatched: local.unmatched };
      }
      const empty =
        next.draft.sets.length + next.draft.skips.length + next.draft.pains.length === 0 &&
        next.unmatched.length === 0 &&
        next.draft.questions.length === 0;
      if (empty) {
        setMessage("Nothing to log from that. Try again, or say the exercise and the numbers.");
        setPending(null);
        setPhase('idle');
        return;
      }
      setPending(next);
      setConfirmed(new Map());
      setEditKey(null);
      setPhase('pending');
    },
    [anchorId, ctxFor, defaultUnit, exercises, parseWorkout, workoutId],
  );

  const capture = useVoiceCapture({
    onDone: (text, problem) => {
      if (text) {
        void parse(text);
        return;
      }
      setMessage(
        problem === 'denied'
          ? MIC_BLOCKED
          : problem === 'unavailable'
            ? "Voice isn't available here (home-screen apps often can't use it). Type it instead."
            : "I didn't hear anything. Try again.",
      );
      setPhase(problem === 'denied' || problem === 'unavailable' ? 'text' : 'idle');
    },
  });
  const listening = capture.status !== 'idle';
  const askingMicRef = useRef(false);
  const skipMicAskRef = useRef(false);

  const beginListening = useCallback(() => {
    if (capture.supported === false) {
      setPhase('text');
      return false;
    }
    // First use: ask for the mic before listening, so the browser's prompt
    // never opens over a live recording (same fix as the logger's sheet).
    if (capture.mic !== 'granted' && !skipMicAskRef.current && canAskForMic()) {
      if (capture.mic === 'denied') {
        setMessage(MIC_BLOCKED);
        setPhase('text');
        return false;
      }
      if (askingMicRef.current) return false;
      askingMicRef.current = true;
      void capture.requestMic().then((result) => {
        askingMicRef.current = false;
        if (result === 'granted') toast('Microphone on. Tap or hold the mic to talk.');
        else if (result === 'denied') {
          setMessage(MIC_BLOCKED);
          setPhase('text');
        } else skipMicAskRef.current = true;
      });
      return false;
    }
    setMessage(null);
    const ok = capture.start();
    if (ok) setPhase('listening');
    else {
      setMessage("Voice isn't available here right now. Type it instead.");
      setPhase('text');
    }
    return ok;
  }, [capture]);

  function reset() {
    reqRef.current++;
    capture.cancel();
    setPending(null);
    setEditKey(null);
    setPickFor(null);
    setConfirmed(new Map());
    setHeard('');
    setTyped('');
    setMessage(null);
    setPhase('idle');
    turnsRef.current = { ids: [], offline: [] };
  }

  // ---- The proposal ----
  const draft = pending?.draft ?? null;
  const kinds = useMemo(() => exercises.map((e) => ({ id: e.id, isCardio: e.isCardio, sets: e.sets })), [exercises]);
  const historyCtx = useMemo(() => ctxFor(anchorId), [ctxFor, anchorId]);
  const flags = useMemo(() => {
    const out = new Map<string, string>();
    if (!draft) return out;
    const all = flagDraft(draft.sets, historyCtx.exercises);
    for (const s of draft.sets) {
      const f = all.get(rowKey(s));
      if (f && confirmed.get(rowKey(s)) !== rowSignature(s)) out.set(rowKey(s), f.reason);
    }
    return out;
  }, [draft, historyCtx, confirmed]);
  // The same flags in plain words ("You said 5.25 kg. Earlier today: 50 kg.").
  const plain = useMemo(() => {
    const out = new Map<string, string>();
    if (!draft) return out;
    const byId = new Map(historyCtx.exercises.map((e) => [e.id, e]));
    for (const s of draft.sets) {
      if (!flags.has(rowKey(s))) continue;
      const ex = byId.get(s.exerciseId);
      out.set(rowKey(s), (ex && explainPlausibility(s, ex)) ?? flags.get(rowKey(s)) ?? '');
    }
    return out;
  }, [draft, flags, historyCtx]);
  // Proposed sets missing a number (also yellow, and not saved until filled in).
  const missing = useMemo(
    () =>
      (draft?.sets ?? []).filter((s) => {
        const cardio = exercises.find((e) => e.id === s.exerciseId)?.isCardio;
        return cardio ? s.minutes == null : s.weight == null || s.reps == null;
      }),
    [draft, exercises],
  );
  const yellow = flags.size + missing.length;
  const [explainOpen, setExplainOpen] = useState(false);
  // The first time a set ever turns yellow, say what yellow means.
  useEffect(() => {
    if (phase !== 'pending' || yellow === 0 || hintSeen('amber')) return;
    markHintSeen('amber');
    setExplainOpen(true);
  }, [phase, yellow]);
  const loggable = draft ? countLoggable(draft, kinds) : 0;
  const unconfirmed = draft ? draftToSetBodies(draft, kinds).bodies.filter((b) => flags.has(rowKey(b))).length : 0;
  const extras = draft ? draft.skips.length + draft.pains.length : 0;
  const mentioned = useMemo(() => {
    const ids = new Set<string>();
    for (const s of draft?.sets ?? []) ids.add(s.exerciseId);
    for (const s of draft?.skips ?? []) ids.add(s.exerciseId);
    for (const p of draft?.pains ?? []) ids.add(p.exerciseId);
    return ids;
  }, [draft]);

  const updateDraft = (fn: (d: VoiceDraft) => VoiceDraft) =>
    setPending((p) => (p ? { ...p, draft: fn(p.draft) } : p));
  const patchSet = (key: string, patch: Partial<DraftSet>) => {
    const row = draft?.sets.find((s) => rowKey(s) === key);
    if (row) setConfirmed((m) => new Map(m).set(key, rowSignature({ ...row, ...patch })));
    updateDraft((d) => ({ ...d, sets: d.sets.map((s) => (rowKey(s) === key ? { ...s, ...patch } : s)) }));
  };
  const removeSet = (key: string) => {
    setEditKey(null);
    updateDraft((d) => ({ ...d, sets: d.sets.filter((s) => rowKey(s) !== key) }));
  };

  /** "Couldn't match 'calf thing 40 for 12'" -> it was this exercise. */
  function assignUnmatched(index: number, exerciseId: string) {
    const item = pending?.unmatched[index];
    if (!item || !pending) return;
    const ex = exercises.find((e) => e.id === exerciseId);
    if (!ex) return;
    const taken = pending.draft.sets.filter((s) => s.exerciseId === exerciseId);
    let n = nextSetNumber([...ex.sets, ...taken]);
    const read = parseLocally(item.text, ctxFor(exerciseId), null).sets.filter((s) => s.exerciseId === exerciseId);
    const unit = historyCtx.exercises.find((e) => e.id === exerciseId)?.unit ?? defaultUnit;
    const added: DraftSet[] = (read.length ? read : [{ exerciseId, setNumber: 0, weight: null, unit, reps: null, minutes: null, note: null }]).map(
      (s) => ({ ...s, exerciseId, setNumber: n++ }),
    );
    setPending({
      draft: { ...pending.draft, sets: [...pending.draft.sets, ...added] },
      unmatched: pending.unmatched.filter((_, i) => i !== index),
    });
    setPickFor(null);
    if (!read.length) setEditKey(rowKey(added[0]));
  }

  function save() {
    if (!draft || unconfirmed > 0 || (loggable === 0 && extras === 0)) return;
    onCommit(draft, { ids: [...turnsRef.current.ids], offline: [...turnsRef.current.offline] });
    reset();
  }

  // First-time hints on the idle overview, one at a time: the dots, then the mic.
  const [hint, setHint] = useState<HintId | null>(null);
  const hintOrder = useMemo<HintId[]>(() => (voiceOn ? ['ov-lights', 'ov-mic'] : ['ov-lights']), [voiceOn]);
  useEffect(() => {
    setHint(nextHint(hintOrder, (id) => hintSeen(id)));
  }, [hintOrder]);
  const dismissHint = () => {
    if (!hint) return;
    markHintSeen(hint);
    setHint(nextHint(hintOrder, (id) => id === hint || hintSeen(id)));
  };
  const showHint = phase === 'idle' && !message && hint != null;

  const editing = editKey && draft ? draft.sets.find((s) => rowKey(s) === editKey) ?? null : null;
  const editingEx = editing ? exercises.find((e) => e.id === editing.exerciseId) ?? null : null;

  // ---- Layout: one screen, never scrolls ----
  const n = exercises.length;
  const cols = n <= 6 ? 1 : 2;
  const rows = Math.ceil(n / cols);
  // Superset pairs: in the column-major order a pair sits one above the other.
  const pairBelow = (i: number) => {
    const a = exercises[i];
    const b = exercises[i + 1];
    return !!b && a.supersetGroup != null && a.supersetGroup === b.supersetGroup && (i + 1) % rows !== 0;
  };
  const pairAbove = (i: number) => i > 0 && pairBelow(i - 1);

  const saveLabel =
    unconfirmed > 0
      ? `Check ${unconfirmed} set${unconfirmed === 1 ? '' : 's'} first`
      : loggable > 0
        ? `Save ${loggable} set${loggable === 1 ? '' : 's'}`
        : 'Save';

  return (
    // One screen tall (globals.css .ws-screen), never scrolling.
    <main ref={screenRef} className="logger-ui ws-screen ov-screen mx-auto flex w-full max-w-md flex-col overflow-hidden px-4 pt-2">
      <SessionChrome
        dayLabel={dayLabel}
        completedCount={completedCount}
        total={n}
        onEnd={onEnd}
        online={online}
        pending={pendingWrites}
        center={dayLabel}
        endLabel="End workout"
      />

      <p className="ov-count mt-2 flex items-baseline justify-between px-0.5 text-xs text-muted short:mt-1.5">
        <span>
          <span className="num font-medium text-text">{completedCount}</span> of {n} done
        </span>
        <span className="text-faint">{phase === 'pending' ? 'Tap a set to fix it' : 'Tap an exercise to log it'}</span>
      </p>

      {/* The grid fills the room between the header and the mic (capped
          per card); any height left over sits under it, above the mic. */}
      <div className="ov-gridwrap mt-2 flex min-h-0 flex-1 flex-col">
      <ol
        className="ov-grid min-h-0 flex-1"
        data-cols={cols}
        style={{ '--ov-rows': rows } as CSSProperties}
        aria-label="Exercises"
      >
        {exercises.map((ex, i) => (
          <OverviewCard
            key={ex.id}
            ex={ex}
            done={finished(ex)}
            current={ex.id === highlightId && phase !== 'pending'}
            dim={phase === 'pending' && !mentioned.has(ex.id)}
            pendingSets={draft?.sets.filter((s) => s.exerciseId === ex.id).sort((a, b) => a.setNumber - b.setNumber) ?? []}
            pendingSkip={!!draft?.skips.some((s) => s.exerciseId === ex.id)}
            pendingPain={!!draft?.pains.some((p) => p.exerciseId === ex.id)}
            flags={flags}
            editKey={editKey}
            linkBelow={pairBelow(i)}
            linkAbove={pairAbove(i)}
            superset={ex.supersetGroup != null && (pairBelow(i) || pairAbove(i) || hasPartner(exercises, i))}
            onOpen={() => (phase === 'pending' ? undefined : onOpen(ex.id))}
            onEditSet={(key) => setEditKey((k) => (k === key ? null : key))}
          />
        ))}
      </ol>
      </div>

      {/* Bottom: the mic, or what voice proposed and the way to save it. */}
      <div className="ov-bottom relative shrink-0 pt-2.5 pb-3">
        {showHint && (
          <CoachMark onDismiss={dismissHint}>
            {hint === 'ov-lights' ? (
              <>
                <span className="mr-1 inline-flex -translate-y-px gap-1 align-middle" aria-hidden="true">
                  <span className="ov-light" data-kind="logged" />
                  <span className="ov-light" data-kind="todo" />
                </span>
                Each dot is a set. Green = done, grey = to do.
              </>
            ) : (
              <>Tap the mic and say what you did, like &ldquo;leg press 190 for 10, 10, 9&rdquo;.</>
            )}
          </CoachMark>
        )}
        {phase === 'pending' && pending && (
          <div className="mb-2 space-y-1.5">
            {editing && editingEx && (
              <PendingEditor
                row={editing}
                name={editingEx.name}
                isCardio={editingEx.isCardio}
                flag={flags.has(rowKey(editing)) ? plain.get(rowKey(editing)) ?? flags.get(rowKey(editing)) ?? null : null}
                onPatch={(p) => patchSet(rowKey(editing), p)}
                onConfirm={() => setConfirmed((m) => new Map(m).set(rowKey(editing), rowSignature(editing)))}
                onRemove={() => removeSet(rowKey(editing))}
                onDone={() => setEditKey(null)}
              />
            )}
            {!editing && yellow > 0 && (
              <InfoBar mark="!" tone="warn">
                <span className="min-w-0 flex-1 leading-snug text-text">{yellowLine(flags.size, missing.length)}</span>
                <button type="button" data-act="quiet-sm" onClick={() => setExplainOpen(true)}>
                  Why?
                </button>
              </InfoBar>
            )}
            {!editing &&
              pending.unmatched.map((u, i) => (
                <InfoBar key={`u-${i}`} mark="?" tone="warn">
                  <span className="min-w-0 flex-1 leading-snug line-clamp-2">
                    Couldn&apos;t match <span className="text-text">&ldquo;{u.text}&rdquo;</span>
                  </span>
                  <button type="button" data-act="quiet-sm" onClick={() => setPickFor(i)}>
                    Pick exercise
                  </button>
                  <button
                    type="button"
                    aria-label={`Drop "${u.text}"`}
                    onClick={() =>
                      setPending((p) => (p ? { ...p, unmatched: p.unmatched.filter((_, j) => j !== i) } : p))
                    }
                    className="relative -mr-1 px-1.5 text-lg leading-none text-faint hover:text-text before:absolute before:-inset-3"
                  >
                    ×
                  </button>
                </InfoBar>
              ))}
            {!editing &&
              pending.draft.questions.map((q, i) => (
                <InfoBar key={`q-${i}`} mark="?" tone="warn">
                  <span className="min-w-0 flex-1 text-text">{q.text}</span>
                </InfoBar>
              ))}
            {!editing && message && <p className="px-1 text-xs text-warn">{message}</p>}
          </div>
        )}

        {phase === 'pending' ? (
          <div className="flex items-center gap-3">
            <button type="button" data-act="quiet" onClick={reset} className="min-h-[54px]! px-5!">
              Cancel
            </button>
            <button
              type="button"
              onClick={save}
              disabled={unconfirmed > 0 || (loggable === 0 && extras === 0)}
              className="btn-glow h-[54px] flex-1"
            >
              {saveLabel}
            </button>
          </div>
        ) : phase === 'text' ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const t = typed.trim();
              if (t) void parse(t);
            }}
          >
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder="Like: leg press 190 for 10, 10, 9"
              aria-label="Type what you did"
              maxLength={MAX_TRANSCRIPT_CHARS}
              autoFocus
              className="h-12 min-w-0 flex-1 rounded-[14px] border border-white/[0.07] bg-white/[0.04] px-3.5 text-text placeholder:text-faint focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
            <button type="submit" disabled={!typed.trim()} className="btn-glass h-12 px-4 text-sm">
              Go
            </button>
            <button type="button" data-act="quiet" onClick={reset} aria-label="Close">
              ×
            </button>
          </form>
        ) : voiceOn ? (
          <div className="flex flex-col items-center gap-1.5 select-none [-webkit-touch-callout:none]">
            {phase === 'listening' ? (
              <div className="flex h-7 w-full items-center gap-3 px-1">
                <span className="live-dot shrink-0" />
                <span className="lab shrink-0 text-primary-hi">Listening</span>
                <div className="min-w-0 flex-1">
                  <Waveform meter={capture.meter} active />
                </div>
              </div>
            ) : phase === 'thinking' ? (
              <p className="flex h-7 w-full items-center gap-2 px-1 text-sm">
                <span className="lab shrink-0 animate-soft-pulse text-primary-hi">Understanding</span>
                <span className="min-w-0 truncate text-muted">&ldquo;{heard}&rdquo;</span>
              </p>
            ) : message ? (
              <p className="flex min-h-7 items-center px-1 text-center text-xs text-warn">{message}</p>
            ) : null}
            <div className="ov-mic short:-my-1 short:scale-[0.875]">
              <MicButton
                size={64}
                live={listening}
                disabledSpeech={capture.supported === false}
                onStart={beginListening}
                onStop={capture.stop}
                label={listening ? 'Stop listening' : 'Log by voice. Hold to talk, or tap to start and tap again to stop'}
              />
            </div>
            <span className="lab ov-mic-hint">
              {listening
                ? 'Release, or tap the mic when done'
                : capture.supported === false
                  ? 'Type any sets, any exercises'
                  : 'Log any sets, any exercises'}
            </span>
          </div>
        ) : null}
      </div>

      {explainOpen && draft && (
        <YellowExplainer
          rows={[
            ...draft.sets
              .filter((s) => flags.has(rowKey(s)))
              .map((s) => ({
                key: rowKey(s),
                label: `${exercises.find((e) => e.id === s.exerciseId)?.name ?? 'Set'} · set ${s.setNumber}`,
                text: plain.get(rowKey(s)) ?? '',
              })),
            ...missing.map((s) => ({
              key: `m-${rowKey(s)}`,
              label: `${exercises.find((e) => e.id === s.exerciseId)?.name ?? 'Set'} · set ${s.setNumber}`,
              text: 'A number is missing. Tap the set to type it.',
            })),
          ]}
          onClose={() => setExplainOpen(false)}
        />
      )}

      {pickFor != null && pending?.unmatched[pickFor] && (
        <ExercisePicker
          phrase={pending.unmatched[pickFor].text}
          exercises={exercises}
          onPick={(id) => assignUnmatched(pickFor, id)}
          onClose={() => setPickFor(null)}
        />
      )}
    </main>
  );
}

function hasPartner(list: ExerciseState[], i: number): boolean {
  const g = list[i].supersetGroup;
  return g != null && list.some((e, j) => j !== i && e.supersetGroup === g);
}

/** One exercise. Its lights: green = logged, grey = to do, outlined = proposed by voice. */
function OverviewCard({
  ex,
  done,
  current,
  dim,
  pendingSets,
  pendingSkip,
  pendingPain,
  flags,
  editKey,
  linkBelow,
  linkAbove,
  superset,
  onOpen,
  onEditSet,
}: {
  ex: ExerciseState;
  done: boolean;
  current: boolean;
  dim: boolean;
  pendingSets: DraftSet[];
  pendingSkip: boolean;
  pendingPain: boolean;
  flags: Map<string, string>;
  editKey: string | null;
  linkBelow: boolean;
  linkAbove: boolean;
  superset: boolean;
  onOpen: () => void;
  onEditSet: (key: string) => void;
}) {
  const skipped = ex.logStatus === 'skipped';
  const pain = ex.logStatus === 'pain';
  const lit = pendingSets.length > 0 || pendingSkip || pendingPain;
  const pendingNums = new Set(pendingSets.map((s) => s.setNumber));
  const logged = [...ex.sets].sort((a, b) => a.setNumber - b.setNumber).filter((s) => !pendingNums.has(s.setNumber));
  const planned = ex.prescribedSets ?? Math.max(1, ex.sets.length);
  const todo = Math.max(0, planned - logged.length - pendingSets.length);
  const lights = [
    ...logged.map((s) => ({ key: `l${s.setNumber}`, kind: 'logged' as const })),
    ...pendingSets.map((s) => ({ key: `p${s.setNumber}`, kind: 'pending' as const })),
    ...Array.from({ length: todo }, (_, i) => ({ key: `t${i}`, kind: 'todo' as const })),
  ];
  const last = lastShort(ex.priorSets, ex.isCardio);
  const loggedText = logged
    .map((s) => (ex.isCardio ? `${s.cardioMinutes ?? '?'} min` : `${fmtNum(s.weight)}×${s.reps ?? '?'}`))
    .join('  ');
  const status = skipped ? 'Skipped' : pain ? 'Pain' : null;

  return (
    <li
      className="ov-card"
      data-done={done && !skipped && !pain ? '' : undefined}
      data-current={current ? '' : undefined}
      data-dim={dim ? '' : undefined}
      data-lit={lit ? '' : undefined}
      data-muted={skipped || pain ? '' : undefined}
      data-ss={superset ? '' : undefined}
      data-link-below={linkBelow ? '' : undefined}
      data-link-above={linkAbove ? '' : undefined}
    >
      {/* The card opens the logger; while voice proposes sets, the chips are the buttons. */}
      <button
        type="button"
        onClick={onOpen}
        disabled={lit || dim}
        className="ov-hit"
        aria-label={`${ex.name}${superset ? ', superset' : ''}: ${logged.length} of ${planned} sets logged${status ? `, ${status.toLowerCase()}` : done ? ', done' : ''}. Open to log.`}
      />
      <div className="ov-body">
        {/* Tall cards: the tag names what the blue stripe means, on its own row. */}
        {superset && (
          <span className="ov-ss ov-ss-top" aria-hidden="true">
            Superset
          </span>
        )}
        <div className="ov-head">
          <p className="ov-name serif">{ex.name}</p>
          {done && !skipped && !pain ? (
            <span className="ov-check" aria-hidden="true">
              <svg width="10" height="10" viewBox="0 0 12 12">
                <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="2.2" fill="none" strokeLinecap="round" />
              </svg>
            </span>
          ) : status ? (
            <span className={`ov-status ${pain ? 'text-warn' : 'text-muted'}`}>
              {skipped && <span aria-hidden="true">– </span>}
              {status}
            </span>
          ) : current ? (
            <span className="ov-status text-primary-hi">Up next</span>
          ) : null}
        </div>
        <div className="ov-line">
          <span className="ov-lights" aria-hidden="true">
            {lights.map((l) => (
              <span key={l.key} className="ov-light" data-kind={l.kind} />
            ))}
          </span>
          {lit ? (
            <span className="ov-chips">
              {pendingSets.map((s) => {
                const key = rowKey(s);
                return (
                  <button
                    key={key}
                    type="button"
                    className="ov-chip"
                    data-flag={flags.has(key) ? '' : undefined}
                    data-missing={s.weight == null || s.reps == null ? '' : undefined}
                    aria-pressed={editKey === key}
                    aria-label={`Set ${s.setNumber}: ${fmtNum(s.weight)} ${s.unit} × ${fmtNum(s.reps)}.${
                      flags.has(key) ? ' Far from before, double-check.' : s.weight == null || s.reps == null ? ' A number is missing.' : ''
                    } Tap to fix.`}
                    onClick={() => onEditSet(key)}
                  >
                    {ex.isCardio ? `${fmtNum(s.minutes)} min` : `${fmtNum(s.weight)}×${fmtNum(s.reps)}`}
                  </button>
                );
              })}
              {pendingSkip && <span className="ov-note">skip</span>}
              {pendingPain && <span className="ov-note text-warn">pain</span>}
            </span>
          ) : (
            <span className="ov-text num">
              {loggedText || (last ? <span className="ov-hint">Last {last}</span> : <span className="ov-hint">{rxShort(ex)}</span>)}
            </span>
          )}
          {/* Short cards: the tag sits on this line ("SS" on narrow cards), and
              steps aside while voice chips need the room. */}
          {superset && !lit && (
            <span className="ov-ss ov-ss-inline" aria-hidden="true">
              <span className="ov-ss-long">Superset</span>
              <span className="ov-ss-short">SS</span>
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

/** "3 × 8–10" from the prescription, for a movement with no history. */
function rxShort(ex: ExerciseState): string {
  const raw = ex.prescriptionRaw;
  const m = raw ? /^\s*(\d+)\s*[x×]\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/i.exec(raw) : null;
  if (m) return `${m[1]} × ${m[2]}${m[3] ? `–${m[3]}` : ''}`;
  return raw ?? `${ex.prescribedSets ?? 1} sets`;
}

function InfoBar({ mark, tone, children }: { mark: string; tone: 'warn' | 'muted'; children: React.ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-2.5 rounded-[14px] border border-white/[0.07] bg-white/[0.03] py-1 pr-2 pl-3 text-sm text-muted">
      <span
        aria-hidden="true"
        className={`num flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] ${
          tone === 'warn' ? 'bg-warn/20 text-warn' : 'bg-white/[0.08] text-muted'
        }`}
      >
        {mark}
      </span>
      {children}
    </div>
  );
}

/** Fix one proposed set: tap a number to type over it, tap the unit to flip it. */
function PendingEditor({
  row,
  name,
  isCardio,
  flag,
  onPatch,
  onConfirm,
  onRemove,
  onDone,
}: {
  row: DraftSet;
  name: string;
  isCardio: boolean;
  flag: string | null;
  onPatch: (p: Partial<DraftSet>) => void;
  onConfirm: () => void;
  onRemove: () => void;
  onDone: () => void;
}) {
  return (
    <div className="rounded-[14px] border border-primary/35 bg-primary/[0.05] px-3 py-2">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-xs text-muted">
          <span className="font-medium text-text">{name}</span> · set {row.setNumber}
        </p>
        <button type="button" data-act="quiet-sm" onClick={onRemove} aria-label={`Remove set ${row.setNumber}`}>
          Remove
        </button>
        <button type="button" data-act="quiet-sm" onClick={onDone}>
          Done
        </button>
      </div>
      <div className="num mt-1 flex min-h-9 items-baseline gap-1 text-[22px]">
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
              className="relative text-[15px] text-muted hover:text-text before:absolute before:-inset-y-3 before:-inset-x-1.5"
              aria-label={`Unit ${row.unit}, tap to switch`}
            >
              {row.unit}
            </button>
            <span className="px-1 text-muted">×</span>
            <EditableNumber value={row.reps} label="reps" integer onChange={(v) => onPatch({ reps: v })} />
          </>
        )}
        {flag && (
          <button
            type="button"
            onClick={onConfirm}
            className="chip chip-warn relative ml-auto self-center before:absolute before:-inset-x-1 before:-inset-y-3"
            aria-label={`${flag}. Tap if set ${row.setNumber} is right`}
          >
            It&apos;s right
          </button>
        )}
      </div>
      {flag ? (
        <p className="text-xs font-semibold text-warn">{flag}</p>
      ) : (isCardio ? row.minutes == null : row.weight == null || row.reps == null) ? (
        <p className="text-xs font-semibold text-warn">A number is missing. Tap the ? to type it.</p>
      ) : null}
    </div>
  );
}

/** Which exercise an unmatched phrase was: a short list in a sheet (it scrolls inside, the page never does). */
function ExercisePicker({
  phrase,
  exercises,
  onPick,
  onClose,
}: {
  phrase: string;
  exercises: ExerciseState[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="fixed inset-0 z-50 bg-bg/60 backdrop-blur-[3px]" onClick={onClose} aria-hidden="true" />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Pick the exercise"
        className="glass-sheet sheet-rise fixed inset-x-2.5 z-50 mx-auto flex max-h-[80dvh] max-w-md flex-col overflow-hidden"
        style={{ bottom: 'max(0.625rem, env(safe-area-inset-bottom))' }}
      >
        <div className="px-5 pt-5 pb-2">
          <p className="lab">Which exercise was it?</p>
          <p className="mt-1 truncate text-sm text-muted">&ldquo;{phrase}&rdquo;</p>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
          {exercises.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                onClick={() => onPick(e.id)}
                className="flex min-h-11 w-full items-center rounded-[12px] px-3 text-left text-[15px] text-text hover:bg-white/[0.04]"
              >
                {e.name}
              </button>
            </li>
          ))}
        </ul>
        <div className="border-t border-white/[0.06] px-5 py-3">
          <button type="button" onClick={onClose} className="h-11 w-full text-sm font-semibold text-muted hover:text-text">
            Cancel
          </button>
        </div>
      </section>
    </>
  );
}

/** The line above Save when sets are yellow: what yellow means and what to do. */
function yellowLine(far: number, missing: number): string {
  const sets = (n: number) => `${n} set${n === 1 ? '' : 's'}`;
  if (far > 0 && missing > 0) return `${sets(far + missing)} need a look. Tap the yellow ones.`;
  if (far > 0) return `${sets(far)} ${far === 1 ? 'is' : 'are'} far from last time. Tap the yellow set${far === 1 ? '' : 's'}.`;
  return `${sets(missing)} ${missing === 1 ? 'is' : 'are'} missing a number. Tap to fill in.`;
}

/** A one-time hint floating just above the mic (it takes no room, so nothing reflows). */
function CoachMark({ children, onDismiss }: { children: React.ReactNode; onDismiss: () => void }) {
  return (
    <div className="absolute inset-x-0 bottom-full z-10 mb-1.5" role="note">
      <div className="sheet-rise flex items-center gap-3 rounded-[14px] border border-primary/30 bg-surface py-1.5 pr-1.5 pl-3.5 text-sm leading-snug text-text shadow-[0_12px_40px_-8px_rgba(0,0,0,0.85)]">
        <p className="min-w-0 flex-1">{children}</p>
        <button type="button" onClick={onDismiss} className="btn-glass h-11 shrink-0 rounded-[12px]! px-4 text-sm text-primary-hi">
          Got it
        </button>
      </div>
    </div>
  );
}

/** "What does yellow mean?": every yellow set in plain words, and what to do about it. */
function YellowExplainer({
  rows,
  onClose,
}: {
  rows: Array<{ key: string; label: string; text: string }>;
  onClose: () => void;
}) {
  return (
    <Sheet
      title="Yellow means: double-check this"
      titleClassName="serif text-[22px] leading-tight"
      subtitle="A number is far from what you did before, or missing. Often I just misheard, like 19 instead of 190."
      onClose={onClose}
    >
      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.key} className="rounded-[12px] border border-warn/30 bg-warn/[0.06] px-3 py-2 text-sm">
            <p className="text-xs text-muted">{r.label}</p>
            <p className="mt-0.5 font-medium text-warn">{r.text}</p>
          </li>
        ))}
      </ul>
      <p className="text-sm text-muted">
        Tap a yellow set to fix the number. If it&apos;s correct, tap &ldquo;It&apos;s right&rdquo;. Then save.
      </p>
      <button type="button" autoFocus onClick={onClose} className="btn-glow h-12 w-full">
        Got it
      </button>
    </Sheet>
  );
}
