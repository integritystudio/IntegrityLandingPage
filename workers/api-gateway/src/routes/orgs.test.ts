import { describe, it, expect, vi, afterEach, beforeAll, type Mock } from 'vitest';
import Stripe from 'stripe';
import * as orgRoutes from './orgs';
import { handleListOrgs } from './orgs';
import { ORG_CONTEXT_SELECT, type OrgRequestContext } from '../lib/helpers';
import { handleOrgDashboard, handleOrgBillingStatus, handleBillingPortal, handleCreateCheckoutSession } from '../test-support/routed';
import type { Entitlement, Organization, OrgMembership, OrgRole } from '../../../lib/types';
import {
  createSupabaseFetchStub,
  createdRows,
  httpError,
  okRows,
  updatedRows,
  TEST_SERVICE_ROLE_KEY,
  TEST_SUPABASE_URL,
  type RouteResponder,
  type SupabaseFetchStub,
} from '../../../lib/test-helpers/supabase-fetch-stub';
import { createAuth0JwtFixture, TEST_AUTH0_OPTS, type Auth0JwtFixture } from '../../../lib/test-helpers/auth0-jwt-stub';
import { resetIdentityRateLimit } from '../lib/rate-limit';

const ORG_ID = 'org-id-1';
const OTHER_ORG_ID = 'org-id-2';
const AUTH0_SUB = 'auth0|test-subject';
const USER_ID = 'user-id-1';
const RETURN_URL = 'https://app.integritystudio.ai/#/billing';

const makeOrg = (overrides: Partial<Organization> = {}): Organization => ({
  id: ORG_ID,
  slug: 'test-org',
  name: 'Test Org',
  billing_status: 'active',
  current_plan: 'growth',
  quota_version: 1,
  ...overrides,
});

const makeMembership = (orgId = ORG_ID, role: OrgRole = 'owner'): OrgMembership => ({
  organization_id: orgId,
  user_id: USER_ID,
  role,
  status: 'active',
});

const opts = {
  ...TEST_AUTH0_OPTS,
  supabaseUrl: TEST_SUPABASE_URL,
  serviceRoleKey: TEST_SERVICE_ROLE_KEY,
};

/** Installs the stub as global fetch and returns it for assertions. */
function stubSupabase(routes: Record<string, RouteResponder>): SupabaseFetchStub {
  // Every authenticated route now translates the JWT sub to users.id, so stub that
  // lookup by default; a test overrides it to exercise the resolution failures.
  const stub = createSupabaseFetchStub({
    'GET users': okRows([{ id: USER_ID }]),
    'GET plans': okRows([]),
    'GET subscriptions': okRows([]),
    ...routes,
  });
  vi.stubGlobal('fetch', jwt.wrap(stub.fetch));
  return stub;
}

/** Every handler here starts by resolving the caller's active memberships. */
const membershipRoutes = (
  memberships: OrgMembership[] = [makeMembership()],
): Record<string, RouteResponder> => ({
  'GET organization_memberships': okRows(memberships),
});

