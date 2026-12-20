import 'server-only';

import { isValidTimeZone } from './client-time';
import { db } from './supabase';

/** The client's IANA time zone, or null for the app default. */
export async function getClientTimezone(clientId: string): Promise<string | null> {
  const { data } = await db().from('clients').select('timezone').eq('id', clientId).maybeSingle();
  const tz = (data as { timezone?: string | null } | null)?.timezone ?? null;
  return isValidTimeZone(tz) ? tz : null;
}
