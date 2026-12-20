import { describe, expect, it, vi } from 'vitest';

import { backDay, CALVES, CURL, CURL_DB, HACK, LEG_EXT, legsDay, PULLDOWN, ROW, TREAD } from './fixtures';
import {
  buildWorkoutMessage,
  exerciseForRef,
  fmtSetsCompact,
  LOG_WORKOUT_TOOL,
  parseWorkoutWithClaude,
  sharedNameWords,
  toolOutputToWorkoutParse,
  workoutParseToBatchItems,
  workoutParseToDraft,
  type WorkoutParse,
  type WorkoutParseContext,
} from '../../src/lib/voice/workout-parse';
import { parseWorkoutVoice } from '../../src/lib/voice/claude-parser';

/** Legs day mid workout: leg extension 3 done, hack squat 1 done. */
const mid = (): WorkoutParseContext => ({ exercises: legsDay().exercises });
const fresh = (): WorkoutParseContext => ({ exercises: legsDay().exercises.map((e) => ({ ...e, logged: [] })) });
const twin = (): WorkoutParseContext => ({
  exercises: [...fresh().exercises, { ...backDay().exercises.find((e) => e.id === CURL_DB)!, position: 6 }],
});

const set = (o: Record<string, unknown> = {}) => ({
  set: null, weight: 72.5, unit: 'kg', reps: 8, minutes: null, rir: null, note: null, ...o,
});
const item = (ex: string, o: Record<string, unknown> = {}) => ({ ex, sets: [], copy_last: false, skip: null, pain: null, ...o });
const out = (items: unknown[], o: Record<string, unknown> = {}) => ({ items, unmatched: [], question: null, ...o });

