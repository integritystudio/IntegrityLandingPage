# API Provisioning Environment Setup Guide

**Last Updated:** 2026-10-07 (duplicates removed: the User Provisioning Workflow and Implementation Reference now live in authentication.md and api-reference.md; post-CR29 cleanup: the passages describing `SHARED_SECRET` as live and Procedure B removed). Previous: 2026-07-31 (rotation procedure rewritten — correct `SIGNING_KEYS` wire format, receiver-first ordering, split into Procedure A/B; see [CR29](changelog/1.3/CHANGELOG.md#cr29))
**Version:** 2.1

This guide covers HMAC signing-key generation and rotation (`SIGNING_KEYS` + `ACTIVE_KEY_ID`; the legacy `SHARED_SECRET` is retired — see below), Flutter app configuration, the security checklist, and troubleshooting for the API provisioning **sender worker**.

> ℹ️ **Scope note.** The production receiver is **`api-provisioning-receiver`**, which lives in the separate `observability-toolkit` repo and is reached by `sender-worker` via a **service binding** (`service = "api-provisioning-receiver"` in `workers/sender-worker/wrangler.toml`), not a URL. The live sender is `sender-worker.alyshia-b38.workers.dev` (no custom worker domains exist). This guide does not cover the sender's other secrets (`SUPABASE_*`, Stripe) — see `workers/sender-worker/wrangler.toml` for the current list, and the `observability-toolkit` repo for receiver setup. The `/send` contract, signed-request format, receiver checks and CORS are in [api-reference.md § Provisioning](api-reference.md#provisioning-sender-worker--api-provisioning-receiver); the sign-up and provisioning flow is in [authentication.md § Sign-up](authentication.md#sign-up).

---

## Prerequisites

1. **Cloudflare Account Access**
   - Account ID and API token for automation

2. **CLI Tools**
   ```bash
   brew install doppler openssl     # Doppler CLI (every deploy runs under `doppler run`); openssl for secrets
   # wrangler is pinned per Worker in its package.json: run it with npx from the Worker's directory
   ```

3. **Repository Access**
   - Git credentials configured
   - Write access to IntegrityLandingPage repo (sender) and `observability-toolkit` repo (receiver)

---

## Step 1: Generate Secrets

Generate a cryptographically secure signing key for HMAC:

```bash
# Generate a new signing key -- the same value goes in BOTH workers' SIGNING_KEYS
# under the same key id, e.g. {"v3": "<value>"}
openssl rand -base64 32
# Output: AbCdEfGhIjKlMnOpQrStUvWxYz1234567890+/=

# Save this value securely:
# - Development: .env.local (git-ignored)
# - Production: Doppler (integrity-studio/prd)
```

**Important — provision `SIGNING_KEYS` + `ACTIVE_KEY_ID`, not `SHARED_SECRET`, for anything new.** The keyed path is the production path: the sender signs with `SIGNING_KEYS[ACTIVE_KEY_ID]` and sends `x-key-id`, and the receiver resolves the matching entry (`workers/sender-worker/src/utils.ts` `resolveOutboundSigningKey`, receiver `resolveSigningKey`). Both sides need the same id → secret pair; `SIGNING_KEYS` is a JSON object, format detailed under Rotation Procedure below.

~~`SHARED_SECRET` still has to match on both workers **for the deployed receiver only**.~~ **`SHARED_SECRET` is gone — do not provision it.** CR29 step 2 shipped and was **deployed 2026-08-03**: the receiver requires `x-key-id` and resolves through `SIGNING_KEYS` alone, so a keyless `/inbox` request is a 401. Step 3 followed — the secret is unbound from both Workers, and its Doppler slots are deleted in **both** configs (`prd` 2026-08-03, `dev` 2026-09-24). It is also dropped from `KEY_ROTATION_DATES` in both (`prd` `{v2}`, `dev` `{dev1}`), because the cron alerts on the age of a *name* in that blob, not on a key's liveness — an entry for a deleted credential is a permanently stale warning. Rotation cadence/policy is tracked as W05 in `docs/BACKLOG.md`.

---

## Flutter App Configuration

The Flutter app selects the sender endpoint via a compile-time define, read in `lib/services/provisioning_service.dart`:

```dart
const _senderWorkerUrl = String.fromEnvironment(
  'SENDER_WORKER_URL',
  defaultValue: 'https://sender-worker.alyshia-b38.workers.dev',
);
```

Override it per build with `--dart-define` (URLs below are illustrative — use your actual worker URL):

**Development**
```bash
flutter run -d chrome \
  --dart-define=SENDER_WORKER_URL=http://localhost:8787
```

**Production**
```bash
flutter build web \
  --dart-define=SENDER_WORKER_URL=https://sender-worker.alyshia-b38.workers.dev
```

---

## Environments

| | Development | Production |
|---|---|---|
| Doppler config | `integrity-studio/dev` | `integrity-studio/prd` |
| Sender Worker | `sender-worker-dev` (`[env.dev]`) | `sender-worker` |
| Receiver Worker (observability-toolkit) | `api-provisioning-receiver-dev` | `api-provisioning-receiver` |
| Supabase project | `tumhmtshahktumhqqamk` | `cfrbahzzklwrnmbtqojl` |
| Auth0 tenant | `dev-njjmghdzm23uy0p7` | `dev-68gg87ow4mg4kzyo` (custom domain `auth.integritystudio.ai`) |
| Signing key id | `dev1` | `v3` |
| Deploy (this repo) | `npm run deploy` | `npm run deploy:prd` |

**`npm run deploy` means opposite things in the two repos.** Here it deploys **dev** (`doppler run --config dev -- wrangler deploy --env dev`); in observability-toolkit `npm run deploy` is a bare `wrangler deploy`, which is **production**, and `deploy:dev` is dev. Read the script before running it.

The dev sender's `RECEIVER` binding names the dev receiver, so a dev `SIGNING_KEYS`/`ACTIVE_KEY_ID` pair must match the dev receiver's map. Never copy production's `SIGNING_KEYS` into dev.

---

## Current Configuration Model

### Development (Local)
```
.env.local (git-ignored) -- template at workers/sender-worker/.env.example
├── SIGNING_KEYS: {"v2":"test-secret-key-12345"}
├── ACTIVE_KEY_ID: v2
└── SHARED_SECRET: test-secret-key-12345   # read by nothing. Kept DELIBERATELY, and with a value
                                        # different from the active key, so "unreachable" is proven
                                        # with the credential present. Do not tidy it out (CR29).
                                        # Production no longer holds it in any form.

# Both signing vars are required: ACTIVE_KEY_ID is sent as x-key-id and the receiver
# rejects a request without it, so an unset pair means /send returns 500 and forwards
# nothing (CR29 steps 1-2).
# The production sender reaches the receiver via the RECEIVER service binding.
```

### Production
```
Cloudflare Secrets (via Doppler integrity-studio/prd):
├── sender-worker (this repo):                                 SIGNING_KEYS + ACTIVE_KEY_ID (v3)
└── api-provisioning-receiver (observability-toolkit repo):    SIGNING_KEYS (MUST contain the same id → secret)

# KEY_ROTATION_DATES is unset on the prd and dev receivers and in both Doppler configs since 2026-12-11: the 90-day alert is inert.

# SHARED_SECRET is bound to NEITHER worker and exists in NO Doppler config (CR29 step 3).

sender-worker/wrangler.toml:
├── [[services]] binding = "RECEIVER", service = "api-provisioning-receiver"
└── (optional) ALLOWED_ORIGINS_JSON = ["https://www.integritystudio.ai"]
```

---

## Secret Durability and Rotation

### System of Record

**Doppler (`integrity-studio/prd`) is the authoritative source** for all provisioning secrets. Worker runtime secrets are **not** automatically drawn from Doppler — `wrangler deploy` does not promote Doppler values into Worker secrets; they are set per-worker with `wrangler secret put`. The two sets differ today (see CR15 in `docs/BACKLOG.md`).

| Secret family | Doppler `prd` holds | Bound to Worker via |
|---|---|---|
| `SIGNING_KEYS` + `ACTIVE_KEY_ID` (HMAC signing) | ✅ canonical | `wrangler secret put` at deploy time; `ACTIVE_KEY_ID` on the sender only |
| ~~`SHARED_SECRET`~~ (retired, CR29) | ❌ deleted (`prd` 2026-08-03, `dev` 2026-09-24) | bound to neither Worker — do not re-provision |
| `KEY_ROTATION_DATES` (rotation alerting) | ❌ deleted (`prd` and `dev` 2026-12-11) | bound to neither receiver; the 90-day alert is inert until it is set again |
| Auth0 credentials | ✅ canonical | `wrangler secret put` |
| Supabase credentials | ✅ canonical | `wrangler secret put` |
| `STRIPE_WEBHOOK_SECRET` | ✅ canonical (only copy) | `wrangler secret put` on `stripe-webhook` |
| `STRIPE_API_KEY` (restricted, `rk_live_`) | ✅ canonical | `wrangler secret put` on `api-gateway` and `stripe-webhook`: see below |
| `STRIPE_SECRET_KEY` (full access, `sk_live_`) | ✅ canonical | no Worker. For actions an employee runs by hand |

**The two Stripe keys (since 2026-12-22).** Workers use the restricted key, bound under its Doppler name. From `workers/api-gateway` or `workers/stripe-webhook`:

```bash
doppler secrets get STRIPE_API_KEY --project integrity-studio --config prd --plain \
  | tr -d '\n' | npx wrangler secret put STRIPE_API_KEY --env=""
```

Both Workers held it as `STRIPE_SECRET_KEY` before. Bind the new name first, deploy, then delete the old secret: the running version still reads the old name until the deploy.

The restricted key needs these permissions:

| Permission | Used by |
|---|---|
| Customers: write | both |
| Subscriptions: write | both |
| Checkout Sessions: write | `api-gateway` |
| Customer Portal: write | `api-gateway` |
| Prices: read | `api-gateway` |

To verify what is actually bound to a Worker (names only, never values):

```bash
npx wrangler secret list --name sender-worker
npx wrangler secret list --name api-gateway
npx wrangler secret list --name stripe-webhook
```

### Doppler as the Recovery Source

Doppler is accepted as sufficient backup — no additional 1Password or Vault backup is required. Two exceptions:

- **`STRIPE_WEBHOOK_SECRET`**: Stripe exposes the signing secret **only** at endpoint-creation time and will not re-display it. The Doppler `prd` copy is the sole recovery path. If both the Doppler copy and the Worker binding are lost, the Stripe endpoint must be deleted and recreated, generating a new secret. Always ensure a new signing secret is stored in Doppler before closing the endpoint-creation call.
- **Legacy JWT keys**: Supabase's `anon` and `service_role` JWT-format keys are readable in plaintext from the Management API (`GET /v1/projects/{ref}/api-keys`) — treat them as disclosed and track their disabling under CR24 in `docs/BACKLOG.md`.

To fingerprint a Doppler value without exposing secret material:

```bash
v=$(doppler secrets get NAME --project integrity-studio --config prd --plain | tr -d '\n')
printf 'len=%s sha=%s\n' "${#v}" "$(printf '%s' "$v" | shasum | cut -c1-12)"
```

Never use `doppler run` for verification — it can serve a stale value from `~/.doppler/fallback/`. Always use `doppler secrets get --plain`.

### Rotation Procedure

**Current production state: multi-key since 2026-07-30, and `SIGNING_KEYS` is the only credential.** `sender-worker` binds `SIGNING_KEYS` + `ACTIVE_KEY_ID` (key id `v3`, rotated from `v2` on 2026-12-11 by Procedure A) and `api-provisioning-receiver` binds a matching `SIGNING_KEYS`; `v2` is removed from both Workers and from Doppler `prd`, and a request signed with it gets 401; `resolveOutboundSigningKey` (`workers/sender-worker/src/utils.ts`) signs with the active key and always sends `x-key-id`. Verified by a live signed round-trip, not from the binding list.

> ✅ **`SHARED_SECRET` is retired** ([CR29](changelog/1.3/CHANGELOG.md#cr29), closed 2026-08-03). Until then the receiver resolved an **absent** `x-key-id` to `SHARED_SECRET`, a second valid credential with no id, so removing an entry from `SIGNING_KEYS` could not revoke it. Step 2 (deployed 2026-08-03) made a keyless `/inbox` request a `401` (`miss: "missing_key_id"`), and step 3 unbound the secret from both Workers. Dropping an id from `SIGNING_KEYS` now really revokes it.
>
> Historical, for the record: before step 2 shipped, production `POST /inbox` measured `v2` + key id → 200, `SHARED_SECRET` + **no** key id → **200**, garbage → 401.

#### `SIGNING_KEYS` wire format — get this right first

`SIGNING_KEYS` is a **JSON object mapping key id → secret**, parsed as `Record<string, string>` by `resolveOutboundSigningKey` (`workers/sender-worker/src/utils.ts`) and `resolveSigningKey` (receiver):

```jsonc
{"v2": "<base64-secret>", "v3": "<base64-secret>"}   // ✅ correct
[{"id": "v2", "secret": "..."}]                       // ❌ parses, resolves to nothing
```

> ⚠️ **This document described the wrong format until 2026-07-31** ("JSON array of `{id, secret}`"). Anyone who provisioned from the old text should re-check the live value: the array form is valid JSON, so `keys[ACTIVE_KEY_ID]` is simply `undefined`, and on the receiver the same value 401s any key-id'd request.
>
> ✅ **The silent-downgrade half of this is fixed** ([CR29](changelog/1.3/CHANGELOG.md#cr29) step 1, 2026-08-02; live since CR29 closed 2026-08-03). It used to fail in the worst possible direction — the sender fell back to `SHARED_SECRET` with no `x-key-id` behind nothing but a `console.warn`, so `/send` stayed green while signing with the credential the rotation was meant to replace. `resolveOutboundSigningKey` now returns no secret on all four misses (`active_key_id_unset`, `signing_keys_unset`, `signing_keys_malformed`, `unknown_active_key_id`) and `/send` returns `500 SIGNING_KEY_UNRESOLVED` **without forwarding**. A malformed `SIGNING_KEYS` is therefore now an outage rather than a downgrade — still worth catching with the pre-flight below.

#### Procedure A — rotate a key-id'd key (the standard path)

Use this for scheduled rotation. **Deploy the receiver first**; the sequence is load-bearing and is mirrored in a comment above `forwardToReceiver` (`workers/sender-worker/src/index.ts:171`). If the sender ships first, the receiver gets an `x-key-id` it cannot resolve and returns `401 INVALID_SIGNATURE` on every request.

1. Generate a new value: `openssl rand -base64 32` (44 chars).
2. **Receiver first** — add the new id to its `SIGNING_KEYS` *alongside* the current one (both valid during the overlap), and deploy.
3. **Then the sender** — add the same entry to its `SIGNING_KEYS`, set `ACTIVE_KEY_ID` to the new id, and deploy.
4. Pre-flight before that deploy, because a key id that does not resolve downgrades silently rather than failing. Prints structure only, never secret material, and keeps the secret off `argv` (visible in `ps`) by piping it:

   ```bash
   AK=$(doppler secrets get ACTIVE_KEY_ID --project integrity-studio --config prd --plain | tr -d '\n')
   doppler secrets get SIGNING_KEYS --project integrity-studio --config prd --plain | node -e '
   let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
     const id = process.argv[1];
     let k; try { k = JSON.parse(s); } catch { console.log("FAIL: SIGNING_KEYS is not valid JSON"); process.exit(1); }
     if (k === null || typeof k !== "object" || Array.isArray(k)) {
       console.log(`FAIL: must be a JSON object {id:secret}, got ${Array.isArray(k) ? "an array" : typeof k}`);
       process.exit(1);
     }
     const ok = typeof k[id] === "string" && k[id].length > 0;
     console.log(`ids=${JSON.stringify(Object.keys(k))} active=${id} resolves=${ok}`);
     process.exit(ok ? 0 : 1);
   });' "$AK"
   ```

   Exits non-zero on every failure mode, so it is safe to chain with `&&` before a deploy. `resolves=false` means **`/send` will return `500 SIGNING_KEY_UNRESOLVED` and forward nothing** — fix before deploying. (Before CR29 step 1 the same state silently signed with `SHARED_SECRET` and omitted `x-key-id`, which is why this pre-flight exists: nothing downstream complained.)
5. Verify, then remove the old id from both `SIGNING_KEYS` — receiver last this time, so no in-flight request loses its key.
6. If `KEY_ROTATION_DATES` is set, update it (see below). It is unset today.

#### Procedure B — removed

The `SHARED_SECRET` rotation procedure that stood here was removed 2026-10-06. The credential is unbound from both Workers and deleted from both Doppler configs, so there is nothing to rotate, and binding it again would recreate the keyless second credential CR29 closed. If a signing secret is disclosed, use Procedure A and remove the disclosed id.

#### `KEY_ROTATION_DATES` (receiver only)

**Unset today:** deleted from the prd and dev receivers and both Doppler configs on 2026-12-11, so nothing records the age of `v3` and the 90-day alert cannot fire. The rest of this section applies if it is set again.

The receiver's scheduled cron alerts via Sentry when any tracked key exceeds 90 days; a stale date keeps re-alerting. The sender does not read this — it appears in `workers/sender-worker/wrangler.toml` only as a comment.

```bash
NEW_DATE=$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")
doppler secrets set "KEY_ROTATION_DATES={\"v3\":\"$NEW_DATE\"}" \
  --project integrity-studio --config prd
# Read the value back with `secrets get --plain`, NOT `doppler run` — see the rule above.
KRD=$(doppler secrets get KEY_ROTATION_DATES --project integrity-studio --config prd --plain | tr -d '\n')
printf '%s' "$KRD" | npx wrangler secret put KEY_ROTATION_DATES --name api-provisioning-receiver
```

Track **every** live key, one entry per id. Set only the date of the key you actually rotated; carry the others forward unchanged.

The `"SHARED_SECRET"` entry was dropped from both configs with CR29 step 3 (`prd` `{v2}`, `dev` `{dev1}`). Do not add it back: the cron alerts on the age of a *name*, so an entry for a deleted credential is a permanently stale warning.

> ⚠️ **The previous version of this step used `doppler run … -- sh -c 'echo "$KEY_ROTATION_DATES" | wrangler secret put …'`, which contradicts the rule four paragraphs above** — `doppler run` can inject a stale value from `~/.doppler/fallback/`, so the value written to the Worker need not be the value just set. Replaced with `secrets get --plain` piped through `printf`. (The `echo` was harmless *here* — `JSON.parse` tolerates a trailing newline — but it is the wrong habit for any secret that is not JSON.)

> ⚠️ **When it is set, write it from Doppler and check the contents, not the binding name.** Secret values are write-only, so a missing entry for the active id is indistinguishable from a present one without receiver-side code or a log line — and a missing entry exempts the **active** key from the 90-day alert, which is the failure mode that looks most like success.

> ⚠️ **A green Sentry state means "a date was updated", not "old keys are dead".** The alert measures the age of a string in this JSON blob, so refreshing a date silences it whether or not the superseded credential was retired. Only Procedure A step 5 — removing the id from `SIGNING_KEYS` on both sides — revokes anything.

**Procedure A step 5 is the revocation.** Since CR29 every accepted credential has an id, so removing the old id from `SIGNING_KEYS` on both sides retires it, and a completed rotation means the previous credential is dead. Refreshing `KEY_ROTATION_DATES` revokes nothing.

### Rotation Cadence

No fixed cadence is enforced. Priorities:

1. **Immediate** if: a Doppler token leaks, or `doppler.json` history-scrub (CR01) is blocked.
   - 🔴 **"a Worker version with stale code is found carrying live secrets (CR14)" was listed here and is NOT a rotation trigger — removed 2026-08-03.** Rotating cannot fix it. A Worker version is an immutable snapshot of code **and** bindings, so the stale version keeps serving the credential *it* was uploaded with; the new value never reaches it and the old one stays live at that preview URL. The remedy is to disable preview URLs on the script (`preview_urls = false`, plus the no-deploy API flip — which must pass `"enabled":true` or the `workers.dev` hostname goes down). Prescribing rotation here would have burned a rotation cycle and left the exposure exactly where it was. See [CR14](changelog/1.3/CHANGELOG.md#cr14).
2. ~~**Opportunistic** when provisioning `SIGNING_KEYS`~~ — done 2026-07-30; the zero-downtime path is available now.
3. **Quarterly.** CR01's history scrub is complete and `SIGNING_KEYS` is provisioned, so both preconditions are met, and since CR29 closed each rotation is also a revocation (Procedure A step 5).

---

## Security Checklist

- ✅ HMAC-SHA256 with 256-bit random secrets
- ✅ Secrets stored in Doppler (`integrity-studio/prd`), never in code
- ✅ CORS validation (no wildcard origins)
- ✅ Timestamp replay protection (±5 minutes)
- ✅ Constant-time signature comparison
- ✅ HTTPS-only (enforced by Cloudflare)
- ✅ Content-Type validation (`application/json`)
- ✅ Secret rotation mechanism shipped (`SIGNING_KEYS`/`ACTIVE_KEY_ID`/`x-key-id`); cadence/policy tracked as W05
- ✅ Rotation is a revocation: the receiver rejects a keyless signature and `SHARED_SECRET` is unbound everywhere ([CR29](changelog/1.3/CHANGELOG.md#cr29), closed 2026-08-03); the sender fails closed rather than downgrading
- ⚠️ Monitoring and alerting — tracked as W04 in `docs/BACKLOG.md`

---

## Troubleshooting

**1. Signature Mismatch (401 invalid signature)**
```
Cause: the sender's SIGNING_KEYS[ACTIVE_KEY_ID] does not match the receiver's
       SIGNING_KEYS entry for that same id -- or the receiver has no entry for it
Fix: Verify both sides hold the same id -> secret pair
  wrangler secret list (shows secret names, not values)
  Run the Procedure A step-4 pre-flight to confirm ACTIVE_KEY_ID resolves
  Receiver first when adding a key, receiver last when removing one
```
⚠️ **The same 401 covers an absent, empty, or unknown `x-key-id`** — deliberately byte-identical so key ids cannot be enumerated. Removing the header is not a workaround; there is no fallback credential. Sentry's `auth.key_unresolved` + `miss` is the only thing that distinguishes the cause.

**2. Stale Timestamp (401 stale or invalid timestamp)**
```
Cause: Server clocks out of sync (>5 min drift)
Fix: Check NTP sync on origin servers
     Cloudflare handles NTP automatically, typically not an issue
```

**3. CORS Rejection (403 forbidden)**
```
Cause: Flutter app origin not in ALLOWED_ORIGINS_JSON
Fix: set the sender's ALLOWED_ORIGINS_JSON secret in the environment that refused it
  (a --var on deploy is wiped by the next deploy):
  cd workers/sender-worker
  npx wrangler secret put ALLOWED_ORIGINS_JSON --env dev   # dev
  npx wrangler secret put ALLOWED_ORIGINS_JSON             # production
```

**4. Receiver Unreachable (502)**
```
Cause: RECEIVER service binding missing or api-provisioning-receiver not deployed
Fix: Check [[services]] binding in workers/sender-worker/wrangler.toml
     and confirm api-provisioning-receiver is deployed (observability-toolkit repo)
```

---

## References

- [API reference § Provisioning](api-reference.md#provisioning-sender-worker--api-provisioning-receiver)
- [Authentication § Sign-up](authentication.md#sign-up)
- [Sender Worker README](../workers/sender-worker/README.md)
- [Cloudflare Secrets Management](https://developers.cloudflare.com/workers/configuration/secrets/)

---

## Support

For issues or questions:
1. Check the [Troubleshooting](#troubleshooting) section
2. Review Cloudflare worker logs: `wrangler tail`
3. Verify secret synchronization: `wrangler secret list`
