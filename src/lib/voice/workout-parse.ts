/**
 * Whole-workout voice logging: one utterance can log any sets, skips and
 * pain for any exercises of the workout ("leg extension 145 for 7 and 150
 * for 6, then hack squat 72.5 for 8, 8 and 7, skip calf raises, curls 20
 * kilos 12 reps").
 *
 * This file holds the shared shape (WorkoutParse, built against by the
 * review screen), the Haiku prompt and forced tool call, and the
 * post-processing that turns the model's compact output into that shape.
 * Client-safe except parseWorkoutWithClaude (it takes an Anthropic client
 * and is only called from the server route).
 *
 * The model never numbers new sets: it leaves `set` null and the
 * post-processing counts on from the sets already done, so the numbering
 * is deterministic. It only gives a number when the client names one
 * ("set 3") or fixes a done set.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import { VOICE_MODEL } from './config';
import { unglueFor } from './numbers';
import { draftToSetBodies, type ExerciseKind, type SetBody } from './payload';
import { cleanNote, estimateTokens, refFor, TOOL_CALL_OVERHEAD_TOKENS } from './prompt';
import type { CtxSet, DraftQuestion, Unit, VoiceDraft, VoiceExercise } from './types';

// ---------------------------------------------------------------------------
// The shape the review screen builds against
// ---------------------------------------------------------------------------

/** One parsed set. Null weight/reps = not said (the review asks for it). */
export type WorkoutParseSet = {
  /** Assigned here: next set after the ones done, unless a number was said. */
  setNumber: number;
  weight: number | null;
  unit: Unit;
  reps: number | null;
  /** Cardio only. */
  minutes: number | null;
  /** Reps in reserve when said ("2 in the tank"), else null. */
  rir: number | null;
  note: string | null;
};

export type WorkoutParseItem = {
  exerciseId: string;
  exerciseName: string;
  sets: WorkoutParseSet[];
  /** A skip stays a skip: a skipped item never carries sets. */
  skipped?: { reason: string };
  /** setNumber null = the exercise in general. */
  pain?: { setNumber: number | null; note: string };
};

export type WorkoutUnmatchedReason = 'not_in_workout' | 'ambiguous' | 'unclear';

/** Something said that could not be put on an exercise of this workout. */
export type WorkoutUnmatched = {
  /** What was said, roughly ("bench press 60 for 8"). */
  text: string;
  reason: WorkoutUnmatchedReason;
  /** For 'ambiguous': the exercises it could be (two or more). */
  candidates?: Array<{ exerciseId: string; exerciseName: string }>;
};

export type WorkoutParse = {
  /** In workout order. */
  items: WorkoutParseItem[];
  unmatched: WorkoutUnmatched[];
  /** One short question for the client, when something must be asked. */
  question?: string;
};

export const EMPTY_WORKOUT_PARSE: WorkoutParse = { items: [], unmatched: [] };

/** An exercise as the workout parser sees it (VoiceExercise plus aliases). */
export type WorkoutExercise = VoiceExercise & { aliases?: string[] };

export type WorkoutParseContext = { exercises: WorkoutExercise[] };

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

