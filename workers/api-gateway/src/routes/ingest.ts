import { forbidden, unauthorized, unprocessableEntity, serviceUnavailable, json } from '../../../lib/http';
import { parseApiKey } from '../../../lib/api-keys';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import type { OrgMembership } from '../../../lib/types';
import { IngestEventRequestSchema, IngestOtelRequestSchema, type IngestEventRequest } from '../../../lib/types/usage';
import { auth0VerifyParams, resolveUserId, requireHmacSecret, type UserTokenOptions } from '../lib/helpers';
import { enforceOrgQuota } from '../lib/quota';
import { parseJsonBody, requireBearer, verifyGatewayApiKey, verifyGatewayJwt } from '../lib/coded-errors';
import { GATEWAY_ERROR_CODE } from '../error-codes';

type IngestAuth =
  | { ok: true; type: 'jwt'; sub: string; userId: string; keyId: null }
  | { ok: true; type: 'api_key'; userId: string; organizationId: string; keyId: string }
  | { ok: false; error: Response };

interface IngestHandlerOptions extends UserTokenOptions {
  hmacSecret?: string;
  supabaseUrl: string;
  serviceRoleKey: string;
  /**
   * Durable Object namespace for quota enforcement on both ingest routes. The router always
   * binds it; it is absent only in unit tests, where quota fails open.
   */
  doNamespace?: DurableObjectNamespace;
}

type QuotaReservation =
  | { ok: true; rateLimitHeaders: Record<string, string> }
  | { ok: false; response: Response };

/** Reserve one request of the org's quota; a 429 comes back as `response`. */
async function reserveQuota(orgId: string, opts: IngestHandlerOptions): Promise<QuotaReservation> {
  if (!opts.doNamespace) return { ok: true, rateLimitHeaders: {} };
  return enforceOrgQuota(orgId, {
    doNamespace: opts.doNamespace,
    supabaseUrl: opts.supabaseUrl,
    serviceRoleKey: opts.serviceRoleKey,
  });
}

async function resolveAuth(
  request: Request,
  opts: IngestHandlerOptions,
  sb: SupabaseClient,
): Promise<IngestAuth> {
  const tokenResult = await requireBearer(request);
  if (!tokenResult.ok) return tokenResult;

  const { token } = tokenResult;

  const parsedKey = parseApiKey(token);
  if (parsedKey.ok) {
    const secret = requireHmacSecret(opts.hmacSecret);
    if (!secret.ok) return secret;
    const keyResult = await verifyGatewayApiKey(token, secret.hmacSecret, sb);
    if (!keyResult.ok) return keyResult;
    return { ok: true, type: 'api_key', userId: keyResult.userId, organizationId: keyResult.organizationId, keyId: keyResult.apiKey.id };
  }

  const { key, issuerUrl, audience } = auth0VerifyParams(opts);
  const jwtResult = await verifyGatewayJwt(token, key, { issuerUrl, audience, requireAudience: true });
  if (!jwtResult.ok) return jwtResult;
  if (!jwtResult.payload.sub) return { ok: false, error: unauthorized('JWT missing sub claim', undefined, GATEWAY_ERROR_CODE.TOKEN_INVALID) };
  // usage_events.user_id is a uuid FK, so the sub must be translated before it is written.
  const user = await resolveUserId(jwtResult.payload.sub, sb);
  if (!user.ok) return user;
  return { ok: true, type: 'jwt', sub: jwtResult.payload.sub, userId: user.userId, keyId: null };
}

async function assertOrgAccess(
  auth: IngestAuth & { ok: true },
  orgId: string,
  sb: SupabaseClient,
): Promise<{ ok: true } | { ok: false; error: Response }> {
  if (auth.type === 'api_key') {
    return auth.organizationId === orgId
      ? { ok: true }
      : { ok: false, error: forbidden('API key does not belong to this organization', undefined, GATEWAY_ERROR_CODE.API_KEY_WRONG_ORG) };
  }

  const result = await sb.query<OrgMembership>('organization_memberships', {
    select: 'organization_id, user_id, role, status',
    filters: [
      { column: 'user_id', operator: 'eq', value: auth.userId },
      { column: 'organization_id', operator: 'eq', value: orgId },
      { column: 'status', operator: 'eq', value: 'active' },
    ],
    limit: 1,
  });

  // A failed read is a dependency outage, not a refusal: "not a member" is final to a caller.
  if (!result.ok) {
    console.error('[ingest] membership lookup failed for org', orgId, result.error);
    return { ok: false, error: serviceUnavailable('Membership query failed', undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE) };
  }
  if (result.data.length === 0) {
    return { ok: false, error: forbidden('Not a member of this organization', undefined, GATEWAY_ERROR_CODE.NOT_ORG_MEMBER) };
  }

  return { ok: true };
}

