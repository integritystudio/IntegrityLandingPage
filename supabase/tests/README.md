# Supabase migration tests

Assertion harnesses that run a migration against a **throwaway local Postgres
cluster**. No Supabase credentials are read, nothing remote is contacted, and
nothing is written to any hosted database.

Each suite builds a cluster in `mktemp -d`, builds production's schema from
`supabase/migrations` (`_lib/supabase-platform.sql`, standing in for what a hosted
Supabase project starts with: the API roles, the `auth`, `extensions` and `vault`
schemas, the hosted `auth.*` bodies and default privileges; then every migration
that sorts before the one under test), loads `fixture.sql` (seed rows only), applies
the migration and any `FOLLOWUPS`, runs assertions, and tears the cluster down. A
schema change in any migration therefore reaches every suite; nothing is copied.

Seeds must satisfy production's constraints: an org with a billing status needs a
Stripe customer, `users.auth0_id` and `api_keys.prefix` are required, `usage_events`
needs a route, request id and source, and `quota_version` starts at 1. A caller signs
in with `set_config('request.jwt.claims', '{"sub": …}', true)`, as PostgREST does.
Objects only production holds, never created by a migration (`handle_new_user`, three of
the billing and Vault functions), are created in the seed.

## Running

```bash
./organization-hierarchy/run.sh              # exit 0 = all assertions passed
./organization-hierarchy/run.sh --keep       # leave cluster up for manual psql
./organization-hierarchy/run.sh --port 55555 # if the default port is taken
./organization-hierarchy/run.sh --migration path/to/other.sql
```

Requires Postgres binaries. On this machine they are keg-only Homebrew:
`/opt/homebrew/opt/postgresql@15/bin` (auto-detected; override with `PGBIN`).
`brew install postgresql@15` if missing. There is no Docker dependency.

CI (`.github/workflows/supabase-sql-tests.yml`) runs every `*/run.sh` it finds on the
Postgres major that production runs, read from `supabase/config.toml`'s `major_version`
(17 as of 2026-09-28), so a pass there is the one that counts.

## Why a local cluster and not the linked project

Not for lack of access: prd is reachable (the CLI's login-role path and the
Management API `/database/query` endpoint both work; see
the Supabase section of [CLAUDE.md](../../CLAUDE.md)).
A local cluster lets assertions create and roll back adversarial states —
cycles, inactive memberships, stale tiers — that you would never want to create
in prd, and it runs with no credentials at all.

*(This paragraph said until 2026-09-27 that there was no DDL path to prd,
because `SUPABASE_ACCESS_TOKEN` was empty and `SUPABASE_DB_PASSWORD` failed.
The token has held a valid `sbp_` value since 2026-09-11; the password still
fails, but the CLI does not need it.)*

## Suites

### `organization-hierarchy/`

Covers `migrations/20260731010000_add_organization_hierarchy.sql`, which adds
`organizations.parent_organization_id`, promotes the umbrella org to
`type='parent-organization'`, and adds an RLS policy letting a member of a child
org read its ancestors.

| | assertion |
|---|---|
| T0 | harness: the role switch actually took effect |
| T1 | parent linkage recorded with the right types |
| T2 | self-parent rejected by the CHECK constraint |
| T3 | member of a child org sees child **and** parent, nothing else |
| T4 | unrelated user sees only their own org — no parent leak |
| T5 | no JWT → zero rows |
| T6 | `status <> 'active'` membership confers nothing |
| T7 | the walk is **upward only** — a parent member gains no children |
| T8 | a parent cycle (`a → b → a`) terminates instead of hanging |
| T9 | multi-level walk reaches a grandparent |
| T10 | a naive inline policy still recurses (justifies the function indirection) |

### `users-tier-derivation/`

Covers `migrations/20260927000000_derive_users_tier_from_default_org.sql` (UA04),
which derives `users.tier` from the default organization's `current_plan` by
trigger and backfills existing drift. Port 55433.

| | assertion |
|---|---|
| T1 | backfill fixes drift; no-org users keep their value; `free` maps to `starter` |
| T2 | insert ignores the supplied tier and derives it |
| T3 | a direct write to `tier` is overwritten |
| T4 | changing `default_organization_id` recomputes |
| T5 | a plan change reaches every user of that org and no one else |
| T6 | unknown plan resolves to `starter`; mapping is case-insensitive |
| T7 | a writer with no grant on `users` still propagates (security definer) |
| T8 | clearing the default org keeps the last derived value |
| T9 | invariant: no user with a default org disagrees with its plan |

