import type { VoiceContext } from '../../src/lib/voice/types';

export const LEG_EXT = '11111111-1111-4111-8111-111111111111';
export const HACK = '22222222-2222-4222-8222-222222222222';
export const CURL = '33333333-3333-4333-8333-333333333333';
export const CALVES = '44444444-4444-4444-8444-444444444444';
export const TREAD = '55555555-5555-4555-8555-555555555555';
export const WORKOUT = '99999999-9999-4999-8999-999999999999';

/** Legs day: leg extension done, hack squat on set 2, curls and calves to go. */
export function legsDay(overrides: Partial<VoiceContext> = {}): VoiceContext {
  return {
    currentExerciseId: HACK,
    currentSetNumber: 2,
    exercises: [
      {
        id: LEG_EXT, name: 'Leg Extension', position: 1, prescribedSets: 3, repMin: 5, repMax: 8,
        isCardio: false, unit: 'kg',
        logged: [1, 2, 3].map((n) => ({ setNumber: n, weight: 110, unit: 'kg' as const, reps: 7 })),
        lastTime: [1, 2, 3].map((n) => ({ setNumber: n, weight: 105, unit: 'kg' as const, reps: 8 })),
      },
      {
        id: HACK, name: 'Hack Squat', position: 2, prescribedSets: 3, repMin: 5, repMax: 8,
        isCardio: false, unit: 'kg',
        logged: [{ setNumber: 1, weight: 72.5, unit: 'kg', reps: 7 }],
        lastTime: [
          { setNumber: 1, weight: 70, unit: 'kg', reps: 7 },
          { setNumber: 2, weight: 70, unit: 'kg', reps: 7 },
          { setNumber: 3, weight: 70, unit: 'kg', reps: 6 },
        ],
      },
      {
        id: CURL, name: 'Seated Hamstring Curl', position: 3, prescribedSets: 2, repMin: 5, repMax: 8,
        isCardio: false, unit: 'lb', logged: [],
        lastTime: [
          { setNumber: 1, weight: 120, unit: 'lb', reps: 8 },
          { setNumber: 2, weight: 120, unit: 'lb', reps: 7 },
        ],
      },
      {
        id: CALVES, name: 'Standing Calf Raise', position: 4, prescribedSets: 3, repMin: 8, repMax: 12,
        isCardio: false, unit: 'kg', logged: [], lastTime: [],
      },
      {
        id: TREAD, name: 'Treadmill', position: 5, prescribedSets: 1, repMin: null, repMax: null,
        isCardio: true, unit: 'kg', logged: [], lastTime: [],
      },
    ],
    ...overrides,
  };
}

export const DEADLIFT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const PULLDOWN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const ROW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const CURL_DB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

/**
 * Back day: deadlift done, then Lat Pulldown + Seated Cable Row as a
 * superset (group 1), current = Lat Pulldown set 1, curls after.
 */
export function backDay(overrides: Partial<VoiceContext> = {}): VoiceContext {
  return {
    currentExerciseId: PULLDOWN,
    currentSetNumber: 1,
    exercises: [
      {
        id: DEADLIFT, name: 'Deadlift', position: 1, prescribedSets: 3, repMin: 5, repMax: 5,
        isCardio: false, unit: 'kg', supersetGroup: null,
        logged: [1, 2, 3].map((n) => ({ setNumber: n, weight: 140, unit: 'kg' as const, reps: 5 })),
        lastTime: [1, 2, 3].map((n) => ({ setNumber: n, weight: 135, unit: 'kg' as const, reps: 5 })),
      },
      {
        id: PULLDOWN, name: 'Lat Pulldown', position: 2, prescribedSets: 3, repMin: 8, repMax: 10,
        isCardio: false, unit: 'kg', supersetGroup: 1, logged: [],
        lastTime: [
          { setNumber: 1, weight: 60, unit: 'kg', reps: 10 },
          { setNumber: 2, weight: 60, unit: 'kg', reps: 9 },
          { setNumber: 3, weight: 60, unit: 'kg', reps: 8 },
        ],
      },
      {
        id: ROW, name: 'Seated Cable Row', position: 3, prescribedSets: 3, repMin: 10, repMax: 12,
        isCardio: false, unit: 'kg', supersetGroup: 1, logged: [],
        lastTime: [
          { setNumber: 1, weight: 50, unit: 'kg', reps: 12 },
          { setNumber: 2, weight: 50, unit: 'kg', reps: 11 },
          { setNumber: 3, weight: 50, unit: 'kg', reps: 10 },
        ],
      },
      {
        id: CURL_DB, name: 'Dumbbell Curl', position: 4, prescribedSets: 3, repMin: 10, repMax: 12,
        isCardio: false, unit: 'kg', supersetGroup: null, logged: [], lastTime: [],
      },
    ],
    ...overrides,
  };
}