const authedRequest = (path: string, token: string, method = 'GET') =>
  new Request(`https://api.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });

let jwt: Auth0JwtFixture;

beforeAll(async () => {
  jwt = await createAuth0JwtFixture();
});

afterEach(() => {
  resetIdentityRateLimit();
  vi.unstubAllGlobals();
});

describe('GET /v1/orgs', () => {
  it('returns 401 when no bearer token', async () => {
    stubSupabase({});
    const req = new Request('https://api.test/v1/orgs', { method: 'GET' });
    const res = await handleListOrgs(req, opts);
    expect(res.status).toBe(401);
  });

  it('returns list of orgs the user belongs to', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase({
      ...membershipRoutes(),
      'GET organizations': okRows([makeOrg()]),
    });

    const res = await handleListOrgs(authedRequest('/v1/orgs', token), opts);
    expect(res.status).toBe(200);
    const body = await res.json() as { organizations: Array<Organization & { role: OrgRole }> };
    expect(body.organizations).toHaveLength(1);
    expect(body.organizations[0].id).toBe(ORG_ID);
    expect(body.organizations[0].role).toBe('owner');

    // The real client serializes the membership scoping into the query string.
    const params = stub.find('GET', 'organization_memberships')!.url.searchParams;
    expect(params.get('user_id')).toBe(`eq.${USER_ID}`);
    expect(params.get('status')).toBe('eq.active');
    expect(params.get('select')).toBe('organization_id, user_id, role, status');
  });

  it('passes org IDs as in-filter to DB query (H3)', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase({
      ...membershipRoutes([makeMembership(), makeMembership(OTHER_ORG_ID, 'admin')]),
      'GET organizations': okRows([makeOrg(), makeOrg({ id: OTHER_ORG_ID, slug: 'other-org' })]),
    });

    const res = await handleListOrgs(authedRequest('/v1/orgs', token), opts);

    // PostgREST `in` takes a parenthesised, comma-joined list — assert the wire format.
    const params = stub.find('GET', 'organizations')!.url.searchParams;
    expect(params.get('id')).toBe(`in.("${ORG_ID}","${OTHER_ORG_ID}")`);

    const body = await res.json() as { organizations: Array<Organization & { role: OrgRole }> };
    expect(body.organizations.map((o) => o.role)).toEqual(['owner', 'admin']);
  });

  it('returns empty list when user has no memberships', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(membershipRoutes([]));
    const res = await handleListOrgs(authedRequest('/v1/orgs', token), opts);
    expect(res.status).toBe(200);
    const body = await res.json() as { organizations: unknown[] };
    expect(body.organizations).toEqual([]);
    // No memberships means the organizations table is never queried.
    expect(stub.find('GET', 'organizations')).toBeUndefined();
  });

  // A failed query is not "no orgs": answering 200 [] sent existing users to /provision.
  it.each([
    ['membership', () => ({ 'GET organization_memberships': httpError(500) })],
    ['organizations', () => ({ ...membershipRoutes(), 'GET organizations': httpError(500) })],
  ])('returns 503 when the %s query fails (CR53)', async (_query, routes) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(routes());
    const res = await handleListOrgs(authedRequest('/v1/orgs', token), opts);
    expect(res.status).toBe(503);
  });
});

describe('GET /v1/orgs/:orgId/dashboard', () => {
  it('returns 401 when no bearer token', async () => {
    stubSupabase({});
    const req = new Request(`https://api.test/v1/orgs/${ORG_ID}/dashboard`, { method: 'GET' });
    const res = await handleOrgDashboard(req, ORG_ID, opts);
    expect(res.status).toBe(401);
  });

  it('returns 403 when user is not a member of the org', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(membershipRoutes([]));
    const req = authedRequest(`/v1/orgs/${ORG_ID}/dashboard`, token);
    const res = await handleOrgDashboard(req, ORG_ID, opts);
    expect(res.status).toBe(403);
  });

  it('returns dashboard summary when user is a member', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const entitlements: Entitlement[] = [
      { organization_id: ORG_ID, feature_key: 'api_keys_max', enabled: true, hard_limit: 10, soft_limit: null },
    ];
    const stub = stubSupabase({
      ...membershipRoutes(),
      'GET organizations': okRows([makeOrg()]),
      'GET entitlements': okRows(entitlements),
      // makeOrg() is on growth; the projection of its plan row joins the explicit row (UA01).
      'GET plans': okRows([{
        key: 'growth',
        monthly_units: 500000,
        requests_per_minute: 600,
        concurrent_jobs: 5,
        data_retention_days: 90,
        features: { alerts: true, usage_dashboard: true, compliance_summary: true },
      }]),
    });

    const req = authedRequest(`/v1/orgs/${ORG_ID}/dashboard`, token);
    const res = await handleOrgDashboard(req, ORG_ID, opts);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      org: Organization;
      role: OrgRole;
      entitlements: Record<string, boolean | number | null>;
    };
    expect(body.org.id).toBe(ORG_ID);
    expect(body.role).toBe('owner');
    expect(body.entitlements).toEqual({
      alerts: true,
      usage_dashboard: true,
      compliance_summary: true,
      monthly_units: 500000,
      requests_per_minute: 600,
      concurrent_jobs: 5,
      data_retention_days: 90,
      api_keys_max: 10,
    });
    expect(stub.find('GET', 'plans')!.url.searchParams.get('key')).toBe('eq.growth');

    const orgParams = stub.find('GET', 'organizations')!.url.searchParams;
    expect(orgParams.get('id')).toBe(`eq.${ORG_ID}`);
    expect(orgParams.get('limit')).toBe('1');
    const entParams = stub.find('GET', 'entitlements')!.url.searchParams;
    expect(entParams.get('organization_id')).toBe(`eq.${ORG_ID}`);
  });
});

