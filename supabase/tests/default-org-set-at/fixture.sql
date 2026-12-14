-- Seed rows for the default-org-set-at migration test: the CR50 suite's seed and its
-- `membership_writer` role. The schema, the CR50 trigger that sets most defaults included,
-- comes from the migrations before it (pg-harness.sh). Seed rows exist before
-- the migration under test runs, as production's do.

\ir ../default-org-from-membership/fixture.sql
