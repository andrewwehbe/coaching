import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CALVES, CURL, HACK, LEG_EXT, legsDay, TREAD, WORKOUT } from './fixtures';

// ---- Mocks: no network, no database, no real session. ----
const cookieValue = { current: 'session-token' as string | null };
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'coaching_session' && cookieValue.current ? { value: cookieValue.current } : undefined),
  }),
}));
vi.mock('@/lib/auth', () => ({ SESSION_COOKIE: 'coaching_session' }));
vi.mock('@/lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const guard = { result: null as unknown };
vi.mock('@/lib/workout-guard', () => ({ loadOpenClientWorkout: vi.fn(async () => guard.result) }));
const rate = { result: { ok: true, retryAfterSec: 0, reason: null } as { ok: boolean; retryAfterSec: number; reason: 'burst' | 'day' | null } };
const takeVoiceToken = vi.fn(async (_id: string) => rate.result);
vi.mock('@/lib/voice/rate-limit', () => ({
  takeVoiceToken: (id: string) => takeVoiceToken(id),
  rateLimitMessage: (r: string | null) => (r === 'day' ? 'daily limit message' : 'burst limit message'),
}));
const loadCtx = vi.fn(async (_c: unknown, _o: unknown) => legsDay() as unknown);
vi.mock('@/lib/voice/load-context', () => ({ loadVoiceContext: (c: unknown, o: unknown) => loadCtx(c, o) }));

const writeVoiceLogs = vi.fn(async (_rows: unknown[]) => {});
const voiceLogsState = vi.fn(async (_o: unknown) => ({ found: 0, logged: 0 }));
const claimVoiceLogs = vi.fn(async (_o: unknown) => 1);
vi.mock('@/lib/voice/voice-log', () => ({
  writeVoiceLogs: (r: unknown[]) => writeVoiceLogs(r),
  voiceLogsState: (o: unknown) => voiceLogsState(o),
  claimVoiceLogs: (o: unknown) => claimVoiceLogs(o),
}));
vi.mock('next/server', async (orig) => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => fn(),
}));
const claude = { available: true, impl: vi.fn() };
vi.mock('@/lib/voice/claude-parser', () => ({
  claudeAvailable: () => claude.available,
  parseWorkoutVoice: (...a: unknown[]) => claude.impl(...a),
}));
const queueSummaryPush = vi.fn();
vi.mock('@/lib/voice/summary-push', () => ({ queueSummaryPush: (...a: unknown[]) => queueSummaryPush(...a) }));

const DAY = new Map([
  [LEG_EXT, { id: LEG_EXT, name: 'Leg Extension', is_cardio: false }],
  [HACK, { id: HACK, name: 'Hack Squat', is_cardio: false }],
  [CURL, { id: CURL, name: 'Seated Hamstring Curl', is_cardio: false }],
  [CALVES, { id: CALVES, name: 'Standing Calf Raise', is_cardio: false }],
  [TREAD, { id: TREAD, name: 'Treadmill', is_cardio: true }],
]);
const dbFail = { on: false };
vi.mock('@/lib/supabase', () => ({
  db: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          in: async (_c: string, ids: string[]) =>
            dbFail.on ? { data: null, error: new Error('db down') } : { data: ids.filter((i) => DAY.has(i)).map((i) => DAY.get(i)), error: null },
        }),
      }),
    }),
  }),
}));

// The existing write routes, called in-process by log-workout.
const { writes, setStatus, handler } = vi.hoisted(() => {
  const writes: Array<{ path: string; url: string; id: string; body: Record<string, unknown> }> = [];
  const setStatus = { fn: (_b: Record<string, unknown>) => 200 };
  const handler = (path: string) => async (req: Request, props: { params: Promise<{ id: string }> }) => {
    const body = (await req.json()) as Record<string, unknown>;
    writes.push({ path, url: req.url, id: (await props.params).id, body });
    const status = path === 'set' ? setStatus.fn(body) : 200;
    return Response.json(status === 200 ? { ok: true, pr: body.weight === 100 ? { message: 'PR!' } : null } : { error: 'nope' }, { status });
  };
  return { writes, setStatus, handler };
});
vi.mock('@/app/api/client/workout/[id]/set/route', () => ({ POST: handler('set') }));
vi.mock('@/app/api/client/workout/[id]/skip/route', () => ({ POST: handler('skip') }));
vi.mock('@/app/api/client/workout/[id]/pain/route', () => ({ POST: handler('pain') }));

