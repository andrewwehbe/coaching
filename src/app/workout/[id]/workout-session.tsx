'use client';

import { useEffect, useRef, useState, useId, type ReactNode } from 'react';

import type { Cue } from '@/lib/cue';
import { priorSetFor } from '@/lib/last-session';
import { SelfNoteCard } from './self-note-card';
import { RestTimer } from '@/components/rest-timer';
import { Button, TextareaField, toast } from '@/components/ui';
import { cancelHeld, enqueueAndSend, enqueueHeld, sendHeld, type HeldWrite } from '@/lib/offline-queue';
import { MAX_VIDEO_BYTES } from '@/lib/config';
import { applyClosed, readClosed, rememberClosed } from '@/lib/closed-exercises';
import { toggleWeightSign } from '@/lib/weight';
import { UNDO_WINDOW_MS, voiceLoggingEnabled } from '@/lib/voice/config';
import {
  applyBodiesToState,
  draftToSetBodies,
  revertVoiceBodies,
  toFinalSets,
  type SetBody,
} from '@/lib/voice/payload';
import {
  isExerciseFinished,
  nextOpenIdx,
  nextSetNumber,
  routeAfterLog,
  supersetPartnerIdx,
  voiceRouteFrom,
} from '@/lib/workout-flow';
import type { DraftPain, DraftSkip, VoiceDraft } from '@/lib/voice/types';
import { PrOverlay } from './pr-overlay';
import { VoiceLogger, type VoiceRecord } from './voice/voice-logger';
import {
  CoachNoteCard,
  DeloadCard,
  DoneScreen,
  EndSessionSheet,
  ExerciseHeading,
  ExercisePager,
  LastTimeLine,
  NoExercisesScreen,
  PainModal,
  QuietAction,
  ReasonModal,
  SessionChrome,
  useOfflineSync,
  useWorkoutLifecycle,
  type LoggedSet,
  type ModalState,
  type ExerciseCore,
  num,
} from './shared';

export type { LoggedSet };

export type ExerciseState = ExerciseCore & {
  cue: Cue;
  /** Last session's sets (the last completed session of this movement). */
  priorSets: LoggedSet[];
  /** Closed by the client this session ("Done with this exercise"). */
  closed?: boolean;
};

/**
 * Per-exercise form draft. Keyed by exercise id so flipping Prev/Next to
 * review another exercise no longer wipes a half-typed entry — the old
 * version kept ONE set of form states and reset them on every navigation.
 */
type Draft = {
  weight: string;
  unit: 'kg' | 'lb';
  reps: string;
  rir: string;
  notes: string;
  cardioMin: string;
  videoUrl: string | null;
  videoError: string | null;
  editingSetNumber: number | null;
};

function emptyDraft(unit: 'kg' | 'lb'): Draft {
  return {
    weight: '',
    unit,
    reps: '',
    rir: '',
    notes: '',
    cardioMin: '',
    videoUrl: null,
    videoError: null,
    editingSetNumber: null,
  };
}

/**
 * Superset header: both lifts side by side with the active one lit, plus the
 * round counter. A superset is one set of each then rest, so "round" is the
 * number that matters, not each exercise's own set count.
 */
function SupersetPanel({
  a,
  b,
  activeId,
}: {
  a: ExerciseState;
  b: ExerciseState;
  activeId: string;
}) {
  const rounds = Math.max(a.prescribedSets ?? 0, b.prescribedSets ?? 0);
  const round = Math.min(a.sets.length, b.sets.length) + 1;
  return (
    <section
      aria-label="Superset"
      className="mt-4 flex items-stretch overflow-hidden rounded-[14px] border border-accent/40 bg-accent/[0.06]"
    >
      {/* One band: the round on the left, the two lifts beside it. */}
      <div className="flex shrink-0 flex-col justify-center gap-0.5 border-r border-accent/25 px-3">
        <span className="text-[10px] uppercase tracking-[0.2em] text-accent font-medium">Superset</span>
        <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-accent tabular-nums">
          Round {Math.min(round, rounds || round)}
          {rounds > 0 ? `/${rounds}` : ''}
        </span>
      </div>
      {[a, b].map((ex, i) => {
        const active = ex.id === activeId;
        return (
          <div
            key={ex.id}
            className={`min-w-0 flex-1 px-3 py-2 ${i > 0 ? 'border-l border-accent/25' : ''} ${active ? 'bg-accent/10' : ''}`}
            aria-current={active ? 'step' : undefined}
          >
            <p className={`truncate text-xs font-medium leading-snug ${active ? 'text-text' : 'text-muted'}`}>
              {ex.name}
            </p>
            <p className="mt-0.5 font-mono text-[10px] tabular-nums text-faint">
              {ex.sets.length}
              {ex.prescribedSets != null ? `/${ex.prescribedSets}` : ''} sets
              {active ? ' · now' : ''}
            </p>
          </div>
        );
      })}
    </section>
  );
}

