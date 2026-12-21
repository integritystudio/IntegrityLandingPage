import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { handleCreateApiKey, handleRevokeApiKey } from '../test-support/routed';
import { hashApiKeySecret, parseApiKey, API_KEY_REGEX } from '../../../lib/api-keys';
import { MS_PER_DAY } from '../../../lib/constants';
import {
  createSupabaseFetchStub,
  createdRows,
  httpError,
  noContent,
  okRows,
  updatedRows,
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
const KEY_ID = 'key-id';
const REVOKED_AT = '2026-03-20T00:00:00Z';
/** Relative to now, so the future-only expiry rule cannot start failing on a calendar date. */
const FUTURE_EXPIRY = new Date(Date.now() + 30 * MS_PER_DAY).toISOString();
const PAST_EXPIRY = new Date(Date.now() - MS_PER_DAY).toISOString();
const NAME_MAX_LENGTH = 255;
const UNPROCESSABLE_STATUS = 422;

const opts = {
  ...TEST_AUTH0_OPTS,
  hmacSecret: HMAC_SECRET,
  supabaseUrl: TEST_SUPABASE_URL,
  serviceRoleKey: TEST_SERVICE_ROLE_KEY,
};

/** Installs the stub as global fetch and returns it for assertions. */
function stubSupabase(routes: Record<string, RouteResponder>): SupabaseFetchStub {
  const stub = createSupabaseFetchStub(routes);
  vi.stubGlobal('fetch', jwt.wrap(stub.fetch));
  return stub;
}

const makeMembership = (orgId = ORG_ID, role = 'owner') => ({
  organization_id: orgId,
  user_id: USER_ID,
  role,
  status: 'active',
});

const makeUser = () => ({
  id: USER_ID,
  auth0_id: AUTH0_SUB,
  email: 'user@test.com',
});

/** The users lookup, answering only a query for the token's own subject. */
const usersBySubject: RouteResponder = (request) => Response.json(
  request.url.searchParams.get('auth0_id') === `eq.${AUTH0_SUB}` ? [makeUser()] : [],
);

const makeInsertedKey = () => ({
  id: 'new-key-id',
  prefix: 'WILLBESET',
  user_id: USER_ID,
  organization_id: ORG_ID,
  created_at: '2026-03-19T00:00:00Z',
});

const makeExistingKey = () => ({
  id: KEY_ID,
  organization_id: ORG_ID,
  user_id: USER_ID,
  status: 'active',
  revoked_at: null,
});

const REPRESENTATION_PREFER = 'return=representation';
const CREATED_STATUS = 201;

/**
 * PostgREST returns the inserted rows only when the request asked for them via
 * the `Prefer` header; a `returning` query param is ignored and the response
 * comes back bodiless. Modelling that here means the whole create path — not
 * just the header assertion — fails if the client ever regresses.
 */
const preferAwareInsert = (rows: unknown[]): RouteResponder => (request) =>
  request.headers['prefer'] === REPRESENTATION_PREFER
    ? new Response(JSON.stringify(rows), {
      status: CREATED_STATUS,
      headers: { 'content-type': 'application/json' },
    })
    : new Response(null, { status: CREATED_STATUS });

/** Membership lookup + user lookup + key insert + audit log — the create happy path. */
const createRoutes = (
  overrides: Record<string, RouteResponder> = {},
): Record<string, RouteResponder> => ({
  'GET organization_memberships': okRows([makeMembership()]),
  'GET users': usersBySubject,
  'POST api_keys': preferAwareInsert([makeInsertedKey()]),
  'POST audit_log': createdRows([{ id: 'audit-1' }]),
  ...overrides,
});

/** Membership lookup + key lookup + edge-function call + audit log — the revoke happy path.
 *
 * The gateway no longer calls PATCH api_keys directly. It delegates to the
 * api-keys-revoke edge function, which handles both the DB update and the AUTH
 * KV deletion (CR64). The stub intercepts the edge function call at the
 * `/functions/v1/` path; the stubbed Supabase prefix ensures it is still
 * routed through the global fetch stub.
 */
/** The revoked_at the edge function reports having written; the gateway must echo it, not mint its own. */
const EDGE_REVOKED_AT = '2026-10-06T12:00:00.000Z';

const revokeRoutes = (
  overrides: Record<string, RouteResponder> = {},
): Record<string, RouteResponder> => ({
  'GET organization_memberships': okRows([makeMembership()]),
  'GET users': usersBySubject,
  'GET api_keys': okRows([makeExistingKey()]),
  'POST /functions/v1/api-keys-revoke': () => new Response(JSON.stringify({ revoked: true, keyId: KEY_ID, revokedAt: EDGE_REVOKED_AT }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }),
  'POST audit_log': createdRows([{ id: 'audit-1' }]),
  ...overrides,
});

const makeCreateRequest = (token: string, body: Record<string, unknown> = { name: 'My Key' }) =>
  new Request('https://api.test/v1/orgs/org-id-1/api-keys', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const makeRevokeRequest = (token: string) =>
  new Request('https://api.test/v1/orgs/org-id-1/api-keys/key-id/revoke', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });

interface CreateApiKeyResponse {
  id: string;
  name: string;
  prefix: string;
  tier: string;
  status: string;
  expires_at: string | null;
  created_at: string;
  token: string;
  hash?: unknown;
}

interface RevokeApiKeyResponse {
  id: string;
  status: string;
  revoked_at: string;
}

let jwt: Auth0JwtFixture;
/** A second keypair under the same kid: its tokens are well-formed but not signed by the tenant. */
let foreignJwt: Auth0JwtFixture;

beforeAll(async () => {
  jwt = await createAuth0JwtFixture();
  foreignJwt = await createAuth0JwtFixture();
});

const EXPIRED_EXP = 1;

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Shared membership gate tests for create and revoke.
 * Call inside a describe block — each call defines 4 it() cases covering the
 * auth and role gates that both handlers must enforce before any mutation.
 */
function apiKeyGates(
  makeUnauthReq: () => Request,
  makeAuthReq: (token: string) => Request,
  routes: (override: Record<string, RouteResponder>) => Record<string, RouteResponder>,
  callHandler: (req: Request) => Promise<Response>,
  assertNoMutation: (stub: SupabaseFetchStub) => void,
): void {
  it('returns 401 when no bearer token', async () => {
    const stub = stubSupabase({});
    const res = await callHandler(makeUnauthReq());
    expect(res.status).toBe(401);
    // Auth is rejected before any Supabase traffic is issued.
    expect(stub.requests).toEqual([]);
  });

  // The handler's own verifyParams wiring: lib/auth.test.ts covers the verifier, but an
  // option dropped here (audience is optional in auth0VerifyParams) would stay green there.
  it.each([
    ['for another audience', () => jwt.sign({ sub: AUTH0_SUB, aud: 'https://another-api.test' })],
    ['from another issuer', () => jwt.sign({ sub: AUTH0_SUB, iss: 'https://another-tenant.auth0.com/' })],
    ['that has expired', () => jwt.sign({ sub: AUTH0_SUB, exp: EXPIRED_EXP })],
    ['signed by a key the tenant does not publish', () => foreignJwt.sign({ sub: AUTH0_SUB })],
  ])('returns 401 and reads nothing for a token %s', async (_label, mint) => {
    const stub = stubSupabase(routes({}));
    const res = await callHandler(makeAuthReq(await mint()));
    expect(res.status).toBe(401);
    expect(stub.requests).toEqual([]);
  });

  it('returns 403 when user is not a member', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(routes({ 'GET organization_memberships': okRows([]) }));
    const res = await callHandler(makeAuthReq(token));
    expect(res.status).toBe(403);
    assertNoMutation(stub);
  });

  it('returns 403 when user role is viewer', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(routes({
      'GET organization_memberships': okRows([makeMembership(ORG_ID, 'viewer')]),
    }));
    const res = await callHandler(makeAuthReq(token));
    expect(res.status).toBe(403);
    assertNoMutation(stub);
  });

  it('returns 403 when user role is billing_admin', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(routes({
      'GET organization_memberships': okRows([makeMembership(ORG_ID, 'billing_admin')]),
    }));
    const res = await callHandler(makeAuthReq(token));
    expect(res.status).toBe(403);
    assertNoMutation(stub);
  });
}

