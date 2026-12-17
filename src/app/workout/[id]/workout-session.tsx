'use client';

import { useEffect, useRef, useState, useId, type ReactNode } from 'react';

import type { Cue } from '@/lib/cue';
import { SelfNoteCard } from './self-note-card';
import { RestTimer } from '@/components/rest-timer';
import { Button, TextareaField, toast } from '@/components/ui';
import { enqueueAndSend } from '@/lib/offline-queue';
import { MAX_VIDEO_BYTES } from '@/lib/config';
import { toggleWeightSign } from '@/lib/weight';
import { UNDO_WINDOW_MS, voiceLoggingEnabled } from '@/lib/voice/config';
import { applyBodiesToState, draftToSetBodies, type SetBody } from '@/lib/voice/payload';
import type { DraftPain, DraftSkip, VoiceDraft } from '@/lib/voice/types';
import { PrOverlay } from './pr-overlay';
import { VoiceLogger, type VoiceRecord } from './voice/voice-logger';
import {
  advanceFrom,
  CoachNoteCard,
  DeloadCard,
  DoneScreen,
  EndSessionSheet,
  ExerciseHeading,
  NoExercisesScreen,
  PainModal,
  ReasonModal,
  SessionChrome,
  SessionFooter,
  summarizeSet,
  useOfflineSync,
  useWorkoutLifecycle,
  type LoggedSet,
  type ModalState,
  type ExerciseCore,
} from './shared';

export type { LoggedSet };

