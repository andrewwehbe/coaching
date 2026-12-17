-- Voice parse rate limit, shared by every serverless instance.
--
-- The parse route used an in-memory sliding window, which each Vercel
-- instance kept on its own. This moves the count into the database:
-- fixed windows per client (a short burst window plus a daily cap), taken
-- and incremented in one atomic call.
--
-- Race safety: each call upserts its window rows with
-- ON CONFLICT DO UPDATE ... RETURNING, which row-locks the counter, so two
-- concurrent parses for the same client serialise and each sees its own
-- count. A refused call gives its increments back, so hammering while
-- limited does not eat into the daily cap.
--
-- The limits themselves are passed in from src/lib/voice/config.ts.

create table voice_rate_limits (
  client_id    uuid not null references clients(id) on delete cascade,
  bucket       text not null check (bucket in ('burst', 'day')),
  window_start timestamptz not null,
  hits         integer not null default 0,
  primary key (client_id, bucket, window_start)
);

alter table voice_rate_limits enable row level security;
revoke all on table voice_rate_limits from public, anon, authenticated;

create or replace function voice_rate_take(
  p_client_id   uuid,
  p_burst_max   integer,
  p_burst_secs  integer,
  p_daily_max   integer
)
returns table (allowed boolean, retry_after_sec integer, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now         timestamptz := now();
  v_burst_start timestamptz := to_timestamp(floor(extract(epoch from v_now) / p_burst_secs) * p_burst_secs);
  -- Gym days are Lebanon days.
  v_day_start   timestamptz := date_trunc('day', v_now, 'Asia/Beirut');
  v_burst       integer;
  v_day         integer;
begin
  insert into voice_rate_limits as r (client_id, bucket, window_start, hits)
  values (p_client_id, 'burst', v_burst_start, 1)
  on conflict (client_id, bucket, window_start) do update set hits = r.hits + 1
  returning r.hits into v_burst;

  insert into voice_rate_limits as r (client_id, bucket, window_start, hits)
  values (p_client_id, 'day', v_day_start, 1)
  on conflict (client_id, bucket, window_start) do update set hits = r.hits + 1
  returning r.hits into v_day;

  if v_burst > p_burst_max or v_day > p_daily_max then
    update voice_rate_limits set hits = hits - 1
     where client_id = p_client_id
       and ((bucket = 'burst' and window_start = v_burst_start)
         or (bucket = 'day' and window_start = v_day_start));
    if v_day > p_daily_max then
      return query select false,
        greatest(1, ceil(extract(epoch from (v_day_start + interval '1 day') - v_now))::integer),
        'day'::text;
    else
      return query select false,
        greatest(1, ceil(extract(epoch from (v_burst_start + make_interval(secs => p_burst_secs)) - v_now))::integer),
        'burst'::text;
    end if;
    return;
  end if;

  -- Keep the table small: this client's windows older than two days.
  delete from voice_rate_limits
   where client_id = p_client_id and window_start < v_now - interval '2 days';

  return query select true, 0, null::text;
end;
$$;

revoke execute on function voice_rate_take(uuid, integer, integer, integer) from public, anon, authenticated;
grant execute on function voice_rate_take(uuid, integer, integer, integer) to service_role;
