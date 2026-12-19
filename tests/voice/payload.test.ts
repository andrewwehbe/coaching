import { describe, expect, it } from 'vitest';

import {
  applyBodiesToState,
  revertVoiceBodies,
  countLoggable,
  draftToSetBodies,
  rowProblem,
  toFinalSets,
} from '../../src/lib/voice/payload';
import { voiceSummaryBody } from '../../src/lib/voice/summary';
import type { DraftSet, VoiceDraft } from '../../src/lib/voice/types';
import { CALVES, CURL, HACK, legsDay, TREAD } from './fixtures';

const kinds = legsDay().exercises.map((e) => ({ id: e.id, isCardio: e.isCardio }));

const row = (p: Partial<DraftSet>): DraftSet => ({
  exerciseId: HACK,
  setNumber: 2,
  weight: 72.5,
  unit: 'kg',
  reps: 7,
  minutes: null,
  note: null,
  ...p,
});

const draft = (sets: DraftSet[], extra: Partial<VoiceDraft> = {}): VoiceDraft => ({
  sets,
  skips: [],
  pains: [],
  questions: [],
  ...extra,
});

describe('draftToSetBodies', () => {
  it('builds the same body the manual logger sends', () => {
    const { bodies } = draftToSetBodies(draft([row({})]), kinds);
    expect(bodies).toEqual([
      { exerciseId: HACK, setNumber: 2, weight: 72.5, unit: 'kg', reps: 7, rir: null },
    ]);
  });

  it('includes a note only when there is one', () => {
    const { bodies } = draftToSetBodies(draft([row({ note: '  felt easy ' })]), kinds);
    expect(bodies[0].notes).toBe('felt easy');
  });

  it('cardio sends cardioMinutes only', () => {
    const { bodies } = draftToSetBodies(
      draft([row({ exerciseId: TREAD, setNumber: 1, weight: null, reps: null, minutes: 20 })]),
      kinds,
    );
    expect(bodies).toEqual([{ exerciseId: TREAD, setNumber: 1, cardioMinutes: 20 }]);
  });

  it('holds back incomplete and out-of-range rows', () => {
    const { bodies, incomplete } = draftToSetBodies(
      draft([
        row({ setNumber: 2, reps: null }),
        row({ setNumber: 3, weight: null }),
        row({ setNumber: 4, weight: 5000 }),
        row({ setNumber: 5, reps: 7.5 }),
        row({ setNumber: 25 }),
        row({ exerciseId: 'not-in-workout' }),
        row({ setNumber: 6 }),
      ]),
      kinds,
    );
    expect(bodies.map((b) => b.setNumber)).toEqual([6]);
    expect(incomplete).toHaveLength(6);
  });

  it('drops sets for an exercise that is being skipped', () => {
    const { bodies } = draftToSetBodies(
      draft([row({ exerciseId: CALVES, setNumber: 1 })], {
        skips: [{ exerciseId: CALVES, reason: 'machine taken' }],
      }),
      kinds,
    );
    expect(bodies).toEqual([]);
  });

  it('orders by workout position then set number', () => {
    const { bodies } = draftToSetBodies(
      draft([
        row({ exerciseId: CURL, setNumber: 2, unit: 'lb' }),
        row({ setNumber: 3 }),
        row({ exerciseId: CURL, setNumber: 1, unit: 'lb' }),
        row({ setNumber: 2 }),
      ]),
      kinds,
    );
    expect(bodies.map((b) => [b.exerciseId, b.setNumber])).toEqual([
      [HACK, 2],
      [HACK, 3],
      [CURL, 1],
      [CURL, 2],
    ]);
  });

  it('negative weights pass (counterweighted machines)', () => {
    expect(rowProblem(row({ weight: -20 }), false)).toBeNull();
  });

  it('countLoggable', () => {
    expect(countLoggable(draft([row({}), row({ setNumber: 3, reps: null })]), kinds)).toBe(1);
  });
});

describe('applyBodiesToState', () => {
  const state = [
    { id: HACK, prescribedSets: 3, logStatus: null, sets: [
      { setNumber: 1, weight: 72.5, unit: 'kg' as const, reps: 7, rir: null, cardioMinutes: null, videoUrl: null, notes: null },
    ] },
    { id: CURL, prescribedSets: 2, logStatus: null, sets: [] },
    { id: CALVES, prescribedSets: 3, logStatus: null, sets: [] },
  ];

  it('appends new sets and completes an exercise at its prescribed count', () => {
    const { bodies } = draftToSetBodies(draft([row({ setNumber: 2 }), row({ setNumber: 3, reps: 6 })]), kinds);
    const next = applyBodiesToState(state, bodies);
    expect(next[0].sets.map((s) => [s.setNumber, s.reps])).toEqual([[1, 7], [2, 7], [3, 6]]);
    expect(next[0].logStatus).toBe('completed');
    expect(next[1]).toBe(state[1]);
  });

  it('a set that already exists is replaced, not duplicated', () => {
    const { bodies } = draftToSetBodies(draft([row({ setNumber: 1, weight: 75, reps: 6 })]), kinds);
    const next = applyBodiesToState(state, bodies);
    expect(next[0].sets).toHaveLength(1);
    expect(next[0].sets[0]).toMatchObject({ weight: 75, reps: 6 });
    expect(next[0].logStatus).toBeNull();
  });

  it('marks skipped exercises', () => {
    const next = applyBodiesToState(state, [], [CALVES]);
    expect(next[2].logStatus).toBe('skipped');
  });
});

