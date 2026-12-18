/**
 * Prompt + tool schema for the Haiku voice parser, and the mapping from
 * the model's compact output back to a VoiceDraft.
 *
 * Exercises are referred to as e1, e2... (their position in the list)
 * instead of UUIDs: fewer tokens, and the model never has to copy an id.
 * Everything is kept small on purpose; see MAX_PROMPT_TOKENS.
 */
import { z } from 'zod';

import { MAX_PROMPT_TOKENS } from './config';
import type { CtxSet, DraftSet, Unit, VoiceContext, VoiceDraft } from './types';

export const SYSTEM_PROMPT = `Turn what a gym client just said into a log_draft call.

Output only NEW or CHANGED things. Sets marked "done" are already saved: never repeat them. If they say a done set was different ("last set was actually 110 for 6"), output that set with the new numbers.
If a current draft is given, they are fixing it: return the whole draft with the fix applied, other rows unchanged.

Sets:
- ex = ref like e2, never a name. No exercise named = the current one (*).
- No set number = that exercise's next set, counting up. "set 2, 75 for 6" = set 2. "a third set" = set 3.
- "72.5 for 7, then 7, then 6" = 3 sets at 72.5. A weight carries over until a new one is said. More sets than planned is normal: never ask about it.
- "for", "four" or "4" between a weight and reps means "for": "72.5 4 7" = 72.5 for 7.
- "same as last time" = that exercise's last-time sets for the set numbers still to do.
- "copy the second one", "same as set 2", "copy the last one" = repeat that set's numbers (from this message, else done). Clear: no question.
- "same", "same again", "again", "same weight same reps" = ONE set on the current exercise at the next set number, copying the latest set (from this message, else done on it, else last time). No question.
- "around 80", "about 80" = 80. No question, no note.
- "add 2.5" = previous set's weight (done this session, else last time) plus 2.5.
- Negative weights are real (counterweighted or assisted machines): "minus 20", "negative 20" or "-20" = weight -20. Keep the sign.
- "bodyweight", "body weight" or "no weight" = weight 0 (no added load), not a question.
- Unit as said, else the exercise unit. Never convert.
- A real comment on a set ("felt easy") goes in its note, short (2-5 words), else note is null.
- Cardio: minutes; weight and reps null.

Skips and pain:
- "skip calves, machine taken" = a skips entry. No sets.
- Pain or discomfort = a pains entry, never a set note. set = the set they talked about just before mentioning it, never one said after ("75 for 5, knee pain. Second set 80 for 5" = pain on set 1); "on the last set" or "on that one" = that exercise's latest set (drafted, else done); no set clear = null. note = a short clean label like "Knee pain" or "Lower back tight", not their words.

Questions are shown to the client: "you", short, plain ("How many reps on set 3?"). Ask only when a number is missing or truly unclear: no numbers at all = no sets plus a question; weight without reps = the set with reps null plus a question. Never invent numbers.`;

const nul = (type: string) => ({ type: [type, 'null'] });
const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

/**
 * JSON schema for the forced tool call. Kept terse on purpose: the tool
 * definition is most of the prompt (measured with count_tokens).
 */
export const LOG_DRAFT_TOOL = {
  name: 'log_draft',
  description: 'Record what was understood.',
  input_schema: {
    ...obj({
      sets: {
        type: 'array',
        items: obj({
          ex: { type: 'string' },
          set: { type: 'integer' },
          weight: nul('number'),
          unit: { enum: ['kg', 'lb'] },
          reps: nul('integer'),
          minutes: nul('integer'),
          note: nul('string'),
        }),
      },
      skips: { type: 'array', items: obj({ ex: { type: 'string' }, reason: { type: 'string' } }) },
      pains: {
        type: 'array',
        items: obj({ ex: { type: 'string' }, set: nul('integer'), note: { type: 'string' } }),
      },
      questions: {
        type: 'array',
        items: obj({ ex: nul('string'), set: nul('integer'), text: { type: 'string' } }),
      },
    }),
    type: 'object' as const,
  },
};

