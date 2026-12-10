import { z } from "zod";

export const ROUTES = {
  HEALTH: "/health",
  SEND: "/send",
} as const;

export const HTTP_METHODS = {
  GET: "GET",
  POST: "POST",
  OPTIONS: "OPTIONS",
} as const;

export const HTTP_STATUS = {
  OK: 200,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INTERNAL_SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
} as const;

export const ERROR_CODE = {
  MISSING_FIELDS: "MISSING_FIELDS",
  INVALID_EMAIL: "INVALID_EMAIL",
  INVALID_AUTH: "INVALID_AUTH",
  JSON_PARSE_ERROR: "JSON_PARSE_ERROR",
  UNKNOWN_ACTION: "UNKNOWN_ACTION",
  RECEIVER_ERROR: "RECEIVER_ERROR",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  SIGNING_KEY_UNRESOLVED: "SIGNING_KEY_UNRESOLVED",
  // Receiver-specific codes — proxied verbatim in error responses
  RECEIVER_QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  RECEIVER_RATE_LIMITED: "RATE_LIMITED",
  RECEIVER_REPLAY_DETECTED: "REPLAY_DETECTED",
  RECEIVER_INVALID_EMAIL_DOMAIN: "INVALID_EMAIL_DOMAIN",
  RECEIVER_EMAIL_NOT_VERIFIED: "EMAIL_NOT_VERIFIED",
  RECEIVER_INVALID_TOKEN: "INVALID_TOKEN",
  RECEIVER_EMAIL_MISMATCH: "EMAIL_MISMATCH",
  RECEIVER_USER_NOT_FOUND: "USER_NOT_FOUND",
  RECEIVER_NOT_IMPLEMENTED: "NOT_IMPLEMENTED",
} as const;
export type ErrorCode = (typeof ERROR_CODE)[keyof typeof ERROR_CODE];

export const ERROR_DESCRIPTIONS: Partial<Record<ErrorCode, string>> = {
  [ERROR_CODE.MISSING_FIELDS]:
    "Request body is missing one or more required fields. Check the endpoint contract for the expected schema.",
  [ERROR_CODE.INVALID_EMAIL]:
    "Email field failed format validation. Must match a standard local@domain.tld pattern with no whitespace.",
  [ERROR_CODE.INVALID_AUTH]:
    "JWT is missing, malformed, or expired. Sign in again (Auth0 Universal Login) to obtain a fresh token.",
  [ERROR_CODE.JSON_PARSE_ERROR]:
    "Request body is not valid JSON. Ensure content-type: application/json and a well-formed body.",
  [ERROR_CODE.UNKNOWN_ACTION]:
    "The action field does not match a supported discriminant. Supported value: provision_api_key.",
  [ERROR_CODE.RECEIVER_ERROR]:
    "Receiver worker returned a non-2xx response that could not be classified further. Check receiver logs.",
  [ERROR_CODE.FORBIDDEN]:
    "Request origin is not in the allowed origins list. Configure ALLOWED_ORIGINS_JSON on the worker if this origin should be permitted.",
  [ERROR_CODE.NOT_FOUND]:
    "No route matches the request method and path. Supported routes: GET /health, POST /send.",
  [ERROR_CODE.INTERNAL_ERROR]:
    "Unclassified server error. Check worker logs for the underlying cause (missing env var, upstream timeout, or unhandled exception).",
  [ERROR_CODE.SIGNING_KEY_UNRESOLVED]:
    "No usable signing key could be resolved from ACTIVE_KEY_ID + SIGNING_KEYS, so the request was not signed and not sent. Deliberately fails closed rather than downgrading to SHARED_SECRET — see BACKLOG.md CR29. Check the worker logs for which of the four causes fired (ACTIVE_KEY_ID unset, or SIGNING_KEYS unbound, malformed, or missing that key id), then correct the binding.",
  [ERROR_CODE.RECEIVER_QUOTA_EXCEEDED]:
    "Tier quota reached for API key provisioning. Starter=3, Growth=10, Enterprise=unlimited. Upgrade tier or revoke unused keys to proceed.",
  [ERROR_CODE.RECEIVER_RATE_LIMITED]:
    "Receiver rate limiter rejected the request. Retry after the configured window expires; check Retry-After header if present.",
  [ERROR_CODE.RECEIVER_REPLAY_DETECTED]:
    "Receiver detected a replayed HMAC signature (nonce already seen within the replay window). Generate a fresh timestamp and re-sign the request.",
  [ERROR_CODE.RECEIVER_INVALID_EMAIL_DOMAIN]:
    "Receiver rejected the email domain. Likely causes: disposable/blocklisted domain, failed MX lookup, or domain not in the allowlist.",
  [ERROR_CODE.RECEIVER_EMAIL_NOT_VERIFIED]:
    "The account's email address is not verified at Auth0, so no key or organization is created (sign-up review S4). Follow the link in the verification email, then retry; no new sign-in is needed.",
  [ERROR_CODE.RECEIVER_INVALID_TOKEN]:
    "Auth0 refused the token at /userinfo (expired, revoked or issued for another tenant). Sign in again to obtain a fresh token; repeating the request cannot help.",
  [ERROR_CODE.RECEIVER_EMAIL_MISMATCH]:
    "The email in the request is not the email of the signed-in Auth0 account. Send the account's own address.",
  [ERROR_CODE.RECEIVER_USER_NOT_FOUND]:
    "No users row exists for this Auth0 account: the post-login Action has not written it. Sign out and sign in again; if it persists, check the Action's logs.",
  [ERROR_CODE.RECEIVER_NOT_IMPLEMENTED]:
    "Receiver does not implement the requested action. Verify the action field is provision_api_key.",
} as const;

