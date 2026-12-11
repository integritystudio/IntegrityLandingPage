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

Refusals built by the shared library (`workers/lib`) get their code from `src/lib/coded-errors.ts`, which tags them by which call refused (and, for `verifyJwt`'s 503s, by the `reason` it returns), never by message text. `src/refusal-codes.test.ts` drives each row below through `worker.fetch` and fails if a non-2xx lacks its code, or if a code in `GATEWAY_ERROR_CODE` is driven by no case.

The class column uses the classes of § 2 of that document, read from each handler's code only. A dagger (†) marks a row whose status does not match its class; those are listed under [Misclassified rows](#misclassified-rows-step-63) and left unchanged here.

| Code | Status | § 2 class | Where | What the caller does |
|---|---|---|---|---|
| `gateway_route_not_found` | 404 | Caller's request | `src/index.ts` `route`: the final fallthrough, an unknown `/v1/orgs/:id` sub-path, an unknown `/v1/admin/orgs/:id` sub-path | Fix the method or path. |
| `gateway_unhealthy` | 503 | `unclassified`: Dependency down (database `degraded` or `unhealthy`) or Not configured (`QUOTA_DO` unbound) share it; the body's `database` and `durableObjects` say which | `src/routes/health.ts` `handleHealthCheck` | A monitor reads the two fields; an operator acts if it lasts. |
| `gateway_auth_missing` | 401 | Caller's request | `workers/lib/http/request.ts` `requireBearerToken`, through `src/lib/coded-errors.ts` `requireBearer` (every authenticated route); `src/routes/team.ts` `handleJoinTeam` | Send `Authorization: Bearer <token>`. |
| `gateway_token_invalid` | 401 | Caller's request (a `kid` missing from a key set that was fetched is here; a key set that could not be fetched is `gateway_auth0_unavailable`) | `workers/lib/auth.ts` `verifyJwt`, through `verifyGatewayJwt`; `src/lib/helpers.ts` `preVerifyToken` and `resolveJwt` (no `sub`, issuer not configured); `src/routes/usage.ts` `resolveAuth` and `assertOrgAccess`; `src/routes/ingest.ts` `resolveAuth` | Sign in again for a fresh token. |
| `gateway_token_verification_unconfigured` | 503, no `Retry-After` | Not configured | `workers/lib/auth.ts` `verifyJwt` (`requireAudience` with `AUTH0_AUDIENCE` unset, reason `audience_unconfigured`; or an empty `AUTH0_DOMAIN`, which `auth0JwtKey` turns into an empty JWKS URL, reason `issuer_unconfigured`), through `verifyGatewayJwt` | Nothing; an operator binds `AUTH0_AUDIENCE` or `AUTH0_DOMAIN`. An empty `AUTH0_DOMAIN` answered 401 `gateway_token_invalid` before (written, not deployed). |
| `gateway_api_key_invalid` | 401 | Caller's request | `workers/lib/api-keys.ts` `verifyApiKey`, through `verifyGatewayApiKey`, called by `preVerifyToken`, usage `resolveAuth`, ingest `resolveAuth` and `handleIngestOtel` | Use a valid, active, unexpired key. |
| `gateway_api_key_auth_unconfigured` | 503 | Not configured | `src/lib/helpers.ts` `requireHmacSecret`, called by `preVerifyToken`, usage `resolveAuth`, ingest `resolveAuth` and `handleIngestOtel`, `src/routes/api-keys.ts` `handleCreateApiKey` | Nothing; an operator binds `API_KEY_HMAC_SECRET`. JWT callers are unaffected. |
| `gateway_api_key_required` | 401 | Caller's request | `src/routes/ingest.ts` `handleIngestOtel` | Authenticate with an API key. |
| `gateway_user_session_required` | 403 | Caller's request | `src/routes/orgs.ts` `authorizeBillingRequest`; `src/routes/admin.ts` `resolveStaff` | Call with a signed-in user's token, not an API key. |
| `gateway_user_not_found` | 404 | Caller's request (a sign-up that did not finish) | `src/lib/helpers.ts` `preVerifyToken` and `resolveUserId`; `src/routes/me.ts` `handleMe`; `src/routes/api-keys.ts` `lookupUserByAuth0Id` (`handleCreateApiKey`, `handleRevokeApiKey`) | Finish sign-up; otherwise contact support. |
| `gateway_not_org_member` | 403 | Caller's request | `src/lib/helpers.ts` `preVerifyToken`; `src/routes/orgs.ts` `authorizeBillingRequest`, `handleOrgDashboard`, `handleOrgBillingStatus`; `src/routes/usage.ts` `assertOrgAccess`, `src/routes/ingest.ts` `assertOrgAccess`, `src/routes/api-keys.ts` `assertOrgMembership` | Use an org the caller belongs to. |
| `gateway_api_key_wrong_org` | 403 | Caller's request | `src/lib/helpers.ts` `preVerifyToken`; `src/routes/usage.ts` `assertOrgAccess`; `src/routes/ingest.ts` `assertOrgAccess` | Use the named org's own key. |
| `gateway_role_insufficient` | 403 | Caller's request | `src/routes/orgs.ts` `authorizeBillingRequest` (owner or billing_admin); `src/routes/api-keys.ts` `handleCreateApiKey`, `handleRevokeApiKey` (owner, admin or member) | Ask someone with the role. |
| `gateway_staff_only` | 403 | Caller's request | `src/routes/admin.ts` `resolveStaff` | Nothing; staff only (`STAFF_USER_IDS`). |
| `gateway_identity_rate_limited` | 429 | Limit reached | `src/lib/helpers.ts` `resolveJwtRateLimited` (`/v1/me`, `/v1/me/team`, `/v1/orgs`, `/bootstrap`, `/v1/admin/*`) | Wait `details.retry_after_seconds`. No `Retry-After` header is sent (step 6.4). |
| `gateway_org_rate_limited` | 429 | Limit reached | `src/index.ts` `route` (`checkOrgRateLimit`, before the quota object) | Wait `Retry-After`. |
| `gateway_org_quota_exceeded` | 429 | Limit reached | `src/lib/quota.ts` `enforceOrgQuota` (every `/v1/orgs/:id/*` route, both ingest routes) | `reason` says which window: `minute_limit`, wait `Retry-After`; `monthly_limit`, wait `Retry-After` (the next UTC month) or upgrade. |
| `gateway_supabase_unavailable` | 503 | Dependency down | `src/lib/helpers.ts` `preVerifyToken` (users and membership reads) and `resolveUserId` (users read); `workers/lib/api-keys.ts` `verifyApiKey` (the `api_keys` read), through `verifyGatewayApiKey`; `src/routes/usage.ts` `assertOrgAccess`, `src/routes/ingest.ts` `assertOrgAccess`, `src/routes/api-keys.ts` `assertOrgMembership` (membership reads); `src/routes/api-keys.ts` `lookupUserByAuth0Id`, `handleRevokeApiKey` (the `api_keys` read); `src/routes/orgs.ts` `loadUserMemberships`, `loadOrgsForMemberships`, and the `organizations` read in `handleOrgDashboard`, `loadBillingStatus` (and its staff twin), `handleBillingPortal`, `handleCreateCheckoutSession`; `src/routes/admin.ts` `orgExists`, `handleAdminListOrgs`; `src/routes/me.ts` `handleMe`; `src/routes/bootstrap.ts` `loadOrgContext`, `handleBootstrap`; `src/routes/usage.ts` `loadUsageSummary`, `loadEntitlements`; `src/routes/team.ts` `findTeamOrg`, `findMembership`, `handleJoinTeam`; `src/routes/ingest.ts` `handleIngestEvent`, `handleIngestOtel` (the inserts); `src/routes/api-keys.ts` `handleCreateApiKey` (the insert); `src/routes/orgs.ts` `ensureStripeCustomer` (the link and its re-read), `handleCreateCheckoutSession` (the `plans` read); each through `src/lib/coded-errors.ts` `supabaseFailure` | Retry later. A `users` read that fails is this code too, never a 401: keep the session. |
| `gateway_supabase_refused` | 503, no `Retry-After` | Dependency refused us: Supabase answered 401 or 403 to `SUPABASE_SERVICE_ROLE_KEY` (the client's `error` text starts `HTTP 401` or `HTTP 403`, read by `src/lib/dependency-span.ts` `supabaseErrorType`) | every site of `gateway_supabase_unavailable`, through `src/lib/coded-errors.ts` `supabaseFailure` and `isSupabaseRefusal` (`verifyGatewayApiKey` reads `workers/lib/api-keys.ts` `verifyApiKey`'s `dependencyError`) | Nothing; an operator fixes `SUPABASE_SERVICE_ROLE_KEY`. No retry passes until then. Written, not deployed. |
| `gateway_supabase_unconfigured` | 503, no `Retry-After` | Not configured: `SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` is not bound | `src/index.ts` `route`, before every route but `/health` (which reports the database through `gateway_unhealthy`) | Nothing; an operator binds the setting. Before this an unset URL read as Supabase down and an unset key as a Supabase refusal (written, not deployed). |
| `gateway_org_not_found` | 404 | Caller's request (only an answered read with no row; a failed read is `gateway_supabase_unavailable`) | `src/routes/admin.ts` `orgExists`; `src/routes/orgs.ts` `handleOrgDashboard`, `loadBillingStatus` (a row deleted after the membership check), `handleBillingPortal`, `handleCreateCheckoutSession`, `ensureStripeCustomer` (the re-read after a link that matched no row finds the row gone) | Check the org id. |
| `gateway_no_org_membership` | 404 | Caller's request | `src/routes/bootstrap.ts` `loadOrgContext` | Create or join an org. |
| `gateway_org_data_missing` | 404 | Bug (memberships whose org rows are gone) † | `src/routes/bootstrap.ts` `loadOrgContext` | Contact support. |
| `gateway_body_not_json` | 400 | Caller's request | `workers/lib/http/request.ts` `safeParseJson`, through `parseJsonBody` (both ingest routes); `src/routes/api-keys.ts` `handleCreateApiKey`; `src/routes/auth0-logs.ts` `handleAuth0Logs` | Send a JSON body. |
| `gateway_request_invalid` | 422, 400 | Caller's request | 422: `workers/lib/validation/parse.ts` `zodValidationError`, through `codedValidationError` (`handleCreateApiKey`), and `src/routes/ingest.ts` `handleIngestEvent`, `handleIngestOtel`; 400: `src/routes/auth0-logs.ts` `handleAuth0Logs` | Fix the fields `details` names. |
| `gateway_plan_invalid` | 400 | Caller's request | `src/routes/orgs.ts` `handleCreateCheckoutSession` (plan missing, not a tier, or not in `plans`) | Send a plan this deployment sells. |
| `gateway_plan_not_self_serve` | 400 | Caller's request | `src/routes/orgs.ts` `handleCreateCheckoutSession` | Contact sales; the plan is billed by contract. |
| `gateway_billing_account_missing` | 404 | Caller's request | `src/routes/orgs.ts` `handleBillingPortal` | Subscribe through checkout first. |
| `gateway_billing_account_exists` | 409 | Caller's request | `src/routes/orgs.ts` `handleCreateCheckoutSession` | Use the billing portal. |
| `gateway_billing_account_invalid` | 500 | Bug (a malformed stored Stripe customer id) | `src/routes/orgs.ts` `handleBillingPortal` | Contact support; an operator fixes `organizations.stripe_customer_id`. |
| `gateway_stripe_failed` | 500 | Bug: Stripe refused a request this Worker built (`StripeInvalidRequestError`, `StripeIdempotencyError`, `StripeCardError`, `StripeInvalidGrantError` below 500), or the Stripe call threw something that is not a Stripe error (an unset `STRIPE_SECRET_KEY` no longer reaches it: `gateway_stripe_unconfigured`) | `src/routes/orgs.ts` `stripeErrorResponse` (`handleBillingPortal`, `handleCreateCheckoutSession`) | Contact support; an operator reads the log. Every parameter is built by this Worker, so a retry cannot pass. |
| `gateway_stripe_unavailable` | 503 | Dependency down (`StripeConnectionError`, `StripeAPIError`, `StripeRateLimitError`, any Stripe error with a 5xx status or of a type not named above, and a checkout session with no URL) | `src/routes/orgs.ts` `stripeErrorResponse`, `stripeNoSessionUrl` (`handleBillingPortal`, `handleCreateCheckoutSession`) | Retry later. |
| `gateway_stripe_refused` | 503 | Dependency refused us (`StripeAuthenticationError` or `StripePermissionError`: Stripe refused this Worker's own key) | `src/routes/orgs.ts` `stripeErrorResponse` (`handleBillingPortal`, `handleCreateCheckoutSession`) | Nothing; an operator fixes `STRIPE_SECRET_KEY` or its permissions. |
| `gateway_stripe_unconfigured` | 503, no `Retry-After` | Not configured: `STRIPE_SECRET_KEY` is not bound | `src/routes/orgs.ts` `stripeUnconfigured`, from `handleBillingPortal` and `handleCreateCheckoutSession` after the caller is authorized | Nothing; an operator binds `STRIPE_SECRET_KEY`. It answered 500 `gateway_stripe_failed` before (written, not deployed). |
| `gateway_api_key_not_found` | 404 | Caller's request | `src/routes/api-keys.ts` `handleRevokeApiKey` | Check the key id. |
| `gateway_key_revocation_failed` | 503 | Dependency down: the `api-keys-revoke` edge function did not answer, answered 5xx, or answered a 4xx not classified as a refusal (its own 404 when it cannot read the key is one) | `src/routes/api-keys.ts` `handleRevokeApiKey` | Retry; an operator acts if it lasts. The key is not revoked. |
| `gateway_key_revocation_refused` | 503 | Dependency refused us: 401 or 403 on this Worker's service key, or a 404 not in the function's own `{ "error" }` body (the function is not deployed) | `src/routes/api-keys.ts` `handleRevokeApiKey` (`revocationRefusedUs`) | Nothing; an operator fixes the service key or deploys the function. The key is not revoked. |
| `gateway_auth0_unavailable` | 503 | Dependency down (any status from `/userinfo` other than 401 or 403 is kept here, and so is a 2xx whose body is not a JSON object; a key set that could not be fetched, with no cached copy within its 1-hour grace past the 10-minute TTL, means no token can be judged) | `src/routes/team.ts` `fetchVerifiedEmail`; `workers/lib/auth.ts` `verifyJwt` (`reason: 'jwks_unavailable'`), through `verifyGatewayJwt` (every JWT-authenticated route) | Retry later. Keep the session: the token was not judged. |
| `gateway_userinfo_refused` | 401 | Caller's request | `src/routes/team.ts` `fetchVerifiedEmail` | Sign in again. |
| `gateway_email_unverified` | 403 | Caller's request | `src/routes/team.ts` `fetchVerifiedEmail` | Verify the email address, then retry. |
| `gateway_team_domain_ineligible` | 403 | Caller's request | `src/routes/team.ts` `handleJoinTeam` (no domain, or an open mail provider) | Nothing with this address; use a company address. |
| `gateway_team_not_found` | 404 | Caller's request | `src/routes/team.ts` `handleJoinTeam` | Ask an operator to create the team org. |
| `gateway_team_membership_inactive` | 409 | Caller's request | `src/routes/team.ts` `handleJoinTeam` | Ask a team owner to reinstate the membership. |
| `gateway_log_stream_unconfigured` | 503 | Not configured | `src/routes/auth0-logs.ts` `handleAuth0Logs` | Nothing; an operator binds `AUTH0_LOG_STREAM_TOKEN`. |
| `gateway_log_stream_token_invalid` | 401 | Caller's request | `src/routes/auth0-logs.ts` `handleAuth0Logs` | Fix the stream's `webhook_authorization`. |
| `gateway_internal_error` | 500 | Bug | `src/index.ts` `fetch` (`unhandledErrorResponse`): any exception that escapes `route`, logged with the method and path, answered with the security headers and CORS; `src/routes/orgs.ts` `ensureStripeCustomer` (the org row still holds no customer after a guarded link that matched no row) | Contact support; an engineer reads the log. |

`QuotaDurableObject` (`src/durable-objects/quota.ts`) answers 400, 404 and 429 to this Worker only; `enforceOrgQuota` turns its 429 into `gateway_org_quota_exceeded` and fails open on anything else, so none of its bodies reaches a caller.

### Misclassified rows (step 6.3)

Each changes what a caller is told, so each is its own change with its own test; none is made here.

- `src/routes/bootstrap.ts` `loadOrgContext`: memberships whose org rows are missing answer 404 `gateway_org_data_missing`, which reads as the caller's mistake. Fix: 500 (Bug), and alert.

### Retry-After (step 6.4)

- `src/lib/helpers.ts` `resolveJwtRateLimited`: the 429 sends the wait only as `details.retry_after_seconds` in the body, with no `Retry-After` header, though `Retry-After` is in `CORS_EXPOSE_HEADERS`. Fix: set `Retry-After` to the same value.
- Every 503 of class Dependency down (`gateway_supabase_unavailable`, `gateway_auth0_unavailable`, `gateway_stripe_unavailable`, `gateway_key_revocation_failed`, `gateway_unhealthy`) sends no `Retry-After`; § 2 says "Soon, said in `Retry-After`". Fix: send a short fixed value on those, and none on the Not configured and Dependency refused us 503s (`gateway_stripe_refused`, `gateway_stripe_unconfigured`, `gateway_supabase_refused`, `gateway_supabase_unconfigured`, `gateway_token_verification_unconfigured`, `gateway_key_revocation_refused`), which do not heal by waiting.
- `src/lib/quota.ts` `enforceOrgQuota`: `Retry-After` is truthful (the minute window, or the next UTC month, which is when `QuotaDurableObject` `rollMonthIfNeeded` resets the count), but the body names neither the plan, the limit nor what is left (§ 3); that is step 7.
- `src/index.ts` `route`, the `checkOrgRateLimit` 429: `Retry-After` is the window's remainder, which is truthful; it sends no `RateLimit` fields.
