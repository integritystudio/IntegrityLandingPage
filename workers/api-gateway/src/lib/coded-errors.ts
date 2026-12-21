/**
 * Codes for the refusals this Worker takes from the shared library (`workers/lib`) rather
 * than building itself: the bearer-token check, JWT and API-key verification, and JSON
 * body parsing. Those helpers are shared with the other Workers and send no `code`, so the
 * gateway adds its own after the call, by which call refused and, for JWT verification,
 * by the `reason` it gives each 503 (an unset audience, or a key set it could not fetch).
 * No message text is read. Status, message, headers and every other field stay as the helper built them.
 */
import { requireBearerToken, safeParseJson } from '../../../lib/http/request';
import { verifyJwt, type JwtPayload, type JwtVerificationKey, type VerifyJwtOptions } from '../../../lib/auth';
import { verifyApiKey, type VerifyApiKeyResult } from '../../../lib/api-keys';
import { zodValidationError } from '../../../lib/validation';
import type { SupabaseClient } from '../../../lib/supabase';
import type { ZodError } from 'zod';
import { errorResponse, serviceUnavailable, HTTP_STATUS, RETRY_AFTER_HEADER } from '../../../lib/http';
import { GATEWAY_ERROR_CODE, type GatewayErrorCode } from '../error-codes';
import { supabaseErrorType } from './dependency-span';


/**
 * The `Retry-After` of a dependency that is down (docs/reliability/error-and-limit-handling.md in
 * observability-toolkit, § 2 "Dependency down"): short and fixed, since the gateway cannot know when
 * Supabase, Auth0, Stripe or the revocation function recovers. The 10 s obtool-api's `d1_overloaded` asks for.
 */
export const DEPENDENCY_RETRY_AFTER_SECONDS = 10;

/**
 * The codes that mean "a dependency was down, retry soon". Every response with one carries
 * `Retry-After: DEPENDENCY_RETRY_AFTER_SECONDS`; no other 503 does: a "refused us" or "not configured" code
 * names a fault no wait fixes.
 */
const DEPENDENCY_DOWN_CODES = [
  GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE,
  GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE,
  GATEWAY_ERROR_CODE.STRIPE_UNAVAILABLE,
  GATEWAY_ERROR_CODE.KEY_REVOCATION_FAILED,
] as const;
export type DependencyDownCode = (typeof DEPENDENCY_DOWN_CODES)[number];
const DEPENDENCY_DOWN_CODE_SET: ReadonlySet<GatewayErrorCode> = new Set(DEPENDENCY_DOWN_CODES);

/** The headers of a "dependency down" 503: `Retry-After` of `DEPENDENCY_RETRY_AFTER_SECONDS`. */
export function dependencyRetryHeaders(): Record<string, string> {
  return { [RETRY_AFTER_HEADER]: String(DEPENDENCY_RETRY_AFTER_SECONDS) };
}

