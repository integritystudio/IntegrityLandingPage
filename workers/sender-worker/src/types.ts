import { z } from "zod";
import { RETRY_AFTER_HEADER } from "../../lib/http/status.js";

export const ROUTES = {
  HEALTH: "/health",
  SEND: "/send",
} as const;

export const HTTP_METHODS = {
  GET: "GET",
  POST: "POST",
  OPTIONS: "OPTIONS",
} as const;

export { HTTP_STATUS } from "../../lib/http/status.js";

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
  RECEIVER_ORG_MEMBERSHIP_INACTIVE: "ORG_MEMBERSHIP_INACTIVE",
  RECEIVER_EMAIL_UNAVAILABLE: "EMAIL_UNAVAILABLE",
  RECEIVER_PROVISION_ERROR: "PROVISION_ERROR",
  RECEIVER_PROVISION_RETRYABLE: "PROVISION_RETRYABLE",
  RECEIVER_NOT_IMPLEMENTED: "NOT_IMPLEMENTED",
  RECEIVER_DEPENDENCY_UNAVAILABLE: "DEPENDENCY_UNAVAILABLE",
  RECEIVER_DEPENDENCY_REFUSED: "DEPENDENCY_REFUSED",
  RECEIVER_INVALID_SIGNATURE: "INVALID_SIGNATURE",
  RECEIVER_INVALID_TIMESTAMP: "INVALID_TIMESTAMP",
  RECEIVER_PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  RECEIVER_UNSUPPORTED_MEDIA_TYPE: "UNSUPPORTED_MEDIA_TYPE",
  RECEIVER_MISSING_AUTH_HEADERS: "MISSING_AUTH_HEADERS",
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
  [ERROR_CODE.RECEIVER_ORG_MEMBERSHIP_INACTIVE]:
    "The account has no organization it can hold a key in, or its membership of that organization is not active. No key was created and repeating the request cannot help; the organization's owner or an operator must restore the membership.",
  [ERROR_CODE.RECEIVER_EMAIL_UNAVAILABLE]:
    "Auth0 accepted the token but its profile has no usable email address (no email scope, or a connection that supplies none). Signing in again returns the same profile; use an account that has an email.",
  [ERROR_CODE.RECEIVER_PROVISION_ERROR]:
    "The receiver failed while provisioning. The reason field, when present, names the stage; the underlying error is in the receiver's Sentry event provision.failure. Safe to retry with the same request_id.",
  [ERROR_CODE.RECEIVER_PROVISION_RETRYABLE]:
    "The key service did not confirm the key. The attempt was abandoned and any key it made was revoked, so retrying mints exactly one key.",
  [ERROR_CODE.RECEIVER_NOT_IMPLEMENTED]:
    "Receiver does not implement the requested action. Verify the action field is provision_api_key.",
  [ERROR_CODE.RECEIVER_DEPENDENCY_UNAVAILABLE]:
    "A service the receiver depends on did not answer. Nothing was created. Retry with the same request_id; details come from the reason field.",
  [ERROR_CODE.RECEIVER_DEPENDENCY_REFUSED]:
    "A service the receiver depends on refused the receiver's own credentials. Retrying cannot help until an operator fixes them. If the reason is key_cleanup_failed, a key may be live and the operator must remove it.",
  [ERROR_CODE.RECEIVER_INVALID_SIGNATURE]:
    "The receiver could not verify the sender's HMAC signature: its key map lacks the sender's key id, or the secrets differ. The user cannot fix this; an operator must align ACTIVE_KEY_ID and SIGNING_KEYS on both Workers.",
  [ERROR_CODE.RECEIVER_INVALID_TIMESTAMP]:
    "The receiver judged the signed timestamp too old or too far ahead. Retrying signs a fresh one; if it persists, a Worker clock is wrong and an operator must check.",
  [ERROR_CODE.RECEIVER_PAYLOAD_TOO_LARGE]:
    "The receiver refused the request body as over its size cap. Shorten name or org_name; repeating the same request is refused again.",
  [ERROR_CODE.RECEIVER_UNSUPPORTED_MEDIA_TYPE]:
    "The receiver refused the request's Content-Type. The sender always sends JSON, so this is a sender or receiver bug; an operator must investigate.",
  [ERROR_CODE.RECEIVER_MISSING_AUTH_HEADERS]:
    "The receiver found the signature headers missing from the forwarded request. The sender always sets them, so this is a sender or receiver bug; an operator must investigate.",
} as const;

/**
 * The sender's own reasons, in the receiver's `reason` field (observability-toolkit
 * `ERROR_REASON`): what narrows a code to one cause, so the client can tell a sender
 * fault from a receiver one without parsing the message.
 */
export const SENDER_REASON = {
  RECEIVER_BINDING_MISSING: "receiver_binding_missing",
  RECEIVER_UNREACHABLE: "receiver_unreachable",
  SEND_FAILED: "send_failed",
  RECEIVER_RESPONSE_UNREADABLE: "receiver_response_unreadable",
  SIGNING_KEY_UNRESOLVED: "signing_key_unresolved",
  REQUEST_FIELDS_INVALID: "request_fields_invalid",
  JWT_VERIFICATION_UNAVAILABLE: "jwt_verification_unavailable",
} as const;
export type SenderReason = (typeof SENDER_REASON)[keyof typeof SENDER_REASON];

/**
 * A longer explanation for a `reason`, preferred over the code's when both exist: the
 * reason is the narrower of the two. Reasons absent here fall back to the code.
 */
