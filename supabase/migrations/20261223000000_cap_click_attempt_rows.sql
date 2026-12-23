-- Cap api_key_click_attempts rows per owner per hour inside supersede_api_key_attempts.
--
-- Context: 20261210000000_api_key_click_attempts.sql intentionally runs supersede before
-- the receiver's per-user rate limit, so a refused retry still revokes the key nobody
-- saw (sign-up review S8, S11). That means a user past five provisions an hour who sends
-- a fresh request_id each time gets a 429 _and_ inserts a row, accumulating up to the 1-day
-- cleanup window.
--
-- Fix: before inserting a new attempt row, count how many distinct client_request_id values
-- the owner already has in the current UTC hour. If that count is at or above the cap (5,
-- matching USER_MAX_REQUESTS in the receiver's rate-limit.ts), skip the insert. The window
-- is date_trunc('hour', now()), matching the receiver's fixed UTC-hour KV bucket (key
-- rl:user:<sub>:<floor(now/3600000)>), so the two checks agree at hour boundaries. A rolling
-- interval would let the SQL count block a request the KV bucket just admitted (e.g. the first
-- request of a new hour whose five predecessor rows are still < 1 hour old). Retries of a click
-- that already has a row always proceed: the row may be needed to revoke an orphaned key.
-- Concurrent new clicks from the same owner are serialized by a second advisory lock (owner
-- key) taken inside the new-click path, after the click lock, so the two locks are always
-- acquired in the same order.

create or replace function public.supersede_api_key_attempts(
  p_owner_sub text,
  p_client_request_id uuid,
  p_attempt_id uuid
) returns setof uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_attempt uuid;
  v_key_id uuid;
  v_click_known bool;
  v_hour_clicks int;
begin
  perform pg_advisory_xact_lock(
    hashtextextended('api_key_click:' || p_owner_sub || ':' || p_client_request_id::text, 0));

  delete from api_key_click_attempts where created_at < now() - interval '1 day';

  -- Remember whether this click already has an attempt row (a retry, not a new click).
  -- Checked before the loop so we see the state before any rows are added this call.
  select exists(
    select 1 from api_key_click_attempts
     where owner_sub = p_owner_sub
       and client_request_id = p_client_request_id
  ) into v_click_known;

  for v_attempt in
    select attempt_id from api_key_click_attempts
     where owner_sub = p_owner_sub
       and client_request_id = p_client_request_id
       and attempt_id <> p_attempt_id
     order by created_at
  loop
    v_key_id := abandon_api_key_request(v_attempt);
    if v_key_id is not null then
      return next v_key_id;
    end if;
  end loop;

  -- For a new click, enforce the hourly cap (5 = USER_MAX_REQUESTS in rate-limit.ts).
  -- Retries of an existing click always insert: the row may be needed to revoke an orphaned key.
  if not v_click_known then
    -- Serialize concurrent new clicks from the same owner after the click lock (consistent
    -- acquisition order prevents deadlock). The count below reads committed rows, so the
    -- caller must not invoke this inside a REPEATABLE READ or SERIALIZABLE transaction.
    perform pg_advisory_xact_lock(
      hashtextextended('api_key_owner:' || p_owner_sub, 0));
    select count(distinct client_request_id) into v_hour_clicks
      from api_key_click_attempts
     where owner_sub = p_owner_sub
       and created_at >= date_trunc('hour', now());
    if v_hour_clicks >= 5 then
      return;
    end if;
  end if;

  insert into api_key_click_attempts (attempt_id, owner_sub, client_request_id)
    values (p_attempt_id, p_owner_sub, p_client_request_id)
    on conflict (attempt_id) do nothing;
  return;
end $$;
