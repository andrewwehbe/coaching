import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CALVES, HACK, LEG_EXT, WORKOUT } from './fixtures';

// ---- Mocks: no database, no real session. ----
const cookieValue = { current: 'session-token' as string | null };
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'coaching_session' && cookieValue.current ? { value: cookieValue.current } : undefined,
  }),
}));
vi.mock('@/lib/auth', () => ({ SESSION_COOKIE: 'coaching_session' }));
vi.mock('@/lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const guard = { result: null as unknown };
vi.mock('@/lib/workout-guard', () => ({ loadClientWorkout: vi.fn(async () => guard.result) }));
const dayExercises = { ids: [HACK] as string[] };
const NAMES: Record<string, string> = { [HACK]: 'Hack Squat', [LEG_EXT]: 'Leg Extension', [CALVES]: 'Standing Calf Raise' };
vi.mock('@/lib/supabase', () => ({
  db: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          in: async (_col: string, ids: string[]) => ({
            data: ids.filter((i) => dayExercises.ids.includes(i)).map((id) => ({ id, name: NAMES[id] })),
          }),
        }),
      }),
    }),
  }),
}));
// after() needs a request scope; collect the callbacks and run them by hand.
const afterFns: Array<() => unknown> = [];
vi.mock('next/server', async (orig) => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => {
    afterFns.push(fn);
  },
}));
const pushes: Array<{ title: string; body: string }> = [];
vi.mock('@/lib/push', () => ({
  sendPushToCoach: async (p: { title: string; body: string }) => {
    pushes.push(p);
  },
}));
const runAfter = async () => {
  for (const fn of afterFns.splice(0)) await fn();
};
const markVoiceLogged = vi.fn(async (_o: unknown) => {});
const writeVoiceLogs = vi.fn(async (_r: unknown[]) => {});
vi.mock('@/lib/voice/voice-log', () => ({
  markVoiceLogged: (o: unknown) => markVoiceLogged(o),
  writeVoiceLogs: (r: unknown[]) => writeVoiceLogs(r),
}));

import { POST } from '../../src/app/api/client/voice/logged/route';

const OWNED = {
  user: { type: 'client', id: 'client-1', name: 'Andrew', greetingName: 'Andrew', active: true },
  actor: 'client',
  workout: { id: WORKOUT, clientId: 'client-1', dayId: 'day-1', startedAt: '', completedAt: '2026-12-17T10:00:00Z', isDeload: false },
};
const ID1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const final = {
  sets: [{ exerciseId: HACK, setNumber: 2, weight: 75, unit: 'kg', reps: 6, rir: null }],
  skips: [],
  pains: [],
};
const draft = {
  sets: [{ exerciseId: HACK, setNumber: 2, weight: 75, unit: 'kg', reps: 6, minutes: null, note: null }],
  skips: [],
  pains: [],
  questions: [],
};
const call = (b: unknown) =>
  POST(new Request('http://localhost/api/client/voice/logged', { method: 'POST', body: JSON.stringify(b) }));

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'on');
  cookieValue.current = 'session-token';
  guard.result = OWNED;
  markVoiceLogged.mockClear();
  writeVoiceLogs.mockClear();
  dayExercises.ids = [HACK];
  afterFns.length = 0;
  pushes.length = 0;
});

