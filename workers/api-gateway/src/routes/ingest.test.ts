import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { handleIngestEvent, handleIngestOtel } from './ingest';
import {
  INGEST_EVENT_MAX_QUANTITY,
  INGEST_METADATA_MAX_BYTES,
  INGEST_OTEL_ATTRIBUTE_KEY_MAX_LENGTH,
  INGEST_METADATA_MAX_KEYS,
} from '../../../lib/types/usage';
import { hashApiKeySecret } from '../../../lib/api-keys';
import { MS_PER_DAY } from '../../../lib/constants';
import {
  createSupabaseFetchStub,
  createdRows,
  httpError,
  okRows,
  TEST_SERVICE_ROLE_KEY,
  TEST_SUPABASE_URL,
  type RouteResponder,
  type SupabaseFetchStub,
} from '../../../lib/test-helpers/supabase-fetch-stub';
import { createAuth0JwtFixture, TEST_AUTH0_OPTS, type Auth0JwtFixture } from '../../../lib/test-helpers/auth0-jwt-stub';

const HMAC_SECRET = 'test-hmac-secret-at-least-32-chars!';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const AUTH0_SUB = 'auth0|test-subject';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const API_KEY_SECRET = 'testsecret32charsminimumvalue000';
const API_KEY_TOKEN = `int_live_abc12345_${API_KEY_SECRET}`;

const opts = {
  ...TEST_AUTH0_OPTS,
  hmacSecret: HMAC_SECRET,
  supabaseUrl: TEST_SUPABASE_URL,
  serviceRoleKey: TEST_SERVICE_ROLE_KEY,
};

const makeMembership = () => ({
  organization_id: ORG_ID,
  user_id: USER_ID,
  role: 'owner',
  status: 'active',
});

const makeApiKeyRow = async (orgId = ORG_ID, prefix = 'abc12345', secret = API_KEY_SECRET) => ({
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

/** Routes shared by every happy path: the event insert. The daily bucket is the ledger trigger's (CR43). */
const writeRoutes = (): Record<string, RouteResponder> => ({
  'POST usage_events': createdRows([{ id: 'evt-1' }]),
});

/** Installs the stub as global fetch and returns it for assertions. */
function stubSupabase(routes: Record<string, RouteResponder>): SupabaseFetchStub {
  // Every authenticated route now translates the JWT sub to users.id, so stub that
  // lookup by default; a test overrides it to exercise the resolution failures. The
  // quota check's plan read is stubbed as an org with no row, counted on the unpaid
  // plan: a plan that cannot be read sends no reservation at all (step 5).
  const stub = createSupabaseFetchStub({ 'GET users': okRows([{ id: USER_ID }]), 'GET organizations': okRows([]), ...routes });
  vi.stubGlobal('fetch', jwt.wrap(stub.fetch));
  return stub;
}

const jwtRoutes = (memberships = [makeMembership()]) => ({
  'GET organization_memberships': okRows(memberships),
  ...writeRoutes(),
});

const apiKeyRoutes = async (row?: Record<string, unknown>) => ({
  'GET api_keys': okRows([row ?? await makeApiKeyRow()]),
  ...writeRoutes(),
});

const validBody = () => ({
  org_id: ORG_ID,
  metric_key: 'api_requests',
  quantity: 1,
});

const makeRequest = (body: unknown, token: string) =>
  new Request('https://api.test/v1/ingest/events', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });

let jwt: Auth0JwtFixture;

beforeAll(async () => {
  jwt = await createAuth0JwtFixture();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /v1/ingest/events', () => {
  it('returns 401 when no auth header', async () => {
    stubSupabase({});
    const req = new Request('https://api.test/v1/ingest/events', { method: 'POST' });
    const res = await handleIngestEvent(req, opts);
    expect(res.status).toBe(401);
  });

  it('returns 422 when body is missing required fields', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes());
    const req = makeRequest({ org_id: ORG_ID }, token); // missing metric_key
    const res = await handleIngestEvent(req, opts);
    expect(res.status).toBe(422);
  });

  it('returns 403 when JWT user is not a member', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes([]));
    const req = makeRequest(validBody(), token);
    const res = await handleIngestEvent(req, opts);
    expect(res.status).toBe(403);
  });

  it('returns 202 and request_id for valid JWT ingest', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes());
    const req = makeRequest(validBody(), token);
    const res = await handleIngestEvent(req, opts);
    expect(res.status).toBe(202);
    const body = await res.json() as { ok: boolean; request_id: string };
    expect(body.ok).toBe(true);
    expect(typeof body.request_id).toBe('string');
  });

  it('scopes the membership lookup to the user, org, and active status', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(jwtRoutes());
    await handleIngestEvent(makeRequest(validBody(), token), opts);

    const params = stub.find('GET', 'organization_memberships')!.url.searchParams;
    expect(params.get('user_id')).toBe(`eq.${USER_ID}`);
    expect(params.get('organization_id')).toBe(`eq.${ORG_ID}`);
    expect(params.get('status')).toBe('eq.active');
  });

  it('inserts event with correct fields', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(jwtRoutes());
    const payload = { ...validBody(), latency_ms: 120, status_code: 200 };
    await handleIngestEvent(makeRequest(payload, token), opts);

    const insert = stub.find('POST', 'usage_events')!;
    expect(insert.headers['prefer']).toBe('return=representation');
    expect(insert.body).toEqual([
      expect.objectContaining({
        organization_id: ORG_ID,
        metric_key: 'api_requests',
        quantity: 1,
        source: 'api',
        latency_ms: 120,
        status_code: 200,
      }),
    ]);
  });

  it('returns 202 for valid API key ingest', async () => {
    stubSupabase(await apiKeyRoutes());
    const res = await handleIngestEvent(makeRequest(validBody(), API_KEY_TOKEN), opts);
    expect(res.status).toBe(202);
  });

  it('returns 403 when API key belongs to different org', async () => {
    const otherOrgKey = await makeApiKeyRow('00000000-0000-4000-8000-000000000099');
    stubSupabase(await apiKeyRoutes(otherOrgKey));
    const res = await handleIngestEvent(makeRequest(validBody(), API_KEY_TOKEN), opts);
    expect(res.status).toBe(403);
  });

  it('returns 503 when insert fails', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase({ ...jwtRoutes(), 'POST usage_events': httpError(500, 'DB error') });
    const res = await handleIngestEvent(makeRequest(validBody(), token), opts);
    expect(res.status).toBe(503);
  });

});

