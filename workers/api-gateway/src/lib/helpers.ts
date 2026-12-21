import { unauthorized, errorResponse, serviceUnavailable, forbidden, notFound, HTTP_STATUS, RETRY_AFTER_HEADER } from '../../../lib/http';
import { checkIdentityRateLimit } from './rate-limit';
import { auth0JwtKey, auth0IssuerFor } from '../../../lib/auth';
import type { JwtVerificationKey } from '../../../lib/auth';
import { parseApiKey } from '../../../lib/api-keys';
import { createSupabaseClient } from '../../../lib/supabase';
import { PLAN_SELECT, type PlanRow } from '../../../lib/entitlements';
import { effectivePlan } from '../../../lib/billing';
import { ACTIVE_MEMBERSHIP, type ApiKeyTier, type BillingStatus, type OrgMembership, type OrgRole, type Organization } from '../../../lib/types';
import type { SupabaseClient } from '../../../lib/supabase';
import { AuditActionSchema, type AuditAction } from '../../../lib/types/audit';
import { GATEWAY_ERROR_CODE } from '../error-codes';
import { requireBearer, verifyGatewayApiKey, verifyGatewayJwt, supabaseFailure } from './coded-errors';


export interface AuditLogEntry {
  organization_id?: string;
  actor_user_id?: string;
  action: AuditAction;
  target_type: string;
  target_id: string;
  new_values?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/**
 * A data loader's answer: the payload a route returns as-is, or the error response it
 * returns instead. The org read routes and their `/v1/admin` twins share one loader per
 * payload, so the two cannot drift (ADMIN-CV-GATEWAY-READ).
 */
export type LoadResult<T> = { ok: true; data: T } | { ok: false; error: Response };

export async function writeAuditLog(sb: SupabaseClient, entry: AuditLogEntry): Promise<void> {
  // The type already rejects unknown actions at compile time; this catches a value that
  // reached here through a cast. Skipping keeps the table's vocabulary closed — the column
  // is unconstrained text, so nothing downstream would refuse it.
  const action = AuditActionSchema.safeParse(entry.action);
  if (!action.success) {
    console.error('[audit] Refusing to write unknown audit action', entry.action);
    return;
  }
  try {
    const result = await sb.insert('audit_log', entry as unknown as Record<string, unknown>);
    if (!result.ok) {
      console.error('[audit] Failed to write audit log for action', entry.action, result.error);
    }
  } catch (e) {
    console.error('[audit] Exception writing audit log for action', entry.action, e);
  }
}

/**
 * The Auth0 tenant that issues the browser tokens this Worker accepts.
 *
 * Every route resolves the caller by treating the JWT `sub` as `users.auth0_id`
 * (see routes/me.ts, routes/api-keys.ts, loadUserMemberships), so Auth0 — not
 * Supabase — is the issuer these tokens must be verified against. Supabase is
 * reached with the service role key and issues no token in this flow.
 */
export interface UserTokenOptions {
  auth0Domain: string;
  /**
   * Auth0 custom domain the same tenant also serves logins on, e.g. `auth.integritystudio.ai`
   * (CR70). A token obtained through it carries that hostname as `iss`, signed by the same key
   * set, so it is accepted as a second issuer while the tenant's JWKS stays the one key source.
   * Omit where the tenant has no custom domain (dev).
   */
  auth0CustomDomain?: string;
  /** Auth0 API identifier the token must be scoped to. Unset, every JWT is refused with a 503: the `aud` check is never skipped. */
  auth0Audience?: string;
  /**
   * KV namespace backing the per-identity throttle on the routes that carry no org quota.
   * Optional: when absent the throttle still counts per isolate (see checkIdentityRateLimit),
   * so an unbound namespace weakens the limit rather than disabling it.
   */
  rateLimitKv?: KVNamespace;
  /** `ctx.waitUntil`: the throttle's KV write finishes after the response instead of before it. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * Verification parameters for a browser token, all derived from the tenant domain.
 *
 * Centralised so key, issuer and audience cannot drift apart per route. Deriving
 * the issuer here rather than reading a separate env var also means it cannot be
 * silently unset: an absent issuer var disables `iss` validation without failing,
 * which is exactly how this Worker shipped with iss checking off in production.
 */
export function auth0VerifyParams(
  opts: UserTokenOptions,
): { key: JwtVerificationKey; issuerUrl: readonly string[]; audience?: string } {
  const issuerUrl = [auth0IssuerFor(opts.auth0Domain)];
  if (opts.auth0CustomDomain) issuerUrl.push(auth0IssuerFor(opts.auth0CustomDomain));
  return {
    key: auth0JwtKey({ auth0Domain: opts.auth0Domain }),
    issuerUrl,
    audience: opts.auth0Audience,
  };
}

/** The verified caller of a browser token: its subject, and the issuer it was obtained through. */
export interface ResolvedJwt {
  sub: string;
  /**
   * The token's `iss`, one of the issuers {@link auth0VerifyParams} accepts. Auth0 answers
   * `/userinfo` for a token only on the hostname that issued it, so a route that calls Auth0
   * with the caller's own token must use this host, not `auth0Domain` (CR70).
   */
  issuer: string;
}

/** Bare host of an issuer URL as Auth0 emits it (`https://host/`). */
export function issuerHost(issuer: string): string {
  return new URL(issuer).host;
}

interface PreVerifyTokenOptions extends UserTokenOptions {
  hmacSecret?: string;
  supabaseUrl: string;
  serviceRoleKey: string;
  /**
   * The org the route names. The caller must belong to it before any quota is spent (UA08):
   * an API key by its stored `organization_id`, a JWT by an active membership.
   */
  orgId: string;
}

/**
 * Resolve the HMAC key that API-key hashes are verified against.
 *
 * `API_KEY_HMAC_SECRET` has been bound in production since 2026-08-06 (BACKLOG.md CR12) but
 * is still absent on `api-gateway-dev` (2026-09-27), and nothing stops a fresh deploy from
 * omitting it. Absence is a server-configuration fault, not a credential failure — hence 503
 * rather than 401, which would tell the caller their key is bad when the server simply cannot
 * check it. Callers must invoke this only once a token is known to be key-shaped, so JWT auth
 * stays unaffected.
 */
export function requireHmacSecret(
  hmacSecret: string | undefined,
): { ok: true; hmacSecret: string } | { ok: false; error: Response } {
  if (!hmacSecret) {
    console.error('API_KEY_HMAC_SECRET is not bound; API-key authentication is unavailable');
    return { ok: false, error: serviceUnavailable('API key authentication is unavailable', undefined, GATEWAY_ERROR_CODE.API_KEY_AUTH_UNCONFIGURED) };
  }
  return { ok: true, hmacSecret };
}

/**
 * Authenticate an `/v1/orgs/:id/*` caller and check it belongs to the org, before any quota is
 * spent: a garbage token, or a credential of another org, never reaches the quota DO (UA08).
 * Fails closed: a user or membership read that fails answers 503 here.
 *
 * The answer is the resolved caller, which the router hands to the route handler in its
 * {@link OrgRequestContext}, so no handler repeats this work.
 */
export async function preVerifyToken(
  request: Request,
  opts: PreVerifyTokenOptions,
): Promise<{ ok: true; caller: OrgCaller } | { ok: false; error: Response }> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const caller = await resolveKeyOrJwt(request, opts, sb);
  if (!caller.ok) return caller;
  if (caller.type === 'api_key') {
    // The key row already carries organization_id: no extra read.
    if (caller.organizationId !== opts.orgId) {
      return { ok: false, error: forbidden('API key does not belong to this organization', undefined, GATEWAY_ERROR_CODE.API_KEY_WRONG_ORG) };
    }
    return { ok: true, caller };
  }
  const member = await requireActiveMembership(sb, caller.userId, opts.orgId, 'auth', MEMBERSHIP_UNAVAILABLE_MESSAGE, 'role');
  if (!member.ok) return member;
  return { ok: true, caller: { ...caller, role: member.membership.role } };
}

/** An `/v1/orgs/:id/*` caller as the router resolved it: an org API key, or a member's JWT with their role. */
export type OrgCaller =
  | { type: 'jwt'; sub: string; userId: string; keyId: null; role: OrgRole }
  | { type: 'api_key'; userId: string; organizationId: string; keyId: string };

/** The `organizations` columns the org routes and the quota check read, in the one request the router makes. */
export const ORG_CONTEXT_SELECT = 'id, slug, name, billing_status, current_plan, quota_version, stripe_customer_id';
export type OrgContextRow = Organization & { stripe_customer_id: string | null };

/** The router's read of the org row, telling "no such org" apart from a read that failed. */
export type OrgRowRead =
  | { status: 'found'; org: OrgContextRow }
  | { status: 'missing' }
  | { status: 'failed'; error: string };

/**
 * What the router resolved for an `/v1/orgs/:id/*` request before dispatching it: the org, the
 * authenticated caller (already checked to belong to it), and the org row. Handlers take it
 * instead of re-verifying the token and re-reading the membership and the org.
 */
export interface OrgRequestContext {
  orgId: string;
  caller: OrgCaller;
  org: OrgRowRead;
}

/** Read the org row once for the request. */
export async function readOrgRow(sb: SupabaseClient, orgId: string): Promise<OrgRowRead> {
  const result = await sb.query<OrgContextRow>('organizations', {
    select: ORG_CONTEXT_SELECT,
    filters: [{ column: 'id', operator: 'eq', value: orgId }],
    limit: 1,
  });
  if (!result.ok) return { status: 'failed', error: result.error };
  return result.data.length > 0 ? { status: 'found', org: result.data[0] } : { status: 'missing' };
}

/**
 * The org row a handler needs, or its refusal: 503 when the read failed, a dependency outage
 * and never "not found", which a caller takes as final; 404 `ORG_NOT_FOUND` when no row matched.
 */
export function requireOrgRow(ctx: Pick<OrgRequestContext, 'orgId' | 'org'>): LoadResult<OrgContextRow> {
  const { org } = ctx;
  if (org.status === 'found') return { ok: true, data: org.org };
  if (org.status === 'failed') {
    console.error('[orgs] organizations lookup failed for org', ctx.orgId, org.error);
    return { ok: false, error: supabaseFailure('Organization query failed', org.error) };
  }
  return { ok: false, error: notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND) };
}

