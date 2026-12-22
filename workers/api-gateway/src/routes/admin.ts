/**
 * Staff routes for the observability dashboard's admin customer view
 * (observability-toolkit dashboard backlog, ADMIN-CV-GATEWAY-READ, option A).
 *
 * `GET /v1/admin/orgs` lists every org, and `GET /v1/admin/orgs/:id/*` serves the four
 * customer read payloads for any org. The customer routes cannot do this: access there is
 * membership-only, and every `/v1/orgs/:id/*` request reserves a quota unit and writes a
 * `usage_events` row, so a staff read would spend the customer's month and appear on their
 * own Usage page. These routes are dispatched outside that branch, so they do none of it.
 *
 * Three rules hold on every handler here:
 * - Staff only: the active owners of the home org (`HOME_ORG_ID`), read here on every request.
 *   The dashboard's own `isStaff` check is presentation; this is the enforcement. The dashboard
 *   Worker applies the same rule (`worker/auth.ts` `isHomeOrgOwner`); change both together.
 * - The routes in this file are read-only, and use the same loaders as the customer routes, so the payloads match byte for
 *   byte (`role` is `null` on billing-status, because a staff caller holds no membership).
 * - One `audit_log` row per org opened, not per poll (`recordAdminOrgView`).
 *
 * The one staff route that changes anything, `POST /v1/admin/orgs/:id/plan`, is in
 * `admin-plan.ts` and writes an audit row per call.
 */
import { ok, forbidden, notFound } from '../../../lib/http';
import { parseApiKey } from '../../../lib/api-keys';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import { ACTIVE_MEMBERSHIP, type Organization, type OrgMembership, type OrgRole } from '../../../lib/types';
import { readOrgRow, resolveJwtRateLimited, resolveUserId, type LoadResult, type OrgRowRead, type UserTokenOptions } from '../lib/helpers';
import { requireBearer, supabaseFailure } from '../lib/coded-errors';
import { GATEWAY_ERROR_CODE } from '../error-codes';
import { recordAdminOrgView } from '../lib/admin-view-audit';
import { ADMIN_ORG_ROUTES, type AdminOrgRouteName } from '../lib/org-routes';
import { loadBillingStatus } from './orgs';
import { loadEntitlements, loadQuotaStatus, loadUsageSummary } from './usage';
import { afterResponse, type WaitUntil } from '../lib/wait-until';

export interface AdminRouteOptions extends UserTokenOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
  /**
   * `HOME_ORG_ID`: the org whose active owners are staff. Absent or empty means nobody is, so
   * every route here answers 403.
   */
  homeOrgId?: string;
  waitUntil?: WaitUntil;
}

export interface AdminOrgRouteOptions extends AdminRouteOptions {
  doNamespace: DurableObjectNamespace;
}

/** What `GET /v1/admin/orgs` lists per org. The dashboard hub's org directory reads these five. */
export type AdminOrgSummary = Pick<Organization, 'id' | 'name' | 'slug' | 'billing_status' | 'current_plan'>;

/** The billing routes refuse keys the same way; a key-authenticated caller gets a reason, not a JWT-shaped 401. */
export const ADMIN_API_KEYS_REFUSED = 'Admin routes require a user session; API keys are not accepted';
export const ADMIN_STAFF_ONLY = 'Staff access required';
/** Owner, not any role: dev's e2e users are home-org viewers. */
const STAFF_ROLE: OrgRole = 'owner';
export const ADMIN_ORG_SELECT = 'id, name, slug, billing_status, current_plan';
/**
 * The hub shows the whole directory in one dropdown, so it arrives sorted. Names repeat, so
 * `id` completes the order: the directory is read in pages, which need an order that
 * identifies a row.
 */
const ADMIN_ORG_ORDER = [{ column: 'name', ascending: true }, { column: 'id' }] as const;
const ADMIN_ORG_PATH_TEMPLATE = '/v1/admin/orgs/:id';

type StaffResult = { ok: true; sub: string; userId: string } | { ok: false; error: Response };

/**
 * Whether the user is an active owner of the home org. An unset home org makes nobody staff; a
 * failed read is a 503, since "not staff" is final to a caller and an outage is not.
 */
async function isHomeOrgOwner(
  sb: SupabaseClient,
  userId: string,
  homeOrgId: string | undefined,
): Promise<{ ok: true; owner: boolean } | { ok: false; error: Response }> {
  if (!homeOrgId) return { ok: true, owner: false };
  const result = await sb.query<Pick<OrgMembership, 'role'>>('organization_memberships', {
    select: 'role',
    filters: [
      { column: 'user_id', operator: 'eq', value: userId },
      { column: 'organization_id', operator: 'eq', value: homeOrgId },
      { column: 'status', operator: 'eq', value: ACTIVE_MEMBERSHIP },
      { column: 'role', operator: 'eq', value: STAFF_ROLE },
    ],
    limit: 1,
  });
  if (!result.ok) {
    console.error('[admin] home org membership lookup failed', result.error);
    return { ok: false, error: supabaseFailure('Membership query failed', result.error) };
  }
  return { ok: true, owner: result.data.length > 0 };
}

/**
 * The caller must hold a user session (never an API key) of an active home org
 * owner. The per-identity throttle applies, as on the other routes with no org quota.
 */
