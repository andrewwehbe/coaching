/**
 * Whole-workout voice logging, step 3: the log-workout request. One call
 * logs sets across several exercises, plus skips and pain, for one
 * workout. Pure (no server imports): the route injects the writers, so the
 * logic is unit-tested with fakes.
 *
 * Safe to replay from the offline queue:
 * - every set carries its set number and the set write is an upsert on
 *   (exercise log, set number), so a replay overwrites, never doubles;
 * - skips and pain are upserts on the exercise log;
 * - the route refuses a replay of a batch whose voice turns are already
 *   stamped logged (so alert rows and the summary push are not repeated).
 *
 * Read leniently, like voice/logged: a bad item is dropped and reported,
 * the good ones are logged. Only a missing workout id is a bad request.
 */
import { z } from 'zod';

import { MAX_TRANSCRIPT_CHARS } from './config';
import { DraftSchema } from './schema';
import type { VoiceFinal } from './summary';
import type { VoiceDraft } from './types';

export const MAX_BATCH_ITEMS = 30;
export const MAX_BATCH_SETS_PER_ITEM = 20;
export const MAX_BATCH_LOG_IDS = 20;
export const MAX_BATCH_OFFLINE = 20;

const Uuid = z.string().uuid();

/** Mirrors the set route's body (src/app/api/client/workout/[id]/set). */
const BatchSetSchema = z.object({
  setNumber: z.number().int().min(1).max(20),
  weight: z.number().min(-500).max(1500).nullable().optional(),
  unit: z.enum(['kg', 'lb']).nullable().optional(),
  reps: z.number().int().min(1).max(200).nullable().optional(),
  rir: z.number().int().min(0).max(10).nullable().optional(),
  cardioMinutes: z.number().int().min(1).max(180).nullable().optional(),
  videoPath: z.string().min(1).max(500).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  /** The note was said in this voice log (for the coach's summary push). */
  voiceNote: z.boolean().optional(),
});
export type BatchSet = z.infer<typeof BatchSetSchema>;

const SkipSchema = z.object({ reason: z.string().trim().min(1).max(2000) });
const PainSchema = z.object({
  setNumber: z.number().int().min(1).max(20).nullable(),
  note: z.string().trim().min(1).max(500),
});

export type BatchItem = {
  exerciseId: string;
  sets: BatchSet[];
  skip?: { reason: string };
  pain?: { setNumber: number | null; note: string };
};

/** A whole-workout turn the phone parsed itself (offline / rate limited). */
const OfflineWorkoutTurnSchema = z.object({
  id: Uuid,
  transcript: z.string().trim().min(1).max(MAX_TRANSCRIPT_CHARS),
  createdAt: z.string().datetime().optional(),
});
export type OfflineWorkoutTurn = z.infer<typeof OfflineWorkoutTurnSchema> & { draft: VoiceDraft };

export type BatchDrop = {
  exerciseId: string | null;
  setNumber: number | null;
  what: 'item' | 'set' | 'skip' | 'pain' | 'logId' | 'offline';
  reason: string;
};

export type BatchBody = {
  workoutId: string;
  /** voice_logs ids of the server parses behind this log (parse route logId). */
  logIds: string[];
  offline: OfflineWorkoutTurn[];
  items: BatchItem[];
  dropped: BatchDrop[];
};

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
const clip = (v: unknown, max: number) => (typeof v === 'string' && v.length > max ? v.slice(0, max) : v);

const EMPTY_DRAFT: VoiceDraft = { sets: [], skips: [], pains: [], questions: [] };

