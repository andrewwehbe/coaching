import { describe, expect, it, vi } from 'vitest';

import { CALVES, CURL, HACK, LEG_EXT, TREAD, WORKOUT } from './fixtures';
import { painReason, parseBatchBody, runWorkoutBatch, type BatchDeps, type WriteResult } from '../../src/lib/voice/batch';

const LOG = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const OFF = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const STRANGER = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';

const s = (setNumber: number, o: Record<string, unknown> = {}) => ({ setNumber, weight: 72.5, unit: 'kg', reps: 8, ...o });

describe('parseBatchBody (lenient)', () => {
  it('null only without a valid workout id', () => {
    expect(parseBatchBody(null)).toBeNull();
    expect(parseBatchBody({ workoutId: 'nope', items: [] })).toBeNull();
    expect(parseBatchBody({ workoutId: WORKOUT })).toEqual({ workoutId: WORKOUT, logIds: [], offline: [], items: [], dropped: [] });
  });

  it('drops bad items and sets, keeps the good ones, reports what it dropped', () => {
    const b = parseBatchBody({
      workoutId: WORKOUT,
      logIds: [LOG, LOG, 'bad'],
      offline: [{ id: OFF, transcript: 'hack 72.5 for 8', draft: { garbage: true } }, { id: 'x', transcript: '' }],
      items: [
        { exerciseId: HACK, sets: [s(1), s(2, { weight: 2000 }), s(2, { reps: 7 }), s(1, { reps: 9 })] },
        { exerciseId: 'not-a-uuid', sets: [s(1)] },
        { exerciseId: CALVES, sets: [], skip: { reason: 'machine taken' } },
        { exerciseId: LEG_EXT, sets: [], pain: { setNumber: 2, note: 'Knee pain' }, skip: { reason: '' } },
        { exerciseId: HACK, sets: [s(3)] },
      ],
    })!;
    expect(b.logIds).toEqual([LOG]);
    expect(b.offline).toEqual([{ id: OFF, transcript: 'hack 72.5 for 8', draft: { sets: [], skips: [], pains: [], questions: [] } }]);
    const hack = b.items.find((i) => i.exerciseId === HACK)!;
    // Same set number again replaces; a later item for the same exercise merges.
    expect(hack.sets.map((x) => [x.setNumber, x.reps])).toEqual([[1, 9], [2, 7], [3, 8]]);
    expect(b.items.find((i) => i.exerciseId === CALVES)!.skip).toEqual({ reason: 'machine taken' });
    expect(b.items.find((i) => i.exerciseId === LEG_EXT)!.pain).toEqual({ setNumber: 2, note: 'Knee pain' });
    expect(b.dropped.map((d) => d.what).sort()).toEqual(['item', 'logId', 'offline', 'set', 'skip']);
  });

  it('clips an over-long note instead of refusing the set', () => {
    const b = parseBatchBody({ workoutId: WORKOUT, items: [{ exerciseId: HACK, sets: [s(1, { notes: 'x'.repeat(3000) })] }] })!;
    expect(b.items[0].sets[0].notes).toHaveLength(2000);
    expect(b.dropped).toEqual([]);
  });
});

/** Fake writers over an in-memory store keyed like the DB uniques. */
function fakeDb(opts: { set?: (b: Record<string, unknown>) => WriteResult } = {}) {
  const sets = new Map<string, Record<string, unknown>>(); // exercise:set -> row (upsert)
  const logs = new Map<string, string>(); // exercise -> status (upsert)
  const calls: string[] = [];
  const deps: BatchDeps = {
    exercisesOf: vi.fn(async (ids: string[]) => {
      const day = new Map([
        [LEG_EXT, { name: 'Leg Extension', isCardio: false }],
        [HACK, { name: 'Hack Squat', isCardio: false }],
        [CURL, { name: 'Seated Hamstring Curl', isCardio: false }],
        [CALVES, { name: 'Standing Calf Raise', isCardio: false }],
        [TREAD, { name: 'Treadmill', isCardio: true }],
      ]);
      return new Map(ids.filter((id) => day.has(id)).map((id) => [id, day.get(id)!]));
    }),
    logSet: vi.fn(async (b) => {
      calls.push(`set ${b.exerciseId === HACK ? 'H' : String(b.exerciseId).slice(0, 2)}${b.setNumber}`);
      const r = opts.set?.(b);
      if (r) return r;
      sets.set(`${b.exerciseId}:${b.setNumber}`, b);
      if (logs.get(b.exerciseId as string) !== 'pain') logs.set(b.exerciseId as string, 'completed');
      return { status: 200, body: { ok: true, pr: b.weight === 100 ? { message: 'New best: 100 kg x 8' } : null } };
    }),
    skip: vi.fn(async (b) => {
      calls.push(`skip ${b.exerciseId}`);
      logs.set(b.exerciseId, 'skipped');
      return { status: 200, body: { ok: true } };
    }),
    pain: vi.fn(async (b) => {
      calls.push(`pain ${b.exerciseId}`);
      // proceed: true never undoes a skip (pain route rule).
      if (logs.get(b.exerciseId) !== 'skipped') logs.set(b.exerciseId, 'completed');
      return { status: 200, body: { ok: true } };
    }),
  };
  return { deps, sets, logs, calls };
}