describe('toolOutputToWorkoutParse', () => {
  it('numbers new sets after the done ones, in workout order', () => {
    const p = toolOutputToWorkoutParse(
      out([item('e3', { sets: [set({ weight: 120, unit: 'lb', reps: 8 })] }), item('e2', { sets: [set({ weight: 75, reps: 6 }), set({ weight: 75, reps: 6 })] })]),
      mid(),
    );
    expect(p.items.map((i) => i.exerciseId)).toEqual([HACK, CURL]);
    expect(p.items[0].sets.map((s) => s.setNumber)).toEqual([2, 3]);
    expect(p.items[0].exerciseName).toBe('Hack Squat');
    expect(p.items[1].sets[0]).toMatchObject({ setNumber: 1, weight: 120, unit: 'lb', reps: 8 });
    expect(p.question).toBeUndefined();
  });

  it('never invents an exercise: an unknown ref goes to unmatched', () => {
    const p = toolOutputToWorkoutParse(out([item('e9', { sets: [set({ weight: 60 })] }), item('Bench Press', { sets: [set()] })]), fresh());
    expect(p.items).toEqual([]);
    expect(p.unmatched).toHaveLength(2);
    expect(p.unmatched.every((u) => u.reason === 'not_in_workout')).toBe(true);
    expect(p.unmatched[1].text).toContain('Bench Press');
  });

  it('accepts a name slip that points at exactly one exercise', () => {
    expect(exerciseForRef('Hack Squat', fresh().exercises)?.id).toBe(HACK);
    expect(exerciseForRef('e1*', fresh().exercises)?.id).toBe(LEG_EXT);
    expect(exerciseForRef('curl', twin().exercises)).toBeNull(); // two curls
    expect(exerciseForRef('skull', fresh().exercises)).toBeNull();
  });

  it('merges two items for one exercise and lets a later row replace the same set', () => {
    const p = toolOutputToWorkoutParse(
      out([item('e2', { sets: [set({ weight: 80, reps: 6 })] }), item('e2', { sets: [set({ set: 1, weight: 85, reps: 6 }), set({ weight: 70, reps: 10 })] })]),
      fresh(),
    );
    expect(p.items).toHaveLength(1);
    expect(p.items[0].sets.map((s) => [s.setNumber, s.weight])).toEqual([[1, 85], [2, 70]]);
  });

  it('drops done sets recited as they were, keeps a fix of a done set', () => {
    const recited = toolOutputToWorkoutParse(out([item('e1', { sets: [set({ weight: 110, reps: 7 }), set({ weight: 110, reps: 7 })] })]), mid());
    expect(recited.items).toEqual([]);
    const fix = toolOutputToWorkoutParse(out([item('e1', { sets: [set({ set: 3, weight: 110, reps: 6 })] })]), mid());
    expect(fix.items[0].sets).toEqual([expect.objectContaining({ setNumber: 3, reps: 6 })]);
    const same = toolOutputToWorkoutParse(out([item('e1', { sets: [set({ set: 3, weight: 110, reps: 7 })] })]), mid());
    expect(same.items).toEqual([]);
  });

  it('copy_last copies last session from the next set; no history asks', () => {
    const p = toolOutputToWorkoutParse(out([item('e2', { copy_last: true }), item('e4', { copy_last: true })]), mid());
    expect(p.items[0].sets.map((s) => [s.setNumber, s.weight, s.reps])).toEqual([[2, 70, 7], [3, 70, 6]]);
    expect(p.question).toMatch(/last session for Standing Calf Raise/);
  });

  it('a skip carries no sets; cardio keeps minutes only; rir is clamped', () => {
    const p = toolOutputToWorkoutParse(
      out([
        item('e4', { skip: 'machine taken.', sets: [set()] }),
        item('e5', { sets: [set({ weight: 5, reps: 5, minutes: 20 })] }),
        item('e2', { sets: [set({ rir: 2 }), set({ rir: 14 })] }),
      ]),
      fresh(),
    );
    const byId = new Map(p.items.map((i) => [i.exerciseId, i]));
    expect(byId.get(CALVES)).toMatchObject({ sets: [], skipped: { reason: 'Machine taken' } });
    expect(byId.get(TREAD)!.sets[0]).toMatchObject({ weight: null, reps: null, minutes: 20, rir: null });
    expect(byId.get(HACK)!.sets.map((s) => s.rir)).toEqual([2, null]);
  });

  it('a pain set must exist, else it is the exercise in general', () => {
    const p = toolOutputToWorkoutParse(
      out([item('e2', { pain: { set: 2, note: 'my lower back was tight.' } }), item('e1', { pain: { set: 3, note: 'knee pain as well' } })]),
      mid(),
    );
    const byId = new Map(p.items.map((i) => [i.exerciseId, i]));
    expect(byId.get(HACK)!.pain).toEqual({ setNumber: null, note: 'Lower back was tight' });
    expect(byId.get(LEG_EXT)!.pain).toEqual({ setNumber: 3, note: 'Knee pain' });
  });

  it('ambiguous: keeps the candidates and asks when the model did not', () => {
    const p = toolOutputToWorkoutParse(
      out([], { unmatched: [{ text: 'curls 20 for 12', reason: 'ambiguous', options: ['e3', 'e6', 'e99'] }] }),
      twin(),
    );
    expect(p.unmatched[0].candidates?.map((c) => c.exerciseId)).toEqual([CURL, CURL_DB]);
    expect(p.question).toBe('Which one did you mean: Seated Hamstring Curl or Dumbbell Curl?');
  });

  it('asks for a missing number when the model did not', () => {
    const p = toolOutputToWorkoutParse(out([item('e2', { sets: [set({ weight: 80, reps: null })] })]), fresh());
    expect(p.question).toBe('How many reps on Hack Squat set 1?');
    const keep = toolOutputToWorkoutParse(out([item('e2', { sets: [set({ reps: null })] })], { question: 'Reps?' }), fresh());
    expect(keep.question).toBe('Reps?');
  });

  it('keeps rows of the client draft even when they equal a done set', () => {
    const draft: WorkoutParse = {
      items: [{ exerciseId: LEG_EXT, exerciseName: 'Leg Extension', sets: [{ setNumber: 3, weight: 110, unit: 'kg', reps: 7, minutes: null, rir: null, note: null }] }],
      unmatched: [],
    };
    const p = toolOutputToWorkoutParse(out([item('e1', { sets: [set({ set: 3, weight: 110, reps: 7 })] })]), mid(), draft);
    expect(p.items[0].sets).toHaveLength(1);
  });
});

