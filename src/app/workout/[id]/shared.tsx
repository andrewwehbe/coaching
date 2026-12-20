'use client';

/**
 * Shared plumbing for the two workout loggers (workout-session.tsx = one
 * set at a time, workout-session-all.tsx = whole-exercise grid). Before
 * this module the two components duplicated ~560 identical lines — types,
 * modals, submit flows, offline sync, chrome — and every logging-UI change
 * had to land twice. Each component now owns only its input UI.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useState,
  type ButtonHTMLAttributes,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';

import { OfflineBanner } from '@/components/offline-banner';
import { Button, Sheet, TextareaField, toast } from '@/components/ui';
import {
  QUEUE_CHANGED_EVENT,
  enqueueAndSend,
  flushQueue,
  nextHoldExpiry,
  pendingCount,
} from '@/lib/offline-queue';
import { useWorkoutHome } from './home-context';

export type LoggedSet = {
  setNumber: number;
  weight: number | null;
  unit: 'kg' | 'lb' | null;
  reps: number | null;
  rir: number | null;
  cardioMinutes: number | null;
  videoUrl: string | null;
  notes: string | null;
};

export type LogStatus = 'completed' | 'skipped' | 'pain' | null;

/** Fields both logger variants carry per exercise. */
export type ExerciseCore = {
  id: string;
  name: string;
  position: number;
  prescriptionRaw: string | null;
  prescribedSets: number | null;
  repMin: number | null;
  repMax: number | null;
  coachNote: string | null;
  selfNote: string | null;
  isCardio: boolean;
  cardioType: 'treadmill' | 'elliptical' | 'stairmaster' | null;
  /**
   * Supersets (0043). Two ADJACENT exercises sharing this number are run as
   * a pair: one set of each, then rest, then the next round. Null = solo.
   */
  supersetGroup: number | null;
  logStatus: LogStatus;
  // True when the client reported pain but chose to keep going on this
  // exercise. logStatus stays null so they can still log sets; this just
  // drives a visible "pain reported" hint on the active card.
  painReportedAndContinuing?: boolean;
  sets: LoggedSet[];
};

export type ModalState =
  | { kind: 'none' }
  | { kind: 'skip'; exerciseId: string; name: string }
  | { kind: 'pain'; exerciseId: string; name: string }
  | { kind: 'end' };

/**
 * Next incomplete exercise after fromIdx, wrapping; fromIdx if none left.
 * `isOpen` defaults to "no status yet"; the set-at-a-time logger passes a
 * count-based check instead (see lib/workout-flow.ts).
 */
export function advanceFrom<T extends { logStatus: LogStatus }>(
  updated: T[],
  fromIdx: number,
  isOpen: (e: T) => boolean = (e) => e.logStatus == null,
): number {
  for (let i = fromIdx + 1; i < updated.length; i++) {
    if (isOpen(updated[i])) return i;
  }
  for (let i = 0; i < fromIdx; i++) {
    if (isOpen(updated[i])) return i;
  }
  return fromIdx;
}

