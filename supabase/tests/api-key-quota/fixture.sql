-- Seed rows for the api-key-quota migration test: the api-key-requests seed. The migration
-- that created create_api_key_for_request, which this one replaces, is part of the schema the
-- harness builds (FROM_MIGRATIONS in run.sh).
\ir ../api-key-requests/fixture.sql