async function resolveStaff(request: Request, opts: AdminRouteOptions, sb: SupabaseClient): Promise<StaffResult> {
  const tokenResult = await requireBearer(request);
  if (!tokenResult.ok) return tokenResult;
  if (parseApiKey(tokenResult.token).ok) return { ok: false, error: forbidden(ADMIN_API_KEYS_REFUSED, undefined, GATEWAY_ERROR_CODE.USER_SESSION_REQUIRED) };

  const auth = await resolveJwtRateLimited(request, opts);
  if (!auth.ok) return auth;

  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return user;

  const staff = await isHomeOrgOwner(sb, user.userId, opts.homeOrgId);
  if (!staff.ok) return staff;
  if (!staff.owner) {
    return { ok: false, error: forbidden(ADMIN_STAFF_ONLY, undefined, GATEWAY_ERROR_CODE.STAFF_ONLY) };
  }
  return { ok: true, sub: auth.sub, userId: user.userId };
}

/**
 * The customer routes never meet an unknown org — the membership check refuses it first —
 * so their loaders answer one with empty usage, a plan-less entitlement map or a 500. A
 * staff caller can name any id, so each org route checks first and answers 404.
 */
async function readExistingOrg(sb: SupabaseClient, orgId: string): Promise<LoadResult<Extract<OrgRowRead, { status: 'found' }>>> {
  const read = await readOrgRow(sb, orgId);
  if (read.status === 'failed') return { ok: false, error: supabaseFailure('Organizations query failed', read.error) };
  if (read.status === 'missing') return { ok: false, error: notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND) };
  return { ok: true, data: read };
}

function adminRouteLabel(name: AdminOrgRouteName): string {
  return `${ADMIN_ORG_ROUTES[name].method} ${ADMIN_ORG_PATH_TEMPLATE}${ADMIN_ORG_ROUTES[name].subPath}`;
}

type FoundOrg = Extract<OrgRowRead, { status: 'found' }>;

/** Staff check, then org check: who is asking, and the org row the check read. */
export async function authorizeStaffForOrg(
  request: Request,
  orgId: string,
  opts: AdminRouteOptions,
  sb: SupabaseClient,
): Promise<{ ok: true; staff: { sub: string; userId: string }; org: FoundOrg } | { ok: false; error: Response }> {
  const staff = await resolveStaff(request, opts, sb);
  if (!staff.ok) return staff;
  const org = await readExistingOrg(sb, orgId);
  if (!org.ok) return org;
  return { ok: true, staff: { sub: staff.sub, userId: staff.userId }, org: org.data };
}

/**
 * Staff check, org check, and the per-view audit row, in that order; the loaders run after,
 * on the org row the check read.
 */
export async function authorizeOrgView(
  request: Request,
  orgId: string,
  route: AdminOrgRouteName,
  opts: AdminRouteOptions,
  sb: SupabaseClient,
): Promise<{ ok: true; org: FoundOrg } | { ok: false; error: Response }> {
  const access = await authorizeStaffForOrg(request, orgId, opts, sb);
  if (!access.ok) return access;

  const audit = recordAdminOrgView(sb, opts.rateLimitKv, {
    userId: access.staff.userId,
    sub: access.staff.sub,
    orgId,
    route: adminRouteLabel(route),
  });
  await afterResponse(audit, opts.waitUntil);

  return { ok: true, org: access.org };
}

/** `GET /v1/admin/orgs` — every org, for the hub's directory. Not an org view, so no audit row. */
export async function handleAdminListOrgs(request: Request, opts: AdminRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const staff = await resolveStaff(request, opts, sb);
  if (!staff.ok) return staff.error;

  // Every org, so in pages: a plain `query` would list the first thousand as the whole directory.
  const result = await sb.queryAll<AdminOrgSummary & Record<string, unknown>>('organizations', {
    select: ADMIN_ORG_SELECT,
    order: ADMIN_ORG_ORDER,
  });
  if (!result.ok) return supabaseFailure('Organizations query failed', result.error);

  return ok({ organizations: result.data });
}

export async function handleAdminOrgBillingStatus(request: Request, orgId: string, opts: AdminRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const access = await authorizeOrgView(request, orgId, 'billingStatus', opts, sb);
  if (!access.ok) return access.error;

  const status = await loadBillingStatus(sb, orgId, null, access.org.org);
  return status.ok ? ok(status.data) : status.error;
}

export async function handleAdminUsageSummary(request: Request, orgId: string, opts: AdminOrgRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const access = await authorizeOrgView(request, orgId, 'usageSummary', opts, sb);
  if (!access.ok) return access.error;

  const summary = await loadUsageSummary(sb, opts.doNamespace, orgId);
  return summary.ok ? ok(summary.data) : summary.error;
}

export async function handleAdminOrgEntitlements(request: Request, orgId: string, opts: AdminRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const access = await authorizeOrgView(request, orgId, 'entitlements', opts, sb);
  if (!access.ok) return access.error;

  const entitlements = await loadEntitlements(sb, orgId, access.org);
  return entitlements.ok ? ok(entitlements.data) : entitlements.error;
}

export async function handleAdminQuotaStatus(request: Request, orgId: string, opts: AdminOrgRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const access = await authorizeOrgView(request, orgId, 'quotaStatus', opts, sb);
  if (!access.ok) return access.error;

  return ok(await loadQuotaStatus(opts.doNamespace, orgId));
}
