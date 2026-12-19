import Stripe from 'stripe';
import { ok, badRequest, conflict, forbidden, notFound, serverError, serviceUnavailable } from '../../../lib/http';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import { safeParseJson } from '../../../lib/http/request';
import { parseApiKey } from '../../../lib/api-keys';
import type { Organization, OrgRole, OrgMembership, Entitlement, ApiKeyTier } from '../../../lib/types';
import { effectivePlan, orgCustomerIdempotencyKey, PLAN_MIN_SEATS, DEFAULT_CHECKOUT_SEATS } from '../../../lib/billing';
import { ApiKeyTierSchema } from '../../../lib/types/schemas';
import { resolveJwt, resolveJwtRateLimited, buildEntitlementMap, loadPlan, writeAuditLog, auth0VerifyParams, resolveUserId, type UserTokenOptions, type LoadResult } from '../lib/helpers';
import { dependencyUnavailable, requireBearer, supabaseFailure } from '../lib/coded-errors';
import { GATEWAY_ERROR_CODE } from '../error-codes';

interface OrgsHandlerOptions extends UserTokenOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
}

/** What `GET /v1/orgs/:id/billing-status` and its staff twin return. */
export interface BillingStatusPayload {
  org_id: string;
  billing_status: Organization['billing_status'];
  current_plan: Organization['current_plan'];
  quota_version: number;
  /** The caller's membership role; `null` for a staff caller, who holds no membership. */
  role: OrgRole | null;
  has_billing_account: boolean;
}

const BILLING_STATUS_SELECT = 'id, billing_status, current_plan, quota_version, stripe_customer_id';

interface BillingPortalHandlerOptions extends OrgsHandlerOptions {
  stripeSecretKey: string;
  returnUrl: string;
  waitUntil?: (promise: Promise<unknown>) => void;
  _stripeOverride?: Stripe;
}

interface CheckoutSessionHandlerOptions extends OrgsHandlerOptions {
  stripeSecretKey: string;
  appBaseUrl: string;
  waitUntil?: (promise: Promise<unknown>) => void;
  _stripeOverride?: Stripe;
}

const BILLING_ROLES: OrgRole[] = ['owner', 'billing_admin'];

/**
 * Shared auth gate for the billing routes: each requires a user session holding a
 * billing-capable role on the target org, and each must reject API keys explicitly.
 * `preVerifyToken` in index.ts accepts key-shaped tokens, so without the parseApiKey
 * check a key-authenticated caller falls through to `resolveJwt` and gets an opaque
 * 401 instead of "keys can't do this" ([[CR22]]).
 *
 * `operation` is interpolated into the two 403 messages so each route keeps its own
 * wording — 'Billing portal' reproduces the strings `handleBillingPortal` returned
 * before this was extracted, which orgs.test.ts asserts on verbatim.
 */
async function authorizeBillingRequest(
  request: Request,
  orgId: string,
  opts: OrgsHandlerOptions,
  sb: SupabaseClient,
  operation: string,
): Promise<{ ok: true; sub: string } | { ok: false; error: Response }> {
  const tokenResult = await requireBearer(request);
  if (!tokenResult.ok) return { ok: false, error: tokenResult.error };
  if (parseApiKey(tokenResult.token).ok) {
    return {
      ok: false,
      error: forbidden(`${operation} requires a user session; API keys are not accepted`, undefined, GATEWAY_ERROR_CODE.USER_SESSION_REQUIRED),
    };
  }

  const auth = await resolveJwt(request, auth0VerifyParams(opts));
  if (!auth.ok) return { ok: false, error: auth.error };

  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return { ok: false, error: user.error };

  const membershipsResult = await loadUserMemberships(user.userId, sb);
  if (!membershipsResult.ok) return { ok: false, error: membershipsResult.error };
  const membership = membershipsResult.data.find((m) => m.organization_id === orgId);
  if (!membership) return { ok: false, error: forbidden('Not a member of this organization', undefined, GATEWAY_ERROR_CODE.NOT_ORG_MEMBER) };

  if (!BILLING_ROLES.includes(membership.role)) {
    return { ok: false, error: forbidden(`${operation} requires owner or billing_admin role`, undefined, GATEWAY_ERROR_CODE.ROLE_INSUFFICIENT) };
  }

  return { ok: true, sub: auth.sub };
}

