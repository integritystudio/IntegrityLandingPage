[README.md](README.md)

## Commands

**Flutter**
```bash
flutter test --coverage           # Run all tests
flutter analyze                   # Must report 0 issues
flutter build web --release       # Production web build
flutter run -d chrome             # Dev server (localhost)

# Override worker URLs for local/staging:
flutter run -d chrome \
  --dart-define=SENDER_WORKER_URL=http://localhost:8787 \
  --dart-define=CONTACT_API_URL=http://localhost:8786
```

**Workers** (run from the individual worker directory)
```bash
npm test                          # Unit tests (vitest)
npm run deploy                    # → <worker>-dev (wrangler --env dev); cannot touch production
npm run deploy:prd                # → the live worker (top-level config + Doppler prd)
wrangler dev --port 8787          # Local dev server

# Opt-in suites (excluded from `npm test`)
npm run test:live                 # stripe-webhook: real Stripe-signed requests to the deployed dev Worker
                                  #   + plan-sync (CR38): creates a sandbox customer/subscription and a dev org,
                                  #   waits for the Worker to write current_plan, then deletes them. Refuses a
                                  #   live Stripe key or a non-dev Supabase project.
npm run test:e2e                  # sender-worker: workerd runtime, all outbound calls mocked — needs no credentials,
                                  #   but the script runs under `doppler run --config dev`, so it needs a Doppler
                                  #   login; `npx vitest run --config vitest.e2e.config.mts` skips that.
                                  #   Its bindings live in vitest.e2e.config.mts, NOT Doppler — a new required
                                  #   secret must be added there or every /send test 500s.
```

**Repo-root checks** — each exits 0 within threshold, 1 on breach, 2 on a prerequisite failure, and prints `SKIPPED` + exit 0 without credentials. Absent credentials skip; present-but-broken ones fail, and conflating the two is how an expired token switches a check off behind a green tick.
```bash
npm run check:env-isolation    # dev vs prd credential isolation (named list + full-config sweep)
npm run check:migration-drift  # Supabase ledger vs remote
npm run check:worker-signals    # SIGNALS 1-5, Worker health (docs/observability-signals.md)
npm run check:workflows-active  # SIGNAL 6 — every workflow on disk is `active` on GitHub
npm run check:api-routing      # advertised API hostnames actually resolve
npm run dashboard:workers      # Cloudflare Workers analytics dashboard (W04 step 3)
```

🔴 **SIGNAL 6 is a separate script on purpose, and it runs FIRST.** `check-worker-signals.sh`
exits 0 early when Cloudflare credentials are absent; SIGNAL 6 is the check that catches checks
which have stopped running, so it must not sit behind a credential path that can itself fail.
It watches the **files** — every `.yml`/`.yaml` under `.github/workflows/` must report
`state: active` — so adding a workflow enrols it automatically and a pinned list cannot decay.

**Why it exists (W11, measured):** `e2e.yml` ran nightly through 2026-06-09 and then produced
**nothing** until 08-08 — no `schedule` runs *and* no `push` runs — while `ci.yml` recorded **71**
runs over the same window from the same pushes to the same branch. It was **disabled**, which is
neither of the two causes originally suspected: cron suspension stops only `schedule` events, and
the repo was never inactive for 60 days (longest gap: 17). **A disabled workflow is the quietest
failure here — no runs, no failures, no notifications** — and is invisible to error rate,
subrequest count and watermark freshness alike, because all of those presuppose that something
ran. Two months of Playwright coverage were missing and the only symptom was two tests going
stale. ⚠️ The irreducible residual: nothing running inside GitHub Actions can detect that Actions
is not running it.