/** Parse a numeric field, tolerating comma decimal separators. */
export function num(s: string): number | null {
  if (s.trim() === '') return null;
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export function summarizeSet(s: LoggedSet, isCardio: boolean): string {
  if (isCardio) {
    return `${s.cardioMinutes ?? '?'} min`;
  }
  const w = s.weight != null ? `${s.weight}${(s.unit ?? 'kg').toUpperCase()}` : '?';
  return `${w} × ${s.reps ?? '?'}`;
}

export function describeSet(s: LoggedSet, isCardio: boolean): string {
  if (isCardio) return s.cardioMinutes != null ? `${s.cardioMinutes} min` : '—';
  if (s.weight == null && s.reps == null) return '—';
  const w = s.weight != null ? `${s.weight}${(s.unit ?? '').toUpperCase()}` : '—';
  const r = s.reps != null ? `× ${s.reps}` : '';
  const rir = s.rir != null ? `  ·  RIR ${s.rir}` : '';
  return `${w} ${r}${rir}`.trim();
}

/**
 * Online/offline tracking + queued-write flushing. Flushes on mount and on
 * regaining connectivity. The pending count refreshes on every queue write
 * (a send, a flush, an undo), after each flush, and on a slow poll as a
 * backstop (a hold window ending changes the count with no write).
 */
export function useOfflineSync(): { online: boolean; pending: number; refreshPending: () => void } {
  const router = useRouter();
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(true);
  const refreshPending = useCallback(() => {
    void pendingCount().then(setPending);
  }, []);

  useEffect(() => {
    setOnline(typeof navigator === 'undefined' ? true : navigator.onLine);
    let cancelled = false;
    async function refresh() {
      const c = await pendingCount();
      if (!cancelled) setPending(c);
    }
    async function flush() {
      const sent = await flushQueue();
      if (sent > 0) router.refresh();
      await refresh();
    }
    refresh();
    // Writes left in an undo window by a closed or reloaded page go out
    // once their window ends.
    let holdTimer: number | null = null;
    void flush().then(async () => {
      const at = await nextHoldExpiry();
      if (at != null && !cancelled) {
        holdTimer = window.setTimeout(() => void flush(), Math.max(0, at - Date.now()) + 250);
      }
    });
    const onOnline = () => {
      setOnline(true);
      void flush();
    };
    const onOffline = () => setOnline(false);
    const onQueue = () => void refresh();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener(QUEUE_CHANGED_EVENT, onQueue);
    const interval = window.setInterval(() => {
      void refresh();
    }, 4000);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener(QUEUE_CHANGED_EVENT, onQueue);
      window.clearInterval(interval);
      if (holdTimer != null) window.clearTimeout(holdTimer);
    };
  }, [router]);

  return { online, pending, refreshPending };
}

/**
 * The non-set lifecycle actions both variants share: skip, pain, complete,
 * cancel. Generic over the variant's exercise state shape.
 */
