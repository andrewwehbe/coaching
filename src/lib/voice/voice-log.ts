/**
 * voice_logs writes (migration 0049): what the client said, what the parser
 * made of it, and later what they actually logged. Every function here
 * swallows its own errors: keeping a record must never break parsing or
 * logging.
 */
import 'server-only';

import { log } from '@/lib/log';
import { db } from '@/lib/supabase';
import type { VoiceDraft } from './types';

export type VoiceParser = 'claude' | 'local' | 'offline';

export type VoiceLogInsert = {
  id: string;
  clientId: string;
  workoutId: string;
  exerciseId: string | null;
  transcript: string;
  draft: VoiceDraft;
  parser: VoiceParser;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  latencyMs?: number | null;
  createdAt?: string | null;
  /** Offline turns arrive already logged. */
  loggedAt?: string | null;
  final?: unknown;
};

/** The questions of a draft as one line, or null. */
export function questionText(draft: VoiceDraft): string | null {
  const q = draft.questions.map((x) => x.text.trim()).filter(Boolean);
  return q.length ? q.join(' | ').slice(0, 1000) : null;
}

function toRow(r: VoiceLogInsert) {
  return {
    id: r.id,
    client_id: r.clientId,
    workout_id: r.workoutId,
    exercise_id: r.exerciseId,
    transcript: r.transcript,
    draft: r.draft,
    parser: r.parser,
    model: r.model ?? null,
    input_tokens: r.inputTokens ?? null,
    output_tokens: r.outputTokens ?? null,
    latency_ms: r.latencyMs ?? null,
    question: questionText(r.draft),
    ...(r.createdAt ? { created_at: r.createdAt } : {}),
    logged_at: r.loggedAt ?? null,
    final: r.final ?? null,
  };
}

/** Inserts parse rows. Never throws. Duplicate ids (a retried flush) are ignored. */
export async function writeVoiceLogs(rows: VoiceLogInsert[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    const { error } = await db()
      .from('voice_logs')
      .upsert(rows.map(toRow), { onConflict: 'id', ignoreDuplicates: true });
    if (error) throw error;
  } catch (err) {
    log.error('voice.log_insert_failed', err, { workoutId: rows[0].workoutId, count: rows.length });
  }
}

/**
 * Stamps the turns of a confirmed sheet as logged, with the final sets.
 * Scoped to the client and workout so an id from elsewhere does nothing.
 * Never throws.
 */
export async function markVoiceLogged(opts: {
  ids: string[];
  clientId: string;
  workoutId: string;
  final: unknown;
}): Promise<void> {
  if (opts.ids.length === 0) return;
  try {
    const { error } = await db()
      .from('voice_logs')
      .update({ logged_at: new Date().toISOString(), final: opts.final })
      .in('id', opts.ids)
      .eq('client_id', opts.clientId)
      .eq('workout_id', opts.workoutId);
    if (error) throw error;
  } catch (err) {
    log.error('voice.log_mark_failed', err, { workoutId: opts.workoutId, count: opts.ids.length });
  }
}

/**
 * Transcripts of logged voice turns for one workout, by exercise, oldest
 * first. For the coach's workout views. Never throws (empty on failure).
 */
export async function loggedTranscriptsByExercise(workoutId: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  try {
    const { data, error } = await db()
      .from('voice_logs')
      .select('exercise_id, transcript')
      .eq('workout_id', workoutId)
      .not('logged_at', 'is', null)
      .order('created_at');
    if (error) throw error;
    for (const r of data ?? []) {
      if (!r.exercise_id) continue;
      out.set(r.exercise_id as string, [...(out.get(r.exercise_id as string) ?? []), r.transcript as string]);
    }
  } catch (err) {
    log.error('voice.log_read_failed', err, { workoutId });
  }
  return out;
}

/**
 * Replay check for a whole-workout log: how many of these turns exist for
 * this client + workout, and how many are already stamped logged. Never
 * throws (a failed read reports nothing found, and the batch goes ahead:
 * its writes are idempotent).
 */
export async function voiceLogsState(opts: {
  ids: string[];
  clientId: string;
  workoutId: string;
}): Promise<{ found: number; logged: number }> {
  if (opts.ids.length === 0) return { found: 0, logged: 0 };
  try {
    const { data, error } = await db()
      .from('voice_logs')
      .select('id, logged_at')
      .in('id', opts.ids)
      .eq('client_id', opts.clientId)
      .eq('workout_id', opts.workoutId);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ id: string; logged_at: string | null }>;
    return { found: rows.length, logged: rows.filter((r) => r.logged_at != null).length };
  } catch (err) {
    log.error('voice.log_state_failed', err, { workoutId: opts.workoutId, count: opts.ids.length });
    return { found: 0, logged: 0 };
  }
}

/**
 * Stamps not-yet-logged turns as logged, atomically (only rows with
 * logged_at null), and returns how many this call stamped: two identical
 * requests racing cannot both claim the same turn. Never throws (0 on
 * failure).
 */
export async function claimVoiceLogs(opts: {
  ids: string[];
  clientId: string;
  workoutId: string;
  final: unknown;
}): Promise<number> {
  if (opts.ids.length === 0) return 0;
  try {
    const { data, error } = await db()
      .from('voice_logs')
      .update({ logged_at: new Date().toISOString(), final: opts.final })
      .in('id', opts.ids)
      .eq('client_id', opts.clientId)
      .eq('workout_id', opts.workoutId)
      .is('logged_at', null)
      .select('id');
    if (error) throw error;
    return (data ?? []).length;
  } catch (err) {
    log.error('voice.log_claim_failed', err, { workoutId: opts.workoutId, count: opts.ids.length });
    return 0;
  }
}