describe('workout prompt', () => {
  it('compact sets', () => {
    expect(fmtSetsCompact([{ setNumber: 1, weight: 110, unit: 'kg', reps: 7 }, { setNumber: 2, weight: 110, unit: 'kg', reps: 7 }, { setNumber: 3, weight: 115, unit: 'lb', reps: 6 }], 'kg', false)).toBe('110x7,7 115lbx6');
    expect(fmtSetsCompact([{ setNumber: 2, weight: 60, unit: 'kg', reps: 9 }], 'kg', false)).toBe('2:60x9');
    expect(fmtSetsCompact([{ setNumber: 1, weight: null, unit: null, reps: null, minutes: 20 }], 'kg', true)).toBe('20min');
    expect(fmtSetsCompact([], 'kg', false)).toBe('-');
  });

  it('lists every exercise with done, last time and next set, superset tags and shared words', () => {
    const msg = buildWorkoutMessage({ exercises: backDay().exercises }, 'pulldown 60 for 10');
    expect(msg).toContain('e2 Lat Pulldown | 3x8-10 | kg | ss1 | done - | last 60x10,9,8 | next 1');
    expect(msg).toContain('e3 Seated Cable Row | 3x10-12 | kg | ss1');
    expect(msg).toContain('e1 Deadlift | 3x5 | kg | done 140x5,5,5');
    expect(msg).not.toContain('Shared name words');
    expect(msg.endsWith('They said: "pulldown 60 for 10"')).toBe(true);
    expect(sharedNameWords(twin().exercises)).toEqual([{ word: 'curl', refs: ['e3', 'e6'] }]);
    expect(buildWorkoutMessage(twin(), 'curls')).toContain('Shared name words: curl = e3, e6');
  });

  it('carries the current draft on a correction', () => {
    const draft: WorkoutParse = {
      items: [{ exerciseId: HACK, exerciseName: 'Hack Squat', sets: [{ setNumber: 1, weight: 72.5, unit: 'kg', reps: 8, minutes: null, rir: null, note: null }] }],
      unmatched: [],
    };
    expect(buildWorkoutMessage(fresh(), 'no, 7', draft)).toContain('Current draft: [{"ex":"e2","sets":[{"set":1,"weight":72.5,"unit":"kg","reps":8}]}]');
  });

  it('the tool schema is strict-ready (every object closed, every key required)', () => {
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as Record<string, unknown>;
      if (n.type === 'object') {
        expect(n.additionalProperties).toBe(false);
        expect(n.required).toEqual(Object.keys(n.properties as object));
      }
      Object.values(n).forEach(walk);
    };
    walk(LOG_WORKOUT_TOOL.input_schema);
  });
});

describe('parseWorkoutWithClaude / parseWorkoutVoice', () => {
  const fake = (content: unknown[], stop = 'tool_use') => {
    const create = vi.fn(async (_req: Record<string, unknown>) => ({
      content,
      stop_reason: stop,
      usage: { input_tokens: 2500, output_tokens: 200 },
    }));
    return { create, client: { messages: { create } } as never };
  };

  it('forces the tool call on Haiku at low effort and maps the result', async () => {
    const { create, client } = fake([{ type: 'tool_use', name: 'log_workout', id: 't', input: out([item('e2', { sets: [set()] })]) }]);
    const r = await parseWorkoutWithClaude('hack 72.5 for 8', fresh(), client);
    const req = create.mock.calls[0][0];
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.tool_choice).toEqual({ type: 'tool', name: 'log_workout' });
    expect(req.output_config).toEqual({ effort: 'low' });
    expect((req.tools as Array<{ strict: boolean }>)[0].strict).toBe(true);
    expect(r.parse.items[0].sets[0]).toMatchObject({ setNumber: 1, weight: 72.5, reps: 8 });
    expect(r.usage).toEqual({ inputTokens: 2500, outputTokens: 200 });
  });

  it('throws on a refusal or a missing tool call (the route falls back)', async () => {
    await expect(parseWorkoutWithClaude('x', fresh(), fake([], 'refusal').client)).rejects.toThrow(/refused/);
    await expect(parseWorkoutWithClaude('x', fresh(), fake([{ type: 'text', text: 'hi' }], 'end_turn').client)).rejects.toThrow(/no tool call/);
  });

  it('repairs a false ambiguity (one curl in the list) and drops its question', async () => {
    const { client } = fake([
      {
        type: 'tool_use', name: 'log_workout', id: 't',
        input: out([item('e2', { sets: [set()] })], {
          unmatched: [{ text: 'curls 20 kilos 12 reps', reason: 'ambiguous', options: ['e3'] }],
          question: 'Which curl did you mean: Seated Hamstring Curl?',
        }),
      },
    ]);
    const r = await parseWorkoutVoice('hack 72.5 for 8, curls 20 kilos 12 reps', fresh(), null, client);
    expect(r.parse.unmatched).toEqual([]);
    expect(r.parse.question).toBeUndefined();
    expect(r.parse.items.find((i) => i.exerciseId === CURL)!.sets[0]).toMatchObject({ setNumber: 1, weight: 20, unit: 'kg', reps: 12 });
  });

  it('keeps a real ambiguity (two curls)', async () => {
    const { client } = fake([
      { type: 'tool_use', name: 'log_workout', id: 't', input: out([], { unmatched: [{ text: 'curls 20 for 12', reason: 'ambiguous', options: ['e3', 'e6'] }], question: 'Which curl?' }) },
    ]);
    const r = await parseWorkoutVoice('curls 20 for 12', twin(), null, client);
    expect(r.parse.unmatched).toHaveLength(1);
    expect(r.parse.question).toBe('Which curl?');
  });
});

