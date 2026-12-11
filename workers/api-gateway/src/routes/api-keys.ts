import { ok, created, forbidden, notFound, badRequest, serviceUnavailable } from '../../../lib/http';
import { generateApiKey, hashApiKeySecret } from '../../../lib/api-keys';
import { safeParseJson, isJsonRequest } from '../../../lib/http/request';
import { CreateApiKeyBodySchema, type CreateApiKeyBody } from '../../../lib/types/request-bodies';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import type { OrgMembership, ApiKey, OrgRole } from '../../../lib/types';
import { resolveJwt, writeAuditLog, auth0VerifyParams, requireHmacSecret, type UserTokenOptions } from '../lib/helpers';
import { codedValidationError, dependencyUnavailable, supabaseFailure } from '../lib/coded-errors';
import { GATEWAY_ERROR_CODE } from '../error-codes';

interface ApiKeysHandlerOptions extends UserTokenOptions {
  hmacSecret?: string;
  supabaseUrl: string;
  serviceRoleKey: string;
}

/** Roles that may create or revoke org API keys (viewers and billing-only roles excluded). */
const API_KEY_ROLES: OrgRole[] = ['owner', 'admin', 'member'];

async function assertOrgMembership(
  userId: string,
  orgId: string,
  sb: SupabaseClient,
): Promise<{ ok: true; membership: OrgMembership } | { ok: false; error: Response }> {
  const result = await sb.query<OrgMembership>('organization_memberships', {
    select: 'organization_id, user_id, role, status',
    filters: [
      { column: 'user_id', operator: 'eq', value: userId },
      { column: 'organization_id', operator: 'eq', value: orgId },
      { column: 'status', operator: 'eq', value: 'active' },
    ],
    limit: 1,
  });

  // A failed read is a dependency outage, not a refusal: "not a member" is final to a caller.
  if (!result.ok) {
    console.error('[api-keys] membership lookup failed for org', orgId, result.error);
    return { ok: false, error: supabaseFailure('Membership query failed', result.error) };
  }
  if (result.data.length === 0) {
    return { ok: false, error: forbidden('Not a member of this organization', undefined, GATEWAY_ERROR_CODE.NOT_ORG_MEMBER) };
  }

  return { ok: true, membership: result.data[0] };
}

/** The caller's `users` row: 503 when the read fails, 404 only when no row matches. */
async function lookupUserByAuth0Id(
  auth0Id: string,
  sb: SupabaseClient,
): Promise<{ ok: true; user: { id: string } } | { ok: false; error: Response }> {
  const result = await sb.query<{ id: string; auth0_id: string }>('users', {
    select: 'id, auth0_id',
    filters: [{ column: 'auth0_id', operator: 'eq', value: auth0Id }],
    limit: 1,
  });

  if (!result.ok) {
    console.error('[api-keys] users lookup failed for sub', auth0Id, result.error);
    return { ok: false, error: supabaseFailure('User query failed', result.error) };
  }
  if (result.data.length === 0) return { ok: false, error: notFound('User not found', undefined, GATEWAY_ERROR_CODE.USER_NOT_FOUND) };
  return { ok: true, user: result.data[0] };
}

export async function handleCreateApiKey(
  request: Request,
  orgId: string,
  opts: ApiKeysHandlerOptions,
): Promise<Response> {
  const auth = await resolveJwt(request, auth0VerifyParams(opts));
  if (!auth.ok) return auth.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);

  // organization_memberships.user_id is the internal uuid, not the Auth0 sub, so the
  // user row has to be resolved before membership can be checked.
  const userResult = await lookupUserByAuth0Id(auth.sub, sb);
  if (!userResult.ok) return userResult.error;
  const { user } = userResult;

  const membershipResult = await assertOrgMembership(user.id, orgId, sb);
  if (!membershipResult.ok) return membershipResult.error;

  if (!API_KEY_ROLES.includes(membershipResult.membership.role)) {
    return forbidden('Insufficient role to manage API keys', undefined, GATEWAY_ERROR_CODE.ROLE_INSUFFICIENT);
  }

  // The body is optional: a bodiless request mints a key named 'Default' with no expiry.
  let body: CreateApiKeyBody = {};
  if (isJsonRequest(request)) {
    const raw = await safeParseJson(request);
    if (!raw.ok) return badRequest('Invalid JSON body', undefined, GATEWAY_ERROR_CODE.BODY_NOT_JSON);
    const parsed = CreateApiKeyBodySchema.safeParse(raw.data);
    if (!parsed.success) return codedValidationError(parsed.error);
    body = parsed.data;
  }

  // Minting a key whose hash cannot be reproduced would create an unusable credential,
  // so refuse before generating rather than storing a hash keyed on nothing.
  const hmac = requireHmacSecret(opts.hmacSecret);
  if (!hmac.ok) return hmac.error;

  const { token, prefix, secret } = generateApiKey();
  const hash = await hashApiKeySecret(secret, hmac.hmacSecret);

  const keyName = body.name ?? 'Default';

  const insertResult = await sb.insert(
    'api_keys',
    {
      user_id: user.id,
      organization_id: orgId,
      prefix,
      hash,
      name: keyName,
      tier: 'starter',
      status: 'active',
      expires_at: body.expires_at ?? null,
    },
    { returning: 'representation' },
  );

  if (!insertResult.ok || !Array.isArray(insertResult.data) || insertResult.data.length === 0) {
    console.error('Failed to insert api key:', insertResult);
    return supabaseFailure('Failed to create API key', insertResult.ok ? undefined : insertResult.error);
  }

  const inserted = insertResult.data[0] as ApiKey;

  await writeAuditLog(sb, {
    organization_id: orgId,
    actor_user_id: user.id,
    action: 'api_key.created',
    target_type: 'api_key',
    target_id: String(inserted.id),
    new_values: { name: keyName, tier: 'starter', prefix },
  });

  return created({
    id: inserted.id,
    name: keyName,
    prefix,
    tier: 'starter',
    status: 'active',
    expires_at: body.expires_at ?? null,
    created_at: inserted.created_at,
    // Token shown ONCE — never stored, must be saved by caller
    token,
  });
}

