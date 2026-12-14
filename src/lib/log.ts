import 'server-only';

/**
 * Tiny structured logging shim. Goes to console (Vercel collects stdout/stderr
 * automatically) so we can grep with a stable prefix instead of free-form
 * console.error scattered across routes.
 *
 * Usage: log.warn('cron.stale.fired', { workoutId, hoursOpen })
 *        log.error('push.send.failed', err, { deviceId })
 */
type Fields = Record<string, unknown>;

function emit(level: 'info' | 'warn' | 'error', event: string, fields: Fields) {
  const line = JSON.stringify({
    level,
    event,
    ts: new Date().toISOString(),
    ...fields,
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

// Supabase's PostgrestError is a plain { message, code, details, hint }
// object in some versions, so String(err) printed "[object Object]" and hid
// the real Postgres error. Pull those fields from any object-shaped error.
function errFields(err: unknown): Fields {
  if (err !== null && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    const out: Fields = {
      err: typeof e.message === 'string' ? e.message : safeJson(err),
    };
    for (const k of ['code', 'details', 'hint'] as const) {
      if (e[k] != null && e[k] !== '') out[k] = e[k];
    }
    if (err instanceof Error) out.stack = err.stack;
    return out;
  }
  return { err: String(err) };
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const log = {
  info(event: string, fields: Fields = {}) {
    emit('info', event, fields);
  },
  warn(event: string, fields: Fields = {}) {
    emit('warn', event, fields);
  },
  error(event: string, err: unknown, fields: Fields = {}) {
    emit('error', event, { ...errFields(err), ...fields });
  },
};