/** Null only when there is no valid workout id. */
export function parseBatchBody(raw: unknown): BatchBody | null {
  const o = asObject(raw);
  const workoutId = Uuid.safeParse(o?.workoutId);
  if (!o || !workoutId.success) return null;
  const dropped: BatchDrop[] = [];

  const logIds: string[] = [];
  for (const id of asArray(o.logIds)) {
    if (Uuid.safeParse(id).success && logIds.length < MAX_BATCH_LOG_IDS) {
      if (!logIds.includes(id as string)) logIds.push(id as string);
    } else {
      dropped.push({ exerciseId: null, setNumber: null, what: 'logId', reason: 'Bad or extra log id' });
    }
  }

  const offline: OfflineWorkoutTurn[] = [];
  for (const t of asArray(o.offline)) {
    const to = asObject(t);
    const head = to && OfflineWorkoutTurnSchema.safeParse({ ...to, transcript: clip(to.transcript, MAX_TRANSCRIPT_CHARS) });
    if (!to || !head?.success || offline.length >= MAX_BATCH_OFFLINE || offline.some((x) => x.id === head.data.id)) {
      dropped.push({ exerciseId: null, setNumber: null, what: 'offline', reason: 'Bad or extra offline turn' });
      continue;
    }
    const d = DraftSchema.safeParse(to.draft);
    offline.push({ ...head.data, draft: d.success ? d.data : EMPTY_DRAFT });
  }

  const byId = new Map<string, BatchItem>();
  for (const raw of asArray(o.items)) {
    const it = asObject(raw);
    const id = Uuid.safeParse(it?.exerciseId);
    if (!it || !id.success) {
      dropped.push({ exerciseId: null, setNumber: null, what: 'item', reason: 'Bad exercise id' });
      continue;
    }
    if (!byId.has(id.data) && byId.size >= MAX_BATCH_ITEMS) {
      dropped.push({ exerciseId: id.data, setNumber: null, what: 'item', reason: 'Too many exercises' });
      continue;
    }
    const item = byId.get(id.data) ?? { exerciseId: id.data, sets: [] };
    for (const s of asArray(it.sets)) {
      const so = asObject(s);
      const r = so ? BatchSetSchema.safeParse({ ...so, notes: clip(so.notes, 2000) }) : null;
      const setNumber = typeof so?.setNumber === 'number' ? so.setNumber : null;
      if (!r?.success) {
        dropped.push({ exerciseId: id.data, setNumber, what: 'set', reason: 'Set values out of range' });
        continue;
      }
      // A later row for the same set number replaces the earlier one.
      const i = item.sets.findIndex((x) => x.setNumber === r.data.setNumber);
      if (i >= 0) item.sets[i] = r.data;
      else if (item.sets.length < MAX_BATCH_SETS_PER_ITEM) item.sets.push(r.data);
      else dropped.push({ exerciseId: id.data, setNumber: r.data.setNumber, what: 'set', reason: 'Too many sets' });
    }
    if (it.skip != null) {
      const sk = asObject(it.skip);
      const r = sk ? SkipSchema.safeParse({ reason: clip(sk.reason, 2000) }) : null;
      if (r?.success) item.skip = r.data;
      else dropped.push({ exerciseId: id.data, setNumber: null, what: 'skip', reason: 'Bad skip' });
    }
    if (it.pain != null) {
      const p = asObject(it.pain);
      const r = p ? PainSchema.safeParse({ setNumber: p.setNumber ?? null, note: clip(p.note, 500) }) : null;
      if (r?.success) item.pain = r.data;
      else dropped.push({ exerciseId: id.data, setNumber: null, what: 'pain', reason: 'Bad pain report' });
    }
    byId.set(id.data, item);
  }

  return { workoutId: workoutId.data, logIds, offline, items: [...byId.values()], dropped };
}

// ---------------------------------------------------------------------------
// Running a batch
// ---------------------------------------------------------------------------

/** What one write returned, as the existing route answered it. */
export type WriteResult = { status: number; body?: Record<string, unknown> | null };

export type BatchDeps = {
  /**
   * The workout's exercises among `ids` (same day as the workout). An id
   * missing from the map is not in this workout.
   */
  exercisesOf(ids: string[]): Promise<Map<string, { name: string; isCardio: boolean }>>;
  /** The set route's body + source 'voice'. */
  logSet(body: Record<string, unknown>): Promise<WriteResult>;
  skip(body: { exerciseId: string; reason: string; source: 'voice' }): Promise<WriteResult>;
  pain(body: {
    exerciseId: string;
    reason: string;
    pain_type: null;
    proceed: true;
    source: 'voice';
  }): Promise<WriteResult>;
};

export type BatchResult = {
  logged: Array<{ exerciseId: string; setNumber: number }>;
  skipped: string[];
  pains: string[];
  prs: Array<{ exerciseId: string; setNumber: number; message: string }>;
  /** Permanently refused (bad item, not in this workout): not retried. */
  dropped: BatchDrop[];
  /** Transient failures (5xx, network): the whole batch should be retried. */
  failed: Array<{ exerciseId: string; setNumber: number | null; what: 'set' | 'skip' | 'pain'; status: number }>;
  /** A write said the session cannot act on this workout. */
  unauthorized: boolean;
  /** What really saved, for voice_logs.final and the coach's summary push. */
  final: VoiceFinal & { sets: Array<BatchSet & { exerciseId: string }> };
};

/** The pain route's reason for a voice pain flag ("Set 2: Knee pain"). */
export function painReason(p: { setNumber: number | null; note: string }): string {
  return (p.setNumber ? `Set ${p.setNumber}: ${p.note}` : p.note).slice(0, 2000);
}

const errorText = (r: WriteResult) => (typeof r.body?.error === 'string' ? r.body.error : `HTTP ${r.status}`);

/**
 * Logs the batch through the existing writers, in the order the voice
 * sheet uses: all sets (each exercise's in set order; exercises in
 * parallel), then skips, then pain (proceed: true, so a skip stays a skip).
 *
 * - An exercise not in the workout is dropped whole.
 * - A skipped exercise's sets are dropped (a skip stays a skip).
 * - A set missing what its exercise needs (weight + reps, or minutes) is
 *   dropped, as the voice sheet holds such rows back.
 * - A 4xx from a writer drops that write; 401 marks the batch unauthorized;
 *   anything else is a transient failure.
 */