const num = (n: number | null | undefined) => (n == null ? '?' : String(n));

function fmtSets(sets: CtxSet[], defaultUnit: Unit, cardio: boolean): string {
  if (sets.length === 0) return '-';
  return sets
    .map((s) =>
      cardio
        ? `${s.setNumber}:${num(s.minutes)}min`
        : `${s.setNumber}:${num(s.weight)}${s.unit && s.unit !== defaultUnit ? s.unit : ''}x${num(s.reps)}`,
    )
    .join(' ');
}

export const refFor = (i: number) => `e${i + 1}`;

/**
 * Conservative token estimate, calibrated against count_tokens on
 * claude-haiku-5-5 (this prompt's mix of digits, refs and JSON runs about
 * 2.4 to 2.8 characters per token).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.4);
}

/** Fixed cost of a forced tool call beyond the schema text (measured). */
export const TOOL_CALL_OVERHEAD_TOKENS = 470;

/** Estimated input tokens of a full parse request. */
export function estimatePromptTokens(userMessage: string): number {
  return (
    TOOL_CALL_OVERHEAD_TOKENS +
    estimateTokens(SYSTEM_PROMPT) +
    estimateTokens(JSON.stringify(LOG_DRAFT_TOOL.input_schema)) +
    estimateTokens(userMessage)
  );
}

type Detail = 'full' | 'near' | 'current';

/**
 * The current exercise's superset pair as [first, second] list indexes, or
 * null when it is solo. Pairs are only ever adjacent rows with the same
 * group (workout-flow.ts supersetPartnerIdx), so the partner is the row
 * above or below.
 */
export function supersetPair(ctx: VoiceContext): [number, number] | null {
  const i = ctx.exercises.findIndex((e) => e.id === ctx.currentExerciseId);
  const g = ctx.exercises[i]?.supersetGroup;
  if (i < 0 || g == null) return null;
  for (const j of [i - 1, i + 1]) {
    if (ctx.exercises[j]?.supersetGroup === g) return j < i ? [j, i] : [i, j];
  }
  return null;
}

/** Next set number on an exercise: highest done set + 1. */
export const nextSetOf = (e: VoiceContext['exercises'][number]) =>
  e.logged.reduce((m, s) => Math.max(m, s.setNumber), 0) + 1;

/**
 * Superset rules, only sent when the current exercise is in one (so solo
 * workouts pay no tokens for them).
 */
function supersetLine(ctx: VoiceContext, pair: [number, number]): string {
  const [a, b] = pair;
  const cur = ctx.exercises.findIndex((e) => e.id === ctx.currentExerciseId);
  const next = (i: number) => (i === cur ? ctx.currentSetNumber : nextSetOf(ctx.exercises[i]));
  const [ra, rb] = [refFor(a), refFor(b)];
  const order = cur === b ? `${rb}, ${ra}` : `${ra}, ${rb}`;
  return (
    `\nSuperset: ${ra} + ${rb}, both current (${ra} next set ${next(a)}, ${rb} next set ${next(b)}). ` +
    `"First one"/"A1" = ${ra}, "second one"/"A2" = ${rb}. ` +
    `Numbers with no exercise named alternate ${order}, one set each, each counting its own set numbers. ` +
    `"3 rounds, 60 for 10 and 50 for 12" = 3 sets on each.`
  );
}

function renderContext(ctx: VoiceContext, detail: Detail): string {
  const curIdx = ctx.exercises.findIndex((e) => e.id === ctx.currentExerciseId);
  const pair = supersetPair(ctx);
  const lines = ctx.exercises.map((e, i) => {
    const rx =
      e.prescribedSets != null
        ? `${e.prescribedSets}x${e.repMin ?? '?'}${e.repMax != null && e.repMax !== e.repMin ? `-${e.repMax}` : ''}`
        : '-';
    const near = Math.abs(i - curIdx) <= 1;
    const showHistory =
      detail === 'full' || (detail === 'near' && near) || i === curIdx || (pair?.includes(i) ?? false);
    const kind = e.isCardio ? 'cardio' : e.unit;
    const base = `${refFor(i)}${i === curIdx ? '*' : ''} ${e.name} | ${rx} | ${kind}`;
    if (!showHistory) return `${base} | done ${e.logged.length}`;
    return `${base} | done ${fmtSets(e.logged, e.unit, e.isCardio)} | last ${fmtSets(e.lastTime, e.unit, e.isCardio)}`;
  });
  return lines.join('\n');
}