export const WORKOUT_SYSTEM_PROMPT = `Turn what a gym client said about today's workout into one log_workout call. They may cover any exercises, in any order, in one breath.

Exercises:
- ex = a ref from the list (e2), never a name. Match loose names: "extensions" = Leg Extension, "hack" = Hack Squat, "the curl one", plurals, slang, speech-to-text slips. A loose name that fits exactly one exercise in the list IS that exercise, even if in general it could mean another ("curls" with one curl in the list = that curl). "first exercise", "last exercise", "the third one" = by list position.
- Only exercises in the list. Anything said about an exercise that is not in the list goes in unmatched (reason not_in_workout, text = what they said about it, with its numbers). Never move its sets onto another exercise.
- Ambiguous = they used only a word from the "Shared name words" line ("curls" when curl is shared by e3 and e6), with nothing else to tell which: unmatched (reason ambiguous, options = those refs, text = what they said) plus a question asking which, and no item. Never pick the likelier one. Any other name is not ambiguous: log it on the exercise it matches.
- One item per exercise, with all its sets in the order said. An item may hold only a skip or only a pain (no sets).
- Superset pairs share an ss tag. "both", "the superset", "both supersets" = the pair(s). Within a pair "first one"/"A1" = its first, "second one"/"A2" = its second. "3 rounds, 60 for 10 and 50 for 12" = 3 sets on each.

Sets:
- set = null, unless they name a set number ("set 3", "third set") or fix a done set ("last set was actually 110 for 6" = that done set's number). Null = the next set, counted for you.
- "145 for 7 and 150 for 6" = 2 sets. "72.5 for 8, 8 and 7" = 3 sets at 72.5: a weight carries over until a new one is said. "3 sets of 8 at 75" and "75, 3 by 8" = 3 sets.
- "for", "four" or "4" between a weight and reps means "for": "72.5 4 7" = 72.5 for 7.
- "same as last time" for an exercise = copy_last true and no sets.
- "around 80" = 80. "add 2.5" = previous set's weight (done, else last time) plus 2.5.
- Negative weights are real (assisted machines): keep the sign. "bodyweight" = 0.
- unit as said ("kilos" = kg, "pounds"/"lbs" = lb), else the exercise unit. Never convert.
- rir: "2 in the tank", "2 left", "RIR 2" = 2; "to failure" = 0; else null.
- note = a short comment on that set (2-5 words, "felt easy"), else null.
- Cardio: minutes; weight and reps null.
- A self-correction ("80 for 6, no wait, 85 for 6") = only the final set.
- Done sets are saved: never repeat them. If they recite an exercise's done sets as they were, give it no sets.
- If a current draft is given, they are fixing it: return the whole draft with the fix applied, its rows with their set numbers, other rows unchanged.

Skips and pain:
- "skip calf raises, machine taken" = skip "Machine taken" (short reason, else "Skipped") and no sets.
- Pain or discomfort = pain, never a note. set = the number of the set said just before it (done count + its place), "on the last set" = that exercise's latest set, none clear = null. note = a short label like "Knee pain".

question = null unless something must be asked: a needed number is missing (weight without reps = that set with reps null; an exercise named with no numbers = no sets) or a name is ambiguous. Never ask to confirm what you could log (a unit, an exercise only one in the list matches). Short, plain, "you", exercise names never refs. Never invent numbers.`;

const nul = (type: string) => ({ type: [type, 'null'] });
const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

export const LOG_WORKOUT_TOOL = {
  name: 'log_workout',
  description: 'Record what was understood about the workout.',
  input_schema: {
    ...obj({
      items: {
        type: 'array',
        items: obj({
          ex: { type: 'string' },
          sets: {
            type: 'array',
            items: obj({
              set: nul('integer'),
              weight: nul('number'),
              unit: { enum: ['kg', 'lb'] },
              reps: nul('integer'),
              minutes: nul('integer'),
              rir: nul('integer'),
              note: nul('string'),
            }),
          },
          copy_last: { type: 'boolean' },
          skip: nul('string'),
          pain: { anyOf: [obj({ set: nul('integer'), note: { type: 'string' } }), { type: 'null' }] },
        }),
      },
      unmatched: {
        type: 'array',
        items: obj({
          text: { type: 'string' },
          reason: { enum: ['not_in_workout', 'ambiguous', 'unclear'] },
          options: { type: 'array', items: { type: 'string' } },
        }),
      },
      question: nul('string'),
    }),
    type: 'object' as const,
  },
};

/**
 * Input-token budget for a workout parse. The workout prompt and tool are
 * bigger than the per-exercise ones, and the whole day's history is the
 * point, so it gets more room than MAX_PROMPT_TOKENS before trimming.
 */
export const WORKOUT_MAX_PROMPT_TOKENS = 3200;