export async function runWorkoutBatch(body: BatchBody, deps: BatchDeps): Promise<BatchResult> {
  const result: BatchResult = {
    logged: [],
    skipped: [],
    pains: [],
    prs: [],
    dropped: [...body.dropped],
    failed: [],
    unauthorized: false,
    final: { sets: [], skips: [], pains: [] },
  };
  if (body.items.length === 0) return result;

  const known = await deps.exercisesOf(body.items.map((i) => i.exerciseId));
  const items = body.items.filter((it) => {
    if (known.has(it.exerciseId)) return true;
    result.dropped.push({ exerciseId: it.exerciseId, setNumber: null, what: 'item', reason: 'Exercise not in this workout' });
    return false;
  });

  const classify = (r: WriteResult, drop: BatchDrop, fail: BatchResult['failed'][number]): boolean => {
    if (r.status >= 200 && r.status < 300) return true;
    if (r.status === 401) result.unauthorized = true;
    else if (r.status >= 400 && r.status < 500) result.dropped.push({ ...drop, reason: errorText(r) });
    else result.failed.push({ ...fail, status: r.status });
    return false;
  };
  const safely = async (fn: () => Promise<WriteResult>): Promise<WriteResult> => {
    try {
      return await fn();
    } catch {
      return { status: 503 };
    }
  };

  // Sets: one exercise at a time per chain, set 1 before set 2 (the first
  // write creates the exercise log); different exercises in parallel.
  await Promise.all(
    items.map(async (it) => {
      const kind = known.get(it.exerciseId)!;
      const sets = [...it.sets].sort((a, b) => a.setNumber - b.setNumber);
      for (const s of sets) {
        const base = { exerciseId: it.exerciseId, setNumber: s.setNumber };
        if (it.skip) {
          result.dropped.push({ ...base, what: 'set', reason: 'Exercise skipped' });
          continue;
        }
        const complete = kind.isCardio ? s.cardioMinutes != null : s.weight != null && s.reps != null;
        if (!complete) {
          result.dropped.push({ ...base, what: 'set', reason: kind.isCardio ? 'Minutes missing' : 'Weight or reps missing' });
          continue;
        }
        if (result.unauthorized) return;
        const { voiceNote, ...setBody } = s;
        const payload: Record<string, unknown> = { exerciseId: it.exerciseId, ...setBody, source: 'voice' };
        if (kind.isCardio) {
          delete payload.weight;
          delete payload.reps;
          delete payload.unit;
        } else {
          delete payload.cardioMinutes;
        }
        const r = await safely(() => deps.logSet(payload));
        if (classify(r, { ...base, what: 'set', reason: '' }, { ...base, what: 'set', status: 0 })) {
          result.logged.push(base);
          result.final.sets.push({ ...setBody, exerciseId: it.exerciseId, ...(voiceNote && s.notes ? { voiceNote: true } : {}) });
          const pr = (r.body?.pr as { message?: unknown } | null | undefined)?.message;
          if (typeof pr === 'string') result.prs.push({ ...base, message: pr });
        }
      }
    }),
  );
  if (result.unauthorized) return result;

  for (const it of items) {
    if (!it.skip) continue;
    const r = await safely(() => deps.skip({ exerciseId: it.exerciseId, reason: it.skip!.reason, source: 'voice' }));
    const base = { exerciseId: it.exerciseId, setNumber: null };
    if (classify(r, { ...base, what: 'skip', reason: '' }, { ...base, what: 'skip', status: 0 })) {
      result.skipped.push(it.exerciseId);
      result.final.skips.push({ exerciseId: it.exerciseId, reason: it.skip.reason });
    }
    if (result.unauthorized) return result;
  }
  for (const it of items) {
    if (!it.pain) continue;
    const pain = it.pain;
    const r = await safely(() =>
      deps.pain({ exerciseId: it.exerciseId, reason: painReason(pain), pain_type: null, proceed: true, source: 'voice' }),
    );
    const base = { exerciseId: it.exerciseId, setNumber: pain.setNumber };
    if (classify(r, { ...base, what: 'pain', reason: '' }, { ...base, what: 'pain', status: 0 })) {
      result.pains.push(it.exerciseId);
      result.final.pains.push({ exerciseId: it.exerciseId, setNumber: pain.setNumber, note: pain.note });
    }
    if (result.unauthorized) return result;
  }

  // Stable order for the summary (workout order of the request).
  const order = new Map(body.items.map((it, i) => [it.exerciseId, i]));
  const byOrder = (a: { exerciseId: string; setNumber: number }, b: { exerciseId: string; setNumber: number }) =>
    (order.get(a.exerciseId) ?? 0) - (order.get(b.exerciseId) ?? 0) || a.setNumber - b.setNumber;
  result.logged.sort(byOrder);
  result.final.sets.sort(byOrder);
  return result;
}
