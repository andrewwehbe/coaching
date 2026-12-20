/**
 * Offline / fallback parser for whole-workout voice logging. Deterministic,
 * client-safe (the review screen runs it on the phone with no signal).
 *
 * It handles the simple shape: exercise names each followed by their sets,
 *
 *   "leg extension 145 for 7 and 150 for 6, then hack squat 72.5 for 8, 8
 *    and 7, skip calf raises, curls 20 kilos 12 reps"
 *
 * by cutting the text at every exercise name it recognises and reading
 * each piece with the per-exercise set reader (local-parser parseSets), so
 * weights, units, pain and "copy the second one" behave the same. A name
 * shared by two exercises ("curls" with two curls) is not guessed: it goes
 * to unmatched with a question. Numbers before any name, and a clause that
 * starts with an unknown word and has numbers ("..., then bench press 60
 * for 8"), go to unmatched as well. Everything else the model is better at
 * (positions, supersets as "both", restating corrections) is left to Haiku.
 *
 * Output goes through the same post-processing as Haiku's
 * (toolOutputToWorkoutParse), so numbering, echoes and questions match.
 */
import { normalizeLoadWords, parseSets } from './local-parser';
import { normalizeSpokenNumbers } from './numbers';
import { refFor } from './prompt';
import type { DraftSet } from './types';
import {
  missingNumberQuestion,
  toolOutputToWorkoutParse,
  type WorkoutExercise,
  type WorkoutParse,
  type WorkoutParseContext,
  type WorkoutToolOutput,
} from './workout-parse';

/** Too generic to tell exercises apart on their own (but fine inside a full name). */
const GENERIC = new Set([
  'seated', 'standing', 'cable', 'machine', 'dumbbell', 'barbell', 'incline', 'decline', 'single', 'arm',
  'leg', 'legs', 'the', 'and', 'with', 'smith', 'close', 'wide', 'grip', 'one', 'lying', 'kneeling',
]);

/** Words that can sit in a clause about sets without naming an exercise. */
const VOCAB = new Set([
  'for', 'by', 'times', 'kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'lb', 'lbs', 'pound', 'pounds',
  'rep', 'reps', 'repetitions', 'set', 'sets', 'then', 'and', 'also', 'plus', 'did', 'done', 'got', 'had', 'made',
  'was', 'were', 'is', 'its', 'on', 'at', 'with', 'of', 'the', 'my', 'im', 'so', 'um', 'uh', 'like', 'okay',
  'yeah', 'yes', 'no', 'not', 'wait', 'actually', 'just', 'same', 'as', 'last', 'time', 'again', 'weight',
  'around', 'about', 'more', 'another', 'round', 'rounds', 'both', 'superset', 'first', 'second', 'third',
  'fourth', 'fifth', 'sixth', 'ones', 'after', 'that', 'this', 'those', 'left', 'tank', 'in', 'failed', 'failure',
  'fail', 'to', 'up', 'went', 'min', 'mins', 'minute', 'minutes', 'add', 'added', 'minus', 'negative', 'each',
  'all', 'way', 'every', 'now', 'next', 'finally', 'lastly', 'extra', 'today', 'warmup', 'warm', 'rir',
  'reserve', 'easy', 'hard', 'heavy', 'light', 'felt', 'feeling', 'yalla', 'khalas', 'but', 'only', 'copy',
  'repeat', 'previous', 'one', 'drop', 'top', 'back', 'off', 'still', 'went', 'could', 'only', 'and', 'then',
  'did', 'over', 'under', 'kind', 'think', 'guess', 'maybe', 'probably', 'or', 'something', 'let', 'say', 'well',
]);
const PAINISH = /\b(?:pain|painful|hurt|hurts|hurting|sore|ache|aches|aching|tight|tweaked|pinch|pinching|twinge|clicked)\b/;
const SKIP_BEFORE = /\b(?:skip|skipping|skipped|skipt|no)\s+(?:the\s+|my\s+)?$/;
const SKIP_AFTER = /^\s*(?:,\s*)?(?:skipped|skip|skipping|i skipped)\b/;

