import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { handleUsageSummary, handleOrgEntitlements, handleQuotaStatus } from '../test-support/routed';
import { ORG_CONTEXT_SELECT } from '../lib/helpers';
import { hashApiKeySecret } from '../../../lib/api-keys';
import {
  createSupabaseFetchStub,
  httpError,
  okRows,
  TEST_SERVICE_ROLE_KEY,
  TEST_SUPABASE_URL,
  type RouteResponder,
  type SupabaseFetchStub,
} from '../../../lib/test-helpers/supabase-fetch-stub';
import { createAuth0JwtFixture, TEST_AUTH0_OPTS, type Auth0JwtFixture } from '../../../lib/test-helpers/auth0-jwt-stub';

const HMAC_SECRET = 'test-hmac-secret-at-least-32-chars!';

const ORG_ID = 'org-id-1';
const AUTH0_SUB = 'auth0|test-subject';
const USER_ID = 'user-id-1';
const API_KEY_PREFIX = 'abc12345';
const API_KEY_SECRET = 'testsecret32charsminimumvalue000';
const API_KEY_TOKEN = `int_live_${API_KEY_PREFIX}_${API_KEY_SECRET}`;
// The format every live key uses: obtk_ + 64 hex, digest = sha256(whole token) (UA07).
const OBTOOL_PREFIX = 'a3b04102';
const OBTOOL_TOKEN = `obtk_${OBTOOL_PREFIX}${'f'.repeat(56)}`;
const OBTOOL_HASH = '3bb195d74926d133a50e5c56264cebb627ed4d415c5cc749e6f5774a7ab947d2';

const opts = {
  ...TEST_AUTH0_OPTS,
  hmacSecret: HMAC_SECRET,
  supabaseUrl: TEST_SUPABASE_URL,
  serviceRoleKey: TEST_SERVICE_ROLE_KEY,
};

// Mirrors the live `plans` row for growth (2026-09-18).
const GROWTH_PLAN = {
  key: 'growth',
  monthly_units: 500000,
  requests_per_minute: 600,
  concurrent_jobs: 5,
  data_retention_days: 90,
  features: { alerts: true, usage_dashboard: true, compliance_summary: true },
};
const planRoutes = (planKey = 'growth', billingStatus = 'active'): Record<string, RouteResponder> => ({
  'GET organizations': okRows([{ id: ORG_ID, current_plan: planKey, billing_status: billingStatus }]),
  'GET plans': okRows([{ ...GROWTH_PLAN, key: planKey }]),
});

const makeMembership = (orgId = ORG_ID, role = 'owner') => ({
  organization_id: orgId,
  user_id: USER_ID,
  role,
  status: 'active',
});

const makeApiKeyRow = async (orgId = ORG_ID, prefix = API_KEY_PREFIX, secret = API_KEY_SECRET) => ({
  id: 'key-id-1',
  user_id: USER_ID,
  organization_id: orgId,
  prefix,
  hash: await hashApiKeySecret(secret, HMAC_SECRET),
  name: 'Default',
  tier: 'starter',
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: '2026-01-01T00:00:00Z',
  revoked_at: null,
});

/** Installs the stub as global fetch and returns it for assertions. */
function stubSupabase(routes: Record<string, RouteResponder>): SupabaseFetchStub {
  // Every authenticated route now translates the JWT sub to users.id, so stub that
  // lookup by default; a test overrides it to exercise the resolution failures.
  const stub = createSupabaseFetchStub({ 'GET users': okRows([{ id: USER_ID }]), ...routes });
  vi.stubGlobal('fetch', jwt.wrap(stub.fetch));
  return stub;
}

const membershipRoute = (memberships = [makeMembership()]): Record<string, RouteResponder> => ({
  'GET organization_memberships': okRows(memberships),
});

const apiKeyRoute = async (row?: Record<string, unknown>): Promise<Record<string, RouteResponder>> => ({
  'GET api_keys': okRows([row ?? await makeApiKeyRow()]),
});

const makeJwtRequest = async (path: string) => {
  const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
  return new Request(`https://api.test${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
};

const makeApiKeyRequest = (path: string) =>
  new Request(`https://api.test${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${API_KEY_TOKEN}` },
  });

const makeObtoolKeyRow = (orgId = ORG_ID) => ({
  id: 'key-id-obtool',
  user_id: USER_ID,
  organization_id: orgId,
  prefix: OBTOOL_PREFIX,
  hash: OBTOOL_HASH,
  name: 'inventoryai-growth',
  tier: 'growth',
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: '2026-01-01T00:00:00Z',
  revoked_at: null,
});

