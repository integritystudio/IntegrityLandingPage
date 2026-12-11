/**
 * The `code` on every non-2xx response this Worker sends (observability-toolkit
 * docs/reliability/error-and-limit-handling.md § 2 and step 6). A caller branches on
 * `code`, never on the wording of `message`. The code sits beside the fields each body
 * already had: inside `error`, next to `message`, for the `{ error: { message, ... } }`
 * bodies, and at the top level of the `/health` body. No status, message or header
 * changed when the codes were added.
 *
 * The README's "Refusal codes" section tables every code with its status and § 2 class.
 * A code names what happened even where the status does not match it yet (those are
 * listed there and left for step 6.3).
 */
export const GATEWAY_ERROR_CODE = {
  /** 401: no `Authorization: Bearer` header. Send one. */
  AUTH_MISSING: 'gateway_auth_missing',
  /**
   * 401: the bearer token is not a JWT this Worker accepts: malformed, bad signature,
   * expired, not yet valid, wrong issuer or audience, or no `sub`. Sign in again.
   */
  TOKEN_INVALID: 'gateway_token_invalid',
  /** 503: `AUTH0_AUDIENCE` is not bound, so no JWT can be verified. An operator binds it. */
  TOKEN_VERIFICATION_UNCONFIGURED: 'gateway_token_verification_unconfigured',
  /** 401: the API key is malformed, unknown, revoked, not active, expired, or its secret does not match. */
  API_KEY_INVALID: 'gateway_api_key_invalid',
  /** 503: `API_KEY_HMAC_SECRET` is not bound, so no `int_live_` key can be checked or minted. An operator binds it. */
  API_KEY_AUTH_UNCONFIGURED: 'gateway_api_key_auth_unconfigured',
  /** 401: `POST /v1/ingest/otel` takes an API key only, and the token is not one. */
  API_KEY_REQUIRED: 'gateway_api_key_required',
  /** 403: the route needs a user session (billing, staff routes) and the token is an API key. */
  USER_SESSION_REQUIRED: 'gateway_user_session_required',
  /** 404: the token is valid but no `users` row matches its subject (a sign-up that did not finish). */
  USER_NOT_FOUND: 'gateway_user_not_found',
  /** 403: the caller has no active membership in the organization in the path or body. */
  NOT_ORG_MEMBER: 'gateway_not_org_member',
  /** 403: the API key belongs to another organization than the one named. */
  API_KEY_WRONG_ORG: 'gateway_api_key_wrong_org',
  /** 403: the caller's role in the organization does not allow this action. */
  ROLE_INSUFFICIENT: 'gateway_role_insufficient',
  /** 403: the `/v1/admin` routes are for the users on `STAFF_USER_IDS` only. */
  STAFF_ONLY: 'gateway_staff_only',
  /** 429: the per-identity throttle on the routes with no org quota (`/v1/me`, `/v1/orgs`, `/bootstrap`, ...). */
  IDENTITY_RATE_LIMITED: 'gateway_identity_rate_limited',
  /** 429: the per-org edge rate limit on `/v1/orgs/:id/*`, applied before the quota object. */
  ORG_RATE_LIMITED: 'gateway_org_rate_limited',
  /** 429: the org's plan quota is spent; `reason` says which window (`minute_limit`, `monthly_limit`). */
  ORG_QUOTA_EXCEEDED: 'gateway_org_quota_exceeded',
  /**
   * 500 or 503: a Supabase read or write failed (no answer, an error status, or an unreadable reply).
   * A failed `users` read in `resolveUserId` answers it too (503); it had its own 401 code,
   * `gateway_user_lookup_unavailable`, until that read stopped being reported as a bad token.
   */
  SUPABASE_UNAVAILABLE: 'gateway_supabase_unavailable',
  /** 404: no such organization. */
  ORG_NOT_FOUND: 'gateway_org_not_found',
  /** 404: `/bootstrap` found no active membership for the caller. */
  NO_ORG_MEMBERSHIP: 'gateway_no_org_membership',
  /** 404: `/bootstrap` found memberships whose organization rows are missing: this deployment's data is inconsistent. */
  ORG_DATA_MISSING: 'gateway_org_data_missing',
  /** 400: the body is not JSON. */
  BODY_NOT_JSON: 'gateway_body_not_json',
  /** 400 or 422: the body is JSON but its fields are wrong; `details` names them where the route reports them. */
  REQUEST_INVALID: 'gateway_request_invalid',
  /** 400: checkout's `plan` is missing or not a plan this deployment sells. */
  PLAN_INVALID: 'gateway_plan_invalid',
  /** 400: the plan exists but is billed by contract, not through checkout. */
  PLAN_NOT_SELF_SERVE: 'gateway_plan_not_self_serve',
  /** 404: the organization has no Stripe customer, so there is no billing portal; use checkout. */
  BILLING_ACCOUNT_MISSING: 'gateway_billing_account_missing',
  /** 409: the organization already has a billing account; use the billing portal. */
  BILLING_ACCOUNT_EXISTS: 'gateway_billing_account_exists',
  /** 500: the stored Stripe customer id is malformed. This deployment's data needs fixing. */
  BILLING_ACCOUNT_INVALID: 'gateway_billing_account_invalid',
  /** 500: a Stripe call failed or answered without a session URL. */
  STRIPE_FAILED: 'gateway_stripe_failed',
  /** 404: no API key with that id in this organization. */
  API_KEY_NOT_FOUND: 'gateway_api_key_not_found',
  /** 500: the `api-keys-revoke` edge function did not answer, or answered non-2xx. */
  KEY_REVOCATION_FAILED: 'gateway_key_revocation_failed',
  /** 503: Auth0 `/userinfo` could not be reached or answered an error other than 401 or 403. */
  AUTH0_UNAVAILABLE: 'gateway_auth0_unavailable',
  /** 401: Auth0 `/userinfo` refused the caller's token (401 or 403). Sign in again. */
  USERINFO_REFUSED: 'gateway_userinfo_refused',
  /** 403: the caller's email address is not verified. */
  EMAIL_UNVERIFIED: 'gateway_email_unverified',
  /** 403: the caller's address has no domain, or is at an open mail provider, so no team can match it. */
  TEAM_DOMAIN_INELIGIBLE: 'gateway_team_domain_ineligible',
  /** 404: no team organization exists for the caller's email domain. */
  TEAM_NOT_FOUND: 'gateway_team_not_found',
  /** 409: the caller has a suspended or invited membership of the team; a team owner must act. */
  TEAM_MEMBERSHIP_INACTIVE: 'gateway_team_membership_inactive',
  /** 503: `AUTH0_LOG_STREAM_TOKEN` is not bound, so no log delivery is accepted. An operator binds it. */
  LOG_STREAM_UNCONFIGURED: 'gateway_log_stream_unconfigured',
  /** 401: the log stream's bearer token is missing or wrong. */
  LOG_STREAM_TOKEN_INVALID: 'gateway_log_stream_token_invalid',
  /** 404: no route serves this method and path. */
  ROUTE_NOT_FOUND: 'gateway_route_not_found',
  /** 503: `/health` found the database or the quota namespace unhealthy; the body's fields say which. */
  UNHEALTHY: 'gateway_unhealthy',
} as const;

export type GatewayErrorCode = typeof GATEWAY_ERROR_CODE[keyof typeof GATEWAY_ERROR_CODE];
