/**
 * Voice parser eval (Andrew's standing rule: every AI feature gets one).
 *
 *   npm run voice-eval            real Haiku + local baseline
 *   npm run voice-eval -- --local local parser only (no API calls)
 *
 * 63 realistic utterances against fixed legs-day and back-day (superset)
 * contexts (no database), each with the exact draft we expect. A case passes when the sets match
 * exactly (exercise, set number, weight, unit, reps, minutes), skips and
 * pain flags match (including the pain's set number, or null for the
 * whole exercise), pain notes are short labels, set notes are short, any
 * expected note word is present, and a question is asked exactly when one
 * is expected (no question otherwise). Costs about 2 cents per full run.
 */
import { config } from 'dotenv';

import { parseWithClaude } from '../src/lib/voice/claude-parser';
import { parseLocally } from '../src/lib/voice/local-parser';
import type { VoiceContext, VoiceDraft, VoiceExercise } from '../src/lib/voice/types';
import { backDay, CALVES, CURL, CURL_DB, DEADLIFT, HACK, LEG_EXT, legsDay, PULLDOWN, ROW, TREAD } from '../tests/voice/fixtures';

config({ path: '.env.local', quiet: true });

const NAMES: Record<string, string> = {
  LE: LEG_EXT, H: HACK, C: CURL, CA: CALVES, T: TREAD,
  DL: DEADLIFT, LP: PULLDOWN, R: ROW, DC: CURL_DB,
};
const NAME_OF = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [v, k]));

/** [exercise, set, weight, unit, reps] or [exercise, set, 'min', minutes] */
type ExpSet = [string, number, number | null, 'kg' | 'lb', number | null] | [string, number, 'min', number];

type Case = {
  name: string;
  said: string;
  /** Hack squat with nothing logged yet, on set 1. */
  fresh?: boolean;
  /** This exercise is current, nothing logged on it yet, on set 1. */
  freshEx?: string;
  current?: string;
  currentSet?: number;
  draft?: ExpSet[];
  sets: ExpSet[];
  skips?: string[];
  /** [exercise, set]; set null = the exercise in general. Checked exactly. */
  pains?: Array<[string, number | null]>;
  /** true = a question is required; absent/false = NO question allowed. */
  question?: boolean;
  noteHas?: string;
  /** Every pain note must contain this (case-insensitive) and be short. */
  painNoteHas?: string;
  /** Another acceptable set list, for genuinely ambiguous input. */
  orSets?: ExpSet[];
  /** Overrides on the current exercise (name, history), applied last. */
  patch?: Partial<VoiceExercise>;
  /** Back day (Lat Pulldown + Seated Cable Row superset, on pulldown set 1) instead of legs. */
  back?: boolean;
  /** Back day: sets already done this session, by exercise. */
  done?: Partial<Record<string, ExpSet[]>>;
};

