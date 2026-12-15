import { describe, expect, it } from 'vitest';

import { parseLocally, mergeDraft } from '../../src/lib/voice/local-parser';
import { normalizeSpokenNumbers, splitNumberSegments } from '../../src/lib/voice/numbers';
import { EMPTY_DRAFT } from '../../src/lib/voice/types';
import { HACK, legsDay, TREAD } from './fixtures';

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