describe('GET /v1/orgs/:orgId/billing-status', () => {
  it('returns 403 when user is not a member', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(membershipRoutes([]));
    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-status`, token);
    const res = await handleOrgBillingStatus(req, ORG_ID, opts);
    expect(res.status).toBe(403);
  });

  it('returns billing status for owner', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase({
      ...membershipRoutes(),
      'GET organizations': okRows([
        { ...makeOrg({ billing_status: 'active', current_plan: 'growth' }), stripe_customer_id: 'cus_123' },
      ]),
    });

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-status`, token);
    const res = await handleOrgBillingStatus(req, ORG_ID, opts);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      org_id: string;
      billing_status: string;
      current_plan: string;
      role: OrgRole;
    };
    expect(body.billing_status).toBe('active');
    expect(body.current_plan).toBe('growth');
    expect(body.org_id).toBe(ORG_ID);
    expect(body.role).toBe('owner');

    const params = stub.find('GET', 'organizations')!.url.searchParams;
    expect(params.get('select')).toBe(ORG_CONTEXT_SELECT);
    expect(params.get('id')).toBe(`eq.${ORG_ID}`);
  });

  // The client gates its "Manage Billing" / "Choose a plan" CTA on this flag. Before it
  // existed the button was rendered unconditionally and 404'd for the 20 of 22 orgs that
  // had never been through checkout.
  // An `inactive` org with a customer opened Checkout and left (S2 links the customer
  // first): nothing for the portal to manage, so it is offered checkout again.
  it.each([
    ['cus_123', 'active', true],
    ['cus_123', 'canceled', true],
    ['cus_123', 'inactive', false],
    [null, 'inactive', false],
  ])('reports has_billing_account for stripe_customer_id %s, status %s', async (customerId, status, expected) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase({
      ...membershipRoutes(),
      'GET organizations': okRows([{ ...makeOrg(), stripe_customer_id: customerId, billing_status: status }]),
    });

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-status`, token);
    const res = await handleOrgBillingStatus(req, ORG_ID, opts);
    expect(res.status).toBe(200);
    const body = await res.json() as { has_billing_account: boolean };
    expect(body.has_billing_account).toBe(expected);
  });

  const LIVE = { stripe_subscription_id: 'sub_1', status: 'active', current_period_end: '2027-01-15T00:00:00+00:00', cancel_at_period_end: false };
  const NO_RENEWAL = { current_period_end: null, cancel_at_period_end: false };

  async function billingStatus(routes: Record<string, RouteResponder>): Promise<Response> {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase({ ...membershipRoutes(), 'GET organizations': okRows([makeOrg({ billing_status: 'active', current_plan: 'growth' })]), ...routes });
    return handleOrgBillingStatus(authedRequest(`/v1/orgs/${ORG_ID}/billing-status`, token), ORG_ID, opts);
  }

  it.each([
    ['a subscription that renews', [LIVE], { current_period_end: LIVE.current_period_end, cancel_at_period_end: false }],
    ['one that ends with its period', [{ ...LIVE, cancel_at_period_end: true }], { current_period_end: LIVE.current_period_end, cancel_at_period_end: true }],
    // Its row outlives it, and the old period end is not a renewal date.
    ['one already canceled', [{ ...LIVE, status: 'canceled' }], NO_RENEWAL],
    ['no subscription', [], NO_RENEWAL],
  ])('reports the plan name and renewal for %s', async (_label, subscriptions, expected) => {
    const res = await billingStatus({ 'GET plans': okRows([{ display_name: 'Growth' }]), 'GET subscriptions': okRows(subscriptions) });
    expect(await res.json()).toMatchObject({ plan_display_name: 'Growth', ...expected });
  });

  it.each(['GET plans', 'GET subscriptions'])('answers 503, not an empty renewal, when %s fails', async (route) => {
    const res = await billingStatus({ [route]: httpError(500) });
    expect(res.status).toBe(503);
  });

  it('never leaks the Stripe customer id to the client', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase({
      ...membershipRoutes(),
      'GET organizations': okRows([{ ...makeOrg(), stripe_customer_id: 'cus_secret' }]),
    });

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-status`, token);
    const res = await handleOrgBillingStatus(req, ORG_ID, opts);
    expect(await res.text()).not.toContain('cus_secret');
  });
});

const makePortalOpts = (stripeOverride?: Stripe) => ({
  ...opts,
  stripeSecretKey: 'sk_test_xxx',
  returnUrl: RETURN_URL,
  _stripeOverride: stripeOverride,
});

/** Minimal Stripe stand-in exposing only the billing-portal call the route uses. */
const stripeWith = (create: Mock): Stripe =>
  ({ billingPortal: { sessions: { create } } }) as unknown as Stripe;