// Item 1: a voice correction of a done set must not wipe what voice cannot say.
describe('draftToSetBodies: correcting a done set keeps its video, RIR and note', () => {
  const done = {
    setNumber: 1,
    weight: 72.5,
    unit: 'kg' as const,
    reps: 7,
    rir: 2,
    cardioMinutes: null,
    videoUrl: 'client-1/workout-1/clip.mp4',
    notes: 'grip slipped',
  };
  const withDone = kinds.map((k) => (k.id === HACK ? { ...k, sets: [done] } : k));

  it('carries the existing video, RIR and note into the body', () => {
    const { bodies } = draftToSetBodies(draft([row({ setNumber: 1, weight: 75, reps: 6 })]), withDone);
    expect(bodies).toEqual([
      {
        exerciseId: HACK,
        setNumber: 1,
        weight: 75,
        unit: 'kg',
        reps: 6,
        rir: 2,
        notes: 'grip slipped',
        videoPath: 'client-1/workout-1/clip.mp4',
      },
    ]);
  });

  it('a note said in the correction replaces the old one', () => {
    const { bodies } = draftToSetBodies(draft([row({ setNumber: 1, note: 'felt easy' })]), withDone);
    expect(bodies[0].notes).toBe('felt easy');
    expect(bodies[0].videoPath).toBe('client-1/workout-1/clip.mp4');
  });

  it('a new set has no video and no RIR', () => {
    const { bodies } = draftToSetBodies(draft([row({ setNumber: 2 })]), withDone);
    expect(bodies[0]).toEqual({ exerciseId: HACK, setNumber: 2, weight: 72.5, unit: 'kg', reps: 7, rir: null });
  });

  it('the carried-over note is not marked as said: the coach push does not quote it', () => {
    const d = draft([row({ setNumber: 1, weight: 75, reps: 6 })]);
    const { bodies } = draftToSetBodies(d, withDone);
    const sets = toFinalSets(bodies, d);
    expect(sets[0].notes).toBe('grip slipped');
    expect(sets[0].voiceNote).toBeUndefined();
    expect(
      voiceSummaryBody({ clientName: 'Jean', final: { sets, skips: [], pains: [] }, exerciseName: () => 'Hack Squat' }),
    ).toBeNull();
  });

  it('a note said in this voice log is marked and quoted', () => {
    const d = draft([row({ setNumber: 1, note: 'felt easy' }), row({ setNumber: 2 })]);
    const { bodies } = draftToSetBodies(d, withDone);
    const sets = toFinalSets(bodies, d);
    expect(sets.map((s) => s.voiceNote)).toEqual([true, undefined]);
    expect(
      voiceSummaryBody({ clientName: 'Jean', final: { sets, skips: [], pains: [] }, exerciseName: () => 'Hack Squat' }),
    ).toBe('🎙 Jean · Hack Squat: 2 sets · "felt easy"');
  });

  it('the optimistic screen state keeps the video too', () => {
    const state = [{ id: HACK, prescribedSets: 3, logStatus: null, sets: [done] }];
    const { bodies } = draftToSetBodies(draft([row({ setNumber: 1, weight: 75 })]), withDone);
    expect(applyBodiesToState(state, bodies)[0].sets[0]).toMatchObject({
      weight: 75,
      rir: 2,
      videoUrl: 'client-1/workout-1/clip.mp4',
      notes: 'grip slipped',
    });
  });
});

// Item 11: undo takes back only what the voice log did.
describe('revertVoiceBodies', () => {
  const s = (setNumber: number, weight: number, reps = 7) => ({
    setNumber, weight, unit: 'kg' as const, reps, rir: null, cardioMinutes: null, videoUrl: null, notes: null,
  });
  const before = [
    { id: HACK, prescribedSets: 3, logStatus: 'completed' as const, sets: [s(1, 72.5)] },
    { id: CURL, prescribedSets: 2, logStatus: null, sets: [], painReportedAndContinuing: false },
    { id: CALVES, prescribedSets: 3, logStatus: null, sets: [] },
  ];

  it('removes the voice sets but keeps a set logged by hand during the window', () => {
    const voice = [{ exerciseId: HACK, setNumber: 2, weight: 75, unit: 'kg' as const, reps: 6 }];
    const afterVoice = applyBodiesToState(before, voice);
    // The client logs set 3 by hand inside the 4 s window.
    const withManual = afterVoice.map((e) =>
      e.id === HACK ? { ...e, sets: [...e.sets, s(3, 75, 5)], logStatus: 'completed' as const } : e,
    );
    const undone = revertVoiceBodies(withManual, before, voice);
    expect(undone[0].sets.map((x) => x.setNumber)).toEqual([1, 3]);
    expect(undone[1]).toBe(withManual[1]);
  });

  it('a corrected done set gets its old numbers back', () => {
    const voice = [{ exerciseId: HACK, setNumber: 1, weight: 80, unit: 'kg' as const, reps: 5 }];
    const undone = revertVoiceBodies(applyBodiesToState(before, voice), before, voice);
    expect(undone[0].sets).toEqual([s(1, 72.5)]);
  });

  it('reopens an exercise the voice sets completed, restores a skip and a pain flag', () => {
    const voice = [
      { exerciseId: CURL, setNumber: 1, weight: 120, unit: 'lb' as const, reps: 8 },
      { exerciseId: CURL, setNumber: 2, weight: 120, unit: 'lb' as const, reps: 7 },
    ];
    const afterVoice = applyBodiesToState(before, voice, [CALVES]).map((e) =>
      e.id === CURL ? { ...e, painReportedAndContinuing: true } : e,
    );
    expect(afterVoice[1].logStatus).toBe('completed');
    const undone = revertVoiceBodies(afterVoice, before, voice, [CALVES], [CURL]);
    expect(undone[1]).toMatchObject({ sets: [], logStatus: null, painReportedAndContinuing: false });
    expect(undone[2].logStatus).toBeNull();
  });
});
