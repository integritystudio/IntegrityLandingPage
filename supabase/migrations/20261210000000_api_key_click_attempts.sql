-- One live key per click: record each provision attempt under the click that made it, and
-- abandon a click's earlier attempts in the same transaction that records the next one.
--
-- Sign-up review S8 (observability-toolkit docs/reviews/signup-flow-review-2026-12-09.md).
-- The browser gives up on a slow provision and retries while the receiver finishes, so the
-- earlier attempt mints a key nobody saw. The client sends one request id per click and
-- repeats it on each retry; the receiver gives every attempt its own id (the requestId
-- api-keys-create claims in api_key_requests). This table ties the two together.
--
-- The receiver first kept that tie in Workers KV. KV is eventually consistent between
-- locations for up to about a minute and has no compare-and-set, so a retry served
-- elsewhere, or two overlapping retries, could read no earlier attempt and leave its key
-- live. Here the read, the abandon and the write are one transaction under a per-click
-- advisory lock:
--
--   - two retries of one click queue on the lock, and the second sees the first's attempt;
--   - an earlier attempt whose create is still in flight is waited for, because
--     abandon_api_key_request claims the same api_key_requests primary key: its key comes
--     back if the create commits, and the create fails if it has not started;
--   - every earlier attempt of the click is abandoned on every call, so the function
--     returns the same keys again until the caller has revoked them. Revoking is the
--     caller's job (api-keys-revoke also deletes the KV record) and is idempotent, so a
--     revoke that failed is retried by the click's next attempt.
--
-- The owner is the Auth0 `sub` the receiver verified at /userinfo, so one user's request
-- id cannot reach another's attempts. Rows are only needed while a click may be retried;
-- each call drops those older than a day.
--
-- Deploy order: apply this migration -> deploy the receiver. A receiver deployed first
-- gets 404 from the RPC, provisions without the protection and reports it
-- (`provision.attempt_store_missing`).
--
-- Hosted default privileges grant EXECUTE on every new function in public, and every
-- table privilege, to anon and authenticated (20261007010000), so both are revoked from
-- those roles explicitly, not only from PUBLIC.

create table public.api_key_click_attempts (
  attempt_id uuid primary key,
  owner_sub text not null,
  client_request_id uuid not null,
  created_at timestamptz not null default now()
);

create index api_key_click_attempts_click_idx
  on public.api_key_click_attempts (owner_sub, client_request_id);
create index api_key_click_attempts_created_at_idx
  on public.api_key_click_attempts (created_at);

alter table public.api_key_click_attempts enable row level security;
revoke all on table public.api_key_click_attempts from anon, authenticated;
grant select, insert, delete on table public.api_key_click_attempts to service_role;

-- Abandon every earlier attempt of the click, record p_attempt_id as its newest, and
-- return the id of each key those attempts minted (none on a click's first attempt).
create function public.supersede_api_key_attempts(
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
begin
  perform pg_advisory_xact_lock(
    hashtextextended('api_key_click:' || p_owner_sub || ':' || p_client_request_id::text, 0));

  delete from api_key_click_attempts where created_at < now() - interval '1 day';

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

  insert into api_key_click_attempts (attempt_id, owner_sub, client_request_id)
    values (p_attempt_id, p_owner_sub, p_client_request_id)
    on conflict (attempt_id) do nothing;
  return;
end $$;

revoke execute on function public.supersede_api_key_attempts(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.supersede_api_key_attempts(text, uuid, uuid) to service_role;
