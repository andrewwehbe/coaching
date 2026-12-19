import { describe, expect, it } from 'vitest';

import { buildCue } from '../../src/lib/cue';
import {
  cueAnchor,
  lastSetsFor,
  pickLastSessions,
  priorSetFor,
  topSetOf,
  type PriorLogRow,
  type PriorSetRow,
} from '../../src/lib/last-session';

const S = (n: number, w: number | null, r: number | null, unit: 'kg' | 'lb' = 'kg'): PriorSetRow => ({
  set_number: n,
  weight: w,
  unit,
  reps: r,
  rir: null,
  cardio_minutes: null,
  video_url: null,
  notes: null,
});
const log = (workoutId: string, completedAt: string, exerciseId: string, nameKey: string, sets: PriorSetRow[]): PriorLogRow => ({
  workoutId,
  completedAt,
  exerciseId,
  nameKey,
  sets,
});
const show = (sets: PriorSetRow[]) => sets.map((s) => `${s.weight}${s.unit}x${s.reps}`).join(' ');

// The real Leg Extension history behind the screenshot (Full Body 2 on
// screen; the lift also lives on Full Body 1 under the same name_key).
const KEY = 'd1::leg extension';
const FB1 = 'ex-fb1';
const FB2 = 'ex-fb2';
const history: PriorLogRow[] = [
  log('w-0908', '2026-09-08T18:10:00+00:00', FB1, KEY, [S(1, 145, 12, 'lb')]),
  log('w-0916', '2026-09-16T13:54:59.844+00:00', FB1, KEY, [S(1, 145, 6)]),
  log('w-0918', '2026-09-18T16:30:33.133+00:00', FB2, KEY, [S(1, 145, 7)]),
  log('w-0922', '2026-09-22T15:54:06.794+00:00', FB1, KEY, [S(1, 220, 8)]),
  log('w-1002', '2026-10-02T12:57:25.862+00:00', FB1, KEY, [S(1, 220, 15)]),
  log('w-1218', '2026-12-18T16:36:25.99+00:00', FB1, KEY, [
    S(1, 70, 7), S(2, 70, 8), S(3, 65, 6), S(4, 80, 8), S(5, 80, 10), S(6, 85, 5),
  ]),
];

describe('last session: Last line, prefill and cue come from one session', () => {
  const sessions = pickLastSessions(history);
  const onScreen = { id: FB2, name_key: KEY };

  it('picks the newest session of the movement, on any day of the program', () => {
    // Not the last Full Body 2 workout (09-18, 145 x 7): the 12-18 session.
    expect(sessions.get(KEY)?.workoutId).toBe('w-1218');
    expect(show(lastSetsFor(sessions, onScreen))).toBe('70kgx7 70kgx8 65kgx6 80kgx8 80kgx10 85kgx5');
  });

  it('the cue reads that session, not the heaviest set of the block', () => {
    const anchor = cueAnchor({
      pinned: false,
      allTime: { weight: 220, unit: 'kg', reps: 15 },
      lastSets: lastSetsFor(sessions, onScreen),
      blockBest: { weight: 220, unit: 'kg', reps: 15 },
    });
    expect(anchor).toEqual({ weight: 85, unit: 'kg', reps: 5 });
    expect(buildCue(anchor, { setsPrescribed: 1, repMin: 5, repMax: 8 })).toEqual({
      kind: 'keep',
      weight: 85,
      unit: 'kg',
      repsToBeat: 5,
    });
  });

  it('a one-set exercise prefills the top set, the same set the cue names', () => {
    const prior = lastSetsFor(sessions, onScreen).map((s) => ({ ...s, setNumber: s.set_number }));
    const p = priorSetFor(prior, 1, { prescribedSets: 1 });
    expect([p?.weight, p?.unit, p?.reps]).toEqual([85, 'kg', 5]);
    // Multi-set exercises still compare set N with set N.
    expect(priorSetFor(prior, 2, { prescribedSets: 3 })?.weight).toBe(70);
    // A "best set" client compares with the top set too.
    expect(priorSetFor(prior, 1, { prescribedSets: 3, bestMode: true })?.weight).toBe(85);
  });

  it("prefers the exercise's own row when the session had the lift twice", () => {
    const twice = pickLastSessions([
      log('w1', '2026-12-01T10:00:00Z', 'a', 'k', [S(1, 50, 10)]),
      log('w1', '2026-12-01T10:00:00Z', 'b', 'k', [S(1, 60, 8)]),
      log('w0', '2026-11-01T10:00:00Z', 'b', 'k', [S(1, 99, 1)]),
    ]);
    expect(show(lastSetsFor(twice, { id: 'b', name_key: 'k' }))).toBe('60kgx8');
    expect(show(lastSetsFor(twice, { id: 'zz', name_key: 'k' }))).toBe('50kgx10');
  });

  it('skips logs with no sets and sorts sets by number', () => {
    const m = pickLastSessions([
      log('new', '2026-12-02T10:00:00Z', 'a', 'k', []),
      log('old', '2026-12-01T10:00:00Z', 'a', 'k', [S(2, 40, 8), S(1, 40, 10)]),
    ]);
    expect(m.get('k')?.workoutId).toBe('old');
    expect(lastSetsFor(m, { id: 'a', name_key: 'k' }).map((s) => s.set_number)).toEqual([1, 2]);
  });
});

describe('cueAnchor fallbacks', () => {
  const allTime = { weight: 100, unit: 'kg', reps: 5 };
  const blockBest = { weight: 90, unit: 'kg', reps: 6 };
  it('a pinned best wins', () => {
    expect(cueAnchor({ pinned: true, allTime, lastSets: [S(1, 80, 8)], blockBest })).toBe(allTime);
  });
  it('no session yet: block best, then all-time', () => {
    expect(cueAnchor({ pinned: false, allTime, lastSets: [], blockBest })).toBe(blockBest);
    expect(cueAnchor({ pinned: false, allTime, lastSets: [], blockBest: null })).toBe(allTime);
    expect(cueAnchor({ pinned: false, allTime: null, lastSets: [], blockBest: null })).toBeNull();
  });
});

describe('topSetOf', () => {
  it('heaviest in kg, ties to more reps; weightless sets ignored', () => {
    expect(topSetOf([S(1, 100, 5, 'lb'), S(2, 50, 4)])?.set_number).toBe(2); // 100 lb = 45 kg
    expect(topSetOf([S(1, 60, 8), S(2, 60, 10), S(3, 60, 9)])?.set_number).toBe(2);
    expect(topSetOf([S(1, null, 10)])).toBeNull();
  });
});