const body = (items: unknown[], extra: Record<string, unknown> = {}) => parseBatchBody({ workoutId: WORKOUT, items, ...extra })!;

describe('runWorkoutBatch', () => {
  it('logs sets in set order per exercise, then skips, then pain; voice source; PRs collected', async () => {
    const db = fakeDb();
    const r = await runWorkoutBatch(
      body([
        { exerciseId: HACK, sets: [s(2), s(1, { weight: 100 })], pain: { setNumber: 2, note: 'Knee pain' } },
        { exerciseId: CALVES, sets: [], skip: { reason: 'Machine taken' } },
      ]),
      db.deps,
    );
    expect(db.calls).toEqual(['set H1', 'set H2', `skip ${CALVES}`, `pain ${HACK}`]);
    expect(db.deps.logSet).toHaveBeenCalledWith(expect.objectContaining({ source: 'voice', exerciseId: HACK, setNumber: 1 }));
    expect(db.deps.pain).toHaveBeenCalledWith({ exerciseId: HACK, reason: 'Set 2: Knee pain', pain_type: null, proceed: true, source: 'voice' });
    expect(db.deps.skip).toHaveBeenCalledWith({ exerciseId: CALVES, reason: 'Machine taken', source: 'voice' });
    expect(r.logged).toEqual([{ exerciseId: HACK, setNumber: 1 }, { exerciseId: HACK, setNumber: 2 }]);
    expect(r.prs).toEqual([{ exerciseId: HACK, setNumber: 1, message: 'New best: 100 kg x 8' }]);
    expect(r.final.skips).toEqual([{ exerciseId: CALVES, reason: 'Machine taken' }]);
    expect(r.final.pains).toEqual([{ exerciseId: HACK, setNumber: 2, note: 'Knee pain' }]);
    expect(r.failed).toEqual([]);
    expect(r.unauthorized).toBe(false);
  });

  it('replaying the same batch writes the same rows: no double sets, a skip stays a skip', async () => {
    const db = fakeDb();
    const b = body([
      { exerciseId: HACK, sets: [s(1), s(2), s(3, { reps: 7 })] },
      { exerciseId: CURL, sets: [s(1, { weight: 120, unit: 'lb' })] },
      { exerciseId: CALVES, sets: [], skip: { reason: 'Skipped' }, pain: { setNumber: null, note: 'Calf pain' } },
    ]);
    await runWorkoutBatch(b, db.deps);
    const first = JSON.stringify([...db.sets.entries()]);
    await runWorkoutBatch(b, db.deps);
    expect(db.sets.size).toBe(4);
    expect(JSON.stringify([...db.sets.entries()])).toBe(first);
    expect(db.logs.get(CALVES)).toBe('skipped');
  });

  it('drops an exercise that is not in the workout, keeps the rest', async () => {
    const db = fakeDb();
    const r = await runWorkoutBatch(body([{ exerciseId: STRANGER, sets: [s(1)] }, { exerciseId: HACK, sets: [s(1)] }]), db.deps);
    expect(r.logged).toEqual([{ exerciseId: HACK, setNumber: 1 }]);
    expect(r.dropped).toEqual([{ exerciseId: STRANGER, setNumber: null, what: 'item', reason: 'Exercise not in this workout' }]);
    expect(db.deps.logSet).toHaveBeenCalledTimes(1);
  });

  it('a skipped exercise logs no sets; incomplete rows are held back; cardio sends minutes only', async () => {
    const db = fakeDb();
    const r = await runWorkoutBatch(
      body([
        { exerciseId: CALVES, sets: [s(1)], skip: { reason: 'Skipped' } },
        { exerciseId: HACK, sets: [s(1, { reps: null })] },
        { exerciseId: TREAD, sets: [{ setNumber: 1, cardioMinutes: 20, weight: 5, reps: 5, unit: 'kg' }, { setNumber: 2, weight: 5, reps: 5 }] },
      ]),
      db.deps,
    );
    expect(db.deps.logSet).toHaveBeenCalledTimes(1);
    expect(db.deps.logSet).toHaveBeenCalledWith({ exerciseId: TREAD, setNumber: 1, cardioMinutes: 20, source: 'voice' });
    expect(r.dropped.map((d) => `${d.exerciseId === CALVES ? 'CA' : d.exerciseId === HACK ? 'H' : 'T'}${d.setNumber}:${d.reason}`).sort()).toEqual([
      'CA1:Exercise skipped',
      'H1:Weight or reps missing',
      'T2:Minutes missing',
    ]);
  });

  it('a 4xx write is dropped and reported; a 5xx or a throw is a transient failure', async () => {
    const db = fakeDb({
      set: (b) =>
        b.setNumber === 1
          ? { status: 400, body: { error: 'Exercise not in this workout' } }
          : b.setNumber === 2
            ? { status: 500, body: { error: 'Failed to save set' } }
            : b.setNumber === 3
              ? (() => {
                  throw new Error('socket');
                })()
              : undefined!,
    });
    const r = await runWorkoutBatch(body([{ exerciseId: HACK, sets: [s(1), s(2), s(3), s(4)] }]), db.deps);
    expect(r.dropped).toEqual([{ exerciseId: HACK, setNumber: 1, what: 'set', reason: 'Exercise not in this workout' }]);
    expect(r.failed).toEqual([
      { exerciseId: HACK, setNumber: 2, what: 'set', status: 500 },
      { exerciseId: HACK, setNumber: 3, what: 'set', status: 503 },
    ]);
    expect(r.logged).toEqual([{ exerciseId: HACK, setNumber: 4 }]);
  });

  it('a 401 from a write stops the batch', async () => {
    const db = fakeDb({ set: () => ({ status: 401, body: { error: 'Unauthorized' } }) });
    const r = await runWorkoutBatch(body([{ exerciseId: HACK, sets: [s(1), s(2)] }, { exerciseId: CALVES, sets: [], skip: { reason: 'x' } }]), db.deps);
    expect(r.unauthorized).toBe(true);
    expect(db.deps.skip).not.toHaveBeenCalled();
    expect(db.deps.logSet).toHaveBeenCalledTimes(1);
  });

  it('final marks only notes said now (voiceNote), in request order', async () => {
    const db = fakeDb();
    const r = await runWorkoutBatch(
      body([
        { exerciseId: LEG_EXT, sets: [s(3, { notes: 'old note' })] },
        { exerciseId: HACK, sets: [s(1, { notes: 'felt easy', voiceNote: true })] },
      ]),
      db.deps,
    );
    expect(r.final.sets.map((x) => [x.exerciseId, x.voiceNote ?? false])).toEqual([[LEG_EXT, false], [HACK, true]]);
    // voiceNote is bookkeeping, never sent to the set route.
    expect(db.deps.logSet).toHaveBeenCalledWith(expect.not.objectContaining({ voiceNote: true }));
  });

  it('nothing to do = no database read', async () => {
    const db = fakeDb();
    const r = await runWorkoutBatch(body([]), db.deps);
    expect(r.logged).toEqual([]);
    expect(db.deps.exercisesOf).not.toHaveBeenCalled();
  });

  it('painReason matches the voice sheet', () => {
    expect(painReason({ setNumber: 2, note: 'Knee pain' })).toBe('Set 2: Knee pain');
    expect(painReason({ setNumber: null, note: 'Knee pain' })).toBe('Knee pain');
  });
});