/** Statuses on which Supabase refused this Worker's service key at the function (§ 2, Dependency refused us). */
const REVOCATION_KEY_REFUSED = new Set([401, 403]);
const STATUS_NOT_FOUND = 404;

/**
 * Whether a non-2xx from `api-keys-revoke` means the dependency refused us (an operator must
 * act) rather than that it is down (retry). Sorted by status and body shape, never by message:
 *
 * - 401 or 403: our service key was refused.
 * - 404 whose body is not the function's own `{ "error": "..." }` envelope: the function is
 *   not deployed (the platform answers that 404, not the function).
 * - Anything else, the function's own 404 included (it answers one when it cannot read the
 *   key row, which this Worker read a moment earlier), is kept in "down" and retried.
 */
function revocationRefusedUs(status: number, bodyText: string): boolean {
  if (REVOCATION_KEY_REFUSED.has(status)) return true;
  if (status !== STATUS_NOT_FOUND) return false;
  return !isFunctionErrorEnvelope(bodyText);
}

function isFunctionErrorEnvelope(bodyText: string): boolean {
  try {
    const body: unknown = JSON.parse(bodyText);
    return typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string';
  } catch {
    return false;
  }
}

export async function handleRevokeApiKey(
  request: Request,
  orgId: string,
  keyId: string,
  opts: ApiKeysHandlerOptions,
): Promise<Response> {
  const auth = await resolveJwt(request, auth0VerifyParams(opts));
  if (!auth.ok) return auth.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);

  const userResult = await lookupUserByAuth0Id(auth.sub, sb);
  if (!userResult.ok) return userResult.error;
  const { user } = userResult;

  const membershipResult = await assertOrgMembership(user.id, orgId, sb);
  if (!membershipResult.ok) return membershipResult.error;

  if (!API_KEY_ROLES.includes(membershipResult.membership.role)) {
    return forbidden('Insufficient role to manage API keys', undefined, GATEWAY_ERROR_CODE.ROLE_INSUFFICIENT);
  }

  const keyResult = await sb.query<ApiKey>('api_keys', {
    filters: [
      { column: 'id', operator: 'eq', value: keyId },
      { column: 'organization_id', operator: 'eq', value: orgId },
    ],
    limit: 1,
  });

  if (!keyResult.ok) {
    console.error('[api-keys] api_keys lookup failed for key', keyId, keyResult.error);
    return supabaseFailure('API key query failed', keyResult.error);
  }
  if (keyResult.data.length === 0) {
    return notFound('API key not found', undefined, GATEWAY_ERROR_CODE.API_KEY_NOT_FOUND);
  }

  // Delegate to the api-keys-revoke edge function, which atomically revokes in
  // the DB and deletes the AUTH KV record. The gateway cannot write that KV
  // namespace directly, so without this call a "revoked" key keeps authenticating
  // to obtool-ingest and obtool-api until the KV record expires (CR64).
  const fnRes = await fetch(
    `${opts.supabaseUrl}/functions/v1/api-keys-revoke`,
    {
      method: 'POST',
      headers: {
        apikey: opts.serviceRoleKey,
        Authorization: `Bearer ${opts.serviceRoleKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ keyId }),
    },
  ).catch(() => null);

  if (!fnRes?.ok) {
    const errText = fnRes ? await fnRes.text().catch(() => '') : '';
    const refused = fnRes !== null && revocationRefusedUs(fnRes.status, errText);
    console.error(`[api-keys/revoke] edge function returned ${fnRes?.status ?? 'network error'} (${refused ? 'refused us' : 'unavailable'}): ${errText}`);
    // Refused us: an operator must act, so no Retry-After. Down: the fixed short wait.
    return refused
      ? serviceUnavailable('Failed to revoke API key', undefined, GATEWAY_ERROR_CODE.KEY_REVOCATION_REFUSED)
      : dependencyUnavailable('Failed to revoke API key', GATEWAY_ERROR_CODE.KEY_REVOCATION_FAILED);
  }

  // The edge function wrote revoked_at; echo the value it wrote so the audit row
  // and the response carry the stored timestamp, not a second one minted here.
  const fnBody = await fnRes.json().catch(() => ({})) as { revoked?: boolean; revokedAt?: string };
  const revokedAt = typeof fnBody.revokedAt === 'string' ? fnBody.revokedAt : new Date().toISOString();

  await writeAuditLog(sb, {
    organization_id: orgId,
    action: 'api_key.revoked',
    target_type: 'api_key',
    target_id: keyId,
    new_values: { status: 'revoked', revoked_at: revokedAt },
    metadata: { actor_auth0_id: auth.sub },
  });

  return ok({ id: keyId, status: 'revoked', revoked_at: revokedAt });
}