function renderDraft(draft: VoiceDraft, ctx: VoiceContext): string {
  const ref = new Map(ctx.exercises.map((e, i) => [e.id, refFor(i)]));
  const compact = {
    sets: draft.sets.map((s) => ({
      ex: ref.get(s.exerciseId),
      set: s.setNumber,
      weight: s.weight,
      unit: s.unit,
      reps: s.reps,
      ...(s.minutes != null ? { minutes: s.minutes } : {}),
      ...(s.note ? { note: s.note } : {}),
    })),
    ...(draft.skips.length ? { skips: draft.skips.map((s) => ({ ex: ref.get(s.exerciseId), reason: s.reason })) } : {}),
    ...(draft.pains.length
      ? { pains: draft.pains.map((p) => ({ ex: ref.get(p.exerciseId), set: p.setNumber, note: p.note })) }
      : {}),
  };
  return JSON.stringify(compact);
}

/**
 * The user message. Trims context (other exercises' history first) until
 * system + tool + message fit the token budget.
 */
export function buildUserMessage(ctx: VoiceContext, transcript: string, draft?: VoiceDraft | null): string {
  const cur = ctx.exercises.findIndex((e) => e.id === ctx.currentExerciseId);
  const curRef = cur >= 0 ? refFor(cur) : 'none';
  const pair = supersetPair(ctx);
  let msg = '';
  for (const detail of ['full', 'near', 'current'] as Detail[]) {
    msg =
      `Exercises (ref | name | sets x reps | unit | done this session set:weight x reps | last time):\n` +
      renderContext(ctx, detail) +
      `\nCurrent: ${curRef}, next set ${ctx.currentSetNumber}.` +
      (pair ? supersetLine(ctx, pair) : '') +
      (draft && (draft.sets.length || draft.skips.length || draft.pains.length)
        ? `\nCurrent draft: ${renderDraft(draft, ctx)}`
        : '') +
      `\nThey said: "${transcript.replace(/"/g, "'")}"`;
    // The budget is for workout context; a long transcript is added on top
    // so it never forces the history out.
    if (estimatePromptTokens(msg) <= MAX_PROMPT_TOKENS + estimatePromptTokens(transcript)) break;
  }
  return msg;
}

// ---- Output mapping -------------------------------------------------------

const ToolOutput = z.object({
  sets: z
    .array(
      z.object({
        ex: z.string(),
        set: z.number().int(),
        weight: z.number().nullable(),
        unit: z.enum(['kg', 'lb']),
        reps: z.number().int().nullable(),
        minutes: z.number().int().nullable().optional(),
        note: z.string().nullable().optional(),
      }),
    )
    .default([]),
  skips: z.array(z.object({ ex: z.string(), reason: z.string() })).default([]),
  pains: z
    .array(z.object({ ex: z.string(), set: z.number().int().nullable(), note: z.string() }))
    .default([]),
  questions: z
    .array(
      z.object({
        ex: z.string().nullable(),
        set: z.number().int().nullable(),
        text: z.string(),
      }),
    )
    .default([]),
});

/**
 * Tidies a note for display: "knee pain as well." becomes "Knee pain".
 * Drops filler at the ends, trailing punctuation, and cuts long notes at a
 * word. The prompt asks for short labels; this is the safety net.
 */