type MembershipsResult =
  | { ok: true; data: OrgMembership[] }
  | { ok: false; error: Response };

type OrgsResult =
  | { ok: true; data: Array<Organization & { role: OrgRole }> }
  | { ok: false; error: Response };

async function loadUserMemberships(
  userId: string,
  sb: SupabaseClient,
): Promise<MembershipsResult> {
  const result = await sb.query<OrgMembership>('organization_memberships', {
    select: 'organization_id, user_id, role, status',
    filters: [
      { column: 'user_id', operator: 'eq', value: userId },
      { column: 'status', operator: 'eq', value: 'active' },
    ],
  });
  if (!result.ok) return { ok: false, error: supabaseFailure('Membership query failed', result.error) };
  return { ok: true, data: result.data };
}

async function loadOrgsForMemberships(
  memberships: OrgMembership[],
  sb: SupabaseClient,
): Promise<OrgsResult> {
  if (memberships.length === 0) return { ok: true, data: [] };

  const orgIds = new Set(memberships.map((m) => m.organization_id));
  const roleByOrgId = new Map(memberships.map((m) => [m.organization_id, m.role]));

  const result = await sb.query<Organization>('organizations', {
    select: 'id, slug, name, billing_status, current_plan, quota_version',
    filters: [{ column: 'id', operator: 'in', value: [...orgIds] }],
  });

  if (!result.ok) return { ok: false, error: supabaseFailure('Organizations query failed', result.error) };

  return { ok: true, data: result.data.map((org) => ({ ...org, role: roleByOrgId.get(org.id) as OrgRole })) };
}

export async function handleListOrgs(
  request: Request,
  opts: OrgsHandlerOptions,
): Promise<Response> {
  const auth = await resolveJwtRateLimited(request, opts);
  if (!auth.ok) return auth.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return user.error;

  const membershipsResult = await loadUserMemberships(user.userId, sb);
  if (!membershipsResult.ok) return membershipsResult.error;

  if (membershipsResult.data.length === 0) {
    return ok({ organizations: [] });
  }

  const orgsResult = await loadOrgsForMemberships(membershipsResult.data, sb);
  if (!orgsResult.ok) return orgsResult.error;

  return ok({ organizations: orgsResult.data });
}

/**
 * The answer to an `organizations` read that failed: a dependency outage (503), never
 * "not found", which a caller takes as final.
 */
function organizationsQueryFailed(orgId: string, error: string): Response {
  console.error('[orgs] organizations lookup failed for org', orgId, error);
  return supabaseFailure('Organization query failed', error);
}

export async function handleOrgDashboard(
  request: Request,
  orgId: string,
  opts: OrgsHandlerOptions,
): Promise<Response> {
  const auth = await resolveJwt(request, auth0VerifyParams(opts));
  if (!auth.ok) return auth.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return user.error;
  const membershipsResult = await loadUserMemberships(user.userId, sb);
  if (!membershipsResult.ok) return membershipsResult.error;
  const membership = membershipsResult.data.find((m) => m.organization_id === orgId);
  if (!membership) return forbidden('Not a member of this organization', undefined, GATEWAY_ERROR_CODE.NOT_ORG_MEMBER);

  const orgResult = await sb.query<Organization>('organizations', {
    select: 'id, slug, name, billing_status, current_plan, quota_version',
    filters: [{ column: 'id', operator: 'eq', value: orgId }],
    limit: 1,
  });

  if (!orgResult.ok) return organizationsQueryFailed(orgId, orgResult.error);
  if (orgResult.data.length === 0) {
    return notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND);
  }

  const org = orgResult.data[0];

  const [entResult, plan] = await Promise.all([
    sb.query<Entitlement>('entitlements', {
      filters: [{ column: 'organization_id', operator: 'eq', value: orgId }],
    }),
    loadPlan(sb, effectivePlan(org.current_plan, org.billing_status)),
  ]);

  const entitlements = buildEntitlementMap(entResult.ok ? entResult.data : [], plan);

  return ok({
    org,
    role: membership.role,
    entitlements,
  });
}