describe('POST /v1/orgs/:orgId/api-keys', () => {
  apiKeyGates(
    () => new Request('https://api.test/v1/orgs/org-id-1/api-keys', { method: 'POST' }),
    (token) => makeCreateRequest(token),
    createRoutes,
    (req) => handleCreateApiKey(req, ORG_ID, opts),
    (stub) => expect(stub.find('POST', 'api_keys')).toBeUndefined(),
  );

  // API_KEY_HMAC_SECRET is unbound in production (BACKLOG.md CR12). Minting here would store a
  // hash keyed on nothing, producing a token that can never authenticate — refuse instead.
  it('returns 503 without minting a key when API_KEY_HMAC_SECRET is unbound', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());
    const res = await handleCreateApiKey(makeCreateRequest(token), ORG_ID, { ...opts, hmacSecret: undefined });
    expect(res.status).toBe(503);
    expect(stub.find('POST', 'api_keys')).toBeUndefined();
  });

  it('scopes the membership lookup to the user, org, and active status', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());
    await handleCreateApiKey(makeCreateRequest(token), ORG_ID, opts);

    const params = stub.find('GET', 'organization_memberships')!.url.searchParams;
    expect(params.get('user_id')).toBe(`eq.${USER_ID}`);
    expect(params.get('organization_id')).toBe(`eq.${ORG_ID}`);
    expect(params.get('status')).toBe('eq.active');
    expect(params.get('limit')).toBe('1');
  });

  it('returns 404 when the JWT subject has no users row', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes({ 'GET users': okRows([]) }));
    const res = await handleCreateApiKey(makeCreateRequest(token), ORG_ID, opts);
    expect(res.status).toBe(404);
    expect(stub.find('GET', 'users')!.url.searchParams.get('auth0_id')).toBe(`eq.${AUTH0_SUB}`);
    expect(stub.find('POST', 'api_keys')).toBeUndefined();
  });

  it('creates an API key for an org member and returns the token once', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());

    const res = await handleCreateApiKey(
      makeCreateRequest(token, { name: 'CI Key' }), ORG_ID, opts,
    );
    expect(res.status).toBe(201);
    const body = await res.json() as CreateApiKeyResponse;
    // Token must match the API key format
    expect(body.token).toMatch(API_KEY_REGEX);
    expect(body.id).toBe('new-key-id');
    expect(body.name).toBe('CI Key');
    // Hash is NOT returned — only the token (shown once)
    expect(body.hash).toBeUndefined();
    // The row that actually went over the wire, with the columns PostgREST receives.
    const insert = stub.find('POST', 'api_keys')!;
    expect(insert.body).toEqual([
      expect.objectContaining({
        user_id: USER_ID,
        organization_id: ORG_ID,
        prefix: body.prefix,
        name: 'CI Key',
        tier: 'starter',
        status: 'active',
        expires_at: null,
      }),
    ]);
    // Audit log written: first call is membership check, second is user lookup, third is audit_log insert
    expect(stub.find('POST', 'audit_log')!.body).toEqual([
      expect.objectContaining({
        action: 'api_key.created',
        target_type: 'api_key',
        target_id: 'new-key-id',
        actor_user_id: USER_ID,
        organization_id: ORG_ID,
      }),
    ]);
  });

  it('asks PostgREST for the inserted row via the Prefer header, not a query param', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());

    const res = await handleCreateApiKey(makeCreateRequest(token), ORG_ID, opts);
    expect(res.status).toBe(201);

    const insert = stub.find('POST', 'api_keys')!;
    // Regression guard: `returning` as a query param is silently ignored by
    // PostgREST, so the insert succeeds but comes back without rows and the
    // route 500s after already writing the key.
    expect(insert.headers['prefer']).toBe('return=representation');
    expect(insert.url.searchParams.get('returning')).toBeNull();
  });

  it('returns 503 when the insert succeeds but returns no representation', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes({ 'POST api_keys': noContent() }));

    const res = await handleCreateApiKey(makeCreateRequest(token), ORG_ID, opts);
    expect(res.status).toBe(503);
    // The write happened — this is the shape of the shipped Prefer-header bug.
    expect(stub.find('POST', 'api_keys')).toBeDefined();
    expect(stub.find('POST', 'audit_log')).toBeUndefined();
  });

  it('returns 503 when the key insert fails', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    stubSupabase(createRoutes({ 'POST api_keys': httpError(500, 'DB error') }));
    const res = await handleCreateApiKey(makeCreateRequest(token), ORG_ID, opts);
    expect(res.status).toBe(503);
  });

  it('stores an HMAC hash of the secret, never the secret itself', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());

    const res = await handleCreateApiKey(makeCreateRequest(token), ORG_ID, opts);
    const body = await res.json() as CreateApiKeyResponse;
    const parsed = parseApiKey(body.token);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // This route mints the legacy int_live_ format; only that one has a secret half.
    expect(parsed.format).toBe('legacy');
    if (parsed.format !== 'legacy') return;

    const [row] = stub.find('POST', 'api_keys')!.body as Array<{ hash: string; prefix: string }>;
    expect(row.prefix).toBe(parsed.prefix);
    expect(row.hash).toBe(await hashApiKeySecret(parsed.secret, HMAC_SECRET));
    expect(row.hash).not.toContain(parsed.secret);
  });

  it('still returns 201 when the audit insert fails', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes({ 'POST audit_log': httpError(500, 'db error') }));

    const res = await handleCreateApiKey(
      makeCreateRequest(token, { name: 'CI Key' }), ORG_ID, opts,
    );
    expect(res.status).toBe(201);
    // The audit write was attempted; its failure is swallowed.
    expect(stub.find('POST', 'audit_log')).toBeDefined();
  });

  it('accepts optional expires_at for key creation', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());
    const res = await handleCreateApiKey(
      makeCreateRequest(token, { name: 'Expiring Key', expires_at: FUTURE_EXPIRY }),
      ORG_ID,
      opts,
    );
    expect(res.status).toBe(201);
    // Verify insert was called with expires_at
    expect(stub.find('POST', 'api_keys')!.body).toEqual([
      expect.objectContaining({ expires_at: FUTURE_EXPIRY }),
    ]);
    const body = await res.json() as CreateApiKeyResponse;
    expect(body.expires_at).toBe(FUTURE_EXPIRY);
  });

  it.each([
    ['name is not a string', { name: 42 }, 'name'],
    ['name is empty', { name: '' }, 'name'],
    ['name exceeds the length limit', { name: 'k'.repeat(NAME_MAX_LENGTH + 1) }, 'name'],
    ['expires_at is not an ISO datetime', { expires_at: 'next tuesday' }, 'expires_at'],
    ['expires_at is in the past', { expires_at: PAST_EXPIRY }, 'expires_at'],
    ['the body carries an unknown field', { name: 'ok', tier: 'enterprise' }, 'root'],
  ])('returns 422 and mints nothing when %s', async (_label, requestBody, issuePath) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());

    const res = await handleCreateApiKey(makeCreateRequest(token, requestBody), ORG_ID, opts);

    expect(res.status).toBe(UNPROCESSABLE_STATUS);
    const body = await res.json() as { error: { details: { issues: Array<{ path: string }> } } };
    expect(body.error.details.issues.map((issue) => issue.path)).toContain(issuePath);
    expect(stub.find('POST', 'api_keys')).toBeUndefined();
    expect(stub.find('POST', 'audit_log')).toBeUndefined();
  });

  it('mints a default-named key with no expiry when the request has no body', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(createRoutes());
    const bodiless = new Request('https://api.test/v1/orgs/org-id-1/api-keys', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    const res = await handleCreateApiKey(bodiless, ORG_ID, opts);

    expect(res.status).toBe(201);
    expect(stub.find('POST', 'api_keys')!.body).toEqual([
      expect.objectContaining({ name: 'Default', expires_at: null }),
    ]);
  });
});

