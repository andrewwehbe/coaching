import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HACK, LEG_EXT, WORKOUT } from './fixtures';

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
vi.mock('@/lib/supabase', () => ({
  db: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          in: async (_col: string, ids: string[]) => ({
            data: ids.filter((i) => dayExercises.ids.includes(i)).map((id) => ({ id })),
          }),
        }),
      }),
    }),
  }),
}));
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

  it('400 on a bad payload', async () => {
    expect((await call({ workoutId: WORKOUT, ids: ['nope'], final })).status).toBe(400);
  });
});
