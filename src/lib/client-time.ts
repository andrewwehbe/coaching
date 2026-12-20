import { formatISO, startOfWeek } from 'date-fns';

/**
 * Per-client calendar boundaries.
 *
 * clients.timezone is an IANA zone (e.g. 'Australia/Sydney') or null.
 * null keeps the app's long-standing behaviour exactly: dates and week
 * starts in the server's local time zone (UTC on Vercel). A client with a
 * zone gets their week flipping at Monday 00:00 and their "today" turning
 * over at midnight where they actually live.
 */

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.trim() === '' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Calendar Y/M/D (and weekday, 0 = Sunday) of `at` in `tz`. */
function zonedYmd(at: Date, tz: string): { y: number; m: number; d: number; dow: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    dow: dows.indexOf(get('weekday')),
  };
}

function ymdIso(y: number, m: number, d: number): string {
  // Date.UTC normalises day under/overflow across months and years.
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

/** YYYY-MM-DD for "today" for this client. */
export function todayIsoIn(at: Date, tz: string | null | undefined): string {
  if (!tz || !isValidTimeZone(tz)) return formatISO(at, { representation: 'date' });
  const { y, m, d } = zonedYmd(at, tz);
  return ymdIso(y, m, d);
}

/**
 * YYYY-MM-DD of the first day of the client's current week.
 * weekStartsOn: 1 = Monday (workout weeks), 0 = Sunday (check-in weeks).
 */
export function weekStartIsoIn(
  at: Date,
  tz: string | null | undefined,
  weekStartsOn: 0 | 1 = 1,
): string {
  if (!tz || !isValidTimeZone(tz)) {
    return formatISO(startOfWeek(at, { weekStartsOn }), { representation: 'date' });
  }
  const { y, m, d, dow } = zonedYmd(at, tz);
  const back = (dow - weekStartsOn + 7) % 7;
  return ymdIso(y, m, d - back);
}

/**
 * The instant the client's current week began (Monday 00:00 in their zone),
 * for code that needs a Date rather than a date label.
 */
export function weekStartDateIn(at: Date, tz: string | null | undefined): Date {
  if (!tz || !isValidTimeZone(tz)) return startOfWeek(at, { weekStartsOn: 1 });
  const iso = weekStartIsoIn(at, tz, 1);
  return zonedMidnight(iso, tz);
}

/** The UTC instant of 00:00 on calendar day `iso` in `tz`. */
export function zonedMidnight(iso: string, tz: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  // Start from UTC midnight and correct by the zone's offset; repeat once so
  // a DST change between the guess and the answer is accounted for.
  let guess = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), tz);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
    guess -= asUtc - Date.UTC(y, m - 1, d);
  }
  return new Date(guess);
}

function zonedParts(at: Date, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour'), min: n('minute'), s: n('second') };
}

/** Calendar arithmetic on a YYYY-MM-DD label (no time zone involved). */
export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return ymdIso(y, m, d + days);
}