describe('conversions', () => {
  const parse: WorkoutParse = {
    items: [
      { exerciseId: LEG_EXT, exerciseName: 'Leg Extension', sets: [{ setNumber: 3, weight: 112.5, unit: 'kg', reps: 7, minutes: null, rir: null, note: null }] },
      {
        exerciseId: HACK, exerciseName: 'Hack Squat',
        sets: [
          { setNumber: 2, weight: 75, unit: 'kg', reps: 6, minutes: null, rir: 1, note: 'felt easy' },
          { setNumber: 3, weight: 75, unit: 'kg', reps: null, minutes: null, rir: null, note: null },
        ],
        pain: { setNumber: 2, note: 'Knee pain' },
      },
      { exerciseId: CALVES, exerciseName: 'Standing Calf Raise', sets: [], skipped: { reason: 'Machine taken' } },
    ],
    unmatched: [],
    question: 'How many reps on Hack Squat set 3?',
  };

  it('to a VoiceDraft (what voice_logs stores)', () => {
    const d = workoutParseToDraft(parse);
    expect(d.sets).toHaveLength(3);
    expect(d.skips).toEqual([{ exerciseId: CALVES, reason: 'Machine taken' }]);
    expect(d.pains).toEqual([{ exerciseId: HACK, setNumber: 2, note: 'Knee pain' }]);
    expect(d.questions[0].text).toBe(parse.question);
  });

  it('to log-workout items: holds back incomplete rows, keeps a corrected set\'s video/rir/note, marks said notes', () => {
    const { items, incomplete } = workoutParseToBatchItems(parse, [
      { id: LEG_EXT, isCardio: false, sets: [{ setNumber: 3, rir: 2, videoUrl: 'c1/v.mp4', notes: 'old note' }] },
      { id: HACK, isCardio: false },
      { id: CALVES, isCardio: false },
    ]);
    expect(incomplete).toEqual([expect.objectContaining({ exerciseId: HACK, setNumber: 3 })]);
    const le = items.find((i) => i.exerciseId === LEG_EXT)!;
    expect(le.sets[0]).toMatchObject({ setNumber: 3, weight: 112.5, rir: 2, videoPath: 'c1/v.mp4', notes: 'old note' });
    expect(le.sets[0].voiceNote).toBeUndefined();
    const hack = items.find((i) => i.exerciseId === HACK)!;
    expect(hack.sets).toEqual([expect.objectContaining({ setNumber: 2, rir: 1, notes: 'felt easy', voiceNote: true })]);
    expect(hack.pain).toEqual({ setNumber: 2, note: 'Knee pain' });
    expect(items.find((i) => i.exerciseId === CALVES)).toEqual({ exerciseId: CALVES, sets: [], skip: { reason: 'Machine taken' } });
  });

  it('superset refs resolve on the back day', () => {
    const p = toolOutputToWorkoutParse(out([item('e2', { sets: [set({ weight: 60, reps: 10 })] }), item('e3', { sets: [set({ weight: 50, reps: 12 })] })]), { exercises: backDay().exercises });
    expect(p.items.map((i) => i.exerciseId)).toEqual([PULLDOWN, ROW]);
  });
});