**Supabase** — migrations are the source of truth for schema, proven 2026-08-03 by replaying the set onto an empty database. The CI guard is `migration-replay-check.yml` (first run green the same day; it triggers only on `main`, so a feature-branch push runs nothing — `gh run list --workflow=migration-replay-check.yml` settles its state). Ledger history and dead ends: the `supabase-access` runbook, [in git history](#deleted-runbooks).
```bash
# The CLI authenticates with an access token and mints a temporary login role
# (POST /v1/projects/<ref>/cli/login-role) — no database password. Token source, either
# works: the keychain login (plain `supabase …`), or Doppler's sbp_ SUPABASE_ACCESS_TOKEN
# once that login expires (`doppler run --project integrity-studio --config prd -- supabase …`).
# Never set SUPABASE_DB_PASSWORD: a password in the env overrides the login role. The broken
# one that did exactly that (every --linked command → LegacyDbConnectError) was deleted from
# both Doppler configs 2026-09-27 (UA09); do not re-add a password slot.
supabase migration list --linked   # local vs remote; any blank `remote` column is pending
supabase db push --dry-run         # preview; add --include-all if a file sorts before the last applied version
supabase db push                   # apply — ALL pending migrations, not just yours

# Apply ONE migration when others are pending (db push would sweep them in too):
supabase db query --linked -f supabase/migrations/<version>_<name>.sql
supabase migration repair --status applied <version>   # then record just that one
```
Working DDL route — no Docker, no DB password. The CLI's keychain holds a valid `sbp_` personal access token, and the Management API query endpoint runs arbitrary SQL including DDL with it:
```bash
# -a supabase is required: the CLI reads the item for account `supabase` (a plain sbp_ token).
# Without -a, `security` returns an older item (account `access-token`, go-keyring-base64)
# whose token is dead — 401 on every endpoint, measured 2026-10-01.
TOK=$(security find-generic-password -s "Supabase CLI" -a supabase -w)   # -> sbp_...
curl -s -X POST "https://api.supabase.com/v1/projects/<ref>/database/query" \
  -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" \
  -d '{"query":"select 1"}'
```
- `supabase db push --db-url <conn>` works without linking (avoids mutating the linked-project state other sessions share). Use the **session pooler on :5432**, not :6543 — the transaction pooler fails mid-push with `prepared statement "lrupsc_1_0" already exists`. `db dump` shells out to Docker, which is absent here.
- `SUPABASE_DB_PASSWORD` was **deleted from both Doppler configs 2026-09-27** (UA09): it never authenticated (28P01), and while present it overrode the CLI's working login-role path. Nothing needs a database password; `--db-url` pushes are the one route that would, and the login-role path replaces them. Read the `supabase-access` runbook's dead-ends list ([in git history](#deleted-runbooks)) before re-deriving alternatives. The Dashboard SQL editor executes SQL **without** writing a ledger row; reconcile with `migration repair --status applied <version>` after using it.
- **Doppler `prd` holds three distinct live `sb_secret_` keys with full RLS bypass** (measured 2026-09-27; UA12): `SUPABASE_PROVISIONING_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_INTEGRITY_MEMERSHIP_KEY`. `SUPABASE_SERVICE_ROLE_KEY` is the name every Worker binds its service key under, and it used to exist in no config; it now does, with a value matching neither of the other two. That is intended: it is a service key, not an application access key (UA12 closed won't-do). Which one each Worker holds cannot be read back (`secret list` shows names only). `dev`'s `SUPABASE_SERVICE_ROLE_KEY` is its own project's key and gets `401 Invalid API key` against production.
- `SUPABASE_INTEGRITY_MEMERSHIP_KEY` (typo real) is one of those live `sb_secret_` keys — **do not bind it to a Worker to solve an org-resolution problem**; an `sb_secret_` key is a credential, not a scope. Details in the same runbook.
- **`create policy if not exists` is invalid PostgreSQL** — use `drop policy if exists` then `create policy`. And **`migration repair --status applied` writes a ledger row without executing the SQL** (how CR17 happened) — last resort only, never a way past a failing push.
- **`--config dev` does not retarget the Supabase CLI.** `doppler run --config dev -- supabase db push` pushes to the *linked* project, and this checkout is linked to production (`supabase/.temp/project-ref`). What keeps that off production is the token, not the flag. Since 2026-09-30 each config holds its own `SUPABASE_ACCESS_TOKEN` (`sbp_`). Dev's reaches only the dev project, prd's only production: 403 on the other project, measured. `scripts/check-env-isolation.sh` fails if they become shared. Migrate dev with dev's token through the Management API `/database/query` endpoint, or from a separate `--workdir` linked to dev, so the shared link is untouched.
- **`api_keys`' foreign keys are `ON DELETE RESTRICT`** (migration `20260930000000`, UA13). Deleting a user, their `auth.users` entry, or an org that holds keys fails with 23503 — by design. Remove each key's KV record first (`api-keys-revoke`), then its `api_keys` rows, then the user. Never put CASCADE back to make a delete pass: that is how 95 KV records were left authenticating with no row to revoke them from.
- **RLS is not optional for privacy.** PostgREST exposes every table in `public`, so a table with RLS off is readable with the *publishable* anon key regardless of which key the workers use. RLS on with **zero policies** denies anon and authenticated while `service_role` bypasses — the correct posture for server-only tables. RLS denial returns `200 []`, not an error, so verify with the catalog:
```bash
# any table here is publicly readable
select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relkind='r' and c.relrowsecurity=false;
```

## Current Status

**Phase**: Codebase review remediation (CR01–CR47), user data-integrity audit (UA01–UA12), test-suite and coverage review (TS01–TS25) — canonical status: [docs/BACKLOG.md](docs/BACKLOG.md)
**Last Updated**: 2026-12-21 (worker dependencies; earlier: `stripe-webhook` stale-event guards, Flutter imports and the Pages deploy; other lines carry their own dates)
**Tests**: green across the board as of 2026-08-03 — but counts in docs have drifted by ~100 before, so run the suites rather than reconciling a number: `flutter test --coverage`, per-worker `npm test`, `npm run lint:workers` (= `tsc --noEmit` × the 5 packages; the **only** worker linter — plain `npm run lint` is `flutter analyze`). That now covers every test file in all five packages: `sender-worker`'s tsconfig `exclude` that hid 111 type errors is gone and **must not come back**. Full story, suite snapshot, and the `node`-types / `globalThis` findings: the `worker-deps-and-typechecking` runbook, [in git history](#deleted-runbooks).
**Dependencies** (2026-12-21): the five worker packages updated within their majors (2026-12-16: the root too). Floors: `wrangler` ^4.175.0 (^4.176.0 in `api-gateway`), `@cloudflare/workers-types` ^5.20261214.1, `vitest` ^4.1.12 (`lib` keeps ^5.20260923.1 and ^4.1.11); `@sentry/cloudflare` is an exact pin, 11.28.0, in `sender-worker` and `stripe-webhook`. `npm audit` 0 in each worker. Not npm workspaces — audit and bump **per package**. **Lockfiles are not uniformly ignored:** the root `package-lock.json` is gitignored, but `.gitignore` re-includes `workers/*/package-lock.json` and all five are tracked, so a worker `npm update` shows up as a diff of hundreds of lines. After editing a manifest, run `npm install` in that package and confirm `npm ci --dry-run` exits 0: on 2026-12-21 `stripe-webhook`'s lockfile was committed without the `@rollup/rollup-darwin-arm64` entry its manifest declared, and `npm ci` failed there. Declared floors are still the control — raise them after every `npm update`. Not taken, deliberately: majors (`vitest` 5 with `@vitest/coverage-v8` 5 and `@rollup/rollup-darwin-arm64` 5, `typescript` 7, `stripe` 23, `resend` 6, `supabase` CLI 3). An `npm update` will not cross a `^` range, but a manifest edited by hand or by a tool can; on 2026-12-21 all of these except `typescript` and the CLI arrived that way and were reverted before the commit was kept. Read the manifest diff before committing a bump. ⚠️ Root `npm audit` reports 2 high `tar` advisories via dev-only `repomix` (1.17 and 1.19 both pull `tar` 7.5.24); `npm audit fix --force` would only downgrade to the same vulnerable tree — wait for upstream. The manifest-editing rules (wrangler ≥4.114 forces workers-types v5, vendored nested copies, unpinned `allowScripts`, the disjunct trap) are in that same runbook, under "Six rules before editing a worker manifest". It was written when no worker lockfile was tracked, so read its lockfile claims against the paragraph above.
**Database**: Supabase `cfrbahzzklwrnmbtqojl` `ACTIVE_HEALTHY`; ledger replay-proven; RLS enabled on every table in `public`. Dev project: `tumhmtshahktumhqqamk` / `integritystudio-dev`.
**Deployed**: all four production Workers run current source (the 2026-07-30 redeploy closed a four-month gap — history in the `cloudflare-deploy-notes` runbook, [in git history](#deleted-runbooks)). `api-gateway` healthy on **`api.integritystudio.dev`** (custom domain bound 2026-08-08, CR13 — `/health` returns 200; the name was already its Auth0 audience, which is an opaque identifier and was under no obligation to resolve). `API_KEY_HMAC_SECRET` **is bound** (CR12, 2026-08-06 — verified in `wrangler secret list`, not inferred). **`SUPABASE_JWT_SECRET` is deliberately unbound — do not re-bind it to "fix" a 401**: `api-gateway` verifies Auth0-issued tokens against **Auth0** JWKS, and verifying them against Supabase JWKS is exactly what produced the original `401 Invalid JWT signature` (CR26). Dev workers hold DEV credentials (2026-08-03); no zone route points at any dev worker.
**Stripe**: production account `acct_1SN2e7AwEfePbhfk`, sandbox `acct_1SN2eDBWbFuvm1I6` (dev — the one credential family that was always genuinely isolated). Both webhook endpoints pinned to `api_version=2025-09-30.clover` and subscribed to the five implemented events: test-mode `we_1Ty14zBWbFuvm1I6rvLOD5OW` → `stripe-webhook-dev`, live `we_1Ty29dAwEfePbhfkky1OeqQu` → production `stripe-webhook`. **Two live keys in Doppler `prd` since 2026-12-22: Workers get `STRIPE_API_KEY`** (`rk_live_`, restricted), and **`STRIPE_SECRET_KEY`** (`sk_live_`, full access) is for actions an employee runs by hand; never put it on a Worker. The Workers' binding was itself named `STRIPE_SECRET_KEY` until the rename to `STRIPE_API_KEY`: bind the new name before deploying the renamed code (`docs/provisioning-environment-setup.md` § System of Record). Unbound, `api-gateway` answers 503 for billing, and `stripe-webhook` only warns and writes each event's own copy. The live Customer Portal configuration is `bpc_1Ty2XDAwEfePbhfk9PndBNgW`. ✅ The unused second live key `…B6I8` is revoked and its dead `STRIPE_API_KEY` slot was dropped from Doppler `prd` (CR18, 2026-08-06); the name was reused for the Workers' key on 2026-12-22. The ordering rule outlives it: revoke at the Dashboard **first**, then clear the slot, because the last-4 is how the Dashboard identifies the key.

**Plan prices** (2026-09-28): starter $0, growth $79/month, enterprise `price_1UKTwYAwEfePbhfkAS5HUuqk` at $50/user/month with a 6-user minimum. Enterprise is **graduated-tiered** ($300 flat for users 1–6), not per-unit, because the live Portal lets customers change quantity; checkout opens at `PLAN_MIN_SEATS`. **Three places name a price and move together:** `plans.stripe_price_id` (gateway checkout), Doppler `STRIPE_PLAN_TO_PRICE_JSON` (sender checkout, re-`put` on `sender-worker`), and its inverse `STRIPE_PRICE_TO_PLAN_JSON` on `stripe-webhook`. That last one was never bound until CR38, so every plan change was a no-op; `/health` `priceToPlanEntries` is the check, and `npm run test:live` proves the write end to end in the sandbox.

**Deployment history: read it, don't infer it.** Binding a secret creates a deployment **without shipping code**, so timestamps alone lie — read them as "bindings changed" unless the version's source is `version_upload` (this is how `stripe-webhook` was caught running a months-old build). Version IDs recorded in docs go stale within a day; read the live value:
```bash
npx wrangler deployments list --name <worker>   # what shipped
npx wrangler secret list --name <worker>        # what is bound
```
The versions API reconstructs *when* a binding changed: each version's `resources.bindings` carries binding **names** (values are write-only), so diffing name sets across versions gives the full bind/unbind history. The API reports UTC — **record UTC**, not local time. `secret list` counts secrets only while `resources.bindings` also includes KV/service/DO bindings, so the two counts differ legitimately; reconcile before concluding they disagree. Worked examples: the `cloudflare-deploy-notes` runbook, [in git history](#deleted-runbooks).
```bash
ACCT=$(doppler secrets get CLOUDFLARE_ACCOUNT_ID --project integrity-studio --config prd --plain)
TOKEN=$(doppler secrets get CLOUDFLARE_API_TOKEN --project integrity-studio --config prd --plain)
B=https://api.cloudflare.com/client/v4/accounts/$ACCT/workers/scripts/<worker>/versions
curl -s -H "Authorization: Bearer $TOKEN" "$B?per_page=100"   # ids + created_on + source
curl -s -H "Authorization: Bearer $TOKEN" "$B/<version-id>" \
  | python3 -c 'import json,sys; print(sorted(b["name"] for b in json.load(sys.stdin)["result"]["resources"]["bindings"]))'
```

⚠️ **`sender-worker` deploys via CI on merge to `main`.** A manual `deploy:prd` puts production ahead of `main`, and a later CI run from a stale `main` silently rolls it back — merge promptly after any manual production deploy. The mirror hazard also holds: pushing a stale `main` deploys older code over what is live. (CR29's manual deploys are merged and durable as of 2026-08-03.)

**Deleted Workers.** The `receiver-worker` stub (a local test double of `api-provisioning-receiver`) was deleted 2026-10-06; nothing ran it outside its own suite, and `sender-worker`'s workerd e2e binds `RECEIVER` to an inline script in `vitest.e2e.config.mts` instead. Its Cloudflare Worker had been deleted 2026-06-26 — do not recreate a `workers/receiver-worker` package. `bootstrap-worker` was deleted 2026-07-31; `POST /bootstrap` is a route on `api-gateway` (verified live: **401**, not 404, so the route is mounted and auth-gated).

See [docs/changelog/1.3/CHANGELOG.md](docs/changelog/1.3/CHANGELOG.md) for recent changes.

### Deleted runbooks

`docs/runbooks/` was deleted on 2026-10-06 (`b2da5a9`) as stale. Its three files held the measurements and incident history behind rules in this file; the rules themselves stayed here. Read one from git history:
```bash
git show 'b2da5a9^:docs/runbooks/supabase-access.md'               # ledger, access routes, DB-password dead ends
git show 'b2da5a9^:docs/runbooks/cloudflare-deploy-notes.md'       # versions API, deploy-token audit, propagation incident
git show 'b2da5a9^:docs/runbooks/worker-deps-and-typechecking.md'  # tsconfig exclude story, manifest-editing rules
```
Nothing in them is newer than 2026-10-06, and some of it was already superseded then. Treat them as history and re-measure before acting; where one disagrees with this file, this file wins.

### Known Issues

Status for every open item — or one waiting on a deploy — lives only in [docs/BACKLOG.md](docs/BACKLOG.md#code-review-2026-07-26--2026-07-27-cr01cr35) (the CR table, then the UA and TS sections); read it before working any item. Finished items' full sections move to [docs/changelog/1.3/CHANGELOG.md](docs/changelog/1.3/CHANGELOG.md), and the CR table keeps a row for each, linked there. This section keeps only the rules and hazards that outlive their items. Do not copy status, dates, version IDs or counts here — copies of them went stale in both files at once.

**HMAC signing (CR29)**
- A green `/send` never tests the keyless path, because `resolveOutboundSigningKey` prefers the active key. Sign `/inbox` directly.
- The load-bearing test assertion is `expect(mockReceiverFetch).not.toHaveBeenCalled()`, not the status code.
- The live gate metric is `auth.key_unresolved` with `miss: "missing_key_id"` at zero. `auth.verified_legacy_key`'s emitting path is deleted, so its silence proves nothing.
- Test helpers meaning "omit this header" take `null` as the sentinel — `f(undefined)` uses the default.
- Keep the toolkit's `receiver-security.e2e.ts` `assertSignatureAccepted` positive control; without it a 401 passes while testing nothing.
- Keep `SHARED_SECRET` in the test fixtures with a value different from the active key, so "unreachable" is proven with the credential present — do not tidy it out.
- dev and prd sign with different key ids (`dev1`, `v3`). Never copy prd's `SIGNING_KEYS`, `ACTIVE_KEY_ID` or `KEY_ROTATION_DATES` into dev: the rotation-date copy would track a key dev does not have and exempt the one it does from the age alert.

**Environment isolation (CR11, CR02)**
- Re-run `npm run check:env-isolation` rather than trusting any doc that says it passes. Only its full-config sweep catches a credential stored under a name the named list does not mention.
- An `[env.dev]` block must never bind a service that is not itself a dev Worker; `workers/lib/deploy-environments.test.ts` enforces it.
- Creating any Auth0 client auto-enables it on the production connection — re-check the client list after every creation. The plain `password` grant resolves via the tenant-wide `default_directory`.

**Credentials (CR01, CR12, CR24)**
- A rotation is not a revocation. Revoke at the provider, then prove it by probe, paired with a still-live credential as the positive control.
- Deleting `~/.doppler/fallback/` cleans nothing; the CLI rewrites it on every `doppler run`.
- `API_KEY_HMAC_SECRET` is this repo's own verification layer. The receiver hashes minted keys with plain SHA-256, so there is no toolkit value to match.
- Never re-enable the legacy Supabase `anon`/`service_role` JWT keys — those JWTs are disclosed material.

**Preview URLs (CR14)**
- `preview_urls = false` retracts existing preview URLs, not just future ones; version deletion and credential rotation are unnecessary.
- A retained version snapshots code and bindings as uploaded. Rotation neither leaks backwards onto old versions nor cleans them up forwards.
- Within a 404, body `error code: 1042` means previews are disabled; Cloudflare's HTML 404 page means previews are still on — not evidence of mitigation.
- "No live preview URLs" and `previews_enabled: false` are different claims. Read the setting, not just the URLs.
- The mitigation POST must include `"enabled":true`, or it takes down the Worker's `workers.dev` hostname — the only route from the shipped Flutter app to `sender-worker` and `integrity-studio-contact`, and for Stripe's test-mode delivery.
- Changes propagate over seconds, so sample more than once. workers.dev serves `Python-urllib` a blanket 403 — probe with curl.

**Monitoring (CR20)**
- `stripe-webhook` handles each event before it answers (sign-up review S5, 2026-12-09, reversing CR21's `ctx.waitUntil`). A failed handler is dead-lettered, then 200; its 15-minute cron is the retry path for those, so do not remove or disable it. A dead letter that cannot be written answers 500 and Stripe retries. A second, daily cron (`30 6 * * *`) compares Stripe with `organizations` and logs `ALERT stripe_reconcile_drift`; it needs `STRIPE_API_KEY`.
- **Starter customers** (`src/starter-customers.ts`, on in production since 2026-12-19): a third cron (`5,20,35,50 * * * *`) gives each personal or team org created on the starter plan after `STARTER_CUSTOMERS_SINCE` (`wrangler.toml`) a Stripe customer and a subscription to the starter price in `plans` (the `observability-toolkit-starter` product). Such an org is `active`, so **the Customer Portal is its only way to upgrade** (checkout answers 409): the live Portal configuration lists the starter, growth and enterprise prices for plan switching, and must keep doing so. Not yet seen working on a real sign-up: the key's write access to Customers and Subscriptions, and a Portal upgrade from the free price with no payment method on file. It creates the customer under the idempotency key api-gateway's checkout uses (`orgCustomerIdempotencyKey`, `workers/lib/billing.ts`) and with the same body; change the two call sites together. Dev runs no cron, so nothing exercises it on `stripe-webhook-dev`.
- **A terminal write for a subscription the org no longer holds is ignored** (`staleForOrg`, `handlers/subscription.ts`; 2026-12-17). `subscriptions` is one row per org, so a replayed `deleted`, or a `canceled` update, for the *old* subscription would overwrite the live one and downgrade a paying org. Do not remove the guard to "fix" a delete that did nothing: look for `Ignoring a terminal write` in the logs first. A live-to-live replacement is not guarded on purpose (the upgrade path), and re-reading Stripe does not help for the old subscription, which really is cancelled. An invoice with no subscription is a skip on every path, never a dead letter.
- A `SKIPPED` exit 0 looks like a pass in the run list; confirm a run evaluated live signals.
- GitHub `schedule` runs can fire most of an hour late, so a cron-liveness check needs a window of hours.

**Routing (CR13, CR31)**
- Do not repoint the `api.integritystudio.ai/*` wildcard — it would 404 every `obtool-api` route. Inventory and probe traps: [docs/api-reference.md](docs/api-reference.md#hostnames).
- No Workers route or Custom Domain can attach to a domain that is not a Cloudflare zone. Add `routes` only after the zone exists, or `deploy:prd` breaks.

**Auth0 (CR25, CR32, CR33, CR34)**
- `My App`'s `password` grant was removed 2026-10-07 (CR49): production ROPC is on 0 clients. Do not re-add it; sign-in is Universal Login (CR48).
- Do not re-add `implicit` or `password` to the dashboard SPA (it uses `loginWithRedirect`, auth code + PKCE), or ROPC to `AUTH0_MANAGER`.
- Client ids are display-truncated in listings. Look the full id up before PATCHing, or you strip grants off the wrong client.
- Enforcing MFA forces every user to re-enrol — an owner decision, not a config fix.
- Probe gated features with a real request body: an empty-body `POST /custom-domains` returns a 400 that never reaches the billing check, hiding the real 403.
- Never point an Auth0 `http` log stream at the OTLP ingest — it rejects every batch.

**Other**
- Never pass a token to the dashboard in a URL fragment or query (CR04). GitHub Pages can set no security headers, and the dashboard logs in itself.
- An invalid API key returning `401 Invalid JWT format` is by design (CR23: 401 for invalid credentials, 403 for valid-but-wrong-type), not a regression.
- Do not de-duplicate `obtool-ingest` (internal → R2 + D1) and `api-gateway`'s `/v1/ingest/otel` (customer-facing → Supabase) (CR16).

---

## Project Structure

```
lib/
├── config/content/   # Static content definitions (content.yaml models)
├── controllers/      # Business logic controllers
├── models/           # Data models
├── pages/            # Page widgets (40 pages)
├── routing/          # GoRouter configuration (45 routes)
├── services/         # External integrations (analytics, consent, contact, dashboard, provisioning)
├── theme/            # Design system (colors, decorations, spacing, typography)
├── utils/            # Utility functions
├── widgets/          # Reusable components
│   ├── common/       # Shared widgets
│   ├── consent/      # Cookie consent UI
│   ├── decorative/   # Visual elements
│   ├── docs/         # Documentation components
│   ├── modals/       # Dialog components
│   ├── navigation/   # Navigation components
│   └── sections/     # Page sections
├── app.dart          # Main App widget
└── main.dart         # Entry point

workers/
├── constants.ts      # Cross-worker constants (replay window, dead-letter retries, rate-limit and CSRF defaults)
├── docs/             # Quota Durable Object and webhook dead-letter architecture
├── lib/              # Shared library: HTTP, validation, schemas, auth, billing, API keys
│   ├── constants.ts  # Time constants (MS_PER_DAY)
│   ├── http/         # Request parsing, responses, error handling, shared CORS allowlist (CR46)
│   ├── types/        # Zod schemas (usage + OTEL, quota/billing, audit, Auth0 logs, request bodies, Supabase)
│   ├── validation/   # Validation helpers, error formatting
│   ├── test-helpers/ # Auth0 JWT, Supabase fetch and Durable Object state stubs
│   ├── billing.ts    # effectivePlan(), isEntitled(), PLAN_MIN_SEATS (CR37)
│   ├── entitlements.ts # Plan → entitlement projection (UA01)
│   ├── api-keys.ts   # obtk_ / int_live_ key parsing, hashing, verification
│   ├── auth.ts       # JWT verification against the Auth0 tenant's JWKS
│   ├── supabase.ts   # Minimal Supabase REST client
│   └── crypto.ts     # HMAC-SHA256 / SHA-256 helpers
├── contact-form/     # Contact form worker (Resend email, KV rate limiting, CSRF)
├── api-gateway/      # API Gateway worker (ingest, usage, org billing/keys/quota, staff admin reads, Auth0 log poller)
├── sender-worker/    # Provisioning sender: HMAC-signs /send events to receiver; signup-flow Stripe checkout
└── stripe-webhook/   # Stripe event handler (subscription lifecycle, checkout, dead-letter, Supabase sync)

scripts/              # Build/dev tooling, repomix generation
docs/                 # Architecture, routes, changelog, backlog
test/                 # Unit + widget tests (~94% coverage)
```

## Workers

**Shared Library**
- [workers/lib/](workers/lib/) — Shared HTTP, validation, and constants (shared test suite)
  - `constants.ts` — Shared time constants (MS_PER_DAY)
  - `http/` — request parsing (JSON, bearer token, query params, method assertion), response factories, error handling, and `cors.ts`: the one CORS allowlist every worker uses (CR46). Never `*` (a configured `"*"` is dropped), env-driven via `ALLOWED_ORIGINS_JSON`, `.`-anchored https preview suffix; an explicit `[]` denies every origin
  - `types/` — Zod schemas (usage events, OTEL spans, quota/billing, audit logs, Auth0 logs, request bodies, Supabase). Provisioning schemas live in `sender-worker/src/types.ts` (the `lib` copies were deleted in TS09)
  - `validation/` — Typed validation helpers, formatted error responses
  - `billing.ts`, `entitlements.ts`, `api-keys.ts`, `auth.ts`, `supabase.ts`, `crypto.ts` — plan and entitlement logic, API-key formats, Auth0 JWKS verification, the REST client and HMAC helpers. Cross-worker constants sit one level up in `workers/constants.ts`

**Workers**
- [workers/contact-form/](workers/contact-form/) — Cloudflare Worker handling contact form submissions (Resend email, KV rate limiting, CSRF, idempotency)
- [workers/sender-worker/](workers/sender-worker/) — Cloudflare Worker (`api-provisioning-sender`) exposing `POST /send` and `GET /health` (Zod v4 validation). Its ROPC routes `/signup`, `/signin` and `/forgot-password` were deleted by CR49 — sign-in is Auth0 Universal Login (CR48).
  - **Plan authority (CR37):** no route takes a plan from the caller. The receiver's first provision always creates `starter`, and `/send` strips any `tier`. `current_plan` is written only by `stripe-webhook` and operators, and enforcement reads `effectivePlan()` (`workers/lib/billing.ts`, mirrored in the receiver), where a paid plan counts only while `isEntitled(billing_status)`. **A contract-billed enterprise org needs `billing_status = 'active'` set by hand**, or it is held to starter limits.
  - **Forwarded to receiver:** `/send` events (`provision_api_key` is the only action) are HMAC-SHA256-signed and forwarded to the production receiver `api-provisioning-receiver` via the `[[services]]` binding; the receiver mints `obtk_` keys (the other format, `int_live_`, is api-gateway's — see below). `resolveOutboundSigningKey` **fails closed on all four misses** — `SIGNING_KEYS` + `ACTIVE_KEY_ID` are the only credential, `x-key-id` is sent unconditionally, and `SHARED_SECRET` is read by nothing. See CR29 above before changing any of that.
  - **Checkout is api-gateway's `POST /v1/orgs/:id/checkout-session`, never the sender.** The sender's `/create-checkout-session` was unauthenticated and resolved the org from a posted email, so anyone who knew a new user's email could check out first and fix that org's Stripe customer (the webhook links one only where `stripe_customer_id` is null). It is removed and answers 404. The gateway route takes the org from a membership-checked path parameter (owner only), never from the body; the paid-signup flow reaches it through `CheckoutPage` with the session's token and `/bootstrap`'s active org.
- [workers/api-gateway/](workers/api-gateway/) — Cloudflare Worker `api-gateway` at `api.integritystudio.dev`. Routes: `GET /health`, `POST /v1/ingest/events`, `POST /v1/ingest/otel`, `GET /v1/me`, `GET`/`POST /v1/me/team` (join the email-domain team org, CR54), `GET /v1/orgs`, `/v1/orgs/:id/*` (dashboard, billing-status, usage/summary, entitlements, quota/status, billing-portal, checkout-session, api-keys, `api-keys/:keyId/revoke` — the table is `src/lib/org-routes.ts`), `POST /bootstrap`, `GET /v1/admin/orgs` and `GET /v1/admin/orgs/:id/*`, `POST /v1/auth0-logs`, `POST /v1/internal/provision` (the Auth0 post-login Action's user provisioning, bearer `PROVISION_ACTION_TOKEN`). A 15-minute cron polls Auth0 logs into `auth0_logs` (CR40); dev has no cron.
  - **`/v1/admin/*` access is an active `owner` membership of the home org (`HOME_ORG_ID`) and nothing else** — the dashboard Worker's `isStaff` follows the same rule. Change both together; dev's `HOME_ORG_ID` is the dev project's own home org.
  - **`POST /v1/admin/orgs/:id/plan` charges a real customer.** It reprices the org's Stripe subscription and writes no plan: `stripe-webhook` writes `current_plan` when `customer.subscription.updated` arrives, so CR37's rule stands. Keep `proration_behavior: 'always_invoice'` with `payment_behavior: 'error_if_incomplete'`: with `create_prorations` Stripe grants the paid plan and collects nothing until renewal, a declining card included (sandbox, 2026-12-22). The Worker's key needs write access to Subscriptions and read access to Customers and Prices.
  - **Two API-key formats.** `obtk_` (sha256 of the whole token) is minted by the receiver and the Supabase edge functions, and is the only one `obtool-api`/`obtool-ingest` accept. `int_live_` (HMAC under `API_KEY_HMAC_SECRET`) is minted only by this gateway's `POST /v1/orgs/:id/api-keys` and authenticates **only here** (`workers/lib/api-keys.ts`).
- [workers/stripe-webhook/](workers/stripe-webhook/) — Cloudflare Worker handling Stripe events (subscription lifecycle, checkout sessions, dead-letter queue, Supabase sync)

## Testing Strategy

**Hybrid Testing for ProvisioningService** — Three layers without duplicating test maintenance:
1. **Unit Tests** (48 tests) — Real Dio over `MockHttpAdapter` (only the transport is faked), test retry logic and error handling
2. **Contract Tests** (25 tests) — Verify Dart shapes match TypeScript Zod schemas, no live calls, runs in standard CI
3. **Live Integration Tests** (10 tests) — Real HTTP calls to staging, guarded by `LIVE_TESTS` dart-define, optional CI job

**Key Pattern**: `test/helpers/mock_http_adapter.dart` fakes only the HTTP wire, so `validateStatus`, timeouts and JSON decoding run as in production. Queue per-attempt answers with `enqueueJson`/`enqueueError` for retry tests; `stubText` sends a non-JSON body.

**Mock Dependency Injection**: Use `setDioForTesting(dioWithMockAdapter(adapter))` to inject the test Dio (see provisioning_service.dart:~230).

## Flutter Canvas Limitations (E2E Testing)

Flutter Web renders to `<canvas>` via CanvasKit — DOM selectors cannot reach widget content. Workaround: wrap widgets with `Semantics(label: '...', button: true)` to expose ARIA labels, then use `page.getByLabel()` in Playwright. `SemanticsBinding.instance.ensureSemantics()` in `main.dart` enables the tree at startup. E2e tests must call `enableFlutterSemantics()` and gracefully skip on Flutter [#151929](https://github.com/flutter/flutter/issues/151929) when the tree fails to materialise. See `e2e/tests/docs-content.spec.ts` for the reference pattern.

**Applied in:** #111 (doc components), #114 (404 recovery), #117 (mobile hamburger menu)

## Repomix Context (docs/repomix/)

Choose the appropriate file based on the task:

- [token-tree.txt](docs/repomix/token-tree.txt) — file tree with token counts; use for navigation, finding files, estimating scope
- [docs-compressed.xml](docs/repomix/docs-compressed.xml) — compressed docs, CLAUDE.md, README (grep it, don't load it); use for broad docs search
- [repo-compressed.xml](docs/repomix/repo-compressed.xml) — compressed full source; use for a structural read of the whole repo
- [repomix.xml](docs/repomix/repomix.xml) — full lossless source; use only when exact code detail is needed (e.g. line-level edits, debugging)
- [repomix-docs.xml](docs/repomix/repomix-docs.xml) and [repomix-git-ranked.xml](docs/repomix/repomix-git-ranked.xml) — lossless docs (changelog excluded) and the whole repo ranked by git change frequency; grep only
- [gitlog-top20.txt](docs/repomix/gitlog-top20.txt) — git history of the most-changed files
- [tests-compressed.xml](docs/repomix/tests-compressed.xml) — compressed test suite (Flutter + Workers); use when writing or reviewing tests
- [repomix-workers.xml](docs/repomix/repomix-workers.xml) — lossless Cloudflare Workers source, wrangler/vitest config, and worker docs (tests excluded); use when changing routes, bindings, schemas, or deploy config

## Deployment Strategy

### Worker Deployment

All Cloudflare Workers use **Doppler for secret management**. Each worker has two deployment scripts, and they publish to **two different Workers**:

**Development (Local)**
```bash
npm run deploy      # wrangler deploy --env dev → <worker>-dev, reachable at its workers.dev URL
```

**Production (CI/CD)**
```bash
npm run deploy:prd  # wrangler deploy (top-level config) → the live worker; requires a Doppler prd token
```

Deploy targets are set by the **wrangler environment**, not by Doppler: Doppler chooses which secrets get injected; `--env dev` chooses which Worker gets written. Conflating them was CR02 — before 2026-07-27 both scripts ran a plain `wrangler deploy`, so a local `npm run deploy` published straight over production.

The top-level block of each `wrangler.toml` **is** the production config; `[env.dev]` is the dev overlay. Three consequences before editing one:
- `deploy:prd` must never pass `--env`. A named environment renames the Worker (`sender-worker` → `sender-worker-production`), which orphans its Durable Object namespaces, routes, and crons.
- Wrangler does not inherit `durable_objects`, `services`, `vars`, `kv_namespaces`, `r2_buckets`, `d1_databases`, or `queues` into a named environment. Add one at the top level and you must repeat it under `[env.dev]` or the dev Worker silently loses the binding.
- **`routes` and `triggers` are the opposite — they ARE inherited, and omitting them is dangerous.** A named environment with no `routes` key inherits the production routes and binds them to the dev Worker (on 2026-07-27 that handed `api.integritystudio.ai/v1/*` to the secret-less `api-gateway-dev`). Only an explicit `routes = []` (and `crons = []`) detaches a dev environment. The two rules pull in opposite directions: **repeat bindings, empty routes and triggers.**

Both rules are enforced by `workers/lib/deploy-environments.test.ts`.

**Pointing the Flutter app at the dev workers**
```bash
flutter run -d web-server --release --web-hostname localhost --web-port 8080 \
  --dart-define=SENDER_WORKER_URL=https://sender-worker-dev.alyshia-b38.workers.dev \
  --dart-define=API_GATEWAY_URL=https://api-gateway-dev.alyshia-b38.workers.dev \
  --dart-define=CONTACT_API_URL=https://integrity-studio-contact-dev.alyshia-b38.workers.dev \
  --dart-define=AUTH0_DOMAIN=dev-njjmghdzm23uy0p7.us.auth0.com \
  --dart-define=AUTH0_CLIENT_ID=w4KMCpBAhSCnKjRlF7bWAycefJGwetya
```
Without these the app uses the compile-time defaults in `lib/services/`, which point at the **production** workers and the **production** Auth0 tenant — including in `ci.yml`, which builds with no `--dart-define`. The Auth0 pair must move with the workers: `api-gateway-dev` trusts only the dev tenant, so a prod-tenant token gets 401 there. Sign-in is Auth0 Universal Login (CR48), and the dev SPA client allows only `http://localhost:8080/callback` (and `:5173` for the dashboard repo), hence the fixed port; `--release` because debug mode injects inline scripts the CSP blocks.

**Environment isolation** (status 2026-08-03; proofs and holdings in the `cloudflare-deploy-notes` runbook, [in git history](#deleted-runbooks)):
- Doppler `dev` is data-isolated from `prd` — its own Supabase project (`tumhmtshahktumhqqamk`), Auth0 tenant (`dev-njjmghdzm23uy0p7`), HMAC secret, and Stripe sandbox. Verify with `npm run check:env-isolation` (PASSES; re-run rather than trust). Since W09 (2026-08-08) it checks a named list (24 names on 2026-09-28) *and* classifies every name byte-identical across both configs, failing on any it cannot account for — that sweep immediately found five more, including a `dp.st.prd.` Doppler service token sitting in `dev`, which reads the whole production store. ⚠️ **Eleven names are ACCEPTED on the 2026-09-28 run**: nine Cloudflare/wrangler credentials that cannot be environment-scoped at all (D1, Workers Scripts, R2 and Pages have no per-resource selector; wrangler OAuth is per-user), and two production smoke-test logins kept in both configs by owner decision. They are recorded per name in code with a reason and printed every run — not silently excluded.
- The `*-dev` workers hold those dev credentials. `SHARED_SECRET` is no longer withheld because it no longer exists anywhere (CR29 step 3). `sender-worker-dev`'s `RECEIVER` binds `api-provisioning-receiver-dev`, not production — repointed 2026-08-07 when the dev receiver was stood up (CR02 item 5, cleared), and guarded by the "dev never binds a production service" assertion in `workers/lib/deploy-environments.test.ts`.
- **Never push `prd` values into a `*-dev` worker.** Isolation is free on all three vendors (verified 2026-08-02: Supabase 2 free projects per owner, Auth0 extra tenants free, Stripe sandboxes free), so cost never justifies sharing. **`dev` must never receive a copy of a `*_live_` key** — the `rk_live_` in prd being correct least-privilege practice is exactly what makes copying it tempting.
- Deploy auth: `wrangler` authenticates with **`CLOUDFLARE_API_TOKEN`** — `npm run deploy` injects it from Doppler `dev`, `deploy:prd` from `prd`, and the two values are distinct. But dev's token is account-wide in scope (it can reach every production script), so what stops `npm run deploy` hitting production is `--env dev` plus the test asserting it; **separate Cloudflare accounts with pinned wrangler profiles are the only structural fix** (CR11 step 8). `CLOUDFLARE_WORKER_TOKEN` is read by nothing in this repo. Full audit: the same runbook.

#### Doppler Configuration
- **Project**: `integrity-studio`
- **`dev`**: a separate environment as of 2026-08-03 (see isolation above)
- **`prd`**: production deployments, secret rotation, sensitive operations
- **`stg`**: exists but is **empty** — every credential is unset

Worker runtime secrets are **not** supplied by Doppler. `wrangler deploy` does not turn ambient env vars into Worker secrets; those are set per worker with `wrangler secret put`. Doppler's role at deploy time is to provide `CLOUDFLARE_API_TOKEN`. Check what a worker actually has bound:
```bash
npx wrangler secret list --name <worker>          # or --env dev
```

**Read Doppler values with `doppler secrets get --plain`, not `doppler run`.** On 2026-07-27 `doppler run` served a stale value from the `~/.doppler/fallback/` cache that `secrets get --plain` (and the upstream API) contradicted. Two traps compound it: `sh -c 'echo -n "$V"'` prints the literal `-n ` under POSIX `sh` — use `printf '%s'` — and a prefix alone is weak evidence. Fingerprint instead, which never prints secret material:
```bash
v=$(doppler secrets get NAME --project integrity-studio --config prd --plain | tr -d '\n')
printf 'len=%s sha=%s\n' "${#v}" "$(printf '%s' "$v" | shasum | cut -c1-12)"
```
When binding a secret to a Worker, pipe that captured value into `wrangler secret put` rather than letting `doppler run` inject it. `doppler run` remains the right way to inject `CLOUDFLARE_API_TOKEN` into a deploy — the prohibition is on reading a value back through it.

**Sample twice before concluding a binding is bad.** Cloudflare rolls new versions and config out over seconds, and a single-shot probe on the wrong side of the rollout reads as "the secret was written wrong" when it wasn't (incident in the `cloudflare-deploy-notes` runbook). Re-probe, preferably in a loop, before diagnosing.

#### Worker Deployment Overview

| Worker | Purpose | Production Worker | Dev Worker (`--env dev`) | CI/CD |
|--------|---------|-------------------|--------------------------|-------|
| **sender-worker** | HMAC-signs `/send` events to receiver; signup-flow Stripe checkout | `sender-worker` | `sender-worker-dev` | ✓ Yes (main) |
| **api-provisioning-receiver** | Verifies signed requests, persists to Supabase (production receiver) | `api-provisioning-receiver` | — (separate repo) | ✓ Yes (separate repo) |
| **stripe-webhook** | Handles Stripe subscription events | `stripe-webhook` | `stripe-webhook-dev` (no cron) | — |
| **contact-form** | Processes contact form (Resend, KV rate limit) | `integrity-studio-contact` | `integrity-studio-contact-dev` (own KV namespace) | — |
| **api-gateway** | API gateway: ingest, org billing/keys/quota, staff admin reads, `POST /bootstrap`, Auth0 log poller cron | `api-gateway` | `api-gateway-dev` (own DO namespace, no cron) | — |

`bootstrap-worker` was removed 2026-07-31 (CR26); a `bootstrap-worker-dev` Worker may still linger in the account with zero secrets bound.

**Note:** `sender-worker` reaches the receiver via a service binding — `service = "api-provisioning-receiver"` in `workers/sender-worker/wrangler.toml` (the source of truth). The production receiver lives in the separate `observability-toolkit` repo and is deployed from there; pushing that repo's `main` auto-deploys it when its tests are green.

### GitHub Actions CI/CD

**Flutter:** CI pins Flutter `3.50.3` (was 3.47.5 until 2026-12-16) (`subosito/flutter-action`, three jobs). Import Material from `package:material_ui/material_ui.dart` — `package:flutter/material.dart` is deprecated from 3.47 and floods `flutter analyze` (177 issues, fixed 2026-12-16 by adding `material_ui` as a direct dependency). `material_ui` needs Flutter ≥3.47.0, so do not pin CI below 3.47.

**Coverage Pages job (`deploy-coverage`, BD01):** `continue-on-error`, so a failure never reddens CI. It failed intermittently with `No artifacts named "github-pages"` after a successful upload; a 15 s wait before `deploy-pages` was added as a guess at an artifact-visibility race and is **unverified** until a run passes. Re-running the failed job does not recover it — push or `workflow_dispatch` instead.

`.github/workflows/ci.yml` runs on push to `main`: all tests must pass, then it deploys `sender-worker` (the only worker on CI — the others deploy manually with `npm run deploy:prd`) and the Flutter web build. `migration-replay-check.yml` replays the migration set onto an empty database, also `main`-only. Secrets: `DOPPLER_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.

**Deployment safety:**
- `npm run deploy` targets `--env dev`, so a local deploy cannot overwrite a production worker (enforced by `workers/lib/deploy-environments.test.ts`)
- All workers have `deploy:prd` for emergency hotfixes; `deploy:prd` uses `--config prd`, never `dev`
- E2E tests use `--config dev`, which is isolated from prod as of 2026-08-03 (`npm run check:env-isolation`)
- `doppler.json` was scrubbed from git history (2026-07-29), credentials rotated, and the on-disk copy deleted (CR01, done 2026-08-17) — but **rotated is not revoked**: two revocations are still unconfirmed (see CR01 above)

### Deployment Checklist

**Before `npm run deploy:prd`**:
1. Verify branch: `git status` (should be on a feature branch or main)
2. Run tests: `npm test` or targeted test suite
3. Nothing to export: `deploy:prd` runs `doppler run --project integrity-studio --config prd`, so a Doppler CLI login is enough

**After deploy**:
1. Confirm the new version: Cloudflare Workers dashboard, or `npx wrangler deployments list --name <worker>`
2. Probe `GET /health` — `sender-worker`, `api-gateway` (`https://api.integritystudio.dev/health`) and `stripe-webhook` (expect `priceToPlanEntries` > 0) have one; `contact-form` does not. `npm run test:e2e` is not a deploy check: it runs locally with every outbound call mocked
3. Check worker logs: `npm run tail` (every deployable worker has it; it tails production, `npm run tail -- --env dev` for dev)

### Secret Rotation

**Prd secrets** are rotated on a schedule. Read values with `doppler secrets get --project integrity-studio --config prd --plain` and fingerprint them (recipe above), then bind with `wrangler secret put` — **not** with `doppler run`, which has served a stale cached value. And a rotation is not a revocation: the superseded credential stays live until it is explicitly deleted at the provider.

**Checking whether a slot exists — `doppler secrets` and `doppler secrets get` differ by one word and by every value in the config.** Measured on CLI `3.76.1` ([[W07]]):

| Command | On a missing name | Prints values? |
|---|---|---|
| `doppler secrets get NAME … --plain` | `Doppler Error: Could not find requested secret`, exit 1, **empty stdout** | only the one requested |
| `doppler secrets … --only-names` | n/a — lists names | **no** |
| `doppler secrets …` (bare, no `get`) | n/a — lists everything | **yes — 500 lines, every value inline** |

Use `--only-names` to answer "does this slot exist". The bare list form is the one that dumps a whole config into your terminal or an agent's transcript; no script or workflow in either repo calls it, and none should.

⚠️ **The real hazard in the `get` form is the opposite of a dump: it is silence.** Every call site here wraps it as `$(doppler secrets get … --plain 2>/dev/null || true)`, which is deliberate — the consuming script decides whether to skip. But it means a **missing or renamed slot yields an empty string, not an error**, so a credential that quietly stops resolving looks identical to one that was never configured. Any new consumer must check for empty and say which it is; `check-worker-signals.sh` distinguishes them (absent → skip, present-but-broken → exit 2) and is the pattern to copy.

See `.github/workflows/ci.yml` for the current production deployment configuration and secret injection.
