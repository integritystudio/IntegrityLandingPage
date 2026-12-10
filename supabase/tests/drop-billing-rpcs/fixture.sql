-- Fixture for the drop-unused-billing-rpcs migration test.
--
-- Starts where production stood before it: the revoke-public-execute fixture with its
-- migration applied, so all six production-only functions exist, closed to every role but
-- service_role.

\ir ../revoke-public-execute/fixture.sql
\ir ../../migrations/20261209020000_revoke_public_function_execute.sql
