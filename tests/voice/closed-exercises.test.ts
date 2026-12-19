import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyClosed, readClosed, rememberClosed } from '../../src/lib/closed-exercises';
import { isExerciseFinished } from '../../src/lib/workout-flow';

// "Done with this exercise" survives a reload (iOS reloads home-screen apps).

function fakeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  };
}

beforeEach(() => {
  vi.stubGlobal('window', { localStorage: fakeStorage() });
});

const W1 = 'workout-1';
const ex = (id: string, sets: number) => ({
  id,
  logStatus: 'completed' as const, // the server says this from set 1
  prescribedSets: 3,
  sets: Array.from({ length: sets }, (_, i) => ({ setNumber: i + 1 })),
  closed: undefined as boolean | undefined,
});

describe('closed exercises', () => {
  it('a closed exercise with fewer sets than planned stays done after a reload', () => {
    rememberClosed(W1, 'hack');
    // Reload: the page starts again from the server's data.
    const fromServer = [ex('hack', 2), ex('press', 1)];
    expect(isExerciseFinished(fromServer[0])).toBe(false);
    const merged = applyClosed(fromServer, readClosed(W1));
    expect(merged.map((e) => isExerciseFinished(e))).toEqual([true, false]);
  });

  it('is kept per workout', () => {
    rememberClosed(W1, 'hack');
    expect([...readClosed('workout-2')]).toEqual([]);
  });

  it('nothing remembered = the same list back', () => {
    const list = [ex('hack', 2)];
    expect(applyClosed(list, readClosed(W1))).toBe(list);
  });

  it('old workouts are dropped on the next write', () => {
    rememberClosed('old', 'hack', Date.now() - 5 * 24 * 60 * 60 * 1000);
    rememberClosed(W1, 'press');
    expect([...readClosed('old')]).toEqual([]);
    expect([...readClosed(W1)]).toEqual(['press']);
  });

  it('no storage (private mode) or broken storage: no throw, nothing remembered', () => {
    vi.stubGlobal('window', {
      get localStorage(): Storage {
        throw new Error('blocked');
      },
    });
    expect(() => rememberClosed(W1, 'hack')).not.toThrow();
    expect([...readClosed(W1)]).toEqual([]);
    vi.stubGlobal('window', { localStorage: { ...fakeStorage(), getItem: () => '{not json' } });
    expect([...readClosed(W1)]).toEqual([]);
  });
});