export function estimateWorkoutPromptTokens(userMessage: string): number {
  return (
    TOOL_CALL_OVERHEAD_TOKENS +
    estimateTokens(WORKOUT_SYSTEM_PROMPT) +
    estimateTokens(JSON.stringify(LOG_WORKOUT_TOOL.input_schema)) +
    estimateTokens(userMessage)
  );
}

const num = (n: number | null | undefined) => (n == null ? '?' : String(n));

/**
 * Compact sets: "110x7,7 115x6" when they run 1, 2, 3... in order (a
 * weight carries over), else "2:110x7 4:115x6". Cardio: "20min,15min".
 */
export function fmtSetsCompact(sets: CtxSet[], defaultUnit: Unit, cardio: boolean): string {
  if (sets.length === 0) return '-';
  const sorted = [...sets].sort((a, b) => a.setNumber - b.setNumber);
  const inOrder = sorted.every((s, i) => s.setNumber === i + 1);
  if (cardio) {
    return sorted.map((s) => `${inOrder ? '' : `${s.setNumber}:`}${num(s.minutes)}min`).join(',');
  }
  const w = (s: CtxSet) => `${num(s.weight)}${s.unit && s.unit !== defaultUnit ? s.unit : ''}`;
  if (!inOrder) return sorted.map((s) => `${s.setNumber}:${w(s)}x${num(s.reps)}`).join(' ');
  const parts: string[] = [];
  let prev: string | null = null;
  for (const s of sorted) {
    const ws = w(s);
    if (ws === prev) parts[parts.length - 1] += `,${num(s.reps)}`;
    else parts.push(`${ws}x${num(s.reps)}`);
    prev = ws;
  }
  return parts.join(' ');
}

const maxSet = (sets: ReadonlyArray<{ setNumber: number }>) => sets.reduce((m, s) => Math.max(m, s.setNumber), 0);

/** Superset tags: adjacent rows with the same group get the same tag. */
function supersetTags(exercises: WorkoutExercise[]): Map<number, string> {
  const tags = new Map<number, string>();
  let n = 0;
  for (let i = 0; i < exercises.length - 1; i++) {
    const g = exercises[i].supersetGroup;
    if (g != null && exercises[i + 1].supersetGroup === g && !tags.has(i)) {
      n++;
      tags.set(i, `ss${n}`);
      tags.set(i + 1, `ss${n}`);
    }
  }
  return tags;
}

type WorkoutDetail = 'full' | 'mentioned' | 'names';

/** Name words a transcript would use for this exercise (lowercase, singular-ish). */
function nameStems(e: WorkoutExercise): string[] {
  return [e.name, ...(e.aliases ?? [])]
    .join(' ')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3)
    .map((w) => w.replace(/(?:es|s)$/, ''))
    .filter((w) => w.length >= 3);
}

function renderWorkoutContext(ctx: WorkoutParseContext, detail: WorkoutDetail, said: string): string {
  const tags = supersetTags(ctx.exercises);
  const low = said.toLowerCase();
  return ctx.exercises
    .map((e, i) => {
      const rx =
        e.prescribedSets != null
          ? `${e.prescribedSets}x${e.repMin ?? '?'}${e.repMax != null && e.repMax !== e.repMin ? `-${e.repMax}` : ''}`
          : '-';
      const aka = e.aliases?.length ? ` (aka ${e.aliases.slice(0, 4).join(', ')})` : '';
      const tag = tags.get(i) ? ` | ${tags.get(i)}` : '';
      const kind = e.isCardio ? 'cardio' : e.unit;
      const base = `${refFor(i)} ${e.name}${aka} | ${rx} | ${kind}${tag}`;
      const done = `done ${fmtSetsCompact(e.logged, e.unit, e.isCardio)}`;
      const mentioned = nameStems(e).some((w) => low.includes(w));
      if (detail === 'names' || (detail === 'mentioned' && !mentioned)) {
        return `${base} | done ${e.logged.length} | next ${maxSet(e.logged) + 1}`;
      }
      return `${base} | ${done} | last ${fmtSetsCompact(e.lastTime, e.unit, e.isCardio)} | next ${maxSet(e.logged) + 1}`;
    })
    .join('\n');
}

