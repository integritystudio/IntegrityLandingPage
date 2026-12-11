# api-gateway

Cloudflare Worker `api-gateway` at `api.integritystudio.dev`. Its routes are listed in the repository's `CLAUDE.md` (Workers section) and dispatched by `route` in `src/index.ts`; the `/v1/orgs/:id/*` sub-paths are the table in `src/lib/org-routes.ts`.

```bash
npm test            # vitest
npm run deploy      # api-gateway-dev
npm run deploy:prd  # production
```

## Refusal codes

Every non-2xx response this Worker builds carries a `code`, defined in `src/error-codes.ts` (`GATEWAY_ERROR_CODE`). Branch on `code`, never on `message`: the message text may change, the code will not.

The code sits beside the fields each body already had. For the `{ "error": { "message", ... } }` bodies it is inside `error`, next to `message`:

```json
{ "error": { "message": "Too Many Requests", "code": "gateway_org_quota_exceeded", "reason": "monthly_limit" } }
```

`GET /health` keeps its flat body and adds `code` at the top level on a 503. No status, message, header or other field changed when the codes were added (observability-toolkit `docs/reliability/error-and-limit-handling.md`, step 6.2).

Refusals built by the shared library (`workers/lib`) get their code from `src/lib/coded-errors.ts`, which tags them by which call refused, never by message text. `src/refusal-codes.test.ts` drives each row below through `worker.fetch` and fails if a non-2xx lacks its code, or if a code in `GATEWAY_ERROR_CODE` is driven by no case.

The class column uses the classes of § 2 of that document, read from each handler's code only. A dagger (†) marks a row whose status does not match its class; those are listed under [Misclassified rows](#misclassified-rows-step-63) and left unchanged here.

