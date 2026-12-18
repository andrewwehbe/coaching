import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HACK, WORKOUT } from './fixtures';

// Item 7: a voice-originated skip / pain / set note still writes its alert
// row, but leaves the coach push to the voice log's one summary push.
// Manual requests (no source) push exactly as before.

const ctx = {
  current: {
    user: { type: 'client', id: 'client-1', name: 'Jean', greetingName: 'Jean', active: true },
    actor: 'client' as 'client' | 'coach',
    workout: { id: WORKOUT, clientId: 'client-1', dayId: 'day-1', startedAt: '', completedAt: null, isDeload: false },
  },
};
vi.mock('@/lib/workout-guard', () => ({
  loadOpenClientWorkout: vi.fn(async () => ctx.current),
  loadClientWorkout: vi.fn(async () => ctx.current),
}));
const upserts: unknown[] = [];
vi.mock('@/lib/supabase', () => ({
  db: () => ({
    from: (table: string) =>
      table === 'exercises'
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: HACK, day_id: 'day-1', name: 'Hack Squat' } }) }) }) }
        : {
            upsert: async (row: unknown) => {
              upserts.push(row);
              return { error: null };
            },
          },
  }),
}));
const alerts: Array<{ type: string; push?: boolean }> = [];
vi.mock('@/lib/notify', () => ({
  insertAlert: async (a: { type: string; push?: boolean }) => {
    alerts.push(a);
  },
}));

import { POST as skip } from '../../src/app/api/client/workout/[id]/skip/route';
import { POST as pain } from '../../src/app/api/client/workout/[id]/pain/route';

const params = { params: Promise.resolve({ id: WORKOUT }) };
const req = (body: unknown) => new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });

beforeEach(() => {
  alerts.length = 0;
  upserts.length = 0;
  ctx.current.actor = 'client';
});

describe('skip and pain routes: voice source', () => {
  it('manual skip pushes as before', async () => {
    expect((await skip(req({ exerciseId: HACK, reason: 'machine taken' }), params)).status).toBe(200);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: 'skipped', push: true });
  });

  it('voice skip writes the alert row without a push', async () => {
    await skip(req({ exerciseId: HACK, reason: 'machine taken', source: 'voice' }), params);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: 'skipped', push: false });
  });

  it('manual pain pushes; voice pain writes the row only', async () => {
    await pain(req({ exerciseId: HACK, reason: 'Knee pain', proceed: true }), params);
    await pain(req({ exerciseId: HACK, reason: 'Knee pain', proceed: true, source: 'voice' }), params);
    expect(alerts.map((a) => [a.type, a.push])).toEqual([
      ['pain', true],
      ['pain', false],
    ]);
  });

  it('the coach logging a PT client still writes no alert at all', async () => {
    ctx.current.actor = 'coach';
    await skip(req({ exerciseId: HACK, reason: 'x', source: 'voice' }), params);
    await pain(req({ exerciseId: HACK, reason: 'Knee pain', proceed: true }), params);
    expect(alerts).toEqual([]);
  });

  it('an unknown source is rejected, not ignored', async () => {
    expect((await skip(req({ exerciseId: HACK, reason: 'x', source: 'sms' }), params)).status).toBe(400);
  });
});