Mutation-checked: run against an empty migration, T1a fails.

### `default-org-from-membership/`

Covers `migrations/20260929010000_default_org_from_first_membership.sql` (CR50),
which sets a user's `default_organization_id` from their first active membership
when it is null, and backfills it from the oldest active membership. The UA04 tier
migration precedes it in the chain, so `tier` following the new default is
tested too. Port 55435.

| | assertion |
|---|---|
| T1 | backfill takes the oldest active membership (age over role); tier follows; a chosen default, an invited-only user and a user with no membership are untouched; a `created_at` tie goes to the lower membership id, whichever arrived first |
| T2 | a new user's first active membership sets the default, and tier derives from it |
| T3 | a second membership does not move the default |
| T4 | the org's later plan change reaches the new user |
| T5 | invited and suspended memberships set nothing; activation does |
| T6 | a chosen default survives a new active membership |
| T7 | a writer with no grant on `users` still sets it (security definer) |
| T8 | invariant: nobody with an active membership is left without a default — asserted at the end of every block (T4–T7) and again at rest |

Mutation-checked: removing the null guard (T3), SECURITY DEFINER (T7, permission
denied), the status gate (T5a), the trigger (T2b) or the backfill (T1a), or
backfilling from the newest membership (T1a), each fails the suite. So does dropping
the `id` tie-break or reversing it (T1f), and a default cleared inside a block fails
that block's invariant.

### `api-keys-restrict-delete/`

Covers `migrations/20260930000000_api_keys_restrict_delete.sql` (UA13), which turns
`api_keys`' two foreign keys from `ON DELETE CASCADE` into `RESTRICT`, so deleting a
user or org can no longer drop key rows while their AUTH KV records keep
authenticating. The schema carries production's `auth.users → users.auth_user_id` CASCADE,
so the Supabase admin delete path is tested too. Port 55436.

| | assertion |
|---|---|
| T1 | both constraints read `confdeltype = 'r'` |
| T2 | deleting a key-holding user is refused (23503) and no key row is removed |
| T3 | deleting that user's `auth.users` entry is refused the same way |
| T4 | deleting an org that holds keys is refused |
| T5 | a revoked row blocks too — revocation keeps the row |
| T6 | the supported order works: delete the key rows, then the user; memberships still cascade |
| T7 | a key-less user and org delete as before (the signup rollback path) |
| T8 | at rest, every key row is still present |

Mutation-checked: run against a no-op migration, the suite fails at T1a.

### `default-org-set-at/`

Covers `migrations/20261001000000_default_org_set_at.sql`, which stamps
`users.default_organization_set_at` whenever `default_organization_id` changes. The
seed is `default-org-from-membership/`'s and the CR50 migration precedes it, so
the stamp is tested against the trigger that sets most defaults. Port 55437.

| | assertion |
|---|---|
| S1 | existing rows stay null — no invented history |
| S2 | a default set by the CR50 trigger carries the membership's `created_at` exactly |
| S3 | changing the default stamps it, and `tier` still follows |
| S4 | re-writing the same default is not a change; a direct write to the stamp is overwritten, null or set |
| S5 | clearing the default is stamped |
| S6 | on insert the stamp follows the default, whatever the writer supplies |
| S7 | a writer with no grant on `users` still gets the stamp |

Mutation-checked: dropping the keep-old branch (S4b), stamping every insert (S2a),
leaving the stamp column out of the trigger's column list (S4b), `clock_timestamp()`
for `now()` (S2c), and `<>` for `is distinct from` (S2c) each fail the suite.

### `client-write-policies/`

Covers `migrations/20261005000000_drop_client_write_policies.sql`, which drops the three
policies that let a signed-in caller write `users` and `api_keys` through PostgREST. The
schema carries every policy the migrations give both tables, and the platform file the
hosted bodies of `auth.jwt()`, `auth.uid()` and `auth.role()`, so callers are set up the
way PostgREST sets them up. Port 55438.

| | assertion |
|---|---|
| W1 | a new Supabase Auth account cannot create its own `users` row |
| W2 | an account planted before the migration cannot insert a key row, even naming a real org |
| W3 | nor rewrite the key row it holds; the stored row is unchanged |
| R1 | an account still reads its own `users` row and its own key, and no other |
| R2 | the `auth_user_links` read path still resolves |
| S1 | the service role still inserts a user and a key and updates it |
| C1 | the write policies left on the two tables are exactly `service_role_full_access` and `Users can update own data` |
| Z1 | at rest, nothing was added or changed |

