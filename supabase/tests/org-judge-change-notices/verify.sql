\set ON_ERROR_STOP on

-- Assertions for 20261223000000_org_judge_change_notices.sql. Run via ./run.sh.

create or replace function public.assert_role(expected text) returns void
language plpgsql as $$
begin
  if current_user <> expected then
    raise exception 'HARNESS BROKEN: current_user=% expected=%', current_user, expected;
  end if;
end $$;

create or replace function public.assert_eq(label text, actual text, expected text) returns void
language plpgsql as $$
begin
  if actual is distinct from expected then
    raise exception 'FAIL %: got % expected %', label, coalesce(actual, 'NULL'), coalesce(expected, 'NULL');
  end if;
  raise notice 'PASS %', label;
end $$;

create or replace function public.assert_refused(label text, stmt text, code text) returns void
language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL %: accepted', label;
exception when others then
  if sqlstate <> code then
    raise exception 'FAIL %: refused with % (%), expected %', label, sqlstate, sqlerrm, code;
  end if;
  raise notice 'PASS %', label;
end $$;

grant execute on function public.assert_role(text), public.assert_eq(text, text, text), public.assert_refused(text, text, text)
  to anon, authenticated, service_role;

-- What PostgREST sets for a request carrying `x-judge-actor`.
create or replace function public.as_actor(actor text) returns void
language sql as $$
  select set_config('request.headers', json_build_object('x-judge-actor', actor)::text, true)
$$;

-- Moves every change, and every claim, back in time.
create or replace function public.age_changes(by_interval interval) returns void
language sql as $$
  update public.org_judge_config_history set changed_at = changed_at - by_interval;
$$;
create or replace function public.age_claims(by_interval interval) returns void
language sql as $$
  update public.org_judge_change_notices set claimed_at = claimed_at - by_interval;
$$;

-- One claim, kept so that several assertions can read it.
create temporary table claimed as select 'none'::text as run, c.* from public.claim_judge_change_notices(0) c;
create or replace function public.claim_as(run_name text, max_batches int default 50) returns void
language sql as $$
  insert into claimed select run_name, c.* from public.claim_judge_change_notices(max_batches) c;
$$;

-- One line per batch of a run, by recipient: recipient<actor[changes]judge.
create or replace function public.run_of(run_name text) returns text
language sql as $$
  select coalesce(string_agg(line, ' | ' order by line), 'none') from (
    select concat(recipient_email, '<', coalesce(actor_email, '-'), '[', string_agg(action, ',' order by changed_at, action), ']', coalesce(active_judge, '-')) as line
    from claimed where run = run_name
    group by batch_id, recipient_email, actor_email, active_judge
  ) lines
$$;

\set org_a '''00000000-0000-0000-0000-00000000000a'''
\set user_1 '''00000000-0000-0000-0000-000000000001'''
\set user_4 '''00000000-0000-0000-0000-000000000004'''

-- N1 history from before the migration makes no notice
select assert_eq('N1a the seed left history', (select (count(*) > 0)::text from public.org_judge_config_history), 'true');
select assert_eq('N1b and no notice', (select count(*)::text from public.org_judge_change_notices), '0');

-- N2 a rolled-back change leaves no notice
begin;
insert into public.org_judge_configs (organization_id, provider, model, updated_by) values (:org_a, 'anthropic', 'claude-haiku-5-5', :user_1);
select assert_eq('N2a a change adds its notices in the same transaction', (select count(*)::text from public.org_judge_change_notices), '2');
rollback;
select assert_eq('N2b a rolled-back change leaves none', (select count(*)::text from public.org_judge_change_notices), '0');

-- N3 every active owner is told, whoever made the change; a suspended owner and an admin are not
begin;
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, updated_by) values (:org_a, 'openai', 'org-a-openai-1', 'cfg-a-openai-1', :user_1);
insert into public.org_judge_configs (organization_id, provider, model, updated_by) values (:org_a, 'openai', 'gpt-5.1', :user_1);
commit;
select assert_eq('N3 each active owner has a notice per change',
  (select string_agg(right(recipient::text, 1), ',' order by history_id, recipient) from public.org_judge_change_notices), '1,4,1,4');

-- N4 a change under a minute old waits
select claim_as('early');
select assert_eq('N4 a fresh change is not claimed', run_of('early'), 'none');

-- N5 a key and a model saved together share one email per owner; the limit counts batches, not rows
select age_changes('2 minutes');
begin;
select claim_as('limited', 1);
select assert_eq('N5a the limit is one batch, whole', (select count(distinct batch_id)::text || ':' || count(*)::text from claimed where run = 'limited'), '1:2');
rollback;
select claim_as('first');
select assert_eq('N5b one batch per owner, both changes in it', run_of('first'),
  'stale@test<stale@test[key_stored,model_set]openai:gpt-5.1 | teammate@test<stale@test[key_stored,model_set]openai:gpt-5.1');
select assert_eq('N5c the first attempt is not the last', (select bool_or(is_last_attempt)::text from claimed where run = 'first'), 'false');