/**
 * One real Stripe SDK error per § 2 class this Worker sorts them into, built the way the SDK
 * builds them, and the status and code each must answer. The classes are matched by
 * `instanceof`, so a stand-in `Error` would not test the sort.
 */
const STRIPE_FAILURES: Array<[string, () => Error, number, string]> = [
  ['a connection error', () => new Stripe.errors.StripeConnectionError({ type: 'api_error', message: 'network down' }), 503, 'gateway_stripe_unavailable'],
  ['an API error (5xx)', () => new Stripe.errors.StripeAPIError({ type: 'api_error', statusCode: 500 }), 503, 'gateway_stripe_unavailable'],
  ['a rate limit on our key', () => new Stripe.errors.StripeRateLimitError({ type: 'rate_limit_error', statusCode: 429 }), 503, 'gateway_stripe_unavailable'],
  ['an authentication error on our key', () => new Stripe.errors.StripeAuthenticationError({ type: 'authentication_error', statusCode: 401 }), 503, 'gateway_stripe_refused'],
  ['a permission error on our key', () => new Stripe.errors.StripePermissionError({ type: 'invalid_request_error', statusCode: 403 }), 503, 'gateway_stripe_refused'],
  ['an invalid request this Worker built', () => new Stripe.errors.StripeInvalidRequestError({ type: 'invalid_request_error', statusCode: 400 }), 500, 'gateway_stripe_failed'],
  ['an idempotency key reused', () => new Stripe.errors.StripeIdempotencyError({ type: 'idempotency_error', statusCode: 400 }), 500, 'gateway_stripe_failed'],
  ['a non-Stripe exception', () => new Error('Stripe API error'), 500, 'gateway_stripe_failed'],
];

async function errorCode(res: Response): Promise<unknown> {
  return ((await res.json()) as { error: { code?: unknown } }).error.code;
}

const portalRoutes = (
  stripeCustomerId: string | null,
  memberships: OrgMembership[] = [makeMembership()],
): Record<string, RouteResponder> => ({
  ...membershipRoutes(memberships),
  'GET organizations': okRows([{ id: ORG_ID, stripe_customer_id: stripeCustomerId }]),
  'POST audit_log': createdRows([]),
});

/**
 * Authorization gates both billing routes get from `authorizeBillingRequest`.
 * Call inside each route's describe block: the rows prove that handler is wired to
 * the gate, and the exact 403 wording proves it passed its own `operation` label.
 * `makeRequest()` with no token builds the unauthenticated request.
 */
function billingGates(
  operation: string,
  makeRequest: (token?: string) => Request,
  callHandler: (req: Request) => Promise<Response>,
  callWithContext: (ctx: OrgRequestContext) => Promise<Response>,
): void {
  const expectForbidden = async (res: Response, message: string) => {
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { message: string } };
    expect(body.error.message).toBe(message);
  };

  it('returns 401 when no bearer token', async () => {
    const stub = stubSupabase({});
    const res = await callHandler(makeRequest());
    expect(res.status).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });

  // The router resolved the caller as an org API key (either format, UA07): the route says
  // keys cannot do this, rather than answering a JWT-shaped 401, and touches nothing.
  it('returns 403 for an API key rather than an opaque 401', async () => {
    const stub = stubSupabase({});
    const res = await callWithContext({
      orgId: ORG_ID,
      caller: { type: 'api_key', userId: USER_ID, organizationId: ORG_ID, keyId: 'key-1' },
      org: { status: 'found', org: { ...makeOrg(), stripe_customer_id: 'cus_123' } },
    });
    await expectForbidden(res, `${operation} requires a user session; API keys are not accepted`);
    expect(stub.requests).toHaveLength(0);
  });

  it('returns 403 when user is not a member', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(membershipRoutes([]));
    const res = await callHandler(makeRequest(token));
    await expectForbidden(res, 'Not a member of this organization');
  });

  it('returns 403 when user role is not owner or billing_admin', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(membershipRoutes([makeMembership(ORG_ID, 'member')]));
    const res = await callHandler(makeRequest(token));
    await expectForbidden(res, `${operation} requires owner or billing_admin role`);
  });
}

