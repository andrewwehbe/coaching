import { describe, expect, it } from 'vitest';

import { hintSeen, markHintSeen, nextHint, type HintStore } from '../../src/lib/hints';
import { explainPlausibility } from '../../src/lib/voice/plausibility';
import type { DraftSet, VoiceExercise } from '../../src/lib/voice/types';
import { HACK, legsDay } from './fixtures';

const memory = (): HintStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

describe('one-time hints', () => {
  it('a hint is unseen until marked, then stays seen', () => {
    const store = memory();
    expect(hintSeen('amber', store)).toBe(false);
    markHintSeen('amber', store);
    expect(hintSeen('amber', store)).toBe(true);
    expect(hintSeen('ov-mic', store)).toBe(false);
  });

  it('no storage (private mode, server) means unseen, and marking never throws', () => {
    expect(hintSeen('amber', null)).toBe(false);
    expect(() => markHintSeen('amber', null)).not.toThrow();
    const broken: HintStore = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    expect(hintSeen('amber', broken)).toBe(false);
    expect(() => markHintSeen('amber', broken)).not.toThrow();
  });

  it('hints come one at a time, in order', () => {
    const seen = new Set<string>();
    const order = ['ov-lights', 'ov-mic'] as const;
    expect(nextHint(order, (id) => seen.has(id))).toBe('ov-lights');
    seen.add('ov-lights');
    expect(nextHint(order, (id) => seen.has(id))).toBe('ov-mic');
    seen.add('ov-mic');
    expect(nextHint(order, (id) => seen.has(id))).toBeNull();
  });
});

describe('explainPlausibility (the yellow set, in plain words)', () => {
  const ex = (over: Partial<VoiceExercise> = {}): VoiceExercise => ({
    ...legsDay().exercises.find((e) => e.id === HACK)!,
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

  it('a normal set has nothing to explain', () => {
    expect(explainPlausibility(row(), ex())).toBeNull();
  });

  it('says what was heard and what it is compared with', () => {
    // Hack squat: set 1 today was 72.5 kg.
    expect(explainPlausibility(row({ weight: 7.25 }), ex())).toBe('You said 7.25 kg. Earlier today: 72.5 kg.');
    expect(explainPlausibility(row({ weight: 110 }), ex())).toBe('You said 110 kg. Earlier today: 72.5 kg.');
  });

  it('falls back to last time when nothing is logged today', () => {
    const fresh = ex({ logged: [] });
    const text = explainPlausibility(row({ weight: 700 }), fresh);
    expect(text).toMatch(/^You said 700 kg\. Last time: [\d.]+ kg\.$/);
  });

  it('explains reps and units without shorthand', () => {
    expect(explainPlausibility(row({ reps: 31 }), ex())).toBe('31 reps is a lot for one set.');
    expect(explainPlausibility(row({ unit: 'lb', weight: 160 }), ex())).toBe('You said lb. You usually log kg.');
  });
});