/** Generic words that never tell exercises apart on their own. */
const GENERIC_NAME_WORDS = new Set([
  'seated', 'standing', 'cable', 'machine', 'dumbbell', 'barbell', 'incline', 'decline', 'single', 'arm',
  'leg', 'legs', 'the', 'and', 'with', 'smith', 'close', 'wide', 'grip', 'one', 'lying', 'kneeling',
]);

/**
 * Name words two or more exercises share ("curl" -> e3, e6): said alone
 * they are ambiguous. Computed here so the model does not have to judge it.
 */
export function sharedNameWords(exercises: WorkoutExercise[]): Array<{ word: string; refs: string[] }> {
  const owners = new Map<string, Set<number>>();
  exercises.forEach((e, i) => {
    for (const w of nameStems(e)) {
      if (GENERIC_NAME_WORDS.has(w)) continue;
      owners.set(w, (owners.get(w) ?? new Set()).add(i));
    }
  });
  return [...owners]
    .filter(([, is]) => is.size >= 2)
    .map(([word, is]) => ({ word, refs: [...is].map(refFor) }));
}

function renderWorkoutDraft(draft: WorkoutParse, ctx: WorkoutParseContext): string {
  const ref = new Map(ctx.exercises.map((e, i) => [e.id, refFor(i)]));
  const compact = draft.items
    .filter((it) => ref.has(it.exerciseId))
    .map((it) => ({
      ex: ref.get(it.exerciseId),
      ...(it.sets.length
        ? {
            sets: it.sets.map((s) => ({
              set: s.setNumber,
              ...(s.minutes != null ? { minutes: s.minutes } : { weight: s.weight, unit: s.unit, reps: s.reps }),
              ...(s.rir != null ? { rir: s.rir } : {}),
              ...(s.note ? { note: s.note } : {}),
            })),
          }
        : {}),
      ...(it.skipped ? { skip: it.skipped.reason } : {}),
      ...(it.pain ? { pain: { set: it.pain.setNumber, note: it.pain.note } } : {}),
    }));
  return JSON.stringify(compact);
}

/** The user message: workout context, optional draft, then the transcript. */
export function buildWorkoutMessage(ctx: WorkoutParseContext, transcript: string, draft?: WorkoutParse | null): string {
  const hasDraft = !!draft && draft.items.length > 0;
  const shared = sharedNameWords(ctx.exercises);
  let msg = '';
  for (const detail of ['full', 'mentioned', 'names'] as WorkoutDetail[]) {
    msg =
      `Exercises (ref | name | sets x reps | unit | done this session | last time | next set):\n` +
      renderWorkoutContext(ctx, detail, transcript) +
      (shared.length ? `
Shared name words: ${shared.map((x) => `${x.word} = ${x.refs.join(', ')}`).join('; ')}` : '') +
      (hasDraft ? `\nCurrent draft: ${renderWorkoutDraft(draft!, ctx)}` : '') +
      `\nThey said: "${transcript.replace(/"/g, "'")}"`;
    // The budget is for the workout context; a long transcript rides on top.
    if (estimateWorkoutPromptTokens(msg) <= WORKOUT_MAX_PROMPT_TOKENS + estimateTokens(transcript)) break;
  }
  return msg;
}

// ---------------------------------------------------------------------------
// Post-processing: tool output -> WorkoutParse
// ---------------------------------------------------------------------------

const ToolSet = z.object({
  set: z.number().int().nullable().optional(),
  weight: z.number().nullable().optional(),
  unit: z.enum(['kg', 'lb']).nullable().optional(),
  reps: z.number().int().nullable().optional(),
  minutes: z.number().int().nullable().optional(),
  rir: z.number().int().nullable().optional(),
  note: z.string().nullable().optional(),
});

