/**
 * The voice log's ONE coach push, shared by voice/logged (per-exercise
 * sheet) and voice/log-workout (whole workout). Runs after the response.
 * Server only (it imports the service-role db); no server-only marker so
 * the route tests can mock its imports.
 */

import { after } from 'next/server';

import { log as logger } from '@/lib/log';
import { sendPushToCoach } from '@/lib/push';
import { db } from '@/lib/supabase';
import { voiceSummaryBody, type VoiceFinal } from './summary';

/** After the response: one coach push summing up the voice log (or none). */
export function queueSummaryPush(clientName: string, dayId: string, final: VoiceFinal): void {
  const ids = [
    ...new Set([...final.sets, ...final.skips, ...final.pains].map((x) => x.exerciseId)),
  ];
  if (ids.length === 0) return;
  after(async () => {
    try {
      const names = new Map<string, string>();
      const { data } = await db().from('exercises').select('id, name').eq('day_id', dayId).in('id', ids);
      for (const r of data ?? []) names.set(r.id as string, (r.name as string | undefined) ?? 'an exercise');
      const text = voiceSummaryBody({
        clientName,
        final,
        exerciseName: (id) => names.get(id) ?? 'an exercise',
      });
      if (!text) return;
      await sendPushToCoach({ title: 'Voice log', body: text, url: '/coach' });
    } catch (err) {
      logger.error('voice.summary_push_failed', err, {});
    }
  });
}