export async function handleIngestEvent(
  request: Request,
  opts: IngestHandlerOptions,
): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);

  const auth = await resolveAuth(request, opts, sb);
  if (!auth.ok) return auth.error;

  const bodyResult = await parseJsonBody(request);
  if (!bodyResult.ok) return bodyResult.error;

  const parsed = IngestEventRequestSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    const errors = parsed.error.flatten().fieldErrors;
    return unprocessableEntity('Validation failed', errors, GATEWAY_ERROR_CODE.REQUEST_INVALID);
  }

  const body = parsed.data;
  const access = await assertOrgAccess(auth, body.org_id, sb);
  if (!access.ok) return access.error;

  // Membership before quota, so a caller cannot spend an org's quota it does not belong
  // to (the UA08 ordering). Before CR42 this route reserved no quota at all.
  const quota = await reserveQuota(body.org_id, opts);
  if (!quota.ok) return quota.response;

  const requestId = crypto.randomUUID();
  const now = new Date().toISOString();

  const insertResult = await sb.insert('usage_events', {
    organization_id: body.org_id,
    user_id: auth.type === 'jwt' ? auth.userId : null,
    api_key_id: auth.keyId,
    metric_key: body.metric_key,
    quantity: body.quantity,
    route: body.route ?? null,
    request_id: requestId,
    source: body.source,
    status_code: body.status_code ?? null,
    latency_ms: body.latency_ms ?? null,
    metadata: body.metadata ?? {},
    created_at: now,
  });

  if (!insertResult.ok) {
    return serviceUnavailable('Failed to store usage event', undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE);
  }

  return applyRateLimitHeaders(
    json({ ok: true, request_id: requestId }, { status: 202 }),
    quota.rateLimitHeaders,
  );
}

export const OTEL_INGEST_ROUTE = '/v1/ingest/otel';
const OTEL_METRIC_KEY = 'otel_events';

/**
 * POST /v1/ingest/otel — OpenTelemetry span ingestion (API key auth only)
 *
 * Accepts a batch of simplified OTLP-compatible spans, writes a usage event
 * with metric_key='otel_events' and quantity=spans.length for quota tracking,
 * and stores span data in metadata.
 */
export async function handleIngestOtel(
  request: Request,
  opts: IngestHandlerOptions,
): Promise<Response> {
  const tokenResult = await requireBearer(request);
  if (!tokenResult.ok) return tokenResult.error;

  const parsedKey = parseApiKey(tokenResult.token);
  if (!parsedKey.ok) return unauthorized('OTEL ingest requires API key authentication', undefined, GATEWAY_ERROR_CODE.API_KEY_REQUIRED);

  const secret = requireHmacSecret(opts.hmacSecret);
  if (!secret.ok) return secret.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const keyResult = await verifyGatewayApiKey(tokenResult.token, secret.hmacSecret, sb);
  if (!keyResult.ok) return keyResult.error;

  const bodyResult = await parseJsonBody(request);
  if (!bodyResult.ok) return bodyResult.error;

  const parsed = IngestOtelRequestSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return unprocessableEntity('Validation failed', parsed.error.flatten().fieldErrors, GATEWAY_ERROR_CODE.REQUEST_INVALID);
  }

  const { spans } = parsed.data;
  const orgId = keyResult.organizationId;

  const quota = await reserveQuota(orgId, opts);
  if (!quota.ok) return quota.response;

  const requestId = crypto.randomUUID();
  const now = new Date().toISOString();

  const insertResult = await sb.insert('usage_events', {
    organization_id: orgId,
    user_id: null,
    api_key_id: keyResult.apiKey.id,
    metric_key: OTEL_METRIC_KEY,
    quantity: spans.length,
    route: OTEL_INGEST_ROUTE,
    request_id: requestId,
    source: 'ingest',
    status_code: null,
    latency_ms: null,
    metadata: { span_count: spans.length, spans },
    created_at: now,
  });

  if (!insertResult.ok) {
    return serviceUnavailable('Failed to store OTEL spans', undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE);
  }

  return applyRateLimitHeaders(
    json({ ok: true, request_id: requestId, span_count: spans.length }, { status: 202 }),
    quota.rateLimitHeaders,
  );
}

function applyRateLimitHeaders(response: Response, headers: Record<string, string>): Response {
  const entries = Object.entries(headers);
  if (entries.length === 0) return response;
  const merged = new Headers(response.headers);
  entries.forEach(([k, v]) => merged.set(k, v));
  // Precondition: response body must be unconsumed. Safe here since json() creates fresh Response.
  return new Response(response.clone().body, { status: response.status, headers: merged });
}
