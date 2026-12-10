-- Fixture for the api-key-click-attempts migration test: the api-key-quota fixture (the
-- api-key-requests one plus the migration that made create_api_key_for_request and
-- abandon_api_key_request), then the quota migration, so creates run as production's do.
\ir ../api-key-quota/fixture.sql
\ir ../../migrations/20261122010000_api_key_quota_in_create.sql
