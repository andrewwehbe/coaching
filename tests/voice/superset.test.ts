import { describe, expect, it } from 'vitest';

import { parseLocally } from '../../src/lib/voice/local-parser';
import { applyBodiesToState, draftToSetBodies, type StateSet } from '../../src/lib/voice/payload';
import { buildUserMessage, estimatePromptTokens, supersetPair } from '../../src/lib/voice/prompt';
import { MAX_PROMPT_TOKENS } from '../../src/lib/voice/config';
import type { DraftSet, VoiceDraft } from '../../src/lib/voice/types';
import {
  isExerciseFinished,
  routeAfterLog,
  voiceRouteFrom,
  type FlowExercise,
} from '../../src/lib/workout-flow';
import { backDay, CURL_DB, DEADLIFT, legsDay, PULLDOWN, ROW } from './fixtures';

const row = (exerciseId: string, setNumber: number, weight: number, reps: number): DraftSet => ({
  exerciseId,
  setNumber,
  weight,
  unit: 'kg',
  reps,
  minutes: null,
  note: null,
});
const draftOf = (...sets: DraftSet[]): VoiceDraft => ({ sets, skips: [], pains: [], questions: [] });
const key = (d: VoiceDraft) =>
  d.sets.map((s) => `${s.exerciseId.slice(0, 2)}:${s.setNumber}:${s.weight}x${s.reps}`).sort();

describe('superset context for the parser', () => {
  it('finds the pair around the current exercise, either half', () => {
    expect(supersetPair(backDay())).toEqual([1, 2]);
    expect(supersetPair(backDay({ currentExerciseId: ROW }))).toEqual([1, 2]);
    expect(supersetPair(backDay({ currentExerciseId: CURL_DB }))).toBeNull();
    expect(supersetPair(legsDay())).toBeNull();
  });

  it('tells the model both halves are current, with each next set', () => {
    const ctx = backDay();
    ctx.exercises[1].logged = [{ setNumber: 1, weight: 60, unit: 'kg', reps: 10 }];
    ctx.currentExerciseId = ROW;
    ctx.currentSetNumber = 1;
    const msg = buildUserMessage(ctx, '50 for 12');
    expect(msg).toContain('Superset: e2 + e3, both current (e2 next set 2, e3 next set 1).');
    expect(msg).toContain('"First one"/"A1" = e2, "second one"/"A2" = e3.');
    // On the row, unnamed numbers start with the row.
    expect(msg).toContain('alternate e3, e2');
  });

  it('adds nothing for a solo exercise (no token cost)', () => {
    expect(buildUserMessage(legsDay(), '75 for 6')).not.toContain('Superset');
  });

  it('keeps both halves history when trimming, and stays in budget', () => {
    const ctx = backDay();
    for (let i = 0; i < 14; i++) {
      ctx.exercises.push({
        ...ctx.exercises[3],
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        name: `Accessory Movement Number ${i}`,
        position: 5 + i,
        lastTime: [1, 2, 3, 4].map((n) => ({ setNumber: n, weight: 22.5, unit: 'kg' as const, reps: 12 })),
        logged: [1, 2, 3, 4].map((n) => ({ setNumber: n, weight: 22.5, unit: 'kg' as const, reps: 12 })),
      });
    }
    const msg = buildUserMessage(ctx, 'pulldown 60 for 10, row 50 for 12');
    expect(msg).toContain('e3 Seated Cable Row | 3x10-12 | kg | done - | last 1:50x12');
    expect(estimatePromptTokens(msg)).toBeLessThanOrEqual(
      MAX_PROMPT_TOKENS + estimatePromptTokens('pulldown 60 for 10, row 50 for 12'),
    );
  });
});

describe('local parser on a superset (offline fallback)', () => {
  it('names: sets go to each half', () => {
    expect(key(parseLocally('pulldown 60 for 10, row 50 for 12', backDay()))).toEqual(
      key(draftOf(row(PULLDOWN, 1, 60, 10), row(ROW, 1, 50, 12))),
    );
  });

  it('first one / second one and A1 / A2', () => {
    const want = key(draftOf(row(PULLDOWN, 1, 60, 10), row(ROW, 1, 50, 12)));
    expect(key(parseLocally('first one 60 for 10, second one 50 for 12', backDay()))).toEqual(want);
    expect(key(parseLocally('A1 60 for 10, A2 50 for 12', backDay()))).toEqual(want);
  });

  it('whole superset at once, with pain on the second half', () => {
    const d = parseLocally('pulldown 60 for 10, 10, 8, rows 50 for 12, 12, 10, lower back tight on the rows', backDay());
    expect(d.sets.filter((s) => s.exerciseId === PULLDOWN).map((s) => s.reps)).toEqual([10, 10, 8]);
    expect(d.sets.filter((s) => s.exerciseId === ROW).map((s) => s.reps)).toEqual([12, 12, 10]);
    expect(d.pains).toEqual([{ exerciseId: ROW, setNumber: 3, note: expect.stringMatching(/back/i) }]);
    expect(d.questions).toEqual([]);
  });

  it('only one half named: the current exercise, as before', () => {
    const d = parseLocally('60 for 10', backDay());
    expect(key(d)).toEqual(key(draftOf(row(PULLDOWN, 1, 60, 10))));
  });
});