/**
 * The caller's JWT identity, for a route only a signed-in member may use. An API key is refused
 * with a reason, 403 `USER_SESSION_REQUIRED`, rather than a JWT-shaped 401 ([[CR22]]).
 */
export function requireUserSession(
  caller: OrgCaller,
  operation: string,
): { ok: true; caller: Extract<OrgCaller, { type: 'jwt' }> } | { ok: false; error: Response } {
  if (caller.type === 'jwt') return { ok: true, caller };
  return {
    ok: false,
    error: forbidden(`${operation} requires a user session; API keys are not accepted`, undefined, GATEWAY_ERROR_CODE.USER_SESSION_REQUIRED),
  };
}

/**
 * The caller's active membership of `orgId`: 503 when the read fails, because "not a member"
 * is final to a caller and a dependency outage is not; 403 `NOT_ORG_MEMBER` when no row matches.
 */
export async function requireActiveMembership(
  sb: SupabaseClient,
  userId: string,
  orgId: string,
  logTag: string,
  unavailableMessage = 'Membership query failed',
  select = 'organization_id, user_id, role, status',
): Promise<{ ok: true; membership: OrgMembership } | { ok: false; error: Response }> {
  const result = await sb.query<OrgMembership>('organization_memberships', {
    select,
    filters: [
      { column: 'user_id', operator: 'eq', value: userId },
      { column: 'organization_id', operator: 'eq', value: orgId },
      { column: 'status', operator: 'eq', value: ACTIVE_MEMBERSHIP },
    ],
    limit: 1,
  });
  if (!result.ok) {
    console.error(`[${logTag}] membership lookup failed for org`, orgId, result.error);
    return { ok: false, error: supabaseFailure(unavailableMessage, result.error) };
  }
  if (result.data.length === 0) {
    return { ok: false, error: forbidden('Not a member of this organization', undefined, GATEWAY_ERROR_CODE.NOT_ORG_MEMBER) };
  }
  return { ok: true, membership: result.data[0] };
}