const makeObtoolKeyRequest = (path: string) =>
  new Request(`https://api.test${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${OBTOOL_TOKEN}` },
  });

let jwt: Auth0JwtFixture;

beforeAll(async () => {
  jwt = await createAuth0JwtFixture();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A quota object that refuses every call. */
const brokenDoNamespace = () => ({
  idFromName: vi.fn().mockReturnValue('stub-id'),
  get: vi.fn().mockReturnValue({ fetch: vi.fn().mockRejectedValue(new Error('DO unavailable')) }),
} as unknown as DurableObjectNamespace);

const makeDoNamespace = (statusPayload: unknown) => ({
  idFromName: vi.fn().mockReturnValue('stub-id'),
  get: vi.fn().mockReturnValue({
    fetch: vi.fn().mockResolvedValue(
      new Response(JSON.stringify(statusPayload), { status: 200 }),
    ),
  }),
} as unknown as DurableObjectNamespace);

describe('GET /v1/orgs/:orgId/usage/summary', () => {
  const summaryOpts = (doNamespace = makeDoNamespace({ status: 'uninitialized' })) => ({ ...opts, doNamespace });
  const PATH = `/v1/orgs/${ORG_ID}/usage/summary`;

  it('returns 401 when no auth', async () => {
    const stub = stubSupabase({});
    const req = new Request(`https://api.test${PATH}`, { method: 'GET' });
    const res = await handleUsageSummary(req, ORG_ID, summaryOpts());
    expect(res.status).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });

  it('returns 403 when JWT user is not a member', async () => {
    const stub = stubSupabase(membershipRoute([]));
    const res = await handleUsageSummary(await makeJwtRequest(PATH), ORG_ID, summaryOpts());
    expect(res.status).toBe(403);
    expect(stub.findAll('GET', 'usage_buckets_daily')).toHaveLength(0);
  });

  it('returns usage summary for JWT-authenticated member', async () => {
    const usageBuckets = [
      { organization_id: ORG_ID, bucket_date: '2026-03-01', metric_key: 'requests', total_quantity: 1234, request_count: 100, avg_latency_ms: 45 },
    ];
    const stub = stubSupabase({
      ...membershipRoute(),
      'GET usage_buckets_daily': okRows(usageBuckets),
    });

    const res = await handleUsageSummary(await makeJwtRequest(PATH), ORG_ID, summaryOpts());
    expect(res.status).toBe(200);
    const body = await res.json() as { org_id: string; period_start: string; buckets: { total_quantity: number }[] };
    expect(body.org_id).toBe(ORG_ID);
    expect(body.buckets).toHaveLength(1);
    expect(body.buckets[0].total_quantity).toBe(1234);

    const memberParams = stub.find('GET', 'organization_memberships')!.url.searchParams;
    expect(memberParams.get('user_id')).toBe(`eq.${USER_ID}`);
    expect(memberParams.get('organization_id')).toBe(`eq.${ORG_ID}`);
    expect(memberParams.get('status')).toBe('eq.active');
    expect(memberParams.get('limit')).toBe('1');

    const bucketParams = stub.find('GET', 'usage_buckets_daily')!.url.searchParams;
    expect(bucketParams.get('organization_id')).toBe(`eq.${ORG_ID}`);
    expect(bucketParams.get('bucket_date')).toBe(`gte.${body.period_start}`);
    expect(bucketParams.get('order')).toBe('bucket_date.desc,metric_key.asc');
    expect(bucketParams.get('select')).toContain('total_quantity');
  });

  it('returns usage summary for valid API key', async () => {
    const usageBuckets = [
      { organization_id: ORG_ID, bucket_date: '2026-03-01', metric_key: 'requests', total_quantity: 999, request_count: 50, avg_latency_ms: 30 },
    ];
    const stub = stubSupabase({
      ...(await apiKeyRoute()),
      'GET usage_buckets_daily': okRows(usageBuckets),
    });

    const res = await handleUsageSummary(makeApiKeyRequest(PATH), ORG_ID, summaryOpts());
    expect(res.status).toBe(200);

    const keyParams = stub.find('GET', 'api_keys')!.url.searchParams;
    expect(keyParams.get('prefix')).toBe(`eq.${API_KEY_PREFIX}`);
    expect(keyParams.get('limit')).toBe('1');
    // API keys carry their own org, so no membership lookup is needed.
    expect(stub.findAll('GET', 'organization_memberships')).toHaveLength(0);
  });

  it('returns 403 when API key belongs to different org', async () => {
    const stub = stubSupabase(await apiKeyRoute(await makeApiKeyRow('other-org-id')));
    const res = await handleUsageSummary(makeApiKeyRequest(PATH), ORG_ID, summaryOpts());
    expect(res.status).toBe(403);
    expect(stub.findAll('GET', 'usage_buckets_daily')).toHaveLength(0);
  });

  it('returns 503 when the usage query fails', async () => {
    stubSupabase({
      ...membershipRoute(),
      'GET usage_buckets_daily': httpError(500, 'DB error'),
    });
    const res = await handleUsageSummary(await makeJwtRequest(PATH), ORG_ID, summaryOpts());
    expect(res.status).toBe(503);
  });

  // TS06: a local-time constructor produces the prior month's last day for machines
  // east of UTC, and the wrong boundary silently over-counts a month of usage.
  it('filters usage from the first of the month in UTC regardless of local timezone', async () => {
    const originalTz = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      const stub = stubSupabase({
        ...membershipRoute(),
        'GET usage_buckets_daily': okRows([]),
      });
      await handleUsageSummary(await makeJwtRequest(PATH), ORG_ID, summaryOpts());

      const now = new Date();
      const expected = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
      const filter = stub.find('GET', 'usage_buckets_daily')!.url.searchParams.get('bucket_date');
      expect(filter).toBe(`gte.${expected}`);
      // Day 01 specifically: a local-time constructor would produce 28-31 of the prior month.
      expect(filter).toMatch(/^gte\.\d{4}-\d{2}-01$/);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  describe('ingest', () => {
    const INGEST_STATUS = {
      orgId: ORG_ID,
      planKey: 'growth',
      quotaVersion: 0,
      minuteLimit: 600,
      monthlyLimit: 500000,
      minuteUsed: 3,
      monthlyUsed: 4321,
      minuteWindowExpiresIn: 45000,
    };

    async function readSummary(doNamespace: DurableObjectNamespace) {
      stubSupabase({ ...membershipRoute(), 'GET usage_buckets_daily': okRows([]) });
      const res = await handleUsageSummary(await makeJwtRequest(PATH), ORG_ID, summaryOpts(doNamespace));
      expect(res.status).toBe(200);
      return await res.json() as { buckets: unknown[]; ingest: unknown };
    }

    it('is the count in the object obtool-ingest charges, not the gateway\'s own', async () => {
      const doNamespace = makeDoNamespace(INGEST_STATUS);
      const body = await readSummary(doNamespace);
      expect(body.ingest).toEqual({ monthly_used: 4321, monthly_limit: 500000, plan_key: 'growth' });
      // The literal name observability-toolkit's `orgQuotaObjectName(orgId, 'ingest')` builds.
      expect(vi.mocked(doNamespace.idFromName).mock.calls).toEqual([[`${ORG_ID}:ingest`]]);
    });

    it('keeps a null limit for an unlimited plan', async () => {
      const body = await readSummary(makeDoNamespace({ ...INGEST_STATUS, planKey: 'enterprise', monthlyLimit: null }));
      expect(body.ingest).toEqual({ monthly_used: 4321, monthly_limit: null, plan_key: 'enterprise' });
    });

    it('is zero with no plan for an org that has never sent telemetry', async () => {
      const body = await readSummary(makeDoNamespace({ status: 'uninitialized' }));
      expect(body.ingest).toEqual({ monthly_used: 0, monthly_limit: null, plan_key: null });
    });

    it.each([
      ['the object is unavailable', brokenDoNamespace()],
      ['the namespace is unbound', undefined as unknown as DurableObjectNamespace],
    ])('is null, with the buckets still served, when %s', async (_name, doNamespace) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      stubSupabase({ ...membershipRoute(), 'GET usage_buckets_daily': okRows([]) });
      const res = await handleUsageSummary(await makeJwtRequest(PATH), ORG_ID, { ...opts, doNamespace });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ buckets: [], ingest: null });
      expect(logged).toHaveBeenCalledWith('[usage] ingest usage read failed', expect.any(Error));
      logged.mockRestore();
    });
  });
});

describe('GET /v1/orgs/:orgId/entitlements', () => {
  const PATH = `/v1/orgs/${ORG_ID}/entitlements`;

  it('returns 401 when no auth', async () => {
    const stub = stubSupabase({});
    const req = new Request(`https://api.test${PATH}`, { method: 'GET' });
    const res = await handleOrgEntitlements(req, ORG_ID, opts);
    expect(res.status).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });

  // UA01: the map is the org's plan projection with explicit rows layered on top.
  it('returns the plan projection overlaid with explicit rows for a JWT-authenticated member', async () => {
    const entitlements = [
      { organization_id: ORG_ID, feature_key: 'monthly_units', enabled: true, hard_limit: 250000, soft_limit: null },
      { organization_id: ORG_ID, feature_key: 'alerts', enabled: false, hard_limit: null, soft_limit: null },
    ];
    const stub = stubSupabase({
      ...membershipRoute(),
      ...planRoutes(),
      'GET entitlements': okRows(entitlements),
    });

    const res = await handleOrgEntitlements(await makeJwtRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(200);
    const body = await res.json() as { entitlements: Record<string, boolean | number | null> };
    // From the plan:
    expect(body.entitlements.usage_dashboard).toBe(true);
    expect(body.entitlements.compliance_summary).toBe(true);
    expect(body.entitlements.requests_per_minute).toBe(600);
    // Rows win over the plan for the same key:
    expect(body.entitlements.monthly_units).toBe(250000);
    expect(body.entitlements.alerts).toBe(false);

    expect(stub.find('GET', 'entitlements')!.url.searchParams.get('organization_id')).toBe(`eq.${ORG_ID}`);
    // The router's one read of the org row; the handler reads the plan from it.
    expect(stub.find('GET', 'organizations')!.url.searchParams.get('select')).toBe(ORG_CONTEXT_SELECT);
    expect(stub.find('GET', 'plans')!.url.searchParams.get('key')).toBe('eq.growth');
  });

  it('projects starter when the stored paid plan has no entitled billing status (CR37)', async () => {
    const stub = stubSupabase({
      ...membershipRoute(),
      ...planRoutes('enterprise', 'inactive'),
      'GET entitlements': okRows([]),
    });

    const res = await handleOrgEntitlements(await makeJwtRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(200);
    expect(stub.find('GET', 'plans')!.url.searchParams.get('key')).toBe('eq.starter');
  });

  it('falls back to the explicit rows alone when the plan lookup fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSupabase({
      ...membershipRoute(),
      'GET organizations': okRows([{ id: ORG_ID, current_plan: 'growth', billing_status: 'trialing' }]),
      'GET plans': httpError(500, 'DB error'),
      'GET entitlements': okRows([
        { organization_id: ORG_ID, feature_key: 'api_keys_max', enabled: true, hard_limit: 10, soft_limit: null },
      ]),
    });

    const res = await handleOrgEntitlements(await makeJwtRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entitlements: unknown }).entitlements).toEqual({ api_keys_max: 10 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('plan lookup failed'), 'growth', expect.any(String));
    error.mockRestore();
  });

  it('returns 403 when JWT user is not a member', async () => {
    const stub = stubSupabase(membershipRoute([]));
    const res = await handleOrgEntitlements(await makeJwtRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(403);
    expect(stub.findAll('GET', 'entitlements')).toHaveLength(0);
  });

  it('returns 403 when API key belongs to different org', async () => {
    const stub = stubSupabase(await apiKeyRoute(await makeApiKeyRow('other-org-id')));
    const res = await handleOrgEntitlements(makeApiKeyRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(403);
    expect(stub.findAll('GET', 'entitlements')).toHaveLength(0);
  });

  // UA07 acceptance: before 2026-09-21 this 401'd with "Invalid JWT format", because
  // an obtk_ token failed the API-key regex and fell through to the JWT branch.
  it('authenticates an obtk_ key and returns the plan projection', async () => {
    const stub = stubSupabase({
      'GET api_keys': okRows([makeObtoolKeyRow()]),
      ...planRoutes(),
      'GET entitlements': okRows([]),
    });

    const res = await handleOrgEntitlements(makeObtoolKeyRequest(PATH), ORG_ID, opts);

    expect(res.status).toBe(200);
    const body = await res.json() as { entitlements: Record<string, boolean | number | null> };
    expect(body.entitlements.monthly_units).toBe(500000);
    expect(body.entitlements.compliance_summary).toBe(true);
    // Looked up by digest on the globally unique `hash`, not by the per-org `prefix`.
    const keyParams = stub.find('GET', 'api_keys')!.url.searchParams;
    expect(keyParams.get('hash')).toBe(`eq.${OBTOOL_HASH}`);
    expect(keyParams.get('prefix')).toBeNull();
  });

  it('returns 403 when an obtk_ key belongs to a different org', async () => {
    const stub = stubSupabase({ 'GET api_keys': okRows([makeObtoolKeyRow('other-org-id')]) });
    const res = await handleOrgEntitlements(makeObtoolKeyRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(403);
    expect(stub.findAll('GET', 'entitlements')).toHaveLength(0);
  });

  it('returns 503 when the entitlements query fails', async () => {
    stubSupabase({
      ...membershipRoute(),
      'GET entitlements': httpError(500, 'DB error'),
    });
    const res = await handleOrgEntitlements(await makeJwtRequest(PATH), ORG_ID, opts);
    expect(res.status).toBe(503);
  });
});

describe('GET /v1/orgs/:orgId/quota/status', () => {
  const PATH = `/v1/orgs/${ORG_ID}/quota/status`;

  const makeQuotaOpts = (doOverride?: DurableObjectNamespace) => ({
    ...opts,
    doNamespace: doOverride ?? {} as DurableObjectNamespace,
  });

  it('returns 401 when no auth', async () => {
    const stub = stubSupabase({});
    const req = new Request(`https://api.test${PATH}`, { method: 'GET' });
    const res = await handleQuotaStatus(req, ORG_ID, makeQuotaOpts());
    expect(res.status).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });

  it('returns 403 when JWT user is not a member', async () => {
    stubSupabase(membershipRoute([]));
    const res = await handleQuotaStatus(await makeJwtRequest(PATH), ORG_ID, makeQuotaOpts());
    expect(res.status).toBe(403);
  });

  it('returns quota status for JWT-authenticated member', async () => {
    const stub = stubSupabase(membershipRoute());
    const quotaPayload = {
      orgId: ORG_ID,
      planKey: 'growth',
      quotaVersion: 2,
      minuteLimit: 60,
      monthlyLimit: 500000,
      minuteUsed: 5,
      monthlyUsed: 12345,
      minuteWindowExpiresIn: 45000,
    };
    const res = await handleQuotaStatus(
      await makeJwtRequest(PATH), ORG_ID, makeQuotaOpts(makeDoNamespace(quotaPayload)),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as {
      org_id: string;
      minuteLimit: number;
      minuteUsed: number;
      monthlyLimit: number | null;
      monthlyUsed: number;
      minuteWindowExpiresIn: number;
    };
    expect(body.org_id).toBe(ORG_ID);
    expect(body.minuteLimit).toBe(60);
    expect(body.minuteUsed).toBe(5);
    expect(body.monthlyLimit).toBe(500000);
    expect(body.monthlyUsed).toBe(12345);
    expect(body.minuteWindowExpiresIn).toBe(45000);
    // Quota lives in the DO, so the only database round-trips are the router's: resolving
    // the JWT subject to users.id, the membership check and the org row. The handler adds none.
    expect(stub.requests).toHaveLength(3);
  });

  it('returns uninitialized status when DO is unavailable', async () => {
    stubSupabase(membershipRoute());
    const throwingDo = {
      idFromName: vi.fn().mockReturnValue('stub-id'),
      get: vi.fn().mockReturnValue({
        fetch: vi.fn().mockRejectedValue(new Error('DO unavailable')),
      }),
    } as unknown as DurableObjectNamespace;
    const res = await handleQuotaStatus(
      await makeJwtRequest(PATH), ORG_ID, makeQuotaOpts(throwingDo),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string };
    expect(body.status).toBe('uninitialized');
  });

  it('returns quota status with null monthlyLimit for unlimited plan', async () => {
    stubSupabase(membershipRoute());
    const quotaPayload = {
      orgId: ORG_ID,
      planKey: 'enterprise',
      quotaVersion: 1,
      minuteLimit: 120,
      monthlyLimit: null,
      minuteUsed: 0,
      monthlyUsed: 0,
      minuteWindowExpiresIn: 60000,
    };
    const res = await handleQuotaStatus(
      await makeJwtRequest(PATH), ORG_ID, makeQuotaOpts(makeDoNamespace(quotaPayload)),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { monthlyLimit: number | null; minuteLimit: number };
    expect(body.monthlyLimit).toBeNull();
    expect(body.minuteLimit).toBe(120);
  });
});
