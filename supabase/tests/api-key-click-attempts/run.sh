#!/usr/bin/env bash
#
# Verify the api-key-click-attempts migration against a throwaway Postgres cluster.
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
MIGRATION="$HERE/../../migrations/20261210000000_api_key_click_attempts.sql"
PORT=55443
RUN_PREFIX=apikeyclicks
FOLLOWUPS=("$HERE/../../migrations/20261223000000_cap_click_attempt_rows.sql")

# shellcheck source=../_lib/pg-harness.sh
source "$HERE/../_lib/pg-harness.sh" "$@"

# Two-session checks. The open transaction sleeps long enough for the second session to
# start and block.
HOLD_SECONDS=2
START_DELAY_SECONDS=0.5
USER_ID=00000000-0000-0000-0000-000000000001
ORG_ID=00000000-0000-0000-0000-00000000000a
OWNER='auth0|race'

as_service() { psql_run -qAt -c "set role service_role; $1"; }

# C9 a retry that arrives while the earlier attempt's create is uncommitted waits for it
# and returns the key it commits. This is the case the KV record could not cover.
CLICK9=30000000-0000-0000-0000-000000000009
A9=31000000-0000-0000-0000-000000000091
B9=31000000-0000-0000-0000-000000000092
as_service "select count(*) from supersede_api_key_attempts('$OWNER', '$CLICK9', '$A9');" >/dev/null
psql_run -q -o /dev/null <<SQL &
begin;
set role service_role;
select create_api_key_for_request('$A9', '$USER_ID', '$ORG_ID', 'dddd0009', 'hash-c9', 'c9', 'starter');
select pg_sleep($HOLD_SECONDS);
commit;
SQL
CREATE_PID=$!
sleep "$START_DELAY_SECONDS"
RETURNED="$(as_service "select k from supersede_api_key_attempts('$OWNER', '$CLICK9', '$B9') k;")"
wait "$CREATE_PID"
CREATED="$(psql_run -qAt -c "select id from api_keys where hash = 'hash-c9';")"
if [[ -n "$CREATED" && "$RETURNED" == "$CREATED" ]]; then
  echo "PASS C9 a retry during an open create waited and returned its key ($CREATED)"
else
  echo "FAIL C9 the retry returned '${RETURNED}', the create committed '${CREATED}'" >&2
  exit 1
fi

# C10 two overlapping retries of one click queue on the click's lock: the second sees the
# first's attempt and abandons it, so of the two only the second can mint.
CLICK10=30000000-0000-0000-0000-000000000010
B10=31000000-0000-0000-0000-000000000101
C10=31000000-0000-0000-0000-000000000102
psql_run -q -o /dev/null <<SQL &
begin;
set role service_role;
select count(*) from supersede_api_key_attempts('$OWNER', '$CLICK10', '$B10');
select pg_sleep($HOLD_SECONDS);
commit;
SQL
FIRST_PID=$!
sleep "$START_DELAY_SECONDS"
as_service "select count(*) from supersede_api_key_attempts('$OWNER', '$CLICK10', '$C10');" >/dev/null
wait "$FIRST_PID"
B_ABANDONED="$(psql_run -qAt -c "select (abandoned_at is not null)::text from api_key_requests where request_id = '$B10';")"
C_ROW="$(psql_run -qAt -c "select count(*) from api_key_requests where request_id = '$C10';")"
if [[ "$B_ABANDONED" == "true" && "$C_ROW" == "0" ]]; then
  echo "PASS C10 the second of two overlapping retries waited and abandoned the first"
else
  echo "FAIL C10 first abandoned='${B_ABANDONED}', second has ${C_ROW} request rows" >&2
  exit 1
fi
