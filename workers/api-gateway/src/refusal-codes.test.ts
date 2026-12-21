/**
 * Every non-2xx this Worker's routes can produce carries a `code` (observability-toolkit
 * docs/reliability/error-and-limit-handling.md step 6, "Done when"). Each case below drives
 * one row of the README's "Refusal codes" table through the real router, `worker.fetch`,
 * with Supabase, Auth0, Stripe and the quota object stubbed underneath, and checks the
 * status and the code. The last test checks that every code in `GATEWAY_ERROR_CODE` is
 * driven by at least one case, so a new code cannot ship without a route test.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import worker from './index';
import type { Env } from './index';
import { GATEWAY_ERROR_CODE, type GatewayErrorCode } from './error-codes';
import { createAuth0JwtFixture, TEST_AUTH0_OPTS, TEST_AUTH0_DOMAIN, type Auth0JwtFixture } from '../../lib/test-helpers/auth0-jwt-stub';
import { generateApiKey, hashApiKeySecret } from '../../lib/api-keys';
import { IDENTITY_RATE_LIMIT_MAX, ORG_RATE_LIMIT_MAX, resetIdentityRateLimit, resetOrgRateLimit } from './lib/rate-limit';
import { DEPENDENCY_RETRY_AFTER_SECONDS } from './lib/coded-errors';
import { resetAdminViewAudit } from './lib/admin-view-audit';
import { resetJwksCache } from '../../lib/auth';
import * as meRoutes from './routes/me';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const TEAM = '44444444-4444-4444-8444-444444444444';
const SUB = 'auth0|ada';
const HMAC = 'hmac-secret-at-least-32-chars-long!';
const LOG_TOKEN = 'log-stream-token';
const PROVISION_TOKEN = 'provision-action-token';
const PROVISION_BODY = JSON.stringify({ auth0_id: SUB, email: 'ada@acme.test', email_verified: true, connection_strategy: 'auth0', name: null, nickname: null, picture: null });
const SUPABASE_URL = 'https://test.supabase.co';
const USERINFO = `${TEST_AUTH0_DOMAIN}/userinfo`;
const STRIPE_HOST = 'api.stripe.com';

const rows = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const fail = (status = 503): Response => new Response('stubbed failure', { status });

/** A stubbed answer: a canned response, or one built per call (`call` counts from 1 per key). */
type Reply = Response | ((url: URL, call: number) => Response | Promise<Response>);

const USER_ROW = { id: USER, auth0_id: SUB, email: 'ada@acme.test', name: null, created_at: '2026-01-01T00:00:00Z', default_organization_id: ORG };
const ORG_ROW = { id: ORG, name: 'Acme', slug: 'acme', billing_status: 'active', current_plan: 'growth', quota_version: 1, stripe_customer_id: null };
const memberRow = (role = 'owner', organization_id = ORG) => ({ organization_id, user_id: USER, role, status: 'active' });

/**
 * Every lookup a passing request makes, answered as a member and owner of ORG. The
 * membership pre-check (`select=user_id`) and the handlers' own membership reads differ
 * only in their `select`, so each case can fail one without the other.
 */
const DEFAULTS: Record<string, Reply> = {
  'GET users': rows([USER_ROW]),
  'GET organization_memberships': (url) =>
    url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : rows([memberRow()]),
  'GET organizations': rows([ORG_ROW]),
  'GET entitlements': rows([]),
  'GET usage_buckets_daily': rows([]),
  'GET plans': rows([]),
  'POST audit_log': rows([], 201),
  'POST usage_events': rows([], 201),
};

let unexpected: string[] = [];

/** A fetch that answers Supabase by `"<METHOD> <table>"`, anything else by `"<METHOD> <host><path>"`. */
function backend(overrides: Record<string, Reply> = {}): typeof fetch {
  const calls = new Map<string, number>();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = ((init?.method ?? (input instanceof Request ? input.method : 'GET'))).toUpperCase();
    const key = url.pathname.startsWith('/rest/v1/')
      ? `${method} ${url.pathname.slice('/rest/v1/'.length)}`
      : `${method} ${url.host}${url.pathname}`;
    const call = (calls.get(key) ?? 0) + 1;
    calls.set(key, call);
    const reply = key in overrides ? overrides[key] : DEFAULTS[key];
    if (!reply) {
      unexpected.push(key);
      return new Response(`no stub for ${key}`, { status: 501 });
    }
    return typeof reply === 'function' ? reply(url, call) : reply.clone();
  }) as typeof fetch;
}

/** KV over a Map, honouring the `json` read the rate limiters use. */
function mapKv(seed: Record<string, unknown> = {}): KVNamespace {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    get: async (key: string, type?: string) => {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    put: async (key: string, value: string) => void store.set(key, value),
  } as unknown as KVNamespace;
}

/** A quota object answering every reservation with `status` and `body`. */
function quotaDo(status = 200, body: Record<string, unknown> = { allowed: true, remainingMinute: 1000, remainingMonthly: null }): DurableObjectNamespace {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => rows(body, status) }),
  } as unknown as DurableObjectNamespace;
}

const MINUTE_LIMITED = { allowed: false, reason: 'minute_limit', remainingMinute: 0, remainingMonthly: 10, minuteLimit: 60, monthlyLimit: 10000, minuteWindowResetsIn: 30 };

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    AUTH0_DOMAIN: TEST_AUTH0_DOMAIN,
    AUTH0_AUDIENCE: TEST_AUTH0_OPTS.auth0Audience,
    API_KEY_HMAC_SECRET: HMAC,
    QUOTA_DO: quotaDo(),
    STRIPE_SECRET_KEY: 'sk_test_placeholder',
    RATE_LIMIT_KV: mapKv(),
    AUTH0_LOG_STREAM_TOKEN: LOG_TOKEN,
    PROVISION_ACTION_TOKEN: PROVISION_TOKEN,
    ...overrides,
  };
}

let jwt: Auth0JwtFixture;
let userToken: string;
let noSubToken: string;
/** An `int_live_` key whose row belongs to ORG, and one whose row belongs to OTHER_ORG. */
let orgKey: { token: string; row: Record<string, unknown> };
let otherOrgKey: { token: string; row: Record<string, unknown> };

