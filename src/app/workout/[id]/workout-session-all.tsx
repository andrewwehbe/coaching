'use client';

import { useId, useState } from 'react';

import { SelfNoteCard } from './self-note-card';
import { enqueueAndSend } from '@/lib/offline-queue';
import { toggleWeightSign } from '@/lib/weight';
import {
  advanceFrom,
  CoachNoteCard,
  DeloadCard,
  DoneScreen,
  EndSessionSheet,
  ExerciseHeading,
  ExercisePager,
  LastTimeLine,
  NoExercisesScreen,
  num,
  PainModal,
  QuietAction,
  ReasonModal,
  SessionChrome,
  useOfflineSync,
  useWorkoutLifecycle,
  type LoggedSet,
  type ModalState,
  type ExerciseCore,
} from './shared';

export type { LoggedSet };

export type ExerciseStateAll = ExerciseCore & {
  priorSets: LoggedSet[];
};

type RowDraft = {
  weight: string;
  reps: string;
  rir: string;
  unit: 'kg' | 'lb';
  cardioMin: string;
  notes: string;
  dirty: boolean;
};

function emptyRow(unit: 'kg' | 'lb' = 'kg'): RowDraft {
  return { weight: '', reps: '', rir: '', unit, cardioMin: '', notes: '', dirty: false };
}

function setToRow(s: LoggedSet, fallbackUnit: 'kg' | 'lb' = 'kg'): RowDraft {
  return {
    weight: s.weight != null ? String(s.weight) : '',
    reps: s.reps != null ? String(s.reps) : '',
    rir: s.rir != null ? String(s.rir) : '',
    unit: s.unit === 'lb' || s.unit === 'kg' ? s.unit : fallbackUnit,
    cardioMin: s.cardioMinutes != null ? String(s.cardioMinutes) : '',
    notes: s.notes ?? '',
    dirty: false,
  };
}

function priorRow(s: LoggedSet): RowDraft {
  return {
    weight: s.weight != null ? String(s.weight) : '',
    reps: s.reps != null ? String(s.reps) : '',
    rir: s.rir != null ? String(s.rir) : '',
    unit: s.unit === 'lb' || s.unit === 'kg' ? s.unit : 'kg',
    cardioMin: s.cardioMinutes != null ? String(s.cardioMinutes) : '',
    notes: '',
    dirty: false,
  };
}

function buildInitialRows(ex: ExerciseStateAll): RowDraft[] {
  // Highest set NUMBER, not the count: a set 3 logged without sets 1-2
  // (voice "set 3") must still get its own row and never be overwritten.
  const target = Math.max(
    ex.prescribedSets ?? 0,
    ...ex.sets.map((s) => s.setNumber),
    ...ex.priorSets.map((s) => s.setNumber),
    1,
  );
  const out: RowDraft[] = [];
  const fallbackUnit: 'kg' | 'lb' =
    ex.sets.find((s) => s.unit === 'lb' || s.unit === 'kg')?.unit as 'kg' | 'lb' | undefined ??
    (ex.priorSets.find((s) => s.unit === 'lb' || s.unit === 'kg')?.unit as 'kg' | 'lb' | undefined) ??
    'kg';
  for (let i = 0; i < target; i++) {
    const setNumber = i + 1;
    const existing = ex.sets.find((s) => s.setNumber === setNumber);
    if (existing) {
      out.push(setToRow(existing, fallbackUnit));
      continue;
    }
    const prior = ex.priorSets.find((s) => s.setNumber === setNumber);
    if (prior) {
      // Pre-fill with last session's numbers so ClientE can tweak instead of re-typing.
      out.push(priorRow(prior));
      continue;
    }
    out.push(emptyRow(fallbackUnit));
  }
  return out;
}

function isRowEmpty(r: RowDraft, isCardio: boolean): boolean {
  if (isCardio) return r.cardioMin.trim() === '';
  return r.weight.trim() === '' && r.reps.trim() === '';
}