const validSpan = () => ({
  trace_id: 'abc123def456',
  span_id: 'span001',
  name: 'test-span',
  start_time_ms: 1700000000000,
  duration_ms: 42,
});

const makeOtelRequest = (body: unknown, token: string) =>
  new Request('https://api.test/v1/ingest/otel', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });

// API_KEY_HMAC_SECRET has never been bound in production (BACKLOG.md CR12), and the Env type
// now says so. These pin the consequences: API-key auth degrades to a clean 503 instead of
// throwing on an undefined HMAC key, and — the part that matters — JWT auth keeps working.
/** A quota DO that answers every check-and-reserve with `body` at `status`. */
function quotaDo(body: Record<string, unknown>, status = 200) {
  const fetch = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
  const namespace = {
    idFromName: vi.fn().mockReturnValue('do-id'),
    get: vi.fn().mockReturnValue({ fetch }),
  } as unknown as DurableObjectNamespace;
  return { namespace, fetch };
}

describe('POST /v1/ingest/events — quota and payload caps (CR42)', () => {
  it('answers 429 and stores nothing when the org is over quota', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(jwtRoutes());
    const { namespace } = quotaDo({ allowed: false, reason: 'minute_limit', remainingMinute: 0, remainingMonthly: 10 }, 429);

    const res = await handleIngestEvent(makeRequest(validBody(), token), { ...opts, doNamespace: namespace });

    expect(res.status).toBe(429);
    expect(stub.findAll('POST', 'usage_events')).toHaveLength(0);
  });

  it('checks membership before reserving quota, so a non-member spends none', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes([]));
    const { namespace, fetch } = quotaDo({ allowed: true, remainingMinute: 1, remainingMonthly: 1 });

    const res = await handleIngestEvent(makeRequest(validBody(), token), { ...opts, doNamespace: namespace });

    expect(res.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reserves quota for an accepted event and returns its rate-limit headers', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes());
    const { namespace, fetch } = quotaDo({ allowed: true, remainingMinute: 42, remainingMonthly: 999 });

    const res = await handleIngestEvent(makeRequest(validBody(), token), { ...opts, doNamespace: namespace });

    expect(res.status).toBe(202);
    expect(fetch).toHaveBeenCalledOnce();
    expect(res.headers.get('X-RateLimit-Remaining-Minute')).toBe('42');
    expect(res.headers.get('X-RateLimit-Remaining-Monthly')).toBe('999');
  });

  const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

  it.each([
    ['metadata with one key too many', { metadata: keys(INGEST_METADATA_MAX_KEYS + 1) }],
    ['metadata over the size cap', { metadata: { blob: 'x'.repeat(INGEST_METADATA_MAX_BYTES) } }],
    ['a quantity above the cap', { quantity: INGEST_EVENT_MAX_QUANTITY + 1 }],
  ])('answers 422 and stores nothing for %s', async (_label, overrides) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(jwtRoutes());

    const res = await handleIngestEvent(makeRequest({ ...validBody(), ...overrides }, token), opts);

    expect(res.status).toBe(422);
    expect(stub.findAll('POST', 'usage_events')).toHaveLength(0);
  });

  it('accepts metadata exactly at the key cap and a quantity exactly at its cap', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes());

    const res = await handleIngestEvent(
      makeRequest({ ...validBody(), quantity: INGEST_EVENT_MAX_QUANTITY, metadata: keys(INGEST_METADATA_MAX_KEYS) }, token),
      opts,
    );

    expect(res.status).toBe(202);
  });
});