export function useWorkoutLifecycle<T extends ExerciseCore>({
  workoutId,
  completed,
  modal,
  setModal,
  setState,
  setCurrentIdx,
  onAdvanced,
  isOpen,
}: {
  workoutId: string;
  completed: boolean;
  modal: ModalState;
  setModal: Dispatch<SetStateAction<ModalState>>;
  setState: Dispatch<SetStateAction<T[]>>;
  setCurrentIdx: Dispatch<SetStateAction<number>>;
  /** Called after skip / stop-for-pain advances (e.g. to reset the form). */
  onAdvanced?: () => void;
  /** Which exercises still have work left (default: no status yet). */
  isOpen?: (e: T) => boolean;
}) {
  const router = useRouter();
  const home = useWorkoutHome();
  const [submitting, setSubmitting] = useState(false);
  const [doneNow, setDoneNow] = useState(completed);

  async function submitSkip(reason: string) {
    if (modal.kind !== 'skip') return;
    setSubmitting(true);
    try {
      const res = await enqueueAndSend(`/api/client/workout/${workoutId}/skip`, {
        exerciseId: modal.exerciseId,
        reason,
      });
      if (!res.ok && res.status !== 202) {
        toast("Couldn't skip — check your connection and try again.", 'danger');
        return;
      }
      setState((prev) => {
        const next = prev.map((e) =>
          e.id === modal.exerciseId ? { ...e, logStatus: 'skipped' as const } : e,
        );
        setCurrentIdx((idx) => advanceFrom(next, idx, isOpen));
        return next;
      });
      setModal({ kind: 'none' });
      onAdvanced?.();
    } finally {
      setSubmitting(false);
    }
  }

  async function submitPain(
    reason: string,
    painType: 'joint' | 'tendon' | 'muscle' | null,
    proceed: boolean,
  ) {
    if (modal.kind !== 'pain') return;
    setSubmitting(true);
    try {
      const res = await enqueueAndSend(`/api/client/workout/${workoutId}/pain`, {
        exerciseId: modal.exerciseId,
        reason,
        pain_type: painType,
        proceed,
      });
      if (!res.ok && res.status !== 202) {
        toast("Couldn't send the pain report — try again.", 'danger');
        return;
      }
      setState((prev) => {
        const next = prev.map((e) =>
          e.id === modal.exerciseId
            ? proceed
              ? { ...e, painReportedAndContinuing: true }
              : { ...e, logStatus: 'pain' as const }
            : e,
        );
        if (!proceed) setCurrentIdx((idx) => advanceFrom(next, idx, isOpen));
        return next;
      });
      setModal({ kind: 'none' });
      if (!proceed) onAdvanced?.();
    } finally {
      setSubmitting(false);
    }
  }

  async function completeWorkout() {
    setSubmitting(true);
    try {
      const res = await enqueueAndSend(`/api/client/workout/${workoutId}/done`, {});
      if (!res.ok && res.status !== 202) {
        toast("Couldn't finish the workout — try again.", 'danger');
        return;
      }
      setDoneNow(true);
      // Targeted invalidation: just /today (which shows day status) and
      // /trends (which shows the freshly-updated PRs / consistency).
      // The rest of the cache stays warm.
      try {
        navigator.serviceWorker?.controller?.postMessage({
          type: 'invalidate-paths',
          paths: ['/today', '/trends'],
        });
      } catch {}
      router.push(`/workout/${workoutId}/summary`);
    } finally {
      setSubmitting(false);
    }
  }

  // Confirmation lives in EndSessionSheet — this executes directly.
  async function cancelWorkout() {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/client/workout/${workoutId}/cancel`, {
        method: 'POST',
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        toast(e.error ?? "Couldn't cancel the workout — try again.", 'danger');
        return;
      }
      router.push(home.href);
      router.refresh();
    } finally {
      setSubmitting(false);
    }
  }

  return {
    submitting,
    setSubmitting,
    doneNow,
    setDoneNow,
    submitSkip,
    submitPain,
    completeWorkout,
    cancelWorkout,
  };
}

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------

export function DoneScreen({
  completedCount,
  total,
  showFinish,
  submitting,
  onFinish,
}: {
  completedCount: number;
  total: number;
  showFinish: boolean;
  submitting: boolean;
  onFinish: () => void;
}) {
  const home = useWorkoutHome();
  return (
    <main className="flex flex-1 flex-col items-center justify-center px-6 text-center space-y-6">
      <div className="h-20 w-20 rounded-full bg-primary/15 ring-1 ring-primary/40 flex items-center justify-center shadow-[0_0_60px_-10px_rgba(34,197,94,0.7)]">
        <svg className="h-10 w-10 text-primary-hi" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      </div>
      <h1 className="text-3xl font-bold tracking-tight">Workout done.</h1>
      <p className="text-muted">
        {completedCount} of {total} exercises logged.
      </p>
      {showFinish && (
        <button
          onClick={onFinish}
          disabled={submitting}
          className="h-14 px-8 rounded-2xl bg-primary hover:bg-primary-hi text-bg font-semibold disabled:opacity-50 transition-colors shadow-[0_10px_40px_-12px_rgba(34,197,94,0.7)]"
        >
          Finish & save
        </button>
      )}
      <Link href={home.href} className="text-primary-hi hover:text-primary text-sm transition-colors">
        Back to {home.label}
      </Link>
    </main>
  );
}

export function NoExercisesScreen() {
  const home = useWorkoutHome();
  return (
    <main className="flex flex-1 flex-col items-center justify-center px-6 text-center space-y-4">
      <h1 className="text-2xl font-semibold">No exercises today.</h1>
      <Link href={home.href} className="text-primary-hi hover:text-primary transition-colors">
        Back to {home.label}
      </Link>
    </main>
  );
}

export function SessionChrome({
  dayLabel,
  completedCount,
  total,
  onEnd,
  online,
  pending,
  center,
  centerShort,
  backLabel,
  onBack,
  endLabel = 'End session',
}: {
  dayLabel: string;
  completedCount: number;
  total: number;
  /** Opens the end-session sheet (finish early or cancel). */
  onEnd: () => void;
  online: boolean;
  pending: number;
  /**
   * Overview and logger: this text centred in the bar ("Full Body 2",
   * "Exercise 3 of 15"), the back control on the left, End on the right.
   */
  center?: string;
  /** The centre text on narrow phones (under 400px), where both pills leave less room. */
  centerShort?: string;
  /** Words of the back control (default: the day name). */
  backLabel?: string;
  /** Back stays in the workout (the logger's "All exercises"); else it links home. */
  onBack?: () => void;
  endLabel?: string;
}) {
  const home = useWorkoutHome();
  if (center != null) {
    const back = onBack ? (
      <button type="button" onClick={onBack} data-act="back" className="-ml-2 flex h-11 items-center px-2 text-sm text-muted hover:text-text transition-colors">
        <span aria-hidden="true" className="-ml-0.5 text-base leading-none">‹</span>
        {backLabel ?? dayLabel}
      </button>
    ) : (
      <Link href={home.href} data-act="back" className="-ml-2 flex h-11 items-center px-2 text-sm text-muted hover:text-text transition-colors">
        <span aria-hidden="true" className="-ml-0.5 text-base leading-none">‹</span>
        {backLabel ?? home.label}
      </Link>
    );
    return (
      <>
        {/* The label is centred on the screen, not between the two buttons. */}
        <header className="relative flex h-11 items-center justify-between gap-2">
          {back}
          <p className="pointer-events-none absolute inset-x-0 mx-auto w-fit max-w-[34%] truncate text-center text-sm text-muted">
            {centerShort ? (
              <>
                <span className="min-[400px]:hidden">{centerShort}</span>
                <span className="hidden min-[400px]:inline">{center}</span>
              </>
            ) : (
              center
            )}
          </p>
          <button
            type="button"
            onClick={onEnd}
            data-act="end"
            className="-mr-2 h-11 px-2 text-sm text-faint hover:text-text transition-colors"
          >
            {endLabel}
          </button>
        </header>
        <div
          className="mt-2 h-1 rounded-full bg-white/[0.07]"
          role="progressbar"
          aria-label={`${completedCount} of ${total} exercises done`}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={completedCount}
        >
          <div
            className="h-full rounded-full bg-primary shadow-[0_0_12px_rgba(34,197,94,0.6)] transition-all duration-500"
            style={{ width: `${total ? (completedCount / total) * 100 : 0}%` }}
          />
        </div>
        <div className="mt-3 empty:hidden">
          <OfflineBanner online={online} pending={pending} />
        </div>
      </>
    );
  }
  // One quiet row (where you came from, the way out) over the progress
  // bar. Prev/Next sit with the exercise label ("Exercise 2 of 8  ‹ ›").
  return (
    <>
      <header className="flex h-11 items-center justify-between">
        <Link href={home.href} className="-ml-2 flex h-11 items-center px-2 text-sm text-muted hover:text-text transition-colors">
          ← {dayLabel}
        </Link>
        <button
          type="button"
          onClick={onEnd}
          className="-mr-2 h-11 px-2 text-sm text-faint hover:text-text transition-colors"
        >
          End session
        </button>
      </header>
      <div
        className="mt-1 h-1 rounded-full bg-white/[0.07]"
        role="progressbar"
        aria-label={`${completedCount} of ${total} exercises done`}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={completedCount}
      >
        <div
          className="h-full rounded-full bg-primary shadow-[0_0_12px_rgba(34,197,94,0.6)] transition-all duration-500"
          style={{ width: `${total ? (completedCount / total) * 100 : 0}%` }}
        />
      </div>
      <div className="mt-4 empty:hidden">
        <OfflineBanner online={online} pending={pending} />
      </div>
    </>
  );
}

/** Prev/next exercise: two chevrons, each a 44px square, drawn small. */
export function ExercisePager({
  currentIdx,
  total,
  onPrev,
  onNext,
}: {
  currentIdx: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
}) {
  const chevron = (d: string) => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
  const cls =
    'flex h-11 w-11 items-center justify-center rounded-full text-muted hover:text-text disabled:opacity-30 disabled:cursor-not-allowed transition-colors';
  return (
    <nav className="-my-3 -mr-3 flex items-center" aria-label="Exercises">
      <button type="button" onClick={onPrev} disabled={currentIdx === 0} className={cls} aria-label="Previous exercise">
        {chevron('M10 3.5 5.5 8l4.5 4.5')}
      </button>
      <button type="button" onClick={onNext} disabled={currentIdx >= total - 1} className={cls} aria-label="Next exercise">
        {chevron('M6 3.5 10.5 8 6 12.5')}
      </button>
    </nav>
  );
}

/** A quiet left-ruled line: "COACH  Feet low on the plate…". */
export function CoachNoteCard({ note }: { note: string | null }) {
  if (!note) return null;
  return (
    <p className="coach-quote text-sm leading-snug text-[#d9dcd6]">
      <span className="lab mr-2 text-accent">Coach</span>
      {note}
    </p>
  );
}

export function DeloadCard() {
  return (
    <p className="coach-quote text-sm leading-snug text-text">
      <span className="lab mr-2 text-accent">Deload</span>
      Drop about 25%, keep the reps, stop 3 short of failure.
    </p>
  );
}

export function ExerciseHeading({
  ex,
  done,
  total,
  pager,
}: {
  ex: ExerciseCore;
  done?: boolean;
  /** Exercises in the session: the label reads "Exercise 2 of 8". */
  total?: number;
  /** Prev/next, at the end of the label row. */
  pager?: ReactNode;
}) {
  // `done` lets the set logger count sets: the server marks an exercise
  // 'completed' on its first set, which is not "done" at set 2 of 3.
  const isDone = done ?? ex.logStatus === 'completed';
  const status =
    ex.logStatus === 'skipped'
      ? { text: 'skipped', tone: 'text-muted' }
      : ex.logStatus === 'pain'
        ? { text: 'pain reported', tone: 'text-warn' }
        : ex.painReportedAndContinuing
          ? { text: 'pain reported · go carefully', tone: 'text-warn' }
          : isDone
            ? { text: 'done', tone: 'text-primary-hi' }
            : null;
  return (
    <>
      <div className="flex items-center gap-3">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
          <span className="lab">
            Exercise {ex.position}
            {total ? ` of ${total}` : ''}
          </span>
          {ex.prescriptionRaw && <span className="text-sm text-muted">{ex.prescriptionRaw}</span>}
          {status && <span className={`text-sm ${status.tone}`}>· {status.text}</span>}
        </p>
        {pager && <div className="ml-auto shrink-0">{pager}</div>}
      </div>
      <h1 className="serif mt-2 text-[38px] short:text-[32px] leading-[1.05]">{ex.name}</h1>
    </>
  );
}

/** "70 kg × 7 · 7 · 6", or per-set pairs when the weight changed. */
export function lastTimeText(prior: LoggedSet[], isCardio: boolean): string | null {
  if (prior.length === 0) return null;
  const f = (n: number | null) =>
    n == null ? '?' : Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
  const sets = [...prior].sort((a, b) => a.setNumber - b.setNumber);
  if (isCardio) return sets.map((s) => `${s.cardioMinutes ?? '?'} min`).join(' · ');
  const sameWeight = sets.every((s) => s.weight === sets[0].weight && s.unit === sets[0].unit);
  if (sameWeight && sets[0].weight != null) {
    return `${f(sets[0].weight)} ${sets[0].unit ?? 'kg'} × ${sets.map((s) => s.reps ?? '?').join(' · ')}`;
  }
  return sets.map((s) => `${f(s.weight)}×${s.reps ?? '?'}`).join(' · ');
}

export function LastTimeLine({
  prior,
  isCardio,
  trailing,
}: {
  prior: LoggedSet[];
  isCardio: boolean;
  /** A quiet action at the end of the line ("+ Note to self"); place it with ml-auto. */
  trailing?: ReactNode;
}) {
  const text = lastTimeText(prior, isCardio);
  if (!text && !trailing) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-2">
      {text && (
        <>
          <span className="lab">Last time</span>
          <span className="num text-sm font-medium text-bone">{text}</span>
        </>
      )}
      {trailing}
    </div>
  );
}

/**
 * A quiet text action (secondary to the one green button on screen). The
 * before: layer makes the hit area 44px tall without changing the look.
 */
export function QuietAction({
  children,
  onClick,
  tone = 'muted',
  className = '',
  ...rest
}: {
  children: ReactNode;
  onClick: () => void;
  tone?: 'muted' | 'danger';
  className?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'className' | 'children' | 'type'>) {
  return (
    <button
      {...rest}
      type="button"
      onClick={onClick}
      data-act="quiet"
      data-tone={tone}
      className={`pointer-events-auto relative py-1 text-sm transition-colors before:absolute before:-inset-x-2 before:-inset-y-2.5 ${
        tone === 'danger' ? 'text-danger/85 hover:text-danger' : 'text-muted hover:text-text'
      } ${className}`}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Shared modals
// ---------------------------------------------------------------------------

export type ModalAction = {
  label: string;
  tone: 'primary' | 'danger';
  onClick: (reason: string) => void;
};

type PainType = 'joint' | 'tendon' | 'muscle';

const PAIN_TYPE_OPTS: Array<{ value: PainType; label: string; hint: string }> = [
  { value: 'joint', label: 'Joint', hint: 'sharp, in a joint' },
  { value: 'tendon', label: 'Tendon', hint: 'localized to a tendon' },
  { value: 'muscle', label: 'Muscle', hint: 'diffuse, in the muscle' },
];

export function PainModal({
  title,
  subtitle,
  onContinue,
  onSkip,
  onCancel,
  submitting,
}: {
  title: string;
  subtitle?: string;
  onContinue: (reason: string, painType: PainType | null) => void;
  onSkip: (reason: string, painType: PainType | null) => void;
  onCancel: () => void;
  submitting: boolean;
}) {
  const [text, setText] = useState('');
  const [painType, setPainType] = useState<PainType | null>(null);
  return (
    <Sheet title={title} subtitle={subtitle} onClose={onCancel}>
      <div>
        <p className="text-[10px] uppercase tracking-[0.22em] text-faint mb-2">
          Type
        </p>
        <div className="grid grid-cols-3 gap-2">
          {PAIN_TYPE_OPTS.map((o) => {
            const active = painType === o.value;
            return (
              <button
                key={o.value}
                type="button"
                onClick={() => setPainType(active ? null : o.value)}
                aria-pressed={active}
                className={
                  'rounded-[var(--r-control)] border px-2 py-2 text-left transition-colors ' +
                  (active
                    ? 'border-primary bg-primary/15 text-primary-hi'
                    : 'border-border bg-bg hover:border-primary/40 text-text')
                }
              >
                <span className="block text-xs font-medium">{o.label}</span>
                <span className="block text-[10px] text-faint mt-0.5">{o.hint}</span>
              </button>
            );
          })}
        </div>
      </div>

      <TextareaField
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What does it feel like?"
        autoFocus
        rows={3}
        inputClassName="bg-bg"
      />
      <div className="space-y-2">
        <Button
          variant="primary"
          className="w-full"
          disabled={!text.trim() || submitting}
          onClick={() => onContinue(text.trim(), painType)}
        >
          Continue with exercise
        </Button>
        <Button
          variant="danger"
          className="w-full"
          disabled={!text.trim() || submitting}
          onClick={() => onSkip(text.trim(), painType)}
        >
          Skip exercise
        </Button>
        <Button variant="ghost" className="w-full" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Sheet>
  );
}

export function ReasonModal({
  title,
  subtitle,
  actions,
  onCancel,
  submitting,
}: {
  title: string;
  subtitle?: string;
  actions: ModalAction[];
  onCancel: () => void;
  submitting: boolean;
}) {
  const [text, setText] = useState('');
  return (
    <Sheet title={title} subtitle={subtitle} onClose={onCancel}>
      <TextareaField
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Reason"
        autoFocus
        rows={3}
        inputClassName="bg-bg"
      />
      <div className="space-y-2">
        {actions.map((a) => (
          <Button
            key={a.label}
            variant={a.tone === 'danger' ? 'danger' : 'primary'}
            className="w-full"
            disabled={!text.trim() || submitting}
            onClick={() => a.onClick(text.trim())}
          >
            {a.label}
          </Button>
        ))}
        <Button variant="ghost" className="w-full" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Sheet>
  );
}

/**
 * The single safe exit for a session. Replaces the old footer where
 * "Cancel workout" (destroys the session) sat 12px from "End workout"
 * (finishes early) as two tiny text buttons — and replaces the native
 * confirm() that guarded cancel. The sheet IS the confirmation.
 */
export function EndSessionSheet({
  canFinish,
  submitting,
  onFinish,
  onCancelWorkout,
  onClose,
}: {
  /** True once at least one set is logged — finishing needs data to save. */
  canFinish: boolean;
  submitting: boolean;
  onFinish: () => void;
  onCancelWorkout: () => void;
  onClose: () => void;
}) {
  return (
    <Sheet
      title="End this session?"
      subtitle={
        canFinish
          ? 'Ending saves everything you logged. Cancelling deletes this session.'
          : 'Nothing is logged yet. Cancelling deletes this session.'
      }
      onClose={onClose}
    >
      <div className="space-y-2">
        {canFinish && (
          <Button
            variant="primary"
            className="w-full"
            disabled={submitting}
            onClick={onFinish}
          >
            End workout &amp; save
          </Button>
        )}
        <Button
          variant="dangerGhost"
          className="w-full"
          disabled={submitting}
          onClick={onCancelWorkout}
        >
          Cancel workout — nothing saved
        </Button>
        <Button variant="ghost" className="w-full" onClick={onClose}>
          Keep training
        </Button>
      </div>
    </Sheet>
  );
}
