#!/usr/bin/env bash
#
# Verify the org-judge-keys migrations (expand, then contract) against a throwaway Postgres cluster.
# Touches nothing remote — no Supabase credentials are read or needed.
#
#   ./run.sh                       # default migration, default port
#   ./run.sh --keep                # leave the cluster up for manual psql
#   ./run.sh --migration path.sql  # test a different expand migration
#   ./run.sh --port 55555          # if 55450 is taken
#
# Exit 0 = every assertion passed. Any FAIL aborts non-zero (ON_ERROR_STOP).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="$HERE/../../migrations/20261217000000_org_judge_keys.sql"
PORT=55450
RUN_PREFIX=orgjudgekeys
# verify.sql asserts the expand step's state first, then applies the contract step
# (20261217010000) itself, so the window between the two is tested as well as the end state.

# shellcheck source=../_lib/pg-harness.sh
source "$HERE/../_lib/pg-harness.sh" "$@"
