#!/usr/bin/env bash
#
# Verify the provider-accounts migration against a throwaway Postgres cluster. Touches
# nothing remote — no Supabase credentials are read or needed.
#
#   ./run.sh                       # default migration, default port
#   ./run.sh --keep                # leave the cluster up for manual psql
#   ./run.sh --migration path.sql  # test a different migration
#   ./run.sh --port 55555          # if 55447 is taken
#
# Exit 0 = every assertion passed. Any FAIL aborts non-zero (ON_ERROR_STOP).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="$HERE/../../migrations/20261213000000_provider_accounts.sql"
PORT=55447
RUN_PREFIX=provideraccounts
FROM_MIGRATIONS=1

# shellcheck source=../_lib/pg-harness.sh
source "$HERE/../_lib/pg-harness.sh" "$@"

# P13 two concurrent binds of different digests to one one-to-one key: the second waits
# on the key row lock, then sees the first's committed row and raises. Without the lock
# both would read no row on the key and both bind.
HOLD_SECONDS=2
START_DELAY_SECONDS=0.5
USER_ID=00000000-0000-0000-0000-000000000001
KEY_ID=10000000-0000-0000-0000-000000000002
FIRST_DIGEST="$(printf 'e%.0s' {1..64})"
SECOND_DIGEST="$(printf 'f%.0s' {1..64})"

as_service() { psql_run -qAt -c "set role service_role; $1"; }

psql_run -q -o /dev/null <<SQL &
begin;
set role service_role;
select bind_provider_account('$USER_ID', '$KEY_ID', '$FIRST_DIGEST');
select pg_sleep($HOLD_SECONDS);
commit;
SQL
FIRST_PID=$!
sleep "$START_DELAY_SECONDS"
set +e
SECOND_OUTPUT="$(as_service "select bind_provider_account('$USER_ID', '$KEY_ID', '$SECOND_DIGEST');" 2>&1)"
SECOND_STATUS=$?
set -e
wait "$FIRST_PID"
ACTIVE_ROWS="$(psql_run -qAt -c "select count(*) from provider_accounts where api_key_id = '$KEY_ID' and revoked_at is null;")"
if [[ $SECOND_STATUS -ne 0 && "$SECOND_OUTPUT" == *provider_account_key_already_bound* && "$ACTIVE_ROWS" == "1" ]]; then
  echo "PASS P13 a concurrent second bind to a one-to-one key waited, raised provider_account_key_already_bound and bound nothing"
else
  echo "FAIL P13 second bind exit ${SECOND_STATUS}, output '${SECOND_OUTPUT}', active rows ${ACTIVE_ROWS}" >&2
  exit 1
fi
