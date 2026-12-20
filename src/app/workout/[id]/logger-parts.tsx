'use client';

/**
 * Pieces of the set logger (workout-session.tsx): the screen-filling set
 * block (big numbers that grow with the phone, a taller Log button), the
 * four tool pills under Log (Set note, RIR, Video, ±) and the one-line
 * superset link. Sizing lives in globals.css (.set-fill); the pill look in
 * globals.css (.logger-ui).
 */

import { useId, useRef, useState, type CSSProperties } from 'react';

import { TextareaField, toast } from '@/components/ui';
import { toggleWeightSign } from '@/lib/weight';
import type { LoggedSet } from './shared';
import type { Draft, ExerciseState } from './workout-session';

export type VideoCtl = {
  url: string | null;
  busy: boolean;
  progress: number;
  error: string | null;
  onPick: (file: File) => void;
  onClear: () => void;
};

type Suggestion = { weight: number | null; reps: number | null } | null;

export const fmtNum = (n: number | null) =>
  n == null ? '?' : Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));

/** Last session in a few words: "145 kg × 7", "70 kg × 7, 7, 6", "best 85 kg × 5". */
export function lastShort(prior: LoggedSet[], isCardio: boolean): string | null {
  if (prior.length === 0) return null;
  const sets = [...prior].sort((a, b) => a.setNumber - b.setNumber);
  if (isCardio) return sets.map((s) => `${s.cardioMinutes ?? '?'} min`).join(', ');
  const same = sets.every((s) => s.weight === sets[0].weight && s.unit === sets[0].unit);
  if (same && sets[0].weight != null) {
    return `${fmtNum(sets[0].weight)} ${sets[0].unit ?? 'kg'} × ${sets.map((s) => s.reps ?? '?').join(', ')}`;
  }
  if (sets.length <= 2) return sets.map((s) => `${fmtNum(s.weight)}×${s.reps ?? '?'}`).join(', ');
  const top = sets.reduce((b, s) => ((s.weight ?? -1) > (b.weight ?? -1) ? s : b), sets[0]);
  return `best ${fmtNum(top.weight)} ${top.unit ?? 'kg'} × ${top.reps ?? '?'}`;
}

/** Width of a number in em of Geist's tabular digits (digit .59, point .2). */
function emsOf(s: string): number {
  let w = 0;
  for (const ch of s) w += /\d/.test(ch) ? 0.59 : ch === '.' || ch === ',' ? 0.2 : 0.45;
  return Math.max(w, 0.59);
}

/**
 * Inputs to globals.css .set-fill: each logged row takes its height back
 * from the growth, and the shown numbers' widths keep a long weight like
 * 102.5 inside its column once the digits grow.
 */
export function fillVars(draft: Draft, suggestion: Suggestion, loggedRows: number): CSSProperties {
  const shown = (typed: string, hint: number | null) => typed.trim() || (hint != null ? fmtNum(hint) : '0');
  return {
    '--rows': loggedRows,
    '--ems-w': emsOf(shown(draft.weight, suggestion?.weight ?? null)),
    '--ems-r': emsOf(shown(draft.reps, suggestion?.reps ?? null)),
  } as CSSProperties;
}

/** Takes an equal share of the block's spare height, never less than `min`. */
export function Spacer({ min }: { min: string }) {
  return <div aria-hidden="true" className={`set-sp ${min}`} />;
}

/** kg | lb as a small pill; the lit unit is the one that gets logged. */
function UnitPill({ draft, onPatch }: { draft: Draft; onPatch: (p: Partial<Draft>) => void }) {
  return (
    <div role="group" aria-label="Unit" className="inline-flex rounded-full border border-white/[0.07] bg-white/[0.03] p-0.5">
      {(['kg', 'lb'] as const).map((u) => (
        <button
          key={u}
          type="button"
          onClick={() => onPatch({ unit: u })}
          aria-pressed={draft.unit === u}
          // 28px pill, 44px tall hit area.
          className={`lab relative h-7 rounded-full px-3 transition-colors duration-150 before:absolute before:inset-x-0 before:-inset-y-2 ${
            draft.unit === u ? 'bg-primary/15 text-primary-hi!' : 'hover:text-text'
          }`}
        >
          {u}
        </button>
      ))}
    </div>
  );
}

/**
 * Weight and reps, typed in place, centred. The prefilled numbers are what
 * a Log tap saves, so they are drawn as real values, not faint hints; a thin
 * rule under each says "you can type here" and lights green while typing.
 * The size comes from .set-num (grows with the phone). WebKit keeps an empty
 * band above and below an input's digits (line-height never goes below
 * normal, about 1.3em of Geist), so the box is pulled in to hug them.
 */
