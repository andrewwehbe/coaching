import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HACK, legsDay, WORKOUT } from './fixtures';

// ---- Mocks: no network, no database, no real session. ----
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
vi.mock('@/lib/workout-guard', () => ({
  loadOpenClientWorkout: vi.fn(async () => guard.result),
}));

const loadCtx = vi.fn(async () => legsDay());
vi.mock('@/lib/voice/load-context', () => ({ loadVoiceContext: () => loadCtx() }));

// DB-backed limiter and voice_logs writes are mocked: unit level only.
const rate = { result: { ok: true, retryAfterSec: 0, reason: null } as { ok: boolean; retryAfterSec: number; reason: 'burst' | 'day' | null } };
const takeVoiceToken = vi.fn(async (_clientId: string) => rate.result);
vi.mock('@/lib/voice/rate-limit', () => ({
  takeVoiceToken: (id: string) => takeVoiceToken(id),
  rateLimitMessage: (reason: string | null) => (reason === 'day' ? 'daily limit message' : 'burst limit message'),
}));
const writeVoiceLogs = vi.fn(async (_rows: unknown[]) => {});
vi.mock('@/lib/voice/voice-log', () => ({ writeVoiceLogs: (rows: unknown[]) => writeVoiceLogs(rows) }));
// after() needs a request scope; run the callback straight away instead.
const afterCallbacks: Array<() => unknown> = [];
vi.mock('next/server', async (orig) => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => {
    afterCallbacks.push(fn);
    return fn();
  },
}));

const claude = { available: true, impl: vi.fn() };
vi.mock('@/lib/voice/claude-parser', () => ({
  claudeAvailable: () => claude.available,
  parseWithClaude: (...args: unknown[]) => claude.impl(...args),
}));

import { POST } from '../../src/app/api/client/voice/parse/route';
import { MAX_TRANSCRIPT_CHARS } from '../../src/lib/voice/config';

const OWNED = {
  user: { type: 'client', id: 'client-1', name: 'Andrew', greetingName: 'Andrew', active: true },
  actor: 'client',
  workout: { id: WORKOUT, clientId: 'client-1', dayId: 'day-1', startedAt: '', completedAt: null, isDeload: false },
};

const body = (over: Record<string, unknown> = {}) => ({
  workoutId: WORKOUT,
  transcript: '72.5 for 7, then 7, then 6',
  currentExerciseId: HACK,
  currentSetNumber: 2,
  defaultUnit: 'kg',
  ...over,
});

