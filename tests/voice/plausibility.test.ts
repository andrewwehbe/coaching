import { describe, expect, it } from 'vitest';

import { checkPlausibility, flagDraft, rowKey, rowSignature } from '../../src/lib/voice/plausibility';
import type { DraftSet, VoiceExercise } from '../../src/lib/voice/types';
import { CURL, HACK, legsDay, TREAD } from './fixtures';

const ex = (id: string, over: Partial<VoiceExercise> = {}): VoiceExercise => ({
  ...legsDay().exercises.find((e) => e.id === id)!,
  ...over,
});
const row = (over: Partial<DraftSet> = {}): DraftSet => ({
  exerciseId: HACK,
  setNumber: 2,
  weight: 75,
  unit: 'kg',
  reps: 6,
  minutes: null,
  note: null,
  ...over,
});
const check = (r: Partial<DraftSet>, e = ex(HACK)) => checkPlausibility(row(r), e);

describe('checkPlausibility', () => {
  it('a normal set passes', () => {
    expect(check({})).toBeNull();
    expect(check({ weight: 77.5, reps: 8 })).toBeNull();
  });

  it('compares with the latest set done today first', () => {
    // Hack squat: set 1 today was 72.5 kg.
    expect(check({ weight: 110 })).toEqual({ kind: 'weight', reason: 'Check: earlier today 72.5 kg' });
    expect(check({ weight: 40 })).toEqual({ kind: 'weight', reason: 'Check: earlier today 72.5 kg' });
  });

  it('just inside 40% either way is fine', () => {
    expect(check({ weight: 100 })).toBeNull(); // +38%
    expect(check({ weight: 45 })).toBeNull(); // -38%
  });

  it('falls back to the same set last time, then last time\'s last set', () => {
    const fresh = ex(HACK, { logged: [] });
    expect(check({ setNumber: 2, weight: 120 }, fresh)?.reason).toBe('Check: last time 70 kg');
    const short = ex(HACK, { logged: [], lastTime: [{ setNumber: 1, weight: 60, unit: 'kg', reps: 8 }] });
    expect(check({ setNumber: 3, weight: 100 }, short)?.reason).toBe('Check: last time 60 kg');
  });

  it('ignores the set being replaced when picking today\'s reference', () => {
    // Fixing set 1 itself: no other set today, so last time's set 1 (70) is the reference.
    expect(check({ setNumber: 1, weight: 72.5 })).toBeNull();
    expect(check({ setNumber: 1, weight: 150 })?.reason).toBe('Check: last time 70 kg');
  });

  it('flags a weight about 10x off as tenfold', () => {
    expect(check({ weight: 725 })).toEqual({ kind: 'tenfold', reason: 'Check: earlier today 72.5 kg' });
    expect(check({ weight: 7.25 })).toEqual({ kind: 'tenfold', reason: 'Check: earlier today 72.5 kg' });
  });

  it('flags more than 30 reps on a lifting set', () => {
    expect(check({ reps: 31 })).toEqual({ kind: 'reps', reason: 'Check: 31 reps' });
    expect(check({ reps: 30 })).toBeNull();
  });

  it('never flags cardio', () => {
    const t = ex(TREAD);
    expect(checkPlausibility(row({ exerciseId: TREAD, weight: null, reps: null, minutes: 300 }), t)).toBeNull();
  });

  it('flags a unit that does not match the exercise', () => {
    expect(check({ unit: 'lb', weight: 160 })).toEqual({ kind: 'unit', reason: 'Check: lb, usually kg' });
    expect(
      checkPlausibility(row({ exerciseId: CURL, setNumber: 1, unit: 'kg', weight: 55, reps: 8 }), ex(CURL)),
    ).toEqual({ kind: 'unit', reason: 'Check: kg, usually lb' });
  });

  it('flags a weight with no unit', () => {
    expect(check({ unit: null as unknown as 'kg' })).toEqual({ kind: 'unit', reason: 'Check: kg or lb?' });
  });

  it('no history: only reps and unit rules apply', () => {
    const none = ex(HACK, { logged: [], lastTime: [] });
    expect(check({ weight: 500 }, none)).toBeNull();
    expect(check({ reps: 50 }, none)?.kind).toBe('reps');
  });

  it('leaves incomplete rows alone', () => {
    expect(check({ weight: null })).toBeNull();
    expect(check({ reps: null })).toBeNull();
  });
});

describe('flagDraft', () => {
  it('keys flags by row', () => {
    const sets = [row(), row({ setNumber: 3, weight: 750 })];
    const flags = flagDraft(sets, legsDay().exercises);
    expect([...flags.keys()]).toEqual([rowKey(sets[1])]);
  });

  it('a signature changes when the numbers change', () => {
    expect(rowSignature(row())).not.toBe(rowSignature(row({ weight: 75.5 })));
  });
});

// Item 4: negative history counts; bodyweight (0) never floods flags.
describe('checkPlausibility: negative loads and bodyweight', () => {
  const assisted = ex(HACK, {
    logged: [{ setNumber: 1, weight: -20, unit: 'kg', reps: 10 }],
    lastTime: [{ setNumber: 1, weight: -20, unit: 'kg', reps: 10 }],
  });
  const bodyweight = ex(HACK, {
    logged: [{ setNumber: 1, weight: 0, unit: 'kg', reps: 12 }],
    lastTime: [{ setNumber: 1, weight: 0, unit: 'kg', reps: 12 }],
  });

  it('a similar negative passes', () => {
    expect(check({ weight: -20, reps: 9 }, assisted)).toBeNull();
    expect(check({ weight: -25, reps: 9 }, assisted)).toBeNull();
  });

  it('a lost sign is caught against negative history', () => {
    expect(check({ weight: 20, reps: 10 }, assisted)).toEqual({
      kind: 'weight',
      reason: 'Check: earlier today -20 kg',
    });
  });

  it('small counterweight steps do not flag', () => {
    const light = ex(HACK, { logged: [{ setNumber: 1, weight: -5, unit: 'kg', reps: 10 }] });
    expect(check({ weight: -8, reps: 10 }, light)).toBeNull();
  });

  it('bodyweight history (0) never flags, whatever is said', () => {
    expect(check({ weight: 0, reps: 12 }, bodyweight)).toBeNull();
    expect(check({ weight: 10, reps: 10 }, bodyweight)).toBeNull();
  });

  it('bodyweight said on a loaded lift is checked', () => {
    expect(check({ weight: 0, reps: 6 })).toEqual({ kind: 'weight', reason: 'Check: earlier today 72.5 kg' });
  });
});
