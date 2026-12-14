#!/usr/bin/env bash
#
# Verify the judge-reader-role migration against a throwaway Postgres cluster.
# Touches nothing remote — no Supabase credentials are read or needed.
#
#   ./run.sh                       # default migration, default port
#   ./run.sh --keep                # leave the cluster up for manual psql
#   ./run.sh --migration path.sql  # test a different migration
#   ./run.sh --port 55555          # if 55443 is taken
#
# Exit 0 = every assertion passed. Any FAIL aborts non-zero (ON_ERROR_STOP).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="$HERE/../../migrations/20261209000000_judge_reader_role.sql"
PORT=55443
RUN_PREFIX=judgereader
# J2e asserts what judge_reader executes in production: after the PUBLIC revoke that followed.
FOLLOWUPS=(
  "$HERE/../../migrations/20261209010000_api_key_access.sql"
  "$HERE/../../migrations/20261209020000_revoke_public_function_execute.sql"
)

# shellcheck source=../_lib/pg-harness.sh
source "$HERE/../_lib/pg-harness.sh" "$@"