const call = (b: unknown) =>
  POST(new Request('http://localhost/api/client/voice/parse', { method: 'POST', body: JSON.stringify(b) }));

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'on');
  cookieValue.current = 'session-token';
  guard.result = OWNED;
  claude.available = true;
  claude.impl = vi.fn();
  loadCtx.mockClear();
  rate.result = { ok: true, retryAfterSec: 0, reason: null };
  takeVoiceToken.mockClear();
  writeVoiceLogs.mockReset();
  writeVoiceLogs.mockImplementation(async () => {});
  afterCallbacks.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/client/voice/parse', () => {
  it('404 when the flag is off (fails closed)', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', '');
    expect((await call(body())).status).toBe(404);
    vi.stubEnv('NEXT_PUBLIC_VOICE_LOGGING', 'true');
    expect((await call(body())).status).toBe(404);
  });

  it('401 without a session cookie', async () => {
    cookieValue.current = null;
    expect((await call(body())).status).toBe(401);
  });

  it('401 when the workout is not the caller\'s', async () => {
    guard.result = null;
    const res = await call(body());
    expect(res.status).toBe(401);
    expect(claude.impl).not.toHaveBeenCalled();
  });

  it('400 on a bad payload', async () => {
    expect((await call(body({ transcript: '' }))).status).toBe(400);
    expect((await call(body({ workoutId: 'nope' }))).status).toBe(400);
    expect((await call(body({ transcript: 'x'.repeat(MAX_TRANSCRIPT_CHARS + 1) }))).status).toBe(400);
  });

  it('400 when the exercise is not in the workout', async () => {
    loadCtx.mockResolvedValueOnce(null as never);
    expect((await call(body())).status).toBe(400);
  });

  it('returns the Claude draft', async () => {
    const draft = {
      sets: [{ exerciseId: HACK, setNumber: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null }],
      skips: [],
      pains: [],
      questions: [],
    };
    claude.impl.mockResolvedValue({ draft, usage: { inputTokens: 900, outputTokens: 80 } });
    const res = await call(body());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ draft, source: 'claude', logId: expect.any(String) });
  });

  it('keeps the parse in voice_logs (after the response) with its cost', async () => {
    const draft = {
      sets: [{ exerciseId: HACK, setNumber: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null }],
      skips: [],
      pains: [],
      questions: [],
    };
    claude.impl.mockResolvedValue({ draft, usage: { inputTokens: 900, outputTokens: 80 } });
    const json = await (await call(body())).json();
    expect(afterCallbacks).toHaveLength(1);
    expect(writeVoiceLogs).toHaveBeenCalledWith([
      expect.objectContaining({
        id: json.logId,
        clientId: 'client-1',
        workoutId: WORKOUT,
        exerciseId: HACK,
        transcript: '72.5 for 7, then 7, then 6',
        draft,
        parser: 'claude',
        model: 'claude-haiku-5-5',
        inputTokens: 900,
        outputTokens: 80,
        latencyMs: expect.any(Number),
      }),
    ]);
  });

  it('a failed voice_logs write never breaks the parse', async () => {
    claude.available = false;
    writeVoiceLogs.mockRejectedValue(new Error('db down'));
    const res = await call(body());
    expect(res.status).toBe(200);
    expect((await res.json()).source).toBe('local');
  });

  it('falls back to the local parser when Claude fails', async () => {
    claude.impl.mockRejectedValue(new Error('boom'));
    const res = await call(body());
    const json = await res.json();
    expect(json.source).toBe('local');
    expect(json.draft.sets.map((s: { reps: number }) => s.reps)).toEqual([7, 7, 6]);
  });

  it('uses the local parser when there is no API key', async () => {
    claude.available = false;
    const json = await (await call(body())).json();
    expect(json.source).toBe('local');
    expect(claude.impl).not.toHaveBeenCalled();
  });

  it('passes a correction draft through, minus foreign exercises', async () => {
    claude.impl.mockResolvedValue({ draft: { sets: [], skips: [], pains: [], questions: [] }, usage: { inputTokens: 1, outputTokens: 1 } });
    const foreign = '12345678-1234-4234-8234-123456789012';
    await call(
      body({
        transcript: 'no, the last one was 6',
        draft: {
          sets: [
            { exerciseId: HACK, setNumber: 2, weight: 72.5, unit: 'kg', reps: 7, minutes: null, note: null },
            { exerciseId: foreign, setNumber: 1, weight: 10, unit: 'kg', reps: 7, minutes: null, note: null },
          ],
          skips: [],
          pains: [],
          questions: [],
        },
      }),
    );
    const passedDraft = claude.impl.mock.calls[0][2] as { sets: { exerciseId: string }[] };
    expect(passedDraft.sets.map((s) => s.exerciseId)).toEqual([HACK]);
  });

  it('rate limits per client (the workout owner), not per session token', async () => {
    claude.available = false;
    await call(body());
    expect(takeVoiceToken).toHaveBeenCalledWith('client-1');
  });

  it('429 with a friendly message when the burst limit is hit', async () => {
    rate.result = { ok: false, retryAfterSec: 120, reason: 'burst' };
    const res = await call(body());
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('120');
    expect((await res.json()).error).toBe('burst limit message');
    expect(claude.impl).not.toHaveBeenCalled();
    expect(writeVoiceLogs).not.toHaveBeenCalled();
  });

  it('429 with the daily message when the daily cap is hit', async () => {
    rate.result = { ok: false, retryAfterSec: 3600, reason: 'day' };
    const res = await call(body());
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('daily limit message');
  });

  it('does not count requests that fail auth', async () => {
    guard.result = null;
    await call(body());
    expect(takeVoiceToken).not.toHaveBeenCalled();
  });
});