export const REASON_DESCRIPTIONS: Readonly<Record<string, string>> = {
  rate_limit_ip:
    "This network sent too many requests of any kind to the receiver. Wait for the time in details.retryAfterSeconds (also the Retry-After header).",
  rate_limit_ip_provision:
    "This network asked for too many API keys. The limit is per network, not per account, so others behind the same address count too. Wait for details.retryAfterSeconds.",
  rate_limit_user:
    "This account asked for too many API keys this hour. Wait for details.retryAfterSeconds; switching network does not help.",
  email_domain_malformed:
    "The part of the email after @ is not a registrable domain (no public suffix, or not a domain at all).",
  email_domain_no_mx:
    "The email's domain publishes no MX record, so it cannot receive mail. Check the address for a typo.",
  payload_fields_invalid:
    "The receiver rejected the payload's shape. details.fields lists the paths that were missing or malformed.",
  key_limit_reached:
    "The organization holds as many API keys as its plan allows (details.currentCount of details.limit). Revoke one or upgrade the plan; waiting does not free a slot.",
  auth0_unavailable:
    "Auth0's /userinfo did not answer, or answered with its own rate limit or a server error. Nothing was created. Retry with the same request_id.",
  retry_cleanup_failed:
    "A key from an earlier attempt of this click could not be revoked or looked up, so no new key was made. Retry with the same request_id, which repeats the cleanup.",
  rate_limit_store_failed:
    "The receiver could not read or write its rate-limit counter. Nothing was created. Retry with the same request_id.",
  account_lookup_failed:
    "The receiver could not read the users table. Nothing was created. Retry with the same request_id.",
  organization_setup_failed:
    "The receiver could not create or read the organization, its membership, its plan or the dashboard role. No key was made; an organization may exist and is reused on retry.",
  key_service_failed:
    "The api-keys-create function refused the request, before inserting anything, for a reason other than the key limit. No key was made. A 4xx repeats: the same request will be refused again. A 503 is transient, so retry with the same request_id.",
  rate_limit_user_judge_config:
    "This account made too many judge configuration changes this hour. Nothing was changed. Wait for details.retryAfterSeconds; switching network does not help.",
  rate_limit_user_provider_accounts:
    "This account asked for too many provider-account bindings this hour. Wait for details.retryAfterSeconds; switching network does not help.",
  nonce_store_failed:
    "The receiver could not read or write its replay-protection store. Nothing was created. Retry with the same request_id; the sender signs it afresh.",
  key_cleanup_failed_no_request_id:
    "The key service's outcome was unknown, the cleanup failed, and the request carried no request_id, so a retry cannot remove a key that may be live. An operator must revoke it; the receiver has raised provision.orphan_key_possible.",
  key_cleanup_failed:
    "The key service's outcome was unknown and the cleanup failed, so a key nobody saw may be live. Retry with the same request_id, which revokes it and mints a new one; the receiver has also raised provision.orphan_key_possible for an operator.",
  key_outcome_unknown:
    "The key service timed out or answered unreadably. The attempt was abandoned and any key it made was revoked, so retrying mints exactly one key.",
  receiver_misconfigured:
    "The receiver is missing a binding it cannot run without and is refusing every request. An operator must fix its configuration.",
  receiver_binding_missing:
    "The sender Worker has no RECEIVER service binding, so nothing was sent. An operator must fix its wrangler configuration.",
  receiver_unreachable:
    "The sender could not reach the receiver Worker over its service binding. Nothing was provisioned. Retry with the same request_id.",
  receiver_response_unreadable:
    "The receiver answered, but the sender could not read its answer. The receiver may have minted a key that this response never delivered. Retry with the same request_id, which revokes any key an earlier attempt made.",
  send_failed:
    "The sender failed before or while forwarding the request. Whether the receiver saw it is unknown; retry with the same request_id.",
  signing_key_unresolved:
    "The sender has no usable signing key, so the request was not signed and not sent. An operator must fix ACTIVE_KEY_ID or SIGNING_KEYS.",
  request_fields_invalid:
    "The sender rejected the request's shape before signing it. details.fields lists the fields that were missing or malformed.",
};

// Cloudflare Pages preview deployments for the integritystudio-ai project are served at
// https://<deploy-hash>.integritystudio-ai-c1a.pages.dev (and named-branch aliases). These
// hostnames are owned exclusively by this account's Pages project, so matching the suffix is
// safe and lets preview builds exercise the live sender without per-deploy ALLOWED_ORIGINS_JSON
// edits. The shared helper anchors on the leading dot (the bare alias and lookalike hosts such
// as `…pages.dev.attacker.com` do not match) and accepts only https origins.
export const PAGES_PREVIEW_HOST_SUFFIX = ".integritystudio-ai-c1a.pages.dev";

export const CORS_ALLOW_HEADERS = "content-type, authorization, x-session-data";
// A browser reads only the CORS-safelisted response headers unless told otherwise; the
// receiver's Retry-After on a 429 is not one of them (PR04).
export const CORS_EXPOSE_HEADERS = RETRY_AFTER_HEADER;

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
  RETRY_AFTER: "retry-after",
} as const;

export { CONTENT_TYPES } from "../../lib/http/status.js";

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
  /**
   * The Auth0 tenant, its optional custom domain and the API audience that `/send` checks a
   * token against (PR01). Plain `vars` in wrangler.toml, not secrets. Unset, `/send` answers
   * 503 `jwt_verification_unavailable` for every request: a token is never forwarded
   * unverified because the configuration is missing.
   */
  AUTH0_DOMAIN?: string;
  AUTH0_CUSTOM_DOMAIN?: string;
  AUTH0_AUDIENCE?: string;
  ALLOWED_ORIGINS_JSON?: string;
  /** Optional: unset disables Sentry reporting; nothing else changes. */
  SENTRY_DSN?: string;
  /** Read by the Sentry SDK itself; set per environment in wrangler.toml. */
  SENTRY_ENVIRONMENT?: string;
}