describe('POST /v1/orgs/:id/billing-portal', () => {
  billingGates(
    'Billing portal',
    (token) => token
      ? authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST')
      : new Request(`https://api.test/v1/orgs/${ORG_ID}/billing-portal`, { method: 'POST' }),
    (req) => handleBillingPortal(req, ORG_ID, makePortalOpts()),
    (ctx) => orgRoutes.handleBillingPortal(ctx, makePortalOpts()),
  );

  it('returns 404 when org has no stripe_customer_id', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(portalRoutes(null));
    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST');
    const res = await handleBillingPortal(req, ORG_ID, makePortalOpts());
    expect(res.status).toBe(404);
  });

  it('returns 500 when stripe_customer_id has invalid format (H4)', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(portalRoutes('invalid-id'));
    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST');
    const res = await handleBillingPortal(req, ORG_ID, makePortalOpts());
    expect(res.status).toBe(500);
  });

  it('returns portal URL for owner with stripe customer', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(portalRoutes('cus_123'));
    const create = vi.fn().mockResolvedValue({ url: 'https://billing.stripe.com/session/xxx' });

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST');
    const res = await handleBillingPortal(req, ORG_ID, makePortalOpts(stripeWith(create)));
    expect(res.status).toBe(200);
    const body = await res.json() as { url: string };
    expect(body.url).toBe('https://billing.stripe.com/session/xxx');
    expect(create).toHaveBeenCalledWith({
      customer: 'cus_123',
      return_url: RETURN_URL,
    });

    // Audit log written exactly once after successful portal session creation
    const audits = stub.findAll('POST', 'audit_log');
    expect(audits).toHaveLength(1);
    expect(audits[0].headers['prefer']).toBe('return=representation');
    expect(audits[0].body).toEqual([
      expect.objectContaining({
        organization_id: ORG_ID,
        action: 'billing_portal.accessed',
        target_type: 'org',
        target_id: ORG_ID,
        metadata: { actor_auth0_id: AUTH0_SUB },
      }),
    ]);
  });

  it('returns portal URL for billing_admin role', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(portalRoutes('cus_456', [makeMembership(ORG_ID, 'billing_admin')]));
    const create = vi.fn().mockResolvedValue({ url: 'https://billing.stripe.com/session/yyy' });

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST');
    const res = await handleBillingPortal(req, ORG_ID, makePortalOpts(stripeWith(create)));
    expect(res.status).toBe(200);
    const body = await res.json() as { url: string };
    expect(body.url).toBe('https://billing.stripe.com/session/yyy');
    expect(create).toHaveBeenCalledWith({
      customer: 'cus_456',
      return_url: RETURN_URL,
    });

    // Audit log written exactly once on billing_admin path
    const audits = stub.findAll('POST', 'audit_log');
    expect(audits).toHaveLength(1);
    expect(audits[0].body).toEqual([
      expect.objectContaining({
        action: 'billing_portal.accessed',
        target_type: 'org',
        target_id: ORG_ID,
      }),
    ]);
  });

  it('returns 500 when Stripe throws', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(portalRoutes('cus_123'));
    const create = vi.fn().mockRejectedValue(new Error('Stripe API error'));

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST');
    const res = await handleBillingPortal(req, ORG_ID, makePortalOpts(stripeWith(create)));
    expect(res.status).toBe(500);
    expect(stub.findAll('POST', 'audit_log')).toHaveLength(0);
  });

  it.each(STRIPE_FAILURES)('sorts %s by its class: %i %s', async (_label, error, status, code) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(portalRoutes('cus_123'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const create = vi.fn().mockRejectedValue(error());

    const req = authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST');
    const res = await handleBillingPortal(req, ORG_ID, makePortalOpts(stripeWith(create)));
    expect({ status: res.status, code: await errorCode(res) }).toEqual({ status, code });
    expect(stub.findAll('POST', 'audit_log')).toHaveLength(0);
  });
});

const APP_BASE_URL = 'https://app.integritystudio.ai';

const makeCheckoutOpts = (stripeOverride?: Stripe) => ({
  ...opts,
  stripeSecretKey: 'sk_test_xxx',
  appBaseUrl: APP_BASE_URL,
  _stripeOverride: stripeOverride,
});

/** Minimal Stripe stand-in exposing only the checkout call the route uses. */
const NEW_CUSTOMER_ID = 'cus_new';

/** A Stripe double: `create` makes sessions; the customer, list and expire calls succeed. */
const checkoutStripeWith = (
  create: Mock,
  extra: { customersCreate?: Mock; list?: Mock; expire?: Mock } = {},
): Stripe =>
  ({
    customers: { create: extra.customersCreate ?? vi.fn().mockResolvedValue({ id: NEW_CUSTOMER_ID }) },
    checkout: {
      sessions: {
        create,
        list: extra.list ?? vi.fn().mockResolvedValue({ data: [] }),
        expire: extra.expire ?? vi.fn().mockResolvedValue({}),
      },
    },
  }) as unknown as Stripe;