async function apiKey(organization_id: string) {
  const { token, prefix, secret } = generateApiKey();
  const hash = await hashApiKeySecret(secret, HMAC);
  return { token, row: { id: 'key-1', user_id: USER, organization_id, prefix, hash, revoked_at: null, status: 'active', expires_at: null } };
}

beforeAll(async () => {
  jwt = await createAuth0JwtFixture();
  userToken = await jwt.sign({ sub: SUB });
  noSubToken = await jwt.sign({});
  orgKey = await apiKey(ORG);
  otherOrgKey = await apiKey(OTHER_ORG);
});

beforeEach(() => {
  unexpected = [];
  // A `jwksDown` case leaves a failed key set fetch behind, and `verifyJwt` does not fetch
  // again for some seconds after one: without this, every later case would answer 503.
  resetJwksCache();
  resetIdentityRateLimit();
  resetOrgRateLimit();
  resetAdminViewAudit();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Case {
  name: string;
  status: number;
  code: GatewayErrorCode;
  method?: string;
  path: string;
  /** Bearer token; a function so it can read fixtures built in `beforeAll`. */
  token?: () => string;
  body?: string;
  db?: () => Record<string, Reply>;
  env?: () => Partial<Env>;
  /** Serve no key set: the JWKS URL fails and the cache is emptied first. */
  jwksDown?: boolean;
  /** Runs before the request, for a case that needs a spy (an exception no stub can cause). */
  setup?: () => void;
  /**
   * The `Retry-After` this case answers with, where its code alone does not say (`RETRY_AFTER_BY_CODE`): a window's
   * seconds left, or none for an unhealthy `/health` whose cause is a setting. `null` is "no header".
   */
  retryAfter?: string | null;
}

/** How long before the seeded rate-limit windows end, so `Retry-After` is known: Date is frozen in that test. */
const WINDOW_LEFT_MS = 30_000;
const WINDOW_LEFT_SECONDS = '30';
/** The fixed wait every "dependency down" 503 asks for. */
const DEPENDENCY_RETRY_AFTER = '10';

/**
 * The `Retry-After` each code is answered with (observability-toolkit docs/reliability/error-and-limit-handling.md
 * § 3, step 6 item 4): the fixed wait on a dependency that is down, and none on any other code, every "refused us",
 * "not configured" and final refusal among them. A case's own `retryAfter` wins.
 */
const RETRY_AFTER_BY_CODE: Partial<Record<GatewayErrorCode, string>> = {
  [GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE]: DEPENDENCY_RETRY_AFTER,
  [GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE]: DEPENDENCY_RETRY_AFTER,
  [GATEWAY_ERROR_CODE.STRIPE_UNAVAILABLE]: DEPENDENCY_RETRY_AFTER,
  [GATEWAY_ERROR_CODE.KEY_REVOCATION_FAILED]: DEPENDENCY_RETRY_AFTER,
};

const bearer = () => userToken;
const orgPath = (sub: string) => `/v1/orgs/${ORG}${sub}`;
const keyRow = (key: () => { row: Record<string, unknown> }) => () => ({ 'GET api_keys': rows([key().row]) });
/** The pre-check reads the user once, then the handler reads it again: fail only the second. */
const userGoneAfterPreCheck: Reply = (_url, call) => (call === 1 ? rows([USER_ROW]) : rows([]));
const role = (r: string): Reply => (url) =>
  url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : rows([memberRow(r)]);
const orgRow = (extra: Record<string, unknown>) => rows([{ ...ORG_ROW, ...extra }]);
const teamJoin = (userinfo: Reply, extra: Record<string, Reply> = {}) => () => ({ [`GET ${USERINFO}`]: userinfo, ...extra });
const verified = (email = 'ada@acme.test') => rows({ email, email_verified: true });
/** Stripe answering 500 `api_error`, told not to retry so the SDK gives up at once. */
const stripeDown = (): Reply => () => new Response(JSON.stringify({ error: { type: 'api_error', message: 'stubbed' } }), {
  status: 500,
  headers: { 'content-type': 'application/json', 'stripe-should-retry': 'false' },
});

const CASES: Case[] = [
  // Router
  { name: 'unknown path', status: 404, code: GATEWAY_ERROR_CODE.ROUTE_NOT_FOUND, path: '/nope' },
  { name: 'unknown admin org sub-path', status: 404, code: GATEWAY_ERROR_CODE.ROUTE_NOT_FOUND, path: `/v1/admin/orgs/${ORG}/nope`, token: bearer },
  { name: 'unknown org sub-path', status: 404, code: GATEWAY_ERROR_CODE.ROUTE_NOT_FOUND, path: orgPath('/nope'), token: bearer },

  // /health
  // An unbound QUOTA_DO is a missing setting: no Retry-After, even with the database down too.
  {
    name: 'health: database and quota binding unhealthy', status: 503, code: GATEWAY_ERROR_CODE.UNHEALTHY, path: '/health',
    db: () => ({ 'GET organizations': fail(500) }), env: () => ({ QUOTA_DO: undefined as unknown as DurableObjectNamespace }), retryAfter: null,
  },
  { name: 'health: database down', status: 503, code: GATEWAY_ERROR_CODE.UNHEALTHY, path: '/health', db: () => ({ 'GET organizations': fail(500) }), retryAfter: DEPENDENCY_RETRY_AFTER },
  { name: 'health: database refuses our key', status: 503, code: GATEWAY_ERROR_CODE.UNHEALTHY, path: '/health', db: () => ({ 'GET organizations': fail(401) }), retryAfter: null },
  {
    name: 'health: SUPABASE_SERVICE_ROLE_KEY unset', status: 503, code: GATEWAY_ERROR_CODE.UNHEALTHY, path: '/health',
    db: () => ({ 'GET organizations': fail(401) }), env: () => ({ SUPABASE_SERVICE_ROLE_KEY: '' }), retryAfter: null,
  },

  // /v1/orgs/:id pre-check (preVerifyToken), edge rate limit and quota
  { name: 'org route: no bearer token', status: 401, code: GATEWAY_ERROR_CODE.AUTH_MISSING, path: orgPath('/dashboard') },
  { name: 'org route: malformed JWT', status: 401, code: GATEWAY_ERROR_CODE.TOKEN_INVALID, path: orgPath('/dashboard'), token: () => 'not-a-jwt' },
  { name: 'org route: JWT without sub', status: 401, code: GATEWAY_ERROR_CODE.TOKEN_INVALID, path: orgPath('/dashboard'), token: () => noSubToken },
  // No key set can be fetched and none is cached: the token was never judged, so 503, not 401.
  { name: 'org route: JWKS unreachable', status: 503, code: GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE, path: orgPath('/dashboard'), token: bearer, jwksDown: true },
  {
    name: 'org route: AUTH0_AUDIENCE unset', status: 503, code: GATEWAY_ERROR_CODE.TOKEN_VERIFICATION_UNCONFIGURED, path: orgPath('/dashboard'), token: bearer,
    env: () => ({ AUTH0_AUDIENCE: undefined }),
  },
  // An unbound AUTH0_DOMAIN gives the key no JWKS URL: no token can verify, so "not configured", not a 401.
  {
    name: 'org route: AUTH0_DOMAIN unset', status: 503, code: GATEWAY_ERROR_CODE.TOKEN_VERIFICATION_UNCONFIGURED, path: orgPath('/dashboard'), token: bearer,
    env: () => ({ AUTH0_DOMAIN: '' }),
  },
  {
    name: 'org route: API key with API_KEY_HMAC_SECRET unset', status: 503, code: GATEWAY_ERROR_CODE.API_KEY_AUTH_UNCONFIGURED, path: orgPath('/dashboard'),
    token: () => orgKey.token, env: () => ({ API_KEY_HMAC_SECRET: undefined }),
  },
  { name: 'org route: api_keys read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/dashboard'), token: () => orgKey.token, db: () => ({ 'GET api_keys': fail() }) },
  // Supabase refusing the service-role key (401 or 403) is "refused us", not down.
  { name: 'org route: api_keys read refused', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_REFUSED, path: orgPath('/dashboard'), token: () => orgKey.token, db: () => ({ 'GET api_keys': fail(401) }) },
  { name: 'org route: users read refused', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_REFUSED, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET users': fail(403) }) },
  { name: 'dashboard: organization read refused', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_REFUSED, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET organizations': fail(401) }) },
  { name: 'org route: unknown API key', status: 401, code: GATEWAY_ERROR_CODE.API_KEY_INVALID, path: orgPath('/dashboard'), token: () => orgKey.token, db: () => ({ 'GET api_keys': rows([]) }) },
  { name: 'org route: API key of another org', status: 403, code: GATEWAY_ERROR_CODE.API_KEY_WRONG_ORG, path: orgPath('/dashboard'), token: () => otherOrgKey.token, db: keyRow(() => otherOrgKey) },
  { name: 'org route: no users row', status: 404, code: GATEWAY_ERROR_CODE.USER_NOT_FOUND, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET users': rows([]) }) },
  { name: 'org route: users read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET users': fail() }) },
  { name: 'org route: not a member', status: 403, code: GATEWAY_ERROR_CODE.NOT_ORG_MEMBER, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET organization_memberships': rows([]) }) },
  { name: 'org route: membership read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET organization_memberships': fail() }) },
  {
    name: 'org route: edge rate limit', status: 429, code: GATEWAY_ERROR_CODE.ORG_RATE_LIMITED, path: orgPath('/dashboard'), token: bearer,
    env: () => ({ RATE_LIMIT_KV: mapKv({ [`gw_org_rl:${ORG}`]: { count: ORG_RATE_LIMIT_MAX, resetAt: Date.now() + WINDOW_LEFT_MS } }) }),
    retryAfter: WINDOW_LEFT_SECONDS,
  },
  { name: 'org route: plan quota spent', status: 429, code: GATEWAY_ERROR_CODE.ORG_QUOTA_EXCEEDED, path: orgPath('/dashboard'), token: bearer, env: () => ({ QUOTA_DO: quotaDo(429, MINUTE_LIMITED) }) },

  // GET /v1/orgs/:id/dashboard and /billing-status
  { name: 'dashboard: users re-read finds no row', status: 404, code: GATEWAY_ERROR_CODE.USER_NOT_FOUND, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET users': userGoneAfterPreCheck }) },
  {
    name: 'dashboard: users re-read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/dashboard'), token: bearer,
    db: () => ({ 'GET users': (_url, call) => (call === 1 ? rows([USER_ROW]) : fail()) }),
  },
  {
    name: 'dashboard: handler membership read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/dashboard'), token: bearer,
    db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : fail()) }),
  },
  { name: 'dashboard: membership is for another org', status: 403, code: GATEWAY_ERROR_CODE.NOT_ORG_MEMBER, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id'
    ? rows([{ user_id: USER }])
    // The handler's read filters on organization_id, as PostgREST would: the other org's row never matches.
    : rows([memberRow('owner', OTHER_ORG)].filter((m) => url.searchParams.get('organization_id') === `eq.${m.organization_id}`))) }) },
  { name: 'dashboard: no organization row', status: 404, code: GATEWAY_ERROR_CODE.ORG_NOT_FOUND, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET organizations': rows([]) }) },
  // A failed read is a dependency outage (503); only an answered read with no row is a 404.
  { name: 'dashboard: organization read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/dashboard'), token: bearer, db: () => ({ 'GET organizations': fail() }) },
  { name: 'billing-status: organization read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/billing-status'), token: bearer, db: () => ({ 'GET organizations': fail() }) },
  { name: 'billing-status: no organization row', status: 404, code: GATEWAY_ERROR_CODE.ORG_NOT_FOUND, path: orgPath('/billing-status'), token: bearer, db: () => ({ 'GET organizations': rows([]) }) },

  // GET /v1/orgs/:id/usage/summary, /entitlements
  { name: 'usage/summary: buckets read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/usage/summary'), token: bearer, db: () => ({ 'GET usage_buckets_daily': fail() }) },
  { name: 'entitlements: entitlements read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/entitlements'), token: bearer, db: () => ({ 'GET entitlements': fail() }) },
  {
    name: 'usage/summary: handler membership read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/usage/summary'), token: bearer,
    db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : fail()) }),
  },
  {
    name: 'usage/summary: handler membership read finds none', status: 403, code: GATEWAY_ERROR_CODE.NOT_ORG_MEMBER, path: orgPath('/usage/summary'), token: bearer,
    db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : rows([])) }),
  },
  { name: 'usage/summary: users re-read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: orgPath('/usage/summary'), token: bearer, db: () => ({ 'GET users': (_url, call) => (call === 1 ? rows([USER_ROW]) : fail()) }) },

  // POST /v1/orgs/:id/billing-portal
  { name: 'billing-portal: API key', status: 403, code: GATEWAY_ERROR_CODE.USER_SESSION_REQUIRED, method: 'POST', path: orgPath('/billing-portal'), token: () => orgKey.token, db: keyRow(() => orgKey) },
  { name: 'billing-portal: viewer role', status: 403, code: GATEWAY_ERROR_CODE.ROLE_INSUFFICIENT, method: 'POST', path: orgPath('/billing-portal'), token: bearer, db: () => ({ 'GET organization_memberships': role('viewer') }) },
  { name: 'billing-portal: organization read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/billing-portal'), token: bearer, db: () => ({ 'GET organizations': fail() }) },
  { name: 'billing-portal: no organization row', status: 404, code: GATEWAY_ERROR_CODE.ORG_NOT_FOUND, method: 'POST', path: orgPath('/billing-portal'), token: bearer, db: () => ({ 'GET organizations': rows([]) }) },
  { name: 'billing-portal: no Stripe customer', status: 404, code: GATEWAY_ERROR_CODE.BILLING_ACCOUNT_MISSING, method: 'POST', path: orgPath('/billing-portal'), token: bearer },
  { name: 'billing-portal: malformed customer id', status: 500, code: GATEWAY_ERROR_CODE.BILLING_ACCOUNT_INVALID, method: 'POST', path: orgPath('/billing-portal'), token: bearer, db: () => ({ 'GET organizations': orgRow({ stripe_customer_id: 'not-a-customer' }) }) },
  {
    name: 'billing-portal: STRIPE_SECRET_KEY unset', status: 503, code: GATEWAY_ERROR_CODE.STRIPE_UNCONFIGURED, method: 'POST', path: orgPath('/billing-portal'), token: bearer,
    db: () => ({ 'GET organizations': orgRow({ stripe_customer_id: 'cus_ABC123' }) }), env: () => ({ STRIPE_SECRET_KEY: '' }),
  },
  {
    name: 'checkout-session: STRIPE_SECRET_KEY unset', status: 503, code: GATEWAY_ERROR_CODE.STRIPE_UNCONFIGURED, method: 'POST', path: orgPath('/checkout-session'), token: bearer,
    body: JSON.stringify({ plan: 'growth' }), env: () => ({ STRIPE_SECRET_KEY: '' }),
  },
  // Every route but /health reads the database: an unbound URL or key is "not configured".
  { name: 'any route: SUPABASE_URL unset', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNCONFIGURED, path: '/v1/me', token: bearer, env: () => ({ SUPABASE_URL: '' }) },
  { name: 'any route: SUPABASE_SERVICE_ROLE_KEY unset', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNCONFIGURED, path: orgPath('/dashboard'), token: bearer, env: () => ({ SUPABASE_SERVICE_ROLE_KEY: '' }) },
  {
    name: 'billing-portal: Stripe refuses our key', status: 503, code: GATEWAY_ERROR_CODE.STRIPE_REFUSED, method: 'POST', path: orgPath('/billing-portal'), token: bearer,
    db: () => ({
      'GET organizations': orgRow({ stripe_customer_id: 'cus_ABC123' }),
      [`POST ${STRIPE_HOST}/v1/billing_portal/sessions`]: rows({ error: { type: 'invalid_request_error', message: 'stubbed' } }, 401),
    }),
  },
  {
    name: 'billing-portal: Stripe down', status: 503, code: GATEWAY_ERROR_CODE.STRIPE_UNAVAILABLE, method: 'POST', path: orgPath('/billing-portal'), token: bearer,
    db: () => ({
      'GET organizations': orgRow({ stripe_customer_id: 'cus_ABC123' }),
      [`POST ${STRIPE_HOST}/v1/billing_portal/sessions`]: stripeDown(),
    }),
  },
  {
    name: 'billing-portal: Stripe refuses the request this Worker built', status: 500, code: GATEWAY_ERROR_CODE.STRIPE_FAILED, method: 'POST', path: orgPath('/billing-portal'), token: bearer,
    db: () => ({
      'GET organizations': orgRow({ stripe_customer_id: 'cus_ABC123' }),
      [`POST ${STRIPE_HOST}/v1/billing_portal/sessions`]: rows({ error: { type: 'invalid_request_error', message: 'stubbed' } }, 400),
    }),
  },

  // POST /v1/orgs/:id/checkout-session
  { name: 'checkout: no plan', status: 400, code: GATEWAY_ERROR_CODE.PLAN_INVALID, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{}' },
  { name: 'checkout: unknown plan', status: 400, code: GATEWAY_ERROR_CODE.PLAN_INVALID, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"platinum"}' },
  {
    name: 'checkout: already billed', status: 409, code: GATEWAY_ERROR_CODE.BILLING_ACCOUNT_EXISTS, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}',
    db: () => ({ 'GET organizations': orgRow({ stripe_customer_id: 'cus_ABC123' }) }),
  },
  { name: 'checkout: organization read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}', db: () => ({ 'GET organizations': fail() }) },
  { name: 'checkout: no organization row', status: 404, code: GATEWAY_ERROR_CODE.ORG_NOT_FOUND, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}', db: () => ({ 'GET organizations': rows([]) }) },
  { name: 'checkout: plans read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}', db: () => ({ 'GET plans': fail() }) },
  { name: 'checkout: plan not in catalogue', status: 400, code: GATEWAY_ERROR_CODE.PLAN_INVALID, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}' },
  {
    name: 'checkout: contract-billed plan', status: 400, code: GATEWAY_ERROR_CODE.PLAN_NOT_SELF_SERVE, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}',
    db: () => ({ 'GET plans': rows([{ key: 'growth', stripe_price_id: null }]) }),
  },
  {
    name: 'checkout: Stripe refuses the request this Worker built', status: 500, code: GATEWAY_ERROR_CODE.STRIPE_FAILED, method: 'POST', path: orgPath('/checkout-session'), token: bearer, body: '{"plan":"growth"}',
    db: () => ({
      'GET plans': rows([{ key: 'growth', stripe_price_id: 'price_123' }]),
      [`POST ${STRIPE_HOST}/v1/customers`]: rows({ error: { type: 'invalid_request_error', message: 'stubbed' } }, 400),
    }),
  },

  // POST /v1/orgs/:id/api-keys and /api-keys/:keyId/revoke
  { name: 'create key: no users row', status: 404, code: GATEWAY_ERROR_CODE.USER_NOT_FOUND, method: 'POST', path: orgPath('/api-keys'), token: bearer, db: () => ({ 'GET users': userGoneAfterPreCheck }) },
  {
    name: 'create key: users re-read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/api-keys'), token: bearer,
    db: () => ({ 'GET users': (_url, call) => (call === 1 ? rows([USER_ROW]) : fail()) }),
  },
  {
    name: 'create key: handler membership read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/api-keys'), token: bearer,
    db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : fail()) }),
  },
  { name: 'create key: viewer role', status: 403, code: GATEWAY_ERROR_CODE.ROLE_INSUFFICIENT, method: 'POST', path: orgPath('/api-keys'), token: bearer, db: () => ({ 'GET organization_memberships': role('viewer') }) },
  {
    name: 'create key: handler membership read finds none', status: 403, code: GATEWAY_ERROR_CODE.NOT_ORG_MEMBER, method: 'POST', path: orgPath('/api-keys'), token: bearer,
    db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : rows([])) }),
  },
  { name: 'create key: body not JSON', status: 400, code: GATEWAY_ERROR_CODE.BODY_NOT_JSON, method: 'POST', path: orgPath('/api-keys'), token: bearer, body: '{' },
  { name: 'create key: invalid fields', status: 422, code: GATEWAY_ERROR_CODE.REQUEST_INVALID, method: 'POST', path: orgPath('/api-keys'), token: bearer, body: '{"name":""}' },
  { name: 'create key: API_KEY_HMAC_SECRET unset', status: 503, code: GATEWAY_ERROR_CODE.API_KEY_AUTH_UNCONFIGURED, method: 'POST', path: orgPath('/api-keys'), token: bearer, env: () => ({ API_KEY_HMAC_SECRET: undefined }) },
  { name: 'create key: insert fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/api-keys'), token: bearer, db: () => ({ 'POST api_keys': fail() }) },
  { name: 'revoke key: api_keys read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer, db: () => ({ 'GET api_keys': fail() }) },
  { name: 'revoke key: no users row', status: 404, code: GATEWAY_ERROR_CODE.USER_NOT_FOUND, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer, db: () => ({ 'GET users': userGoneAfterPreCheck }) },
  {
    name: 'revoke key: users re-read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer,
    db: () => ({ 'GET users': (_url, call) => (call === 1 ? rows([USER_ROW]) : fail()) }),
  },
  {
    name: 'revoke key: handler membership read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer,
    db: () => ({ 'GET organization_memberships': (url) => (url.searchParams.get('select') === 'user_id' ? rows([{ user_id: USER }]) : fail()) }),
  },
  { name: 'revoke key: no such key', status: 404, code: GATEWAY_ERROR_CODE.API_KEY_NOT_FOUND, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer, db: () => ({ 'GET api_keys': rows([]) }) },
  {
    name: 'revoke key: edge function fails', status: 503, code: GATEWAY_ERROR_CODE.KEY_REVOCATION_FAILED, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer,
    db: () => ({ 'GET api_keys': rows([orgKey.row]), [`POST test.supabase.co/functions/v1/api-keys-revoke`]: fail(500) }),
  },
  {
    name: 'revoke key: edge function refuses our service key', status: 503, code: GATEWAY_ERROR_CODE.KEY_REVOCATION_REFUSED, method: 'POST', path: orgPath('/api-keys/key-1/revoke'), token: bearer,
    db: () => ({ 'GET api_keys': rows([orgKey.row]), [`POST test.supabase.co/functions/v1/api-keys-revoke`]: rows({ error: 'Unauthorized' }, 401) }),
  },

  // GET /v1/me
  {
    name: 'me: identity rate limit', status: 429, code: GATEWAY_ERROR_CODE.IDENTITY_RATE_LIMITED, path: '/v1/me', token: bearer,
    env: () => ({ RATE_LIMIT_KV: mapKv({ [`gw_id_rl:${SUB}`]: { count: IDENTITY_RATE_LIMIT_MAX, resetAt: Date.now() + WINDOW_LEFT_MS } }) }),
    retryAfter: WINDOW_LEFT_SECONDS,
  },
  { name: 'me: no bearer token', status: 401, code: GATEWAY_ERROR_CODE.AUTH_MISSING, path: '/v1/me' },
  { name: 'me: users read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/me', token: bearer, db: () => ({ 'GET users': fail() }) },
  { name: 'me: no users row', status: 404, code: GATEWAY_ERROR_CODE.USER_NOT_FOUND, path: '/v1/me', token: bearer, db: () => ({ 'GET users': rows([]) }) },
  { name: 'me: org plan read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/me', token: bearer, db: () => ({ 'GET organizations': fail() }) },

  // GET and POST /v1/me/team
  { name: 'team: users read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/me/team', token: bearer, db: () => ({ 'GET users': fail() }) },
  { name: 'team: team lookup fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/me/team', token: bearer, db: () => ({ 'GET organizations': fail() }) },
  {
    name: 'team: membership lookup fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/me/team', token: bearer,
    db: () => ({ 'GET organizations': rows([{ id: TEAM, name: 'Acme' }]), 'GET organization_memberships': fail() }),
  },
  {
    name: 'join team: Auth0 unreachable', status: 503, code: GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE, method: 'POST', path: '/v1/me/team', token: bearer,
    db: teamJoin(() => { throw new TypeError('network down'); }),
  },
  { name: 'join team: Auth0 answers 500', status: 503, code: GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(fail(500)) },
  { name: 'join team: Auth0 answers 200 with a body that is not JSON', status: 503, code: GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(new Response('<html>', { status: 200 })) },
  { name: 'join team: Auth0 refuses the token', status: 401, code: GATEWAY_ERROR_CODE.USERINFO_REFUSED, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(fail(401)) },
  { name: 'join team: email unverified', status: 403, code: GATEWAY_ERROR_CODE.EMAIL_UNVERIFIED, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(rows({ email: 'ada@acme.test', email_verified: false })) },
  { name: 'join team: address without domain', status: 403, code: GATEWAY_ERROR_CODE.TEAM_DOMAIN_INELIGIBLE, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(verified('ada')) },
  { name: 'join team: open mail provider', status: 403, code: GATEWAY_ERROR_CODE.TEAM_DOMAIN_INELIGIBLE, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(verified('ada@gmail.com')) },
  { name: 'join team: no team for the domain', status: 404, code: GATEWAY_ERROR_CODE.TEAM_NOT_FOUND, method: 'POST', path: '/v1/me/team', token: bearer, db: teamJoin(verified(), { 'GET organizations': rows([]) }) },
  {
    name: 'join team: insert fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/v1/me/team', token: bearer,
    db: teamJoin(verified(), { 'GET organizations': rows([{ id: TEAM, name: 'Acme' }]), 'POST organization_memberships': fail() }),
  },
  {
    name: 'join team: suspended membership', status: 409, code: GATEWAY_ERROR_CODE.TEAM_MEMBERSHIP_INACTIVE, method: 'POST', path: '/v1/me/team', token: bearer,
    db: teamJoin(verified(), {
      'GET organizations': rows([{ id: TEAM, name: 'Acme' }]),
      'POST organization_memberships': rows([], 201),
      'GET organization_memberships': rows([{ role: 'member', status: 'suspended' }]),
    }),
  },

  // GET /v1/orgs, POST /bootstrap
  { name: 'list orgs: memberships read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/orgs', token: bearer, db: () => ({ 'GET organization_memberships': fail() }) },
  { name: 'list orgs: organizations read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/orgs', token: bearer, db: () => ({ 'GET organizations': fail() }) },
  { name: 'list orgs: users read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/orgs', token: bearer, db: () => ({ 'GET users': fail() }) },
  { name: 'bootstrap: no memberships', status: 404, code: GATEWAY_ERROR_CODE.NO_ORG_MEMBERSHIP, method: 'POST', path: '/bootstrap', token: bearer, db: () => ({ 'GET organization_memberships': rows([]) }) },
  { name: 'bootstrap: memberships read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/bootstrap', token: bearer, db: () => ({ 'GET organization_memberships': fail() }) },
  { name: 'bootstrap: organizations read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/bootstrap', token: bearer, db: () => ({ 'GET organizations': fail() }) },
  { name: 'bootstrap: memberships without org rows', status: 404, code: GATEWAY_ERROR_CODE.ORG_DATA_MISSING, method: 'POST', path: '/bootstrap', token: bearer, db: () => ({ 'GET organizations': rows([]) }) },
  { name: 'bootstrap: entitlements read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/bootstrap', token: bearer, db: () => ({ 'GET entitlements': fail() }) },

  // /v1/admin/*
  { name: 'admin: API key', status: 403, code: GATEWAY_ERROR_CODE.USER_SESSION_REQUIRED, path: '/v1/admin/orgs', token: () => orgKey.token },
  { name: 'admin: not staff', status: 403, code: GATEWAY_ERROR_CODE.STAFF_ONLY, path: '/v1/admin/orgs', token: bearer },
  { name: 'admin: directory read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: '/v1/admin/orgs', token: bearer, db: () => ({ 'GET organizations': fail() }), env: () => ({ STAFF_USER_IDS: JSON.stringify([USER]) }) },
  { name: 'admin: no such org', status: 404, code: GATEWAY_ERROR_CODE.ORG_NOT_FOUND, path: `/v1/admin/orgs/${ORG}/billing-status`, token: bearer, db: () => ({ 'GET organizations': rows([]) }), env: () => ({ STAFF_USER_IDS: JSON.stringify([USER]) }) },
  { name: 'admin: org read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, path: `/v1/admin/orgs/${ORG}/billing-status`, token: bearer, db: () => ({ 'GET organizations': fail() }), env: () => ({ STAFF_USER_IDS: JSON.stringify([USER]) }) },

  // POST /v1/ingest/events, /v1/ingest/otel
  { name: 'ingest event: no bearer token', status: 401, code: GATEWAY_ERROR_CODE.AUTH_MISSING, method: 'POST', path: '/v1/ingest/events' },
  { name: 'ingest event: body not JSON', status: 400, code: GATEWAY_ERROR_CODE.BODY_NOT_JSON, method: 'POST', path: '/v1/ingest/events', token: bearer, body: '{' },
  { name: 'ingest event: invalid fields', status: 422, code: GATEWAY_ERROR_CODE.REQUEST_INVALID, method: 'POST', path: '/v1/ingest/events', token: bearer, body: '{}' },
  {
    name: 'ingest event: API key of another org', status: 403, code: GATEWAY_ERROR_CODE.API_KEY_WRONG_ORG, method: 'POST', path: '/v1/ingest/events',
    token: () => otherOrgKey.token, body: JSON.stringify({ org_id: ORG, metric_key: 'm' }), db: keyRow(() => otherOrgKey),
  },
  { name: 'ingest event: not a member', status: 403, code: GATEWAY_ERROR_CODE.NOT_ORG_MEMBER, method: 'POST', path: '/v1/ingest/events', token: bearer, body: JSON.stringify({ org_id: ORG, metric_key: 'm' }), db: () => ({ 'GET organization_memberships': rows([]) }) },
  { name: 'ingest event: membership read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/v1/ingest/events', token: bearer, body: JSON.stringify({ org_id: ORG, metric_key: 'm' }), db: () => ({ 'GET organization_memberships': fail() }) },
  { name: 'ingest event: quota spent', status: 429, code: GATEWAY_ERROR_CODE.ORG_QUOTA_EXCEEDED, method: 'POST', path: '/v1/ingest/events', token: bearer, body: JSON.stringify({ org_id: ORG, metric_key: 'm' }), env: () => ({ QUOTA_DO: quotaDo(429, MINUTE_LIMITED) }) },
  { name: 'ingest event: insert fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/v1/ingest/events', token: bearer, body: JSON.stringify({ org_id: ORG, metric_key: 'm' }), db: () => ({ 'POST usage_events': fail() }) },
  { name: 'ingest event: users read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/v1/ingest/events', token: bearer, body: '{}', db: () => ({ 'GET users': fail() }) },
  { name: 'ingest otel: JWT instead of API key', status: 401, code: GATEWAY_ERROR_CODE.API_KEY_REQUIRED, method: 'POST', path: '/v1/ingest/otel', token: bearer, body: '{}' },
  { name: 'ingest otel: unknown API key', status: 401, code: GATEWAY_ERROR_CODE.API_KEY_INVALID, method: 'POST', path: '/v1/ingest/otel', token: () => orgKey.token, body: '{}', db: () => ({ 'GET api_keys': rows([]) }) },
  { name: 'ingest otel: api_keys read fails', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/v1/ingest/otel', token: () => orgKey.token, body: '{}', db: () => ({ 'GET api_keys': fail() }) },
  { name: 'ingest otel: API_KEY_HMAC_SECRET unset', status: 503, code: GATEWAY_ERROR_CODE.API_KEY_AUTH_UNCONFIGURED, method: 'POST', path: '/v1/ingest/otel', token: () => orgKey.token, body: '{}', env: () => ({ API_KEY_HMAC_SECRET: undefined }) },
  { name: 'ingest otel: body not JSON', status: 400, code: GATEWAY_ERROR_CODE.BODY_NOT_JSON, method: 'POST', path: '/v1/ingest/otel', token: () => orgKey.token, body: '{', db: keyRow(() => orgKey) },
  { name: 'ingest otel: invalid fields', status: 422, code: GATEWAY_ERROR_CODE.REQUEST_INVALID, method: 'POST', path: '/v1/ingest/otel', token: () => orgKey.token, body: '{}', db: keyRow(() => orgKey) },

  // An exception that escapes a handler (a bug), caught at `fetch`
  {
    name: 'any route: an exception escapes the handler', status: 500, code: GATEWAY_ERROR_CODE.INTERNAL_ERROR, path: '/v1/me', token: bearer,
    setup: () => { vi.spyOn(meRoutes, 'handleMe').mockRejectedValue(new TypeError('stubbed bug')); },
  },

  // POST /v1/auth0-logs
  { name: 'auth0-logs: stream token unbound', status: 503, code: GATEWAY_ERROR_CODE.LOG_STREAM_UNCONFIGURED, method: 'POST', path: '/v1/auth0-logs', token: () => LOG_TOKEN, body: '[]', env: () => ({ AUTH0_LOG_STREAM_TOKEN: undefined }) },
  { name: 'auth0-logs: wrong stream token', status: 401, code: GATEWAY_ERROR_CODE.LOG_STREAM_TOKEN_INVALID, method: 'POST', path: '/v1/auth0-logs', token: () => 'wrong', body: '[]' },
  { name: 'auth0-logs: body not JSON', status: 400, code: GATEWAY_ERROR_CODE.BODY_NOT_JSON, method: 'POST', path: '/v1/auth0-logs', token: () => LOG_TOKEN, body: '{' },
  { name: 'auth0-logs: no valid event', status: 400, code: GATEWAY_ERROR_CODE.REQUEST_INVALID, method: 'POST', path: '/v1/auth0-logs', token: () => LOG_TOKEN, body: '[{"nope":1}]' },

  // POST /v1/internal/provision
  { name: 'provision: action token unbound', status: 503, code: GATEWAY_ERROR_CODE.PROVISION_UNCONFIGURED, method: 'POST', path: '/v1/internal/provision', token: () => PROVISION_TOKEN, body: PROVISION_BODY, env: () => ({ PROVISION_ACTION_TOKEN: undefined }) },
  { name: 'provision: wrong action token', status: 401, code: GATEWAY_ERROR_CODE.PROVISION_TOKEN_INVALID, method: 'POST', path: '/v1/internal/provision', token: () => 'wrong', body: PROVISION_BODY },
  { name: 'provision: body not JSON', status: 400, code: GATEWAY_ERROR_CODE.BODY_NOT_JSON, method: 'POST', path: '/v1/internal/provision', token: () => PROVISION_TOKEN, body: '{' },
  { name: 'provision: invalid fields', status: 422, code: GATEWAY_ERROR_CODE.REQUEST_INVALID, method: 'POST', path: '/v1/internal/provision', token: () => PROVISION_TOKEN, body: '{}' },
  { name: 'provision: users rows fail', status: 503, code: GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE, method: 'POST', path: '/v1/internal/provision', token: () => PROVISION_TOKEN, body: PROVISION_BODY, db: () => ({ 'PATCH users': fail(), 'GET users': fail(), 'POST users': fail() }) },
  {
    name: 'provision: user unresolved', status: 409, code: GATEWAY_ERROR_CODE.PROVISION_USER_UNRESOLVED, method: 'POST', path: '/v1/internal/provision', token: () => PROVISION_TOKEN, body: PROVISION_BODY,
    db: () => ({ 'PATCH users': rows([]), 'GET users': rows([]), 'POST users': fail(409) }),
  },
];

const JWKS_KEY = `GET ${TEST_AUTH0_DOMAIN}/.well-known/jwks.json`;

async function drive(c: Case): Promise<Response> {
  c.setup?.();
  if (c.jwksDown) {
    resetJwksCache();
    vi.stubGlobal('fetch', backend({ [JWKS_KEY]: fail(503), ...(c.db?.() ?? {}) }));
  } else {
    vi.stubGlobal('fetch', jwt.wrap(backend(c.db?.() ?? {})));
  }
  const headers: Record<string, string> = {};
  if (c.token) headers.Authorization = `Bearer ${c.token()}`;
  if (c.body !== undefined) headers['Content-Type'] = 'application/json';
  const request = new Request(`https://api.integritystudio.dev${c.path}`, { method: c.method ?? 'GET', headers, body: c.body });
  return worker.fetch(request, makeEnv(c.env?.() ?? {}));
}

/** The code wherever this body keeps it: inside `error` beside `message`, or at the top level of `/health`. */
function codeOf(body: unknown): unknown {
  const b = body as { error?: { code?: unknown }; code?: unknown };
  return b.error !== undefined ? b.error.code : b.code;
}

describe('every refusal carries a code (step 6)', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const res = await drive(c);
    const body: unknown = await res.json();
    expect({ status: res.status, code: codeOf(body) }).toEqual({ status: c.status, code: c.code });
    expect(unexpected).toEqual([]);
  });

  it('the code sits beside the fields the body already had, in the same shape', async () => {
    const quota = await drive(CASES.find((c) => c.name === 'org route: plan quota spent')!);
    expect(await quota.json()).toEqual({ error: { message: 'Too Many Requests', code: 'gateway_org_quota_exceeded', reason: 'minute_limit' } });

    const throttled = await drive(CASES.find((c) => c.name === 'me: identity rate limit')!);
    const throttledBody = await throttled.json() as { error: Record<string, unknown> };
    expect(Object.keys(throttledBody.error)).toEqual(['message', 'code', 'details']);
    expect(throttledBody.error.details).toEqual({ retry_after_seconds: expect.any(Number) });

    const validation = await drive(CASES.find((c) => c.name === 'create key: invalid fields')!);
    const validationBody = await validation.json() as { error: Record<string, unknown> };
    expect(Object.keys(validationBody.error)).toEqual(['message', 'code', 'details']);
    expect(validationBody.error.message).toBe('Validation failed');

    const health = await drive(CASES.find((c) => c.name === 'health: database and quota binding unhealthy')!);
    expect(Object.keys(await health.json() as object)).toEqual(['database', 'durableObjects', 'timestamp', 'code']);
  });

  it('a code added to a body from the shared library keeps its status and headers', async () => {
    const res = await drive(CASES.find((c) => c.name === 'org route: no bearer token')!);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.json()).toEqual({ error: { message: 'Missing or invalid Bearer token', code: 'gateway_auth_missing' } });
  });

  it('an exception that escapes a handler keeps the security headers and CORS, and is logged', async () => {
    const c = CASES.find((x) => x.name === 'any route: an exception escapes the handler')!;
    vi.stubGlobal('fetch', jwt.wrap(backend()));
    c.setup!();
    const origin = 'https://integritystudio.ai';
    const res = await worker.fetch(
      new Request(`https://api.integritystudio.dev${c.path}`, { headers: { Authorization: `Bearer ${userToken}`, Origin: origin } }),
      makeEnv(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { message: 'Internal Server Error', code: 'gateway_internal_error' } });
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('unhandled exception on GET /v1/me'), expect.any(TypeError));
  });

  // A setting someone must fix, or our credential refused: final to a retrying caller, so no
  // Retry-After (waiting does not fix it).
  const NOT_RETRYABLE = [
    'org route: AUTH0_DOMAIN unset',
    'org route: api_keys read refused',
    'org route: users read refused',
    'dashboard: organization read refused',
    'billing-portal: STRIPE_SECRET_KEY unset',
    'checkout-session: STRIPE_SECRET_KEY unset',
    'any route: SUPABASE_URL unset',
    'any route: SUPABASE_SERVICE_ROLE_KEY unset',
  ];
  it.each(NOT_RETRYABLE)('%s sends no Retry-After', async (name) => {
    const res = await drive(CASES.find((c) => c.name === name)!);
    expect(res.headers.get('Retry-After')).toBeNull();
  });

  // The org-quota 429 takes its Retry-After from the quota object (step 7, and quota.test.ts).
  const RETRY_AFTER_CASES = CASES.filter((c) => c.code !== GATEWAY_ERROR_CODE.ORG_QUOTA_EXCEEDED);
  it.each(RETRY_AFTER_CASES.map((c) => [c.name, c] as const))('%s: Retry-After as its class says', async (_name, c) => {
    // Date frozen, so a seeded window's seconds left are exact.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const expected = c.retryAfter !== undefined ? c.retryAfter : (RETRY_AFTER_BY_CODE[c.code] ?? null);
    const res = await drive(c);
    vi.useRealTimers();
    expect(res.headers.get('Retry-After')).toBe(expected);
  });

  it('asks for a 10 s wait on a dependency that is down', () => {
    expect(String(DEPENDENCY_RETRY_AFTER_SECONDS)).toBe(DEPENDENCY_RETRY_AFTER);
  });

  it('the identity 429 sends the same wait in the header as in the body', async () => {
    const res = await drive(CASES.find((c) => c.name === 'me: identity rate limit')!);
    const body = await res.json() as { error: { details: { retry_after_seconds: number } } };
    expect(res.headers.get('Retry-After')).toBe(String(body.error.details.retry_after_seconds));
  });

  it('the org edge 429 sends RateLimit fields from the limiter: its limit and window, none left, the reset', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const res = await drive(CASES.find((c) => c.name === 'org route: edge rate limit')!);
    vi.useRealTimers();
    expect(res.headers.get('RateLimit-Policy')).toBe(`"org_edge";q=${ORG_RATE_LIMIT_MAX};w=60`);
    expect(res.headers.get('RateLimit')).toBe(`"org_edge";r=0;t=${WINDOW_LEFT_SECONDS}`);
  });

  it('every code in GATEWAY_ERROR_CODE is driven by at least one case', () => {
    const driven = new Set(CASES.map((c) => c.code));
    expect(Object.values(GATEWAY_ERROR_CODE).filter((code) => !driven.has(code))).toEqual([]);
  });
});