const CASES: Case[] = [
  { name: 'three sets, one weight (design example)', fresh: true, said: '72.5 for 7, then 7, then 6',
    sets: [['H', 1, 72.5, 'kg', 7], ['H', 2, 72.5, 'kg', 7], ['H', 3, 72.5, 'kg', 6]] },
  { name: 'current set only', said: '75 for 6', sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'explicit set number', said: 'set 3, 75 for 6', sets: [['H', 3, 75, 'kg', 6]] },
  { name: 'same as last time', said: 'same as last time',
    sets: [['H', 2, 70, 'kg', 7], ['H', 3, 70, 'kg', 6]] },
  { name: 'add 2.5 with reps', said: 'add 2.5 and I got 6', sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'add 2.5 without reps asks', said: 'add 2.5', sets: [['H', 2, 75, 'kg', null]], question: true },
  { name: 'number words', said: 'seventy two point five for seven', sets: [['H', 2, 72.5, 'kg', 7]] },
  { name: 'pounds', said: '160 pounds for 8', sets: [['H', 2, 160, 'lb', 8]] },
  { name: 'kilos and reps words', said: '80 kilos 5 reps', sets: [['H', 2, 80, 'kg', 5]] },
  { name: 'ASR "for" as 4', said: '72.5 4 7', sets: [['H', 2, 72.5, 'kg', 7]] },
  { name: 'ASR glued "for" (real Edge output)', fresh: true, said: '72.547, then seven, then 6.',
    sets: [['H', 1, 72.5, 'kg', 7], ['H', 2, 72.5, 'kg', 7], ['H', 3, 72.5, 'kg', 6]] },
  { name: 'reps at weight', said: '8 reps at 70', sets: [['H', 2, 70, 'kg', 8]] },
  { name: 'words, three sets', said: 'seventy five for eight eight and seven',
    sets: [['H', 2, 75, 'kg', 8], ['H', 3, 75, 'kg', 8], ['H', 4, 75, 'kg', 7]] },
  { name: 'note on a set', said: '75 for 6, felt easy', sets: [['H', 2, 75, 'kg', 6]], noteHas: 'easy' },
  { name: 'skip with reason', said: 'skip calves, machine taken', sets: [], skips: ['CA'] },
  { name: 'pain on last set', said: 'knee hurt on the last set', sets: [], pains: [['H', 1]] },
  { name: 'two exercises in one go',
    said: 'hack squat 75 for 6 and 6, then hamstring curls 120 for 8 and 7',
    sets: [['H', 2, 75, 'kg', 6], ['H', 3, 75, 'kg', 6], ['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 7]] },
  { name: 'current plus fixing another exercise',
    said: 'did 75 for 8 on hack, and leg extension last set was actually 110 for 6',
    sets: [['H', 2, 75, 'kg', 8], ['LE', 3, 110, 'kg', 6]] },
  { name: 'skip plus a set', said: 'skip calves, machine taken, and 75 for 7 on hack',
    sets: [['H', 2, 75, 'kg', 7]], skips: ['CA'] },
  { name: 'same as last time for another exercise', said: 'same as last time for the curls',
    sets: [['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 7]] },
  { name: 'lb exercise default unit', current: 'C', currentSet: 1, said: '120 for 8, 8',
    sets: [['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 8]] },
  { name: 'cardio minutes', current: 'T', currentSet: 1, said: '20 minutes on the treadmill',
    sets: [['T', 1, 'min', 20]] },
  { name: 'vague: no numbers', said: 'did a few sets', sets: [], question: true },
  // "75" could be the weight or the reps: asking is right; drafting the
  // weight with reps left open is also fine. Inventing reps is not.
  { name: 'vague: weight only', said: 'did 75', sets: [['H', 2, 75, 'kg', null]], orSets: [], question: true },
  // ---- corrections (draft in, updated draft out) ----
  { name: 'fix: the last one was 6', fresh: true, said: 'no, the last one was 6',
    draft: [['H', 1, 72.5, 'kg', 7], ['H', 2, 72.5, 'kg', 7], ['H', 3, 72.5, 'kg', 7]],
    sets: [['H', 1, 72.5, 'kg', 7], ['H', 2, 72.5, 'kg', 7], ['H', 3, 72.5, 'kg', 6]] },
  { name: 'fix: change the weight', said: 'make that 77.5', draft: [['H', 2, 75, 'kg', 6]],
    sets: [['H', 2, 77.5, 'kg', 6]] },
  { name: 'fix: one set reps', said: 'set 2 was 8 reps not 6',
    draft: [['H', 2, 75, 'kg', 6], ['H', 3, 75, 'kg', 6]],
    sets: [['H', 2, 75, 'kg', 8], ['H', 3, 75, 'kg', 6]] },
  { name: 'fix: add another set', said: 'oh and add a third set, 70 for 8', draft: [['H', 2, 75, 'kg', 6]],
    sets: [['H', 2, 75, 'kg', 6], ['H', 3, 70, 'kg', 8]] },
  { name: 'fix: pain on the drafted set', said: 'my knee hurt on that one', draft: [['H', 2, 75, 'kg', 6]],
    sets: [['H', 2, 75, 'kg', 6]], pains: [['H', 2]] },
  // ---- Andrew's real test, 2026-12-17 (Edge, Leg Extension, nothing logged) ----
  // Pain belongs to the set talked about just before it; "copy the second
  // one" is a clear instruction, so no question.
  { name: 'andrew 12-17: pain after set 1, copy the second', freshEx: 'LE',
    said: 'So 75 kilos for five reps. And knee pain as well. And on the second set I did around 80 kilos for five. And I forgot what I did for the third set, so I guess just copy the second one.',
    sets: [['LE', 1, 75, 'kg', 5], ['LE', 2, 80, 'kg', 5], ['LE', 3, 80, 'kg', 5]],
    pains: [['LE', 1]], painNoteHas: 'knee' },
  { name: 'andrew variant: pain after set 2', freshEx: 'LE',
    said: 'First set 75 for 5. Second set 80 for 5 and my knee started hurting. Third set same as the second.',
    sets: [['LE', 1, 75, 'kg', 5], ['LE', 2, 80, 'kg', 5], ['LE', 3, 80, 'kg', 5]],
    pains: [['LE', 2]], painNoteHas: 'knee' },
  { name: 'andrew variant: copy the last one', freshEx: 'LE',
    said: '75 kilos for 5, then 80 for 5, and for the third one just copy the last one',
    sets: [['LE', 1, 75, 'kg', 5], ['LE', 2, 80, 'kg', 5], ['LE', 3, 80, 'kg', 5]] },
  { name: 'andrew variant: pain before any set = exercise level', freshEx: 'LE',
    said: 'My lower back is a bit tight today. 75 for 5, 80 for 5, 80 for 5.',
    sets: [['LE', 1, 75, 'kg', 5], ['LE', 2, 80, 'kg', 5], ['LE', 3, 80, 'kg', 5]],
    pains: [['LE', null]], painNoteHas: 'back' },
  // Counterweighted machine: the load is negative and history says so.
  { name: 'negative weight: minus 20 for 10', said: 'minus 20 for 10',
    patch: {
      name: 'Assisted Pull-up',
      logged: [{ setNumber: 1, weight: -20, unit: 'kg', reps: 10 }],
      lastTime: [{ setNumber: 1, weight: -25, unit: 'kg', reps: 9 }, { setNumber: 2, weight: -25, unit: 'kg', reps: 8 }],
    },
    sets: [['H', 2, -20, 'kg', 10]] },
  { name: 'bodyweight for 12', freshEx: 'CA', said: 'bodyweight for 12', sets: [['CA', 1, 0, 'kg', 12]] },
  // ---- how clients actually talk (added 2026-12-18) ----
  { name: 'filler words', said: 'uh okay so um I did like seventy five, yeah seventy five for six',
    sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'same weight, new reps', said: 'same weight, 7 reps', sets: [['H', 2, 72.5, 'kg', 7]] },
  { name: 'same again', said: 'same again', sets: [['H', 2, 72.5, 'kg', 7]] },
  { name: 'failed at', said: 'I failed at 5 on 80', sets: [['H', 2, 80, 'kg', 5]] },
  { name: 'sets of reps (fresh)', fresh: true, said: 'did 3 sets of 8 at 75',
    sets: [['H', 1, 75, 'kg', 8], ['H', 2, 75, 'kg', 8], ['H', 3, 75, 'kg', 8]] },
  { name: '3 by 8 (fresh)', fresh: true, said: '75, 3 by 8',
    sets: [['H', 1, 75, 'kg', 8], ['H', 2, 75, 'kg', 8], ['H', 3, 75, 'kg', 8]] },
  { name: 'and a half', said: 'seventy two and a half for seven', sets: [['H', 2, 72.5, 'kg', 7]] },
  { name: 'two different sets', said: 'I did 75 for 6 and 70 for 8',
    sets: [['H', 2, 75, 'kg', 6], ['H', 3, 70, 'kg', 8]] },
  { name: 'self-correction mid sentence', said: '80 for 6, no wait, 85 for 6', sets: [['H', 2, 85, 'kg', 6]] },
  { name: 'reps in the tank', said: '75 for 6, had 2 left in the tank', sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'big jump kept as said', said: '175 for 6', sets: [['H', 2, 175, 'kg', 6]] },
  { name: 'fix a logged set', said: 'the first set was actually 6 not 7', sets: [['H', 1, 72.5, 'kg', 6]] },
  { name: 'kilos on a pounds exercise', said: 'hamstring curls 50 kilos for 10 and 10',
    sets: [['C', 1, 50, 'kg', 10], ['C', 2, 50, 'kg', 10]] },
  { name: 'pounds words', current: 'C', currentSet: 1, said: 'a hundred and ten pounds for ten',
    sets: [['C', 1, 110, 'lb', 10]] },
  { name: 'skip cardio', said: 'skip the treadmill, no time today', sets: [], skips: ['T'] },
  { name: 'incline walk minutes', current: 'T', currentSet: 1, said: 'ten minutes incline walk',
    sets: [['T', 1, 'min', 10]] },
  { name: 'pain on a named set, no numbers', said: 'my shoulder clicked on the first set',
    sets: [], pains: [['H', 1]], painNoteHas: 'shoulder' },
  { name: 'lebanese "yalla"', said: 'yalla 75 for 6 khalas', sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'reps first, weight after', said: 'six reps, seventy five kilos', sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'all three sets of leg extension redone',
    said: 'leg extension was 110 for 8, 8, and 6',
    sets: [['LE', 1, 110, 'kg', 8], ['LE', 2, 110, 'kg', 8], ['LE', 3, 110, 'kg', 6]] },
  // ---- supersets (back day: Lat Pulldown + Seated Cable Row, 2026-12-18) ----
  // Andrew: "I can say this exercise and this exercise, and it'll save to both."
  { name: 'superset: both by name', back: true, said: 'pulldown 60 for 10, row 50 for 12',
    sets: [['LP', 1, 60, 'kg', 10], ['R', 1, 50, 'kg', 12]] },
  { name: 'superset: first one, second one', back: true, said: 'first one 60 for 10, second one 50 for 12',
    sets: [['LP', 1, 60, 'kg', 10], ['R', 1, 50, 'kg', 12]] },
  { name: 'superset: A1 A2', back: true, said: 'A1 60 for 10, A2 50 for 12',
    sets: [['LP', 1, 60, 'kg', 10], ['R', 1, 50, 'kg', 12]] },
  { name: 'superset: both for 3 rounds', back: true, said: 'both for 3 rounds, 60 for 10 and 50 for 12',
    sets: [['LP', 1, 60, 'kg', 10], ['LP', 2, 60, 'kg', 10], ['LP', 3, 60, 'kg', 10],
      ['R', 1, 50, 'kg', 12], ['R', 2, 50, 'kg', 12], ['R', 3, 50, 'kg', 12]] },
  { name: 'superset: whole superset at once', back: true,
    said: 'did the superset: pulldown 60 10 10 8, rows 50 12 12 10',
    sets: [['LP', 1, 60, 'kg', 10], ['LP', 2, 60, 'kg', 10], ['LP', 3, 60, 'kg', 8],
      ['R', 1, 50, 'kg', 12], ['R', 2, 50, 'kg', 12], ['R', 3, 50, 'kg', 10]] },
  { name: 'superset: pain on the second exercise', back: true,
    said: 'pulldown 60 for 10, row 50 for 12, my lower back was tight on the rows',
    sets: [['LP', 1, 60, 'kg', 10], ['R', 1, 50, 'kg', 12]], pains: [['R', 1]], painNoteHas: 'back' },
  { name: 'superset: round 2, no names', back: true, currentSet: 2,
    done: { LP: [['LP', 1, 60, 'kg', 10]], R: [['R', 1, 50, 'kg', 12]] },
    said: '60 for 9 and 50 for 11',
    sets: [['LP', 2, 60, 'kg', 9], ['R', 2, 50, 'kg', 11]] },
  { name: 'superset: on the row, one set', back: true, current: 'R', currentSet: 2,
    done: { LP: [['LP', 1, 60, 'kg', 10], ['LP', 2, 60, 'kg', 9]], R: [['R', 1, 50, 'kg', 12]] },
    said: '50 for 11', sets: [['R', 2, 50, 'kg', 11]] },
];

function contextFor(c: Case): VoiceContext {
  const base = c.back ? backDay() : legsDay();
  if (c.done) {
    base.exercises = base.exercises.map((e) => {
      const d = c.done?.[NAME_OF[e.id]];
      return d ? { ...e, logged: toDraft(d).sets.map((s) => ({ setNumber: s.setNumber, weight: s.weight, unit: s.unit, reps: s.reps })) } : e;
    });
  }
  if (c.fresh) {
    base.exercises = base.exercises.map((e) => (e.id === HACK ? { ...e, logged: [] } : e));
    base.currentSetNumber = 1;
  }
  if (c.freshEx) {
    const id = NAMES[c.freshEx];
    base.exercises = base.exercises.map((e) => (e.id === id ? { ...e, logged: [] } : e));
    base.currentExerciseId = id;
    base.currentSetNumber = 1;
  }
  if (c.current) base.currentExerciseId = NAMES[c.current];
  if (c.currentSet) base.currentSetNumber = c.currentSet;
  if (c.patch) {
    base.exercises = base.exercises.map((e) => (e.id === base.currentExerciseId ? { ...e, ...c.patch } : e));
  }
  return base;
}

function toDraft(sets: ExpSet[]): VoiceDraft {
  return {
    sets: sets.map((s) => {
      const id = NAMES[s[0]];
      if (s[2] === 'min') return { exerciseId: id, setNumber: s[1], weight: null, unit: 'kg' as const, reps: null, minutes: s[3] as number, note: null };
      return { exerciseId: id, setNumber: s[1], weight: s[2] as number | null, unit: s[3] as 'kg' | 'lb', reps: s[4] as number | null, minutes: null, note: null };
    }),
    skips: [],
    pains: [],
    questions: [],
  };
}

const setKey = (s: VoiceDraft['sets'][number], cardio: boolean) =>
  cardio
    ? `${NAME_OF[s.exerciseId] ?? '??'} s${s.setNumber} ${s.minutes}min`
    : `${NAME_OF[s.exerciseId] ?? '??'} s${s.setNumber} ${s.weight}${s.unit}x${s.reps}`;

function grade(c: Case, got: VoiceDraft): string[] {
  const problems: string[] = [];
  const isCardio = (id: string) => id === TREAD;
  const keys = (sets: ExpSet[]) => toDraft(sets).sets.map((s) => setKey(s, isCardio(s.exerciseId))).sort().join('|');
  const want = keys(c.sets);
  const have = got.sets.map((s) => setKey(s, isCardio(s.exerciseId))).sort().join('|');
  if (have !== want && !(c.orSets && have === keys(c.orSets))) {
    problems.push(`sets: want [${want.split('|').join(', ')}] got [${have.split('|').join(', ')}]`);
  }
  const wantSkips = (c.skips ?? []).sort().join(',');
  const haveSkips = got.skips.map((s) => NAME_OF[s.exerciseId] ?? '??').sort().join(',');
  if (wantSkips !== haveSkips) problems.push(`skips: want [${wantSkips}] got [${haveSkips}]`);
  const wantPains = (c.pains ?? []).map(([e, n]) => `${e}:${n}`).sort().join(',');
  const havePains = got.pains.map((p) => `${NAME_OF[p.exerciseId] ?? '??'}:${p.setNumber}`).sort().join(',');
  if (wantPains !== havePains) problems.push(`pains: want [${wantPains}] got [${havePains}]`);
  if (!!c.question !== got.questions.length > 0) {
    problems.push(c.question ? 'expected a question, none asked' : `unexpected question: "${got.questions[0]?.text}"`);
  }
  if (c.painNoteHas) {
    for (const p of got.pains) {
      if (!p.note.toLowerCase().includes(c.painNoteHas) || p.note.length > 40) {
        problems.push(`pain note should be short and mention "${c.painNoteHas}": got "${p.note}"`);
      }
    }
  }
  // Set notes stay short (Andrew, 12-17: no transcript fragments on cards).
  for (const s of got.sets) {
    if (s.note && s.note.length > 60) problems.push(`set ${s.setNumber} note too long: "${s.note}"`);
  }
  if (c.noteHas && !got.sets.some((s) => s.note?.toLowerCase().includes(c.noteHas!))) {
    problems.push(`no note containing "${c.noteHas}"`);
  }
  return problems;
}

async function main() {
  const localOnly = process.argv.includes('--local');
  const results = { claude: 0, local: 0 };
  const claudeFails: string[] = [];
  const localFails: string[] = [];
  let inTok = 0;
  let outTok = 0;
  let maxIn = 0;
  let calls = 0;
  let ms = 0;
  let claudeError: string | null = localOnly ? 'skipped (--local)' : process.env.ANTHROPIC_API_KEY ? null : 'ANTHROPIC_API_KEY not set';

  for (const c of CASES) {
    const ctx = contextFor(c);
    const draft = c.draft ? toDraft(c.draft) : null;

    const local = parseLocally(c.said, ctx, draft);
    const lp = grade(c, local);
    if (lp.length === 0) results.local++;
    else localFails.push(`  - ${c.name} ("${c.said}"): ${lp.join('; ')}`);

    if (claudeError) continue;
    try {
      // A hung request (weak network) is retried, never graded: only the
      // model's answers count.
      let r: Awaited<ReturnType<typeof parseWithClaude>> | null = null;
      let t = Date.now();
      for (let attempt = 1; !r; attempt++) {
        t = Date.now();
        try {
          r = await parseWithClaude(c.said, ctx, draft);
        } catch (err) {
          const msg = String((err as Error).message);
          if (attempt >= 4 || !/timed out|connection|ECONNRESET|ENOTFOUND|socket/i.test(msg)) throw err;
          process.stdout.write('~');
          await new Promise((res) => setTimeout(res, 3000));
        }
      }
      ms += Date.now() - t;
      calls++;
      inTok += r.usage.inputTokens;
      outTok += r.usage.outputTokens;
      maxIn = Math.max(maxIn, r.usage.inputTokens);
      const p = grade(c, r.draft);
      if (p.length === 0) results.claude++;
      else claudeFails.push(`  - ${c.name} ("${c.said}"): ${p.join('; ')}`);
      process.stdout.write(p.length === 0 ? '.' : 'F');
    } catch (err) {
      const e = err as { status?: number; message?: string };
      claudeError = `${e.status ?? ''} ${e.message ?? String(err)}`.trim();
    }
  }
  console.log('\n');

  const n = CASES.length;
  if (claudeError) {
    console.log(`Claude Haiku: NOT RUN (${claudeError})`);
  } else {
    // Haiku 5.5, prompts under 100K tokens: $0.10 / $0.50 per million.
    const cost = (inTok * 0.1 + outTok * 0.5) / 1e6;
    console.log(`Claude Haiku: ${results.claude}/${n} passed (${Math.round((results.claude / n) * 100)}%)`);
    console.log(
      `  tokens per call: ${Math.round(inTok / calls)} in (max ${maxIn}), ${Math.round(outTok / calls)} out; ` +
        `avg ${Math.round(ms / calls)} ms; run cost $${cost.toFixed(4)}, per call $${(cost / calls).toFixed(6)}`,
    );
    if (claudeFails.length) console.log(claudeFails.join('\n'));
  }
  console.log(`\nLocal parser (fallback baseline): ${results.local}/${n} passed`);
  if (process.argv.includes('--verbose')) console.log(localFails.join('\n'));

  if (claudeError && !localOnly) process.exit(2);
}

void main();
