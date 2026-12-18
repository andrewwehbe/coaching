import { describe, expect, it } from 'vitest';

import {
  buildUserMessage,
  cleanNote,
  dropEchoedSets,
  estimatePromptTokens,
  toolOutputToDraft,
} from '../../src/lib/voice/prompt';
import { MAX_PROMPT_TOKENS } from '../../src/lib/voice/config';
import type { VoiceContext } from '../../src/lib/voice/types';
import { CURL, HACK, legsDay } from './fixtures';

describe('buildUserMessage', () => {
  it('marks the current exercise and next set', () => {
    const msg = buildUserMessage(legsDay(), '72.5 for 7');
    expect(msg).toContain('e2* Hack Squat | 3x5-8 | kg | done 1:72.5x7 | last 1:70x7 2:70x7 3:70x6');
    expect(msg).toContain('Current: e2, next set 2.');
    expect(msg).toContain('They said: "72.5 for 7"');
  });

  it('includes the current draft for corrections', () => {
    const msg = buildUserMessage(legsDay(), 'no the last one was 6', {
      sets: [{ exerciseId: HACK, setNumber: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null }],
      skips: [],
      pains: [],
      questions: [],
    });
    expect(msg).toContain('Current draft: {"sets":[{"ex":"e2","set":2,"weight":72.5,"unit":"kg","reps":7}]}');
  });

  it('a normal day keeps the history of every exercise', () => {
    const msg = buildUserMessage(legsDay(), 'same as last time for the curls');
    expect(msg).toContain('Seated Hamstring Curl | 2x5-8 | lb | done - | last 1:120x8 2:120x7');
    // Context budget plus the transcript itself (transcripts have no length limit).
    expect(estimatePromptTokens(msg)).toBeLessThanOrEqual(
      MAX_PROMPT_TOKENS + estimatePromptTokens('102.5 for 10, 10, 9 and 8'),
    );
  });

  it('stays inside the token budget even for a long workout', () => {
    const base = legsDay();
    const many: VoiceContext = {
      ...base,
      exercises: Array.from({ length: 14 }, (_, i) => ({
        ...base.exercises[1],
        id: `id-${i}`,
        name: `Some Long Exercise Name Number ${i}`,
        logged: [1, 2, 3, 4].map((n) => ({ setNumber: n, weight: 102.5, unit: 'kg' as const, reps: 10 })),
        lastTime: [1, 2, 3, 4].map((n) => ({ setNumber: n, weight: 100, unit: 'kg' as const, reps: 10 })),
      })),
      currentExerciseId: 'id-7',
    };
    const msg = buildUserMessage(many, '102.5 for 10, 10, 9 and 8');
    // Context budget plus the transcript itself (transcripts have no length limit).
    expect(estimatePromptTokens(msg)).toBeLessThanOrEqual(
      MAX_PROMPT_TOKENS + estimatePromptTokens('102.5 for 10, 10, 9 and 8'),
    );
    // The current exercise keeps its history.
    expect(msg).toContain('e8* Some Long Exercise Name Number 7 | 3x5-8 | kg | done 1:102.5x10');
  });
});

describe('cleanNote', () => {
  it.each([
    ['knee pain as well.', 'Knee pain'],
    ['and my knee hurt too', 'Knee hurt'],
    ['  felt easy!  ', 'Felt easy'],
    ['', null],
    ['   .  ', null],
  ])('%s -> %s', (raw, out) => {
    expect(cleanNote(raw, 60)).toBe(out);
  });

  it('cuts a long note at a word', () => {
    const n = cleanNote('the left knee was a little bit sore on the way down but fine at the top', 30)!;
    expect(n.length).toBeLessThanOrEqual(31);
    expect(n.endsWith('…')).toBe(true);
    expect(n).toBe('The left knee was a little…');
  });
});

