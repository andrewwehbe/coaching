/**
 * Whole-workout voice parser eval (sibling of voice-eval.ts).
 *
 *   npx tsx --conditions=react-server scripts/voice-eval-workout.ts            Haiku + local
 *   npx tsx --conditions=react-server scripts/voice-eval-workout.ts --local    local only (no API calls)
 *   add --verbose to list the local parser's failures
 *
 * Realistic one-breath utterances about a whole workout against fixed
 * contexts (no database): legs day fresh (nothing logged), legs day mid
 * workout, back day with a superset, and a day with two curls (to force
 * ambiguity). A case passes when the sets match exactly (exercise, set
 * number, weight, unit, reps / minutes), skips and pain flags match, the
 * unmatched reasons match (ambiguous ones naming the right candidates), and
 * a question is asked exactly when expected. Costs well under a cent a run.
 */
import { config } from 'dotenv';
import Anthropic from '@anthropic-ai/sdk';

import { parseWorkoutVoice } from '../src/lib/voice/claude-parser';
import { parseWorkoutLocally } from '../src/lib/voice/workout-local-parser';
import type { WorkoutParse, WorkoutParseContext } from '../src/lib/voice/workout-parse';
import { backDay, CALVES, CURL, CURL_DB, DEADLIFT, HACK, LEG_EXT, legsDay, PULLDOWN, ROW, TREAD } from '../tests/voice/fixtures';

config({ path: '.env.local', quiet: true });

const NAMES: Record<string, string> = {
  LE: LEG_EXT, H: HACK, C: CURL, CA: CALVES, T: TREAD, DL: DEADLIFT, LP: PULLDOWN, R: ROW, DC: CURL_DB,
};
const CODE = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [v, k]));

/** [exercise, set, weight, unit, reps] or [exercise, set, 'min', minutes] */
type ExpSet = [string, number, number | null, 'kg' | 'lb', number | null] | [string, number, 'min', number];

type Ctx = 'fresh' | 'mid' | 'back' | 'twin';

type Case = {
  name: string;
  ctx: Ctx;
  said: string;
  sets: ExpSet[];
  orSets?: ExpSet[];
  skips?: string[];
  pains?: Array<[string, number | null]>;
  /** Another acceptable pain list. */
  orPains?: Array<[string, number | null]>;
  painNoteHas?: string;
  /** Expected unmatched reasons (order free). 'ambiguous:C,DC' also checks candidates. */
  unmatched?: string[];
  /** true = required, 'any' = either, absent = none allowed. */
  question?: boolean | 'any';
  /** [exercise, set, rir] that must be present. */
  rir?: [string, number, number];
  /** Current draft (a correction turn). */
  draft?: ExpSet[];
};

