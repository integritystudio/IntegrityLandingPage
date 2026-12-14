#!/usr/bin/env bash
#
# Verify the key-binding-policy migration against a throwaway Postgres cluster. Touches
# nothing remote — no Supabase credentials are read or needed.
#
#   ./run.sh                       # default migration, default port
#   ./run.sh --keep                # leave the cluster up for manual psql
#   ./run.sh --migration path.sql  # test a different migration
#   ./run.sh --port 55555          # if 55448 is taken
#
# Exit 0 = every assertion passed. Any FAIL aborts non-zero (ON_ERROR_STOP).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="$HERE/../../migrations/20261214000000_key_binding_policy_change.sql"
PORT=55448
RUN_PREFIX=keybindingpolicy

# shellcheck source=../_lib/pg-harness.sh
source "$HERE/../_lib/pg-harness.sh" "$@"

# K5 a share racing a switch to one-to-one: the share holds its transaction open with the
# org row share-locked; the switch waits for it, then sees the shared key and refuses.
# Without the lock the switch would read one binding per key and commit under the share.
HOLD_SECONDS=2
START_DELAY_SECONDS=0.5
OWNER_ID=00000000-0000-0000-0000-000000000003
ORG_ID=00000000-0000-0000-0000-00000000000b
KEY_ID=10000000-0000-0000-0000-000000000006
FIRST_DIGEST="$(printf 'e%.0s' {1..64})"
SECOND_DIGEST="$(printf 'f%.0s' {1..64})"

as_service() { psql_run -qAt -c "set role service_role; $1"; }

as_service "select bind_provider_account('$OWNER_ID', '$KEY_ID', '$FIRST_DIGEST');" >/dev/null
psql_run -q -o /dev/null <<SQL &
begin;
set role service_role;
select bind_provider_account('$OWNER_ID', '$KEY_ID', '$SECOND_DIGEST');
select pg_sleep($HOLD_SECONDS);
commit;
SQL
SHARE_PID=$!
sleep "$START_DELAY_SECONDS"
set +e
SWITCH_OUTPUT="$(as_service "select set_key_binding_policy('$OWNER_ID', '$ORG_ID', 'one-to-one');" 2>&1)"
SWITCH_STATUS=$?
set -e
wait "$SHARE_PID"
POLICY="$(psql_run -qAt -c "select key_binding_policy from organizations where id = '$ORG_ID';")"
if [[ $SWITCH_STATUS -ne 0 && "$SWITCH_OUTPUT" == *key_binding_policy_key_shared* && "$POLICY" == "many-to-one" ]]; then
  echo "PASS K5 a switch to one-to-one racing a share waited, raised key_binding_policy_key_shared and changed nothing"
else
  echo "FAIL K5 switch exit ${SWITCH_STATUS}, output '${SWITCH_OUTPUT}', policy ${POLICY}" >&2
  exit 1
fi
