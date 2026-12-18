import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  VOICE_INTRO_CUES,
  checkChipAt,
  cueAt,
  isForceParam,
  shouldOfferVoiceIntro,
} from '../../src/lib/voice/intro';

// The one-time "New: log by voice" card: who sees it, the captions, and
// the route that stamps it seen.

describe('shouldOfferVoiceIntro', () => {
  const base = { userType: 'client' as const, flagOn: true, seenAt: null, force: false };

  it('offers it to a client who has not seen it, flag on', () => {
    expect(shouldOfferVoiceIntro(base)).toBe(true);
  });
  it('never offers it once seen', () => {
    expect(shouldOfferVoiceIntro({ ...base, seenAt: '2026-12-18T10:00:00Z' })).toBe(false);
  });
  it('?voice-intro=1 shows it again after seen', () => {
    expect(shouldOfferVoiceIntro({ ...base, seenAt: '2026-12-18T10:00:00Z', force: true })).toBe(true);
  });
  it('never for coaches, even forced', () => {
    expect(shouldOfferVoiceIntro({ ...base, userType: 'coach' })).toBe(false);
    expect(shouldOfferVoiceIntro({ ...base, userType: 'coach', force: true })).toBe(false);
  });
  it('never with the voice flag off, even forced', () => {
    expect(shouldOfferVoiceIntro({ ...base, flagOn: false })).toBe(false);
    expect(shouldOfferVoiceIntro({ ...base, flagOn: false, force: true })).toBe(false);
  });
  it('only "1" forces', () => {
    expect(isForceParam('1')).toBe(true);
    expect(isForceParam(['1', '0'])).toBe(true);
    expect(isForceParam('true')).toBe(false);
    expect(isForceParam(undefined)).toBe(false);
  });
});

describe('captions', () => {
  it('cues run back to back from 0 to the end of the video', () => {
    expect(VOICE_INTRO_CUES[0].start).toBe(0);
    for (let i = 1; i < VOICE_INTRO_CUES.length; i++) {
      expect(VOICE_INTRO_CUES[i].start).toBe(VOICE_INTRO_CUES[i - 1].end);
    }
    expect(VOICE_INTRO_CUES.at(-1)!.end).toBeGreaterThanOrEqual(46);
  });
  it('picks the cue on screen', () => {
    expect(cueAt(0)).toMatch(/new feature/);
    expect(cueAt(10)).toBe('So I did 75 kilos for the first set,');
    expect(cueAt(32)).toMatch(/It got the pain too/);
    expect(cueAt(99)).toBeNull();
  });
  it('amber chip only while the check rows are on screen', () => {
    expect(checkChipAt(30)).toBe(false);
    expect(checkChipAt(30.5)).toBe(true);
    expect(checkChipAt(38.4)).toBe(true);
    expect(checkChipAt(38.5)).toBe(false);
  });
});

vi.mock('server-only', () => ({}));
vi.mock('@/lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const session = { current: null as null | { type: 'client' | 'coach'; id: string } };
vi.mock('@/lib/auth', () => ({ readSession: vi.fn(async () => session.current) }));
const updates: Array<{ row: unknown; eq: [string, string]; is: [string, null] }> = [];
vi.mock('@/lib/supabase', () => ({
  db: () => ({
    from: () => ({
      update: (row: unknown) => ({
        eq: (col: string, val: string) => ({
          is: async (c: string, v: null) => {
            updates.push({ row, eq: [col, val], is: [c, v] });
            return { error: null };
          },
        }),
      }),
    }),
  }),
}));

import { POST as seen } from '../../src/app/api/client/voice/intro-seen/route';

describe('POST /api/client/voice/intro-seen', () => {
  beforeEach(() => {
    updates.length = 0;
    session.current = null;
    process.env.NEXT_PUBLIC_VOICE_LOGGING = 'on';
  });

  it('stamps the signed-in client, first stamp only', async () => {
    session.current = { type: 'client', id: 'client-1' };
    const res = await seen();
    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(updates[0].eq).toEqual(['id', 'client-1']);
    expect(updates[0].is).toEqual(['voice_intro_seen_at', null]);
    expect(updates[0].row).toHaveProperty('voice_intro_seen_at');
  });
  it('401 for coaches and signed-out callers', async () => {
    session.current = { type: 'coach', id: 'coach-1' };
    expect((await seen()).status).toBe(401);
    session.current = null;
    expect((await seen()).status).toBe(401);
    expect(updates).toHaveLength(0);
  });
  it('404 with the voice flag off', async () => {
    process.env.NEXT_PUBLIC_VOICE_LOGGING = 'off';
    session.current = { type: 'client', id: 'client-1' };
    expect((await seen()).status).toBe(404);
    expect(updates).toHaveLength(0);
  });
});
