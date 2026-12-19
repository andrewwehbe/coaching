import { describe, expect, it } from 'vitest';

import { voiceSummaryBody, type VoiceFinal } from '../../src/lib/voice/summary';
import { CALVES, CURL, HACK } from './fixtures';

const NAMES: Record<string, string> = { [HACK]: 'Hack Squat', [CURL]: 'Seated Hamstring Curl', [CALVES]: 'Calves' };
const body = (final: Partial<VoiceFinal>) =>
  voiceSummaryBody({
    clientName: 'Jean',
    final: { sets: [], skips: [], pains: [], ...final },
    exerciseName: (id) => NAMES[id] ?? '?',
  });
const set = (exerciseId: string, setNumber: number, notes?: string) => ({
  exerciseId,
  setNumber,
  notes,
  voiceNote: notes != null,
});

// Item 7: one push per voice log, short, pain first.
describe('voiceSummaryBody', () => {
  it("reads like Andrew's example, pain first", () => {
    expect(
      body({
        sets: [set(HACK, 1), set(HACK, 2), set(HACK, 3)],
        pains: [{ exerciseId: HACK, setNumber: 3, note: 'Knee pain' }],
        skips: [{ exerciseId: CALVES, reason: 'machine taken' }],
      }),
    ).toBe('🎙 Jean · Hack Squat: knee pain · 3 sets · skipped Calves');
  });

  it('plain sets with nothing for the coach send no push', () => {
    expect(body({ sets: [set(HACK, 1), set(HACK, 2)] })).toBeNull();
  });

  it('a set note is quoted; several notes are counted', () => {
    expect(body({ sets: [set(HACK, 2, 'felt easy')] })).toBe('🎙 Jean · Hack Squat: 1 set · "felt easy"');
    expect(body({ sets: [set(HACK, 2, 'a'), set(HACK, 3, 'b')] })).toBe('🎙 Jean · Hack Squat: 2 sets · 2 notes');
  });

  it('a note carried over from a corrected set is not news: no quote, no push', () => {
    const carried = { exerciseId: HACK, setNumber: 1, notes: 'old note from set 1' };
    expect(body({ sets: [carried] })).toBeNull();
    expect(body({ sets: [carried, set(HACK, 2, 'felt easy')] })).toBe('🎙 Jean · Hack Squat: 2 sets · "felt easy"');
  });

  it('names other exercises; a pain-only log still names the exercise', () => {
    expect(
      body({ sets: [set(HACK, 2)], pains: [{ exerciseId: CURL, setNumber: null, note: 'Lower back tight' }] }),
    ).toBe('🎙 Jean · Hack Squat: lower back tight on Seated Hamstring Curl · 1 set');
    expect(body({ pains: [{ exerciseId: CURL, setNumber: null, note: 'Knee pain' }] })).toBe(
      '🎙 Jean · Seated Hamstring Curl: knee pain',
    );
  });

  it('stays short', () => {
    const long = 'x'.repeat(400);
    expect(body({ pains: [{ exerciseId: HACK, setNumber: 1, note: long }], sets: [set(HACK, 1, long)] })!.length).toBeLessThanOrEqual(180);
  });
});