export function WorkoutSession({
  workoutId,
  dayLabel,
  completed,
  isDeload,
  logMode,
  exercises,
}: {
  workoutId: string;
  dayLabel: string;
  completed: boolean;
  isDeload?: boolean;
  /**
   * 'sets' = log every set (default). 'best' = one entry per exercise,
   * treated as the session's best set; submitting marks the exercise
   * complete and advances. Set by clients.log_mode.
   */
  logMode?: 'sets' | 'best';
  exercises: ExerciseState[];
}) {
  const bestMode = logMode === 'best';
  // "Done" is counted (logged sets vs planned sets), never read from the
  // server status alone: the set route marks an exercise 'completed' on its
  // FIRST set. See lib/workout-flow.ts.
  const finished = (e: ExerciseState) => isExerciseFinished(e, bestMode);
  const isOpen = (e: ExerciseState) => !finished(e);

  const [state, setState] = useState(exercises);
  const [resting, setResting] = useState(false);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [prMessage, setPrMessage] = useState<string | null>(null);
  const { online, pending, refreshPending } = useOfflineSync();

  // Track the visible exercise as state so the client can jump around with
  // Prev/Next. Starts at the first unfinished one (a refresh mid-exercise
  // lands back on it). After they log a final set / skip / pain / "done",
  // we auto-advance to the next unfinished one.
  const [currentIdx, setCurrentIdx] = useState(() => {
    const i = exercises.findIndex((e) => !isExerciseFinished(e, bestMode));
    return i >= 0 ? i : 0;
  });
  // "Done with this exercise" lives on the phone (nothing on the server
  // says it): merge it back after a reload, so a closed exercise stays done,
  // the progress count holds, and the done screen can still come.
  useEffect(() => {
    const closed = readClosed(workoutId);
    if (closed.size === 0) return;
    const done = (e: ExerciseState) => isExerciseFinished(e, bestMode);
    setState((prev) => {
      const next = applyClosed(prev, closed);
      if (next !== prev) {
        setCurrentIdx((idx) => (next[idx] && done(next[idx]) ? nextOpenIdx(next, idx, done) : idx));
      }
      return next;
    });
  }, [workoutId, bestMode]);

  const current = state[currentIdx] ?? null;
  const completedCount = state.filter(finished).length;
  const allDone = state.length > 0 && completedCount === state.length;
  // Read by timers that outlive a render (the voice undo window).
  const currentIdxRef = useRef(currentIdx);
  useEffect(() => {
    currentIdxRef.current = currentIdx;
  }, [currentIdx]);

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
    isOpen,
  });

  // ---- Per-exercise drafts ----
  // The unit choice sticks across exercises (lb clients set it once), but an
  // exercise with history starts in the unit it was logged in, so the
  // suggested numbers and the lit unit always agree.
  const lastUnitRef = useRef<'kg' | 'lb'>('kg');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const startUnit = (exerciseId: string): 'kg' | 'lb' =>
    historyUnit(state.find((e) => e.id === exerciseId) ?? null) ?? lastUnitRef.current;
  const draft: Draft = current
    ? drafts[current.id] ?? emptyDraft(startUnit(current.id))
    : emptyDraft('kg');

  function patchDraft(exerciseId: string, patch: Partial<Draft>) {
    if (patch.unit) lastUnitRef.current = patch.unit;
    const base = emptyDraft(startUnit(exerciseId));
    setDrafts((prev) => ({
      ...prev,
      [exerciseId]: {
        ...(prev[exerciseId] ?? base),
        ...patch,
      },
    }));
  }

  function clearDraft(exerciseId: string) {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[exerciseId];
      return next;
    });
  }

  // Video upload transfer state is global (one upload at a time); the
  // resulting path lands in the owning exercise's draft.
  const [videoBusy, setVideoBusy] = useState(false);
  const [videoProgress, setVideoProgress] = useState(0);

  // The submit is optimistic (no network wait), so the button never
  // disables long enough to absorb an accidental double-tap. Debounce here.
  const lastSubmitAtRef = useRef(0);

  function loadSetForEdit(s: LoggedSet) {
    if (!current) return;
    patchDraft(current.id, {
      editingSetNumber: s.setNumber,
      unit: s.unit === 'lb' || s.unit === 'kg' ? s.unit : draft.unit,
      weight: s.weight != null ? String(s.weight) : '',
      reps: s.reps != null ? String(s.reps) : '',
      rir: s.rir != null ? String(s.rir) : '',
      notes: s.notes ?? '',
      cardioMin: s.cardioMinutes != null ? String(s.cardioMinutes) : '',
      videoUrl: s.videoUrl ?? null,
      videoError: null,
    });
  }

  // In best mode the form always represents "the best set" — set_number is
  // pinned to 1 so a re-submit upserts the same row, and submitting always
  // counts as the final set so the exercise advances. Otherwise the next set
  // is the highest logged set number + 1 (never sets.length + 1: a voice
  // "set 3" with no sets 1-2 would then be overwritten by the next set).
  const setNumber = bestMode
    ? 1
    : draft.editingSetNumber ?? nextSetNumber(current?.sets ?? []);
  // Counted like everywhere else: this set brings the logged count to plan.
  const isLastPrescribed = bestMode
    ? true
    : !draft.editingSetNumber &&
      current?.prescribedSets != null &&
      current.sets.length + 1 >= current.prescribedSets;

  // Faint suggestions in the empty fields, and what an empty-field "Log"
  // tap logs (the button spells the numbers out first).
  const suggestion = current && !current.isCardio ? suggestFor(current, setNumber, draft.unit, bestMode) : null;

  /** The numbers a Log tap would save now: typed, else the suggestion. */
  function formNumbers(): { weight: number | null; reps: number | null; fromSuggestion: boolean } {
    if (draft.editingSetNumber != null || !suggestion) {
      const w = num(draft.weight);
      const r = num(draft.reps);
      return { weight: w, reps: r != null ? Math.round(r) : null, fromSuggestion: false };
    }
    const typedW = draft.weight.trim() !== '';
    const typedR = draft.reps.trim() !== '';
    const w = typedW ? num(draft.weight) : suggestion.weight;
    const r = typedR ? num(draft.reps) : suggestion.reps;
    return {
      weight: w,
      reps: r != null ? Math.round(r) : null,
      fromSuggestion: !typedW || !typedR,
    };
  }

  /**
   * Optimistic: the set list, rest timer, and advance all react instantly;
   * the network write (a single log_set RPC server-side) settles in the
   * background. On a hard failure (4xx — offline/5xx auto-queue as 202)
   * everything rolls back: the set list, the position, and the typed
   * draft, surfaced as a toast so nothing is silently lost.
   */
  function submitSet(opts?: { useLast?: boolean }) {
    if (!current) return;
    const now = Date.now();
    if (now - lastSubmitAtRef.current < 400) return;

    const useLast = opts?.useLast === true;
    const lastSet = useLast && current.sets.length > 0
      ? [...current.sets].sort((a, b) => a.setNumber - b.setNumber)[current.sets.length - 1]
      : null;
    if (useLast && (!lastSet || lastSet.weight == null || lastSet.reps == null)) return;
    const typed = useLast || current.isCardio ? null : formNumbers();
    if (typed && (typed.weight == null || typed.reps == null)) return;
    if (current.isCardio && num(draft.cardioMin) == null) return;
    lastSubmitAtRef.current = now;
    manualSeqRef.current++;

    // "Same as previous" always appends a new set, never edits.
    const effectiveSetNumber = useLast ? nextSetNumber(current.sets) : setNumber;
    const effectiveIsLast = useLast
      ? current.prescribedSets != null && current.sets.length + 1 >= current.prescribedSets
      : isLastPrescribed;

    const body: Record<string, unknown> = {
      exerciseId: current.id,
      setNumber: effectiveSetNumber,
    };
    if (current.isCardio) {
      body.cardioMinutes = draft.cardioMin ? Number(draft.cardioMin) : null;
    } else if (useLast && lastSet) {
      body.weight = lastSet.weight;
      body.unit = lastSet.unit ?? draft.unit;
      body.reps = lastSet.reps;
      body.rir = null;
    } else if (typed) {
      // num() normalizes a comma decimal separator (Arabic/European
      // keyboards) so "72,5" is not NaN.
      body.weight = typed.weight;
      body.unit = draft.unit;
      body.reps = typed.reps;
      body.rir = draft.rir ? Number(draft.rir) : null;
    }
    if (!useLast && draft.notes) body.notes = draft.notes;
    // videoUrl actually holds the bucket-relative storage path; server expects videoPath.
    if (!useLast && draft.videoUrl) body.videoPath = draft.videoUrl;

    // Rollback snapshot — the exercise entry, position, and typed draft.
    const prevExercise = current;
    const prevIdx = currentIdx;
    const draftSnapshot = draft;
    const wasEditing = !useLast && draft.editingSetNumber != null;

    // ---- Optimistic apply ----
    const newSet: LoggedSet = {
      setNumber: effectiveSetNumber,
      weight: (body.weight as number | null | undefined) ?? null,
      unit: (body.unit as 'kg' | 'lb' | undefined) ?? null,
      reps: (body.reps as number | null | undefined) ?? null,
      rir: (body.rir as number | null | undefined) ?? null,
      cardioMinutes: (body.cardioMinutes as number | null | undefined) ?? null,
      videoUrl: (body.videoPath as string | null) ?? null,
      notes: (body.notes as string | null) ?? null,
    };
    const next = state.map((e) => {
      if (e.id !== current.id) return e;
      const exists = e.sets.some((s) => s.setNumber === effectiveSetNumber);
      const sets = exists
        ? e.sets.map((s) => (s.setNumber === effectiveSetNumber ? newSet : s))
        : [...e.sets, newSet];
      return {
        ...e,
        sets,
        logStatus: (effectiveIsLast ? 'completed' : e.logStatus) as ExerciseState['logStatus'],
      };
    });
    setState((prev) => prev.map((e) => (e.id === current.id ? next[prevIdx] : e)));
    clearDraft(current.id);
    // An edit stays put with no rest. A new set follows the shared route:
    // superset hand-off (no rest), rest between rounds or sets, or the next
    // exercise once this one is done (no rest before a new exercise).
    if (wasEditing) {
      setResting(false);
    } else {
      const route = routeAfterLog(next, prevIdx, effectiveIsLast, finished);
      setCurrentIdx(route.idx);
      setResting(route.rest);
    }

    // ---- Background settle ----
    void (async () => {
      const rollback = (message: string) => {
        setState((prev) =>
          prev.map((e) => (e.id === prevExercise.id ? prevExercise : e)),
        );
        setCurrentIdx(prevIdx);
        setResting(false);
        setDrafts((prev) => ({ ...prev, [prevExercise.id]: draftSnapshot }));
        toast(message, 'danger');
      };
      try {
        const res = await enqueueAndSend(`/api/client/workout/${workoutId}/set`, body);
        if (!res.ok && res.status !== 202) {
          const err = await res.json().catch(() => ({}));
          rollback(
            (err.error ?? "Couldn't save the set") +
              ' — nothing was logged. Your numbers are back in the form.',
          );
          return;
        }
        // 202 = queued offline; PR data only comes from a real response.
        if (res.status !== 202) {
          const data = await res.json().catch(() => null);
          if (data?.pr?.message) setPrMessage(data.pr.message);
        }
      } catch {
        rollback("Couldn't save the set — nothing was logged. Try again.");
      }
    })();
  }

  function addExtraSet() {
    if (!current) return;
    // Just clear "isLastPrescribed" by allowing another submit cycle.
    // We do this by NOT marking the exercise complete and letting the user
    // submit another set above the prescribed count.
    clearDraft(current.id);
  }

  function moveToNextExercise() {
    if (!current) return;
    // Manual "I'm done with this exercise" — same effect as auto-advance.
    // `closed` keeps it done although fewer sets than planned are logged,
    // and is remembered on the phone so a reload keeps it closed.
    rememberClosed(workoutId, current.id);
    setState((prev) => {
      const next = prev.map((e) =>
        e.id === current.id ? { ...e, logStatus: 'completed' as const, closed: true } : e
      );
      setCurrentIdx((idx) => nextOpenIdx(next, idx, finished));
      return next;
    });
    clearDraft(current.id);
  }

  // ---- Voice logging ----
  // A confirmed voice draft is applied optimistically like a manual save.
  // Its writes are persisted to the offline queue (IndexedDB) right away but
  // HELD for UNDO_WINDOW_MS, so "Undo" is a true undo (there is no
  // delete-set endpoint) and closing the app inside the window loses
  // nothing: the next open sends them. Leaving the page sends at once.
  const voiceOn = voiceLoggingEnabled() && !bestMode;
  const [undoLabel, setUndoLabel] = useState<string | null>(null);
  const pendingVoiceRef = useRef<{ send: () => void; revert: () => void } | null>(null);
  const inflightVoiceRef = useRef<Promise<void> | null>(null);
  /** Bumped by every manual set, so a voice undo window knows one happened. */
  const manualSeqRef = useRef(0);

  /** Finishing must not race queued voice sets: send them, then finish. */
  async function finishWorkout() {
    pendingVoiceRef.current?.send();
    await inflightVoiceRef.current?.catch(() => {});
    await completeWorkout();
  }

  useEffect(() => {
    const flush = () => pendingVoiceRef.current?.send();
    const onVis = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVis);
      flush();
    };
  }, []);

  type VoiceWrites = { sets: HeldWrite[]; skips: HeldWrite[]; pains: HeldWrite[]; logged: HeldWrite };

  /**
   * Sends a voice log's held writes in order. A set that fails for good
   * (4xx) is rolled back on screen, but the rest still goes out: skips and
   * pain reports are never dropped because a set failed, and the toast
   * names exactly what did not save.
   */
  async function sendVoice(
    writes: VoiceWrites,
    bodies: SetBody[],
    skips: DraftSkip[],
    pains: DraftPain[],
    prevState: ExerciseState[],
    record: VoiceRecord,
    draft: VoiceDraft,
  ) {
    const nameOf = (id: string) => prevState.find((e) => e.id === id)?.name ?? 'an exercise';
    const failedSets: Array<{ body: SetBody; error: string | null }> = [];
    const failedOther: string[] = [];
    const ok = (res: Response) => res.ok || res.status === 202;
    const errorOf = async (res: Response) =>
      ((await res.json().catch(() => ({}))) as { error?: string }).error ?? null;

    let pr: string | null = null;
    for (let i = 0; i < bodies.length; i++) {
      try {
        const res = await sendHeld(writes.sets[i]);
        if (!ok(res)) {
          failedSets.push({ body: bodies[i], error: await errorOf(res) });
        } else if (res.status !== 202) {
          const data = await res.json().catch(() => null);
          if (data?.pr?.message) pr = data.pr.message;
        }
      } catch {
        failedSets.push({ body: bodies[i], error: null });
      }
    }
    if (pr) setPrMessage(pr);
    for (let i = 0; i < skips.length; i++) {
      try {
        if (!ok(await sendHeld(writes.skips[i]))) failedOther.push(`the skip of ${nameOf(skips[i].exerciseId)}`);
      } catch {
        failedOther.push(`the skip of ${nameOf(skips[i].exerciseId)}`);
      }
    }
    for (let i = 0; i < pains.length; i++) {
      try {
        if (!ok(await sendHeld(writes.pains[i]))) failedOther.push(`the pain report on ${nameOf(pains[i].exerciseId)}`);
      } catch {
        failedOther.push(`the pain report on ${nameOf(pains[i].exerciseId)}`);
      }
    }

    // Bookkeeping + the coach's one summary push (voice/logged route), last,
    // through the same queue. If a set failed, it must say what really saved.
    if (failedSets.length === 0) {
      void sendHeld(writes.logged).catch(() => {});
    } else {
      const failed = new Set(failedSets.map((f) => f.body));
      void cancelHeld([writes.logged]).then(() =>
        enqueueAndSend('/api/client/voice/logged', {
          workoutId,
          ids: record.ids,
          offline: record.offline,
          final: { sets: toFinalSets(bodies.filter((b) => !failed.has(b)), draft), skips, pains },
        }).catch(() => {}),
      );
    }

    if (failedSets.length === 0 && failedOther.length === 0) return;
    if (failedSets.length) {
      const failedBodies = failedSets.map((f) => f.body);
      setState((prev) => revertVoiceBodies(prev, prevState, failedBodies));
    }
    const lines: string[] = [];
    if (failedSets.length) {
      const which = failedSets.map((f) => `${nameOf(f.body.exerciseId)} set ${f.body.setNumber}`).join(', ');
      const why = failedSets.find((f) => f.error)?.error;
      lines.push(`Couldn't save ${which}${why ? ` (${why})` : ''}.`);
    }
    if (failedOther.length) {
      lines.push(`Couldn't send ${failedOther.join(' or ')}: use the Skip or Report pain button.`);
    } else if (skips.length || pains.length) {
      lines.push(
        `Your ${[skips.length ? 'skip' : '', pains.length ? 'pain report' : ''].filter(Boolean).join(' and ')} went through.`,
      );
    }
    toast(lines.join(' '), 'danger');
  }

  function commitVoiceDraft(d: VoiceDraft, record: VoiceRecord) {
    if (!current) return;
    pendingVoiceRef.current?.send(); // an earlier commit goes out first
    const { bodies } = draftToSetBodies(
      d,
      state.map((e) => ({ id: e.id, isCardio: e.isCardio, sets: e.sets })),
    );
    const skips = d.skips;
    const pains = d.pains;
    if (bodies.length === 0 && skips.length === 0 && pains.length === 0) return;

    const prevState = state;
    const prevIdx = currentIdx;
    const skipIds = skips.map((s) => s.exerciseId);
    const painIds = [...new Set(pains.map((p) => p.exerciseId))];

    // Same optimistic state change a manual save makes.
    const next = applyBodiesToState(state, bodies, skipIds).map((e) =>
      painIds.includes(e.id) ? { ...e, painReportedAndContinuing: true } : e,
    );
    setState(next);

    // Where to go next, decided like a manual save: count the sets (never
    // trust a 'completed' status from the server, it comes with set 1), hand
    // a superset over to its partner, rest only between sets and rounds.
    // A superset log can fill both halves at once ("pulldown 60 for 10, row
    // 50 for 12"): route from the half that is furthest ahead.
    const cur = next[currentIdx];
    const addedIdx = new Set<number>();
    state.forEach((e, i) => {
      if (bodies.some((b) => b.exerciseId === e.id && !e.sets.some((s) => s.setNumber === b.setNumber))) {
        addedIdx.add(i);
      }
    });
    const from = voiceRouteFrom(next, currentIdx, addedIdx);
    let idxAfter = currentIdx;
    let wantRest = false;
    if (cur && cur.logStatus === 'skipped') {
      idxAfter = nextOpenIdx(next, currentIdx, finished);
    } else if (cur && from != null) {
      const ex = next[from];
      const fromDone = ex.prescribedSets != null && ex.sets.length >= ex.prescribedSets;
      const route = routeAfterLog(next, from, fromDone, finished);
      idxAfter = route.idx;
      wantRest = route.rest;
    }
    setCurrentIdx(idxAfter);
    clearDraft(current.id);

    const parts: string[] = [];
    if (bodies.length) parts.push(`Logged ${bodies.length} set${bodies.length === 1 ? '' : 's'}`);
    if (skips.length) parts.push(`skipped ${skips.length}`);
    if (pains.length) parts.push('pain noted');
    const label = parts.join(', ');

    // Persist every write now, held until the undo window ends.
    const holdUntil = Date.now() + UNDO_WINDOW_MS;
    const base = `/api/client/workout/${workoutId}`;
    const writesReady: Promise<VoiceWrites> = (async () => {
      const sets: HeldWrite[] = [];
      for (const b of bodies) sets.push(await enqueueHeld(`${base}/set`, { ...b, source: 'voice' }, holdUntil));
      const skipW: HeldWrite[] = [];
      for (const s of skips) {
        skipW.push(
          await enqueueHeld(`${base}/skip`, { exerciseId: s.exerciseId, reason: s.reason, source: 'voice' }, holdUntil),
        );
      }
      const painW: HeldWrite[] = [];
      for (const p of pains) {
        painW.push(
          await enqueueHeld(
            `${base}/pain`,
            {
              exerciseId: p.exerciseId,
              reason: (p.setNumber ? `Set ${p.setNumber}: ${p.note}` : p.note).slice(0, 2000),
              pain_type: null,
              proceed: true,
              source: 'voice',
            },
            holdUntil,
          ),
        );
      }
      const logged = await enqueueHeld(
        '/api/client/voice/logged',
        { workoutId, ids: record.ids, offline: record.offline, final: { sets: toFinalSets(bodies, d), skips, pains } },
        holdUntil,
      );
      return { sets, skips: skipW, pains: painW, logged };
    })();

    const manualSeqAtCommit = manualSeqRef.current;
    let settled = false;
    const finish = () => {
      settled = true;
      window.clearTimeout(timer);
      pendingVoiceRef.current = null;
      setUndoLabel(null);
    };
    const send = () => {
      if (settled) return;
      finish();
      const run = writesReady.then((w) => sendVoice(w, bodies, skips, pains, prevState, record, d));
      inflightVoiceRef.current = run;
      void run.finally(() => {
        if (inflightVoiceRef.current === run) inflightVoiceRef.current = null;
        // "Syncing N pending sets" must not outlive the send.
        refreshPending();
      });
    };
    // Undo takes back only the voice sets, skips and pain flags: a set the
    // client logged by hand during the window stays where it is.
    const revert = () => {
      if (settled) return;
      finish();
      void writesReady.then((w) => cancelHeld([...w.sets, ...w.skips, ...w.pains, w.logged]));
      setState((prev) => revertVoiceBodies(prev, prevState, bodies, skipIds, painIds));
      setCurrentIdx((idx) => (idx === idxAfter ? prevIdx : idx));
    };
    // The rest timer starts when the undo window closes, so it never
    // covers the Undo bar. A manual set in the meantime runs its own.
    const timer = window.setTimeout(() => {
      send();
      if (wantRest && manualSeqRef.current === manualSeqAtCommit && currentIdxRef.current === idxAfter) {
        setResting(true);
      }
    }, UNDO_WINDOW_MS);
    pendingVoiceRef.current = { send, revert };
    // When this finished the whole workout, send now: the done screen
    // takes over and there is nothing left to undo into.
    if (next.every(finished)) send();
    else setUndoLabel(label.charAt(0).toUpperCase() + label.slice(1));
  }

  async function uploadVideo(file: File) {
    if (!current) return;
    const exerciseId = current.id;
    setVideoBusy(true);
    setVideoProgress(0);
    patchDraft(exerciseId, { videoError: null });
    try {
      if (file.size > MAX_VIDEO_BYTES) {
        patchDraft(exerciseId, {
          videoError: `Max ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024))} MB.`,
        });
        return;
      }
      const presign = await fetch('/api/client/upload-url', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          size: file.size,
          contentType: file.type || 'video/mp4',
          workoutId,
        }),
      });
      if (!presign.ok) {
        const e = await presign.json().catch(() => ({}));
        patchDraft(exerciseId, { videoError: e.error ?? 'Upload prep failed' });
        return;
      }
      const { uploadUrl, path } = await presign.json();

      // XHR instead of fetch so we can show real upload progress — without
      // it, slow phone uploads look indistinguishable from a hung request.
      const ok = await new Promise<boolean>((resolveP) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl);
        xhr.setRequestHeader('content-type', file.type || 'video/mp4');
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            setVideoProgress(Math.round((e.loaded / e.total) * 100));
          }
        };
        xhr.onload = () => resolveP(xhr.status >= 200 && xhr.status < 300);
        xhr.onerror = () => resolveP(false);
        xhr.ontimeout = () => resolveP(false);
        xhr.timeout = 5 * 60 * 1000; // 5 minutes hard cap
        xhr.send(file);
      });

      if (!ok) {
        patchDraft(exerciseId, {
          videoError: 'Upload failed. Check signal and try again.',
        });
        return;
      }
      patchDraft(exerciseId, { videoUrl: path });
    } finally {
      setVideoBusy(false);
    }
  }

  const noSetsLogged = state.every((e) => e.sets.length === 0);

  if (doneNow || allDone) {
    return (
      <DoneScreen
        completedCount={completedCount}
        total={state.length}
        showFinish={!doneNow}
        submitting={submitting}
        onFinish={finishWorkout}
      />
    );
  }

  if (!current) {
    return <NoExercisesScreen />;
  }

  const isFirstSetOverall = state.every((e) => e.sets.length === 0);

  // Ordered pair (by position) so the panel doesn't flip left/right as the
  // active half changes.
  const pairIdx = supersetPartnerIdx(state, currentIdx);
  const supersetPair: [ExerciseState, ExerciseState] | null =
    pairIdx == null
      ? null
      : pairIdx < currentIdx
        ? [state[pairIdx], current]
        : [current, state[pairIdx]];

  const sortedSets = [...current.sets].sort((a, b) => a.setNumber - b.setNumber);
  const chip = cueChip(current.cue);
  const editing = draft.editingSetNumber != null;
  const nums = current.isCardio ? null : formNumbers();
  const canLog = current.isCardio
    ? num(draft.cardioMin) != null
    : nums != null && nums.weight != null && nums.reps != null;
  const logAction = bestMode
    ? editing
      ? 'Save best set'
      : 'Log best set'
    : editing
      ? `Save set ${setNumber}`
      : isLastPrescribed
        ? 'Log final set'
        : 'Log set';
  // Empty fields with a suggestion: the button names the numbers it will
  // log, so it reads as ready (never as a greyed-out button next to faint
  // numbers). Nothing to suggest and nothing typed: it says what it needs.
  const logLabel = !canLog
    ? current.isCardio
      ? 'Type the minutes'
      : 'Type weight and reps'
    : nums?.fromSuggestion
      ? `${logAction} · ${fmtW(nums.weight)} ${draft.unit} × ${nums.reps}`
      : logAction;

  // "Same as last" only shows when it would log something other than what
  // the green button already says (typed numbers, or a different
  // suggestion): otherwise it is the same set, spelled out twice.
  const lastLogged = sortedSets[sortedSets.length - 1] ?? null;
  const sameAsPrev =
    !bestMode &&
    !current.isCardio &&
    !editing &&
    lastLogged != null &&
    lastLogged.weight != null &&
    lastLogged.reps != null &&
    !(
      nums?.fromSuggestion &&
      draft.weight.trim() === '' &&
      draft.reps.trim() === '' &&
      nums.weight === lastLogged.weight &&
      nums.reps === lastLogged.reps &&
      (lastLogged.unit ?? draft.unit) === draft.unit
    )
      ? lastLogged
      : null;

  const painAction = (
    <QuietAction tone="danger" onClick={() => setModal({ kind: 'pain', exerciseId: current.id, name: current.name })}>
      Report pain
    </QuietAction>
  );
  const skipAction = (
    <QuietAction onClick={() => setModal({ kind: 'skip', exerciseId: current.id, name: current.name })}>
      Skip exercise
    </QuietAction>
  );
  const exerciseAction =
    !bestMode && isLastPrescribed ? (
      <QuietAction onClick={addExtraSet}>Add an extra set</QuietAction>
    ) : !bestMode && current.sets.length > 0 && !isLastPrescribed ? (
      <QuietAction onClick={moveToNextExercise}>Done with this exercise</QuietAction>
    ) : null;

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
    <main
      className={`flex flex-1 flex-col px-6 pt-2 max-w-md w-full mx-auto ${voiceOn ? 'pb-24 short:pb-16' : 'pb-6'}`}
    >
      <SessionChrome
        dayLabel={dayLabel}
        completedCount={completedCount}
        total={state.length}
        onEnd={() => setModal({ kind: 'end' })}
        online={online}
        pending={pending}
      />

      {supersetPair && (
        <SupersetPanel a={supersetPair[0]} b={supersetPair[1]} activeId={current.id} />
      )}

      <div className="mt-5 short:mt-3">
        <ExerciseHeading
          ex={current}
          done={finished(current)}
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
        {/* "+ Note to self" rides on the last-time line: the note, once
            written, shows in this block too. */}
        <LastTimeLine
          prior={current.priorSets}
          isCardio={current.isCardio}
          trailing={current.selfNote ? null : selfNote}
        />
        {/* Read before the set, so it sits with the exercise, not under the logger. */}
        <CoachNoteCard note={current.coachNote} />
        {current.selfNote && selfNote}
        {isDeload && <DeloadCard />}
        {/* Warm-ups are not logged (no warm-up set type: set 1 is the
            first working set), so the card says so and never contradicts
            the Log button's working numbers. */}
        {isFirstSetOverall && (
          <p className="coach-quote border-warn/60! text-sm leading-snug text-text">
            <span className="lab mr-2 text-warn">Warm up</span>
            One light set first, don&apos;t log it.
          </p>
        )}
      </div>

      <section className="glass mt-4 px-5 pt-4 pb-2 short:mt-3 short:pt-3" aria-label="Log a set">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="lab text-text">
            {bestMode
              ? draft.editingSetNumber != null
                ? 'Edit best set'
                : 'Best set'
              : draft.editingSetNumber != null
                ? `Edit set ${setNumber}`
                : current.prescribedSets
                  ? `Set ${setNumber} of ${current.prescribedSets}`
                  : `Set ${setNumber}`}
          </h2>
          {draft.editingSetNumber != null ? (
            <QuietAction onClick={() => clearDraft(current.id)}>Cancel edit</QuietAction>
          ) : (
            chip && <span className={`chip ${chip.tone === 'sky' ? 'chip-sky' : ''}`}>{chip.text}</span>
          )}
        </div>

        {current.isCardio ? (
          <BigMinutes
            value={draft.cardioMin}
            cardioType={current.cardioType}
            onChange={(v) => patchDraft(current.id, { cardioMin: v })}
          />
        ) : (
          <BigNumbers
            draft={draft}
            suggestWeight={suggestion?.weight ?? null}
            suggestReps={suggestion?.reps ?? null}
            onPatch={(patch) => patchDraft(current.id, patch)}
          />
        )}

        <button
          type="button"
          className="btn-glow mt-4 w-full short:mt-3"
          onClick={() => submitSet()}
          disabled={!canLog}
        >
          {logLabel}
        </button>

        <MoreFields
          draft={draft}
          isCardio={current.isCardio}
          onPatch={(patch) => patchDraft(current.id, patch)}
          leading={
            sameAsPrev ? (
              <QuietAction onClick={() => submitSet({ useLast: true })}>
                Same as last ({fmtW(sameAsPrev.weight)} {sameAsPrev.unit ?? ''} × {sameAsPrev.reps})
              </QuietAction>
            ) : (
              exerciseAction
            )
          }
          video={
            <VideoUpload
              videoUrl={draft.videoUrl}
              busy={videoBusy}
              progress={videoProgress}
              error={draft.videoError}
              onPick={uploadVideo}
              onClear={() => patchDraft(current.id, { videoUrl: null })}
            />
          }
        />
      </section>

      {sortedSets.length > 0 && (
        <ul className="mt-1" aria-label={bestMode ? 'Best set' : 'Logged sets'}>
          {sortedSets.map((s) => {
            const isEditingThis = draft.editingSetNumber === s.setNumber;
            const delta = deltaVsLast(s, current.priorSets, { prescribedSets: current.prescribedSets, bestMode });
            return (
              <li key={s.setNumber}>
                <button
                  type="button"
                  onClick={() => (isEditingThis ? clearDraft(current.id) : loadSetForEdit(s))}
                  // 44px tall; 40px on short phones, where the before: layer
                  // keeps the hit area at 44px.
                  className={`relative flex min-h-11 w-full items-center gap-3 rounded-[14px] px-2 text-left transition-colors short:min-h-10 before:absolute before:inset-x-0 before:-inset-y-0.5 ${
                    isEditingThis ? 'bg-primary/10' : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <span className="check-dot">
                    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
                    </svg>
                  </span>
                  <span className="lab w-12 shrink-0 text-text">{bestMode ? 'Best' : `Set ${s.setNumber}`}</span>
                  <span className="num text-[15px] font-medium">{describeLogged(s, current.isCardio)}</span>
                  <span className="ml-auto flex items-center gap-2">
                    {delta && <span className="chip">{delta}</span>}
                    <span className={`lab ${isEditingThis ? 'text-primary-hi' : ''}`}>
                      {isEditingThis ? 'Editing' : 'Edit'}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {/* Quiet actions for this exercise. With voice on, pain and skip sit
          either side of the mic (VoiceLogger's dock), and "Done with this
          exercise" sits in the card's quiet row unless "Same as last" has it. */}
      {((sameAsPrev && exerciseAction) || !voiceOn) && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-1">
          {!voiceOn && painAction}
          {!voiceOn && skipAction}
          {sameAsPrev && exerciseAction}
        </div>
      )}

      {voiceOn && (
        <VoiceLogger
          workoutId={workoutId}
          exercises={state}
          currentId={current.id}
          currentSetNumber={nextSetNumber(current.sets)}
          defaultUnit={draft.unit}
          onCommit={commitVoiceDraft}
          dockStart={painAction}
          dockEnd={skipAction}
        />
      )}

      {/* A voice log's rest starts only when this window closes; z-[55]
          still keeps Undo reachable over a rest timer a manual set started
          meanwhile (the timer is z-50). */}
      {undoLabel && (
        <div
          className={`fixed inset-x-0 flex justify-center px-4 ${resting ? 'z-[55]' : 'z-40'}`}
          style={{ bottom: 'max(7.5rem, calc(env(safe-area-inset-bottom) + 7rem))' }}
          role="status"
        >
          <div className="glass sheet-rise flex items-center gap-4 rounded-full! py-2 pl-4 pr-2">
            <span className="text-sm text-text">{undoLabel}</span>
            <button
              type="button"
              onClick={() => pendingVoiceRef.current?.revert()}
              className="btn-glass h-11 rounded-full! px-5 text-sm text-primary-hi"
            >
              Undo
            </button>
          </div>
        </div>
      )}

      {resting && <RestTimer onDone={() => setResting(false)} />}

      {/* After RestTimer in the DOM so a PR landing mid-rest celebrates on
          top of the timer, auto-dismisses, and the timer keeps running. */}
      <PrOverlay message={prMessage} onDismiss={() => setPrMessage(null)} />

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
          canFinish={!noSetsLogged}
          submitting={submitting}
          onFinish={finishWorkout}
          onCancelWorkout={cancelWorkout}
          onClose={() => setModal({ kind: 'none' })}
        />
      )}
    </main>
  );
}

/** The unit this exercise was last logged in (today, else last time, else the cue). */
function historyUnit(ex: ExerciseState | null): 'kg' | 'lb' | null {
  if (!ex) return null;
  const isUnit = (u: unknown): u is 'kg' | 'lb' => u === 'kg' || u === 'lb';
  const today = [...ex.sets].sort((a, b) => b.setNumber - a.setNumber).find((s) => isUnit(s.unit));
  if (today) return today.unit as 'kg' | 'lb';
  const last = [...ex.priorSets].sort((a, b) => b.setNumber - a.setNumber).find((s) => isUnit(s.unit));
  if (last) return last.unit as 'kg' | 'lb';
  const cueUnit = ex.cue.kind === 'first' ? null : ex.cue.unit;
  return isUnit(cueUnit) ? cueUnit : null;
}

/**
 * Suggested numbers for the next set: the set just done, else the matching
 * set last time (the top set for a one-set exercise, so it agrees with the
 * cue), else the cue's weight. A weight only counts in the unit the
 * form is in (160 lb is not 160 kg).
 */
function suggestFor(
  ex: ExerciseState,
  setNumber: number,
  unit: 'kg' | 'lb',
  bestMode: boolean,
): { weight: number | null; reps: number | null } | null {
  const sorted = [...ex.sets].sort((a, b) => a.setNumber - b.setNumber);
  const prevSet = sorted[sorted.length - 1] ?? null;
  const priorSame = priorSetFor(ex.priorSets, setNumber, { prescribedSets: ex.prescribedSets, bestMode });
  const sameUnit = (u: string | null | undefined) => !u || u === unit;
  let weight: number | null = null;
  if (prevSet?.weight != null && sameUnit(prevSet.unit)) weight = prevSet.weight;
  else if (priorSame?.weight != null && sameUnit(priorSame.unit)) weight = priorSame.weight;
  else if (ex.cue.kind !== 'first' && sameUnit(ex.cue.unit)) weight = ex.cue.weight;
  const reps = prevSet?.reps ?? priorSame?.reps ?? null;
  if (weight == null && reps == null) return null;
  return { weight, reps };
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

function fmtW(n: number | null): string {
  if (n == null) return '?';
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

function describeLogged(s: LoggedSet, isCardio: boolean): string {
  if (isCardio) return `${s.cardioMinutes ?? '?'} min`;
  return `${fmtW(s.weight)} ${s.unit ?? 'kg'} × ${s.reps ?? '?'}`;
}

/** The coaching cue as one chip (it was a big card before the redesign). */
function cueChip(cue: Cue): { text: string; tone: 'green' | 'sky' } | null {
  switch (cue.kind) {
    case 'first':
      return { text: 'First time: pick a weight', tone: 'green' };
    case 'keep':
      return {
        text: `Beat ${fmtW(cue.weight)}${cue.unit ? ` ${cue.unit}` : ''} × ${cue.repsToBeat}`,
        tone: 'green',
      };
    case 'beat':
      return { text: `Go above ${fmtW(cue.weight)} ${cue.unit}, ${cue.repFloor}+ reps`, tone: 'sky' };
    case 'log_reps':
      return { text: `Keep ${fmtW(cue.weight)} ${cue.unit}, log reps`, tone: 'green' };
    default:
      return null;
  }
}

/** "+2.5 kg" / "+1 rep" against the same set last session; only gains. */
function deltaVsLast(
  s: LoggedSet,
  prior: LoggedSet[],
  opts: { prescribedSets: number | null; bestMode: boolean },
): string | null {
  const p = priorSetFor(prior, s.setNumber, opts);
  if (!p || s.weight == null || p.weight == null || s.reps == null || p.reps == null) return null;
  if ((s.unit ?? 'kg') !== (p.unit ?? 'kg')) return null;
  const dw = s.weight - p.weight;
  if (dw > 0) return `+${fmtW(dw)} ${s.unit ?? 'kg'}`;
  if (dw < 0) return null;
  const dr = s.reps - p.reps;
  return dr > 0 ? `+${dr} rep${dr === 1 ? '' : 's'}` : null;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * Big weight and reps, typed in place. The global 16px input floor uses
 * 1em, so the 56px size is set on the wrapper and the input inherits it.
 */
function BigNumbers({
  draft,
  suggestWeight,
  suggestReps,
  onPatch,
}: {
  draft: Draft;
  suggestWeight: number | null;
  suggestReps: number | null;
  onPatch: (patch: Partial<Draft>) => void;
}) {
  const weightId = useId();
  const repsId = useId();
  const negative = draft.weight.trim().startsWith('-');
  return (
    <div className="mt-3 flex items-stretch short:mt-2">
      <div className="min-w-0 flex-1">
        <label htmlFor={weightId} className="sr-only">
          Weight
        </label>
        <div className="text-[56px] leading-none">
          <input
            id={weightId}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={draft.weight}
            placeholder={suggestWeight != null ? fmtW(suggestWeight) : '0'}
            onChange={(e) => onPatch({ weight: e.target.value })}
            className="num w-full bg-transparent leading-none text-text placeholder:text-white/20 focus:outline-none"
          />
        </div>
        {/* Each toggle is 44px tall (padding offset by negative margin, so
            the row looks and sits as before; reaches more down than up so
            it never covers the bottom of the weight box). */}
        <div className="mt-2 flex items-center gap-3" role="group" aria-label="Unit">
          {(['kg', 'lb'] as const).map((u) => (
            <button
              key={u}
              type="button"
              onClick={() => onPatch({ unit: u })}
              aria-pressed={draft.unit === u}
              className={`lab -mx-2 -mt-[7px] -mb-[15px] px-2 pt-[11px] pb-[19px] transition-colors ${draft.unit === u ? 'text-primary-hi' : 'hover:text-text'}`}
            >
              {u}
            </button>
          ))}
          {/* The iPhone decimal keypad has no minus key: counterweighted
              machines (pendulum squat, assisted pull-up) need this. Lit
              while the weight is negative. */}
          <button
            type="button"
            onClick={() => onPatch({ weight: toggleWeightSign(draft.weight) })}
            aria-label={negative ? 'Make the weight positive' : 'Make the weight negative (counterweighted machine)'}
            aria-pressed={negative}
            title="Negative for counterweighted machines (e.g. pendulum, assisted pull-up)"
            className={`lab -mx-2 -mt-[7px] -mb-[15px] px-2 pt-[11px] pb-[19px] transition-colors ${negative ? 'text-primary-hi' : 'hover:text-text'}`}
          >
            ±
          </button>
        </div>
      </div>
      <div className="mx-4 w-px self-center bg-white/[0.08]" style={{ height: 70 }} />
      <div className="w-[34%]">
        <div className="text-[56px] leading-none">
          <input
            id={repsId}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={draft.reps}
            placeholder={suggestReps != null ? String(suggestReps) : '0'}
            onChange={(e) => onPatch({ reps: e.target.value })}
            className="num w-full bg-transparent leading-none text-text placeholder:text-white/20 focus:outline-none"
          />
        </div>
        <label htmlFor={repsId} className="lab mt-2 block py-1">
          Reps
        </label>
      </div>
    </div>
  );
}

function BigMinutes({
  value,
  cardioType,
  onChange,
}: {
  value: string;
  cardioType: string | null;
  onChange: (v: string) => void;
}) {
  const id = useId();
  return (
    <div className="mt-4">
      <div className="text-[56px] leading-none">
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={value}
          placeholder="0"
          onChange={(e) => onChange(e.target.value)}
          className="num w-full bg-transparent leading-none text-text placeholder:text-white/20 focus:outline-none"
        />
      </div>
      <label htmlFor={id} className="lab mt-2 block">
        Minutes{cardioType ? ` · ${cardioType}` : ''}
      </label>
    </div>
  );
}

/** Notes, RIR and video: tucked away until needed. */
function MoreFields({
  draft,
  isCardio,
  onPatch,
  video,
  leading,
}: {
  draft: Draft;
  isCardio: boolean;
  onPatch: (patch: Partial<Draft>) => void;
  video: ReactNode;
  /** A quiet action shown at the start of the same row ("Same as last"). */
  leading?: ReactNode;
}) {
  const hasExtras = !!draft.notes || !!draft.rir || !!draft.videoUrl || !!draft.videoError;
  const [open, setOpen] = useState(false);
  const shown = open || hasExtras;
  const rirId = useId();
  return (
    <div>
      <div className={`flex h-11 items-center ${leading ? 'justify-between' : 'justify-center'}`}>
        {leading}
        <QuietAction onClick={() => setOpen((o) => !o)} aria-expanded={shown} className="flex items-center gap-1.5">
          <span>{isCardio ? 'Note or video' : 'Note, RIR, video'}</span>
          <span aria-hidden="true">{shown ? '−' : '+'}</span>
        </QuietAction>
      </div>
      {shown && (
        <div className="mt-1 mb-3 space-y-3">
          {!isCardio && (
            <div>
              <label htmlFor={rirId} className="lab mb-1 block">
                RIR (optional)
              </label>
              <input
                id={rirId}
                type="number"
                inputMode="numeric"
                value={draft.rir}
                onChange={(e) => onPatch({ rir: e.target.value })}
                className="num h-11 w-full rounded-[12px] border border-white/[0.07] bg-white/[0.04] px-3 text-text focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </div>
          )}
          <TextareaField
            value={draft.notes}
            onChange={(e) => onPatch({ notes: e.target.value })}
            placeholder="Notes (optional)"
            rows={2}
          />
          {video}
        </div>
      )}
    </div>
  );
}

function VideoUpload({
  videoUrl,
  busy,
  progress,
  error,
  onPick,
  onClear,
}: {
  videoUrl: string | null;
  busy: boolean;
  progress: number;
  error: string | null;
  onPick: (file: File) => void;
  onClear: () => void;
}) {
  if (videoUrl) {
    return (
      <div className="flex items-center justify-between rounded-[var(--r-control)] border border-primary/30 bg-primary/8 px-3 py-2.5 text-sm">
        <span className="text-primary-hi font-medium">📹 Video attached</span>
        <Button variant="textlink" onClick={onClear}>
          Remove
        </Button>
      </div>
    );
  }
  if (busy) {
    return (
      <div className="rounded-[var(--r-control)] border border-primary/40 bg-primary/8 px-3 py-3 text-sm">
        <div className="flex items-center justify-between text-primary-hi mb-2">
          <span>Uploading video…</span>
          <span className="tabular-nums">{progress}%</span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden">
          <div
            className="h-full bg-primary transition-all duration-200"
            style={{ width: `${progress}%` }}
          />
        </div>
        <p className="mt-2 text-xs text-muted">
          Phone uploads can take up to a minute. Don&apos;t close the app.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <label className="flex items-center justify-center gap-2 rounded-[var(--r-control)] border border-dashed border-border-strong px-3 py-3 text-sm text-muted cursor-pointer transition-colors hover:border-primary/50 hover:text-text">
        <span>📹 Add video (optional, ≤ 25 MB)</span>
        <input
          type="file"
          accept="video/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onPick(f);
          }}
        />
      </label>
      {error && <p className="text-xs text-danger px-1">{error}</p>}
    </div>
  );
}
