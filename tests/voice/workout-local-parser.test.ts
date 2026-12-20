import { describe, expect, it } from 'vitest';

import { backDay, CALVES, CURL, CURL_DB, HACK, LEG_EXT, legsDay, PULLDOWN, ROW, TREAD } from './fixtures';
import { findExerciseMarks, mergeWorkoutParse, parseWorkoutLocally, repairFalseAmbiguity } from '../../src/lib/voice/workout-local-parser';
import type { WorkoutParse, WorkoutParseContext } from '../../src/lib/voice/workout-parse';

const fresh = (): WorkoutParseContext => ({ exercises: legsDay().exercises.map((e) => ({ ...e, logged: [] })) });
const twin = (): WorkoutParseContext => ({
  exercises: [...fresh().exercises, { ...backDay().exercises.find((e) => e.id === CURL_DB)!, position: 6 }],
});
const sets = (p: WorkoutParse, id: string) =>
  p.items.find((i) => i.exerciseId === id)?.sets.map((s) => (s.minutes != null ? `${s.setNumber}:${s.minutes}min` : `${s.setNumber}:${s.weight}${s.unit}x${s.reps}`)) ?? [];

describe('parseWorkoutLocally', () => {
  it("andrew's example: several exercises, shared weight, kg on a lb exercise, a skip", () => {
    const p = parseWorkoutLocally(
      'leg extension 145 for 7 and 150 for 6, then hack squat 72.5 for 8, 8 and 7, skip calf raises, curls 20 kilos 12 reps',
      fresh(),
    );
    expect(sets(p, LEG_EXT)).toEqual(['1:145kgx7', '2:150kgx6']);
    expect(sets(p, HACK)).toEqual(['1:72.5kgx8', '2:72.5kgx8', '3:72.5kgx7']);
    expect(p.items.find((i) => i.exerciseId === CALVES)).toMatchObject({ sets: [], skipped: { reason: 'Skipped' } });
    expect(sets(p, CURL)).toEqual(['1:20kgx12']);
    expect(p.unmatched).toEqual([]);
    expect(p.question).toBeUndefined();
  });

  it('continues after the sets already done', () => {
    const p = parseWorkoutLocally('hack squat 75 for 6 and 6', { exercises: legsDay().exercises });
    expect(sets(p, HACK)).toEqual(['2:75kgx6', '3:75kgx6']);
  });

  it('minutes said before the cardio name go to the cardio', () => {
    const p = parseWorkoutLocally('calf raises 60 for 12, and 15 minutes on the treadmill', fresh());
    expect(sets(p, CALVES)).toEqual(['1:60kgx12']);
    expect(sets(p, TREAD)).toEqual(['1:15min']);
  });

  it('an unknown exercise goes to unmatched, never onto the one before', () => {
    const p = parseWorkoutLocally('leg extension 100 for 10, then bench press 60 for 8', fresh());
    expect(sets(p, LEG_EXT)).toEqual(['1:100kgx10']);
    expect(p.unmatched).toEqual([{ text: 'bench press 60 for 8', reason: 'not_in_workout' }]);
  });

  it('a name two exercises share is not guessed', () => {
    const p = parseWorkoutLocally('curls 20 for 12', twin());
    expect(p.items).toEqual([]);
    expect(p.unmatched[0]).toMatchObject({ reason: 'ambiguous' });
    expect(p.unmatched[0].candidates!.map((c) => c.exerciseId)).toEqual([CURL, CURL_DB]);
    expect(p.question).toMatch(/Seated Hamstring Curl or Dumbbell Curl/);
    // ... unless more of the name tells them apart.
    const q = parseWorkoutLocally('hamstring curls 120 for 8, dumbbell curls 15 for 12', twin());
    expect(sets(q, CURL)).toEqual(['1:120lbx8']);
    expect(sets(q, CURL_DB)).toEqual(['1:15kgx12']);
  });

  it('skip reasons, pain said before a name, self-corrections, rir', () => {
    const p = parseWorkoutLocally('skip the treadmill, no time, and my lower back was tight on hack squat', { exercises: legsDay().exercises });
    expect(p.items.find((i) => i.exerciseId === TREAD)!.skipped).toEqual({ reason: 'No time' });
    expect(p.items.find((i) => i.exerciseId === HACK)!.pain).toEqual({ setNumber: null, note: 'Lower back pain' });
    expect(sets(parseWorkoutLocally('hack squat 80 for 6, no wait, 85 for 6', fresh()), HACK)).toEqual(['1:85kgx6']);
    const r = parseWorkoutLocally('hack squat 70 for 8 with 2 in the tank', fresh());
    expect(r.items[0].sets).toEqual([expect.objectContaining({ setNumber: 1, reps: 8, rir: 2 })]);
  });

  it('done sets recited are not doubled; "last set was actually" fixes the done set', () => {
    const mid = { exercises: legsDay().exercises };
    expect(sets(parseWorkoutLocally('leg extension was 110 for 7, 7, 7', mid), LEG_EXT)).toEqual([]);
    expect(sets(parseWorkoutLocally('leg extension last set was actually 110 for 6', mid), LEG_EXT)).toEqual(['3:110kgx6']);
  });

  it('superset halves by A1/A2', () => {
    const p = parseWorkoutLocally('A1 60 for 10, A2 50 for 12', { exercises: backDay().exercises });
    expect(sets(p, PULLDOWN)).toEqual(['1:60kgx10']);
    expect(sets(p, ROW)).toEqual(['1:50kgx12']);
  });

  it('no numbers asks; numbers with no exercise ask which', () => {
    expect(parseWorkoutLocally('did leg extensions and hack squats', fresh()).question).toBeTruthy();
    const p = parseWorkoutLocally('72.5 for 8', fresh());
    expect(p.unmatched).toEqual([{ text: '72.5 for 8', reason: 'unclear' }]);
    expect(p.question).toBeTruthy();
  });

  it('a correction turn overlays the draft', () => {
    const draft: WorkoutParse = {
      items: [{ exerciseId: HACK, exerciseName: 'Hack Squat', sets: [1, 2, 3].map((n) => ({ setNumber: n, weight: 72.5, unit: 'kg' as const, reps: n === 3 ? 7 : 8, minutes: null, rir: null, note: null })) }],
      unmatched: [],
    };
    expect(sets(parseWorkoutLocally('no, the last hack set was 6', fresh(), draft), HACK)).toEqual(['1:72.5kgx8', '2:72.5kgx8', '3:72.5kgx6']);
    const add = parseWorkoutLocally('oh and curls 110 for 10', fresh(), draft);
    expect(sets(add, HACK)).toHaveLength(3);
    expect(sets(add, CURL)).toEqual(['1:110lbx10']);
  });
});