export function WorkoutSessionAll({
  workoutId,
  dayLabel,
  completed,
  isDeload,
  exercises,
}: {
  workoutId: string;
  dayLabel: string;
  completed: boolean;
  isDeload?: boolean;
  exercises: ExerciseStateAll[];
}) {
  const [state, setState] = useState(exercises);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { online, pending } = useOfflineSync();

  const [currentIdx, setCurrentIdx] = useState(() => {
    const i = exercises.findIndex((e) => e.logStatus == null);
    return i >= 0 ? i : 0;
  });
  const current = state[currentIdx] ?? null;
  const completedCount = state.filter((e) => e.logStatus != null).length;
  const allDone = state.length > 0 && completedCount === state.length;

  const {
    submitting,
    doneNow,
    submitSkip,
    submitPain,
    completeWorkout,
    cancelWorkout,
  } = useWorkoutLifecycle({
    workoutId,
    completed,
    modal,
    setModal,
    setState,
    setCurrentIdx,
  });

  const [rowsByExerciseId, setRowsByExerciseId] = useState<Record<string, RowDraft[]>>(
    () => Object.fromEntries(exercises.map((e) => [e.id, buildInitialRows(e)])),
  );

  function updateRow(exerciseId: string, idx: number, patch: Partial<RowDraft>) {
    setRowsByExerciseId((prev) => {
      const rows = prev[exerciseId] ?? [];
      const next = rows.map((r, i) => (i === idx ? { ...r, ...patch, dirty: true } : r));
      return { ...prev, [exerciseId]: next };
    });
  }

  function addRow(exerciseId: string) {
    setRowsByExerciseId((prev) => {
      const rows = prev[exerciseId] ?? [];
      const lastUnit = rows.length > 0 ? rows[rows.length - 1].unit : 'kg';
      return { ...prev, [exerciseId]: [...rows, emptyRow(lastUnit)] };
    });
  }

  function removeRow(exerciseId: string, idx: number) {
    setRowsByExerciseId((prev) => {
      const rows = prev[exerciseId] ?? [];
      if (rows.length <= 1) return prev;
      return { ...prev, [exerciseId]: rows.filter((_, i) => i !== idx) };
    });
  }

  // Copy this row's working numbers down to every other row on the same
  // exercise. Notes stay per-row (typically per-set commentary). Lets ClientE
  // log 3x of the same weight/reps without typing it three times.
  function applyRowToAll(exerciseId: string, sourceIdx: number) {
    setRowsByExerciseId((prev) => {
      const rows = prev[exerciseId] ?? [];
      const src = rows[sourceIdx];
      if (!src) return prev;
      const next = rows.map((r, i) =>
        i === sourceIdx
          ? r
          : {
              ...r,
              weight: src.weight,
              reps: src.reps,
              rir: src.rir,
              unit: src.unit,
              cardioMin: src.cardioMin,
              dirty: true,
            },
      );
      return { ...prev, [exerciseId]: next };
    });
  }

  /**
   * Optimistic: mark the exercise complete and advance immediately; the
   * per-set writes (each a single log_set RPC server-side) settle in the
   * background. On any hard failure (4xx — offline/5xx auto-queue as 202)
   * the exercise rolls back, the view returns to it, and the drafts are
   * still in the rows, so nothing is lost.
   */
  function saveExercise() {
    if (!current) return;
    setErrorMsg(null);
    const rows = rowsByExerciseId[current.id] ?? [];
    // Only send rows that have content. A row with only RIR is skipped — strength
    // sets need a weight or reps to be meaningful.
    const toSubmit = rows
      .map((r, i) => ({ row: r, setNumber: i + 1 }))
      .filter(({ row }) => !isRowEmpty(row, current.isCardio));
    if (toSubmit.length === 0) {
      setErrorMsg('Enter at least one set before saving.');
      return;
    }

    const bodies = toSubmit.map(({ row, setNumber }) => {
      const body: Record<string, unknown> = {
        exerciseId: current.id,
        setNumber,
      };
      if (current.isCardio) {
        body.cardioMinutes = num(row.cardioMin);
      } else {
        body.weight = num(row.weight);
        body.unit = row.unit;
        body.reps = num(row.reps);
        body.rir = num(row.rir);
      }
      if (row.notes) body.notes = row.notes;
      return { body, setNumber };
    });

    const savedSets: LoggedSet[] = bodies.map(({ body, setNumber }) => ({
      setNumber,
      weight: (body.weight as number | null) ?? null,
      unit: (body.unit as 'kg' | 'lb' | undefined) ?? null,
      reps: (body.reps as number | null) ?? null,
      rir: (body.rir as number | null) ?? null,
      cardioMinutes: (body.cardioMinutes as number | null) ?? null,
      videoUrl: null,
      notes: (body.notes as string | null) ?? null,
    }));

    // Rollback snapshot.
    const prevExercise = current;
    const prevIdx = currentIdx;

    // ---- Optimistic apply ----
    setState((prev) => {
      const next = prev.map((e) =>
        e.id === current.id
          ? { ...e, sets: savedSets, logStatus: 'completed' as const }
          : e,
      );
      setCurrentIdx((idx) => advanceFrom(next, idx));
      return next;
    });

    // ---- Background settle ----
    void (async () => {
      const rollback = (message: string) => {
        setState((prev) =>
          prev.map((e) => (e.id === prevExercise.id ? prevExercise : e)),
        );
        setCurrentIdx(prevIdx);
        setErrorMsg(message);
      };
      try {
        const results = await Promise.all(
          bodies.map(({ body }) =>
            enqueueAndSend(`/api/client/workout/${workoutId}/set`, body),
          ),
        );
        for (let i = 0; i < results.length; i++) {
          const res = results[i];
          if (!res.ok && res.status !== 202) {
            const err = await res.json().catch(() => ({}));
            rollback(
              (err.error ?? `Failed to save set ${bodies[i].setNumber}`) +
                ' — nothing was marked done. Your numbers are still below.',
            );
            return;
          }
        }
      } catch {
        rollback('Failed to save — nothing was marked done. Try again.');
      }
    })();
  }

  if (doneNow || allDone) {
    return (
      <DoneScreen
        completedCount={completedCount}
        total={state.length}
        showFinish={!doneNow}
        submitting={submitting}
        onFinish={completeWorkout}
      />
    );
  }

  if (!current) {
    return <NoExercisesScreen />;
  }

  const rows = rowsByExerciseId[current.id] ?? [];
  const isLastOpen = completedCount === state.length - 1 && current.logStatus == null;
  const selfNote = (
    <SelfNoteCard
      key={current.id}
      workoutId={workoutId}
      exerciseId={current.id}
      note={current.selfNote}
      className="ml-auto"
      onChange={(note) =>
        setState((prev) => prev.map((e) => (e.id === current.id ? { ...e, selfNote: note } : e)))
      }
    />
  );

  return (
    <main className="flex flex-1 flex-col px-6 pt-2 pb-6 max-w-md w-full mx-auto">
      <SessionChrome
        dayLabel={dayLabel}
        completedCount={completedCount}
        total={state.length}
        onEnd={() => setModal({ kind: 'end' })}
        online={online}
        pending={pending}
      />

      <div className="mt-5 short:mt-4">
        <ExerciseHeading
          ex={current}
          total={state.length}
          pager={
            <ExercisePager
              currentIdx={currentIdx}
              total={state.length}
              onPrev={() => setCurrentIdx((i) => Math.max(0, i - 1))}
              onNext={() => setCurrentIdx((i) => Math.min(state.length - 1, i + 1))}
            />
          }
        />
      </div>

      <div className="mt-3 space-y-2 short:mt-2">
        {/* One line, not a card: the rows below start from these numbers. */}
        <LastTimeLine
          prior={current.priorSets}
          isCardio={current.isCardio}
          trailing={current.selfNote ? null : selfNote}
        />
        <CoachNoteCard note={current.coachNote} />
        {current.selfNote && selfNote}
        {isDeload && <DeloadCard />}
      </div>

      <section className="mt-4 short:mt-3" aria-label="This session">
        <SetGridHeader isCardio={current.isCardio} />
        <div className="space-y-2">
          {rows.map((row, idx) => (
            <SetRow
              key={idx}
              setNumber={idx + 1}
              row={row}
              isCardio={current.isCardio}
              onChange={(patch) => updateRow(current.id, idx, patch)}
              onRemove={rows.length > 1 ? () => removeRow(current.id, idx) : null}
              onApplyToAll={
                rows.length > 1 && !isRowEmpty(row, current.isCardio)
                  ? () => applyRowToAll(current.id, idx)
                  : null
              }
            />
          ))}
        </div>
        <div className="flex h-11 items-center">
          <QuietAction onClick={() => addRow(current.id)}>+ Add a set</QuietAction>
        </div>
      </section>

      {errorMsg && <p className="text-sm text-danger">{errorMsg}</p>}

      <button type="button" className="btn-glow mt-2 w-full" onClick={saveExercise}>
        {current.logStatus === 'completed'
          ? 'Save changes & next'
          : isLastOpen
            ? 'Save sets'
            : 'Save sets & next'}
      </button>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-1">
        <QuietAction
          tone="danger"
          onClick={() => setModal({ kind: 'pain', exerciseId: current.id, name: current.name })}
        >
          Report pain
        </QuietAction>
        <QuietAction onClick={() => setModal({ kind: 'skip', exerciseId: current.id, name: current.name })}>
          Skip exercise
        </QuietAction>
      </div>

      {modal.kind === 'skip' && (
        <ReasonModal
          title={`Skip ${modal.name}?`}
          onCancel={() => setModal({ kind: 'none' })}
          submitting={submitting}
          actions={[{ label: 'Skip exercise', tone: 'primary', onClick: submitSkip }]}
        />
      )}
      {modal.kind === 'pain' && (
        <PainModal
          title={`Report pain on ${modal.name}`}
          subtitle="Your coach will be notified either way."
          onCancel={() => setModal({ kind: 'none' })}
          submitting={submitting}
          onContinue={(r, t) => submitPain(r, t, true)}
          onSkip={(r, t) => submitPain(r, t, false)}
        />
      )}
      {modal.kind === 'end' && (
        <EndSessionSheet
          canFinish={state.some((e) => e.sets.length > 0)}
          submitting={submitting}
          onFinish={completeWorkout}
          onCancelWorkout={cancelWorkout}
          onClose={() => setModal({ kind: 'none' })}
        />
      )}
    </main>
  );
}