export const WorkoutToolOutput = z.object({
  items: z
    .array(
      z.object({
        ex: z.string(),
        sets: z.array(ToolSet).default([]),
        copy_last: z.boolean().optional(),
        skip: z.string().nullable().optional(),
        pain: z.object({ set: z.number().int().nullable().optional(), note: z.string() }).nullable().optional(),
      }),
    )
    .default([]),
  unmatched: z
    .array(
      z.object({
        text: z.string(),
        reason: z.enum(['not_in_workout', 'ambiguous', 'unclear']).catch('unclear'),
        options: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  question: z.string().nullable().optional(),
});
export type WorkoutToolOutput = z.infer<typeof WorkoutToolOutput>;
type RawSet = z.infer<typeof ToolSet>;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Maps a ref the model wrote back to an exercise: "e2", or (a slip) the
 * exercise's name or an alias, taken only when it points at exactly one.
 */
export function exerciseForRef(ref: string | null | undefined, exercises: WorkoutExercise[]): WorkoutExercise | null {
  if (!ref) return null;
  const r = ref.trim();
  const m = r.match(/^e(\d+)\*?$/i);
  if (m) return exercises[Number(m[1]) - 1] ?? null;
  const n = norm(r);
  if (n.length < 3) return null;
  const names = (e: WorkoutExercise) => [e.name, ...(e.aliases ?? [])].map(norm);
  const exact = exercises.filter((e) => names(e).includes(n));
  if (exact.length === 1) return exact[0];
  const partial = exercises.filter((e) => names(e).some((x) => x.includes(n)));
  return partial.length === 1 ? partial[0] : null;
}

const sameNumbers = (s: RawSet, d: CtxSet, ex: WorkoutExercise) =>
  ex.isCardio
    ? (d.minutes ?? null) === (s.minutes ?? null)
    : d.weight === (s.weight ?? null) && (d.unit ?? ex.unit) === (s.unit ?? ex.unit) && d.reps === (s.reps ?? null);

function describeRaw(ex: string, sets: RawSet[]): string {
  const bits = sets.map((s) =>
    s.minutes != null ? `${s.minutes} min` : `${num(s.weight)}${s.unit ? ` ${s.unit}` : ''} for ${num(s.reps)}`,
  );
  return [ex, bits.join(', ')].filter(Boolean).join(' ').slice(0, 200);
}

function setLabel(ex: WorkoutExercise, s: WorkoutParseSet): string {
  return `${ex.name} set ${s.setNumber}`;
}

/**
 * Validates the model's tool input and builds the WorkoutParse:
 * - refs to exercises not in the list become `unmatched` (never invented);
 * - several items for one exercise are merged, in order;
 * - set numbers: null = next after the done sets (and earlier rows); a
 *   later row for the same set number replaces the earlier one;
 * - an exercise's done sets recited as they were are dropped (an echo), as
 *   is any numbered row identical to its done set;
 * - copy_last copies last session's sets still to do;
 * - a skip carries no sets; units, cardio, rir and notes are tidied;
 * - a question is added when a number is missing or a name is ambiguous
 *   and the model did not ask.
 * `draft`: the client's current draft on a correction; its rows are never
 * dropped as echoes.
 */
export function toolOutputToWorkoutParse(
  input: unknown,
  ctx: WorkoutParseContext,
  draft?: WorkoutParse | null,
): WorkoutParse {
  const parsed = WorkoutToolOutput.parse(input);
  const unmatched: WorkoutUnmatched[] = [];
  const questions: string[] = [];
  if (parsed.question?.trim()) questions.push(parsed.question.trim());

  type Acc = { sets: RawSet[]; copyLast: boolean; skip: string | null; pain: { set: number | null; note: string } | null };
  const acc = new Map<string, Acc>();
  for (const it of parsed.items) {
    const ex = exerciseForRef(it.ex, ctx.exercises);
    if (!ex) {
      // Never invent an exercise: what we cannot place goes to unmatched.
      if (it.sets.length || it.skip || it.pain || it.copy_last) {
        unmatched.push({ text: describeRaw(it.ex, it.sets), reason: 'not_in_workout' });
      }
      continue;
    }
    const a = acc.get(ex.id) ?? { sets: [], copyLast: false, skip: null, pain: null };
    a.sets.push(...it.sets);
    a.copyLast ||= !!it.copy_last;
    if (it.skip != null) a.skip = it.skip;
    if (it.pain) a.pain = { set: it.pain.set ?? null, note: it.pain.note };
    acc.set(ex.id, a);
  }

  for (const u of parsed.unmatched) {
    const cands = [...new Map(u.options.map((o) => exerciseForRef(o, ctx.exercises)).filter((e): e is WorkoutExercise => !!e).map((e) => [e.id, e])).values()];
    const text = u.text.trim().slice(0, 200);
    if (!text) continue;
    unmatched.push({
      text,
      reason: u.reason,
      ...(u.reason === 'ambiguous' && cands.length >= 2
        ? { candidates: cands.map((e) => ({ exerciseId: e.id, exerciseName: e.name })) }
        : {}),
    });
  }

  const draftKeys = new Set(
    (draft?.items ?? []).flatMap((it) => it.sets.map((s) => `${it.exerciseId}:${s.setNumber}`)),
  );
  const items: WorkoutParseItem[] = [];
  for (const ex of ctx.exercises) {
    const a = acc.get(ex.id);
    if (!a) continue;
    const item: WorkoutParseItem = { exerciseId: ex.id, exerciseName: ex.name, sets: [] };

    if (a.skip != null) {
      item.skipped = { reason: cleanNote(a.skip, 200) ?? 'Skipped' };
    } else {
      let raw = a.sets;
      // Recited done sets ("leg extension was 110 for 7, 7, 7" when that is
      // what is saved): an echo, not new sets.
      const logged = [...ex.logged].sort((x, y) => x.setNumber - y.setNumber);
      if (
        raw.length > 0 &&
        raw.length <= logged.length &&
        raw.every((s, i) => s.set == null && !s.note && sameNumbers(s, logged[i], ex)) &&
        !(draft?.items ?? []).some((it) => it.exerciseId === ex.id && it.sets.length)
      ) {
        raw = [];
      }

      let next = maxSet(ex.logged) + 1;
      const bySet = new Map<number, WorkoutParseSet>();
      for (const s of raw) {
        const explicit = s.set != null && s.set >= 1 && s.set <= 20 ? s.set : null;
        const setNumber = explicit ?? next;
        if (setNumber > 20) continue;
        next = Math.max(next, setNumber + 1);
        const done = ex.logged.find((d) => d.setNumber === setNumber);
        // A numbered row identical to its done set adds nothing.
        if (
          explicit != null &&
          done &&
          !s.note &&
          sameNumbers(s, done, ex) &&
          !draftKeys.has(`${ex.id}:${setNumber}`)
        ) {
          continue;
        }
        const rir = s.rir != null && s.rir >= 0 && s.rir <= 10 ? s.rir : null;
        bySet.set(setNumber, {
          setNumber,
          weight: ex.isCardio ? null : (s.weight ?? null),
          unit: s.unit ?? ex.unit,
          reps: ex.isCardio ? null : (s.reps ?? null),
          minutes: ex.isCardio ? (s.minutes ?? null) : null,
          rir: ex.isCardio ? null : rir,
          note: cleanNote(s.note, 120),
        });
      }

      if (a.copyLast && bySet.size === 0) {
        const start = maxSet(ex.logged) + 1;
        const copy = ex.lastTime.filter((s) => s.setNumber >= start);
        if (copy.length === 0) {
          questions.push(`I don't have a last session for ${ex.name}. What did you lift?`);
        }
        for (const s of copy) {
          bySet.set(s.setNumber, {
            setNumber: s.setNumber,
            weight: ex.isCardio ? null : s.weight,
            unit: s.unit ?? ex.unit,
            reps: ex.isCardio ? null : s.reps,
            minutes: ex.isCardio ? (s.minutes ?? null) : null,
            rir: null,
            note: null,
          });
        }
      }
      item.sets = [...bySet.values()].sort((x, y) => x.setNumber - y.setNumber);
    }

    if (a.pain) {
      // Only a set that exists (done, drafted now, or in the client's draft); else the exercise in general.
      const exists = (n: number) =>
        ex.logged.some((d) => d.setNumber === n) ||
        item.sets.some((x) => x.setNumber === n) ||
        draftKeys.has(`${ex.id}:${n}`);
      const setNumber = a.pain.set != null && exists(a.pain.set) ? a.pain.set : null;
      item.pain = { setNumber, note: cleanNote(a.pain.note, 60) ?? 'Pain' };
    }
    if (item.sets.length || item.skipped || item.pain) items.push(item);
  }

  if (questions.length === 0) {
    const amb = unmatched.find((u) => u.reason === 'ambiguous');
    if (amb) {
      const names = amb.candidates?.map((c) => c.exerciseName) ?? [];
      questions.push(
        names.length >= 2
          ? `Which one did you mean: ${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}?`
          : `Which exercise was "${amb.text}"?`,
      );
    }
  }
  if (questions.length === 0) {
    const q = missingNumberQuestion(items, ctx);
    if (q) questions.push(q);
  }

  const question = questions[0]?.slice(0, 200);
  return { items, unmatched, ...(question ? { question } : {}) };
}

/** The question for the first set missing a number, or undefined. */
export function missingNumberQuestion(items: WorkoutParseItem[], ctx: WorkoutParseContext): string | undefined {
  for (const it of items) {
    const ex = ctx.exercises.find((e) => e.id === it.exerciseId);
    if (!ex) continue;
    const gap = it.sets.find((s) => (ex.isCardio ? s.minutes == null : s.weight == null || s.reps == null));
    if (gap) {
      return ex.isCardio
        ? `How many minutes on ${ex.name}?`
        : gap.weight == null
          ? `What weight on ${setLabel(ex, gap)}?`
          : `How many reps on ${setLabel(ex, gap)}?`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Haiku call
// ---------------------------------------------------------------------------

export type ClaudeWorkoutResult = {
  parse: WorkoutParse;
  usage: { inputTokens: number; outputTokens: number };
};

/**
 * One forced tool call per utterance, low effort, like the per-exercise
 * parser. Throws on any failure; the route falls back to the local parser.
 */
export async function parseWorkoutWithClaude(
  transcript: string,
  ctx: WorkoutParseContext,
  anthropic: Pick<Anthropic, 'messages'>,
  draft?: WorkoutParse | null,
): Promise<ClaudeWorkoutResult> {
  const response = await anthropic.messages.create({
    model: VOICE_MODEL,
    max_tokens: 4096, // a whole workout is ~25 output tokens per set
    output_config: { effort: 'low' },
    system: WORKOUT_SYSTEM_PROMPT,
    tools: [{ ...LOG_WORKOUT_TOOL, strict: true }],
    tool_choice: { type: 'tool', name: LOG_WORKOUT_TOOL.name },
    messages: [{ role: 'user', content: buildWorkoutMessage(ctx, unglueFor(transcript), draft) }],
  });
  if (response.stop_reason === 'refusal') throw new Error('workout voice parse refused');
  const block = response.content.find(
    (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && b.name === LOG_WORKOUT_TOOL.name,
  );
  if (!block) throw new Error(`workout voice parse: no tool call (stop_reason ${response.stop_reason})`);
  return {
    parse: toolOutputToWorkoutParse(block.input, ctx, draft),
    usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
  };
}

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

/**
 * The parse as a VoiceDraft: what voice_logs stores, and what the existing
 * review helpers (plausibility, countLoggable) take. rir is not carried.
 */
export function workoutParseToDraft(parse: WorkoutParse): VoiceDraft {
  const questions: DraftQuestion[] = parse.question
    ? [{ exerciseId: null, setNumber: null, text: parse.question }]
    : [];
  return {
    sets: parse.items.flatMap((it) =>
      it.sets.map((s) => ({
        exerciseId: it.exerciseId,
        setNumber: s.setNumber,
        weight: s.weight,
        unit: s.unit,
        reps: s.reps,
        minutes: s.minutes,
        note: s.note,
      })),
    ),
    skips: parse.items.flatMap((it) => (it.skipped ? [{ exerciseId: it.exerciseId, reason: it.skipped.reason }] : [])),
    pains: parse.items.flatMap((it) =>
      it.pain ? [{ exerciseId: it.exerciseId, setNumber: it.pain.setNumber, note: it.pain.note }] : [],
    ),
    questions,
  };
}

/** One item of the log-workout request (see batch.ts). */
export type WorkoutBatchItem = {
  exerciseId: string;
  sets: Array<SetBody & { voiceNote?: boolean }>;
  skip?: { reason: string };
  pain?: { setNumber: number | null; note: string };
};

/**
 * The confirmed parse as log-workout items, through the same payload logic
 * as the per-exercise sheet (draftToSetBodies): incomplete rows are held
 * back, a correction of a done set keeps its video, RIR and note, and set
 * notes said now are marked voiceNote. A said rir wins over the carried one.
 */
export function workoutParseToBatchItems(
  parse: WorkoutParse,
  exercises: ExerciseKind[],
): { items: WorkoutBatchItem[]; incomplete: VoiceDraft['sets'] } {
  const draft = workoutParseToDraft(parse);
  const { bodies, incomplete } = draftToSetBodies(draft, exercises);
  const rirOf = new Map<string, number | null>(
    parse.items.flatMap((it) => it.sets.map((s): [string, number | null] => [`${it.exerciseId}:${s.setNumber}`, s.rir])),
  );
  const said = new Set(draft.sets.filter((r) => r.note?.trim()).map((r) => `${r.exerciseId}:${r.setNumber}`));
  const items: WorkoutBatchItem[] = [];
  const byEx = new Map<string, WorkoutBatchItem>();
  const itemFor = (id: string) => {
    let it = byEx.get(id);
    if (!it) {
      it = { exerciseId: id, sets: [] };
      byEx.set(id, it);
      items.push(it);
    }
    return it;
  };
  for (const b of bodies) {
    const k = `${b.exerciseId}:${b.setNumber}`;
    const rir = rirOf.get(k);
    const body: SetBody & { voiceNote?: boolean } = { ...b };
    if (rir != null) body.rir = rir;
    if (body.notes && said.has(k)) body.voiceNote = true;
    itemFor(b.exerciseId).sets.push(body);
  }
  for (const it of parse.items) {
    if (it.skipped) itemFor(it.exerciseId).skip = { reason: it.skipped.reason };
    if (it.pain) itemFor(it.exerciseId).pain = { ...it.pain };
  }
  return { items, incomplete };
}

// ---------------------------------------------------------------------------
// Request schema for a correction turn (the client's current draft)
// ---------------------------------------------------------------------------

const ParseSetSchema = z.object({
  setNumber: z.number().int().min(1).max(20),
  weight: z.number().min(-500).max(1500).nullable(),
  unit: z.enum(['kg', 'lb']),
  reps: z.number().int().min(0).max(500).nullable(),
  minutes: z.number().int().min(0).max(600).nullable(),
  rir: z.number().int().min(0).max(10).nullable(),
  note: z.string().max(500).nullable(),
});

export const WorkoutParseSchema = z.object({
  items: z
    .array(
      z.object({
        exerciseId: z.string().uuid(),
        exerciseName: z.string().max(200),
        sets: z.array(ParseSetSchema).max(20),
        skipped: z.object({ reason: z.string().max(500) }).optional(),
        pain: z.object({ setNumber: z.number().int().min(1).max(20).nullable(), note: z.string().max(500) }).optional(),
      }),
    )
    .max(30),
  unmatched: z
    .array(
      z.object({
        text: z.string().max(300),
        reason: z.enum(['not_in_workout', 'ambiguous', 'unclear']),
        candidates: z.array(z.object({ exerciseId: z.string().uuid(), exerciseName: z.string().max(200) })).max(10).optional(),
      }),
    )
    .max(20),
  question: z.string().max(300).optional(),
});