/**
 * The billing-status payload for an org. Shared by `GET /v1/orgs/:id/billing-status`
 * and its staff twin; authorisation is the caller's, and `role` is whatever the caller
 * established (its membership role, or `null` for staff).
 */
export async function loadBillingStatus(
  sb: SupabaseClient,
  orgId: string,
  role: OrgRole | null,
): Promise<LoadResult<BillingStatusPayload>> {
  const orgResult = await sb.query<Organization & { stripe_customer_id: string | null }>('organizations', {
    select: BILLING_STATUS_SELECT,
    filters: [{ column: 'id', operator: 'eq', value: orgId }],
    limit: 1,
  });

  if (!orgResult.ok) return { ok: false, error: organizationsQueryFailed(orgId, orgResult.error) };
  // The caller's membership (or staff check) came first, so no row here is a race with a delete.
  if (orgResult.data.length === 0) {
    return { ok: false, error: notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND) };
  }

  const org = orgResult.data[0];

  return {
    ok: true,
    data: {
      org_id: orgId,
      billing_status: org.billing_status,
      current_plan: org.current_plan,
      quota_version: org.quota_version,
      role,
      /**
       * Whether a Stripe customer exists for this org. Exposed as a boolean rather
       * than the customer id, which the client has no use for and which should not
       * leave the Worker. Without it the client cannot tell a billable org from one
       * that has never been through checkout, so it offered "Manage Billing"
       * unconditionally and every such click returned 404 from handleBillingPortal
       * (20 of 22 orgs on 2026-07-31).
       *
       * Checkout links the customer before the buyer pays (sign-up review S2), so an org
       * that opened Checkout and left has a customer and is still `inactive`: it has
       * nothing for the portal to manage and is offered checkout again.
       */
      has_billing_account: Boolean(org.stripe_customer_id) && org.billing_status !== 'inactive',
    },
  };
}

export async function handleOrgBillingStatus(
  request: Request,
  orgId: string,
  opts: OrgsHandlerOptions,
): Promise<Response> {
  const auth = await resolveJwt(request, auth0VerifyParams(opts));
  if (!auth.ok) return auth.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return user.error;
  const membershipsResult = await loadUserMemberships(user.userId, sb);
  if (!membershipsResult.ok) return membershipsResult.error;
  const membership = membershipsResult.data.find((m) => m.organization_id === orgId);
  if (!membership) return forbidden('Not a member of this organization', undefined, GATEWAY_ERROR_CODE.NOT_ORG_MEMBER);

  const billing = await loadBillingStatus(sb, orgId, membership.role);
  return billing.ok ? ok(billing.data) : billing.error;
}

/**
 * POST /v1/orgs/:id/billing-portal
 * Creates a Stripe Customer Portal session and returns the session URL.
 * Requires a user session — an Auth0 JWT, verified against the tenant's JWKS by the
 * shared `resolveJwt` — with owner or billing_admin role.
 * API keys are rejected with 403 — the shared `preVerifyToken` gate accepts
 * them, so without this check a key-authenticated caller would fall through to
 * `resolveJwt` and get an opaque 401 instead of "keys can't do this".
 */