type Ex = FlowExercise & { id: string; sets: StateSet[]; prescribedSets: number | null };

const stateSet = (n: number): StateSet => ({
  setNumber: n,
  weight: 60,
  unit: 'kg',
  reps: 10,
  rir: null,
  cardioMinutes: null,
  videoUrl: null,
  notes: null,
});
function state(lp: number, rw: number): Ex[] {
  const mk = (id: string, n: number, group: number | null): Ex => ({
    id,
    logStatus: n > 0 ? 'completed' : null,
    prescribedSets: 3,
    supersetGroup: group,
    sets: Array.from({ length: n }, (_, i) => stateSet(i + 1)),
  });
  return [mk(DEADLIFT, 3, null), mk(PULLDOWN, lp, 1), mk(ROW, rw, 1), mk(CURL_DB, 0, null)];
}

/** What commitVoiceDraft does: write bodies, then route like a manual save. */
function commit(before: Ex[], currentIdx: number, d: VoiceDraft) {
  const { bodies } = draftToSetBodies(d, before.map((e) => ({ id: e.id, isCardio: false, sets: e.sets })));
  const next = applyBodiesToState(before, bodies);
  const added = new Set<number>();
  before.forEach((e, i) => {
    if (bodies.some((b) => b.exerciseId === e.id && !e.sets.some((s) => s.setNumber === b.setNumber))) added.add(i);
  });
  const from = voiceRouteFrom(next, currentIdx, added);
  const finished = (e: Ex) => isExerciseFinished(e);
  const route =
    from == null
      ? { idx: currentIdx, rest: false }
      : routeAfterLog(next, from, next[from].sets.length >= (next[from].prescribedSets ?? Infinity), finished);
  return { bodies, next, route };
}

describe('saving a superset voice log', () => {
  it('writes each half with its own set numbers, lower sets first', () => {
    const { bodies } = commit(state(0, 0), 1, draftOf(row(ROW, 1, 50, 12), row(PULLDOWN, 1, 60, 10)));
    expect(bodies.map((b) => [b.exerciseId, b.setNumber])).toEqual([
      [PULLDOWN, 1],
      [ROW, 1],
    ]);
  });

  it('one round of both: both updated, rest, round 2 opens on the first half', () => {
    const { next, route } = commit(state(0, 0), 1, draftOf(row(PULLDOWN, 1, 60, 10), row(ROW, 1, 50, 12)));
    expect(next[1].sets.map((s) => s.setNumber)).toEqual([1]);
    expect(next[2].sets.map((s) => s.setNumber)).toEqual([1]);
    expect(route).toEqual({ idx: 1, rest: true });
  });

  it('whole superset: both halves done, moves on to the next exercise without rest', () => {
    const d = draftOf(
      ...[1, 2, 3].map((n) => row(PULLDOWN, n, 60, 10)),
      ...[1, 2, 3].map((n) => row(ROW, n, 50, 12)),
    );
    const { next, route } = commit(state(0, 0), 1, d);
    expect(isExerciseFinished(next[1])).toBe(true);
    expect(isExerciseFinished(next[2])).toBe(true);
    expect(next[1].logStatus).toBe('completed');
    expect(next[2].logStatus).toBe('completed');
    expect(route).toEqual({ idx: 3, rest: false });
  });

  it('pulldown ahead after the log: hands over to the row with no rest', () => {
    // On the row (pulldown 1, row 0); voice says pulldown 2 and row 1 -> row owes one more.
    const d = draftOf(row(PULLDOWN, 2, 60, 10), row(ROW, 1, 50, 12));
    const { route } = commit(state(1, 0), 2, d);
    expect(route).toEqual({ idx: 2, rest: false });
  });

  it('only the partner logged and it catches up: rest, next round on the first half', () => {
    const { route } = commit(state(1, 0), 1, draftOf(row(ROW, 1, 50, 12)));
    expect(route).toEqual({ idx: 1, rest: true });
  });

  it('a correction of a done set does not move the screen', () => {
    const { route } = commit(state(1, 1), 1, draftOf(row(ROW, 1, 55, 12)));
    expect(route).toEqual({ idx: 1, rest: false });
  });
});
