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
import { serviceUnavailable } from '../../../lib/http';
import { GATEWAY_ERROR_CODE, type GatewayErrorCode } from '../error-codes';
import { supabaseErrorType } from './dependency-span';

const STATUS_SERVICE_UNAVAILABLE = 503;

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
  return new Response(JSON.stringify(tagged), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** The statuses with which Supabase refuses this Worker's service-role key, as `supabaseErrorType` reads them. */
const SUPABASE_REFUSAL_TYPES: ReadonlySet<string> = new Set(['401', '403']);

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
 * `gateway_supabase_unavailable` (down; retry). Neither sends `Retry-After` here. `error` is
 * the client's `error` text; undefined when the failure carried none, which reads as down.
 */
export function supabaseFailure(message: string, error: string | undefined): Response {
  if (isSupabaseRefusal(error)) {
    console.error('[supabase] the service-role key was refused:', supabaseErrorType(error ?? ''));
    return serviceUnavailable(message, undefined, GATEWAY_ERROR_CODE.SUPABASE_REFUSED);
  }
  return serviceUnavailable(message, undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE);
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
  const code = result.error.status !== STATUS_SERVICE_UNAVAILABLE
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
