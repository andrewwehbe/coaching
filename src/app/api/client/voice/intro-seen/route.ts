import { NextResponse } from 'next/server';

import { readSession } from '@/lib/auth';
import { log as logger } from '@/lib/log';
import { db } from '@/lib/supabase';
import { voiceLoggingEnabled } from '@/lib/voice/config';

/**
 * The client closed the "New: log by voice" card (Try it / Got it).
 * Stamps clients.voice_intro_seen_at so /today stops offering it. Keeps
 * the first stamp: the ?voice-intro=1 preview override can close the card
 * again without moving it.
 */
export async function POST() {
  if (!voiceLoggingEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  const user = await readSession();
  if (!user || user.type !== 'client') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { error } = await db()
    .from('clients')
    .update({ voice_intro_seen_at: new Date().toISOString() })
    .eq('id', user.id)
    .is('voice_intro_seen_at', null);
  if (error) {
    logger.warn('voice.intro_seen_failed', { message: error.message });
    return NextResponse.json({ error: 'Could not save' }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
