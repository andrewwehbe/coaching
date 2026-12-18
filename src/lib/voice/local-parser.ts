/**
 * Deterministic fallback parser. Used when the Anthropic key is missing or
 * the Claude call fails, so voice logging still works for the common
 * shapes:
 *
 *   "72.5 for 7, 7, 6"          one weight, several sets
 *   "72.5 kg 7 reps"            unit and reps words
 *   "set 2, 75 for 6"           explicit set number
 *   "same as last time"         copy last session's sets
 *   "copy the second one"       repeat a set from this message (or done)
 *   "knee pain" after a set     a pain flag on that set
 *   "no, the last one was 6"    fix the last row of the current draft
 *   "minus 20 for 10"           negative load (counterweighted machine)
 *   "bodyweight for 12"         no added weight = 0
 *
 * It only ever touches the current exercise. Anything it cannot read
 * becomes a question rather than a guess. Client-safe (no server imports):
 * the review sheet runs it on the phone when there is no signal.
 */
import { normalizeSpokenNumbers } from './numbers';
import type { DraftPain, DraftSet, Unit, VoiceContext, VoiceDraft, VoiceExercise } from './types';

const KG_WORDS = new Set(['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'k']);
const LB_WORDS = new Set(['lb', 'lbs', 'pound', 'pounds']);
const CONNECTORS = new Set(['for', 'x', 'by', 'times']);
const REPS_WORDS = new Set(['rep', 'reps', 'repetitions']);
const MIN_WORDS = new Set(['min', 'mins', 'minute', 'minutes']);
// Null prototype so a word like "constructor" is never an ordinal.
const ORDINALS: Record<string, number> = Object.assign(Object.create(null), {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
  '1st': 1, '2nd': 2, '3rd': 3, '4th': 4, '5th': 5, '6th': 6,
});

/** Words that report pain or discomfort. */
const PAIN_WORDS = new Set([
  'pain', 'painful', 'hurt', 'hurts', 'hurting', 'sore', 'ache', 'aches', 'aching',
  'tight', 'tweaked', 'pinch', 'pinching', 'twinge',
]);
const BODY_PARTS = new Set([
  'knee', 'knees', 'back', 'shoulder', 'shoulders', 'elbow', 'elbows', 'wrist', 'wrists',
  'hip', 'hips', 'neck', 'ankle', 'ankles', 'hamstring', 'hamstrings', 'quad', 'quads',
  'groin', 'chest', 'glute', 'glutes', 'calf', 'foot', 'feet', 'hand', 'hands',
]);
/** Words that point back at a set: "copy the last one", "on that one". */
const BACK_REF = new Set(['last', 'previous', 'that', 'this']);
const SENTENCE_END = new Set(['.', '!', '?']);

const NO_NUMBERS_QUESTION =
  "I didn't catch any numbers. Say it again, or type it like 72.5 for 7.";

function unitOf(tok: string | undefined): Unit | null {
  if (!tok) return null;
  if (KG_WORDS.has(tok)) return 'kg';
  if (LB_WORDS.has(tok)) return 'lb';
  return null;
}

const isNum = (t: string | undefined): t is string => !!t && /^-?\d+(\.\d+)?$/.test(t);

/**
 * Signs and bodyweight, before tokenising. Counterweighted machines
 * (pendulum squat, assisted pull-up) carry a negative load: "minus 20",
 * "negative 20" and "-20" all mean -20. Bodyweight / no weight = 0 added.
 */
export function normalizeLoadWords(text: string): string {
  return text
    .replace(/\b(?:just\s+)?(?:(?:my\s+|the\s+)?body\s?weight|no\s+(?:added\s+)?weight)\b/g, '0')
    .replace(/\b(?:minus|negative)\s+(?=\d)/g, '-');
}

function currentExercise(ctx: VoiceContext): VoiceExercise | undefined {
  return ctx.exercises.find((e) => e.id === ctx.currentExerciseId);
}

/** "knee pain" / "my knee hurt" / "hurt my back" -> "Knee pain", else "Pain". */
function painNote(tokens: string[], at: number): string {
  for (const j of [at - 1, at - 2, at - 3, at - 4, at - 5, at + 1, at + 2]) {
    const w = tokens[j];
    if (!w || !BODY_PARTS.has(w)) continue;
    const part = w === 'back' && tokens[j - 1] === 'lower' ? 'lower back' : w;
    return `${part.charAt(0).toUpperCase()}${part.slice(1)} pain`;
  }
  return 'Pain';
}

/** Parses an utterance about the current exercise into sets and pain flags. */
function parseSets(
  text: string,
  ex: VoiceExercise,
  startSet: number,
  draftRows: DraftSet[] = [],
): { rows: DraftSet[]; pains: DraftPain[] } {
  const ordinals = text.replace(
    /\b(first|second|third|fourth|fifth|sixth|1st|2nd|3rd|4th|5th|6th) set\b/g,
    (_, o: string) => `set ${ORDINALS[o]}`,
  );
  // A "-" glued to a number is a sign, unless it follows a word or number
  // ("8-10" is a range, not 8 and -10).
  const tokens = ordinals.match(/(?<![\w.])-\d+(?:\.\d+)?|\d+(?:\.\d+)?|[a-z]+|[,;.!?]/g) ?? [];
  const rows: DraftSet[] = [];
  const pains: DraftPain[] = [];
  let painSentence = -1; // one pain flag per sentence
  let nextSet = startSet;
  let explicitSet: number | null = null;
  let weight: number | null = null;
  let unit: Unit = ex.unit;

  /** A set this message, the draft or this session already has. */
  const findSet = (n: number) =>
    rows.find((x) => x.setNumber === n) ??
    draftRows.find((x) => x.exerciseId === ex.id && x.setNumber === n) ??
    ex.logged.find((x) => x.setNumber === n);
  const latestSetNumber = (): number | null => {
    if (rows.length) return rows[rows.length - 1].setNumber;
    const mine = draftRows.filter((x) => x.exerciseId === ex.id);
    if (mine.length) return mine[mine.length - 1].setNumber;
    return ex.logged.length ? ex.logged[ex.logged.length - 1].setNumber : null;
  };
  const sentenceAt = (i: number) => tokens.slice(0, i).filter((x) => SENTENCE_END.has(x)).length;

  const emit =(w: number | null, r: number | null, minutes: number | null = null) => {
    const setNumber = explicitSet ?? nextSet;
    explicitSet = null;
    nextSet = setNumber + 1;
    // A later mention of the same set replaces the earlier one.
    const i = rows.findIndex((x) => x.setNumber === setNumber);
    const row: DraftSet = {
      exerciseId: ex.id,
      setNumber,
      weight: w,
      unit,
      reps: r,
      minutes,
      note: null,
    };
    if (i >= 0) rows[i] = row;
    else rows.push(row);
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'set' && isNum(tokens[i + 1])) {
      explicitSet = Math.round(Number(tokens[i + 1]));
      i++;
      continue;
    }
    // "the third one" ("one" is already "1"): a set number, not reps.
    if (ORDINALS[t] && tokens[i + 1] === '1') {
      explicitSet = ORDINALS[t];
      i++;
      continue;
    }
    // "on that one", "the last one": a pointer, not reps.
    if (BACK_REF.has(t) && tokens[i + 1] === '1') {
      i++;
      continue;
    }

    // "copy the second one", "same as set 2", "copy the last one": repeat
    // that set's numbers. ("same as last time" is handled before this.)
    if (t === 'copy' || t === 'repeat' || (t === 'same' && tokens[i + 1] === 'as')) {
      let source: number | null = null;
      let j = i + 1;
      for (; j < Math.min(tokens.length, i + 6); j++) {
        const w = tokens[j];
        if (w === 'set' && isNum(tokens[j + 1])) {
          source = Math.round(Number(tokens[++j]));
          break;
        }
        if (ORDINALS[w]) {
          source = ORDINALS[w];
          break;
        }
        if (w === 'last' || w === 'previous' || w === 'that') {
          source = latestSetNumber();
          break;
        }
        if (SENTENCE_END.has(w) || w === ',' || isNum(w)) break;
      }
      const src = source != null ? findSet(source) : undefined;
      if (src && src.weight != null && src.reps != null) {
        if (tokens[j + 1] === '1' || tokens[j + 1] === 'set') j++; // "the second one"
        unit = src.unit ?? ex.unit;
        weight = src.weight;
        emit(src.weight, src.reps);
        i = j;
        continue;
      }
    }

    // Pain: flag the set talked about just before it. "On the last set" or
    // "that one" points at the latest set; nothing before it means the
    // exercise in general.
    if (PAIN_WORDS.has(t)) {
      const sentence = sentenceAt(i);
      if (sentence !== painSentence) {
        painSentence = sentence;
        const after = tokens.slice(i + 1, i + 6).join(' ');
        const pointsBack = /\b(?:last|that|this) (?:1|set)\b/.test(after);
        const setNumber = pointsBack ? latestSetNumber() : rows.length ? rows[rows.length - 1].setNumber : null;
        pains.push({ exerciseId: ex.id, setNumber, note: painNote(tokens, i) });
      }
      continue;
    }
    if (!isNum(t)) continue;
    const n = Number(t);

    if (ex.isCardio) {
      if (MIN_WORDS.has(tokens[i + 1] ?? '') || !rows.length) {
        emit(null, null, Math.round(n));
        if (MIN_WORDS.has(tokens[i + 1] ?? '')) i++;
      }
      continue;
    }

    let j = i + 1;
    const u = unitOf(tokens[j]);
    if (u) {
      unit = u;
      j++;
    }
    // "W for R" / "W x R" / "W kg R reps"
    if (CONNECTORS.has(tokens[j] ?? '') && isNum(tokens[j + 1])) {
      weight = n;
      emit(weight, Math.round(Number(tokens[j + 1])));
      i = j + 1;
      if (REPS_WORDS.has(tokens[i + 1] ?? '')) i++;
      continue;
    }
    if (u && isNum(tokens[j])) {
      weight = n;
      emit(weight, Math.round(Number(tokens[j])));
      i = j;
      if (REPS_WORDS.has(tokens[i + 1] ?? '')) i++;
      continue;
    }
    // "8 reps at 70 (kg)"
    if (REPS_WORDS.has(tokens[i + 1] ?? '')) {
      const at = tokens[i + 2];
      if ((at === 'at' || at === 'with') && isNum(tokens[i + 3])) {
        weight = Number(tokens[i + 3]);
        const u2 = unitOf(tokens[i + 4]);
        if (u2) unit = u2;
        emit(weight, Math.round(n));
        i += u2 ? 4 : 3;
        continue;
      }
      emit(weight, Math.round(n));
      i++;
      continue;
    }
    if (u) {
      // "75 kg" alone: a new weight, reps to come.
      weight = n;
      i = j - 1;
      continue;
    }
    // Bare number after a weight was set: another set's reps.
    if (weight != null) {
      emit(weight, Math.round(n));
      continue;
    }
    // Bare number with no weight yet: if a reps count follows, it is the
    // weight ("72.5 7 7 6"); otherwise we cannot tell what it is.
    // Zero is never a rep count: it is bodyweight ("bodyweight, 12 reps").
    if (isNum(tokens[i + 1]) || n === 0) {
      weight = n;
      continue;
    }
  }
  return { rows, pains };
}

/** Applies a correction like "the last one was 6" to an existing draft. */
function applyLastFix(text: string, draft: VoiceDraft): VoiceDraft | null {
  // "one" has already been normalised to "1" by this point.
  const m = text.match(/\blast (?:one|1|set)\b(?: (?:was|is|should be|to))? (-?\d+(?:\.\d+)?)/);
  if (!m || draft.sets.length === 0) return null;
  const sets = draft.sets.slice();
  const last = sets[sets.length - 1];
  const v = Number(m[1]);
  // A number bigger than any plausible rep count for this row is a weight,
  // and so is zero (bodyweight) or a negative (counterweighted machine).
  sets[sets.length - 1] =
    last.reps != null && last.weight != null && (v > 30 || v <= 0)
      ? { ...last, weight: v }
      : { ...last, reps: Math.round(v) };
  return { ...draft, sets };
}

/** Overlays new rows onto a draft: same exercise + set number replaces. */
export function mergeDraft(base: VoiceDraft, next: VoiceDraft): VoiceDraft {
  const key = (s: { exerciseId: string; setNumber: number }) => `${s.exerciseId}:${s.setNumber}`;
  const byKey = new Map(base.sets.map((s) => [key(s), s]));
  for (const s of next.sets) {
    // "set 2 was 8 reps": a fix that names only one number keeps the other.
    const prev = byKey.get(key(s));
    byKey.set(
      key(s),
      prev ? { ...s, weight: s.weight ?? prev.weight, reps: s.reps ?? prev.reps, note: s.note ?? prev.note } : s,
    );
  }
  const sets = [...byKey.values()].sort(
    (a, b) => a.exerciseId.localeCompare(b.exerciseId) || a.setNumber - b.setNumber,
  );
  return {
    sets,
    skips: [...base.skips, ...next.skips],
    pains: [...base.pains, ...next.pains],
    questions: next.questions,
  };
}

export function parseLocally(
  transcript: string,
  ctx: VoiceContext,
  draft?: VoiceDraft | null,
): VoiceDraft {
  const ex = currentExercise(ctx);
  const text = normalizeLoadWords(normalizeSpokenNumbers(transcript));
  const empty: VoiceDraft = { sets: [], skips: [], pains: [], questions: [] };
  if (!ex) {
    return { ...empty, questions: [{ exerciseId: null, setNumber: null, text: 'Which exercise is this for?' }] };
  }

  if (draft && draft.sets.length > 0) {
    const fixed = applyLastFix(text, draft);
    if (fixed) return { ...fixed, questions: [] };
  }

  if (/\bsame as (last time|last week|last session|before)\b/.test(text)) {
    const rows = ex.lastTime
      .filter((s) => s.setNumber >= ctx.currentSetNumber)
      .map<DraftSet>((s) => ({
        exerciseId: ex.id,
        setNumber: s.setNumber,
        weight: s.weight,
        unit: s.unit ?? ex.unit,
        reps: s.reps,
        minutes: s.minutes ?? null,
        note: null,
      }));
    if (rows.length === 0) {
      return {
        ...(draft ?? empty),
        questions: [{ exerciseId: ex.id, setNumber: null, text: "I don't have a last session for this one. What did you lift?" }],
      };
    }
    return draft ? mergeDraft(draft, { ...empty, sets: rows }) : { ...empty, sets: rows };
  }

  const { rows, pains } = parseSets(text, ex, ctx.currentSetNumber, draft?.sets ?? []);
  if (rows.length === 0 && pains.length === 0) {
    return {
      ...(draft ?? empty),
      questions: [{ exerciseId: ex.id, setNumber: null, text: NO_NUMBERS_QUESTION }],
    };
  }
  const found: VoiceDraft = { ...empty, sets: rows, pains };
  const merged = draft ? mergeDraft(draft, found) : found;
  const questions = merged.sets
    .filter((r) => r.exerciseId === ex.id && !ex.isCardio && (r.weight == null || r.reps == null))
    .map((r) => ({
      exerciseId: ex.id,
      setNumber: r.setNumber,
      text: r.weight == null ? `What weight for set ${r.setNumber}?` : `How many reps for set ${r.setNumber}?`,
    }));
  return { ...merged, questions };
}