/** A caller authenticated by an org API key or by an Auth0 JWT, resolved to a `users.id`. */
export type ResolvedCaller =
  | { ok: true; type: 'jwt'; sub: string; userId: string; keyId: null }
  | { ok: true; type: 'api_key'; userId: string; organizationId: string; keyId: string };

/**
 * Authenticate a route that takes either an API key or a JWT (ingest, usage). The JWT `sub` is
 * resolved to the internal `users.id` here, so both branches expose a UUID and no membership
 * filter or `usage_events.user_id` write can be handed an Auth0 sub by mistake.
 */
export async function resolveKeyOrJwt(
  request: Request,
  opts: UserTokenOptions & { hmacSecret?: string },
  sb: SupabaseClient,
): Promise<ResolvedCaller | { ok: false; error: Response }> {
  const tokenResult = await requireBearer(request);
  if (!tokenResult.ok) return tokenResult;
  const { token } = tokenResult;

  if (parseApiKey(token).ok) {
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
  const user = await resolveUserId(jwtResult.payload.sub, sb);
  if (!user.ok) return user;
  return { ok: true, type: 'jwt', sub: jwtResult.payload.sub, userId: user.userId, keyId: null };
}

/** An API key must belong to `orgId`; a JWT caller must hold an active membership of it. */
export async function assertCallerOrgAccess(
  caller: ResolvedCaller,
  orgId: string,
  sb: SupabaseClient,
  logTag: string,
): Promise<{ ok: true } | { ok: false; error: Response }> {
  if (caller.type === 'api_key') {
    return caller.organizationId === orgId
      ? { ok: true }
      : { ok: false, error: forbidden('API key does not belong to this organization', undefined, GATEWAY_ERROR_CODE.API_KEY_WRONG_ORG) };
  }
  const membership = await requireActiveMembership(sb, caller.userId, orgId, logTag);
  return membership.ok ? { ok: true } : membership;
}

/**
 * Verify the caller's token and count the request against their per-identity throttle.
 *
 * For the identity-scoped routes (`/v1/me`, `/v1/orgs`, `/bootstrap`), which have no org to meter
 * against and so never reach `enforceOrgQuota`. The throttle runs *after* verification, so the
 * subject it keys on is authentic — limiting on an unverified claim would let a caller mint a new
 * subject per request and bypass it — and *before* the handler's database work, so a rejected
 * caller costs nothing beyond one cached signature check.
 */
export async function resolveJwtRateLimited(
  request: Request,
  opts: UserTokenOptions,
): Promise<({ ok: true } & ResolvedJwt) | { ok: false; error: Response }> {
  const auth = await resolveJwt(request, auth0VerifyParams(opts));
  if (!auth.ok) return auth;

  const limit = await checkIdentityRateLimit(auth.sub, { RATE_LIMIT_KV: opts.rateLimitKv }, opts.waitUntil);
  if (!limit.allowed) {
    // The wait in the header too, not only in the body: the seconds to the window's end (§ 3).
    const retryAfter = String(limit.retryAfterSeconds);
    return {
      ok: false,
      error: errorResponse(
        HTTP_STATUS.TOO_MANY_REQUESTS,
        'Too many requests',
        { retry_after_seconds: limit.retryAfterSeconds },
        { headers: { [RETRY_AFTER_HEADER]: retryAfter } },
        GATEWAY_ERROR_CODE.IDENTITY_RATE_LIMITED,
      ),
    };
  }

  return auth;
}

export async function resolveJwt(
  request: Request,
  params: { key: JwtVerificationKey; issuerUrl: readonly string[]; audience?: string },
): Promise<({ ok: true } & ResolvedJwt) | { ok: false; error: Response }> {
  const tokenResult = await requireBearer(request);
  if (!tokenResult.ok) return tokenResult;
  const jwtResult = await verifyGatewayJwt(tokenResult.token, params.key, {
    issuerUrl: params.issuerUrl,
    audience: params.audience,
    requireAudience: true,
  });
  if (!jwtResult.ok) return jwtResult;
  if (!jwtResult.payload.sub) return { ok: false, error: unauthorized('JWT missing sub claim', undefined, GATEWAY_ERROR_CODE.TOKEN_INVALID) };
  // The issuer becomes the host a route may send the caller's token to (team.ts /userinfo), so
  // it is re-checked against the configured list here rather than trusted to verifyJwt's
  // contract: the host must be one we configured, never a claim read off the token.
  const { iss } = jwtResult.payload;
  if (typeof iss !== 'string' || !params.issuerUrl.includes(iss)) {
    return { ok: false, error: unauthorized('JWT issuer mismatch', undefined, GATEWAY_ERROR_CODE.TOKEN_INVALID) };
  }
  return { ok: true, sub: jwtResult.payload.sub, issuer: iss };
}

/**
 * Translate a JWT `sub` (an Auth0 subject, e.g. `auth0|abc123`) into the internal
 * `users.id` UUID.
 *
 * These two identifiers are NOT interchangeable, and confusing them fails quietly.
 * `users.auth0_id` holds the sub; every foreign key — `organization_memberships.user_id`,
 * `usage_events.user_id` — holds the UUID. Passing a sub into one of those filters makes
 * PostgREST reject the comparison against a uuid column with a 400, and because the
 * query helpers treat a failed query as "no rows", the caller sees an empty membership
 * list and returns an empty dashboard instead of an error. Resolve here, once, and pass
 * the UUID downstream.
 */
export async function resolveUserId(
  auth0Sub: string,
  sb: SupabaseClient,
): Promise<{ ok: true; userId: string; email: string } | { ok: false; error: Response }> {
  const user = await lookUpUser(auth0Sub, sb);
  // A failed read is a dependency outage: 503, as preVerifyToken answers for the same read.
  // Never a 401, which tells a client to drop a session that is still good.
  if (user.outcome === 'unavailable') return { ok: false, error: supabaseFailure('Could not resolve user', user.error) };
  // Authentic token, but no provisioned row — a signup that half-completed.
  if (user.outcome === 'none') return { ok: false, error: notFound(NO_USER_RECORD_MESSAGE, undefined, GATEWAY_ERROR_CODE.USER_NOT_FOUND) };
  return { ok: true, userId: user.userId, email: user.email };
}

const NO_USER_RECORD_MESSAGE = 'No user record for this identity';
const MEMBERSHIP_UNAVAILABLE_MESSAGE = 'Organization membership could not be verified';

/** The `users` row for an Auth0 subject, telling "no such row" apart from a read that failed. */
async function lookUpUser(
  auth0Sub: string,
  sb: SupabaseClient,
): Promise<{ outcome: 'found'; userId: string; email: string } | { outcome: 'none' } | { outcome: 'unavailable'; error: string }> {
  const result = await sb.query<{ id: string; email: string }>('users', {
    // `email` comes along because this row is the only authoritative source for it: an Auth0
    // *access* token carries no `email` claim (OIDC claims go to the ID token / userinfo), so a
    // handler that needs the address must read it here rather than from the JWT payload.
    select: 'id, email',
    filters: [{ column: 'auth0_id', operator: 'eq', value: auth0Sub }],
    limit: 1,
  });
  if (!result.ok) {
    console.error('[auth] users lookup failed for sub', auth0Sub, result.error);
    return { outcome: 'unavailable', error: result.error };
  }
  if (result.data.length === 0) return { outcome: 'none' };
  return { outcome: 'found', userId: result.data[0].id, email: result.data[0].email };
}

// Plan projection + row overlay live in the shared lib (UA01); re-exported so the
// routes keep one import site.
export { buildEntitlementMap } from '../../../lib/entitlements';

/**
 * The `plans` row for a plan key, or null when the key is empty, unknown or the
 * lookup fails. Null degrades the caller to explicit `entitlements` rows only —
 * never to a guessed plan — and the failure is logged because an org silently
 * reporting no entitlements is exactly the state UA01 was filed for.
 */
export async function loadPlan(sb: SupabaseClient, planKey: string | null | undefined): Promise<PlanRow | null> {
  if (!planKey) return null;
  const result = await sb.query<PlanRow>('plans', {
    select: PLAN_SELECT,
    filters: [{ column: 'key', operator: 'eq', value: planKey }],
    single: true,
  });
  if (!result.ok) {
    console.error('[entitlements] plan lookup failed for', planKey, result.error);
    return null;
  }
  return result.data;
}

/** `loadPlan` for an org row already in hand, resolved through `effectivePlan` (CR37). */
export function loadPlanForOrg(
  sb: SupabaseClient,
  org: { current_plan?: ApiKeyTier | null; billing_status?: BillingStatus | null } | null,
): Promise<PlanRow | null> {
  return loadPlan(sb, effectivePlan(org?.current_plan, org?.billing_status));
}

/**
 * `loadPlan` for an org that has not been fetched yet: one read for its plan and billing
 * status, resolved through `effectivePlan` (CR37).
 * A missing org row also resolves to null: every caller has already passed a
 * membership check that 403s/404s an unknown org, so "no row" here is a race with
 * a delete, not a state worth failing the response over.
 */
export async function loadOrgPlan(sb: SupabaseClient, orgId: string): Promise<PlanRow | null> {
  const org = await sb.query<{ current_plan: ApiKeyTier | null; billing_status: BillingStatus | null }>('organizations', {
    select: 'current_plan, billing_status',
    filters: [{ column: 'id', operator: 'eq', value: orgId }],
    single: true,
  });
  if (!org.ok) {
    console.error('[entitlements] organization lookup failed for', orgId, org.error);
    return null;
  }
  return loadPlan(sb, effectivePlan(org.data?.current_plan, org.data?.billing_status));
}