export function BigNumbers({
  draft,
  suggestion,
  onPatch,
}: {
  draft: Draft;
  suggestion: Suggestion;
  onPatch: (p: Partial<Draft>) => void;
}) {
  const wId = useId();
  const rId = useId();
  const field = (id: string, value: string, hint: number | null, mode: 'decimal' | 'numeric', key: 'weight' | 'reps') => (
    <div className="set-num border-b border-white/[0.1] pb-2 leading-none transition-colors focus-within:border-primary/70">
      <input
        id={id}
        type="text"
        inputMode={mode}
        autoComplete="off"
        value={value}
        placeholder={hint != null ? fmtNum(hint) : '0'}
        onChange={(e) => onPatch({ [key]: e.target.value } as Partial<Draft>)}
        className={`num relative -mt-[0.24em] -mb-[0.28em] block w-full bg-transparent text-center leading-none text-text focus:outline-none ${
          hint != null ? 'placeholder:text-text' : 'placeholder:text-white/20'
        }`}
      />
    </div>
  );
  return (
    <div className="flex items-start gap-6">
      <div className="min-w-0 flex-[1.4]">
        <label htmlFor={wId} className="sr-only">
          Weight
        </label>
        {field(wId, draft.weight, suggestion?.weight ?? null, 'decimal', 'weight')}
        <div className="mt-1.5 flex justify-center">
          <UnitPill draft={draft} onPatch={onPatch} />
        </div>
      </div>
      <div className="min-w-0 flex-1">
        {field(rId, draft.reps, suggestion?.reps ?? null, 'numeric', 'reps')}
        {/* 34px, the unit pill's height, so REPS and KG | LB share a baseline. */}
        <label htmlFor={rId} className="lab mt-1.5 flex h-[34px] items-center justify-center">
          Reps
        </label>
      </div>
    </div>
  );
}

export function BigMinutes({
  draft,
  onPatch,
  cardioType,
}: {
  draft: Draft;
  onPatch: (p: Partial<Draft>) => void;
  cardioType: string | null;
}) {
  const id = useId();
  return (
    <div>
      <div className="border-b border-white/[0.1] pb-1 text-[60px] leading-none focus-within:border-primary/70">
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={draft.cardioMin}
          placeholder="0"
          onChange={(e) => onPatch({ cardioMin: e.target.value })}
          className="num w-full bg-transparent text-center leading-none text-text placeholder:text-white/20 focus:outline-none"
        />
      </div>
      <label htmlFor={id} className="lab mt-2.5 block text-center">
        Minutes{cardioType ? ` · ${cardioType}` : ''}
      </label>
    </div>
  );
}

/**
 * One pill per set tool, each doing its own thing: Set note and RIR open
 * their field under the row, Video opens the file picker, ± flips the
 * weight negative (assisted machines; the iPhone decimal pad has no minus).
 * A tool holding a value stays lit green.
 */