export async function handleBillingPortal(
  request: Request,
  orgId: string,
  opts: BillingPortalHandlerOptions,
): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const auth = await authorizeBillingRequest(request, orgId, opts, sb, 'Billing portal');
  if (!auth.ok) return auth.error;
  const unconfigured = stripeUnconfigured('billing-portal', opts);
  if (unconfigured) return unconfigured;

  const orgResult = await sb.query<{ id: string; stripe_customer_id: string | null }>(
    'organizations',
    {
      select: 'id, stripe_customer_id',
      filters: [{ column: 'id', operator: 'eq', value: orgId }],
      limit: 1,
    },
  );

  if (!orgResult.ok) return organizationsQueryFailed(orgId, orgResult.error);
  if (orgResult.data.length === 0) {
    return notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND);
  }

  const org = orgResult.data[0];
  if (!org.stripe_customer_id) {
    return notFound('No billing account found for this organization', undefined, GATEWAY_ERROR_CODE.BILLING_ACCOUNT_MISSING);
  }

  const STRIPE_CUSTOMER_ID_PATTERN = /^cus_[A-Za-z0-9]+$/;
  if (!STRIPE_CUSTOMER_ID_PATTERN.test(String(org.stripe_customer_id))) {
    return serverError('Invalid billing account configuration', undefined, GATEWAY_ERROR_CODE.BILLING_ACCOUNT_INVALID);
  }

  let sessionUrl: string;
  try {
    const stripe =
      opts._stripeOverride ??
      new Stripe(opts.stripeSecretKey, {
        httpClient: Stripe.createFetchHttpClient(),
      });

    const session = await stripe.billingPortal.sessions.create({
      customer: org.stripe_customer_id,
      return_url: opts.returnUrl,
    });
    sessionUrl = session.url;
  } catch (e) {
    return stripeErrorResponse('billing-portal', 'Failed to create billing portal session', e);
  }

  const auditLog = writeAuditLog(sb, {
    organization_id: orgId,
    action: 'billing_portal.accessed',
    target_type: 'org',
    target_id: orgId,
    metadata: { actor_auth0_id: auth.sub },
  });

  if (opts.waitUntil) {
    opts.waitUntil(auditLog);
  } else {
    await auditLog;
  }

  return ok({ url: sessionUrl });
}

/**
 * 503 `gateway_stripe_unconfigured` when `STRIPE_SECRET_KEY` is not bound (and no test client
 * stands in for Stripe), else undefined. "Not configured" (§ 2): no `Retry-After`, since waiting
 * does not bind it. Checked after the caller is authorized, so a stranger learns nothing.
 */
function stripeUnconfigured(route: string, opts: { stripeSecretKey: string; _stripeOverride?: Stripe }): Response | undefined {
  if (opts._stripeOverride || opts.stripeSecretKey) return undefined;
  console.error(`[${route}] STRIPE_SECRET_KEY is not bound; no Stripe session can be made`);
  return serviceUnavailable('Billing is not configured', undefined, GATEWAY_ERROR_CODE.STRIPE_UNCONFIGURED);
}

/** Which § 2 class a Stripe failure is, read from the SDK's error class and status, never its message. */
type StripeFailureClass = 'unavailable' | 'refused' | 'failed';

/**
 * Sort a thrown Stripe failure (observability-toolkit docs/reliability/error-and-limit-handling.md § 2):
 *
 * - `refused` (503 `gateway_stripe_refused`, Dependency refused us): `StripeAuthenticationError`
 *   (401) or `StripePermissionError` (403) on this Worker's own key. An operator must act.
 * - `unavailable` (503 `gateway_stripe_unavailable`, Dependency down): `StripeConnectionError`,
 *   `StripeAPIError` (Stripe's 5xx, or a reply it could not parse), `StripeRateLimitError`
 *   (a 429 on our key, which clears by waiting), any Stripe error with a 5xx status, and any
 *   Stripe error of a type not named here (`StripeUnknownError` among them: a refusal it
 *   cannot classify is kept in "down" so it is retried).
 * - `failed` (500 `gateway_stripe_failed`, Bug): `StripeInvalidRequestError`,
 *   `StripeIdempotencyError`, `StripeCardError` and `StripeInvalidGrantError` below 500. Every
 *   parameter these routes send is built by this Worker (the customer id is read from the
 *   database, the price from `plans`, the URLs from configuration; the caller's `plan` is
 *   checked against the catalogue first), so Stripe refusing the request is this deployment's
 *   fault, not the caller's, and a retry cannot pass. A throw that is not a Stripe error at
 *   all is here too. An unset `STRIPE_SECRET_KEY` never reaches this: `stripeUnconfigured`
 *   answers it before a client is built.
 */