describe('helpers', () => {
  it('findExerciseMarks joins name words and keeps shared words ambiguous', () => {
    const t = 'hamstring curls 120 for 8, curls 20 for 12';
    const marks = findExerciseMarks(t, twin().exercises);
    expect(marks.map((m) => [t.slice(m.at, m.end), m.ids.length])).toEqual([['hamstring curls', 1], ['curls', 2]]);
  });

  it('mergeWorkoutParse: a new skip clears the sets', () => {
    const base: WorkoutParse = {
      items: [{ exerciseId: CALVES, exerciseName: 'Standing Calf Raise', sets: [{ setNumber: 1, weight: 60, unit: 'kg', reps: 12, minutes: null, rir: null, note: null }] }],
      unmatched: [],
    };
    const next: WorkoutParse = { items: [{ exerciseId: CALVES, exerciseName: 'Standing Calf Raise', sets: [], skipped: { reason: 'Skipped' } }], unmatched: [] };
    expect(mergeWorkoutParse(base, next, fresh()).items[0]).toMatchObject({ sets: [], skipped: { reason: 'Skipped' } });
  });

  it('repairFalseAmbiguity leaves real ambiguity and other entries alone', () => {
    const p: WorkoutParse = {
      items: [],
      unmatched: [
        { text: 'curls 20 for 12', reason: 'ambiguous' },
        { text: 'bench 60 for 8', reason: 'not_in_workout' },
      ],
      question: 'Which curl?',
    };
    expect(repairFalseAmbiguity(p, twin())).toBe(p);
    const fixed = repairFalseAmbiguity(p, fresh());
    expect(sets(fixed, CURL)).toEqual(['1:20lbx12']);
    expect(fixed.unmatched).toEqual([{ text: 'bench 60 for 8', reason: 'not_in_workout' }]);
    expect(fixed.question).toBeUndefined();
  });
});
