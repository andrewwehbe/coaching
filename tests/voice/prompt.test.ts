import { describe, expect, it } from 'vitest';

import {
  buildUserMessage,
  estimateTokens,
  LOG_DRAFT_TOOL,
  SYSTEM_PROMPT,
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
    const total =
      estimateTokens(SYSTEM_PROMPT) + estimateTokens(JSON.stringify(LOG_DRAFT_TOOL)) + estimateTokens(msg);
    expect(total).toBeLessThanOrEqual(MAX_PROMPT_TOKENS);
    // The current exercise keeps its history.
    expect(msg).toContain('e8* Some Long Exercise Name Number 7 | 3x5-8 | kg | done 1:102.5x10');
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
    expect(d.sets[1].note).toBe('felt easy');
    expect(d.skips[0].exerciseId).toBe(ctx.exercises[3].id);
    expect(d.pains[0]).toEqual({ exerciseId: HACK, setNumber: 3, note: 'knee hurt' });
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

  it('rejects malformed output', () => {
    expect(() => toolOutputToDraft({ sets: [{ ex: 'e2' }] }, ctx)).toThrow();
  });

  it('dedupes the same set twice', () => {
    const s = { ex: 'e2', set: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null };
    const d = toolOutputToDraft({ sets: [s, s], skips: [], pains: [], questions: [] }, ctx);
    expect(d.sets).toHaveLength(1);
  });
});