/** `serviceUnavailable` for a dependency that is down: the same body, with the fixed `Retry-After`. */
export function dependencyUnavailable(message: string, code: DependencyDownCode): Response {
  return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, message, undefined, { headers: dependencyRetryHeaders() }, code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The same response with `code` added inside its `error` object, beside `message`. A body
 * that is not `{ error: { ... } }` JSON is returned untouched, so a helper that changes its
 * shape loses the code (and the route test says so) rather than gaining a new shape here.
 */
export async function withErrorCode(response: Response, code: GatewayErrorCode): Promise<Response> {
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }
  if (!isRecord(body) || !isRecord(body.error)) return response;
  const { message, ...rest } = body.error;
  const tagged = { ...body, error: { message, code, ...rest } };
  const headers = new Headers(response.headers);
  // A shared helper's 503 that the code names "dependency down" gets the gateway's fixed wait.
  if (DEPENDENCY_DOWN_CODE_SET.has(code)) headers.set(RETRY_AFTER_HEADER, String(DEPENDENCY_RETRY_AFTER_SECONDS));
  return new Response(JSON.stringify(tagged), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The statuses with which Supabase refuses this Worker's service-role key, whether at
 * PostgREST or at an edge function (§ 2, Dependency refused us): an operator must act.
 */
export const SUPABASE_KEY_REFUSED_STATUSES: ReadonlySet<number> = new Set([
  HTTP_STATUS.UNAUTHORIZED,
  HTTP_STATUS.FORBIDDEN,
]);
/** The same statuses as `supabaseErrorType` reads them out of a client's `error` text. */
const SUPABASE_REFUSAL_TYPES: ReadonlySet<string> = new Set([...SUPABASE_KEY_REFUSED_STATUSES].map(String));

/**
 * Whether a failed Supabase call's `error` text (`HTTP nnn: …`, from `workers/lib/supabase.ts`)
 * is Supabase refusing this Worker's own key: a 401 or 403. Every other failure, an
 * unclassified 4xx included, stays "down" so it is retried (§ 2).
 */
export function isSupabaseRefusal(error: string | undefined): boolean {
  return error !== undefined && SUPABASE_REFUSAL_TYPES.has(supabaseErrorType(error));
}

/**
 * The 503 for a failed Supabase call: `gateway_supabase_refused` when Supabase refused the
 * service-role key (an operator must fix it; no retry passes), else
 * `gateway_supabase_unavailable` (down; retry, with `Retry-After`). `error` is
 * the client's `error` text; undefined when the failure carried none, which reads as down.
 */
export function supabaseFailure(message: string, error: string | undefined): Response {
  if (isSupabaseRefusal(error)) {
    console.error('[supabase] the service-role key was refused:', supabaseErrorType(error ?? ''));
    return serviceUnavailable(message, undefined, GATEWAY_ERROR_CODE.SUPABASE_REFUSED);
  }
  return dependencyUnavailable(message, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE);
}

/** `requireBearerToken`, with `gateway_auth_missing` on its 401. */
export async function requireBearer(
  request: Request,
): Promise<{ ok: true; token: string } | { ok: false; error: Response }> {
  const result = requireBearerToken(request);
  if (result.ok) return result;
  return { ok: false, error: await withErrorCode(result.error, GATEWAY_ERROR_CODE.AUTH_MISSING) };
}

/**
 * `verifyJwt`, with `gateway_token_verification_unconfigured` on its unset-audience and
 * unset-domain 503s,
 * `gateway_auth0_unavailable` on its 503 for a key set that could not be fetched (Auth0 is
 * down; the token was not judged), and `gateway_token_invalid` on each 401.
 */
export async function verifyGatewayJwt(
  token: string,
  key: JwtVerificationKey,
  opts: VerifyJwtOptions,
): Promise<{ ok: true; payload: JwtPayload } | { ok: false; error: Response }> {
  const result = await verifyJwt(token, key, opts);
  if (result.ok) return result;
  const code = result.reason === 'jwks_unavailable'
    ? GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE
    : result.reason === 'audience_unconfigured' || result.reason === 'issuer_unconfigured'
      ? GATEWAY_ERROR_CODE.TOKEN_VERIFICATION_UNCONFIGURED
      : GATEWAY_ERROR_CODE.TOKEN_INVALID;
  return { ok: false, error: await withErrorCode(result.error, code) };
}

/**
 * `verifyApiKey`, with `gateway_api_key_invalid` on each of its 401s and, on its 503 (the only
 * one: the `api_keys` read failed), `gateway_supabase_refused` when Supabase refused the
 * service-role key, else `gateway_supabase_unavailable`.
 */
export async function verifyGatewayApiKey(
  token: string,
  hmacSecret: string,
  sb: SupabaseClient,
): Promise<VerifyApiKeyResult> {
  const result = await verifyApiKey(token, hmacSecret, sb);
  if (result.ok) return result;
  const code = result.error.status !== HTTP_STATUS.SERVICE_UNAVAILABLE
    ? GATEWAY_ERROR_CODE.API_KEY_INVALID
    : isSupabaseRefusal(result.dependencyError)
      ? GATEWAY_ERROR_CODE.SUPABASE_REFUSED
      : GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE;
  return { ok: false, error: await withErrorCode(result.error, code) };
}

/** `safeParseJson`, with `gateway_body_not_json` on its 400. */
export async function parseJsonBody(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false; error: Response }> {
  const result = await safeParseJson(request);
  if (result.ok) return result;
  return { ok: false, error: await withErrorCode(result.error, GATEWAY_ERROR_CODE.BODY_NOT_JSON) };
}

/** `zodValidationError`'s 422, with `gateway_request_invalid`. */
export function codedValidationError(error: ZodError): Promise<Response> {
  return withErrorCode(zodValidationError(error), GATEWAY_ERROR_CODE.REQUEST_INVALID);
}