export const CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
export const CORS_ALLOW_HEADERS = "content-type, authorization, x-session-data";

export const RECEIVER_PATHS = {
  INBOX: "/inbox",
} as const;

export const HEADER_NAMES = {
  CONTENT_TYPE: "content-type",
  AUTHORIZATION: "authorization",
  TIMESTAMP: "x-timestamp",
  SIGNATURE: "x-signature",
  KEY_ID: "x-key-id",
  // Client IP: read from the inbound request, forwarded to the receiver so its
  // Analytics Engine metrics can index by real client IP (per-IP 401 monitoring).
  CF_CONNECTING_IP: "CF-Connecting-IP",
  X_FORWARDED_FOR: "X-Forwarded-For",
} as const;

export const CONTENT_TYPES = {
  JSON: "application/json; charset=utf-8",
} as const;

export const ProvisionApiKeyRequestSchema = z.object({
  action: z.literal("provision_api_key"),
  jwt: z.string().jwt(),
  name: z.string().min(1),
  email: z.string().email(),
  // No `tier` (CR37): the receiver used to write it as a new org's current_plan and pick the
  // membership role from it. The plan is server-side state; a request carrying `tier` (the
  // Flutter app still sends one) is accepted and the field is stripped.
  // org_name is optional: it names a new personal org, which otherwise takes the email.
  // The receiver creates no team orgs since sign-up review S1 option A (2026-12-09), so
  // it is ignored when the key goes to a team org the user already belongs to.
  org_name: z.string().min(1).optional(),
  // Sign-up review S8: one UUID per click, the same on every retry of that click. The
  // receiver revokes the key an earlier attempt with the same id minted, since a retry
  // means its token never reached the browser. Optional: an older client sends none.
  request_id: z.string().uuid().optional(),
});

export const SendRequestSchema = z.discriminatedUnion("action", [
  ProvisionApiKeyRequestSchema,
]);

export const SERVICE_NAME = "api-provisioning-sender";

export interface Env {
  /**
   * Retired — SIGNING_KEYS + ACTIVE_KEY_ID are the only outbound credential (CR29, closed
   * 2026-08-03). Unbound from production and deleted from Doppler; nothing reads it. Still
   * declared, and still set in the test fixtures with a value different from the active key,
   * so the tests prove that signing does not fall back to it while it is present. Do not
   * remove the declaration or the fixture value — that turns "unreachable" into "absent".
   */
  SHARED_SECRET?: string;
  /** JSON-encoded Record<string, string> mapping keyId → secret. Required to sign anything. */
  SIGNING_KEYS?: string;
  /**
   * The key ID to use from SIGNING_KEYS, sent as x-key-id. Required: with this unset the worker
   * cannot sign, because the receiver rejects a request that carries no key id.
   */
  ACTIVE_KEY_ID?: string;
  /** Service binding to api-provisioning-receiver. */
  RECEIVER: Fetcher;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  ALLOWED_ORIGINS_JSON?: string;
  /** Optional: unset disables Sentry reporting; nothing else changes. */
  SENTRY_DSN?: string;
  /** Read by the Sentry SDK itself; set per environment in wrangler.toml. */
  SENTRY_ENVIRONMENT?: string;
}
