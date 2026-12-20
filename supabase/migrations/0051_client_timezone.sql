-- Per-client time zone for week and day boundaries.
-- null = app default (server time, UTC), so existing clients are unchanged.
-- Overseas clients (e.g. Jason in Australia) get their week flipping at
-- Monday 00:00 local time. Values are validated as IANA names in the app.
alter table public.clients add column if not exists timezone text null;

alter table public.clients
  add constraint clients_timezone_shape
  check (timezone is null or (length(timezone) between 1 and 64 and timezone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$'));