| Code | Status | § 2 class | Where | What the caller does |
|---|---|---|---|---|
| `gateway_route_not_found` | 404 | Caller's request | `src/index.ts` `route`: the final fallthrough, an unknown `/v1/orgs/:id` sub-path, an unknown `/v1/admin/orgs/:id` sub-path | Fix the method or path. |
| `gateway_unhealthy` | 503 | `unclassified`: Dependency down (database `degraded` or `unhealthy`) or Not configured (`QUOTA_DO` unbound) share it; the body's `database` and `durableObjects` say which | `src/routes/health.ts` `handleHealthCheck` | A monitor reads the two fields; an operator acts if it lasts. |
| `gateway_auth_missing` | 401 | Caller's request | `workers/lib/http/request.ts` `requireBearerToken`, through `src/lib/coded-errors.ts` `requireBearer` (every authenticated route); `src/routes/team.ts` `handleJoinTeam` | Send `Authorization: Bearer <token>`. |
| `gateway_token_invalid` | 401 | Caller's request † (a JWKS fetch that fails is reported here too) | `workers/lib/auth.ts` `verifyJwt`, through `verifyGatewayJwt`; `src/lib/helpers.ts` `preVerifyToken` and `resolveJwt` (no `sub`, issuer not configured); `src/routes/usage.ts` `resolveAuth` and `assertOrgAccess`; `src/routes/ingest.ts` `resolveAuth` | Sign in again for a fresh token. |
| `gateway_token_verification_unconfigured` | 503 | Not configured | `workers/lib/auth.ts` `verifyJwt` (`requireAudience` with `AUTH0_AUDIENCE` unset), through `verifyGatewayJwt` | Nothing; an operator binds `AUTH0_AUDIENCE`. |
| `gateway_api_key_invalid` | 401 | Caller's request † (a failed `api_keys` read is reported here too) | `workers/lib/api-keys.ts` `verifyApiKey`, through `verifyGatewayApiKey`, called by `preVerifyToken`, usage `resolveAuth`, ingest `resolveAuth` and `handleIngestOtel` | Use a valid, active, unexpired key. |
| `gateway_api_key_auth_unconfigured` | 503 | Not configured | `src/lib/helpers.ts` `requireHmacSecret`, called by `preVerifyToken`, usage `resolveAuth`, ingest `resolveAuth` and `handleIngestOtel`, `src/routes/api-keys.ts` `handleCreateApiKey` | Nothing; an operator binds `API_KEY_HMAC_SECRET`. JWT callers are unaffected. |
| `gateway_api_key_required` | 401 | Caller's request | `src/routes/ingest.ts` `handleIngestOtel` | Authenticate with an API key. |
| `gateway_user_session_required` | 403 | Caller's request | `src/routes/orgs.ts` `authorizeBillingRequest`; `src/routes/admin.ts` `resolveStaff` | Call with a signed-in user's token, not an API key. |
| `gateway_user_not_found` | 404 | Caller's request (a sign-up that did not finish) | `src/lib/helpers.ts` `preVerifyToken` and `resolveUserId`; `src/routes/me.ts` `handleMe`; `src/routes/api-keys.ts` `handleCreateApiKey` and `handleRevokeApiKey` † (`lookupUserByAuth0Id` reports a failed read as no row) | Finish sign-up; otherwise contact support. |
| `gateway_user_lookup_unavailable` | 401 | Dependency down † | `src/lib/helpers.ts` `resolveUserId` | Retry later; do not sign the user out. |
| `gateway_not_org_member` | 403 | Caller's request; † in three places, where a failed membership read is reported as "not a member" | `src/lib/helpers.ts` `preVerifyToken`; `src/routes/orgs.ts` `authorizeBillingRequest`, `handleOrgDashboard`, `handleOrgBillingStatus`; † `src/routes/usage.ts` `assertOrgAccess`, `src/routes/ingest.ts` `assertOrgAccess`, `src/routes/api-keys.ts` `assertOrgMembership` | Use an org the caller belongs to. |
| `gateway_api_key_wrong_org` | 403 | Caller's request | `src/lib/helpers.ts` `preVerifyToken`; `src/routes/usage.ts` `assertOrgAccess`; `src/routes/ingest.ts` `assertOrgAccess` | Use the named org's own key. |
| `gateway_role_insufficient` | 403 | Caller's request | `src/routes/orgs.ts` `authorizeBillingRequest` (owner or billing_admin); `src/routes/api-keys.ts` `handleCreateApiKey`, `handleRevokeApiKey` (owner, admin or member) | Ask someone with the role. |
| `gateway_staff_only` | 403 | Caller's request | `src/routes/admin.ts` `resolveStaff` | Nothing; staff only (`STAFF_USER_IDS`). |
| `gateway_identity_rate_limited` | 429 | Limit reached | `src/lib/helpers.ts` `resolveJwtRateLimited` (`/v1/me`, `/v1/me/team`, `/v1/orgs`, `/bootstrap`, `/v1/admin/*`) | Wait `details.retry_after_seconds`. No `Retry-After` header is sent (step 6.4). |
| `gateway_org_rate_limited` | 429 | Limit reached | `src/index.ts` `route` (`checkOrgRateLimit`, before the quota object) | Wait `Retry-After`. |
| `gateway_org_quota_exceeded` | 429 | Limit reached | `src/lib/quota.ts` `enforceOrgQuota` (every `/v1/orgs/:id/*` route, both ingest routes) | `reason` says which window: `minute_limit`, wait `Retry-After`; `monthly_limit`, wait `Retry-After` (the next UTC month) or upgrade. |
| `gateway_supabase_unavailable` | 503 | Dependency down | `src/lib/helpers.ts` `preVerifyToken` (users and membership reads); `src/routes/orgs.ts` `loadUserMemberships`, `loadOrgsForMemberships`; `src/routes/admin.ts` `orgExists`, `handleAdminListOrgs` | Retry later. |
| `gateway_supabase_unavailable` | 500 | Dependency down † | `src/routes/me.ts` `handleMe`; `src/routes/bootstrap.ts` `loadOrgContext`, `handleBootstrap`; `src/routes/usage.ts` `loadUsageSummary`, `loadEntitlements`; `src/routes/team.ts` `findTeamOrg`, `findMembership`, `handleJoinTeam`; `src/routes/ingest.ts` `handleIngestEvent`, `handleIngestOtel`; `src/routes/api-keys.ts` `handleCreateApiKey`; `src/routes/orgs.ts` `ensureStripeCustomer`, `handleCreateCheckoutSession` (the `plans` read) | Retry later. |
| `gateway_supabase_unavailable` | 500 | `unclassified`: a failed read and a missing org row both answer it | `src/routes/orgs.ts` `loadBillingStatus` (and its staff twin) | Retry later; contact support if it lasts. |
| `gateway_org_not_found` | 404 | Caller's request in `src/routes/admin.ts` `orgExists`; `unclassified` in `src/routes/orgs.ts` `handleOrgDashboard`, `handleBillingPortal`, `handleCreateCheckoutSession`, where a failed read also answers 404 | as named | Check the org id. |
| `gateway_no_org_membership` | 404 | Caller's request | `src/routes/bootstrap.ts` `loadOrgContext` | Create or join an org. |
| `gateway_org_data_missing` | 404 | Bug (memberships whose org rows are gone) † | `src/routes/bootstrap.ts` `loadOrgContext` | Contact support. |
| `gateway_body_not_json` | 400 | Caller's request | `workers/lib/http/request.ts` `safeParseJson`, through `parseJsonBody` (both ingest routes); `src/routes/api-keys.ts` `handleCreateApiKey`; `src/routes/auth0-logs.ts` `handleAuth0Logs` | Send a JSON body. |
| `gateway_request_invalid` | 422, 400 | Caller's request | 422: `workers/lib/validation/parse.ts` `zodValidationError`, through `codedValidationError` (`handleCreateApiKey`), and `src/routes/ingest.ts` `handleIngestEvent`, `handleIngestOtel`; 400: `src/routes/auth0-logs.ts` `handleAuth0Logs` | Fix the fields `details` names. |
| `gateway_plan_invalid` | 400 | Caller's request | `src/routes/orgs.ts` `handleCreateCheckoutSession` (plan missing, not a tier, or not in `plans`) | Send a plan this deployment sells. |
| `gateway_plan_not_self_serve` | 400 | Caller's request | `src/routes/orgs.ts` `handleCreateCheckoutSession` | Contact sales; the plan is billed by contract. |
| `gateway_billing_account_missing` | 404 | Caller's request | `src/routes/orgs.ts` `handleBillingPortal` | Subscribe through checkout first. |
| `gateway_billing_account_exists` | 409 | Caller's request | `src/routes/orgs.ts` `handleCreateCheckoutSession` | Use the billing portal. |
| `gateway_billing_account_invalid` | 500 | Bug (a malformed stored Stripe customer id) | `src/routes/orgs.ts` `handleBillingPortal` | Contact support; an operator fixes `organizations.stripe_customer_id`. |
| `gateway_stripe_failed` | 500 | `unclassified`: one catch covers Stripe down, Stripe refusing this Worker's key (or `STRIPE_SECRET_KEY` unset) and Stripe refusing the request; a session with no URL (a reply it cannot use) is here too | `src/routes/orgs.ts` `handleBillingPortal`, `handleCreateCheckoutSession` | Retry later; an operator reads the log if it lasts. |
| `gateway_api_key_not_found` | 404 | Caller's request; `unclassified` because a failed `api_keys` read also answers it | `src/routes/api-keys.ts` `handleRevokeApiKey` | Check the key id. |
| `gateway_key_revocation_failed` | 500 | `unclassified`: no answer, a 5xx, and a 4xx (a missing function, a refused service key) from the `api-keys-revoke` edge function all answer it | `src/routes/api-keys.ts` `handleRevokeApiKey` | Retry; an operator acts if it lasts. The key is not revoked. |
| `gateway_auth0_unavailable` | 503 | Dependency down (any status from `/userinfo` other than 401 or 403 is kept here) | `src/routes/team.ts` `fetchVerifiedEmail` | Retry later. |
| `gateway_userinfo_refused` | 401 | Caller's request | `src/routes/team.ts` `fetchVerifiedEmail` | Sign in again. |
| `gateway_email_unverified` | 403 | Caller's request | `src/routes/team.ts` `fetchVerifiedEmail` | Verify the email address, then retry. |
| `gateway_team_domain_ineligible` | 403 | Caller's request | `src/routes/team.ts` `handleJoinTeam` (no domain, or an open mail provider) | Nothing with this address; use a company address. |
| `gateway_team_not_found` | 404 | Caller's request | `src/routes/team.ts` `handleJoinTeam` | Ask an operator to create the team org. |
| `gateway_team_membership_inactive` | 409 | Caller's request | `src/routes/team.ts` `handleJoinTeam` | Ask a team owner to reinstate the membership. |
| `gateway_log_stream_unconfigured` | 503 | Not configured | `src/routes/auth0-logs.ts` `handleAuth0Logs` | Nothing; an operator binds `AUTH0_LOG_STREAM_TOKEN`. |
| `gateway_log_stream_token_invalid` | 401 | Caller's request | `src/routes/auth0-logs.ts` `handleAuth0Logs` | Fix the stream's `webhook_authorization`. |
| none | 500 | Bug | Any exception that escapes `route` in `src/index.ts`, which has no catch (for example a 2xx from Auth0 `/userinfo` whose body is not JSON, read in `src/routes/team.ts` `fetchVerifiedEmail`) | The response is Cloudflare's own, with no body of this Worker's to carry a code. |

