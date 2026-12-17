import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const rpc = vi.fn();
vi.mock('@/lib/supabase', () => ({ db: () => ({ rpc }) }));

import { RATE_LIMIT_DAILY_MAX, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_SEC } from '../../src/lib/voice/config';
import { rateLimitMessage, takeVoiceToken } from '../../src/lib/voice/rate-limit';

beforeEach(() => rpc.mockReset());

describe('takeVoiceToken (DB-backed)', () => {
  it('calls voice_rate_take with the config numbers', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: true, retry_after_sec: 0, reason: null }], error: null });
    expect(await takeVoiceToken('client-1')).toEqual({ ok: true, retryAfterSec: 0, reason: null });
    expect(rpc).toHaveBeenCalledWith('voice_rate_take', {
      p_client_id: 'client-1',
      p_burst_max: RATE_LIMIT_MAX,
      p_burst_secs: RATE_LIMIT_WINDOW_SEC,
      p_daily_max: RATE_LIMIT_DAILY_MAX,
    });
    expect([RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_SEC, RATE_LIMIT_DAILY_MAX]).toEqual([20, 300, 300]);
  });

  it('maps a refusal', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: false, retry_after_sec: 75, reason: 'burst' }], error: null });
    expect(await takeVoiceToken('client-1')).toEqual({ ok: false, retryAfterSec: 75, reason: 'burst' });
    rpc.mockResolvedValue({ data: [{ allowed: false, retry_after_sec: 4000, reason: 'day' }], error: null });
    expect(await takeVoiceToken('client-1')).toEqual({ ok: false, retryAfterSec: 4000, reason: 'day' });
  });

  it('fails open when the database call fails', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    expect((await takeVoiceToken('client-1')).ok).toBe(true);
    rpc.mockRejectedValue(new Error('network'));
    expect((await takeVoiceToken('client-1')).ok).toBe(true);
    rpc.mockResolvedValue({ data: [], error: null });
    expect((await takeVoiceToken('client-1')).ok).toBe(true);
  });

  it('has a friendly message for each limit', () => {
    expect(rateLimitMessage('burst')).toMatch(/few minutes/);
    expect(rateLimitMessage('day')).toMatch(/tomorrow/);
  });
});
