#!/usr/bin/env bash
#
# Verify 20261221020000_org_judge_config_history.sql against a throwaway Postgres cluster.
# Touches nothing remote — no Supabase credentials are read or needed.
#
#   ./run.sh                       # default migration, default port
#   ./run.sh --keep                # leave the cluster up for manual psql
#   ./run.sh --migration path.sql  # test a different migration
#   ./run.sh --port 55555          # if 55471 is taken
#
# Exit 0 = every assertion passed. Any FAIL aborts non-zero (ON_ERROR_STOP).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="$HERE/../../migrations/20261221020000_org_judge_config_history.sql"
FOLLOWUPS=("$HERE/../../migrations/20261221030000_org_judge_key_rejections.sql")
PORT=55471
RUN_PREFIX=orgjudgeconfighistory

# shellcheck source=../_lib/pg-harness.sh
source "$HERE/../_lib/pg-harness.sh" "$@"