describe('unbound API_KEY_HMAC_SECRET', () => {
  const noSecretOpts = { ...opts, hmacSecret: undefined };

  it('answers 503, not 401, when an API key is presented to /v1/ingest/events', async () => {
    stubSupabase(await apiKeyRoutes());
    const res = await handleIngestEvent(makeRequest(validBody(), API_KEY_TOKEN), noSecretOpts);
    expect(res.status).toBe(503);
    expect((await res.json() as { error: { message: string } }).error.message)
      .toBe('API key authentication is unavailable');
  });

  it('does not query the database when the secret is missing', async () => {
    const stub = stubSupabase(await apiKeyRoutes());
    await handleIngestEvent(makeRequest(validBody(), API_KEY_TOKEN), noSecretOpts);
    expect(stub.requests).toHaveLength(0);
  });

  it('answers 503 on /v1/ingest/otel, which is API-key only', async () => {
    stubSupabase(await apiKeyRoutes());
    const res = await handleIngestOtel(makeOtelRequest({ spans: [validSpan()] }, API_KEY_TOKEN), noSecretOpts);
    expect(res.status).toBe(503);
  });

  it('still accepts a JWT — the missing secret must not break user auth', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(jwtRoutes());
    const res = await handleIngestEvent(makeRequest(validBody(), token), noSecretOpts);
    expect(res.status).toBe(202);
  });
});