Mutation-checked: a no-op migration fails W1 — without the migration the insert goes
through. Dropping only the `users` policy fails W2; leaving
`users_update_own_keys` fails W3a; also dropping `users_read_own_keys` (R1b),
`users_view_own_api_keys` (R2) or `Users can update own data` (C1), or revoking the
service role's insert grant (S1), each fails the suite.

### `retire-user-profiles/`

Covers `migrations/20261006000000_retire_user_profiles.sql` (CR61 step 7), which drops the
legacy `user_profiles` table, the `handle_new_user` trigger on `auth.users` that fed it, the
`user_details` view that joined it, and `users`' last client write policy. The chain
supplies the table, its policies and the view; the seed adds the `handle_new_user` trigger,
which no migration created (the function verbatim). Port 55439.

| | assertion |
|---|---|
| T1 | table, view, trigger function and trigger are all gone |
| T2 | an `auth.users` insert still succeeds, with no trigger left on the table |
| W1 | the account that planted its own `users` row can no longer edit it; the row is unchanged |
| R1 | an account still reads its own `users` row and its own key, and no other |
| R2 | the `auth_user_links` read path still resolves |
| S1 | the service role still inserts a user and a key and updates it |
| C1 | **the invariant:** no write policy in `public` is usable by a non-service caller — the same query `scripts/check-migration-replay.sh` now runs after every replay |
| C2 | `users` keeps exactly its three read policies |
| Z1 | at rest, nothing was added or changed |

Mutation-checked: a no-op migration fails T1a; keeping the `users` policy fails W1a; keeping
the trigger and function fails T1c; dropping `users_read_own_keys` fails R1b; revoking the
service role's insert grant fails S1; adding a client write policy on another table fails C1.
`drop table … cascade` in place of the explicit view drop is an equivalent mutant and passes.

### `auth0-read-policies/`

