/**
 * The ONE coach push a voice log sends (Andrew, 2026-12-18: one summary
 * push per voice log instead of one per set note, skip and pain). The
 * alert rows are still written one by one, so the Alerts page stays
 * complete; only the pushes are folded into this line:
 *
 *   🎙 Jean · Hack Squat: knee pain · 3 sets · "felt easy" · skipped Calf Raise
 *
 * Pain first, then sets, then a set note, then skips. Pure, client-safe.
 */

/**
 * `voiceNote`: the note came from this voice log. A voice correction of a
 * done set carries that set's OLD note along (the set route replaces the
 * whole row), and the coach must not be pushed about an old note.
 */
type FinalSet = { exerciseId: string; setNumber: number; notes?: string | null; voiceNote?: boolean };
type FinalSkip = { exerciseId: string; reason: string };
type FinalPain = { exerciseId: string; setNumber: number | null; note: string };

export type VoiceFinal = { sets: FinalSet[]; skips: FinalSkip[]; pains: FinalPain[] };

const MAX_BODY = 180;

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * The push body, or null when the save holds nothing the coach was pushed
 * about before (plain sets never pushed; only notes, skips and pain did).
 */
export function voiceSummaryBody(opts: {
  clientName: string;
  final: VoiceFinal;
  exerciseName: (id: string) => string;
}): string | null {
  const { final, exerciseName } = opts;
  // Only notes said in this voice log; a carried-over note is not news.
  const notes = final.sets.filter((s) => s.voiceNote === true && s.notes?.trim());
  if (notes.length === 0 && final.skips.length === 0 && final.pains.length === 0) return null;

  // The exercise the line is about: where the sets went, else the pain, else the skip.
  const mainId = final.sets[0]?.exerciseId ?? final.pains[0]?.exerciseId ?? final.skips[0]?.exerciseId;
  const parts: string[] = [];

  for (const p of final.pains) {
    const label = clip(p.note, 40).toLowerCase();
    parts.push(p.exerciseId === mainId ? label : `${label} on ${exerciseName(p.exerciseId)}`);
  }

  const counts = new Map<string, number>();
  for (const s of final.sets) counts.set(s.exerciseId, (counts.get(s.exerciseId) ?? 0) + 1);
  for (const [id, n] of counts) {
    const sets = `${n} set${n === 1 ? '' : 's'}`;
    parts.push(id === mainId ? sets : `${exerciseName(id)} ${sets}`);
  }

  if (notes.length === 1) parts.push(`"${clip(notes[0].notes!, 40)}"`);
  else if (notes.length > 1) parts.push(`${notes.length} notes`);

  for (const s of final.skips) parts.push(`skipped ${exerciseName(s.exerciseId)}`);

  const head = `🎙 ${opts.clientName}${mainId ? ` · ${exerciseName(mainId)}` : ''}`;
  return clip(`${head}: ${parts.join(' · ')}`, MAX_BODY);
}
