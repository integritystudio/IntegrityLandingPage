# Worker health signals

The signals worth alerting on for the Workers this repo deploys, where each one
comes from, and what "bad" looks like. This is [`BACKLOG.md`](BACKLOG.md) **W04
step 2**; step 3 (dashboard) and step 4 (alert channel) consume it.

Evaluate SIGNALS 1–5 and 7 with:

```bash
CLOUDFLARE_API_TOKEN=$(doppler secrets get CLOUDFLARE_API_TOKEN --project integrity-studio --config prd --plain) \
CLOUDFLARE_ACCOUNT_ID=$(doppler secrets get CLOUDFLARE_ACCOUNT_ID --project integrity-studio --config prd --plain) \
SUPABASE_URL=$(doppler secrets get SUPABASE_URL --project integrity-studio --config prd --plain) \
SUPABASE_SERVICE_ROLE_KEY=$(doppler secrets get SUPABASE_PROVISIONING_KEY --project integrity-studio --config prd --plain) \
  npm run check:worker-signals
```

SIGNAL 6 is a **separate script with no Cloudflare dependency**, run first by the
same workflow:

```bash
GH_TOKEN=$(gh auth token) npm run check:workflows-active
```

The split is deliberate. `check-worker-signals.sh` exits 0 early when Cloudflare
credentials are absent, and SIGNAL 6 is the check that catches checks which have
stopped running — it must not sit behind a credential path that can itself fail.

Exit 0 = all within threshold, 1 = a breach, 2 = the check itself failed. With no
Cloudflare credentials it prints `SKIPPED` and exits 0, matching
`check-migration-drift.sh` — a check that fails for a known, non-actionable reason
is one nobody reads.

