import { describe, expect, it } from 'vitest';

import { parseLocally, mergeDraft } from '../../src/lib/voice/local-parser';
import { normalizeSpokenNumbers, splitNumberSegments } from '../../src/lib/voice/numbers';
import { EMPTY_DRAFT } from '../../src/lib/voice/types';
import { HACK, LEG_EXT, legsDay, TREAD } from './fixtures';

const sets = (t: string, ctx = legsDay()) =>
  parseLocally(t, ctx).sets.map((s) => [s.setNumber, s.weight, s.unit, s.reps]);

describe('normalizeSpokenNumbers', () => {
  it.each([
    ['seventy two point five for seven', '72.5 for 7'],
    ['seventy-two and a half for seven', '72.5 for 7'],
    ['a hundred and ten for eight', '110 for 8'],
    ['seven, seven, six', '7, 7, 6'],
    ['seven seven six', '7 7 6'],
    ['twelve reps', '12 reps'],
    ['72 and a half for 7', '72.5 for 7'],
    ['72,5 for 7', '72.5 for 7'],
  ])('%s -> %s', (input, out) => {
    expect(normalizeSpokenNumbers(input)).toBe(out);
  });
});

describe('splitNumberSegments', () => {
  it('marks digits and number words', () => {
    const parts = splitNumberSegments('72.5 for seven, then 6');
    expect(parts.filter((p) => p.num).map((p) => p.text)).toEqual(['72.5', 'seven', '6']);
    expect(parts.map((p) => p.text).join('')).toBe('72.5 for seven, then 6');
  });
});

describe('parseLocally: weight for reps', () => {
  it('one weight, three sets, starting at the current set', () => {
    expect(sets('72.5 for 7, then 7, then 6')).toEqual([
      [2, 72.5, 'kg', 7],
      [3, 72.5, 'kg', 7],
      [4, 72.5, 'kg', 6],
    ]);
  });

  it('W for R, R, R with spoken numbers', () => {
    expect(sets('seventy five for eight, eight, seven')).toEqual([
      [2, 75, 'kg', 8],
      [3, 75, 'kg', 8],
      [4, 75, 'kg', 7],
    ]);
  });

  it('W kg R reps', () => {
    expect(sets('80 kg 6 reps')).toEqual([[2, 80, 'kg', 6]]);
  });

  it('lb overrides the exercise unit', () => {
    expect(sets('160 pounds for 8')).toEqual([[2, 160, 'lb', 8]]);
  });

  it('W x R', () => {
    expect(sets('75x6')).toEqual([[2, 75, 'kg', 6]]);
  });

  it('a new weight mid-sentence', () => {
    expect(sets('75 for 6 then 70 for 8')).toEqual([
      [2, 75, 'kg', 6],
      [3, 70, 'kg', 8],
    ]);
  });

  it('R reps at W', () => {
    expect(sets('8 reps at 70')).toEqual([[2, 70, 'kg', 8]]);
  });
});

describe('parseLocally: set N', () => {
  it('set 2, 75 for 6', () => {
    expect(sets('set 2, 75 for 6')).toEqual([[2, 75, 'kg', 6]]);
  });

  it('set three 80 for 5', () => {
    expect(sets('set three 80 for 5')).toEqual([[3, 80, 'kg', 5]]);
  });
});

describe('parseLocally: same as last time', () => {
  it('copies the remaining sets from last session', () => {
    expect(sets('same as last time')).toEqual([
      [2, 70, 'kg', 7],
      [3, 70, 'kg', 6],
    ]);
  });

  it('asks when there is no last session', () => {
    const ctx = legsDay({ currentExerciseId: legsDay().exercises[3].id, currentSetNumber: 1 });
    const d = parseLocally('same as last time', ctx);
    expect(d.sets).toEqual([]);
    expect(d.questions).toHaveLength(1);
  });
});