export function SetTools({
  draft,
  onPatch,
  isCardio,
  suggestion,
  video,
}: {
  draft: Draft;
  onPatch: (p: Partial<Draft>) => void;
  isCardio: boolean;
  suggestion: Suggestion;
  video: VideoCtl;
}) {
  const [open, setOpen] = useState<'note' | 'rir' | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const noteId = useId();
  const rirId = useId();
  const negative = draft.weight.trim().startsWith('-');
  const hasNote = draft.notes.trim() !== '';
  const hasRir = draft.rir.trim() !== '';
  const toggle = (k: 'note' | 'rir') => setOpen((o) => (o === k ? null : k));

  // A fragment: the row is its own flex item of the set block, so it can grow.
  return (
    <>
      <div data-pill-row className={`set-row grid gap-2 ${isCardio ? 'grid-cols-2' : 'grid-cols-4'}`}>
        <button
          type="button"
          data-act="quiet"
          data-on={hasNote || undefined}
          aria-expanded={open === 'note'}
          aria-controls={open === 'note' ? noteId : undefined}
          onClick={() => toggle('note')}
        >
          Set note
        </button>
        {!isCardio && (
          <button
            type="button"
            data-act="quiet"
            data-on={hasRir || undefined}
            aria-expanded={open === 'rir'}
            aria-controls={open === 'rir' ? rirId : undefined}
            onClick={() => toggle('rir')}
          >
            {hasRir ? `RIR ${draft.rir}` : 'RIR'}
          </button>
        )}
        <button
          type="button"
          data-act="quiet"
          data-on={video.url ? true : undefined}
          disabled={video.busy}
          aria-label={video.busy ? `Video, uploading ${video.progress}%` : video.url ? 'Video attached' : 'Add a video'}
          onClick={() => fileRef.current?.click()}
        >
          {video.busy ? `${video.progress}%` : video.url ? 'Video ✓' : 'Video'}
        </button>
        {!isCardio && (
          <button
            type="button"
            data-act="quiet"
            aria-pressed={negative}
            aria-label="Negative weight (assisted machine)"
            // Empty field: flip the prefilled number, so the screen never shows a lone "-".
            onClick={() => {
              const base =
                draft.weight.trim() === '' && suggestion?.weight != null ? fmtNum(suggestion.weight) : draft.weight;
              onPatch({ weight: toggleWeightSign(base) });
              // A bare symbol: say what it just did.
              toast(negative ? 'Negative weight off' : 'Negative weight on: for assisted machines (less = harder)');
            }}
            className="text-[17px]!"
          >
            ±
          </button>
        )}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="video/*"
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) video.onPick(f);
          e.target.value = '';
        }}
      />

      {open === 'note' && (
        <div id={noteId} className="mt-2">
          <TextareaField
            value={draft.notes}
            onChange={(e) => onPatch({ notes: e.target.value })}
            placeholder="Note for this set"
            aria-label="Set note"
            rows={2}
            autoFocus
          />
        </div>
      )}
      {open === 'rir' && (
        <div id={rirId} className="mt-2 flex items-center gap-3">
          <label htmlFor={`${rirId}-in`} className="lab shrink-0">
            Reps in reserve
          </label>
          <input
            id={`${rirId}-in`}
            type="number"
            inputMode="numeric"
            min={0}
            placeholder="Reps left in the tank, like 2"
            value={draft.rir}
            onChange={(e) => onPatch({ rir: e.target.value })}
            autoFocus
            className="num h-11 w-full rounded-[12px] border border-white/[0.07] bg-white/[0.04] px-3 text-text placeholder:text-[13px] placeholder:text-faint focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
        </div>
      )}
      {video.busy && (
        <div
          className="mt-2 h-1 w-full overflow-hidden rounded-full bg-white/[0.06]"
          role="progressbar"
          aria-valuenow={video.progress}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Video upload"
        >
          <div className="h-full bg-primary transition-[width] duration-200" style={{ width: `${video.progress}%` }} />
        </div>
      )}
      {video.url && !video.busy && (
        <div className="mt-2 flex items-center justify-between px-1 text-sm">
          <span className="text-primary-hi">Video attached to this set</span>
          <button type="button" data-act="quiet-sm" onClick={video.onClear}>
            Remove
          </button>
        </div>
      )}
      {video.error && <p className="mt-2 px-1 text-xs text-danger">{video.error}</p>}
    </>
  );
}

/**
 * A superset as one tappable line: "Supersetting with Leg Curl ›". Tapping
 * opens the partner. "Up next" when the partner is the one to do now.
 */
export function SupersetLine({
  ex,
  pair,
  onJump,
}: {
  ex: ExerciseState;
  pair: [ExerciseState, ExerciseState];
  onJump: (id: string) => void;
}) {
  const partner = pair[0].id === ex.id ? pair[1] : pair[0];
  const mine = ex.sets.length;
  const theirs = partner.sets.length;
  const meDone = ex.prescribedSets != null && mine >= ex.prescribedSets;
  const themDone = partner.prescribedSets != null && theirs >= partner.prescribedSets;
  const partnerNext = !themDone && (theirs < mine || meDone);
  return (
    <button
      type="button"
      onClick={() => onJump(partner.id)}
      className="group flex min-h-11 w-full items-center gap-2 rounded-[14px] border border-accent/30 bg-accent/[0.06] px-3.5 text-left text-sm text-muted transition-colors hover:bg-accent/10"
    >
      <span className="min-w-0 truncate">
        Supersetting with <span className="font-medium text-text">{partner.name}</span>
      </span>
      {partnerNext && <span className="shrink-0 text-xs font-medium text-accent">Up next</span>}
      <svg
        className="ml-auto shrink-0 text-muted transition-transform group-hover:translate-x-0.5"
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M6 3.5 10.5 8 6 12.5" />
      </svg>
    </button>
  );
}