-- N6 a claim holds, then lapses; the retry keeps its batch and its words though the judge has changed since
select claim_as('held');
select assert_eq('N6a a claimed batch is not claimed again', run_of('held'), 'none');
begin;
select as_actor('00000000-0000-0000-0000-000000000004');
delete from public.org_judge_configs where organization_id = :org_a;
commit;
select age_claims('11 minutes');
select claim_as('retry');
select assert_eq('N6b the retry says the same thing', run_of('retry'), run_of('first'));
select assert_eq('N6c under the same batch ids',
  (select string_agg(distinct batch_id::text, ',') from claimed where run = 'retry'), (select string_agg(distinct batch_id::text, ',') from claimed where run = 'first'));

-- N7 a batch marked sent is finished
select mark_judge_change_notices_sent(batch_id) from (select distinct batch_id from claimed where run = 'first') b;
select age_claims('11 minutes');
select age_changes('2 minutes');
select claim_as('after sent');
select assert_eq('N7 only the later change is left', run_of('after sent'),
  'stale@test<teammate@test[model_cleared]- | teammate@test<teammate@test[model_cleared]-');
select mark_judge_change_notices_sent(batch_id) from (select distinct batch_id from claimed where run = 'after sent') b;

-- N8 an active judge of none stays none on a retry; two people's changes are two emails; a hand edit has no name
begin;
select as_actor('00000000-0000-0000-0000-000000000001');
delete from public.org_judge_keys where organization_id = :org_a and provider = 'openai';
commit;
begin;
delete from public.org_judge_keys where organization_id = :org_a and provider = 'anthropic';
commit;
select age_changes('2 minutes');
select claim_as('two actors');
select assert_eq('N8a one email per person who made changes', run_of('two actors'),
  'stale@test<-[key_removed]- | stale@test<stale@test[key_removed]- | teammate@test<-[key_removed]- | teammate@test<stale@test[key_removed]-');
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, updated_by) values (:org_a, 'openai', 'org-a-openai-2', 'cfg-a-openai-2', :user_1);
insert into public.org_judge_configs (organization_id, provider, model, updated_by) values (:org_a, 'openai', 'gpt-5.1', :user_1);
select age_claims('11 minutes');
select claim_as('two actors again');
select assert_eq('N8b a retry still says no judge was active', run_of('two actors again'), run_of('two actors'));

-- N9 an owner removed after the change is still told
update public.organization_memberships set status = 'suspended' where organization_id = :org_a and user_id = :user_4;
select age_changes('2 minutes');
select claim_as('owner removed');
select assert_eq('N9 the removed owner gets the notice of the change', run_of('owner removed'),
  'stale@test<stale@test[key_stored,model_set]openai:gpt-5.1 | teammate@test<stale@test[key_stored,model_set]openai:gpt-5.1');

-- N10 five attempts, the fifth marked last, then none
select mark_judge_change_notices_sent(batch_id) from (select distinct batch_id from claimed where run <> 'owner removed') b;
select age_claims('11 minutes'), claim_as('attempt 2');
select age_claims('11 minutes'), claim_as('attempt 3');
select age_claims('11 minutes'), claim_as('attempt 4');
select age_claims('11 minutes'), claim_as('attempt 5');
select age_claims('11 minutes'), claim_as('attempt 6');
select assert_eq('N10a the fifth attempt says it is the last',
  (select string_agg(distinct run || '=' || is_last_attempt::text, ' ' order by run || '=' || is_last_attempt::text) from claimed where run like 'attempt%'),
  'attempt 2=false attempt 3=false attempt 4=false attempt 5=true');
select assert_eq('N10b there is no sixth', run_of('attempt 6'), 'none');

-- N11 the service role claims, marks and reads, and writes no row itself; client roles do nothing
begin;
set local role service_role;
select assert_role('service_role');
select assert_eq('N11a the service role may claim', (select count(*)::text from public.claim_judge_change_notices(1)), '0');
select mark_judge_change_notices_sent('00000000-0000-0000-0000-000000000000');
select assert_eq('N11b the service role reads notices', (select (count(*) > 0)::text from public.org_judge_change_notices), 'true');
select assert_refused('N11c the service role cannot edit a notice', 'update public.org_judge_change_notices set sent_at = now()', '42501');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_refused('N11d authenticated reads no notice', 'select * from public.org_judge_change_notices', '42501');
select assert_refused('N11e authenticated cannot claim', 'select * from public.claim_judge_change_notices(1)', '42501');
select assert_refused('N11f authenticated cannot mark sent', 'select public.mark_judge_change_notices_sent(null)', '42501');
rollback;

begin;
set local role anon;
select assert_role('anon');
select assert_refused('N11g anon cannot claim', 'select * from public.claim_judge_change_notices(1)', '42501');
rollback;

-- N12 deleting an org takes its notices with it, and re-applying keeps the rest
create temporary table notices_before as select count(*) as n from public.org_judge_change_notices;
\ir ../../migrations/20261223000000_org_judge_change_notices.sql
select assert_eq('N12a re-applying keeps every row', (select count(*)::text from public.org_judge_change_notices), (select n::text from notices_before));
update public.users set default_organization_id = null where default_organization_id = :org_a;
delete from public.organizations where id = :org_a;
select assert_eq('N12b a deleted org leaves no notice', (select count(*)::text from public.org_judge_change_notices), '0');
