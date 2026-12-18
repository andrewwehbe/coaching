-- When the client dismissed the one-time "New: log by voice" card on
-- /today (Try it / Got it). Null = not seen yet, so the card shows once
-- (voice flag on, client account, browser with speech recognition).
--
-- Nullable column, no default, no constraint: existing rows stay null and
-- production code that never reads it is unaffected. No new table or
-- function, so the RLS / execute posture from 0042 is unchanged.

alter table clients add column if not exists voice_intro_seen_at timestamptz;
