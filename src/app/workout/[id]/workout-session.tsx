'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import type { Cue } from '@/lib/cue';
import { priorSetFor } from '@/lib/last-session';
import { SelfNoteCard } from './self-note-card';
import { RestTimer } from '@/components/rest-timer';
import { toast } from '@/components/ui';
import { cancelHeld, enqueueAndSend, enqueueHeld, sendHeld, type HeldWrite } from '@/lib/offline-queue';
import { MAX_VIDEO_BYTES } from '@/lib/config';
import { applyClosed, readClosed } from '@/lib/closed-exercises';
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
import type { VoiceRecord } from './voice/voice-logger';
import { BigMinutes, BigNumbers, fillVars, lastShort, SetTools, Spacer, SupersetLine, type VideoCtl } from './logger-parts';
import { WorkoutOverview } from './overview';
import { screenOverflows, useFitLevel, useLockPageScroll } from './use-fit';
import type { WorkoutParse } from '@/lib/voice/workout-parse';
import {
  CoachNoteCard,
  DeloadCard,
  DoneScreen,
  EndSessionSheet,
  ExercisePager,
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
export type Draft = {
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

export function WorkoutSession({
  workoutId,
  dayLabel,
  completed,
  isDeload,
  logMode,
  exercises,
  initialExerciseId,
  devVoice,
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
  /**
   * Open straight into the logger on this exercise (?ex=<id>: a reload or a
   * link back into a set in progress). Without it the workout opens on the
   * overview.
   */
  initialExerciseId?: string | null;
  /** DEV PREVIEW ONLY: canned whole-workout voice (mic forced on). */
  devVoice?: { parse: (t: string) => Promise<WorkoutParse>; initialPending?: WorkoutParse };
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
    const linked = initialExerciseId ? exercises.findIndex((e) => e.id === initialExerciseId) : -1;
    if (linked >= 0) return linked;
    const i = exercises.findIndex((e) => !isExerciseFinished(e, bestMode));
    return i >= 0 ? i : 0;
  });
  // The overview is where a workout opens; a card opens the logger. The
  // logger's place is kept in the URL (?ex=), so the phone's back gesture
  // returns to the overview and a reload lands back on the same exercise.
  const [view, setView] = useState<'overview' | 'logger'>(() =>
    initialExerciseId && exercises.some((e) => e.id === initialExerciseId) ? 'logger' : 'overview',
  );
  useEffect(() => {
    const onPop = () => {
      const id = new URLSearchParams(window.location.search).get('ex');
      const i = id ? stateRef.current.findIndex((e) => e.id === id) : -1;
      if (i >= 0) {
        setCurrentIdx(i);
        setView('logger');
      } else {
        setView('overview');
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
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
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  // The URL follows the exercise on screen (auto-advance, ‹ ›), replacing
  // the entry: one back gesture still lands on the overview.
  useEffect(() => {
    if (view !== 'logger' || !current) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('ex') === current.id) return;
    url.searchParams.set('ex', current.id);
    window.history.replaceState(window.history.state, '', url);
  }, [view, current]);

  const openExercise = useCallback(
    (id: string) => {
      const i = state.findIndex((e) => e.id === id);
      if (i < 0) return;
      setCurrentIdx(i);
      setView('logger');
      const url = new URL(window.location.href);
      url.searchParams.set('ex', id);
      window.history.pushState({ ex: id }, '', url);
    },
    [state],
  );
  const backToOverview = useCallback(() => {
    setResting(false);
    // Came from the overview in this visit: step back in history, so the
    // phone's own back gesture and this button agree. A deep link or a
    // reload has no overview entry to go back to: swap the URL instead.
    if ((window.history.state as { ex?: string } | null)?.ex) {
      window.history.back();
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('ex');
    window.history.replaceState(null, '', url);
    setView('overview');
  }, []);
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

  // ---- Voice logging ----
  // A confirmed voice draft is applied optimistically like a manual save.
  // Its writes are persisted to the offline queue (IndexedDB) right away but
  // HELD for UNDO_WINDOW_MS, so "Undo" is a true undo (there is no
  // delete-set endpoint) and closing the app inside the window loses
  // nothing: the next open sends them. Leaving the page sends at once.
  // The whole-workout mic on the overview follows the same
  // NEXT_PUBLIC_VOICE_LOGGING flag as the parse route (on for Preview,
  // off in production).
  const voiceOn = !bestMode && (!!devVoice || voiceLoggingEnabled());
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
  // DEV PREVIEW: the canned proposal shows on the first overview only.
  const devPendingRef = useRef(devVoice?.initialPending);
  useEffect(() => {
    devPendingRef.current = undefined;
  }, []);

  // The overview and the logger are each exactly one screen: the page never
  // scrolls or bounces, and the logger steps its sizes down to fit.
  useLockPageScroll(!(doneNow || allDone) && !!current);
  const loggerRef = useFitLevel<HTMLElement>(3, screenOverflows);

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

  // The exercise the overview lights: the one on the logger, unless it is
  // done, then the next one still open.
  const highlightIdx = finished(current) ? nextOpenIdx(state, currentIdx, finished) : currentIdx;

  const overlays = (
    <>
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
    </>
  );

  if (view === 'overview') {
    return (
      <>
        <WorkoutOverview
          workoutId={workoutId}
          dayLabel={dayLabel}
          exercises={state}
          finished={finished}
          highlightId={state[highlightIdx]?.id ?? null}
          completedCount={completedCount}
          onOpen={openExercise}
          onEnd={() => setModal({ kind: 'end' })}
          online={online}
          pending={pending}
          voiceOn={voiceOn}
          defaultUnit={lastUnitRef.current}
          onCommit={commitVoiceDraft}
          parseWorkout={devVoice?.parse}
          initialPending={devPendingRef.current}
        />
        {overlays}
      </>
    );
  }

  // Ordered pair (by position), for the superset line.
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
      : isLastPrescribed && (current.prescribedSets ?? 0) > 1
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

  const status =
    current.logStatus === 'skipped'
      ? { text: 'skipped', tone: 'text-muted' }
      : current.logStatus === 'pain'
        ? { text: 'pain reported', tone: 'text-warn' }
        : current.painReportedAndContinuing
          ? { text: 'go carefully', tone: 'text-warn' }
          : finished(current)
            ? { text: 'done', tone: 'text-primary-hi' }
            : null;
  const last = lastShort(current.priorSets, current.isCardio);

  const videoCtl: VideoCtl = {
    url: draft.videoUrl,
    busy: videoBusy,
    progress: videoProgress,
    error: draft.videoError,
    onPick: uploadVideo,
    onClear: () => patchDraft(current.id, { videoUrl: null }),
  };

  return (
    // One screen tall (globals.css .ws-screen); data-fit tightens it to fit.
    <main ref={loggerRef} className="logger-ui ws-screen mx-auto flex w-full max-w-md flex-col px-6 pt-2 pb-4">
      <SessionChrome
        dayLabel={dayLabel}
        completedCount={completedCount}
        total={state.length}
        onEnd={() => setModal({ kind: 'end' })}
        online={online}
        pending={pending}
        center={`Exercise ${currentIdx + 1} of ${state.length}`}
        centerShort={`${currentIdx + 1} of ${state.length}`}
        backLabel="All exercises"
        onBack={backToOverview}
        endLabel="End workout"
      />

      <header className="mt-4 short:mt-2.5">
        {/* The name gets the full width (long names wrap); prev/next sit at
            the end of the "Last" line below it. */}
        <h1 className="lg-name serif text-[32px] leading-[1.08] short:text-[28px]">{current.name}</h1>
        <div className="lg-last mt-0.5 flex min-h-11 items-center gap-2">
          <p className="min-w-0 flex-1 text-sm text-muted">
            {last && (
              <>
                Last <span className="num font-medium text-bone">{last}</span>
              </>
            )}
            {status && (
              <span className={status.tone}>
                {last ? ' · ' : ''}
                {status.text}
              </span>
            )}
          </p>
          <div className="-my-2 -mr-2 shrink-0">
            <ExercisePager
              currentIdx={currentIdx}
              total={state.length}
              onPrev={() => setCurrentIdx((i) => Math.max(0, i - 1))}
              onNext={() => setCurrentIdx((i) => Math.min(state.length - 1, i + 1))}
            />
          </div>
        </div>
      </header>

      {supersetPair && (
        <div className="mt-1.5">
          <SupersetLine
            ex={current}
            pair={supersetPair}
            onJump={(id) => {
              const i = state.findIndex((e) => e.id === id);
              if (i >= 0) setCurrentIdx(i);
            }}
          />
        </div>
      )}

      {(current.coachNote || current.selfNote || isDeload) && (
        <div className="mt-3 space-y-2 short:mt-2">
          {/* Read before the set, so it sits with the exercise. */}
          <CoachNoteCard note={current.coachNote} />
          {current.selfNote && (
            <SelfNoteCard
              key={current.id}
              workoutId={workoutId}
              exerciseId={current.id}
              note={current.selfNote}
              onChange={(note) =>
                setState((prev) => prev.map((e) => (e.id === current.id ? { ...e, selfNote: note } : e)))
              }
            />
          )}
          {isDeload && <DeloadCard />}
        </div>
      )}

      {/* The set block fills the rest of the phone: sizes grow with the
          spare height (globals.css, .set-fill), the spacers share what is
          left, and each logged row takes its height back from the growth. */}
      <section
        className="set-fill flex flex-1 flex-col"
        style={fillVars(draft, suggestion, sortedSets.length)}
        aria-label="Log a set"
      >
        <Spacer min="min-h-4 short:min-h-3" />
        <div className="flex flex-wrap items-center justify-center gap-2">
          <h2 className="lab text-text">
            {bestMode
              ? editing
                ? 'Edit best set'
                : 'Best set'
              : editing
                ? `Edit set ${setNumber}`
                : current.prescribedSets
                  ? `Set ${setNumber} of ${current.prescribedSets}`
                  : `Set ${setNumber}`}
          </h2>
          {editing ? (
            <button
              type="button"
              data-act="quiet-sm"
              onClick={() => clearDraft(current.id)}
            >
              Cancel edit
            </button>
          ) : (
            chip && <span className={`chip ${chip.tone === 'sky' ? 'chip-sky' : ''}`}>{chip.text}</span>
          )}
        </div>
        <Spacer min="min-h-3 short:min-h-2" />
        {current.isCardio ? (
          <BigMinutes
            draft={draft}
            cardioType={current.cardioType}
            onPatch={(patch) => patchDraft(current.id, patch)}
          />
        ) : (
          <BigNumbers draft={draft} suggestion={suggestion} onPatch={(patch) => patchDraft(current.id, patch)} />
        )}
        <Spacer min="min-h-3.5 short:min-h-3" />
        <button type="button" className="btn-glow set-log w-full" onClick={() => submitSet()} disabled={!canLog}>
          {logLabel}
        </button>
        <Spacer min="min-h-2.5 short:min-h-2" />
        <SetTools
          key={`${current.id}-${current.sets.length}`}
          draft={draft}
          onPatch={(patch) => patchDraft(current.id, patch)}
          isCardio={current.isCardio}
          suggestion={suggestion}
          video={videoCtl}
        />

        {sortedSets.length > 0 && (
          <>
            <Spacer min="min-h-2" />
            <ul aria-label={bestMode ? 'Best set' : 'Logged sets'}>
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
                      className={`lg-row relative flex min-h-11 w-full items-center gap-3 rounded-[14px] px-2 text-left transition-colors short:min-h-10 before:absolute before:inset-x-0 before:-inset-y-0.5 ${
                        isEditingThis ? 'bg-primary/10' : 'hover:bg-white/[0.03]'
                      }`}
                    >
                      <span className="check-dot">
                        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                          <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
                        </svg>
                      </span>
                      <span className="lab w-12 shrink-0 text-text">{bestMode ? 'Best' : `Set ${s.setNumber}`}</span>
                      <span className="num text-[15px] font-medium whitespace-nowrap">{describeLogged(s, current.isCardio)}</span>
                      <span className="ml-auto flex items-center gap-2">
                        {delta && (
                          <span className="chip whitespace-nowrap">
                            {delta.replace(' vs last', '')}
                            {/* Narrow phones: the number alone, so the row stays one line. */}
                            <span className="max-[399px]:hidden"> vs last</span>
                          </span>
                        )}
                        <span data-act="chip" className={isEditingThis ? 'text-primary-hi!' : ''}>
                          {isEditingThis ? 'Editing' : 'Edit'}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}

        <Spacer min="min-h-4 short:min-h-3" />
        {/* The exercise's quiet way out: pain (red outline) and skip. */}
        <div data-pill-row className="set-row grid grid-cols-2 gap-2">
          <QuietAction tone="danger" onClick={() => setModal({ kind: 'pain', exerciseId: current.id, name: current.name })}>
            Report pain
          </QuietAction>
          <QuietAction onClick={() => setModal({ kind: 'skip', exerciseId: current.id, name: current.name })}>
            Skip exercise
          </QuietAction>
        </div>
      </section>

      {overlays}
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
  if (dw > 0) return `+${fmtW(dw)} ${s.unit ?? 'kg'} vs last`;
  if (dw < 0) return null;
  const dr = s.reps - p.reps;
  return dr > 0 ? `+${dr} rep${dr === 1 ? '' : 's'} vs last` : null;
}