const CASES: Case[] = [
  // ---- the design example and the whole workout in one breath ----
  { name: "andrew's example", ctx: 'fresh',
    said: 'leg extension 145 for 7 and 150 for 6, then hack squat 72.5 for 8, 8 and 7, skip calf raises, curls 20 kilos 12 reps',
    sets: [['LE', 1, 145, 'kg', 7], ['LE', 2, 150, 'kg', 6], ['H', 1, 72.5, 'kg', 8], ['H', 2, 72.5, 'kg', 8], ['H', 3, 72.5, 'kg', 7], ['C', 1, 20, 'kg', 12]],
    skips: ['CA'] },
  { name: 'whole workout, one breath', ctx: 'fresh',
    said: 'ok so leg extensions 110 for 8, 8, 7, hack squat 70 for 7, 7 and 6, hamstring curls 120 pounds for 8 and 7, calf raises 60 for 12, 12, 10, and 15 minutes on the treadmill',
    sets: [['LE', 1, 110, 'kg', 8], ['LE', 2, 110, 'kg', 8], ['LE', 3, 110, 'kg', 7], ['H', 1, 70, 'kg', 7], ['H', 2, 70, 'kg', 7], ['H', 3, 70, 'kg', 6],
      ['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 7], ['CA', 1, 60, 'kg', 12], ['CA', 2, 60, 'kg', 12], ['CA', 3, 60, 'kg', 10], ['T', 1, 'min', 15]] },
  { name: 'mid workout: rest of the day', ctx: 'mid',
    said: 'hack squat 75 for 6 and 6, curls 120 for 8 and 7, calves 50 for 12 12 12',
    sets: [['H', 2, 75, 'kg', 6], ['H', 3, 75, 'kg', 6], ['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 7], ['CA', 1, 50, 'kg', 12], ['CA', 2, 50, 'kg', 12], ['CA', 3, 50, 'kg', 12]] },
  // ---- partial workouts, order ----
  { name: 'partial: one exercise', ctx: 'mid', said: 'hamstring curls 120 for 8 and 8',
    sets: [['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 8]] },
  { name: 'order independent', ctx: 'fresh', said: 'did calves first, 60 for 12 twice, then leg extension 100 for 10',
    sets: [['CA', 1, 60, 'kg', 12], ['CA', 2, 60, 'kg', 12], ['LE', 1, 100, 'kg', 10]] },
  // ---- fuzzy names and positions ----
  { name: 'fuzzy: extensions + hack', ctx: 'fresh', said: 'extensions 105 for 8, hack 70 for 8',
    sets: [['LE', 1, 105, 'kg', 8], ['H', 1, 70, 'kg', 8]] },
  { name: 'fuzzy: the curl one', ctx: 'fresh', said: 'the curl one, 110 for 10 and 10',
    sets: [['C', 1, 110, 'lb', 10], ['C', 2, 110, 'lb', 10]] },
  { name: 'position: last exercise', ctx: 'fresh', said: 'last exercise, 20 minutes', sets: [['T', 1, 'min', 20]] },
  { name: 'position: first one', ctx: 'fresh', said: 'first one was 100 for 9, 9 and 8',
    sets: [['LE', 1, 100, 'kg', 9], ['LE', 2, 100, 'kg', 9], ['LE', 3, 100, 'kg', 8]] },
  { name: 'ASR "for" as 4', ctx: 'fresh', said: 'leg extension 100 4 10, hack 70 4 8',
    sets: [['LE', 1, 100, 'kg', 10], ['H', 1, 70, 'kg', 8]] },
  { name: 'number words, shared weight', ctx: 'fresh', said: 'hack squat seventy two and a half for eight eight and seven',
    sets: [['H', 1, 72.5, 'kg', 8], ['H', 2, 72.5, 'kg', 8], ['H', 3, 72.5, 'kg', 7]] },
  { name: 'lebanese filler', ctx: 'fresh', said: 'yalla, extensions 100 for 10 w hack 70 for 8 khalas',
    sets: [['LE', 1, 100, 'kg', 10], ['H', 1, 70, 'kg', 8]] },
  // ---- same as last time, units ----
  { name: 'same as last time, two exercises', ctx: 'fresh', said: 'hack squat same as last time, and curls same as last time',
    sets: [['H', 1, 70, 'kg', 7], ['H', 2, 70, 'kg', 7], ['H', 3, 70, 'kg', 6], ['C', 1, 120, 'lb', 8], ['C', 2, 120, 'lb', 7]] },
  { name: 'kilos on a pounds exercise', ctx: 'fresh', said: 'curls 50 kilos for 10, 10',
    sets: [['C', 1, 50, 'kg', 10], ['C', 2, 50, 'kg', 10]] },
  { name: 'pounds on a kilos exercise', ctx: 'fresh', said: 'leg extension 200 pounds for 10, hack 70 for 8',
    sets: [['LE', 1, 200, 'lb', 10], ['H', 1, 70, 'kg', 8]] },
  { name: 'rir said', ctx: 'fresh', said: 'hack squat 70 for 8 with 2 in the tank', sets: [['H', 1, 70, 'kg', 8]], rir: ['H', 1, 2] },
  // ---- skips and pain ----
  { name: 'pain on a set mid list', ctx: 'fresh', said: 'hack squat 70 for 8, then 75 for 6 and my knee hurt, leg extension 100 for 10',
    sets: [['H', 1, 70, 'kg', 8], ['H', 2, 75, 'kg', 6], ['LE', 1, 100, 'kg', 10]], pains: [['H', 2]], painNoteHas: 'knee' },
  { name: 'skip + pain elsewhere, no sets', ctx: 'mid', said: 'skip the treadmill, no time, and my lower back was tight on hack squat',
    sets: [], skips: ['T'], pains: [['H', null]], orPains: [['H', 1]], painNoteHas: 'back' },
  // ---- never invent an exercise ----
  { name: 'unknown exercise alongside known', ctx: 'fresh', said: 'leg extension 100 for 10, then bench press 60 for 8',
    sets: [['LE', 1, 100, 'kg', 10]], unmatched: ['not_in_workout'], question: 'any' },
  { name: 'only an unknown exercise', ctx: 'fresh', said: 'did 3 sets of pull ups, 10, 8 and 6',
    sets: [], unmatched: ['not_in_workout'], question: 'any' },
  // ---- ambiguity -> question ----
  { name: 'ambiguous: curls with two curls', ctx: 'twin', said: 'curls 20 for 12',
    sets: [], unmatched: ['ambiguous:C,DC'], question: true },
  { name: 'two similar names told apart', ctx: 'twin', said: 'hamstring curls 120 for 8, dumbbell curls 15 for 12',
    sets: [['C', 1, 120, 'lb', 8], ['DC', 1, 15, 'kg', 12]] },
  { name: 'weight without reps asks', ctx: 'fresh', said: 'hack squat 80', sets: [['H', 1, 80, 'kg', null]], orSets: [], question: true },
  { name: 'names, no numbers asks', ctx: 'fresh', said: 'did leg extensions and hack squats', sets: [], question: true },
  // ---- supersets ----
  { name: 'superset: 3 rounds + curls', ctx: 'back', said: 'superset, 3 rounds, 60 for 10 and 50 for 12, then dumbbell curls 14 for 12, 12',
    sets: [['LP', 1, 60, 'kg', 10], ['LP', 2, 60, 'kg', 10], ['LP', 3, 60, 'kg', 10], ['R', 1, 50, 'kg', 12], ['R', 2, 50, 'kg', 12], ['R', 3, 50, 'kg', 12],
      ['DC', 1, 14, 'kg', 12], ['DC', 2, 14, 'kg', 12]] },
  { name: 'superset: A1 A2', ctx: 'back', said: 'A1 60 for 10, A2 50 for 12', sets: [['LP', 1, 60, 'kg', 10], ['R', 1, 50, 'kg', 12]] },
  { name: 'superset by name, whole back day', ctx: 'back', said: 'pulldown 60 10 10 8, rows 50 12 12 10, curls 14 for 12',
    sets: [['LP', 1, 60, 'kg', 10], ['LP', 2, 60, 'kg', 10], ['LP', 3, 60, 'kg', 8], ['R', 1, 50, 'kg', 12], ['R', 2, 50, 'kg', 12], ['R', 3, 50, 'kg', 10], ['DC', 1, 14, 'kg', 12]] },
  // ---- done sets and corrections ----
  { name: 'done sets recited are not doubled', ctx: 'mid', said: 'leg extension was 110 for 7, 7, 7, and hack squat 75 for 6',
    sets: [['H', 2, 75, 'kg', 6]] },
  { name: 'fix a done set + new sets', ctx: 'mid', said: 'leg extension last set was actually 110 for 6, and curls 120 for 8',
    sets: [['LE', 3, 110, 'kg', 6], ['C', 1, 120, 'lb', 8]] },
  { name: 'self-correction', ctx: 'fresh', said: 'hack squat 80 for 6, no wait, 85 for 6', sets: [['H', 1, 85, 'kg', 6]] },
  { name: 'correction turn: last hack set', ctx: 'fresh', said: 'no, the last hack set was 6',
    draft: [['H', 1, 72.5, 'kg', 8], ['H', 2, 72.5, 'kg', 8], ['H', 3, 72.5, 'kg', 7]],
    sets: [['H', 1, 72.5, 'kg', 8], ['H', 2, 72.5, 'kg', 8], ['H', 3, 72.5, 'kg', 6]] },
  { name: 'correction turn: add an exercise', ctx: 'fresh', said: 'oh and curls 110 for 10',
    draft: [['LE', 1, 100, 'kg', 10]], sets: [['LE', 1, 100, 'kg', 10], ['C', 1, 110, 'lb', 10]] },
];

function contextFor(c: Case): WorkoutParseContext {
  if (c.ctx === 'back') return { exercises: backDay().exercises };
  const legs = legsDay().exercises;
  if (c.ctx === 'mid') return { exercises: legs };
  const fresh = legs.map((e) => ({ ...e, logged: [] }));
  if (c.ctx === 'fresh') return { exercises: fresh };
  const db = backDay().exercises.find((e) => e.id === CURL_DB)!;
  return { exercises: [...fresh, { ...db, position: 6 }] };
}

function toDraft(sets: ExpSet[], ctx: WorkoutParseContext): WorkoutParse {
  const items = new Map<string, WorkoutParse['items'][number]>();
  for (const s of sets) {
    const id = NAMES[s[0]];
    const ex = ctx.exercises.find((e) => e.id === id)!;
    const it = items.get(id) ?? { exerciseId: id, exerciseName: ex.name, sets: [] };
    it.sets.push(
      s[2] === 'min'
        ? { setNumber: s[1], weight: null, unit: 'kg', reps: null, minutes: s[3] as number, rir: null, note: null }
        : { setNumber: s[1], weight: s[2] as number | null, unit: s[3] as 'kg' | 'lb', reps: s[4] as number | null, minutes: null, rir: null, note: null },
    );
    items.set(id, it);
  }
  return { items: [...items.values()], unmatched: [] };
}

const expKey = (s: ExpSet) => (s[2] === 'min' ? `${s[0]} s${s[1]} ${s[3]}min` : `${s[0]} s${s[1]} ${s[2]}${s[3]}x${s[4]}`);

function grade(c: Case, got: WorkoutParse): string[] {
  const problems: string[] = [];
  const have = got.items
    .flatMap((it) =>
      it.sets.map((s) =>
        s.minutes != null
          ? `${CODE[it.exerciseId] ?? '??'} s${s.setNumber} ${s.minutes}min`
          : `${CODE[it.exerciseId] ?? '??'} s${s.setNumber} ${s.weight}${s.unit}x${s.reps}`,
      ),
    )
    .sort()
    .join('|');
  const want = c.sets.map(expKey).sort().join('|');
  if (have !== want && !(c.orSets && have === c.orSets.map(expKey).sort().join('|'))) {
    problems.push(`sets: want [${want.split('|').join(', ')}] got [${have.split('|').join(', ')}]`);
  }
  const skips = got.items.filter((it) => it.skipped).map((it) => CODE[it.exerciseId]).sort().join(',');
  if (skips !== (c.skips ?? []).sort().join(',')) problems.push(`skips: want [${(c.skips ?? []).join(',')}] got [${skips}]`);
  const pains = got.items.filter((it) => it.pain).map((it) => `${CODE[it.exerciseId]}:${it.pain!.setNumber}`).sort().join(',');
  const fmtP = (p?: Array<[string, number | null]>) => (p ?? []).map(([e, n]) => `${e}:${n}`).sort().join(',');
  if (pains !== fmtP(c.pains) && !(c.orPains && pains === fmtP(c.orPains))) {
    problems.push(`pains: want [${fmtP(c.pains)}] got [${pains}]`);
  }
  if (c.painNoteHas) {
    for (const it of got.items) {
      if (it.pain && (!it.pain.note.toLowerCase().includes(c.painNoteHas) || it.pain.note.length > 40)) {
        problems.push(`pain note should be short and mention "${c.painNoteHas}": got "${it.pain.note}"`);
      }
    }
  }
  const wantU = (c.unmatched ?? []).map((u) => u.split(':')[0]).sort().join(',');
  const haveU = got.unmatched.map((u) => u.reason).sort().join(',');
  if (wantU !== haveU) problems.push(`unmatched: want [${wantU}] got [${haveU}] ${JSON.stringify(got.unmatched.map((u) => u.text))}`);
  for (const u of c.unmatched ?? []) {
    const [reason, cands] = u.split(':');
    if (!cands) continue;
    const hit = got.unmatched.find((x) => x.reason === reason);
    const codes = (hit?.candidates ?? []).map((x) => CODE[x.exerciseId]).sort().join(',');
    if (codes !== cands.split(',').sort().join(',')) problems.push(`${reason} candidates: want [${cands}] got [${codes}]`);
  }
  if (c.question === true && !got.question) problems.push('expected a question, none asked');
  if (c.question === undefined && got.question) problems.push(`unexpected question: "${got.question}"`);
  if (c.rir) {
    const [e, n, r] = c.rir;
    const s = got.items.find((it) => it.exerciseId === NAMES[e])?.sets.find((x) => x.setNumber === n);
    if (s?.rir !== r) problems.push(`rir: want ${r} on ${e} set ${n}, got ${s?.rir}`);
  }
  for (const it of got.items) {
    for (const s of it.sets) if (s.note && s.note.length > 60) problems.push(`note too long: "${s.note}"`);
  }
  return problems;
}

async function main() {
  const localOnly = process.argv.includes('--local');
  const verbose = process.argv.includes('--verbose');
  const results = { claude: 0, local: 0 };
  const claudeFails: string[] = [];
  const localFails: string[] = [];
  let inTok = 0;
  let outTok = 0;
  let maxIn = 0;
  let maxOut = 0;
  let calls = 0;
  let ms = 0;
  const lat: number[] = [];
  let claudeError: string | null = localOnly ? 'skipped (--local)' : process.env.ANTHROPIC_API_KEY ? null : 'ANTHROPIC_API_KEY not set';
  const anthropic = claudeError ? null : new Anthropic({ timeout: 25_000, maxRetries: 1 });

  for (const c of CASES) {
    const ctx = contextFor(c);
    const draft = c.draft ? toDraft(c.draft, ctx) : null;
    const local = parseWorkoutLocally(c.said, ctx, draft);
    const lp = grade(c, local);
    if (lp.length === 0) results.local++;
    else localFails.push(`  - ${c.name} ("${c.said}"): ${lp.join('; ')}`);

    if (claudeError || !anthropic) continue;
    try {
      let r: Awaited<ReturnType<typeof parseWorkoutVoice>> | null = null;
      let t = Date.now();
      for (let attempt = 1; !r; attempt++) {
        t = Date.now();
        try {
          r = await parseWorkoutVoice(c.said, ctx, draft, anthropic);
        } catch (err) {
          const msg = String((err as Error).message);
          if (attempt >= 4 || !/timed out|connection|ECONNRESET|ENOTFOUND|socket|overloaded|529/i.test(msg)) throw err;
          process.stdout.write('~');
          await new Promise((res) => setTimeout(res, 3000));
        }
      }
      const took = Date.now() - t;
      ms += took;
      lat.push(took);
      calls++;
      inTok += r.usage.inputTokens;
      outTok += r.usage.outputTokens;
      maxIn = Math.max(maxIn, r.usage.inputTokens);
      maxOut = Math.max(maxOut, r.usage.outputTokens);
      const p = grade(c, r.parse);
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
    console.log(`Claude Haiku (workout): NOT RUN (${claudeError})`);
  } else {
    // Haiku 5.5, prompts under 100K tokens: $0.10 / $0.50 per million.
    const cost = (inTok * 0.1 + outTok * 0.5) / 1e6;
    lat.sort((a, b) => a - b);
    console.log(`Claude Haiku (workout): ${results.claude}/${n} passed (${Math.round((results.claude / n) * 100)}%)`);
    console.log(
      `  tokens per call: ${Math.round(inTok / calls)} in (max ${maxIn}), ${Math.round(outTok / calls)} out (max ${maxOut}); ` +
        `latency avg ${Math.round(ms / calls)} ms, p50 ${lat[Math.floor(lat.length / 2)]} ms, max ${lat[lat.length - 1]} ms; ` +
        `run cost $${cost.toFixed(4)}, per call $${(cost / calls).toFixed(6)}`,
    );
    if (claudeFails.length) console.log(claudeFails.join('\n'));
  }
  console.log(`\nLocal workout parser (fallback baseline): ${results.local}/${n} passed`);
  if (verbose) console.log(localFails.join('\n'));
  if (claudeError && !localOnly) process.exit(2);
}

void main();