describe('POST /v1/ingest/otel', () => {
  it('returns 401 when no auth header', async () => {
    stubSupabase({});
    const req = new Request('https://api.test/v1/ingest/otel', { method: 'POST' });
    const res = await handleIngestOtel(req, opts);
    expect(res.status).toBe(401);
  });

  it('returns 401 when JWT is used instead of API key', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB });
    stubSupabase(jwtRoutes());
    const res = await handleIngestOtel(makeOtelRequest({ spans: [validSpan()] }, token), opts);
    expect(res.status).toBe(401);
  });

  it('returns 422 when spans array is missing', async () => {
    stubSupabase(await apiKeyRoutes());
    const res = await handleIngestOtel(makeOtelRequest({}, API_KEY_TOKEN), opts);
    expect(res.status).toBe(422);
  });

  it('returns 422 when spans array is empty', async () => {
    stubSupabase(await apiKeyRoutes());
    const res = await handleIngestOtel(makeOtelRequest({ spans: [] }, API_KEY_TOKEN), opts);
    expect(res.status).toBe(422);
  });

  it('returns 202 with request_id and span_count for valid API key', async () => {
    stubSupabase(await apiKeyRoutes());
    const res = await handleIngestOtel(
      makeOtelRequest({ spans: [validSpan()] }, API_KEY_TOKEN), opts,
    );
    expect(res.status).toBe(202);
    const body = await res.json() as { ok: boolean; request_id: string; span_count: number };
    expect(body.ok).toBe(true);
    expect(typeof body.request_id).toBe('string');
    expect(body.span_count).toBe(1);
  });

  it('inserts usage event with correct fields', async () => {
    const stub = stubSupabase(await apiKeyRoutes());
    const spans = [validSpan(), { ...validSpan(), span_id: 'span002' }];
    await handleIngestOtel(makeOtelRequest({ spans }, API_KEY_TOKEN), opts);

    expect(stub.find('POST', 'usage_events')!.body).toEqual([
      expect.objectContaining({
        organization_id: ORG_ID,
        metric_key: 'otel_events',
        quantity: 2,
        source: 'ingest',
        route: '/v1/ingest/otel',
        api_key_id: 'key-id-1',
      }),
    ]);
  });

  it('returns 503 when insert fails', async () => {
    stubSupabase({
      ...(await apiKeyRoutes()),
      'POST usage_events': httpError(500, 'DB error'),
    });
    const res = await handleIngestOtel(
      makeOtelRequest({ spans: [validSpan()] }, API_KEY_TOKEN), opts,
    );
    expect(res.status).toBe(503);
  });


  it('returns 422 when spans exceed the 1000-span limit', async () => {
    stubSupabase(await apiKeyRoutes());
    const tooManySpans = Array.from({ length: 1001 }, (_, i) => ({ ...validSpan(), span_id: `span${i}` }));
    const res = await handleIngestOtel(
      makeOtelRequest({ spans: tooManySpans }, API_KEY_TOKEN), opts,
    );
    expect(res.status).toBe(422);
  });

  it.each([
    ['an attribute key over the length cap', [{ ...validSpan(), attributes: { ['k'.repeat(INGEST_OTEL_ATTRIBUTE_KEY_MAX_LENGTH + 1)]: 'v' } }]],
    ['a batch of valid spans over the byte cap', Array.from({ length: 100 }, () => ({
      ...validSpan(),
      attributes: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`attr_${i}`, 'v'.repeat(256)])),
    }))],
  ])('answers 422 and stores nothing for %s', async (_label, spans) => {
    const stub = stubSupabase(await apiKeyRoutes());

    const res = await handleIngestOtel(makeOtelRequest({ spans }, API_KEY_TOKEN), opts);

    expect(res.status).toBe(422);
    expect(stub.findAll('POST', 'usage_events')).toHaveLength(0);
  });

  it('accepts optional span attributes and status', async () => {
    stubSupabase(await apiKeyRoutes());
    const spanWithAttrs = {
      ...validSpan(),
      status: 'error' as const,
      attributes: { 'http.method': 'GET', 'http.status_code': 500, 'error': true },
    };
    const res = await handleIngestOtel(
      makeOtelRequest({ spans: [spanWithAttrs] }, API_KEY_TOKEN), opts,
    );
    expect(res.status).toBe(202);
  });

  it('returns 422 when start_time_ms is more than 1 day in the future', async () => {
    stubSupabase(await apiKeyRoutes());
    const futureSpan = { ...validSpan(), start_time_ms: Date.now() + 7 * MS_PER_DAY };
    const res = await handleIngestOtel(
      makeOtelRequest({ spans: [futureSpan] }, API_KEY_TOKEN), opts,
    );
    expect(res.status).toBe(422);
  });

  it('forwards rate-limit headers when doNamespace quota check passes', async () => {
    stubSupabase(await apiKeyRoutes());
    const mockDO = {
      idFromName: vi.fn().mockReturnValue('do-id'),
      get: vi.fn().mockReturnValue({
        fetch: vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({ allowed: true, remainingMinute: 42, remainingMonthly: 999 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      }),
    } as unknown as DurableObjectNamespace;
    const res = await handleIngestOtel(
      makeOtelRequest({ spans: [validSpan()] }, API_KEY_TOKEN),
      { ...opts, doNamespace: mockDO },
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('X-RateLimit-Remaining-Minute')).toBe('42');
    expect(res.headers.get('X-RateLimit-Remaining-Monthly')).toBe('999');
  });
});
