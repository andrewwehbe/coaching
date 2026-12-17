-- What the client said, and what it turned into.
--
-- One row per voice parse ("turn"): the transcript, the draft the parser
-- returned, which parser answered and what it cost. When the client then
-- taps "Log N sets", every turn of that sheet is stamped with logged_at
-- and the sets/skips/pain that were actually sent (final). Turns the
-- client cancelled keep logged_at null.
--
-- parser:
--   claude   Haiku on the server
--   local    the rule-based parser on the server (Claude failed / no key)
--   offline  the rule-based parser on the phone (no signal, or rate
--            limited); written once the phone is back online, only for
--            turns that were logged
--
-- exercise_id is the exercise on screen when they spoke; the coach view
-- shows the transcript under it.

create table voice_logs (
  id             uuid primary key default gen_random_uuid(),
  client_id      uuid not null references clients(id) on delete cascade,
  workout_id     uuid not null references workouts(id) on delete cascade,
  exercise_id    uuid references exercises(id) on delete set null,
  transcript     text not null check (char_length(transcript) <= 6000),
  draft          jsonb not null,
  parser         text not null check (parser in ('claude', 'local', 'offline')),
  model          text,
  input_tokens   integer,
  output_tokens  integer,
  latency_ms     integer,
  question       text,
  created_at     timestamptz not null default now(),
  logged_at      timestamptz,
  final          jsonb
);

create index voice_logs_workout_idx on voice_logs (workout_id, created_at);
create index voice_logs_client_idx on voice_logs (client_id, created_at);
create index voice_logs_exercise_idx on voice_logs (exercise_id);

alter table voice_logs enable row level security;
revoke all on table voice_logs from public, anon, authenticated;
