-- Removes the `billing_admin` membership role (owner decision 2026-12-22). Checkout and the
-- billing portal are the owner's alone (api-gateway); an `admin` gains only the read of the
-- org's billing event log below. Nobody held the role in either project that day, and if
-- anyone does when this runs, adding the constraint fails and the whole change rolls back:
-- choose that person's new role by hand.
--
-- Applied to dev 2026-12-22; NOT YET APPLIED to production. Deploy api-gateway and the dashboard in either order around it.

begin;

alter table public.organization_memberships
  drop constraint if exists organization_memberships_role_check;
alter table public.organization_memberships
  add constraint organization_memberships_role_check
  check (role in ('owner', 'admin', 'member', 'viewer'));

drop policy if exists billing_event_log_read_billing_admin on public.billing_event_log;
drop policy if exists billing_event_log_read_admin on public.billing_event_log;
create policy billing_event_log_read_admin on public.billing_event_log
  for select to authenticated
  using (organization_id in (select public.current_user_org_ids(array['owner', 'admin'])));

commit;
