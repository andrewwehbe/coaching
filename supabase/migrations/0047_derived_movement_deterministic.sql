-- 0047: make trg_derived_movement deterministic.
--
-- movements is unique on (client_id, name_norm), not on legacy_name_key,
-- so a renamed exercise can leave two movements sharing one legacy key
-- (Jean: "Hack squats" from 2026-08-16 and "Hack Squat" from 2026-10-26,
-- both 'd1::hack squats'; three more pairs). The scalar subquery then
-- raised "more than one row returned by a subquery". On best_efforts the
-- BEFORE INSERT trigger fires before ON CONFLICT resolves, so every set
-- that beat a best rolled back the whole log_set write (2026-12-14: Jean's
-- Hack Squat sets 1 and 2 at 70x7 were lost, set 3 at 70x6 saved).
--
-- The lookup now takes the oldest movement for the key, which is the one
-- the existing best_efforts / historical_exposures / stalled_history rows
-- already point at. Same trigger function serves all five derived tables
-- (best_efforts, stalled_history, exercise_self_notes,
-- historical_exposures, weekly_exposures); all share client_id and
-- exercise_name_key, so the change applies uniformly.

create or replace function trg_derived_movement() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.movement_id is null then
    new.movement_id := (
      select id from movements
      where client_id = new.client_id and legacy_name_key = new.exercise_name_key
      order by created_at asc, id asc
      limit 1
    );
  end if;
  return new;
end;
$$;

-- create or replace keeps the existing ACL (0042: no PUBLIC/anon/
-- authenticated execute); restated so this file stands on its own.
revoke execute on function trg_derived_movement() from public, anon, authenticated;