export type ExerciseState = ExerciseCore & {
  cue: Cue;
  /** Last session's sets (same day, last completed workout). */
  priorSets: LoggedSet[];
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
 * The other half of a superset, if this exercise is in one.
 *
 * Groups are only ever adjacent pairs — the editor enforces it and the save
 * route re-validates it — so the partner is either the row above or below.
 * Anything else is treated as solo rather than guessed at.
 */
function supersetPartnerIdx(list: ExerciseState[], idx: number): number | null {
  const me = list[idx];
  if (!me || me.supersetGroup == null) return null;
  for (const j of [idx - 1, idx + 1]) {
    const other = list[j];
    if (other && other.supersetGroup === me.supersetGroup) return j;
  }
  return null;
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
      className="mb-4 rounded-[var(--r-card)] border border-accent/40 bg-accent/[0.06] overflow-hidden"
    >
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-accent/25">
        <span className="text-[10px] uppercase tracking-[0.2em] text-accent font-medium">
          Superset
        </span>
        <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-accent tabular-nums">
          Round {Math.min(round, rounds || round)}
          {rounds > 0 ? ` of ${rounds}` : ''}
        </span>
      </div>
      <div className="grid grid-cols-2 divide-x divide-accent/25">
        {[a, b].map((ex) => {
          const active = ex.id === activeId;
          return (
            <div
              key={ex.id}
              className={`px-3 py-2.5 ${active ? 'bg-accent/10' : ''}`}
              aria-current={active ? 'step' : undefined}
            >
              <p
                className={`text-xs font-medium leading-snug ${
                  active ? 'text-text' : 'text-muted'
                }`}
              >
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
      </div>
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

  const [state, setState] = useState(exercises);
  const [resting, setResting] = useState(false);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [prMessage, setPrMessage] = useState<string | null>(null);
  const { online, pending } = useOfflineSync();

  // Track the visible exercise as state so the client can jump around with
  // Prev/Next. Starts at the first incomplete one. After they log a final
  // set / skip / pain / "done", we auto-advance via advanceFrom().
  const [currentIdx, setCurrentIdx] = useState(() => {
    // The set route flips status to 'completed' on the very first set, so on
    // a refresh mid-exercise the server-side status alone isn't enough to
    // tell "done" from "still has sets left". Treat a 'completed' strength
    // exercise with sets.length < prescribedSets as still active.
    const i = exercises.findIndex((e) => {
      if (e.logStatus == null) return true;
      if (
        e.logStatus === 'completed' &&
        !e.isCardio &&
        e.prescribedSets != null &&
        e.sets.length < e.prescribedSets
      ) {
        return true;
      }
      return false;
    });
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

  // ---- Per-exercise drafts ----
  // The unit choice sticks across exercises (lb clients set it once).
  const lastUnitRef = useRef<'kg' | 'lb'>('kg');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const draft: Draft = current
    ? drafts[current.id] ?? emptyDraft(lastUnitRef.current)
    : emptyDraft('kg');

  function patchDraft(exerciseId: string, patch: Partial<Draft>) {
    if (patch.unit) lastUnitRef.current = patch.unit;
    setDrafts((prev) => ({
      ...prev,
      [exerciseId]: {
        ...(prev[exerciseId] ?? emptyDraft(lastUnitRef.current)),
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
  // counts as the final set so the exercise advances.
  const setNumber = bestMode
    ? 1
    : draft.editingSetNumber ?? (current?.sets.length ?? 0) + 1;
  const isLastPrescribed = bestMode
    ? true
    : !draft.editingSetNumber &&
      current?.prescribedSets != null &&
      setNumber >= current.prescribedSets;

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
    lastSubmitAtRef.current = now;

    const useLast = opts?.useLast === true;
    const lastSet = useLast && current.sets.length > 0
      ? current.sets[current.sets.length - 1]
      : null;
    if (useLast && (!lastSet || lastSet.weight == null || lastSet.reps == null)) return;
    // "Same as previous" always appends a new set, never edits.
    const effectiveSetNumber = useLast ? current.sets.length + 1 : setNumber;
    const effectiveIsLast = useLast
      ? current.prescribedSets != null && effectiveSetNumber >= current.prescribedSets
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
    } else {
      // Normalize comma decimal separator (Arabic/European keyboards) to dot
      // so Number() doesn't return NaN.
      body.weight = draft.weight ? Number(draft.weight.replace(',', '.')) : null;
      body.unit = draft.unit;
      body.reps = draft.reps ? Number(draft.reps) : null;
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

    // ---- Superset routing ----
    // A superset is strict alternation: A, B, rest, A, B, rest. After a set
    // the next thing is the OTHER lift if it still owes a set this round;
    // otherwise the round is closed, rest starts, and the next round opens
    // on the first half that still has sets left (A before B). When one
    // half runs out of sets the other simply carries on alone.
    const partnerIdx = supersetPartnerIdx(state, prevIdx);
    const partner = partnerIdx != null ? state[partnerIdx] : null;
    const myCountAfter = current.sets.some((s) => s.setNumber === effectiveSetNumber)
      ? current.sets.length
      : current.sets.length + 1;
    const partnerDone =
      partner == null ||
      partner.logStatus != null ||
      (partner.prescribedSets != null && partner.sets.length >= partner.prescribedSets);
    const goToPartner =
      !wasEditing &&
      partner != null &&
      !partnerDone &&
      partner.sets.length < myCountAfter;
    // Round closed inside a superset: who opens the next round?
    let nextRoundIdx: number | null = null;
    if (!wasEditing && partner != null && partnerIdx != null && !goToPartner) {
      const lo = Math.min(prevIdx, partnerIdx);
      const hi = Math.max(prevIdx, partnerIdx);
      const doneAt = (i: number) => (i === prevIdx ? effectiveIsLast : partnerDone);
      nextRoundIdx = !doneAt(lo) ? lo : !doneAt(hi) ? hi : null;
    }

    // ---- Optimistic apply ----
    setState((prev) => {
      const next = prev.map((e) => {
        if (e.id !== current.id) return e;
        const newSet: LoggedSet = {
          setNumber: effectiveSetNumber,
          weight: body.weight as number | null,
          unit: (body.unit as 'kg' | 'lb' | undefined) ?? null,
          reps: body.reps as number | null,
          rir: body.rir as number | null,
          cardioMinutes: body.cardioMinutes as number | null,
          videoUrl: (body.videoPath as string | null) ?? null,
          notes: (body.notes as string | null) ?? null,
        };
        const exists = e.sets.some((s) => s.setNumber === effectiveSetNumber);
        const sets = exists
          ? e.sets.map((s) => (s.setNumber === effectiveSetNumber ? newSet : s))
          : [...e.sets, newSet];
        return {
          ...e,
          sets,
          logStatus: (effectiveIsLast
            ? 'completed'
            : e.logStatus) as ExerciseState['logStatus'],
        };
      });
      if (goToPartner && partnerIdx != null) {
        // Finish the round before resting or moving on, even if this was the
        // last set of this half — the partner still owes a set.
        setCurrentIdx(partnerIdx);
      } else if (nextRoundIdx != null) {
        // Next round of the superset opens on A if A still has sets.
        setCurrentIdx(nextRoundIdx);
      } else if (effectiveIsLast) {
        setCurrentIdx((idx) => advanceFrom(next, idx));
      }
      return next;
    });
    clearDraft(current.id);
    // Rest starts immediately — an edit, a final set, or a hand-off to the
    // other half of a superset doesn't need one. Inside a superset, rest
    // only when the round closed and another round is still owed.
    setResting(
      !wasEditing &&
        !goToPartner &&
        (partner != null ? nextRoundIdx != null : !effectiveIsLast),
    );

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
    setState((prev) => {
      const next = prev.map((e) =>
        e.id === current.id ? { ...e, logStatus: 'completed' as const } : e
      );
      setCurrentIdx((idx) => advanceFrom(next, idx));
      return next;
    });
    clearDraft(current.id);
  }

  // ---- Voice logging ----
  // A confirmed voice draft is applied optimistically like a manual save,
  // then held for UNDO_WINDOW_MS before the writes go out, so "Undo" is a
  // true undo (there is no delete-set endpoint). Leaving the page sends
  // immediately so nothing is lost.
  const voiceOn = voiceLoggingEnabled() && !bestMode;
  const [undoLabel, setUndoLabel] = useState<string | null>(null);
  const pendingVoiceRef = useRef<{ send: () => void; revert: () => void } | null>(null);
  const inflightVoiceRef = useRef<Promise<void> | null>(null);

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

  async function sendVoice(
    bodies: SetBody[],
    skips: DraftSkip[],
    pains: DraftPain[],
    prevState: ExerciseState[],
    touched: Set<string>,
    record: VoiceRecord,
  ) {
    // On a hard failure keep what already saved and roll back the rest.
    const rollbackFrom = (i: number, message: string) => {
      setState((prev) =>
        applyBodiesToState(
          prev.map((e) => (touched.has(e.id) ? prevState.find((p) => p.id === e.id) ?? e : e)),
          bodies.slice(0, i),
        ),
      );
      setResting(false);
      toast(message, 'danger');
    };
    let i = 0;
    try {
      let pr: string | null = null;
      for (; i < bodies.length; i++) {
        const res = await enqueueAndSend(`/api/client/workout/${workoutId}/set`, bodies[i]);
        if (!res.ok && res.status !== 202) {
          const err = await res.json().catch(() => ({}));
          rollbackFrom(i, `${err.error ?? "Couldn't save a set"}. Sets from set ${bodies[i].setNumber} on were not logged.`);
          return;
        }
        if (res.status !== 202) {
          const data = await res.json().catch(() => null);
          if (data?.pr?.message) pr = data.pr.message;
        }
      }
      if (pr) setPrMessage(pr);
      for (const s of skips) {
        const res = await enqueueAndSend(`/api/client/workout/${workoutId}/skip`, {
          exerciseId: s.exerciseId,
          reason: s.reason,
        });
        if (!res.ok && res.status !== 202) toast("Couldn't skip that exercise. Try the Skip button.", 'danger');
      }
      for (const p of pains) {
        const res = await enqueueAndSend(`/api/client/workout/${workoutId}/pain`, {
          exerciseId: p.exerciseId,
          reason: (p.setNumber ? `Set ${p.setNumber}: ${p.note}` : p.note).slice(0, 2000),
          pain_type: null,
          proceed: true,
        });
        if (!res.ok && res.status !== 202) toast("Couldn't send the pain report. Use Report pain.", 'danger');
      }
      // Bookkeeping for the coach (voice_logs): which turns were logged and
      // what was sent. Same offline queue, after the sets, so it syncs when
      // signal returns. Its failure never touches the sets.
      if (record.ids.length || record.offline.length) {
        void enqueueAndSend('/api/client/voice/logged', {
          workoutId,
          ids: record.ids,
          offline: record.offline,
          final: { sets: bodies, skips, pains },
        }).catch(() => {});
      }
    } catch {
      rollbackFrom(i, "Couldn't save the voice sets. Try again.");
    }
  }

  function commitVoiceDraft(d: VoiceDraft, record: VoiceRecord) {
    if (!current) return;
    pendingVoiceRef.current?.send(); // an earlier commit goes out first
    const { bodies } = draftToSetBodies(d, state.map((e) => ({ id: e.id, isCardio: e.isCardio })));
    const skips = d.skips;
    const pains = d.pains;
    if (bodies.length === 0 && skips.length === 0 && pains.length === 0) return;

    const prevState = state;
    const prevIdx = currentIdx;
    const skipIds = skips.map((s) => s.exerciseId);
    const painIds = new Set(pains.map((p) => p.exerciseId));
    const touched = new Set([...bodies.map((b) => b.exerciseId), ...skipIds, ...painIds]);

    // Same optimistic state change a manual save makes.
    const next = applyBodiesToState(state, bodies, skipIds).map((e) =>
      painIds.has(e.id) ? { ...e, painReportedAndContinuing: true } : e,
    );
    setState(next);
    const cur = next[currentIdx];
    const curDone = !!cur && cur.logStatus != null;
    if (curDone) setCurrentIdx(advanceFrom(next, currentIdx));
    clearDraft(current.id);
    setResting(bodies.some((b) => b.exerciseId === current.id) && !curDone);

    const parts: string[] = [];
    if (bodies.length) parts.push(`Logged ${bodies.length} set${bodies.length === 1 ? '' : 's'}`);
    if (skips.length) parts.push(`skipped ${skips.length}`);
    if (pains.length) parts.push('pain noted');
    const label = parts.join(', ');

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
      const run = sendVoice(bodies, skips, pains, prevState, touched, record);
      inflightVoiceRef.current = run;
      void run.finally(() => {
        if (inflightVoiceRef.current === run) inflightVoiceRef.current = null;
      });
    };
    const revert = () => {
      if (settled) return;
      finish();
      setState((prev) => prev.map((e) => (touched.has(e.id) ? prevState.find((p) => p.id === e.id) ?? e : e)));
      setCurrentIdx(prevIdx);
      setResting(false);
    };
    const timer = window.setTimeout(send, UNDO_WINDOW_MS);
    pendingVoiceRef.current = { send, revert };
    // When this finished the whole workout, send now: the done screen
    // takes over and there is nothing left to undo into.
    if (next.every((e) => e.logStatus != null)) send();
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
  const lastTime = lastTimeText(current.priorSets, current.isCardio);
  const chip = cueChip(current.cue);
  // Faint suggestions in empty fields; the steppers start from them.
  const prevSet = sortedSets[sortedSets.length - 1] ?? null;
  const priorSame = current.priorSets.find((s) => s.setNumber === setNumber) ?? null;
  const suggestWeight = prevSet?.weight ?? priorSame?.weight ?? cueWeight(current.cue);
  const suggestReps = prevSet?.reps ?? priorSame?.reps ?? null;

  return (
    <main className={`flex flex-1 flex-col px-[22px] py-6 max-w-md w-full mx-auto ${voiceOn ? 'pb-44' : ''}`}>
      <SessionChrome
        dayLabel={dayLabel}
        completedCount={completedCount}
        total={state.length}
        currentIdx={currentIdx}
        onPrev={() => setCurrentIdx((i) => Math.max(0, i - 1))}
        onNext={() => setCurrentIdx((i) => Math.min(state.length - 1, i + 1))}
        online={online}
        pending={pending}
      />

      {supersetPair && (
        <SupersetPanel a={supersetPair[0]} b={supersetPair[1]} activeId={current.id} />
      )}

      <ExerciseHeading ex={current} />

      {lastTime && (
        <div className="-mt-2 mb-5 flex items-baseline gap-2.5">
          <span className="lab">Last time</span>
          <span className="num text-sm font-medium text-bone">{lastTime}</span>
        </div>
      )}

      {isDeload && <DeloadCard className="mb-4" />}

      {isFirstSetOverall && (
        <div className="glass mb-4 border-warn/30! px-4 py-3.5 text-sm text-warn">
          <strong className="font-semibold">Warmup first.</strong> Do at least one
          warmup set with light weight and ensure form is perfect before logging
          working sets.
        </div>
      )}

      <section className="glass px-[22px] pt-[22px] pb-5" aria-label="Log a set">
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
            <Button variant="textlink" onClick={() => clearDraft(current.id)}>
              Cancel edit
            </Button>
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
            suggestWeight={suggestWeight}
            suggestReps={suggestReps}
            onPatch={(patch) => patchDraft(current.id, patch)}
          />
        )}

        <button
          type="button"
          className="btn-glow mt-4 w-full"
          onClick={() => submitSet()}
          disabled={isFormEmpty(current.isCardio, draft)}
        >
          {bestMode
            ? draft.editingSetNumber != null
              ? 'Save best set'
              : 'Log best set'
            : draft.editingSetNumber != null
              ? `Save set ${setNumber}`
              : isLastPrescribed
                ? 'Log final set'
                : 'Log set'}
        </button>

        {(() => {
          if (bestMode || current.isCardio || draft.editingSetNumber != null) return null;
          if (current.sets.length === 0) return null;
          const last = current.sets[current.sets.length - 1];
          if (last.weight == null || last.reps == null) return null;
          return (
            <button
              type="button"
              className="btn-glass mt-2.5 h-11 w-full text-sm font-medium text-muted hover:text-text"
              onClick={() => submitSet({ useLast: true })}
            >
              Same as previous ({fmtW(last.weight)} {last.unit ?? ''} × {last.reps})
            </button>
          );
        })()}

        <MoreFields
          draft={draft}
          isCardio={current.isCardio}
          onPatch={(patch) => patchDraft(current.id, patch)}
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
        <ul className="mt-4 space-y-0.5" aria-label={bestMode ? 'Best set' : 'Logged sets'}>
          {sortedSets.map((s) => {
            const isEditingThis = draft.editingSetNumber === s.setNumber;
            const delta = deltaVsLast(s, current.priorSets);
            return (
              <li key={s.setNumber}>
                <button
                  type="button"
                  onClick={() => (isEditingThis ? clearDraft(current.id) : loadSetForEdit(s))}
                  className={`flex w-full items-center gap-3 rounded-[14px] px-1.5 py-2 text-left transition-colors ${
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

      <div className="mt-6">
        <CoachNoteCard note={current.coachNote} />
      </div>

      <SelfNoteCard
        workoutId={workoutId}
        exerciseId={current.id}
        note={current.selfNote}
        onChange={(note) =>
          setState((prev) =>
            prev.map((e) => (e.id === current.id ? { ...e, selfNote: note } : e))
          )
        }
      />

      <section className="mt-5 space-y-3">
        <div className="flex gap-2">
          <Button
            variant="dangerGhost"
            className="flex-1"
            onClick={() => setModal({ kind: 'pain', exerciseId: current.id, name: current.name })}
          >
            Report pain
          </Button>
          <button
            type="button"
            className="btn-glass h-11 flex-1 text-sm font-medium text-muted hover:text-text"
            onClick={() => setModal({ kind: 'skip', exerciseId: current.id, name: current.name })}
          >
            Skip exercise
          </button>
        </div>

        {!bestMode && isLastPrescribed && (
          <Button variant="textlink" className="w-full justify-center text-sm text-muted" onClick={addExtraSet}>
            Add an extra set
          </Button>
        )}

        {!bestMode && current.sets.length > 0 && !isLastPrescribed && (
          <Button
            variant="textlink"
            className="w-full justify-center text-sm text-muted"
            onClick={moveToNextExercise}
          >
            Done with this exercise
          </Button>
        )}

        <SessionFooter onOpenEndSheet={() => setModal({ kind: 'end' })} />
      </section>

      {voiceOn && (
        <VoiceLogger
          workoutId={workoutId}
          exercises={state}
          currentId={current.id}
          currentSetNumber={current.sets.length + 1}
          defaultUnit={draft.unit}
          onCommit={commitVoiceDraft}
        />
      )}

      {undoLabel && (
        <div
          className="fixed inset-x-0 z-40 flex justify-center px-4"
          style={{ bottom: 'max(7.5rem, calc(env(safe-area-inset-bottom) + 7rem))' }}
          role="status"
        >
          <div className="glass sheet-rise flex items-center gap-4 rounded-full! py-2 pl-4 pr-2">
            <span className="text-sm text-text">{undoLabel}</span>
            <button
              type="button"
              onClick={() => pendingVoiceRef.current?.revert()}
              className="btn-glass h-9 rounded-full! px-4 text-sm text-primary-hi"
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

function isFormEmpty(isCardio: boolean, draft: Draft): boolean {
  if (isCardio) return !draft.cardioMin;
  return !draft.weight || !draft.reps;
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

/** "70 kg × 7 · 7 · 6", or per-set pairs when the weight changed. */
function lastTimeText(prior: LoggedSet[], isCardio: boolean): string | null {
  if (prior.length === 0) return null;
  const sets = [...prior].sort((a, b) => a.setNumber - b.setNumber);
  if (isCardio) return sets.map((s) => `${s.cardioMinutes ?? '?'} min`).join(' · ');
  const sameWeight = sets.every((s) => s.weight === sets[0].weight && s.unit === sets[0].unit);
  if (sameWeight && sets[0].weight != null) {
    return `${fmtW(sets[0].weight)} ${sets[0].unit ?? 'kg'} × ${sets.map((s) => s.reps ?? '?').join(' · ')}`;
  }
  return sets.map((s) => `${fmtW(s.weight)}×${s.reps ?? '?'}`).join(' · ');
}

/** The coaching cue as one chip (it was a big card before the redesign). */
function cueChip(cue: Cue): { text: string; tone: 'green' | 'sky' } | null {
  switch (cue.kind) {
    case 'first':
      return { text: 'First time: pick a weight', tone: 'green' };
    case 'keep':
      return { text: `Beat ${fmtW(cue.weight)} × ${cue.repsToBeat}`, tone: 'green' };
    case 'beat':
      return { text: `Go above ${fmtW(cue.weight)} ${cue.unit}, ${cue.repFloor}+ reps`, tone: 'sky' };
    case 'log_reps':
      return { text: `Keep ${fmtW(cue.weight)} ${cue.unit}, log reps`, tone: 'green' };
    default:
      return null;
  }
}

function cueWeight(cue: Cue): number | null {
  return cue.kind === 'first' ? null : cue.weight;
}

/** "+2.5 kg" / "+1 rep" against the same set last session; only gains. */
function deltaVsLast(s: LoggedSet, prior: LoggedSet[]): string | null {
  const p = prior.find((x) => x.setNumber === s.setNumber);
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
 * Big weight and reps, with steppers. The global 16px input floor uses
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
  const step = draft.unit === 'lb' ? 5 : 2.5;

  function bump(field: 'weight' | 'reps', delta: number) {
    const raw = field === 'weight' ? draft.weight : draft.reps;
    const typed = raw.trim() === '' ? null : Number(raw.replace(',', '.'));
    const suggestion = field === 'weight' ? suggestWeight : suggestReps;
    const base = typed != null && Number.isFinite(typed) ? typed : suggestion ?? 0;
    // A first tap on an empty field fills the suggestion instead of moving it.
    const next = typed == null && suggestion != null ? base : base + delta;
    const clamped = field === 'reps' ? Math.max(1, Math.round(next)) : Math.round(next * 100) / 100;
    onPatch(field === 'weight' ? { weight: String(clamped) } : { reps: String(clamped) });
  }

  return (
    <>
      <div className="mt-4 flex items-stretch">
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
          <div className="mt-2 flex items-center gap-3" role="group" aria-label="Unit">
            {(['kg', 'lb'] as const).map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => onPatch({ unit: u })}
                aria-pressed={draft.unit === u}
                className={`lab py-1 transition-colors ${draft.unit === u ? 'text-primary-hi' : 'hover:text-text'}`}
              >
                {u}
              </button>
            ))}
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

      <div className="mt-4 flex gap-2">
        <button type="button" className="btn-glass h-[38px] flex-1 text-sm" onClick={() => bump('weight', -step)}>
          − {step}
        </button>
        <button type="button" className="btn-glass h-[38px] flex-1 text-sm" onClick={() => bump('weight', step)}>
          + {step}
        </button>
        <div className="w-2.5 shrink-0" />
        <button
          type="button"
          className="btn-glass h-[38px] flex-[0.7] text-sm"
          onClick={() => bump('reps', -1)}
          aria-label="One rep less"
        >
          −
        </button>
        <button
          type="button"
          className="btn-glass h-[38px] flex-[0.7] text-sm"
          onClick={() => bump('reps', 1)}
          aria-label="One rep more"
        >
          +
        </button>
      </div>
    </>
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

/** Notes, RIR, negative weight and video: tucked away until needed. */
function MoreFields({
  draft,
  isCardio,
  onPatch,
  video,
}: {
  draft: Draft;
  isCardio: boolean;
  onPatch: (patch: Partial<Draft>) => void;
  video: ReactNode;
}) {
  const hasExtras =
    !!draft.notes || !!draft.rir || !!draft.videoUrl || !!draft.videoError || draft.weight.trim().startsWith('-');
  const [open, setOpen] = useState(false);
  const shown = open || hasExtras;
  const rirId = useId();
  return (
    <div className="mt-3">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={shown}
        className="lab flex w-full items-center justify-center gap-1.5 py-2 hover:text-text"
      >
        {isCardio ? 'Note or video' : 'Note, RIR, video'}
        <span aria-hidden="true">{shown ? '−' : '+'}</span>
      </button>
      {shown && (
        <div className="mt-2 space-y-3">
          {!isCardio && (
            <div className="flex items-end gap-2">
              <div className="flex-1">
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
              <button
                type="button"
                onClick={() => onPatch({ weight: toggleWeightSign(draft.weight) })}
                aria-label="Toggle negative weight"
                title="Negative for counterweighted machines (e.g. pendulum)"
                className={`h-11 shrink-0 rounded-[12px] border px-3 text-sm transition-colors ${
                  draft.weight.trim().startsWith('-')
                    ? 'border-primary/40 bg-primary/15 text-primary-hi'
                    : 'border-white/[0.07] bg-white/[0.04] text-muted hover:text-text'
                }`}
              >
                ± Negative
              </button>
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