import { POST as parseWorkout } from '../../src/app/api/client/voice/parse-workout/route';
import { POST as logWorkout } from '../../src/app/api/client/voice/log-workout/route';
import { MAX_TRANSCRIPT_CHARS } from '../../src/lib/voice/config';

const OWNED = {
  user: { type: 'client', id: 'client-1', name: 'Andrew', greetingName: 'Andrew', active: true },
  actor: 'client',
  workout: { id: WORKOUT, clientId: 'client-1', dayId: 'day-1', startedAt: '', completedAt: null, isDeload: false },
};
const LOG = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const OFF = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';

const post = (route: (r: Request) => Promise<Response>, url: string, b: unknown) =>
  route(new Request(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(b) }));

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'on');
  cookieValue.current = 'session-token';
  guard.result = OWNED;
  rate.result = { ok: true, retryAfterSec: 0, reason: null };
  takeVoiceToken.mockClear();
  loadCtx.mockClear();
  writeVoiceLogs.mockClear();
  voiceLogsState.mockReset();
  voiceLogsState.mockImplementation(async () => ({ found: 0, logged: 0 }));
  claimVoiceLogs.mockReset();
  claimVoiceLogs.mockImplementation(async () => 1);
  claude.available = true;
  claude.impl = vi.fn();
  queueSummaryPush.mockClear();
  writes.length = 0;
  setStatus.fn = () => 200;
  dbFail.on = false;
});
afterEach(() => vi.unstubAllEnvs());

// ---------------------------------------------------------------------------