describe('parseLocally: questions instead of guesses', () => {
  it('no numbers at all', () => {
    const d = parseLocally('uh I did the thing', legsDay());
    expect(d.sets).toEqual([]);
    expect(d.questions[0].text).toMatch(/didn't catch any numbers/);
  });

  it('a lone number is not logged as a set', () => {
    const d = parseLocally('75', legsDay());
    expect(d.sets).toEqual([]);
    expect(d.questions).toHaveLength(1);
  });
});

describe('parseLocally: corrections', () => {
  it('"the last one was 6" changes the last row reps', () => {
    const first = parseLocally('72.5 for 7, 7, 7', legsDay());
    const fixed = parseLocally('no, the last one was 6', legsDay(), first);
    expect(fixed.sets.map((s) => s.reps)).toEqual([7, 7, 6]);
  });

  it('"set 3 80 for 5" overrides that row and keeps the others', () => {
    const first = parseLocally('72.5 for 7, 7, 7', legsDay());
    const fixed = parseLocally('set 3, 80 for 5', legsDay(), first);
    expect(fixed.sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([
      [2, 72.5, 7],
      [3, 80, 5],
      [4, 72.5, 7],
    ]);
  });
});

describe('parseLocally: cardio', () => {
  it('20 minutes', () => {
    const ctx = legsDay({ currentExerciseId: TREAD, currentSetNumber: 1 });
    const d = parseLocally('20 minutes', ctx);
    expect(d.sets).toEqual([
      expect.objectContaining({ exerciseId: TREAD, setNumber: 1, minutes: 20, weight: null, reps: null }),
    ]);
  });
});

describe('mergeDraft', () => {
  it('replaces by exercise and set, keeps the rest', () => {
    const base = parseLocally('70 for 8, 8', legsDay());
    const merged = mergeDraft(base, {
      ...EMPTY_DRAFT,
      sets: [{ exerciseId: HACK, setNumber: 3, weight: 72.5, unit: 'kg', reps: 6, minutes: null, note: null }],
    });
    expect(merged.sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([
      [2, 70, 8],
      [3, 72.5, 6],
    ]);
  });
});

describe("parseLocally: Andrew's 12-17 test (offline simple mode)", () => {
  const freshLegExt = () => {
    const ctx = legsDay();
    ctx.exercises = ctx.exercises.map((e) => (e.id === LEG_EXT ? { ...e, logged: [] } : e));
    return { ...ctx, currentExerciseId: LEG_EXT, currentSetNumber: 1 };
  };
  const said =
    'So 75 kilos for five reps. And knee pain as well. And on the second set I did around 80 kilos for five. ' +
    'And I forgot what I did for the third set, so I guess just copy the second one.';

  it('copies set 2 into set 3, pain on set 1, no question', () => {
    const d = parseLocally(said, freshLegExt());
    expect(d.sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([
      [1, 75, 5],
      [2, 80, 5],
      [3, 80, 5],
    ]);
    expect(d.pains).toEqual([{ exerciseId: LEG_EXT, setNumber: 1, note: 'Knee pain' }]);
    expect(d.questions).toEqual([]);
  });

  it('"copy the last one" does not read "one" as reps', () => {
    const d = parseLocally('75 kilos for 5, then 80 for 5, and for the third one just copy the last one', freshLegExt());
    expect(d.sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([
      [1, 75, 5],
      [2, 80, 5],
      [3, 80, 5],
    ]);
    expect(d.questions).toEqual([]);
  });

  it('pain after set 2 goes on set 2', () => {
    const d = parseLocally(
      'First set 75 for 5. Second set 80 for 5 and my knee started hurting. Third set same as the second.',
      freshLegExt(),
    );
    expect(d.sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([
      [1, 75, 5],
      [2, 80, 5],
      [3, 80, 5],
    ]);
    expect(d.pains.map((p) => [p.setNumber, p.note])).toEqual([[2, 'Knee pain']]);
  });

  it('pain before any set is about the exercise', () => {
    const d = parseLocally('My lower back is a bit tight today. 75 for 5', freshLegExt());
    expect(d.pains).toEqual([{ exerciseId: LEG_EXT, setNumber: null, note: 'Lower back pain' }]);
    expect(d.sets).toHaveLength(1);
  });

  it('pain on "the last set" with nothing drafted points at the latest done set', () => {
    const d = parseLocally('knee hurt on the last set', legsDay());
    expect(d.pains).toEqual([{ exerciseId: HACK, setNumber: 1, note: 'Knee pain' }]);
    expect(d.sets).toEqual([]);
    expect(d.questions).toEqual([]);
  });

  it('pain on "that one" during a fix points at the drafted set', () => {
    const first = parseLocally('75 for 6', legsDay());
    const d = parseLocally('my knee hurt on that one', legsDay(), first);
    expect(d.sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([[2, 75, 6]]);
    expect(d.pains.map((p) => p.setNumber)).toEqual([2]);
  });
});

// Item 4: signs and bodyweight.
describe('parseLocally: negative weights and bodyweight', () => {
  it.each([
    ['minus 20 for 10'],
    ['-20 for 10'],
    ['negative 20 for 10'],
    ['minus twenty for ten'],
    ['-20 kg 10 reps'],
  ])('%s = -20 x 10', (said) => {
    expect(sets(said)).toEqual([[2, -20, 'kg', 10]]);
  });

  it.each([['bodyweight for 12'], ['body weight for 12'], ['no weight for 12'], ['just bodyweight, 12 reps']])(
    '%s = 0 x 12',
    (said) => {
      expect(sets(said)).toEqual([[2, 0, 'kg', 12]]);
    },
  );

  it('a range like 8-10 is not a negative', () => {
    expect(sets('75 for 8-10')).toEqual([[2, 75, 'kg', 8], [3, 75, 'kg', 10]]);
  });

  it('a negative carries over to the next sets', () => {
    expect(sets('minus 20 for 10, then 9')).toEqual([[2, -20, 'kg', 10], [3, -20, 'kg', 9]]);
  });

  it('"the last one was minus 25" fixes the weight', () => {
    const base = parseLocally('minus 20 for 10', legsDay());
    const fixed = parseLocally('no, the last one was minus 25', legsDay(), base);
    expect(fixed.sets.map((s) => [s.weight, s.reps])).toEqual([[-25, 10]]);
  });
});
