-- Seed rows for the org-judge-keys migration test: the users-tier-derivation seed's growth-org
-- (...0a), free-org (...0b) and enterprise-org (...0c), each holding a judge config in the
-- one-key shape (20261122000000 + 20261216000000) BEFORE the migration runs, so its backfill is
-- exercised on real rows. enterprise-org's key has no preview, as Cloudflare's masked one stored.

\ir ../users-tier-derivation/fixture.sql

insert into public.org_judge_configs (organization_id, provider, model, byok_alias, provider_config_id, key_preview, updated_by) values
  ('00000000-0000-0000-0000-00000000000a', 'anthropic', 'claude-haiku-5-5', 'org-a-anthropic', 'cfg-a-anthropic', 'sk-...a', '00000000-0000-0000-0000-000000000001'),
  ('00000000-0000-0000-0000-00000000000b', 'grok', 'grok-4.6', 'org-b-grok', 'cfg-b-grok', 'xai...b', null),
  ('00000000-0000-0000-0000-00000000000c', 'openai', 'gpt-5.1', 'org-c-openai', 'cfg-c-openai', null, null);
