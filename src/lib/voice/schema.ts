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

export const DraftSchema = z.object({
  sets: z
    .array(
      z.object({
        exerciseId: z.string().uuid(),
        setNumber: z.number().int().min(1).max(20),
        weight: z.number().min(-500).max(1500).nullable(),
        unit: UnitSchema,
        reps: z.number().int().min(0).max(500).nullable(),
        minutes: z.number().int().min(0).max(600).nullable(),
        note: z.string().max(500).nullable(),
      }),
    )
    .max(60),
  skips: z.array(z.object({ exerciseId: z.string().uuid(), reason: z.string().max(500) })).max(20),
  pains: z
    .array(
      z.object({
        exerciseId: z.string().uuid(),
        setNumber: z.number().int().min(1).max(20).nullable(),
        note: z.string().max(500),
      }),
    )
    .max(20),
  questions: z
    .array(
      z.object({
        exerciseId: z.string().uuid().nullable(),
        setNumber: z.number().int().nullable(),
        text: z.string().max(300),
      }),
    )
    .max(20),
});

/** What "Log N sets" actually sent: the set-route bodies plus skips and pain. */
export const FinalSchema = z.object({
  sets: z
    .array(
      z.object({
        exerciseId: z.string().uuid(),
        setNumber: z.number().int().min(1).max(20),
        weight: z.number().min(-500).max(1500).nullable().optional(),
        unit: UnitSchema.nullable().optional(),
        reps: z.number().int().min(0).max(500).nullable().optional(),
        rir: z.number().int().min(0).max(10).nullable().optional(),
        cardioMinutes: z.number().int().min(0).max(600).nullable().optional(),
        notes: z.string().max(2000).nullable().optional(),
      }),
    )
    .max(60),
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