The companion surface is `npm run dashboard:workers`
([`scripts/worker-dashboard.sh`](../scripts/worker-dashboard.sh), W04 step 3):
the same GraphQL source rendered for reading rather than gating, over a 7-day
default window, with a resource-headroom panel that turns SIGNAL 3 from lagging
into leading. Read it when this check fails. It never fails a build. What to do
on each breach, and how to prove the alert reaches a person: [Runbook](#runbook).

**It reports a window, not a live state.** The default window is one day, so a
breach that has already been fixed keeps failing until it ages out — the
contact-form exceptions below are dated 2026-07-30 and continued to fail the
check after the fix shipped on 07-31. That is deliberate (a fault that happened
yesterday is still worth knowing about), but before treating a failure as ongoing,
break it down by day rather than assuming it is current.

> **Note the Doppler slot name.** The service-role key lives in
> `SUPABASE_PROVISIONING_KEY`, not `SUPABASE_SERVICE_ROLE_KEY`. The latter is the
> *Worker binding* name and does not exist as a Doppler slot in `prd`.

---

## Why this is not built on error rate

Error rate would not have caught the outage that motivated it.

`stripe-webhook`'s reconciliation cron ran ~96×/day for four months reporting
`status: success` with `errors: 0` while doing **nothing at all**. Its Supabase
client threw on unbound secrets, and `fetchPendingDeadLetters` caught that and
returned `[]`, so the loop had nothing to iterate and the invocation completed
cleanly. Invocation count was normal. Error count was zero. The only telemetry
that distinguished broken from working was **subrequest count**, which sat at
exactly 0 until secrets were bound and then rose to ~1.00 per invocation:

| Date | Invocations | Errors | Subrequests |
|---|---|---|---|
| 2026-07-20 → 07-27 | 91–102/day | 0 | **0** |
| 2026-07-28 | 101 | 0 | 86 |
| 2026-07-30 | 99 | 0 | 94 |

The generalisable failure signature is **"succeeded while making no outbound
calls"**, and SIGNAL 2 below is what watches for it. See BACKLOG.md CR20.

This matters beyond one cron. A Stripe event whose handler fails is dead-lettered
and answered 200 (since sign-up review S5, 2026-12-09; before that, [[CR21]]
answered 2xx before processing at all), so the cron is that event's only retry
path and Stripe will not tell you it was lost.

---

## Data sources, and where they disagree

Three sources, and they do not agree with each other. Knowing which is
authoritative for what is the difference between a dashboard and a wrong
dashboard.

| Source | Good for | Caveat |
|---|---|---|
| **GraphQL `workersInvocationsAdaptive`** (`/client/v4/graphql`) | Counts and rates: requests, errors, subrequests, outcome status, per worker per day | No message bodies. This is the authoritative source for *rates*. |
| **Workers Logs** (`POST /accounts/{id}/workers/observability/telemetry/query`) | Individual events: log lines, cron expressions, request paths, levels | **Incomplete and shorter-lived.** See below. |
| **Supabase PostgREST** | Queue depth (`webhook_dead_letters`) | Application state, not telemetry. RLS-bypassing key required. |

**The two Cloudflare sources disagree, measured 2026-07-31.** For
`integrity-studio-contact`, GraphQL reported 34 invocations in 24h and 3
`scriptThrewException` on 2026-07-30, while a Workers Logs query over **72
hours** returned only 10 events, none of them an exception. Two reasons compound:
Workers Logs only captures from the moment `observability` was enabled on a
Worker — for `api-gateway` and `integrity-studio-contact` that was the
2026-07-30 deploy, so nothing before it exists — and its retention is shorter
than the analytics rollup's.

**Consequence for step 3:** build rate panels on GraphQL. Use Workers Logs for
drill-down only, and do not conclude "no errors" from an empty log query — the
contact-form exceptions are invisible there while GraphQL counts them.

A token note: an account-owned Cloudflare token verifies only at
`/accounts/<id>/tokens/verify` and returns `Invalid API Token` from the user
endpoint. That is not a broken token. It needs **Account Analytics Read** for
GraphQL and **Workers Observability Read** for SIGNAL 7's Workers Logs query; the
`prd` token held both on 2026-12-09.

---

## The signals

Thresholds live at the top of
[`scripts/check-worker-signals.sh`](../scripts/check-worker-signals.sh) as named
constants; the values below mirror them.

### SIGNAL 1 — unhandled exceptions

`status: scriptThrewException`, threshold **0**.

A throw that escaped the handler. The caller got a Cloudflare `1101`, not an
application error response, so it is invisible to any check that reads response
bodies. Distinct from a 4xx/5xx the Worker chose to return.

### SIGNAL 2 — a cron that runs but does no work

Two paired checks on cron-driven Workers, currently `stripe-webhook` (`*/15`, 96/day):

- **Invocation floor** — fewer than 75% of the expected count means the cron is not firing.
- **Subrequest ratio** — below **0.5** means it is firing but not reaching its database.

The ratio is the one error rate cannot replace. A reconciliation tick issues at
least one Supabase read; a tick that issues none did nothing, however green it
looks. Applies to any future cron, not just this one.

### SIGNAL 3 — resource exhaustion

`status: exceededResources`, threshold **0**.

The isolate was killed for exceeding CPU or memory. No handler code ran, so
neither application logs nor response codes exist for these — they are only
visible in the invocation rollup.

**This signal is lagging: it counts kills that already happened.** The leading
form of it is on the dashboard (`npm run dashboard:workers`), which compares
cpuTime **p99 against each Worker's configured `cpu_ms`**. A Worker whose p99 has
climbed to 90% of its limit is not yet breaching this signal and is already about
to. Measured 2026-08-08, `obtool-ingest` sat at **p99 744 ms against a 500 ms
limit — 149%** — so its top percentile of invocations had been killed daily since
2026-07-26, which is precisely the shape this threshold reports only after the
fact.

The limit is read from the deployed script's settings endpoint, not from a
`wrangler.toml`, so the comparison cannot drift from what is actually running.

### SIGNAL 4 — cross-repo receiver health

`api-provisioning-receiver` runs the same exception and exhaustion checks, but
**reported only, never failing the build**. `sender-worker`'s `/send` terminates
there, so a receiver failure breaks provisioning exactly as a sender failure
would — but it deploys from the `observability-toolkit` repo and this one cannot
fix it. Reporting it stops the failure being misattributed to the sender.

> 🔴 **What this check does NOT watch: `obtool-ingest`.** Measured 2026-08-08 —
> the string appears **zero times** in `check-worker-signals.sh`. `OWNED` is the
> four Workers this repo deploys and `FOREIGN` is `api-provisioning-receiver`
> alone. The **dashboard** covers `obtool-ingest` (it is in `OTHER_WORKERS` in
> `worker-dashboard.sh`); the **alert** does not.
>
> That gap is not hypothetical. `obtool-ingest` was killed for
> `exceededResources` 9–12 times an hour for days — SIGNAL 3's exact failure
> mode, threshold 0 — and nothing here would have said a word. It was found by
> someone opening the dashboard, which is the difference between a dashboard and
> an alert.
>
> **Do not fix this by adding it to `OWNED` or `FOREIGN`.** `FOREIGN` is
> report-only by design, so it would print a line and still email nobody;
> `OWNED` would fail this repo's build for a fault it cannot repair, which is the
> thing `FOREIGN` exists to prevent. The right home is `observability-toolkit`,
> which deploys the Worker and currently has no scheduled alerting at all —
> tracked there as `INGEST-CPU-STARVATION`.

### SIGNAL 5 — dead-letter queue depth

`webhook_dead_letters`, thresholds: **pending > 10**, **abandoned > 0**.

- **pending** — awaiting retry. Sustained depth means the cron is not draining.
- **abandoned** — retries exhausted. Requires a manual Stripe replay; nothing recovers these automatically.

Optional; skipped without Supabase credentials. This is the signal CR27 proved
necessary: the first real Stripe traffic this account ever saw dead-lettered all
three events on two four-month-old defects, and nothing alerted.

### SIGNAL 6 — a workflow that has stopped running

Every `.yml`/`.yaml` under `.github/workflows/` must report `state: active` on
GitHub. Threshold: **any non-active state**. Run by
`scripts/check-workflows-active.sh`, and deliberately the **first** step of
`worker-signals.yml` — before Doppler — because a check that catches checks which
have stopped running must not sit behind a credential path that can itself fail.
`check-worker-signals.sh` exits 0 early when Cloudflare credentials are absent,
and folding this into it would have inherited that.

Unlike every other signal here, this one watches GitHub rather than a Worker, and
it watches the **files** rather than a list. Adding a workflow enrols it
automatically; deleting one retires it. A pinned list would need editing on every
change, which is how a guard decays into a formality.

This is the signal W11 needed and did not have. `e2e.yml` ran nightly through
2026-06-09 and then produced **nothing** until 2026-08-08 — no `schedule` runs and
no `push` runs — while `ci.yml` recorded **71** runs over the same window from the
same pushes to the same branch. Both of W11's recorded candidates are refuted by
that pair: cron suspension stops only `schedule` events, and "no qualifying push
reached `main`" is contradicted by ~270 commits. The workflow was **disabled**.

**A disabled workflow is the quietest failure in this document.** It produces no
runs, no failures, and no notifications — there is nothing to alert on, because
nothing happens. Two months of Playwright coverage were absent and the only
symptom was two tests going stale unnoticed. It also covers the `disabled_inactivity`
state that CR20 flags as a standing risk to `worker-signals.yml` itself, so this
check partly watches its own host.

Skipped without `GH_TOKEN` (absent → skip); a token that fails exits **2**.

### SIGNAL 7 — `ALERT` lines in Workers Logs

Any Workers Logs line starting `ALERT ` in the last **26 hours**, threshold **0**
for a Worker this repo deploys. From any other Worker it is reported as a note.
The window is longer than a day because GitHub can start the scheduled run most of
an hour late.

A Worker writes `ALERT <kind> <json>` (`workers/stripe-webhook/src/alert.ts`) for a
condition an operator must act on. This turns those lines into the job-failure
email. `stripe-webhook` writes most of them; `api-gateway` writes one
(`quota_fail_open`, written 2026-12-10, not deployed):

| Kind | Meaning |
|---|---|
| `stripe_dead_letter_write_failed` | A handler failed and its dead letter could not be written; the Worker answered 500, so Stripe is retrying it |
| `stripe_dead_letter_abandoned` | A dead letter's last retry failed, or it has no handler. SIGNAL 5's `abandoned > 0` sees the same rows from the database |
| `stripe_reconcile_failed` | The daily comparison with Stripe (`30 6 * * *`) could not run |
| `stripe_reconcile_drift` | The database and Stripe disagree about a subscription (sign-up review S5) |
| `stripe_unmapped_price` | An entitled subscription's price is in no `plans` row; the org was set to `starter` and the event dead-lettered, so it retries once the price is added (S7). Every unmapped write, entitled or not, is also a Sentry error once `SENTRY_DSN` is bound on `stripe-webhook` |
| `stripe_charge_refunded` | A charge was fully refunded; the subscription is still billed and the org keeps its plan until someone cancels it in Stripe (S6) |
| `stripe_dispute_opened` | A charge is disputed; respond in Stripe before the deadline (S6) |
| `stripe_dispute_lost` | A dispute was lost; the subscription is still billed and the org keeps its plan until someone cancels it in Stripe (S6) |
| `stripe_customer_deleted` | A Stripe customer linked to an org was deleted; clear the org's `stripe_customer_id` (S6) |
| `stripe_starter_customer_failed` | The starter-customer run (`5,20,35,50 * * * *`, on only while `STARTER_CUSTOMERS_SINCE` is set) stopped at `step`. `config`: the var is not a time, or `STRIPE_SECRET_KEY` is unbound. `plan_price`: `plans` has no starter price. `create_customer` / `create_subscription`: Stripe refused, usually a restricted key without write on Customers or Subscriptions; the org is untouched and the next run retries it. `link_customer`: the subscription exists but the org did not take the customer; if the error says the org is linked to another customer, cancel `subscriptionId` in Stripe |
| `quota_fail_open` | `api-gateway`: `enforceOrgQuota` admitted the request uncounted, either because the quota Durable Object could not answer (`reason: quota_unavailable`) or because the org's plan could not be read from Supabase, so no reservation was sent (`reason: plan_unreadable`); the edge rate limit still ran. One line per org per 5 minutes per isolate, with `suppressedSinceLast`; `rateLimitKvBound` says whether that edge limit is shared across isolates. Logged at `console.warn`, since the request was served (`workers/api-gateway/src/lib/quota-fail-open.ts`) |

It reads Workers Logs, which [can miss events](#data-sources-and-where-they-disagree).
An empty result is not proof that nothing was logged. Where a fault has a durable
record, a signal reads that instead (SIGNAL 5 for abandoned dead letters).
`stripe-webhook` sets no `head_sampling_rate`, so its logs are not sampled. At most
100 events are fetched per run, and a breach says "at least" when it reaches that.

Verified 2026-12-09:
- against production, where it found 0 lines (nothing that emits them was deployed);
- in a scratch copy with the prefix swapped for `[auth0-log-poller]`, an api-gateway
  line, where it breached with exit 1.

New ALERT-writing code needs no change here: any Worker's line is found by its prefix.

### Not yet implemented

Named so they are not mistaken for covered:

- **`/send` error-rate split by code.** `ERROR_CODE.RECEIVER_ERROR`, `INTERNAL_ERROR` and the 502 "receiver-worker unreachable" path are distinguishable only in response bodies, which neither Cloudflare source records. Needs a counter emitted from the Worker.
- **Receiver 401 spikes** — signature or replay failures, i.e. attack or key-rotation drift. Cross-repo.
- **Provisioning latency.** GraphQL exposes wall-time quantiles; no threshold has been chosen, and picking one before there is real traffic would be inventing a number.
- **Auth0 / Supabase call failures** as distinct from the invocation failing.
- **Auth 429 rate** on `/signup` and `/signin` — brute-force indicator, now that `RATE_LIMIT_KV` is live (CR03).

---

## Runbook

Daily alerting runs from
`.github/workflows/worker-signals.yml` at `37 8 * * *`; a failing job sends
GitHub's notification email to the repo owner. Run it by hand with the commands
at the top of this file. The CI workflow calls `bash scripts/check-worker-signals.sh`
directly, which is equivalent.

`check:worker-signals` reads the Cloudflare GraphQL API. The account-owned token
(`cfat_` prefix) verifies only at `/accounts/<id>/tokens/verify` and needs
**Account Analytics Read**; a `403` is a scope problem, not an expired token.

### Proving the alert channel

**The alert is a job-*failure* email, so a passing run tells you nothing about
whether anyone would be told.** Verified end to end on 2026-08-08 by failing it on
purpose:

1. Set `MIN_SUBREQUEST_RATIO` in `scripts/check-worker-signals.sh` from `0.5` to
   `99`. `stripe-webhook`'s real ratio is ~1.00, so this breaches exactly once.
2. `gh workflow run worker-signals.yml` — deterministic, unlike waiting for the
   schedule.
3. Confirm it failed for the intended reason:
   `FAIL: 1 signal(s) breached — stripe-webhook: subrequest ratio 1.00 below 99.00`, exit 1.
4. Confirm GitHub raised a notification (`gh api notifications`, `ci_activity` /
   `CheckSuite`). Capture the count before the test, or a new entry is
   indistinguishable from the backlog.
5. Confirm a human received the email. The API shows what GitHub created, not what
   reached an inbox.
6. **Revert the threshold and verify the revert** (`git diff` empty, check exits 0).
   A threshold left at 99 fails every run and trains the owner to ignore the alert.

`workflow_dispatch` proves the channel, **not the schedule** (the CR20 conflation).
Confirm one `schedule`-triggered run in `gh run list --workflow worker-signals.yml`
(the `event` column) before treating the daily job as live.

### The dashboard

`npm run dashboard:workers` (same credentials, same `SKIPPED` behaviour;
`DASHBOARD_WINDOW_DAYS=30` widens the default 7-day window). It never exits
non-zero on an unhealthy reading — 0 rendered or skipped, 2 only if the API call
failed — because a gate that also tries to be a dashboard accumulates thresholds
nobody wants to fail a build on.

| Panel | What it answers |
|---|---|
| Provisioning path | Is `sender-worker` → `api-provisioning-receiver` healthy end to end? Both on one panel, because a receiver failure looks like a sender failure otherwise. |
| Other production workers | Invocations, failure %, subrequest ratio, non-`success` status split per Worker. |
| Daily trend | Sparklines of successes and failures; each row is scaled to its own peak, so compare heights within a row only. |
| Resource headroom | cpuTime p50/p99 against each Worker's configured `cpu_ms`, memory p99 against the 128 MiB ceiling. |

The resource panel is the point: a Worker killed for CPU never runs handler code,
so it throws nothing and logs nothing. CPU limits and the observability setting are
read live from each script's settings endpoint, so they cannot drift from what is
deployed, and the observability read separates "idle" from "dark".

### What each breach means

- **SIGNAL 1 — `scriptThrewException`.** The caller got a Cloudflare `1101`. Read
  Workers Logs for the event; every handler logs `worker_uncaught_exception` with
  the stack. If logs do not settle the cause, wait for a recurrence rather than guess.
- **SIGNAL 2 — `stripe-webhook` subrequest ratio low.** The cron ran but did not
  reach Supabase. Check that `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are
  bound (`GET /accounts/<id>/workers/scripts/stripe-webhook/settings`). Below 75%
  of the expected 96 invocations a day, the `*/15` cron itself has stopped.
- **SIGNAL 3 — `exceededResources`.** No handler code ran. Look for a recent change
  that raised CPU or memory; for `stripe-webhook`'s cron, a large dead-letter queue
  producing an oversized Supabase response.
- **SIGNAL 4 — receiver exceptions or exhaustion.** Reported, never fails this
  build: the receiver deploys from `observability-toolkit`, so file it there. If
  sustained, key provisioning fails with a `502` or `500` from the sender.
- **SIGNAL 5 — pending dead letters high.** The cron is not draining. Confirm it runs
  (SIGNAL 2); if it does, the handler fails after claiming — look for `CRITICAL`
  lines in `stripe-webhook` logs. Pending rows recover once the cron is healthy.
- **SIGNAL 7 — `ALERT` lines.** The breach prints up to five lines; each carries its
  JSON detail. `stripe_dead_letter_write_failed`: Stripe is retrying, so check
  Supabase is reachable and watch for the retry to succeed. `stripe_dead_letter_abandoned`:
  as SIGNAL 5's abandoned case below. `stripe_reconcile_failed`: usually
  `STRIPE_SECRET_KEY` (unbound, revoked, or lacking Subscriptions read).
  `stripe_reconcile_drift`: read `kind` in the detail. `stripe_subscription_without_org`
  is a duplicate payment to cancel and refund. `subscription_not_live_in_stripe` is a
  lost cancellation, so downgrade the org. A status or plan mismatch means the
  webhook missed an event; resend it from the Stripe Dashboard. The check reports and
  never repairs, so a drift fails every run until someone fixes it.
- **SIGNAL 5 — abandoned dead letters above zero.** Retries are exhausted. Resend
  the event from Stripe Dashboard → Developers → Webhooks; if the Worker
  dead-letters it again, reset the `webhook_dead_letters` row to `status = 'pending'`,
  `retry_count = 0` for the next `*/15` tick.

---

## First run, 2026-07-31

The check found two live failures on its first execution, which is the argument
for it existing.

**🟠 `integrity-studio-contact` — 3 `scriptThrewException` on 2026-07-30**, out of
34 invocations (~9%). The contact form is the site's only lead-capture path, so
these plausibly cost three submissions.

**The root cause is still unidentified, and is recorded that way rather than
guessed at.** The exceptions predate observability being enabled on that Worker,
so no log line survives them, and reading every unguarded path in the handler
against the *deployed* configuration did not produce a candidate that throws:
`checkRateLimit` catches its own KV faults, `validateCsrfToken` validates every
input before reaching crypto, and `getAllowedOrigins` falls back to defaults on
bad JSON. `ALLOWED_ORIGINS_JSON` is not bound in production at all, so the
empty-allowlist path below could not have fired there either.

**What was fixed is the reason they were undiagnosable.** The `fetch` handler had
no outer try/catch: the body parse onward was covered, but the prologue — CORS
resolution, CSRF generation and validation, rate limiting — was not, and neither
was the `Response` construction inside the body handler's own `catch`. Anything
thrown there escaped as a Cloudflare `1101`: no CORS headers, so a browser
reports it as a CORS failure rather than a server error, and no log line. Now
every path returns a 500 that carries CORS headers and the request ID, and logs
`worker_uncaught_exception` with the error, stack, method and origin. A
recurrence will be diagnosable; this one cannot be.

Fixed alongside it: `buildCorsHeaders` put `allowedOrigins[0]` straight into the
`access-control-allow-origin` header, which is `undefined` when
`ALLOWED_ORIGINS_JSON` is `"[]"` — valid JSON, and an array, so it passes every
existing guard. The header is now omitted instead, which is what an empty
allowlist means. Not the production cause, but the same failure class.

**Live since 2026-07-31**, version `d40e7988`, confirmed by finding
`worker_uncaught_exception` in the deployed bundle rather than by inferring it
from a clean deploy. Until the next occurrence there is nothing further to learn
from this finding — the diagnostic path now exists, and that is the deliverable.

**🔴 `obtool-ingest` — ~90% of invocations failing `exceededResources`**, ongoing,
and it is *not* deployed from this repo (`observability-toolkit`). Its `*/5` cron
fails essentially every run:

| Date | success | exceededResources |
|---|---|---|
| 2026-07-26 | 26,613 | 185 |
| 2026-07-27 | 4,045 | 154 |
| 2026-07-28 | 70 | 241 |
| 2026-07-29 | 31 | 257 |
| 2026-07-30 | 29 | 273 |

Successful ingest collapsed from tens of thousands per day to ~30 around
2026-07-28 while resource kills became the dominant outcome. **This directly
affects W04 step 3**, which proposes routing Worker telemetry through
`ingest.integritystudio.ai` — that pipeline is currently broken, so it cannot be
the destination until it is fixed. Belongs to the `observability-toolkit` owner.

Everything this repo owns was otherwise clean: `api-gateway`, `sender-worker` and
`stripe-webhook` all zero errors, and `webhook_dead_letters` empty on both
counts.