describe('toolOutputToDraft', () => {
  const ctx = legsDay();

  it('maps refs back to exercise ids', () => {
    const d = toolOutputToDraft(
      {
        sets: [
          { ex: 'e2', set: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null },
          { ex: 'e3', set: 1, weight: 120, unit: 'lb', reps: 8, minutes: null, note: 'felt easy' },
        ],
        skips: [{ ex: 'e4', reason: 'machine taken' }],
        pains: [{ ex: 'e2', set: 3, note: 'knee hurt' }],
        questions: [],
      },
      ctx,
    );
    expect(d.sets.map((s) => [s.exerciseId, s.setNumber])).toEqual([[HACK, 2], [CURL, 1]]);
    expect(d.sets[1].note).toBe('Felt easy');
    expect(d.skips[0].exerciseId).toBe(ctx.exercises[3].id);
    expect(d.pains[0]).toEqual({ exerciseId: HACK, setNumber: 3, note: 'Knee hurt' });
  });

  it('turns an unknown ref into a question instead of a wrong write', () => {
    const d = toolOutputToDraft(
      {
        sets: [{ ex: 'e42', set: 1, weight: 50, unit: 'kg', reps: 5, minutes: null, note: null }],
        skips: [],
        pains: [],
        questions: [],
      },
      ctx,
    );
    expect(d.sets).toEqual([]);
    expect(d.questions).toHaveLength(1);
  });

  it('accepts an exercise name or "*" where a ref belongs (no question)', () => {
    const set = (ex: string, n: number) => ({ ex, set: n, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null });
    const d = toolOutputToDraft(
      { sets: [set('Hack Squat', 2), set('hamstring curl', 1), set('*', 3)], skips: [], pains: [], questions: [] },
      ctx,
    );
    expect(d.sets.map((s) => [s.exerciseId, s.setNumber])).toEqual([[HACK, 2], [CURL, 1], [HACK, 3]]);
    expect(d.questions).toEqual([]);
  });

  it('asks once, however many sets cannot be placed', () => {
    const set = (ex: string, n: number) => ({ ex, set: n, weight: 50, unit: 'kg', reps: 5, minutes: null, note: null });
    const d = toolOutputToDraft(
      { sets: [set('Bench Press', 1), set('e9', 2), set('e2', 40)], skips: [], pains: [], questions: [] },
      ctx,
    );
    expect(d.sets).toEqual([]);
    expect(d.questions).toHaveLength(1);
  });

  it('rejects malformed output', () => {
    expect(() => toolOutputToDraft({ sets: [{ ex: 'e2' }] }, ctx)).toThrow();
  });

  it('dedupes the same set twice', () => {
    const s = { ex: 'e2', set: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null };
    const d = toolOutputToDraft({ sets: [s, s], skips: [], pains: [], questions: [] }, ctx);
    expect(d.sets).toHaveLength(1);
  });
});

describe('dropEchoedSets', () => {
  const ctx = legsDay();
  const row = (setNumber: number, weight: number, reps: number, note: string | null = null) => ({
    exerciseId: HACK, setNumber, weight, unit: 'kg' as const, reps, minutes: null, note,
  });
  const d = (sets: ReturnType<typeof row>[]) => ({ sets, skips: [], pains: [], questions: [] });

  it('drops a copy of an already logged set', () => {
    expect(dropEchoedSets(d([row(1, 72.5, 7), row(2, 75, 6)]), ctx).sets.map((s) => s.setNumber)).toEqual([2]);
  });

  it('keeps a change to a logged set (a fix)', () => {
    expect(dropEchoedSets(d([row(1, 72.5, 6)]), ctx).sets).toHaveLength(1);
  });

  it('keeps a logged-set copy that adds a note', () => {
    expect(dropEchoedSets(d([row(1, 72.5, 7, 'felt easy')]), ctx).sets).toHaveLength(1);
  });

  it('keeps rows the client already had in the draft', () => {
    expect(dropEchoedSets(d([row(1, 72.5, 7)]), ctx, d([row(1, 72.5, 7)])).sets).toHaveLength(1);
  });
});
