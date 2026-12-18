import { describe, expect, it } from 'vitest';

import {
  isExerciseFinished,
  nextOpenIdx,
  nextSetNumber,
  routeAfterLog,
  type FlowExercise,
} from '../../src/lib/workout-flow';

const sets = (...ns: number[]) => ns.map((setNumber) => ({ setNumber }));
const ex = (over: Partial<FlowExercise> = {}): FlowExercise => ({
  logStatus: null,
  prescribedSets: 3,
  supersetGroup: null,
  sets: [],
  ...over,
});
const finished = (e: FlowExercise) => isExerciseFinished(e);

describe('nextSetNumber (item 8: highest set number + 1)', () => {
  it('counts from the highest number, not the count', () => {
    expect(nextSetNumber([])).toBe(1);
    expect(nextSetNumber(sets(1, 2))).toBe(3);
    // Voice logged "set 3" with no sets 1-2: the next manual set is 4, so
    // it can never overwrite set 3.
    expect(nextSetNumber(sets(3))).toBe(4);
    expect(nextSetNumber(sets(2, 1, 5))).toBe(6);
  });
});

describe('isExerciseFinished (item 2: count, never the first-set status)', () => {
  it("'completed' from the server after set 1 of 3 is NOT finished", () => {
    expect(finished(ex({ logStatus: 'completed', sets: sets(1) }))).toBe(false);
    expect(finished(ex({ logStatus: 'completed', sets: sets(1, 2) }))).toBe(false);
    expect(finished(ex({ logStatus: 'completed', sets: sets(1, 2, 3) }))).toBe(true);
  });

  it('a pain with "continue" before any set (status completed, 0 sets) is not finished', () => {
    expect(finished(ex({ logStatus: 'completed', sets: [] }))).toBe(false);
  });

  it('skip, pain-stop and "Done with this exercise" finish it whatever the count', () => {
    expect(finished(ex({ logStatus: 'skipped' }))).toBe(true);
    expect(finished(ex({ logStatus: 'pain', sets: sets(1) }))).toBe(true);
    expect(finished(ex({ logStatus: 'completed', closed: true, sets: sets(1) }))).toBe(true);
  });

  it('no planned count falls back to the status; best mode is one entry', () => {
    expect(finished(ex({ prescribedSets: null, logStatus: 'completed', sets: sets(1) }))).toBe(true);
    expect(finished(ex({ prescribedSets: null, sets: sets(1) }))).toBe(false);
    expect(isExerciseFinished(ex({ logStatus: 'completed', sets: sets(1) }), true)).toBe(true);
  });
});

describe('nextOpenIdx', () => {
  it('skips finished exercises and wraps', () => {
    const list = [ex({ sets: sets(1, 2, 3) }), ex({ logStatus: 'completed', sets: sets(1) }), ex({ logStatus: 'skipped' })];
    expect(nextOpenIdx(list, 2, finished)).toBe(1);
    expect(nextOpenIdx(list, 1, finished)).toBe(1);
  });
});

describe('routeAfterLog', () => {
  it('solo: rest while sets are left, move on (no rest) once done', () => {
    const list = [ex({ logStatus: 'completed', sets: sets(1, 2) }), ex()];
    expect(routeAfterLog(list, 0, false, finished)).toEqual({ idx: 0, rest: true });
    const done = [ex({ logStatus: 'completed', sets: sets(1, 2, 3) }), ex()];
    expect(routeAfterLog(done, 0, true, finished)).toEqual({ idx: 1, rest: false });
  });

  it('after a reload, set 2 of 3 by voice stays on the exercise (server said completed)', () => {
    const list = [ex({ logStatus: 'completed', sets: sets(1, 2) }), ex()];
    const curDone = list[0].sets.length >= list[0].prescribedSets!;
    expect(routeAfterLog(list, 0, curDone, finished)).toEqual({ idx: 0, rest: true });
  });

  // Item 10: voice follows the manual superset flow.
  it('superset: A then hand over to B with no rest; rest only after the pair', () => {
    const a = ex({ supersetGroup: 1, logStatus: 'completed', sets: sets(1) });
    const b = ex({ supersetGroup: 1 });
    expect(routeAfterLog([a, b, ex()], 0, false, finished)).toEqual({ idx: 1, rest: false });
    // B logs its set: round closed, rest, next round opens on A.
    const b1 = ex({ supersetGroup: 1, logStatus: 'completed', sets: sets(1) });
    expect(routeAfterLog([a, b1, ex()], 1, false, finished)).toEqual({ idx: 0, rest: true });
  });

  it('superset: the last round moves on to the next exercise with no rest', () => {
    const a = ex({ supersetGroup: 1, logStatus: 'completed', sets: sets(1, 2, 3) });
    const b = ex({ supersetGroup: 1, logStatus: 'completed', sets: sets(1, 2, 3) });
    expect(routeAfterLog([a, b, ex()], 1, true, finished)).toEqual({ idx: 2, rest: false });
  });

  it('superset: a partner with sets left after a reload ("completed" at 1 of 3) still gets its turn', () => {
    const a = ex({ supersetGroup: 1, logStatus: 'completed', sets: sets(1, 2) });
    const b = ex({ supersetGroup: 1, logStatus: 'completed', sets: sets(1) });
    expect(routeAfterLog([a, b], 0, false, finished)).toEqual({ idx: 1, rest: false });
  });

  it('superset: when one half is out of sets the other carries on alone', () => {
    const a = ex({ supersetGroup: 1, prescribedSets: 2, logStatus: 'completed', sets: sets(1, 2) });
    const b = ex({ supersetGroup: 1, prescribedSets: 3, logStatus: 'completed', sets: sets(1, 2) });
    expect(routeAfterLog([a, b], 1, false, finished)).toEqual({ idx: 1, rest: true });
  });
});
