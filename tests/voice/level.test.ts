import { describe, expect, it } from 'vitest';

import {
  advanceLevel,
  barHeight,
  burstFor,
  newMeter,
  noteResult,
  noteSound,
  noteSpeech,
  resetMeter,
  SOUND_LEVEL,
  SPEECH_FLOOR,
  targetLevel,
  type VoiceMeter,
} from '../../src/lib/voice/level';

/** Runs frames every 16 ms from `from` for `ms`; returns the last level. */
function run(m: VoiceMeter, from: number, ms: number): number {
  let level = m.level;
  for (let t = from; t <= from + ms; t += 16) level = advanceLevel(m, t);
  return level;
}

describe('burstFor', () => {
  it('grows with new text, capped at 1, and any result counts a little', () => {
    expect(burstFor(0)).toBe(0.25);
    expect(burstFor(-5)).toBe(0.25); // interim text rewritten shorter: still words arriving
    expect(burstFor(3)).toBeCloseTo(0.6);
    expect(burstFor(9)).toBeCloseTo(1);
    expect(burstFor(400)).toBe(1);
  });
});

describe('targetLevel', () => {
  it('silence is flat', () => {
    expect(targetLevel(newMeter(), 1000)).toBe(0);
  });

  it('sound without speech is low', () => {
    const m = newMeter();
    noteSound(m, true, 1000);
    expect(targetLevel(m, 1100)).toBe(SOUND_LEVEL);
  });

  it('speech is high, and a fresh result adds its burst', () => {
    const m = newMeter();
    noteSpeech(m, true, 1000);
    expect(targetLevel(m, 1100)).toBe(SPEECH_FLOOR);
    noteResult(m, 20, 1100);
    expect(targetLevel(m, 1100)).toBe(1);
  });

  it('a result alone counts as speech (browsers that send no speech events)', () => {
    const m = newMeter();
    noteResult(m, 6, 1000);
    expect(targetLevel(m, 1200)).toBeGreaterThan(SPEECH_FLOOR);
    expect(targetLevel(m, 1700)).toBe(0); // hold over, no flags set
  });

  it('a speech flag with no end event goes stale and settles', () => {
    const m = newMeter();
    noteSound(m, true, 1000);
    noteSpeech(m, true, 1000);
    expect(targetLevel(m, 2000)).toBe(SPEECH_FLOOR);
    expect(targetLevel(m, 3000)).toBe(SOUND_LEVEL); // speech stale after 1.5 s
    expect(targetLevel(m, 4500)).toBe(0); // sound stale after 3 s
  });

  it('speech end drops to the sound level right away', () => {
    const m = newMeter();
    noteSound(m, true, 1000);
    noteSpeech(m, true, 1000);
    noteSpeech(m, false, 1200);
    expect(targetLevel(m, 1300)).toBe(SOUND_LEVEL);
  });
});

describe('advanceLevel', () => {
  it('rises fast when words arrive, then decays back to flat in silence', () => {
    const m = newMeter();
    noteSpeech(m, true, 0);
    noteResult(m, 15, 0);
    const peak = run(m, 0, 150);
    expect(peak).toBeGreaterThan(0.6);
    noteSpeech(m, false, 160);
    // The last result holds for 600 ms, then with speech over the level
    // heads to 0 and lands exactly on a flat line.
    expect(run(m, 176, 1200)).toBeLessThan(0.1);
    expect(run(m, 1392, 2500)).toBe(0);
  });

  it('decays the burst by half per half-life', () => {
    const m = newMeter();
    m.burst = 1;
    m.at = 1000;
    advanceLevel(m, 1100);
    advanceLevel(m, 1200);
    advanceLevel(m, 1250);
    expect(m.burst).toBeCloseTo(0.5, 5);
  });

  it('caps a long frame gap so a tab coming back does not jump', () => {
    const m = newMeter();
    noteSpeech(m, true, 0);
    m.at = 1;
    const l = advanceLevel(m, 10_000_000);
    expect(l).toBeLessThan(1);
  });

  it('a new session resets the signals but eases the bars down', () => {
    const m = newMeter();
    noteSpeech(m, true, 0);
    noteResult(m, 15, 0);
    run(m, 0, 200);
    const before = m.level;
    resetMeter(m);
    expect(m.speech).toBe(false);
    expect(m.burst).toBe(0);
    expect(m.level).toBe(before);
    expect(advanceLevel(m, 232)).toBeLessThan(before);
  });
});

describe('barHeight', () => {
  it('flat line at zero level, every bar the same', () => {
    const hs = Array.from({ length: 21 }, (_, i) => barHeight(0, i, 21, 1234, false));
    expect(new Set(hs).size).toBe(1);
    expect(hs[0]).toBe(0.1);
  });

  it('talking: centre taller than the edges, and bars differ', () => {
    const hs = Array.from({ length: 21 }, (_, i) => barHeight(1, i, 21, 0, true));
    expect(hs[10]).toBeGreaterThan(hs[0]);
    const live = Array.from({ length: 21 }, (_, i) => barHeight(0.8, i, 21, 500, false));
    expect(new Set(live.map((h) => h.toFixed(3))).size).toBeGreaterThan(5);
    for (const h of live) expect(h).toBeLessThanOrEqual(1);
  });
});
