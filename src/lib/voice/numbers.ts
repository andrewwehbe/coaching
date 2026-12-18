/**
 * Spoken-number normalisation: "seventy two and a half for seven" becomes
 * "72.5 for 7". Speech recognisers usually emit digits already, but not
 * always (and typed fixes can be words), so the local parser and the
 * transcript highlighter both run text through this first.
 */

// Null-prototype maps so `w in UNITS` never matches "constructor" etc.
const UNITS: Record<string, number> = Object.assign(Object.create(null), {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
});
const TENS: Record<string, number> = Object.assign(Object.create(null), {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});

function isNumWord(w: string): boolean {
  return w in UNITS || w in TENS || w === 'hundred';
}

/**
 * Splits a weight that speech recognition glued to "for" and the reps:
 * "72.5 for 7" often arrives as "72.547" ("for" heard as 4, spaces dropped;
 * seen in Edge and Chrome on 2026-12-17). Only plate fractions (.25, .5,
 * .75) followed by 4 and 1-2 more digits are split, so a real decimal such
 * as "72.54" is left alone.
 */
export function unglueFor(input: string): string {
  return input.replace(/\b(\d{1,3}\.(?:25|75|5))4(\d{1,2})\b/g, '$1 for $2');
}

/**
 * Converts runs of number words into digits. Separate spoken numbers stay
 * separate: "seven seven six" is three numbers (reps), "seventy two" is one.
 */
export function normalizeSpokenNumbers(input: string): string {
  // Split hyphenated number words ("seventy-two") and keep punctuation as
  // its own token so "seven, seven" survives.
  const tokens = unglueFor(input)
    .toLowerCase()
    .replace(/(\d),(\d)/g, '$1.$2') // "72,5" (comma decimal) -> "72.5"
    .replace(/([a-z])-([a-z])/g, '$1 $2')
    .replace(/([,;.!?])(\s|$)/g, ' $1 ')
    .split(/\s+/)
    .filter(Boolean);

  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    const startsRun = isNumWord(t) || (t === 'a' && tokens[i + 1] === 'hundred');
    if (!startsRun) {
      out.push(t);
      i++;
      continue;
    }

    let total = 0;
    let last: 'unit' | 'teen' | 'tens' | 'hundred' | null = null;
    while (i < tokens.length) {
      const w = tokens[i];
      if (w === 'a' && tokens[i + 1] === 'hundred' && last === null) {
        i++;
        continue;
      }
      if (w === 'hundred') {
        total = (total || 1) * 100;
        last = 'hundred';
        i++;
        // "one hundred and ten"
        if (tokens[i] === 'and' && tokens[i + 1] && (tokens[i + 1] in UNITS || tokens[i + 1] in TENS)) i++;
        continue;
      }
      if (w in TENS) {
        if (last !== null && last !== 'hundred') break; // "seventy seventy" = two numbers
        total += TENS[w];
        last = 'tens';
        i++;
        continue;
      }
      if (w in UNITS) {
        const n = UNITS[w];
        if (last === 'tens' && n < 10 && n > 0) {
          total += n;
          last = 'unit';
          i++;
          continue;
        }
        if (last !== null && last !== 'hundred') break; // "seven seven" = two numbers
        if (w === 'oh' && last === null) break; // bare "oh" is not a number
        total += n;
        last = n >= 10 ? 'teen' : 'unit';
        i++;
        continue;
      }
      break;
    }
    if (last === null) {
      // Only an "a"/"oh" slipped in; emit it as text.
      out.push(tokens[i] ?? '');
      i++;
      continue;
    }

    let value = String(total);
    // "point five", "point two five"
    if (tokens[i] === 'point' && tokens[i + 1] && tokens[i + 1] in UNITS && UNITS[tokens[i + 1]] < 10) {
      i++;
      let dec = '';
      while (i < tokens.length && tokens[i] in UNITS && UNITS[tokens[i]] < 10) {
        dec += String(UNITS[tokens[i]]);
        i++;
      }
      value = `${total}.${dec}`;
    } else if (tokens[i] === 'and' && tokens[i + 1] === 'a' && tokens[i + 2] === 'half') {
      value = String(total + 0.5);
      i += 3;
    }
    out.push(value);
  }

  // Digits followed by "point five" / "and a half" ("72 and a half").
  const joined = out
    .join(' ')
    .replace(/(\d+) point (\d+)/g, '$1.$2')
    .replace(/(\d+) and a half/g, (_, n) => String(Number(n) + 0.5));
  // Re-attach punctuation.
  return joined.replace(/\s+([,;.!?])(?=\s|$)/g, '$1').trim();
}

/**
 * Splits text into plain and number segments for highlighting in the
 * "Here's what I heard" transcript. Works on the original text so what the
 * client sees is what they said.
 */
export function splitNumberSegments(text: string): Array<{ text: string; num: boolean }> {
  const words = Object.keys(UNITS)
    .concat(Object.keys(TENS), ['hundred', 'half'])
    .filter((w) => w !== 'oh');
  const re = new RegExp(`(\\d+(?:[.,]\\d+)?|\\b(?:${words.join('|')})\\b)`, 'gi');
  const parts: Array<{ text: string; num: boolean }> = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) parts.push({ text: text.slice(last, idx), num: false });
    parts.push({ text: m[0], num: true });
    last = idx + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), num: false });
  return parts;
}

/**
 * What a number typed into the review sheet means: null for an empty box,
 * undefined while it is not a number yet ("-", "." mid-typing: keep the
 * last good value), else the number (rounded for integer fields).
 */
export function readTypedNumber(text: string, integer?: boolean): number | null | undefined {
  const t = text.trim().replace(',', '.');
  if (t === '') return null;
  if (!/\d/.test(t)) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) return undefined;
  return integer ? Math.round(n) : n;
}
