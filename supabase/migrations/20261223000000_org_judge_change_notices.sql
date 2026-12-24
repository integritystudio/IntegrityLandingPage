-- Tell an org's owners when its judge key or active model changes (env-settings IKR11).
--
--   - org_judge_change_notices: one row per history row and owner, written by a trigger in the
--     change's own transaction, so a change cannot commit without its notices nor leave one behind.
--     Recipients are fixed at the change: removing an owner afterwards does not hide it from them.
--   - claim_judge_change_notices: the api-provisioning-receiver's 5-minute cron calls it. It groups
--     notices by org, actor and recipient, one email each, and stamps the group with a batch_id that
--     a retry keeps, for the email provider's idempotency key.
--   - mark_judge_change_notices_sent: records a delivered batch.
--
-- Safe to re-apply: the table is created if absent, functions replaced, the trigger dropped and added.

create table if not exists public.org_judge_change_notices (
  history_id bigint not null references public.org_judge_config_history(id) on delete cascade,
  recipient uuid not null references public.users(id) on delete cascade,
  batch_id uuid,
  claimed_at timestamptz,
  -- "provider:model" when the batch was first claimed, null for none: a retry says the same thing.
  active_judge text,
  attempts smallint not null default 0,
  sent_at timestamptz,
  primary key (history_id, recipient)
);

create index if not exists org_judge_change_notices_unsent_idx
  on public.org_judge_change_notices (batch_id)
  where sent_at is null;

alter table public.org_judge_change_notices enable row level security;
revoke all on table public.org_judge_change_notices from anon, authenticated, service_role;
grant select on table public.org_judge_change_notices to service_role;

comment on table public.org_judge_change_notices is
  'One notice per owner per judge change. Written by a trigger on org_judge_config_history; claimed and marked sent only through claim_judge_change_notices and mark_judge_change_notices_sent.';

create or replace function public.org_judge_config_history_add_notices()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.org_judge_change_notices (history_id, recipient)
  select new.id, m.user_id
  from public.organization_memberships m
  where m.organization_id = new.organization_id
    and m.role = 'owner'
    and m.status = 'active';
  return null;
end
$$;

revoke all on function public.org_judge_config_history_add_notices() from public, anon, authenticated;

drop trigger if exists org_judge_config_history_add_notices on public.org_judge_config_history;
create trigger org_judge_config_history_add_notices
  after insert on public.org_judge_config_history
  for each row execute function public.org_judge_config_history_add_notices();

-- Returns one row per change of each claimed batch, oldest change first. `is_last_attempt` tells the
-- sender that a failure now is final. Addresses are read here, never copied into the table.
create or replace function public.claim_judge_change_notices(p_max_batches int)
returns table (
  batch_id uuid,
  is_last_attempt boolean,
  organization_id uuid,
  organization_name text,
  recipient_email text,
  actor_email text,
  active_judge text,
  action text,
  provider text,
  model text,
  changed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  -- A key and a model saved together are two changes; the wait puts them in one email.
  settle constant interval := interval '1 minute';
  -- A run that died before marking its batch sent holds it no longer than this. Keep it longer than the
  -- sender's longest run (its batches per run, two calls each, at the upstream timeout), or two runs send one batch.
  claim_lapse constant interval := interval '10 minutes';
  max_attempts constant smallint := 5;
begin
  -- Two overlapping runs would otherwise split a group between them.
  perform pg_advisory_xact_lock(hashtextextended('claim_judge_change_notices', 0));

  with due as (
    select array_agg(n.history_id) as history_ids, n.recipient, gen_random_uuid() as new_batch
    from public.org_judge_change_notices n
    join public.org_judge_config_history h on h.id = n.history_id
    where n.batch_id is null
      and n.sent_at is null
    group by h.organization_id, h.actor, n.recipient
    having min(h.changed_at) <= now() - settle
  )
  update public.org_judge_change_notices n
  set batch_id = due.new_batch
  from due
  where n.recipient = due.recipient
    and n.history_id = any(due.history_ids);

  return query
  with claimable as materialized (
    select n.batch_id as id
    from public.org_judge_change_notices n
    where n.batch_id is not null
      and n.sent_at is null
      and n.attempts < max_attempts
      and (n.claimed_at is null or n.claimed_at < now() - claim_lapse)
    group by n.batch_id
    order by min(n.history_id)
    limit p_max_batches
  ), claimed as (
    update public.org_judge_change_notices n
    set claimed_at = now(),
        attempts = n.attempts + 1,
        active_judge = case when n.attempts > 0 then n.active_judge else (
          select c.provider || ':' || c.model
          from public.org_judge_config_history h
          join public.org_judge_configs c on c.organization_id = h.organization_id
          where h.id = n.history_id
        ) end
    from claimable
    where n.batch_id = claimable.id
      and n.sent_at is null
    returning n.batch_id, n.history_id, n.recipient, n.active_judge, n.attempts
  )
  select c.batch_id, c.attempts >= max_attempts, h.organization_id, o.name, r.email::text, a.email::text,
    c.active_judge, h.action, h.provider, h.model, h.changed_at
  from claimed c
  join public.org_judge_config_history h on h.id = c.history_id
  join public.organizations o on o.id = h.organization_id
  join public.users r on r.id = c.recipient
  left join public.users a on a.id = h.actor
  order by c.batch_id, h.id;
end
$$;

revoke all on function public.claim_judge_change_notices(int) from public, anon, authenticated;
grant execute on function public.claim_judge_change_notices(int) to service_role;

create or replace function public.mark_judge_change_notices_sent(p_batch_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.org_judge_change_notices
  set sent_at = now()
  where batch_id = p_batch_id
    and sent_at is null
$$;

revoke all on function public.mark_judge_change_notices_sent(uuid) from public, anon, authenticated;
grant execute on function public.mark_judge_change_notices_sent(uuid) to service_role;
