-- Seed for the drop-unused-billing-rpcs migration test: the api-key-access seed. The schema
-- comes from the migrations before it (FROM_MIGRATIONS in run.sh): 20261209020000 creates
-- the six production-only functions and closes them to every role but service_role, where
-- production stood before this migration.

\ir ../api-key-access/fixture.sql
