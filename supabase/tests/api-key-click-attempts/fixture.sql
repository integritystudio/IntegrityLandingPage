-- Seed rows for the api-key-click-attempts migration test: the api-key-requests seed. The
-- quota migration, so creates run as production's do, is part of the schema the harness
-- builds (FROM_MIGRATIONS in run.sh).
\ir ../api-key-requests/fixture.sql