describe('POST /v1/orgs/:orgId/api-keys/:keyId/revoke', () => {
  apiKeyGates(
    () => new Request('https://api.test/v1/orgs/org-id-1/api-keys/key-id/revoke', { method: 'POST' }),
    (token) => makeRevokeRequest(token),
    revokeRoutes,
    (req) => handleRevokeApiKey(req, ORG_ID, KEY_ID, opts),
    (stub) => expect(stub.find('POST', '/functions/v1/api-keys-revoke')).toBeUndefined(),
  );

  it('returns 404 when key does not belong to the org', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(revokeRoutes({ 'GET api_keys': okRows([]) }));
    const res = await handleRevokeApiKey(makeRevokeRequest(token), ORG_ID, KEY_ID, opts);
    expect(res.status).toBe(404);
    // The lookup is scoped to both the key and the org, so a foreign key 404s.
    const params = stub.find('GET', 'api_keys')!.url.searchParams;
    expect(params.get('id')).toBe(`eq.${KEY_ID}`);
    expect(params.get('organization_id')).toBe(`eq.${ORG_ID}`);
    expect(stub.find('PATCH', 'api_keys')).toBeUndefined();
  });

  it('revokes the key via the edge function and returns 200', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(revokeRoutes());

    const res = await handleRevokeApiKey(makeRevokeRequest(token), ORG_ID, KEY_ID, opts);
    expect(res.status).toBe(200);
    const body = await res.json() as RevokeApiKeyResponse;
    expect(body.id).toBe(KEY_ID);
    expect(body.status).toBe('revoked');
    // The stored timestamp, as the edge function reported it.
    expect(body.revoked_at).toBe(EDGE_REVOKED_AT);

    // Gateway no longer calls PATCH api_keys directly (CR64 fix).
    expect(stub.find('PATCH', 'api_keys')).toBeUndefined();

    // Edge function called with the key id.
    const fnCall = stub.find('POST', '/functions/v1/api-keys-revoke')!;
    expect(fnCall.body).toEqual(expect.objectContaining({ keyId: KEY_ID }));
    // Called with the service role key, not the user JWT.
    expect(fnCall.headers['Authorization']).toBe(`Bearer ${TEST_SERVICE_ROLE_KEY}`);

    // Audit log written for revoke.
    expect(stub.find('POST', 'audit_log')!.body).toEqual([
      expect.objectContaining({
        action: 'api_key.revoked',
        target_type: 'api_key',
        target_id: KEY_ID,
        organization_id: ORG_ID,
        new_values: { status: 'revoked', revoked_at: EDGE_REVOKED_AT },
      }),
    ]);
  });

  // A revoke retried after one whose KV delete failed: the edge function still runs (it is
  // idempotent and finishes the delete), and its first revocation time is the one reported.
  it('calls the edge function again for an already-revoked key and echoes its first revocation', async () => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    const stub = stubSupabase(revokeRoutes({
      'GET api_keys': okRows([{ ...makeExistingKey(), status: 'revoked', revoked_at: REVOKED_AT }]),
      'POST /functions/v1/api-keys-revoke': () => Response.json({ revoked: true, keyId: KEY_ID, revokedAt: REVOKED_AT }),
    }));

    const res = await handleRevokeApiKey(makeRevokeRequest(token), ORG_ID, KEY_ID, opts);

    expect(res.status).toBe(200);
    expect((await res.json() as RevokeApiKeyResponse).revoked_at).toBe(REVOKED_AT);
    expect(stub.findAll('POST', '/functions/v1/api-keys-revoke')).toHaveLength(1);
  });

  // Down (retry) is told from refused us (an operator acts) by status and body shape (§ 2).
  it.each([
    ['answers 5xx', () => httpError(500, 'edge function error'), 'gateway_key_revocation_failed'],
    ['answers its own 404 (it could not read the key)', () => () => Response.json({ error: 'Key not found' }, { status: 404 }), 'gateway_key_revocation_failed'],
    ['answers a 4xx it does not classify', () => () => Response.json({ error: 'keyId is required' }, { status: 400 }), 'gateway_key_revocation_failed'],
    ['cannot be reached', () => () => { throw new TypeError('network down'); }, 'gateway_key_revocation_failed'],
    ['refuses our service key (401)', () => () => Response.json({ error: 'Unauthorized' }, { status: 401 }), 'gateway_key_revocation_refused'],
    ['refuses our service key (403)', () => httpError(403, 'forbidden'), 'gateway_key_revocation_refused'],
    ['is not deployed (the platform\'s 404)', () => () => Response.json({ code: 'NOT_FOUND', message: 'Requested function was not found' }, { status: 404 }), 'gateway_key_revocation_refused'],
  ])('answers 503 with its code when the edge function %s', async (_label, reply, code) => {
    const token = await jwt.sign({ sub: AUTH0_SUB, email: 'u@test.com' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = stubSupabase(revokeRoutes({ 'POST /functions/v1/api-keys-revoke': reply() as RouteResponder }));
    const res = await handleRevokeApiKey(makeRevokeRequest(token), ORG_ID, KEY_ID, opts);
    expect({ status: res.status, code: ((await res.json()) as { error: { code: string } }).error.code }).toEqual({ status: 503, code });
    expect(stub.find('POST', 'audit_log')).toBeUndefined();
  });
});
