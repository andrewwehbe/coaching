/**
 * Request schemas shared by the voice routes (parse, logged).
 */
import { z } from 'zod';

import { MAX_TRANSCRIPT_CHARS } from './config';

export const UnitSchema = z.enum(['kg', 'lb']);

export const CtxSetSchema = z.object({
  setNumber: z.number().int().min(1).max(50),
  weight: z.number().min(-500).max(1500).nullable(),
  unit: UnitSchema.nullable(),
  reps: z.number().int().min(0).max(500).nullable(),
  minutes: z.number().int().min(0).max(600).nullable().optional(),
});

const DraftSetSchema = z.object({
  exerciseId: z.string().uuid(),
  setNumber: z.number().int().min(1).max(20),
  weight: z.number().min(-500).max(1500).nullable(),
  unit: UnitSchema,
  reps: z.number().int().min(0).max(500).nullable(),
  minutes: z.number().int().min(0).max(600).nullable(),
  note: z.string().max(500).nullable(),
});
const DraftSkipSchema = z.object({ exerciseId: z.string().uuid(), reason: z.string().max(500) });
const DraftPainSchema = z.object({
  exerciseId: z.string().uuid(),
  setNumber: z.number().int().min(1).max(20).nullable(),
  note: z.string().max(500),
});
const DraftQuestionSchema = z.object({
  exerciseId: z.string().uuid().nullable(),
  setNumber: z.number().int().nullable(),
  text: z.string().max(300),
});

export const DraftSchema = z.object({
  sets: z.array(DraftSetSchema).max(60),
  skips: z.array(DraftSkipSchema).max(20),
  pains: z.array(DraftPainSchema).max(20),
  questions: z.array(DraftQuestionSchema).max(20),
});

const FinalSetSchema = z.object({
  exerciseId: z.string().uuid(),
  setNumber: z.number().int().min(1).max(20),
  weight: z.number().min(-500).max(1500).nullable().optional(),
  unit: UnitSchema.nullable().optional(),
  reps: z.number().int().min(0).max(500).nullable().optional(),
  rir: z.number().int().min(0).max(10).nullable().optional(),
  cardioMinutes: z.number().int().min(0).max(600).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  /** The note came from this voice log (not carried over from a corrected set). */
  voiceNote: z.boolean().optional(),
});

/** What "Log N sets" actually sent: the set-route bodies plus skips and pain. */
export const FinalSchema = z.object({
  sets: z.array(FinalSetSchema).max(60),
  skips: DraftSchema.shape.skips,
  pains: DraftSchema.shape.pains,
});

/** A turn parsed on the phone (offline / rate limited), written on log. */
export const OfflineTurnSchema = z.object({
  id: z.string().uuid(),
  transcript: z.string().trim().min(1).max(MAX_TRANSCRIPT_CHARS),
  exerciseId: z.string().uuid(),
  draft: DraftSchema,
  createdAt: z.string().datetime().optional(),
});

// ---------------------------------------------------------------------------
// The voice/logged body, read leniently.
//
// That call carries the voice log's ONE coach push (pain, skips, notes), and
// the offline queue drops a 4xx for good. So one odd item (an offline turn
// whose draft still holds the flagged "2000 for 5" row, a 21st turn, an
// over-long note) must never cost the whole request and with it the push
// about the knee: bad items are dropped or clipped, arrays clamped, and only
// a missing workout id is a bad request.
// ---------------------------------------------------------------------------

export const MAX_LOGGED_IDS = 20;
export const MAX_OFFLINE_TURNS = 20;

export type LoggedBody = {
  workoutId: string;
  ids: string[];
  offline: z.infer<typeof OfflineTurnSchema>[];
  final: z.infer<typeof FinalSchema>;
  /** How many items were dropped (for the log line). */
  dropped: number;
};

const Uuid = z.string().uuid();

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Over-long text is clipped, not refused. */
function clip(v: unknown, max: number): unknown {
  return typeof v === 'string' && v.length > max ? v.slice(0, max) : v;
}

/** Keeps the items `schema` accepts (after `fix`), at most `max`. */
function keep<T>(
  items: unknown,
  schema: z.ZodType<T>,
  max: number,
  count: { dropped: number },
  fix: (o: Record<string, unknown>) => Record<string, unknown> = (o) => o,
): T[] {
  const out: T[] = [];
  for (const item of asArray(items)) {
    const o = asObject(item);
    const r = o ? schema.safeParse(fix(o)) : null;
    if (r?.success && out.length < max) out.push(r.data);
    else count.dropped++;
  }
  return out;
}

function lenientDraft(v: unknown, count: { dropped: number }): z.infer<typeof DraftSchema> {
  const d = asObject(v) ?? {};
  return {
    sets: keep(d.sets, DraftSetSchema, 60, count, (o) => ({ minutes: null, ...o, note: clip(o.note ?? null, 500) })),
    skips: keep(d.skips, DraftSkipSchema, 20, count, (o) => ({ ...o, reason: clip(o.reason, 500) })),
    pains: keep(d.pains, DraftPainSchema, 20, count, (o) => ({ ...o, note: clip(o.note, 500) })),
    questions: keep(d.questions, DraftQuestionSchema, 20, count, (o) => ({ ...o, text: clip(o.text, 300) })),
  };
}

/** Null only when there is no valid workout id. */
export function parseLoggedBody(raw: unknown): LoggedBody | null {
  const o = asObject(raw);
  const workoutId = Uuid.safeParse(o?.workoutId);
  if (!o || !workoutId.success) return null;
  const count = { dropped: 0 };

  const ids: string[] = [];
  for (const id of asArray(o.ids)) {
    if (Uuid.safeParse(id).success && ids.length < MAX_LOGGED_IDS) {
      if (!ids.includes(id as string)) ids.push(id as string);
    } else {
      count.dropped++;
    }
  }

  const offline: z.infer<typeof OfflineTurnSchema>[] = [];
  for (const item of asArray(o.offline)) {
    const t = asObject(item);
    const head =
      t &&
      OfflineTurnSchema.pick({ id: true, transcript: true, exerciseId: true }).safeParse({
        ...t,
        transcript: clip(t.transcript, MAX_TRANSCRIPT_CHARS),
      });
    if (!t || !head || !head.success || offline.length >= MAX_OFFLINE_TURNS) {
      count.dropped++;
      continue;
    }
    const createdAt = OfflineTurnSchema.shape.createdAt.safeParse(t.createdAt);
    offline.push({
      ...head.data,
      draft: lenientDraft(t.draft, count),
      ...(createdAt.success && createdAt.data ? { createdAt: createdAt.data } : {}),
    });
  }

  const f = asObject(o.final) ?? {};
  const final = {
    sets: keep(f.sets, FinalSetSchema, 60, count, (s) => ({ ...s, notes: clip(s.notes, 2000) })),
    skips: keep(f.skips, DraftSkipSchema, 20, count, (s) => ({ ...s, reason: clip(s.reason, 500) })),
    pains: keep(f.pains, DraftPainSchema, 20, count, (s) => ({ ...s, note: clip(s.note, 500) })),
  };

  return { workoutId: workoutId.data, ids, offline, final, dropped: count.dropped };
}