`QuotaDurableObject` (`src/durable-objects/quota.ts`) answers 400, 404 and 429 to this Worker only; `enforceOrgQuota` turns its 429 into `gateway_org_quota_exceeded` and fails open on anything else, so none of its bodies reaches a caller.

### Misclassified rows (step 6.3)

Each changes what a caller is told, so each is its own change with its own test; none is made here.

- `src/lib/helpers.ts` `resolveUserId`: a failed `users` read answers 401 `gateway_user_lookup_unavailable`. A 401 tells a client to drop its session. Fix: 503, as `preVerifyToken` already does for the same read.
- `workers/lib/auth.ts` `verifyJwt` and `resolveSigningKey`: a JWKS fetch that fails leaves no key, and the token is refused as 401 `Invalid JWT signature` (`gateway_token_invalid`). Fix: tell "no key set" apart from "kid not in the key set" and answer the first 503.
- `workers/lib/api-keys.ts` `verifyApiKey`: a failed `api_keys` read answers 401 `API key not found`. Fix: 503 when `result.ok` is false; 401 only for no row.
- `src/routes/usage.ts` `assertOrgAccess`, `src/routes/ingest.ts` `assertOrgAccess`, `src/routes/api-keys.ts` `assertOrgMembership`: `!result.ok || result.data.length === 0` answers 403 "not a member" for a failed read. Fix: 503 `gateway_supabase_unavailable` when the read fails.
- `src/routes/api-keys.ts` `lookupUserByAuth0Id`: a failed read answers 404 `User not found`. Fix: 503 on failure.
- `src/routes/orgs.ts` `handleOrgDashboard`, `handleBillingPortal`, `handleCreateCheckoutSession`, `src/routes/api-keys.ts` `handleRevokeApiKey`: `!ok || length === 0` answers 404 for a failed read. Fix: 503 on failure, 404 only for no row.
- `src/routes/orgs.ts` `loadBillingStatus`: a missing row and a failed read both answer 500. Fix: 503 on failure; a missing row after the membership check is a race with a delete, 404.
- The 500 `gateway_supabase_unavailable` rows (`handleMe`, `loadOrgContext`, `handleBootstrap`, `loadUsageSummary`, `loadEntitlements`, `findTeamOrg`, `findMembership`, `handleJoinTeam`, both ingest handlers, `handleCreateApiKey`, `ensureStripeCustomer`, the checkout `plans` read): § 2 sends a dependency outage as 503. Fix: 503, same code.
- `src/routes/bootstrap.ts` `loadOrgContext`: memberships whose org rows are missing answer 404 `gateway_org_data_missing`, which reads as the caller's mistake. Fix: 500 (Bug), and alert.
- `src/routes/orgs.ts` `handleBillingPortal`, `handleCreateCheckoutSession`: one catch answers 500 `gateway_stripe_failed` for every Stripe error. Fix: sort by the Stripe error's type (`StripeConnectionError` and 5xx: 503 Dependency down; `StripeAuthenticationError` and `StripePermissionError`, or an unset `STRIPE_SECRET_KEY`: 503 Dependency refused us, its own code; `StripeInvalidRequestError`: Bug or caller, read case by case).
- `src/routes/api-keys.ts` `handleRevokeApiKey`: the edge function's failures all answer 500 `gateway_key_revocation_failed`. Fix: no answer or 5xx, 503 Dependency down; 401, 403 or 404, 503 Dependency refused us, its own code.
- `src/routes/team.ts` `fetchVerifiedEmail`: `res.json()` is outside any catch, so a 2xx with a body that is not JSON throws out of `route` and becomes Cloudflare's 500 with no code. Fix: catch it and answer 503 `gateway_auth0_unavailable`.
- `src/index.ts` `route`: no top-level catch, so any unhandled exception has no `code`. Fix: catch at `fetch`, answer 500 with a `gateway_internal_error` code.

### Retry-After (step 6.4)

- `src/lib/helpers.ts` `resolveJwtRateLimited`: the 429 sends the wait only as `details.retry_after_seconds` in the body, with no `Retry-After` header, though `Retry-After` is in `CORS_EXPOSE_HEADERS`. Fix: set `Retry-After` to the same value.
- Every 503 of class Dependency down (`gateway_supabase_unavailable`, `gateway_auth0_unavailable`, `gateway_unhealthy`) sends no `Retry-After`; § 2 says "Soon, said in `Retry-After`". Fix: send a short fixed value on those, and none on the Not configured 503s, which do not heal by waiting.
- `src/lib/quota.ts` `enforceOrgQuota`: `Retry-After` is truthful (the minute window, or the next UTC month, which is when `QuotaDurableObject` `rollMonthIfNeeded` resets the count), but the body names neither the plan, the limit nor what is left (§ 3); that is step 7.
- `src/index.ts` `route`, the `checkOrgRateLimit` 429: `Retry-After` is the window's remainder, which is truthful; it sends no `RateLimit` fields.