function classifyStripeFailure(e: unknown): StripeFailureClass {
  const errors = Stripe.errors;
  if (e instanceof errors.StripeAuthenticationError || e instanceof errors.StripePermissionError) return 'refused';
  if (!(e instanceof errors.StripeError)) return 'failed';
  if (typeof e.statusCode === 'number' && e.statusCode >= 500) return 'unavailable';
  if (
    e instanceof errors.StripeInvalidRequestError ||
    e instanceof errors.StripeIdempotencyError ||
    e instanceof errors.StripeCardError ||
    e instanceof errors.StripeInvalidGrantError
  ) return 'failed';
  // Connection, API (5xx or unparseable), rate limit, and any type the SDK does not classify.
  return 'unavailable';
}

function stripeErrorResponse(route: string, message: string, e: unknown): Response {
  const failure = classifyStripeFailure(e);
  console.error(`[${route}] Stripe error (${failure}):`, e);
  if (failure === 'refused') return serviceUnavailable(message, undefined, GATEWAY_ERROR_CODE.STRIPE_REFUSED);
  if (failure === 'unavailable') return dependencyUnavailable(message, GATEWAY_ERROR_CODE.STRIPE_UNAVAILABLE);
  return serverError(message, undefined, GATEWAY_ERROR_CODE.STRIPE_FAILED);
}

/** A session with no URL is a reply this Worker cannot use: Dependency down (§ 2, "answered unreadably"). */
function stripeNoSessionUrl(route: string): Response {
  console.error(`[${route}] Stripe returned a session with no URL`);
  return dependencyUnavailable('Stripe response missing session URL', GATEWAY_ERROR_CODE.STRIPE_UNAVAILABLE);
}

/**
 * How long a repeated checkout request for the same org, price and seats returns the same
 * Stripe session (sign-up review S2): long enough to cover a double click and the client's
 * retries, short enough that a buyer coming back later gets a fresh session.
 */
const CHECKOUT_IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;

type CustomerResult = { ok: true; id: string } | { ok: false; error: Response };

/**
 * The org's Stripe customer, created and linked if it has none (sign-up review S2).
 *
 * Checkout used to create a customer per session and link it on payment, so two sessions
 * paid for one org left one subscription billing with no org reaching it. Linking first
 * makes every session for the org use one customer. Creation carries an idempotency key
 * per org, so concurrent requests get the same customer from Stripe, and the link only
 * fills an empty column: a request that loses that race reads and uses the winner's.
 */
async function ensureStripeCustomer(
  stripe: Stripe,
  sb: SupabaseClient,
  orgId: string,
  existing: string | null,
): Promise<CustomerResult> {
  if (existing) return { ok: true, id: existing };

  const created = await stripe.customers.create(
    { metadata: { org_id: orgId } },
    { idempotencyKey: orgCustomerIdempotencyKey(orgId) },
  );
  const link = await sb.update<{ id: string; stripe_customer_id: string | null }>(
    'organizations',
    { stripe_customer_id: created.id },
    [
      { column: 'id', operator: 'eq', value: orgId },
      { column: 'stripe_customer_id', operator: 'is', value: null },
    ],
  );
  if (!link.ok) return { ok: false, error: supabaseFailure('Failed to link billing account', link.error) };
  if ((link.data?.length ?? 0) > 0) return { ok: true, id: created.id };

  const current = await sb.query<{ stripe_customer_id: string | null }>('organizations', {
    select: 'stripe_customer_id',
    filters: [{ column: 'id', operator: 'eq', value: orgId }],
    limit: 1,
  });
  if (!current.ok) return { ok: false, error: supabaseFailure('Failed to link billing account', current.error) };
  // An answered read: the row is gone (deleted after the membership check, as
  // `loadBillingStatus` also allows), or it holds no customer although the guarded update
  // matched nothing, which no concurrent writer explains: this deployment's bug.
  if (current.data.length === 0) return { ok: false, error: notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND) };
  const winner = current.data[0].stripe_customer_id;
  if (!winner) {
    console.error(`[checkout-session] org ${orgId} has no Stripe customer after a link that matched no row`);
    return { ok: false, error: serverError('Failed to link billing account', undefined, GATEWAY_ERROR_CODE.INTERNAL_ERROR) };
  }
  if (winner !== created.id) {
    console.warn(`[checkout-session] org ${orgId} was linked to ${winner} concurrently; ${created.id} is unused`);
  }
  return { ok: true, id: winner };
}

