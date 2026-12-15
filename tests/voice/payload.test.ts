import { describe, expect, it } from 'vitest';

import {
  applyBodiesToState,
  countLoggable,
  draftToSetBodies,
  rowProblem,
} from '../../src/lib/voice/payload';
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