export function cleanNote(raw: string | null | undefined, max: number): string | null {
  let t = (raw ?? '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^(?:(?:and|so|also|plus|oh|um|uh|my)\s+)+/i, '');
  t = t.replace(/\s+(?:as well|too|also|again)$/i, '').replace(/[\s.,;:!?-]+$/, '');
  t = t.replace(/\s+(?:as well|too|also|again)$/i, '');
  if (!t) return null;
  if (t.length > max) {
    const cut = t.slice(0, max);
    const sp = cut.lastIndexOf(' ');
    t = `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s.,;:!?-]+$/, '')}…`;
  }
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Validates the tool input and maps refs back to exercise ids. */
export function toolOutputToDraft(input: unknown, ctx: VoiceContext): VoiceDraft {
  const parsed = ToolOutput.parse(input);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const idFor = (ref: string | null): string | null => {
    if (!ref) return null;
    const r = ref.trim();
    const m = r.match(/^e(\d+)\*?$/i);
    if (m) return ctx.exercises[Number(m[1]) - 1]?.id ?? null;
    if (r === '*') return ctx.currentExerciseId;
    // The model sometimes writes the exercise's name instead of its ref
    // ("Hack Squat"): take it when it points at exactly one exercise.
    const n = norm(r);
    if (n.length < 3) return null;
    const exact = ctx.exercises.filter((e) => norm(e.name) === n);
    if (exact.length === 1) return exact[0].id;
    const partial = ctx.exercises.filter((e) => norm(e.name).includes(n));
    return partial.length === 1 ? partial[0].id : null;
  };
  const questions = parsed.questions.map((q) => ({
    exerciseId: idFor(q.ex),
    setNumber: q.set,
    text: q.text.slice(0, 200),
  }));

  const seen = new Set<string>();
  const sets: DraftSet[] = [];
  // Only for a set we truly cannot place (an exercise not in this workout,
  // or a set number outside 1-20); asked once, however many sets it hit.
  let unplaced = false;
  for (const s of parsed.sets) {
    const exerciseId = idFor(s.ex);
    if (!exerciseId || s.set < 1 || s.set > 20) {
      if (!unplaced) {
        unplaced = true;
        questions.push({
          exerciseId: null,
          setNumber: null,
          text: "I couldn't tell which exercise or set one of those was for. Say it again with the exercise name and set number.",
        });
      }
      continue;
    }
    const k = `${exerciseId}:${s.set}`;
    if (seen.has(k)) continue;
    seen.add(k);
    sets.push({
      exerciseId,
      setNumber: s.set,
      weight: s.weight,
      unit: s.unit,
      reps: s.reps,
      minutes: s.minutes ?? null,
      note: cleanNote(s.note, 120),
    });
  }
  const skips = parsed.skips.flatMap((s) => {
    const exerciseId = idFor(s.ex);
    return exerciseId ? [{ exerciseId, reason: s.reason.trim().slice(0, 500) || 'Skipped' }] : [];
  });
  const pains = parsed.pains.flatMap((p) => {
    const exerciseId = idFor(p.ex);
    return exerciseId ? [{ exerciseId, setNumber: p.set, note: cleanNote(p.note, 60) ?? 'Pain' }] : [];
  });
  return { sets, skips, pains, questions };
}

/**
 * Guard against the model echoing sets that are already saved: a draft row
 * identical to a logged set (same exercise, set, weight, unit, reps) adds
 * nothing, so it is dropped unless the client's current draft already had
 * it. A row that CHANGES a logged set is kept (that is a fix).
 */
export function dropEchoedSets(
  draft: VoiceDraft,
  ctx: VoiceContext,
  incoming?: VoiceDraft | null,
): VoiceDraft {
  const kept = new Set((incoming?.sets ?? []).map((s) => `${s.exerciseId}:${s.setNumber}`));
  const sets = draft.sets.filter((s) => {
    if (kept.has(`${s.exerciseId}:${s.setNumber}`)) return true;
    const ex = ctx.exercises.find((e) => e.id === s.exerciseId);
    const done = ex?.logged.find((l) => l.setNumber === s.setNumber);
    if (!done) return true;
    const same =
      done.weight === s.weight &&
      (done.unit ?? ex!.unit) === s.unit &&
      done.reps === s.reps &&
      (done.minutes ?? null) === s.minutes &&
      !s.note;
    return !same;
  });
  return sets.length === draft.sets.length ? draft : { ...draft, sets };
}