/**
 * Expire the customer's other open Checkout sessions, so a tab left open on an older
 * session cannot also be paid (S2). Best effort: a failure is logged, and the webhook
 * still refuses to link a second customer.
 */
async function expireOtherOpenSessions(stripe: Stripe, customerId: string, keepSessionId: string): Promise<void> {
  try {
    const open = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 10 });
    for (const other of open.data) {
      if (other.id !== keepSessionId) await stripe.checkout.sessions.expire(other.id);
    }
  } catch (e) {
    console.error(`[checkout-session] could not expire older sessions for ${customerId}:`, e);
  }
}

/**
 * POST /v1/orgs/:id/checkout-session
 * Starts a Stripe Checkout session so an org with no billing account can subscribe.
 * Requires a user session (owner or billing_admin), like the billing portal.
 *
 * The org comes from the authenticated, membership-checked route parameter, never from
 * the caller's email: an email resolves to the user's default org, which for a member of
 * several orgs is not necessarily the one being upgraded.
 *
 * The org id must never come from the request body. It names the org this route links a
 * Stripe customer to and that `stripe-webhook` grants the plan to on
 * `checkout.session.completed`, so a caller who could name an arbitrary org could buy
 * into, or bill, another tenant.
 */
export async function handleCreateCheckoutSession(
  request: Request,
  orgId: string,
  opts: CheckoutSessionHandlerOptions,
): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const auth = await authorizeBillingRequest(request, orgId, opts, sb, 'Checkout');
  if (!auth.ok) return auth.error;
  const unconfigured = stripeUnconfigured('checkout-session', opts);
  if (unconfigured) return unconfigured;

  const body = await safeParseJson(request);
  const payload =
    body.ok && typeof body.data === 'object' && body.data !== null
      ? (body.data as { plan?: unknown })
      : {};
  const plan = typeof payload.plan === 'string' ? payload.plan.trim() : '';
  if (!plan) return badRequest('Missing required field: plan', undefined, GATEWAY_ERROR_CODE.PLAN_INVALID);
  // Checked against the known tiers before it reaches a query filter (CR44).
  if (!ApiKeyTierSchema.safeParse(plan).success) return badRequest(`Unknown plan: ${plan}`, undefined, GATEWAY_ERROR_CODE.PLAN_INVALID);

  const orgResult = await sb.query<{ id: string; stripe_customer_id: string | null; billing_status: string }>(
    'organizations',
    {
      select: 'id, stripe_customer_id, billing_status',
      filters: [{ column: 'id', operator: 'eq', value: orgId }],
      limit: 1,
    },
  );

  if (!orgResult.ok) return organizationsQueryFailed(orgId, orgResult.error);
  if (orgResult.data.length === 0) {
    return notFound('Organization not found', undefined, GATEWAY_ERROR_CODE.ORG_NOT_FOUND);
  }

  /**
   * An org that has had a subscription goes through the billing portal. A customer on an
   * `inactive` org is one this route linked for a checkout that was never paid, and is
   * reused below.
   */
  const org = orgResult.data[0];
  if (org.stripe_customer_id && org.billing_status !== 'inactive') {
    return conflict('Organization already has a billing account; use the billing portal', undefined, GATEWAY_ERROR_CODE.BILLING_ACCOUNT_EXISTS);
  }

  const planResult = await sb.query<{ key: string; stripe_price_id: string | null }>('plans', {
    select: 'key, stripe_price_id',
    filters: [{ column: 'key', operator: 'eq', value: plan }],
    limit: 1,
  });

  if (!planResult.ok) return supabaseFailure('Failed to load plan', planResult.error);
  if (planResult.data.length === 0) return badRequest(`Unknown plan: ${plan}`, undefined, GATEWAY_ERROR_CODE.PLAN_INVALID);

  /**
   * Null `stripe_price_id` is the catalogue's marker for "not self-serve": a plan billed
   * by contract. Reading it from the table rather than hardcoding the tier name means a
   * plan becomes purchasable by being given a price, with no code change. That is how
   * 'enterprise' became self-serve on 2026-09-27; contract-billed orgs still exist.
   */
  const priceId = planResult.data[0].stripe_price_id;
  if (!priceId) {
    return badRequest(`Plan ${plan} is not available for self-serve checkout`, undefined, GATEWAY_ERROR_CODE.PLAN_NOT_SELF_SERVE);
  }

  const base = opts.appBaseUrl.replace(/\/$/, '');
  let sessionUrl: string;
  try {
    const stripe =
      opts._stripeOverride ??
      new Stripe(opts.stripeSecretKey, {
        httpClient: Stripe.createFetchHttpClient(),
      });

    // A plan with a seat minimum opens at it, and the buyer can add seats but not go below.
    const minSeats = PLAN_MIN_SEATS[planResult.data[0].key as ApiKeyTier];
    const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = minSeats
      ? { price: priceId, quantity: minSeats, adjustable_quantity: { enabled: true, minimum: minSeats } }
      : { price: priceId, quantity: DEFAULT_CHECKOUT_SEATS };

    const customer = await ensureStripeCustomer(stripe, sb, orgId, org.stripe_customer_id);
    if (!customer.ok) return customer.error;

    const params: Stripe.Checkout.SessionCreateParams = {
      mode: 'subscription',
      customer: customer.id,
      line_items: [lineItem],
      success_url: `${base}/#/billing`,
      cancel_url: `${base}/#/billing`,
      client_reference_id: orgId,
      metadata: { org_id: orgId },
      // Sessions expire within 24h while the Subscription persists for the life of the
      // billing relationship, so this copy survives to re-derive linkage later.
      subscription_data: { metadata: { org_id: orgId } },
    };
    // A double click or a client retry within the window gets the same session back.
    const bucket = Math.floor(Date.now() / CHECKOUT_IDEMPOTENCY_WINDOW_MS);
    const key = `checkout:${orgId}:${priceId}:${lineItem.quantity}:${bucket}`;
    let session = await stripe.checkout.sessions.create(params, { idempotencyKey: key });
    // The same key can return a session a later checkout for another plan expired.
    if (session.status === 'expired') {
      session = await stripe.checkout.sessions.create(params, { idempotencyKey: `${key}:${Date.now()}` });
    }
    if (!session.url) return stripeNoSessionUrl('checkout-session');
    sessionUrl = session.url;
    await expireOtherOpenSessions(stripe, customer.id, session.id);
  } catch (e) {
    return stripeErrorResponse('checkout-session', 'Failed to create checkout session', e);
  }

  const auditLog = writeAuditLog(sb, {
    organization_id: orgId,
    action: 'checkout_session.created',
    target_type: 'org',
    target_id: orgId,
    metadata: { actor_auth0_id: auth.sub, plan },
  });

  if (opts.waitUntil) {
    opts.waitUntil(auditLog);
  } else {
    await auditLog;
  }

  return ok({ url: sessionUrl });
}
