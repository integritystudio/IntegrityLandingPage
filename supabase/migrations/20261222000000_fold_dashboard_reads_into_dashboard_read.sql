-- `dashboard.read` covers every data route of the observability dashboard, so the five separate
-- read permissions are retired (owner decision 2026-12-22). Removes them from every role, and
-- gives `dashboard.read` to a role that held one of them without it.
--
-- Applied to dev 2026-12-22; NOT YET APPLIED to production. The dashboard shows these strings and enforces none of them:
-- its permissions come from organization_memberships.role. Order against its deploy is free.
-- Idempotent: a role listing none of the five is left alone.

begin;

update public.roles r
set permissions = (
  select jsonb_agg(p.value order by p.first_seen)
  from (
    select value, min(ord) as first_seen
    from jsonb_array_elements('["dashboard.read"]'::jsonb || r.permissions) with ordinality as e(value, ord)
    where value #>> '{}' not in (
      'dashboard.traces.read', 'dashboard.sessions.read', 'dashboard.agents.read',
      'dashboard.pipeline.read', 'dashboard.compliance.read'
    )
    group by value
  ) p
)
where r.permissions ?| array[
  'dashboard.traces.read', 'dashboard.sessions.read', 'dashboard.agents.read',
  'dashboard.pipeline.read', 'dashboard.compliance.read'
];

commit;