const checkoutRoutes = (
  stripeCustomerId: string | null,
  plans: Array<{ key: string; stripe_price_id: string | null }> = [
    { key: 'growth', stripe_price_id: 'price_growth_1' },
  ],
  memberships: OrgMembership[] = [makeMembership()],
  billingStatus = stripeCustomerId ? 'active' : 'inactive',
): Record<string, RouteResponder> => ({
  ...membershipRoutes(memberships),
  'GET organizations': okRows([{ id: ORG_ID, stripe_customer_id: stripeCustomerId, billing_status: billingStatus }]),
  // The is-null link of a customer created for this checkout (S2).
  'PATCH organizations': updatedRows([{ id: ORG_ID, stripe_customer_id: NEW_CUSTOMER_ID }]),
  'GET plans': okRows(plans),
  'POST audit_log': createdRows([]),
});

const checkoutRequest = (token: string, body: unknown = { plan: 'growth' }) =>
  new Request(`https://api.test/v1/orgs/${ORG_ID}/checkout-session`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /v1/orgs/:id/checkout-session', () => {
  billingGates(
    'Checkout',
    (token) => token
      ? checkoutRequest(token)
      : new Request(`https://api.test/v1/orgs/${ORG_ID}/checkout-session`, {
        method: 'POST',
        body: JSON.stringify({ plan: 'growth' }),
      }),
    (req) => handleCreateCheckoutSession(req, ORG_ID, makeCheckoutOpts()),
    (ctx) => orgRoutes.handleCreateCheckoutSession(checkoutRequest('unused'), ctx, makeCheckoutOpts()),
  );

  it('returns 400 when plan is missing', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null));
    const res = await handleCreateCheckoutSession(
      checkoutRequest(token, {}),
      ORG_ID,
      makeCheckoutOpts(),
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 for an unknown plan', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null, []));
    const res = await handleCreateCheckoutSession(
      checkoutRequest(token, { plan: 'nope' }),
      ORG_ID,
      makeCheckoutOpts(),
    );
    expect(res.status).toBe(400);
  });

  it('rejects a plan outside the known tiers before it reaches a query (CR44)', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(checkoutRoutes(null, []));
    const res = await handleCreateCheckoutSession(
      checkoutRequest(token, { plan: 'growth,enterprise' }),
      ORG_ID,
      makeCheckoutOpts(),
    );
    expect(res.status).toBe(400);
    expect(stub.findAll('GET', 'plans')).toHaveLength(0);
  });

  // A null stripe_price_id is the catalogue's marker for a contract-billed plan (enterprise
  // was one until its price was created 2026-09-27), and keeps it out of self-serve checkout.
  it('returns 400 for a plan with no Stripe price', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null, [{ key: 'enterprise', stripe_price_id: null }]));
    const res = await handleCreateCheckoutSession(
      checkoutRequest(token, { plan: 'enterprise' }),
      ORG_ID,
      makeCheckoutOpts(),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { message: string } };
    expect(body.error.message).toContain('not available for self-serve checkout');
  });

  // An org that has had a subscription manages it in the portal; a second checkout would
  // start a second subscription beside the first.
  it('returns 409 when the org already has a billing account', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const create = vi.fn();
    stubSupabase(checkoutRoutes('cus_existing'));
    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create)),
    );
    expect(res.status).toBe(409);
    expect(create).not.toHaveBeenCalled();
  });

  it('returns 404 when the org does not exist', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase({ ...membershipRoutes(), 'GET organizations': okRows([]) });
    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(),
    );
    expect(res.status).toBe(404);
  });

  it('opens an enterprise checkout at its 6-seat minimum and lets the buyer add seats', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null, [{ key: 'enterprise', stripe_price_id: 'price_enterprise_1' }]));
    const create = vi.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/ent' });

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token, { plan: 'enterprise' }),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create)),
    );
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [
          { price: 'price_enterprise_1', quantity: 6, adjustable_quantity: { enabled: true, minimum: 6 } },
        ],
      }),
      expect.any(Object),
    );
  });

  it('creates a session carrying the route org id, not one derived from the user', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(checkoutRoutes(null));
    const create = vi.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/xxx' });

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create)),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { url: string };
    expect(body.url).toBe('https://checkout.stripe.com/c/pay/xxx');

    // stripe-webhook reads metadata.org_id || client_reference_id to link the customer.
    // Both must be the org whose route was called, or payment attaches to the wrong org.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'subscription',
        line_items: [{ price: 'price_growth_1', quantity: 1 }],
        client_reference_id: ORG_ID,
        metadata: { org_id: ORG_ID },
        subscription_data: { metadata: { org_id: ORG_ID } },
      }),
      expect.any(Object),
    );

    const audits = stub.findAll('POST', 'audit_log');
    expect(audits).toHaveLength(1);
    expect(audits[0].body).toEqual([
      expect.objectContaining({
        organization_id: ORG_ID,
        action: 'checkout_session.created',
        target_type: 'org',
        target_id: ORG_ID,
        metadata: { actor_auth0_id: AUTH0_SUB, plan: 'growth' },
      }),
    ]);
  });

  it('allows billing_admin as well as owner', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null, undefined, [makeMembership(ORG_ID, 'billing_admin')]));
    const create = vi.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/yyy' });

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create)),
    );
    expect(res.status).toBe(200);
  });

  // S2: every session for an org uses one customer, linked before the buyer pays, so two
  // paid sessions can no longer leave a subscription no org reaches.
  it('creates the org\'s customer once, links it only if unlinked, and checks out as it', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(checkoutRoutes(null));
    const customersCreate = vi.fn().mockResolvedValue({ id: NEW_CUSTOMER_ID });
    const create = vi.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/s2' });

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create, { customersCreate })),
    );
    expect(res.status).toBe(200);
    expect(customersCreate).toHaveBeenCalledWith(
      { metadata: { org_id: ORG_ID } },
      { idempotencyKey: `org-customer:${ORG_ID}` },
    );
    const link = stub.find('PATCH', 'organizations');
    expect(link?.body).toEqual({ stripe_customer_id: NEW_CUSTOMER_ID });
    expect(link?.url.searchParams.get('stripe_customer_id')).toBe('is.null');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ customer: NEW_CUSTOMER_ID }),
      { idempotencyKey: expect.stringMatching(new RegExp(`^checkout:${ORG_ID}:price_growth_1:1:\\d+$`)) },
    );
  });

  it('uses the customer a concurrent request linked first', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    let reads = 0;
    stubSupabase({
      ...checkoutRoutes(null),
      'GET organizations': () => {
        reads += 1;
        const customer = reads === 1 ? null : 'cus_winner';
        return Response.json([{ id: ORG_ID, stripe_customer_id: customer, billing_status: 'inactive' }]);
      },
      'PATCH organizations': updatedRows([]),
    });
    const create = vi.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/race' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts(checkoutStripeWith(create)));
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_winner' }), expect.any(Object));
  });

  it('reuses the customer of an org whose earlier checkout was never paid', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(checkoutRoutes('cus_abandoned', undefined, undefined, 'inactive'));
    const customersCreate = vi.fn();
    const create = vi.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/again' });

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create, { customersCreate })),
    );
    expect(res.status).toBe(200);
    expect(customersCreate).not.toHaveBeenCalled();
    expect(stub.findAll('PATCH', 'organizations')).toHaveLength(0);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_abandoned' }), expect.any(Object));
  });

  it('expires the customer\'s other open sessions, keeping the new one', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes('cus_abandoned', undefined, undefined, 'inactive'));
    const create = vi.fn().mockResolvedValue({ id: 'cs_new', url: 'https://checkout.stripe.com/c/pay/new' });
    const list = vi.fn().mockResolvedValue({ data: [{ id: 'cs_old' }, { id: 'cs_new' }] });
    const expire = vi.fn().mockResolvedValue({});

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create, { list, expire })),
    );
    expect(res.status).toBe(200);
    expect(list).toHaveBeenCalledWith({ customer: 'cus_abandoned', status: 'open', limit: 10 });
    expect(expire).toHaveBeenCalledTimes(1);
    expect(expire).toHaveBeenCalledWith('cs_old');
  });

  it('opens a fresh session when the idempotent one was since expired', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null));
    const create = vi.fn()
      .mockResolvedValueOnce({ id: 'cs_old', status: 'expired', url: null })
      .mockResolvedValueOnce({ id: 'cs_fresh', status: 'open', url: 'https://checkout.stripe.com/c/pay/fresh' });

    const res = await handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts(checkoutStripeWith(create)));
    expect(res.status).toBe(200);
    expect((await res.json() as { url: string }).url).toBe('https://checkout.stripe.com/c/pay/fresh');
    expect(create.mock.calls[1][1].idempotencyKey).not.toBe(create.mock.calls[0][1].idempotencyKey);
  });

  it('returns 500 when Stripe throws, without writing an audit row', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(checkoutRoutes(null));
    const create = vi.fn().mockRejectedValue(new Error('Stripe API error'));

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create)),
    );
    expect(res.status).toBe(500);
    expect(stub.findAll('POST', 'audit_log')).toHaveLength(0);
  });

  it('returns 503 when Stripe returns a session with no URL', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const create = vi.fn().mockResolvedValue({ url: null });

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(create)),
    );
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('gateway_stripe_unavailable');
  });

  it.each(STRIPE_FAILURES)('sorts %s from the session call by its class: %i %s', async (_label, error, status, code) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(checkoutRoutes(null));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const create = vi.fn().mockRejectedValue(error());

    const res = await handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts(checkoutStripeWith(create)));
    expect({ status: res.status, code: await errorCode(res) }).toEqual({ status, code });
    expect(stub.findAll('POST', 'audit_log')).toHaveLength(0);
  });

  it('sorts a failure creating the customer the same way', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(checkoutRoutes(null));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const customersCreate = vi.fn().mockRejectedValue(new Stripe.errors.StripeAuthenticationError({ type: 'authentication_error', statusCode: 401 }));

    const res = await handleCreateCheckoutSession(
      checkoutRequest(token),
      ORG_ID,
      makeCheckoutOpts(checkoutStripeWith(vi.fn(), { customersCreate })),
    );
    expect({ status: res.status, code: await errorCode(res) }).toEqual({ status: 503, code: 'gateway_stripe_refused' });
  });

  describe('when the customer link matched no row', () => {
    const lostLink = (reread: RouteResponder) => ({
      ...checkoutRoutes(null),
      'GET organizations': (() => {
        let reads = 0;
        return (request) => {
          reads += 1;
          if (reads === 1) return Response.json([{ id: ORG_ID, stripe_customer_id: null, billing_status: 'inactive' }]);
          return typeof reread === 'function' ? reread(request) : reread.clone();
        };
      })() satisfies RouteResponder,
      'PATCH organizations': updatedRows([]),
    });

    it('answers 503 gateway_supabase_unavailable when the re-read fails', async () => {
      const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
      stubSupabase(lostLink(httpError(500)));
      const res = await handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts(checkoutStripeWith(vi.fn())));
      expect({ status: res.status, code: await errorCode(res) }).toEqual({ status: 503, code: 'gateway_supabase_unavailable' });
    });

    it('answers 404 gateway_org_not_found when the row is gone', async () => {
      const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
      stubSupabase(lostLink(okRows([])));
      const res = await handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts(checkoutStripeWith(vi.fn())));
      expect({ status: res.status, code: await errorCode(res) }).toEqual({ status: 404, code: 'gateway_org_not_found' });
    });

    it('answers 500 gateway_internal_error when the row still has no customer (a bug)', async () => {
      const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
      stubSupabase(lostLink(okRows([{ id: ORG_ID, stripe_customer_id: null, billing_status: 'inactive' }])));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts(checkoutStripeWith(vi.fn())));
      expect({ status: res.status, code: await errorCode(res) }).toEqual({ status: 500, code: 'gateway_internal_error' });
    });
  });
});

// A failed membership query is an outage, not "not a member": a 403 tells a real member they
// have no access (CR53). GET /v1/orgs has its own rows above; the two billing POSTs share
// authorizeBillingRequest but each has a row, so neither can drop the propagation alone.
describe('org routes when the membership query fails (CR53)', () => {
  it.each([
    ['dashboard', (token: string) =>
      handleOrgDashboard(authedRequest(`/v1/orgs/${ORG_ID}/dashboard`, token), ORG_ID, opts)],
    ['billing-status', (token: string) =>
      handleOrgBillingStatus(authedRequest(`/v1/orgs/${ORG_ID}/billing-status`, token), ORG_ID, opts)],
    ['billing-portal', (token: string) =>
      handleBillingPortal(authedRequest(`/v1/orgs/${ORG_ID}/billing-portal`, token, 'POST'), ORG_ID, makePortalOpts())],
    ['checkout-session', (token: string) =>
      handleCreateCheckoutSession(checkoutRequest(token), ORG_ID, makeCheckoutOpts())],
  ])('%s returns 503', async (_route, call) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase({ 'GET organization_memberships': httpError(500) });

    const res = await call(token);

    expect(res.status).toBe(503);
  });
});
