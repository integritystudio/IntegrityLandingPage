import { unauthorized, unprocessableEntity, json, withHeaders, HTTP_STATUS } from '../../../lib/http';
import { parseApiKey } from '../../../lib/api-keys';
import { createSupabaseClient } from '../../../lib/supabase';
import { IngestEventRequestSchema, IngestOtelRequestSchema } from '../../../lib/types/usage';
import { authorizeOrgCaller, resolveKeyOrJwt, requireHmacSecret, type UserTokenOptions } from '../lib/helpers';
import { enforceOrgQuota, readOrgRowTraced } from '../lib/quota';
import type { OrgRowRead } from '../lib/helpers';
import { parseJsonBody, requireBearer, verifyGatewayApiKey, supabaseFailure } from '../lib/coded-errors';
import { GATEWAY_ERROR_CODE } from '../error-codes';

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

/**
 * Reserve one request of the org's quota; a 429 comes back as `response`. `org` is the org row's
 * read, started by the caller so it can overlap other work; null only without a quota namespace.
 */
async function reserveQuota(
  orgId: string,
  opts: IngestHandlerOptions,
  org: Promise<OrgRowRead> | null,
): Promise<QuotaReservation> {
  if (!opts.doNamespace || !org) return { ok: true, rateLimitHeaders: {} };
  return enforceOrgQuota(orgId, {
    doNamespace: opts.doNamespace,
    supabaseUrl: opts.supabaseUrl,
    serviceRoleKey: opts.serviceRoleKey,
  }, { org: await org });
}

/** Start the org row read the quota check needs, when there is a quota to check. */
function startOrgRead(orgId: string, opts: IngestHandlerOptions): Promise<OrgRowRead> | null {
  return opts.doNamespace ? readOrgRowTraced(opts, orgId) : null;
}

export async function handleIngestEvent(
  request: Request,
  opts: IngestHandlerOptions,
): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);

  const resolved = await resolveKeyOrJwt(request, opts, sb);
  if (!resolved.ok) return resolved.error;
  const auth = resolved.caller;

  const bodyResult = await parseJsonBody(request);
  if (!bodyResult.ok) return bodyResult.error;

  const parsed = IngestEventRequestSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    const errors = parsed.error.flatten().fieldErrors;
    return unprocessableEntity('Validation failed', errors, GATEWAY_ERROR_CODE.REQUEST_INVALID);
  }

  const body = parsed.data;
  // The org row read and the membership check overlap: neither depends on the other, and the
  // read spends nothing. The quota is still reserved only after access passes, so a caller
  // cannot spend an org's quota it does not belong to (the UA08 ordering). Before CR42 this
  // route reserved no quota at all.
  const orgRead = startOrgRead(body.org_id, opts);
  const access = await authorizeOrgCaller(auth, body.org_id, sb, 'ingest');
  if (!access.ok) {
    void orgRead?.catch(() => undefined);
    return access.error;
  }
  const quota = await reserveQuota(body.org_id, opts, orgRead);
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
    return supabaseFailure('Failed to store usage event', insertResult.error);
  }

  return withHeaders(
    json({ ok: true, request_id: requestId }, { status: HTTP_STATUS.ACCEPTED }),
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
  const tokenResult = requireBearer(request);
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

  const quota = await reserveQuota(orgId, opts, startOrgRead(orgId, opts));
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
    return supabaseFailure('Failed to store OTEL spans', insertResult.error);
  }

  return withHeaders(
    json({ ok: true, request_id: requestId, span_count: spans.length }, { status: HTTP_STATUS.ACCEPTED }),
    quota.rateLimitHeaders,
  );
}