describe('POST /api/client/voice/parse-workout', () => {
  const body = (o: Record<string, unknown> = {}) => ({
    workoutId: WORKOUT,
    transcript: 'leg extension 145 for 7 and 150 for 6, then hack squat 72.5 for 8, 8 and 7, skip calf raises',
    defaultUnit: 'kg',
    ...o,
  });
  const call = (b: unknown) => post(parseWorkout, '/api/client/voice/parse-workout', b);

  it('same gate as voice/parse: flag 404, cookie 401, body 400, ownership 401, rate 429', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'true');
    expect((await call(body())).status).toBe(404);
    vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'on');
    cookieValue.current = null;
    expect((await call(body())).status).toBe(401);
    cookieValue.current = 'session-token';
    expect((await call(body({ transcript: '' }))).status).toBe(400);
    expect((await call(body({ transcript: 'x'.repeat(MAX_TRANSCRIPT_CHARS + 1) }))).status).toBe(400);
    guard.result = null;
    expect((await call(body())).status).toBe(401);
    guard.result = OWNED;
    rate.result = { ok: false, retryAfterSec: 42, reason: 'burst' };
    const limited = await call(body());
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('42');
    expect(claude.impl).not.toHaveBeenCalled();
  });

  it('returns the Haiku parse and keeps the turn (exercise null) with its cost', async () => {
    const parse = { items: [{ exerciseId: HACK, exerciseName: 'Hack Squat', sets: [] }], unmatched: [] };
    claude.impl.mockResolvedValue({ parse, usage: { inputTokens: 2600, outputTokens: 260 } });
    const res = await call(body());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ parse, source: 'claude' });
    expect(json.logId).toMatch(/^[0-9a-f-]{36}$/);
    expect(loadCtx.mock.calls[0][1]).toEqual({ currentSetNumber: 1, defaultUnit: 'kg', clientLogged: undefined });
    const row = (writeVoiceLogs.mock.calls[0][0] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({ id: json.logId, exerciseId: null, parser: 'claude', inputTokens: 2600, outputTokens: 260 });
    expect((row.draft as { questions: unknown[] }).questions).toEqual([]);
    expect(takeVoiceToken).toHaveBeenCalledWith('client-1');
  });

  it('falls back to the local workout parser when Haiku fails', async () => {
    claude.impl.mockRejectedValue(new Error('timeout'));
    const res = await call(body());
    const json = await res.json();
    expect(json.source).toBe('local');
    expect(json.parse.items.map((i: { exerciseName: string }) => i.exerciseName)).toEqual(['Leg Extension', 'Hack Squat', 'Standing Calf Raise']);
    // Mid workout: hack squat has 1 done, so the 3 new sets are 2-4.
    expect(json.parse.items[1].sets.map((x: { setNumber: number }) => x.setNumber)).toEqual([2, 3, 4]);
  });

  it('passes a cleaned draft on a correction (exercises from elsewhere dropped)', async () => {
    claude.impl.mockResolvedValue({ parse: { items: [], unmatched: [] }, usage: { inputTokens: 1, outputTokens: 1 } });
    const set = { setNumber: 2, weight: 75, unit: 'kg', reps: 6, minutes: null, rir: null, note: null };
    await call(
      body({
        transcript: 'no, 7',
        draft: {
          items: [
            { exerciseId: HACK, exerciseName: 'whatever', sets: [set] },
            { exerciseId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c', exerciseName: 'Bench', sets: [set] },
          ],
          unmatched: [],
        },
      }),
    );
    const draft = claude.impl.mock.calls[0][2];
    expect(draft.items).toEqual([{ exerciseId: HACK, exerciseName: 'Hack Squat', sets: [set] }]);
  });

  it('400 when the workout has no exercises', async () => {
    loadCtx.mockResolvedValueOnce(null);
    expect((await call(body())).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------

describe('POST /api/client/voice/log-workout', () => {
  const s = (setNumber: number, o: Record<string, unknown> = {}) => ({ setNumber, weight: 72.5, unit: 'kg', reps: 8, ...o });
  const body = (o: Record<string, unknown> = {}) => ({
    workoutId: WORKOUT,
    logIds: [LOG],
    items: [
      { exerciseId: LEG_EXT, sets: [s(1, { weight: 100 }), s(2)] },
      { exerciseId: HACK, sets: [s(1)], pain: { setNumber: 1, note: 'Knee pain' } },
      { exerciseId: CALVES, sets: [], skip: { reason: 'Machine taken' } },
    ],
    ...o,
  });
  const call = (b: unknown) => post(logWorkout, '/api/client/voice/log-workout', b);

  it('gate: flag 404, cookie 401, no workout id 400, ownership 401', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', '');
    expect((await call(body())).status).toBe(404);
    vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'on');
    cookieValue.current = null;
    expect((await call(body())).status).toBe(401);
    cookieValue.current = 'session-token';
    expect((await call(body({ workoutId: 'nope' }))).status).toBe(400);
    guard.result = null;
    expect((await call(body())).status).toBe(401);
    expect(writes).toEqual([]);
  });

  it('rate limited = 503 (the offline queue keeps it), nothing written', async () => {
    rate.result = { ok: false, retryAfterSec: 30, reason: 'burst' };
    const res = await call(body());
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(writes).toEqual([]);
  });

  it('logs through the existing set/skip/pain routes, in order, then stamps the turns and pushes once', async () => {
    const res = await call(body());
    expect(res.status).toBe(200);
    const json = await res.json();
    const order = writes.map((w) => `${w.path}:${w.body.exerciseId === LEG_EXT ? 'LE' : w.body.exerciseId === HACK ? 'H' : 'CA'}${w.body.setNumber ?? ''}`);
    // Sets first (each exercise in set order; exercises run side by side), then skips, then pain.
    expect(order.slice(0, 3).sort()).toEqual(['set:H1', 'set:LE1', 'set:LE2']);
    expect(order.indexOf('set:LE1')).toBeLessThan(order.indexOf('set:LE2'));
    expect(order.slice(3)).toEqual(['skip:CA', 'pain:H']);
    expect(writes.every((w) => w.body.source === 'voice' && w.id === WORKOUT)).toBe(true);
    expect(writes[0].url).toMatch(new RegExp(`/api/client/workout/${WORKOUT}/set$`));
    expect(writes.find((w) => w.path === 'pain')!.body).toMatchObject({ reason: 'Set 1: Knee pain', proceed: true });
    expect(json).toMatchObject({
      ok: true,
      logged: [{ exerciseId: LEG_EXT, setNumber: 1 }, { exerciseId: LEG_EXT, setNumber: 2 }, { exerciseId: HACK, setNumber: 1 }],
      skipped: [CALVES],
      pains: [HACK],
      prs: [{ exerciseId: LEG_EXT, setNumber: 1, message: 'PR!' }],
      dropped: [],
    });
    expect(claimVoiceLogs).toHaveBeenCalledWith(expect.objectContaining({ ids: [LOG], clientId: 'client-1', workoutId: WORKOUT }));
    expect(queueSummaryPush).toHaveBeenCalledTimes(1);
    expect(queueSummaryPush.mock.calls[0][0]).toBe('Andrew');
    expect(queueSummaryPush.mock.calls[0][2].sets).toHaveLength(3);
    expect(takeVoiceToken).toHaveBeenCalledWith('client-1');
  });

  it('a replay whose turns are already logged writes nothing and pushes nothing', async () => {
    voiceLogsState.mockResolvedValue({ found: 1, logged: 1 });
    const res = await call(body());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, replay: true });
    expect(writes).toEqual([]);
    expect(claimVoiceLogs).not.toHaveBeenCalled();
    expect(queueSummaryPush).not.toHaveBeenCalled();
  });

  it('a racing twin that claims nothing stays quiet', async () => {
    voiceLogsState.mockResolvedValue({ found: 1, logged: 0 });
    claimVoiceLogs.mockResolvedValue(0);
    expect((await call(body())).status).toBe(200);
    expect(queueSummaryPush).not.toHaveBeenCalled();
  });

  it('a transient write failure = 503, turns left unstamped (the queue retries the idempotent batch)', async () => {
    setStatus.fn = (b) => (b.setNumber === 2 ? 500 : 200);
    const res = await call(body());
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.failed).toEqual([{ exerciseId: LEG_EXT, setNumber: 2, what: 'set', status: 500 }]);
    expect(claimVoiceLogs).not.toHaveBeenCalled();
    expect(queueSummaryPush).not.toHaveBeenCalled();
  });

  it('503 when the exercise check cannot run', async () => {
    dbFail.on = true;
    expect((await call(body())).status).toBe(503);
    expect(writes).toEqual([]);
  });

  it('401 when a write says the session cannot act on the workout', async () => {
    setStatus.fn = () => 401;
    expect((await call(body())).status).toBe(401);
    expect(claimVoiceLogs).not.toHaveBeenCalled();
  });

  it('drops bad items (not in this workout, out of range) and logs the rest', async () => {
    const res = await call(
      body({
        items: [
          { exerciseId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c', sets: [s(1)] },
          { exerciseId: HACK, sets: [s(1), s(2, { weight: 9999 })] },
          { exerciseId: 'garbage', sets: [] },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.logged).toEqual([{ exerciseId: HACK, setNumber: 1 }]);
    expect(json.dropped.map((d: { what: string; reason: string }) => `${d.what}:${d.reason}`).sort()).toEqual([
      'item:Bad exercise id',
      'item:Exercise not in this workout',
      'set:Set values out of range',
    ]);
  });

  it('a 400 from the set route drops that set only', async () => {
    setStatus.fn = (b) => (b.setNumber === 2 ? 400 : 200);
    const json = await (await call(body())).json();
    expect(json.dropped).toEqual([{ exerciseId: LEG_EXT, setNumber: 2, what: 'set', reason: 'nope' }]);
    expect(json.logged).toHaveLength(2);
  });

  it('writes offline turns as logged rows; the coach driving a PT session gets no push', async () => {
    guard.result = { ...OWNED, actor: 'coach' };
    await call(body({ logIds: [], offline: [{ id: OFF, transcript: 'hack 72.5 for 8', draft: { sets: [], skips: [], pains: [], questions: [] } }] }));
    expect(voiceLogsState).toHaveBeenCalledWith({ ids: [OFF], clientId: 'client-1', workoutId: WORKOUT });
    const rows = writeVoiceLogs.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ id: OFF, parser: 'offline', exerciseId: null, workoutId: WORKOUT });
    expect(rows[0].loggedAt).toEqual(expect.any(String));
    expect(queueSummaryPush).not.toHaveBeenCalled();
  });

  it('nothing saved = turns not stamped', async () => {
    const res = await call(body({ items: [{ exerciseId: HACK, sets: [s(1, { reps: null })] }] }));
    expect(res.status).toBe(200);
    expect(claimVoiceLogs).not.toHaveBeenCalled();
    expect(queueSummaryPush).not.toHaveBeenCalled();
  });
});