describe('POST /api/client/voice/logged', () => {
  it('401 without a session or for someone else\'s workout', async () => {
    cookieValue.current = null;
    expect((await call({ workoutId: WORKOUT, ids: [], final })).status).toBe(401);
    cookieValue.current = 'x';
    guard.result = null;
    expect((await call({ workoutId: WORKOUT, ids: [], final })).status).toBe(401);
    expect(markVoiceLogged).not.toHaveBeenCalled();
  });

  it('marks the server-parsed turns logged, scoped to the client and workout (even after finishing)', async () => {
    const res = await call({ workoutId: WORKOUT, ids: [ID1], final });
    expect(res.status).toBe(200);
    expect(markVoiceLogged).toHaveBeenCalledWith({ ids: [ID1], clientId: 'client-1', workoutId: WORKOUT, final });
    expect(writeVoiceLogs).not.toHaveBeenCalled();
  });

  it('writes offline turns as parser "offline", logged, dropping foreign exercise ids', async () => {
    await call({
      workoutId: WORKOUT,
      ids: [],
      offline: [
        { id: ID1, transcript: '75 for 6', exerciseId: HACK, draft, createdAt: '2026-12-17T09:00:00.000Z' },
        { id: ID2, transcript: '80 for 5', exerciseId: LEG_EXT, draft },
      ],
      final,
    });
    const rows = writeVoiceLogs.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r.id, r.parser, r.exerciseId, r.clientId])).toEqual([
      [ID1, 'offline', HACK, 'client-1'],
      [ID2, 'offline', null, 'client-1'],
    ]);
    expect(rows[0].loggedAt).toEqual(expect.any(String));
    expect(rows[0].final).toEqual(final);
  });

  it('sends ONE coach push summing up pain, sets, a note and a skip (pain first)', async () => {
    dayExercises.ids = [HACK, CALVES];
    const res = await call({
      workoutId: WORKOUT,
      ids: [],
      final: {
        sets: [
          { exerciseId: HACK, setNumber: 2, weight: 75, unit: 'kg', reps: 6, rir: null, notes: 'felt easy', voiceNote: true },
          { exerciseId: HACK, setNumber: 3, weight: 75, unit: 'kg', reps: 6, rir: null },
          { exerciseId: HACK, setNumber: 4, weight: 75, unit: 'kg', reps: 5, rir: null },
        ],
        skips: [{ exerciseId: CALVES, reason: 'machine taken' }],
        pains: [{ exerciseId: HACK, setNumber: 3, note: 'Knee pain' }],
      },
    });
    expect(res.status).toBe(200);
    await runAfter();
    expect(pushes).toEqual([
      {
        title: 'Voice log',
        body: '🎙 Andrew · Hack Squat: knee pain · 3 sets · "felt easy" · skipped Standing Calf Raise',
        url: '/coach',
      },
    ]);
  });

  it('no push for plain sets (they never pushed before)', async () => {
    await call({ workoutId: WORKOUT, ids: [ID1], final });
    await runAfter();
    expect(pushes).toEqual([]);
  });

  it('no push when the coach logs a PT client', async () => {
    guard.result = { ...OWNED, actor: 'coach' };
    await call({
      workoutId: WORKOUT,
      ids: [],
      final: { ...final, pains: [{ exerciseId: HACK, setNumber: null, note: 'Knee pain' }] },
    });
    await runAfter();
    expect(pushes).toEqual([]);
  });

  it('400 only without a valid workout id', async () => {
    expect((await call({ ids: [], final })).status).toBe(400);
    expect((await call({ workoutId: 'nope', ids: [], final })).status).toBe(400);
    expect((await call(null)).status).toBe(400);
  });

  // The queue drops a 4xx for good, and this call carries the pain push.
  it('offline "2000 for 5, knee hurts": the bad row is dropped, the turn kept, the knee still pushed', async () => {
    const res = await call({
      workoutId: WORKOUT,
      ids: [],
      offline: [
        {
          id: ID1,
          transcript: '2000 for 5, knee hurts',
          exerciseId: HACK,
          draft: {
            sets: [{ exerciseId: HACK, setNumber: 2, weight: 2000, unit: 'kg', reps: 5, minutes: null, note: null }],
            skips: [],
            pains: [{ exerciseId: HACK, setNumber: null, note: 'Knee hurts' }],
            questions: [],
          },
        },
      ],
      final: { sets: [], skips: [], pains: [{ exerciseId: HACK, setNumber: null, note: 'Knee hurts' }] },
    });
    expect(res.status).toBe(200);
    const rows = writeVoiceLogs.mock.calls[0][0] as Array<{ draft: { sets: unknown[]; pains: unknown[] } }>;
    expect(rows[0].draft.sets).toEqual([]);
    expect(rows[0].draft.pains).toHaveLength(1);
    await runAfter();
    expect(pushes.map((p) => p.body)).toEqual(['🎙 Andrew · Hack Squat: knee hurts']);
  });

  it('bad ids and broken turns are dropped; too many are clamped; over-long text is clipped', async () => {
    const turn = (i: number) => ({
      id: `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`,
      transcript: 'x',
      exerciseId: HACK,
      draft,
    });
    const res = await call({
      workoutId: WORKOUT,
      ids: ['nope', ID1, ID1, ...Array.from({ length: 30 }, (_, i) => `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, '0')}`)],
      offline: [{ id: 'bad', transcript: 'x', exerciseId: HACK, draft }, ...Array.from({ length: 25 }, (_, i) => turn(i))],
      final: { ...final, skips: [{ exerciseId: CALVES, reason: 'r'.repeat(900) }] },
    });
    expect(res.status).toBe(200);
    const marked = markVoiceLogged.mock.calls[0][0] as { ids: string[]; final: { skips: Array<{ reason: string }> } };
    expect(marked.ids).toHaveLength(20);
    expect(marked.ids[0]).toBe(ID1);
    expect(marked.final.skips[0].reason).toHaveLength(500);
    expect((writeVoiceLogs.mock.calls[0][0] as unknown[]).length).toBe(20);
  });
});
