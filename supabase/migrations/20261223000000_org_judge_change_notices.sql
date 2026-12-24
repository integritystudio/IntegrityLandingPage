-- Notify org owners when their judge key or active model changes (IKR11, 2026-12-23).
-- One pending notice is created for each active owner when a history row is inserted;
-- the api-provisioning-receiver's 5-minute cron claims and emails them.
--
-- A notice at least 1 minute old lets a key-and-model save share one email.
-- A claimed-but-unsent notice is re-claimable after 30 minutes, so a send failure
-- retries without a manual release step.
--
-- Safe to re-apply: table created if absent, functions replaced, trigger dropped and added.

create table if not exists public.org_judge_change_notices (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_id uuid not null references public.users(id) on delete cascade,
  history_id bigint not null references public.org_judge_config_history(id) on delete cascade,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  -- "provider:model" from org_judge_configs at first claim time, or null when no active
  -- judge is configured. Preserved on retry so a re-send says the same thing.
  active_judge text,
  sent_at timestamptz
);

-- Covers both unclaimed (claimed_at IS NULL) and stale claimed (not yet sent) rows.
create index if not exists org_judge_change_notices_pending_idx
  on public.org_judge_change_notices (organization_id, created_at)
  where sent_at is null;

alter table public.org_judge_change_notices enable row level security;
revoke all on table public.org_judge_change_notices from anon, authenticated;
grant select, insert, update on table public.org_judge_change_notices to service_role;

comment on table public.org_judge_change_notices is
  'One pending notice per owner per judge-config change. Created by trigger on org_judge_config_history; claimed and sent by the receiver''s cron. See IKR11.';

-- Trigger function: insert one pending notice for each active owner when a history row appears.
-- Runs in the same statement so a rolled-back change leaves no orphaned notices.
create or replace function public.org_judge_config_history_add_notices()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.org_judge_change_notices (organization_id, owner_id, history_id)
  select new.organization_id, m.user_id, new.id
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

-- claim_judge_change_notices: marks up to p_batch_size claimable notices, snapshots the
-- active judge (preserved on retry), and returns them joined with their history rows and org names.
-- Claimable = never claimed and at least 1 minute old, OR claimed but not sent for 30+ minutes.
create or replace function public.claim_judge_change_notices(p_batch_size int default 50)
returns table (
  notice_id bigint,
  organization_id uuid,
  owner_id uuid,
  history_id bigint,
  active_judge text,
  action text,
  provider text,
  model text,
  actor uuid,
  changed_at timestamptz,
  org_name text
)
language sql
security definer
set search_path = ''
as $$
  with claimed as (
    update public.org_judge_change_notices n
    set
      claimed_at = now(),
      active_judge = coalesce(n.active_judge, (
        select c.provider || ':' || c.model
        from public.org_judge_configs c
        where c.organization_id = n.organization_id
        limit 1
      ))
    where n.id in (
      select id from public.org_judge_change_notices
      where sent_at is null
        and (
          (claimed_at is null and created_at < now() - interval '1 minute')
          or (claimed_at is not null and claimed_at < now() - interval '30 minutes')
        )
      order by created_at
      for update skip locked
      limit p_batch_size
    )
    returning n.id, n.organization_id, n.owner_id, n.history_id, n.active_judge
  )
  select
    c.id              as notice_id,
    c.organization_id as organization_id,
    c.owner_id        as owner_id,
    c.history_id      as history_id,
    c.active_judge    as active_judge,
    h.action          as action,
    h.provider        as provider,
    h.model           as model,
    h.actor           as actor,
    h.changed_at      as changed_at,
    o.name            as org_name
  from claimed c
  join public.org_judge_config_history h on h.id = c.history_id
  left join public.organizations o on o.id = c.organization_id
$$;

revoke all on function public.claim_judge_change_notices(int) from public, anon, authenticated;
grant execute on function public.claim_judge_change_notices(int) to service_role;

-- mark_judge_change_notices_sent: records successful delivery for a set of notice ids.
create or replace function public.mark_judge_change_notices_sent(p_ids bigint[])
returns void
language sql
security definer
set search_path = ''
as $$
  update public.org_judge_change_notices
  set sent_at = now()
  where id = any(p_ids)
    and claimed_at is not null
    and sent_at is null
$$;

revoke all on function public.mark_judge_change_notices_sent(bigint[]) from public, anon, authenticated;
grant execute on function public.mark_judge_change_notices_sent(bigint[]) to service_role;
