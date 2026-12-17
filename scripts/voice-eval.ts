/**
 * Voice parser eval (Andrew's standing rule: every AI feature gets one).
 *
 *   npm run voice-eval            real Haiku + local baseline
 *   npm run voice-eval -- --local local parser only (no API calls)
 *
 * 27 realistic utterances against a fixed legs-day context (no database),
 * each with the exact draft we expect. A case passes when the sets match
 * exactly (exercise, set number, weight, unit, reps, minutes), skips and
 * pain flags match, any expected note word is present, and a question is
 * asked exactly when one is expected. Costs about a cent per full run.
 */
import { config } from 'dotenv';

import { parseWithClaude } from '../src/lib/voice/claude-parser';
import { parseLocally } from '../src/lib/voice/local-parser';
import type { VoiceContext, VoiceDraft } from '../src/lib/voice/types';
import { CALVES, CURL, HACK, LEG_EXT, legsDay, TREAD } from '../tests/voice/fixtures';

config({ path: '.env.local', quiet: true });

const NAMES: Record<string, string> = { LE: LEG_EXT, H: HACK, C: CURL, CA: CALVES, T: TREAD };
const NAME_OF = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [v, k]));

/** [exercise, set, weight, unit, reps] or [exercise, set, 'min', minutes] */
type ExpSet = [string, number, number | null, 'kg' | 'lb', number | null] | [string, number, 'min', number];

type Case = {
  name: string;
  said: string;
  /** Hack squat with nothing logged yet, on set 1. */
  fresh?: boolean;
  current?: string;
  currentSet?: number;
  draft?: ExpSet[];
  sets: ExpSet[];
  skips?: string[];
  pains?: Array<[string, number | null]>;
  question?: boolean;
  noteHas?: string;
  /** Another acceptable set list, for genuinely ambiguous input. */
  orSets?: ExpSet[];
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
];

function contextFor(c: Case): VoiceContext {
  const base = legsDay();
  if (c.fresh) {
    base.exercises = base.exercises.map((e) => (e.id === HACK ? { ...e, logged: [] } : e));
    base.currentSetNumber = 1;
  }
  if (c.current) base.currentExerciseId = NAMES[c.current];
  if (c.currentSet) base.currentSetNumber = c.currentSet;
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
      const t = Date.now();
      const r = await parseWithClaude(c.said, ctx, draft);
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