Covers `migrations/20261007000000_auth0_sub_read_policies.sql` (CR62 step 3), which replaces
every `auth.uid()` read policy — 22 policies on 13 tables, plus `user_ancestor_org_ids()` —
with one policy per table over `current_app_user_id()` (an Auth0 subject via
`users.auth0_id`, a Supabase Auth uuid via `auth_user_links`) and
`current_user_org_ids(roles)`, together with its follow-up
`20261007010000_resolvers_revoke_anon_execute.sql` (the harness's `FOLLOWUPS`). The chain
supplies the nine other tables and their policies; the seed reuses `client-write-policies/`'s
and **pre-checks that a read under an `auth0|…` subject raises 22P02 before the migration**, so a
fixture that is not production's shape fails before proving anything. Port 55440.

| | assertion |
|---|---|
| A1 | an Auth0 subject reads its own rows on `users`, `api_keys`, `user_roles`, `user_activity`, `organization_memberships`, and no other |
| A2 | org-scoped tables answer for the active membership only; a suspended membership grants nothing; the ancestor walk reaches the parent org |
| A3 | role narrowing: an admin reads `audit_log` but not `billing_event_log`; a plain member reads neither |
| A4 | a Supabase Auth uuid subject still resolves through `auth_user_links` |
| A5 | a uuid subject with no bridge row resolves to nobody, even when a `users` row carries that uuid as `auth0_id` |
| A6 | a stranger's token reads no private row on any of the 13 tables and raises nothing; `plans` and `roles` still answer |
| A7 | `anon` reads only the public tables and cannot execute either resolver |
| A8 | the write side is as CR61 left it: no update to `users`, no key insert, no membership self-promotion |
| S1 | the service role still reads everything |
| C1 | no policy and no function in `public` calls `auth.uid()` — also asserted by `scripts/check-migration-replay.sh` after every replay |
| C2 | every private read policy is `to authenticated`; the public reads stay public |
| C3 | the CR61 invariant still holds |
| C4 | both resolvers are `security definer`, `search_path = ''`, executable by `authenticated` and `service_role` only |
| Z1 | at rest, nothing was added or changed |

The first run caught a real defect: as a `sql` function the resolver was inlined, the planner
pulled the claim subquery up and evaluated `sub::uuid` as an init-plan before `CASE` chose an
arm, so an Auth0 subject still raised 22P02. It is `plpgsql` for that reason. The production
push then showed what the suite had missed: `anon` still held EXECUTE on both resolvers
(trap 5 below); the follow-up migration revokes it, and with the default privileges in the
fixture the first migration alone now fails A7d, as production did.

### `api-key-requests/`

Covers `migrations/20261010000000_api_key_requests.sql`: the `api_key_requests` claim table
and the two functions that share its primary key — `create_api_key_for_request` (claim, then
insert the key, in one transaction) and `abandon_api_key_request` (claim or mark abandoned,
return the key a committed create made). The schema holds `api_keys` with
production's types and constraints, the three API roles (`service_role` bypassing RLS) and
the hosted default table and function privileges. `run.sh` adds two two-session checks after
`verify.sql`. Port 55441.

| | assertion |
|---|---|
| T1 | RLS on, no policies |
| T2 | `anon` and `authenticated` hold no EXECUTE on either function and no privilege on the table; `service_role` executes both |
| T3 | create, then abandon: abandon returns the created key |
| T4 | abandon, then create: create raises `api_key_request_abandoned` and inserts no key |
| T5 | abandon is idempotent and keeps the first `abandoned_at` |
| T6 | two same-named creates with distinct request ids both succeed |
| T7 | a replayed request id raises and mints nothing |
| T8 | a create failing on a key constraint claims no request (one transaction) |
| T9 | abandon issued while a create transaction is open waits, then returns that create's key |
| T10 | create issued while an abandon transaction is open waits, then raises and mints nothing |

Dropping the revokes fails T2a; skipping the claim check in the create fails T4b.

### `api-key-click-attempts/`

Covers `migrations/20261210000000_api_key_click_attempts.sql`: the `api_key_click_attempts`
table and `supersede_api_key_attempts`, which under a per-click advisory lock abandons every
earlier attempt of a click and records the new one (observability-toolkit sign-up review
S8). The quota migration precedes it in the chain, so creates run as
production's do. `run.sh` adds two two-session checks after `verify.sql`. Port 55443.

| | assertion |
|---|---|
| C1 | RLS on, no policies; `anon` and `authenticated` hold no EXECUTE and no table privilege; `service_role` executes |
| C2 | a click's first attempt returns no key and is recorded |
| C3 | a retry returns the key the first attempt minted and marks that attempt abandoned |
| C4 | a retry of an attempt that never reached create returns no key, and that attempt's later create raises `api_key_request_abandoned` |
| C5 | a third attempt returns the first attempt's key again |
| C6 | another owner with the same request id gets no key |
| C7 | a new click of the same owner does not abandon an earlier click's attempt |
| C8 | repeating an attempt id returns no key and leaves its own request live |
| C9 | a retry issued while the earlier attempt's create transaction is open waits, then returns that create's key |
| C10 | the second of two overlapping retries waits on the click's lock, then abandons the first |
| C11 | attempt rows older than a day are dropped by the next call |

### `provider-accounts/`

Covers `migrations/20261213000000_provider_accounts.sql`: `organizations.key_binding_policy`,
the `provider_accounts` table, its binding trigger, the revoke cascade from `api_keys`, and
`bind_provider_account`. The seed is `api-key-access/`'s, and callers sign in
through the real `current_app_user_id()`. `run.sh` adds one two-session check after
`verify.sql`. Port 55447.

| | assertion |
|---|---|
| P1 | the policy defaults to `one-to-one` and accepts only the two values |
| P2 | the RPC binds and the row takes the key's org |
| P3 | digest must be 64 lowercase hex; label at most 100 characters |
| P4 | one active row per digest, through the RPC or a direct insert (`provider_account_already_bound`) |
| P5 | `one-to-one`: a second digest on one key is refused (`provider_account_key_already_bound`) |
| P6 | `many-to-one`: one key carries several digests |
| P7 | the key must be the row's user's, in the row's org (`provider_account_key_mismatch`) |
| P8 | the key must be active (`provider_account_key_not_active`) |
| P9 | an unbound row counts for nothing; reactivating it is checked like an insert |
| P10 | revoking a key revokes its rows, so the digest can enrol again; an inactive key keeps them |
| P11 | moving rows to another key (rotation) is checked like an insert |
| P12 | RLS: a signed-in user reads only their own rows and writes nothing; anon reads nothing; no client executes the functions |
| P13 | a concurrent second bind to a `one-to-one` key waits on the key row, then raises |

### `org-judge-keys/`

Covers `migrations/20261217000000_org_judge_keys.sql` (expand) and
`migrations/20261217010000_org_judge_configs_drop_key_columns.sql` (contract), which
`verify.sql` applies itself after the expand step's assertions: one judge key per org and
provider in `org_judge_keys`, `org_judge_configs` as the active selection with a cascading
foreign key to it, `judge_org_config` through the join and the new `judge_org_key`
(observability-toolkit review finding D9). The seed is `users-tier-derivation/`'s plus three
one-key configs, so the backfill runs on real rows. Port 55450.

| | assertion |
|---|---|
| K1 | every existing config becomes its provider's key; preview and writer kept, no fingerprint invented |
| K2 | `judge_org_config` answers the same judge as before, the `grok` slug included |
| K3 | a second provider's key sits beside the first; activating a provider with no key is refused (23503) |
| K4 | `judge_org_key` reads a stored key whether or not it is active, and no other org's |
| K5 | deleting a non-active key leaves the judge; deleting the active one clears the selection, with no fallback |
| K6 | provider check (`x_ai` refused), fingerprint format, one key per provider, one key per gateway config |
| K7 | RLS on; no client role and not `judge_reader` holds a table privilege; only `judge_reader` (and `service_role`) executes the two functions, both `security definer` with an empty `search_path` |
| K8 | the window before the new receiver: the previous receiver's insert, rotation and provider switch are mirrored into the key table; a selection-only upsert fires no mirror |
| K9 | no client executes the mirror trigger function |
| K10 | re-applying the expand step changes nothing |
| K11 | the contract step leaves the selection columns only, drops the triggers, and the judge reads the same |
| K12 | re-applying either step after the contract is safe |

Mutation-checked: dropping `on delete cascade` fails K5b (the delete is refused), and dropping
the `judge_org_key` revoke fails K7d.

### `org-judge-config-history/`

Covers `migrations/20261221020000_org_judge_config_history.sql`, with
`20261221030000_org_judge_key_rejections.sql` applied after it: an append-only
`org_judge_config_history` written by triggers on `org_judge_keys` and `org_judge_configs`
(observability-toolkit review finding 7). The actor is PostgREST's `x-judge-actor` request
header, else the row's `updated_by`. The seed is `users-tier-derivation/`'s. Port 55471.

| | assertion |
|---|---|
| H1 | a stored key and a chosen model are `key_stored` and `model_set`, the actor from `updated_by` |
| H2 | the header's actor outranks `updated_by` on a replaced key |
| H3 | an update that keeps the key, and a save of the active model, record nothing |
| H4 | a new model through the receiver's upsert is `model_set` with its key's fingerprint |
| H5 | deleting the active key records `key_removed` and, by cascade, `model_cleared` |
| H6 | no header, or a header that is not a uuid, records no actor |
| H7 | a rolled-back change leaves no history |
| H8 | deleting an org with a key and a judge raises nothing and keeps no history |
| H9 | the service role reads and inserts only; no client role and not `judge_reader` reads it |
| H10 | re-applying keeps every row |

### `org-judge-change-notices/`

Covers `migrations/20261223000000_org_judge_change_notices.sql` (env-settings IKR11): a notice per
owner per judge change, and the two functions the receiver's cron calls. The seed is
`users-tier-derivation/`'s, with owners and an admin added. Port 55473.

| | assertion |
|---|---|
| N1 | history from before the migration makes no notice |
| N2 | a rolled-back change leaves no notice |
| N3 | each active owner is told, the one who made the change included; a suspended owner and an admin are not |
| N4 | a change under a minute old is not claimed |
| N5 | a key and a model saved together are one batch per owner, and the limit counts batches |
| N6 | a claim holds for 10 minutes; the retry keeps its batch id and its active judge |
| N7 | a batch marked sent is not claimed again |
| N8 | each person's changes are a batch of their own, a change with no named person included |
| N9 | an owner suspended after the change is still told |
| N10 | the fifth attempt is marked last, and there is no sixth |
| N11 | the service role claims, marks and reads but writes no row; client roles do nothing |
| N12 | re-applying keeps every row, and a deleted org leaves none |

### `org-judge-key-rejections/`

Covers `migrations/20261221030000_org_judge_key_rejections.sql`: `org_judge_keys.last_rejected_at`
and `judge_org_key_rejected(org, provider, alias)`, which the hosted judge calls when a vendor
refuses a stored key (observability-toolkit review finding 6). The seed is
`users-tier-derivation/`'s plus an openai and a grok key. Port 55472.

| | assertion |
|---|---|
| R1 | a stored key starts unrejected |
| R2 | `judge_reader` marks the key it was refused under, and no other provider's |
| R3 | a refusal under an alias the org no longer stores marks nothing |
| R4 | an update that keeps the key keeps the mark; a new key clears it |
| R5 | `judge_reader` cannot write or read the key table directly |
| R6 | `anon` and `authenticated` cannot call the function |
| R7 | re-applying keeps a mark |

### `edge-functions/`

Behavioural tests for the Edge Functions, not the migrations — a Node/vitest package, not
a Postgres cluster. Each function's logic lives in a `handler.ts` that takes its I/O
(`env`, `fetch`, supabase-js's `createClient`) as parameters; `index.ts` only binds it to
`Deno.serve`. The tests drive the handler with the **real** supabase-js client against
`fake-backend.ts`, an in-memory PostgREST + Auth admin + Cloudflare KV that keeps state
and throws on any request shape it does not implement, so assertions are on what was
stored, never on which calls were made.

```bash
cd supabase/tests/edge-functions && npm install && npm test
```

Covers `api-keys-create`, `api-keys-revoke`, `api-keys-rotate`, `api-keys-set-status` and
`provider-accounts`; the minting they share lives in `supabase/functions/_shared/`. Mutation-checked: 12 of 12 seeded defects in `handler.ts`
are caught. To type-check a function under Deno from inside this repo (CI does this for
every `supabase/functions/*/index.ts` in `.github/workflows/edge-function-tests.yml`, as a
failing step):
`deno check --no-lock --node-modules-dir=none supabase/functions/<name>/index.ts`.

## Writing a new suite

Copy the three-file shape: `fixture.sql` (seed rows only), `verify.sql`, `run.sh`. A `run.sh` is only
its header comment (lines 2-12 are its `--help`), `set -euo pipefail`, and `HERE`,
`MIGRATION`, `PORT` (unique per suite) and `RUN_PREFIX`, then
`source "$HERE/../_lib/pg-harness.sh" "$@"`, which does the rest. `_lib/` holds no
`run.sh` on purpose: CI runs every `supabase/tests/*/run.sh`. Four traps
account for every false-pass encountered while building the first suite — all
four produce a green run that proves nothing.

**1. `SET LOCAL` outside a transaction is a silent no-op.** It emits only a
`WARNING`, so the role never switches and every query runs as the table owner.
Wrap role-switching tests in explicit `begin; … rollback;`.

**2. A table's owner bypasses RLS.** Enabling RLS does nothing to the role that
owns the table. Assertions must run as a non-owner (`authenticated`). Call
`assert_role('authenticated')` inside each transaction so a failed switch raises
instead of passing quietly.

**3. RLS enabled with no policy returns zero rows — including in a subquery.**
If policy A on table X reads table Y, and Y has RLS on but no policy, A silently
matches nothing. The migration chain supplies every policy in the read chain, but a
policy production created outside the ledger arrives only at the migration that adopts
it: `organization-hierarchy` adds `20260803010000` as a follow-up for that reason. This
is what broke T3 on the first run: `organizations` had policies but
`organization_memberships` and `auth_user_links` did not.

**4. `security definer` functions do not observe RLS on the tables they read.**
That is the point — it is how `user_ancestor_org_ids()` avoids infinite
recursion — but it means a definer-backed policy and an inline policy have
different visibility into inner tables. Trap 3 is easy to miss precisely because
the definer path keeps working while the inline path goes dark.

**5. Hosted Supabase grants EXECUTE on new functions to `anon`, `authenticated` and
`service_role` by default privilege, on top of PostgreSQL's grant to `PUBLIC`.** A migration
that does `revoke … from public; grant … to authenticated, service_role` leaves `anon`'s
explicit grant in place there, while a bare local cluster has no such default and the
suite reads "authenticated+service_role" — measured on 2026-10-06 after `20261007000000`
pushed. `_lib/supabase-platform.sql` sets the same default
privileges; without them every grant assertion is weaker than production.

Prefer assertions that compare against an expected set (`assert_visible`) over
ones that print rows for a human to eyeball; the latter is how a bypassed-RLS
run looks correct.