/** "Raises" -> "raise", "Crunches" -> "crunch", "Flies" -> "fly". */
function singular(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (/(?:ch|sh|ss|x)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Spoken forms of a stem: plural, -es, calf/calves, fly/flies. */
function variants(stem: string): string[] {
  const v = new Set([stem, `${stem}s`, `${stem}es`]);
  if (stem.endsWith('f')) v.add(`${stem.slice(0, -1)}ves`);
  if (stem.endsWith('y')) v.add(`${stem.slice(0, -1)}ies`);
  return [...v];
}

const wordsOf = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter(Boolean);

type Mark = { at: number; end: number; ids: string[] };

/** Every place in the text that names one or more exercises. */
export function findExerciseMarks(text: string, exercises: WorkoutExercise[]): Mark[] {
  const stemsOf = new Map<string, Set<string>>();
  for (const e of exercises) {
    const s = new Set<string>();
    for (const n of [e.name, ...(e.aliases ?? [])]) {
      for (const w of wordsOf(n)) if (w.length >= 3 && !GENERIC.has(w)) s.add(singular(w));
    }
    stemsOf.set(e.id, s);
  }
  const owners = new Map<string, string[]>();
  for (const [id, stems] of stemsOf) for (const st of stems) owners.set(st, [...(owners.get(st) ?? []), id]);

  const marks: Mark[] = [];
  const add = (re: RegExp, ids: string[]) => {
    for (const m of text.matchAll(re)) marks.push({ at: m.index!, end: m.index! + m[0].length, ids });
  };
  // Full names and aliases ("leg extension", "hack squat") first: they also
  // swallow their generic words.
  for (const e of exercises) {
    for (const n of [e.name, ...(e.aliases ?? [])]) {
      const ws = wordsOf(n);
      if (ws.length === 0) continue;
      const last = ws[ws.length - 1];
      const body = [...ws.slice(0, -1), `(?:${variants(singular(last)).join('|')})`].join('\\s+');
      add(new RegExp(`\\b${body}\\b`, 'g'), [e.id]);
    }
  }
  for (const [st, ids] of owners) add(new RegExp(`\\b(?:${variants(st).join('|')})\\b`, 'g'), ids);
  if (exercises.length) {
    add(/\b(?:the\s+)?(?:first|1st)\s+exercise\b/g, [exercises[0].id]);
    add(/\b(?:the\s+)?last\s+exercise\b/g, [exercises[exercises.length - 1].id]);
  }
  // Superset halves: A1/A2 for the first pair, B1/B2 for the next.
  let pair = 0;
  for (let i = 0; i < exercises.length - 1; i++) {
    const g = exercises[i].supersetGroup;
    if (g == null || exercises[i + 1].supersetGroup !== g) continue;
    const letter = String.fromCharCode(97 + pair++);
    add(new RegExp(`\\b${letter}\\s?1\\b`, 'g'), [exercises[i].id]);
    add(new RegExp(`\\b${letter}\\s?2\\b`, 'g'), [exercises[i + 1].id]);
    i++;
  }

  // Drop marks inside a longer one, then join neighbours that point at the
  // same exercise ("hamstring curls": hamstring -> one, curls -> two; joined
  // = the one both share).
  marks.sort((a, b) => a.at - b.at || b.end - a.end);
  const kept: Mark[] = [];
  for (const m of marks) {
    const prev = kept[kept.length - 1];
    if (prev && m.at >= prev.at && m.end <= prev.end) continue;
    kept.push({ ...m });
  }
  const joined: Mark[] = [];
  for (const m of kept) {
    const prev = joined[joined.length - 1];
    if (prev) {
      const gap = text.slice(prev.end, m.at);
      const shared = prev.ids.filter((id) => m.ids.includes(id));
      const gapIsName = m.at <= prev.end || wordsOf(gap).every((w) => GENERIC.has(w)) && !/[\d,.;!?]/.test(gap);
      if (gapIsName && shared.length) {
        prev.end = Math.max(prev.end, m.end);
        prev.ids = shared;
        continue;
      }
    }
    joined.push(m);
  }
  return joined;
}

/** A clause that starts with a word we do not know and has numbers: another exercise. */
function unknownClauseAt(seg: string): number | null {
  const re = /[,.;!?]|\band then\b|\bthen\b/g;
  const cuts: number[] = [];
  for (const m of seg.matchAll(re)) cuts.push(m.index! + m[0].length);
  for (const at of cuts) {
    const clause = seg.slice(at);
    const stop = clause.search(/[,.;!?]|\bthen\b/);
    const body = stop >= 0 ? clause.slice(0, stop) : clause;
    if (!/\d/.test(body) || PAINISH.test(body)) continue;
    const toks = body.match(/-?\d+(?:\.\d+)?|[a-z]+/g) ?? [];
    const first = toks.find((t) => !VOCAB.has(t));
    if (first && /^[a-z]{3,}$/.test(first)) return at;
  }
  return null;
}

/** Numbers said before any known name, with a word we do not know: another exercise. */
const leadIsUnknownExercise = (t: string) =>
  !PAINISH.test(t) && (t.match(/[a-z]+/g) ?? []).some((x) => x.length >= 3 && !VOCAB.has(x));

const tidy = (s: string) => s.replace(/\s+/g, ' ').replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '').trim();

/**
 * Overlays a new parse onto the current draft (a correction turn): same
 * exercise + set number replaces, new sets are added, a new skip or pain
 * wins, unmatched and the question come from the new turn.
 */
export function mergeWorkoutParse(base: WorkoutParse, next: WorkoutParse, ctx: WorkoutParseContext): WorkoutParse {
  const byId = new Map(base.items.map((it) => [it.exerciseId, { ...it, sets: [...it.sets] }]));
  for (const it of next.items) {
    const cur = byId.get(it.exerciseId);
    if (!cur) {
      byId.set(it.exerciseId, { ...it, sets: [...it.sets] });
      continue;
    }
    for (const s of it.sets) {
      const i = cur.sets.findIndex((x) => x.setNumber === s.setNumber);
      if (i >= 0) cur.sets[i] = s;
      else cur.sets.push(s);
    }
    cur.sets.sort((a, b) => a.setNumber - b.setNumber);
    if (it.skipped) {
      cur.skipped = it.skipped;
      cur.sets = [];
    }
    if (it.pain) cur.pain = it.pain;
  }
  const order = new Map(ctx.exercises.map((e, i) => [e.id, i]));
  const items = [...byId.values()].sort((a, b) => (order.get(a.exerciseId) ?? 0) - (order.get(b.exerciseId) ?? 0));
  return { items, unmatched: next.unmatched, ...(next.question ? { question: next.question } : {}) };
}

/** Self-corrections: "80 for 6, no wait, 85 for 6". */
const SELF_FIX = /\b(?:no wait|no no|wait no|sorry|i mean|actually no|scratch that)\b/;
/** "2 in the tank", "2 left", "rir 2" (reps in reserve). */
const RIR = /\b(?:with\s+)?(\d)\s+(?:reps?\s+)?(?:left\s+)?in the tank\b|\b(\d)\s+(?:reps?\s+)?left\b|\brir\s+(\d)\b/;
/** "the last set was actually 110 for 6" / "last one was 6". */
const LAST_FIX_AFTER = /^\s*(?:,\s*)?(?:was\s+)?(?:the\s+|my\s+)?last\s+(?:set|1)\s+(?:was|is|should be|should have been)?\s*(?:actually\s+)?/;
const LAST_FIX_SPLIT = /^\s*(?:set|1)\s+(?:was|is|should be|should have been)\s*(?:actually\s+)?/;

/**
 * Text-level fixes before cutting: "W 4 R" (speech-to-text "for" as 4) =
 * "W for R" when W is clearly a weight, and "W for R twice" = two sets.
 */
function prepare(text: string): string {
  return text
    .replace(/(?<![\d.])(\d{2,3}(?:\.\d+)?) 4 (\d{1,2})\b/g, (m, w: string, r: string) => (Number(w) > 30 ? `${w} for ${r}` : m))
    .replace(/(\d+(?:\.\d+)?) (?:for|x) (\d+) twice\b/g, '$1 for $2, $2')
    .replace(/(\d+(?:\.\d+)?) (?:for|x) (\d+) three times\b/g, '$1 for $2, $2, $2');
}

export function parseWorkoutLocally(
  transcript: string,
  ctx: WorkoutParseContext,
  draft?: WorkoutParse | null,
): WorkoutParse {
  const text = prepare(normalizeLoadWords(normalizeSpokenNumbers(transcript)));
  const out: WorkoutToolOutput = { items: [], unmatched: [], question: null };
  const ask = (q: string) => {
    out.question ??= q;
  };
  const exs = ctx.exercises;
  const refOf = new Map(exs.map((e, i) => [e.id, refFor(i)]));
  const marks = findExerciseMarks(text, exs);

  if (marks.length === 0) {
    if (/\d/.test(text)) {
      const unknown = leadIsUnknownExercise(text);
      out.unmatched.push({ text: tidy(text).slice(0, 200), reason: unknown ? 'not_in_workout' : 'unclear', options: [] });
      if (!unknown) ask('Which exercise was that for? Say the exercise name before the numbers.');
    }
  } else {
    const lead = text.slice(0, marks[0].at).replace(SKIP_BEFORE, '');
    if (/\d/.test(lead)) {
      const unknown = leadIsUnknownExercise(lead);
      out.unmatched.push({ text: tidy(lead).slice(0, 200), reason: unknown ? 'not_in_workout' : 'unclear', options: [] });
      if (!unknown) ask(`Which exercise was "${tidy(lead)}" for?`);
    }
  }

  // Sets drafted so far per exercise (for corrections and "copy the second one").
  const draftRows = (id: string): DraftSet[] =>
    (draft?.items ?? [])
      .filter((it) => it.exerciseId === id)
      .flatMap((it) =>
        it.sets.map((s) => ({
          exerciseId: id,
          setNumber: s.setNumber,
          weight: s.weight,
          unit: s.unit,
          reps: s.reps,
          minutes: s.minutes,
          note: s.note,
        })),
      );
  const nextSet = new Map<string, number>();
  const itemFor = (id: string) => {
    let it = out.items.find((x) => x.ex === refOf.get(id));
    if (!it) {
      it = { ex: refOf.get(id)!, sets: [], copy_last: false, skip: null, pain: null };
      out.items.push(it);
    }
    return it;
  };
  type OutSet = WorkoutToolOutput['items'][number]['sets'][number];
  const toOut = (r: DraftSet, explicit: boolean): OutSet => ({
    set: explicit ? r.setNumber : null,
    weight: r.weight,
    unit: r.unit,
    reps: r.reps,
    minutes: r.minutes,
    rir: null,
    note: r.note,
  });

  let carryPain: string | null = null; // "... tight on" + the next name
  marks.forEach((m, k) => {
    const nextMark = marks[k + 1];
    let seg = text.slice(m.end, nextMark?.at ?? text.length);
    const before = text.slice(Math.max(0, m.at - 20), m.at);
    const skip = SKIP_BEFORE.test(before) || SKIP_AFTER.test(seg);
    seg = seg.replace(SKIP_BEFORE, '');
    const painHere = carryPain;
    carryPain = null;

    // Words about the NEXT exercise at the end of this piece: "15 minutes
    // on the" + treadmill, "my back was tight on" + hack squat.
    if (nextMark && nextMark.ids.length === 1) {
      const nextEx = exs.find((e) => e.id === nextMark.ids[0])!;
      const mins = seg.match(/(?:,\s*)?(?:and\s+)?(\d+)\s*(?:min|mins|minutes?)\b(?:\s+(?:on|of)(?:\s+the)?)?\s*$/);
      if (nextEx.isCardio && mins) {
        itemFor(nextEx.id).sets.push({ set: null, weight: null, unit: nextEx.unit, reps: null, minutes: Number(mins[1]), rir: null, note: null });
        seg = seg.slice(0, mins.index);
      }
      const lastDigit = seg.search(/\d[^\d]*$/);
      const tail = lastDigit >= 0 ? seg.slice(lastDigit + 1) : seg;
      const pt = tail.match(/(?:[,.;]\s*)?(?:and\s+)?([a-z ]*\b(?:pain|painful|hurt|hurts|hurting|sore|ache|aching|tight|tweaked|pinching)\b[a-z ]*?)\s+on\s+(?:the\s+|my\s+)?$/);
      if (pt) {
        carryPain = pt[1];
        seg = seg.slice(0, seg.length - tail.length) + tail.slice(0, pt.index);
      }
    }

    const cut = unknownClauseAt(seg);
    if (cut != null) {
      out.unmatched.push({ text: tidy(seg.slice(cut)).slice(0, 200), reason: 'not_in_workout', options: [] });
      seg = seg.slice(0, cut);
    }

    if (m.ids.length > 1) {
      const said = tidy(text.slice(m.at, m.end) + seg);
      out.unmatched.push({ text: said.slice(0, 200), reason: 'ambiguous', options: m.ids.map((id) => refOf.get(id)!) });
      const names = m.ids.map((id) => exs.find((e) => e.id === id)!.name);
      ask(`Which one did you mean: ${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}?`);
      return;
    }
    const ex = exs.find((e) => e.id === m.ids[0])!;
    const it = itemFor(ex.id);
    if (painHere) {
      const { pains } = parseSets(`${painHere}.`, ex, 1, []);
      if (pains[0]) it.pain = { set: null, note: pains[0].note };
    }
    if (skip) {
      const reason = tidy(
        seg.replace(SKIP_AFTER, '').replace(/\b(?:it|today|because|cause|coz)\b/g, ' ').replace(/\b(?:and|then|so|also)\s*$/, ''),
      );
      it.skip = reason && !/\d/.test(reason) && /[a-z]{3,}/.test(reason) ? tidy(reason) : 'Skipped';
      it.sets = [];
      return;
    }
    if (/\bsame as (?:last time|last week|last session|before)\b/.test(seg)) {
      it.copy_last = true;
      return;
    }

    const rows0 = draftRows(ex.id);
    const latestNumber = rows0.length
      ? rows0[rows0.length - 1].setNumber
      : ex.logged.reduce((mx, s) => Math.max(mx, s.setNumber), 0);
    const start = nextSet.get(ex.id) ?? Math.max(latestNumber, ...ex.logged.map((s) => s.setNumber), 0) + 1;

    // "last set was actually 110 for 6" / "the last hack set was 6": a fix.
    const fixAfter = seg.match(LAST_FIX_AFTER);
    const fixSplit = /\blast\s*$/.test(before) ? seg.match(LAST_FIX_SPLIT) : null;
    const fix = fixAfter ?? fixSplit;
    if (fix && latestNumber > 0) {
      const rest = seg.slice(fix[0].length);
      const target = latestNumber;
      const base = rows0.find((r) => r.setNumber === target) ?? ex.logged.find((s) => s.setNumber === target);
      const { rows } = parseSets(rest, ex, target, rows0);
      const full = rows.find((r) => r.weight != null && r.reps != null);
      const bare = rest.match(/^\s*(-?\d+(?:\.\d+)?)\b(?!\s*(?:for|x|kg|kilos?|lbs?|pounds?))/);
      if (full) {
        it.sets.push(toOut({ ...full, setNumber: target }, true));
      } else if (bare && base && base.weight != null && base.reps != null) {
        const v = Number(bare[1]);
        const fixed = v > 30 || v <= 0 ? { weight: v, reps: base.reps } : { weight: base.weight, reps: Math.round(v) };
        it.sets.push({ set: target, weight: fixed.weight, unit: base.unit ?? ex.unit, reps: fixed.reps, minutes: null, rir: null, note: null });
      } else {
        ask(`What should ${ex.name} set ${target} be?`);
      }
      return;
    }

    // Reps in reserve: cut it out, remember which set it followed.
    let rir: { value: number; after: string } | null = null;
    const rm = seg.match(RIR);
    if (rm) {
      rir = { value: Number(rm[1] ?? rm[2] ?? rm[3]), after: seg.slice(0, rm.index) };
      seg = `${seg.slice(0, rm.index)} ${seg.slice(rm.index! + rm[0].length)}`;
    }
    const explicit = /\bset\s+\d|\b(?:first|second|third|fourth|fifth|sixth|1st|2nd|3rd|4th|5th|6th)\s+set\b/.test(seg);

    // "80 for 6, no wait, 85 for 6": the part after the fix replaces the last set before it.
    let rows: DraftSet[];
    let pains: ReturnType<typeof parseSets>['pains'];
    const sf = seg.match(SELF_FIX);
    if (sf) {
      const a = parseSets(seg.slice(0, sf.index), ex, start, rows0);
      const startB = a.rows.length ? a.rows[a.rows.length - 1].setNumber : start;
      const b = parseSets(seg.slice(sf.index! + sf[0].length), ex, startB, rows0);
      const by = new Map(a.rows.map((r) => [r.setNumber, r]));
      for (const r of b.rows) by.set(r.setNumber, r);
      rows = [...by.values()].sort((x, y) => x.setNumber - y.setNumber);
      pains = [...a.pains, ...b.pains];
    } else {
      ({ rows, pains } = parseSets(seg, ex, start, rows0));
    }
    const outRows = rows.map((r) => toOut(r, explicit));
    if (rir && outRows.length) {
      const k2 = parseSets(rir.after, ex, start, rows0).rows.length;
      outRows[Math.max(0, Math.min(outRows.length, k2) - 1)].rir = rir.value;
    }
    it.sets.push(...outRows);
    if (rows.length) nextSet.set(ex.id, Math.max(...rows.map((r) => r.setNumber)) + 1);
    const pain = pains[pains.length - 1];
    if (pain) it.pain = { set: pain.setNumber, note: pain.note };
    if (!rows.length && !pain && /\d/.test(seg)) ask(`What did you do on ${ex.name}? Say it like 72.5 for 8.`);
  });

  out.items = out.items.filter((it) => it.sets.length || it.skip || it.pain || it.copy_last);
  if (out.items.length === 0 && out.unmatched.length === 0) {
    ask("I didn't catch any numbers. Say it like: hack squat 72.5 for 8.");
  }
  const parse = toolOutputToWorkoutParse(out, ctx, draft);
  return draft && draft.items.length ? mergeWorkoutParse(draft, parse, ctx) : parse;
}

/**
 * Haiku sometimes calls a loose name ambiguous when only one exercise in
 * the list fits ("curls" with one curl: it worries about bicep curls). The
 * name matcher here is deterministic about that (a word shared by two
 * exercises' names stays ambiguous), so an ambiguous entry it reads
 * cleanly, onto exactly one exercise with no question, is put back as
 * sets, and a question that was only about it is dropped.
 */
export function repairFalseAmbiguity(parse: WorkoutParse, ctx: WorkoutParseContext): WorkoutParse {
  const amb = parse.unmatched.filter((u) => u.reason === 'ambiguous');
  if (amb.length === 0) return parse;
  let items = parse.items;
  const unmatched: WorkoutParse['unmatched'] = [];
  const fixedWords: string[] = [];
  for (const u of parse.unmatched) {
    if (u.reason !== 'ambiguous') {
      unmatched.push(u);
      continue;
    }
    const re = parseWorkoutLocally(u.text, ctx);
    const clean =
      re.items.length === 1 &&
      re.unmatched.length === 0 &&
      !re.question &&
      !items.some((it) => it.exerciseId === re.items[0].exerciseId);
    if (!clean) {
      unmatched.push(u);
      continue;
    }
    // The exercise has no item yet, so the local numbering (after its done sets) holds.
    items = [...items, re.items[0]];
    fixedWords.push(...(u.text.toLowerCase().match(/[a-z]{4,}/g) ?? []).map((w) => w.replace(/s$/, '')));
  }
  if (unmatched.length === parse.unmatched.length) return parse;
  const order = new Map(ctx.exercises.map((e, i) => [e.id, i]));
  items = [...items].sort((a, b) => (order.get(a.exerciseId) ?? 0) - (order.get(b.exerciseId) ?? 0));
  const q = parse.question?.toLowerCase() ?? '';
  const aboutFixed = fixedWords.some((w) => q.includes(w));
  const stillAmbiguous = unmatched.some((u) => u.reason === 'ambiguous');
  const question = aboutFixed && !stillAmbiguous ? missingNumberQuestion(items, ctx) : parse.question;
  return { items, unmatched, ...(question ? { question } : {}) };
}