/**
 * One grid for the column captions and every row, so "Weight / Reps / RIR"
 * is said once above the rows instead of inside each one.
 */
const STRENGTH_COLS = 'grid grid-cols-[1rem_minmax(0,1fr)_2.5rem_3rem_2.75rem_3.5rem] items-center gap-1.5';
const CARDIO_COLS = 'grid grid-cols-[1rem_minmax(0,1fr)_3.5rem] items-center gap-1.5';

function SetGridHeader({ isCardio }: { isCardio: boolean }) {
  if (isCardio) {
    return (
      <div className={`${CARDIO_COLS} mb-1.5`} aria-hidden="true">
        <span />
        <span className="lab">Minutes</span>
        <span />
      </div>
    );
  }
  return (
    <div className={`${STRENGTH_COLS} mb-1.5`} aria-hidden="true">
      <span />
      <span className="lab pl-1">Weight</span>
      <span />
      <span className="lab pl-1">Reps</span>
      <span className="lab pl-1">RIR</span>
      <span />
    </div>
  );
}

const FIELD =
  'h-11 w-full min-w-0 rounded-xl border border-white/[0.07] bg-white/[0.04] px-2 text-base text-text tabular-nums focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-primary/20';

function SetRow({
  setNumber,
  row,
  isCardio,
  onChange,
  onRemove,
  onApplyToAll,
}: {
  setNumber: number;
  row: RowDraft;
  isCardio: boolean;
  onChange: (patch: Partial<RowDraft>) => void;
  onRemove: (() => void) | null;
  onApplyToAll: (() => void) | null;
}) {
  const weightId = useId();
  // Two small icon buttons, each 44px tall (the row's height) and 28px wide.
  const rowControls = (
    <div className="flex items-center justify-end">
      {onApplyToAll ? (
        <button
          type="button"
          onClick={onApplyToAll}
          className="flex h-11 w-7 items-center justify-center text-primary-hi hover:text-primary transition-colors"
          aria-label={`Copy set ${setNumber} to every set`}
          title="Copy this set's numbers to every set"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 2.5v7M4.75 6.5 8 9.75l3.25-3.25M3 13.25h10" />
          </svg>
        </button>
      ) : (
        <span className="w-7" />
      )}
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          className="flex h-11 w-7 items-center justify-center text-lg leading-none text-faint hover:text-danger transition-colors"
          aria-label={`Remove set ${setNumber}`}
        >
          ×
        </button>
      ) : (
        <span className="w-7" />
      )}
    </div>
  );
  const label = <span className="num text-sm text-muted">{setNumber}</span>;
  if (isCardio) {
    return (
      <div className={CARDIO_COLS}>
        {label}
        <input
          type="number"
          inputMode="numeric"
          aria-label={`Set ${setNumber} minutes`}
          value={row.cardioMin}
          onChange={(e) => onChange({ cardioMin: e.target.value })}
          className={FIELD}
        />
        {rowControls}
      </div>
    );
  }
  const negative = row.weight.trim().startsWith('-');
  return (
    <div className={STRENGTH_COLS}>
      {label}
      {/* ± inside the weight box: the iPhone decimal pad has no minus key. */}
      <div className="flex h-11 min-w-0 items-center rounded-xl border border-white/[0.07] bg-white/[0.04] focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/20">
        <button
          type="button"
          onClick={() => onChange({ weight: toggleWeightSign(row.weight) })}
          aria-label="Toggle negative weight"
          aria-pressed={negative}
          title="Negative for counterweighted machines (e.g. pendulum)"
          className={`h-11 w-7 shrink-0 text-base leading-none transition-colors ${
            negative ? 'text-primary-hi' : 'text-faint hover:text-text'
          }`}
        >
          ±
        </button>
        <label htmlFor={weightId} className="sr-only">
          Set {setNumber} weight
        </label>
        <input
          id={weightId}
          type="text"
          inputMode="decimal"
          value={row.weight}
          onChange={(e) => onChange({ weight: e.target.value })}
          className="h-full w-full min-w-0 bg-transparent pr-2 text-base text-text tabular-nums focus:outline-none"
        />
      </div>
      {/* Tap to switch, like the voice review's unit. */}
      <button
        type="button"
        onClick={() => onChange({ unit: row.unit === 'kg' ? 'lb' : 'kg' })}
        aria-label={`Set ${setNumber} unit ${row.unit}, tap to switch`}
        className="h-11 rounded-xl text-sm font-medium text-primary-hi hover:bg-white/[0.04] transition-colors"
      >
        {row.unit}
      </button>
      <input
        type="number"
        inputMode="numeric"
        aria-label={`Set ${setNumber} reps`}
        value={row.reps}
        onChange={(e) => onChange({ reps: e.target.value })}
        className={FIELD}
      />
      <input
        type="number"
        inputMode="numeric"
        aria-label={`Set ${setNumber} RIR`}
        value={row.rir}
        onChange={(e) => onChange({ rir: e.target.value })}
        className={FIELD}
      />
      {rowControls}
    </div>
  );
}
