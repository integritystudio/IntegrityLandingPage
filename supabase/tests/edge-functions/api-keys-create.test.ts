import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { FAKE_SUPABASE_URL, FakeBackend, type Row } from './fake-backend';
import { createApiKeysCreateHandler } from '../../functions/api-keys-create/handler.ts';

// The function is server-to-server: the provisioning receiver calls it with a service key.
// The edge runtime injects a DIFFERENT service key as SUPABASE_SERVICE_ROLE_KEY, which is why
// the credential check is by capability (the Auth admin API accepts it) and not by equality.
const EDGE_RUNTIME_SERVICE_KEY = 'legacy-service-role-jwt';
const RECEIVER_SERVICE_KEY = 'sb_secret_receiver';
const PUBLISHABLE_KEY = 'sb_publishable_anon';

const CF_ACCOUNT_ID = 'cf-account';
const CF_API_TOKEN = 'cf-kv-write-token';
const KV_NAMESPACE_ID = 'auth-kv-namespace';

const FUNCTION_URL = `${FAKE_SUPABASE_URL}/functions/v1/api-keys-create`;

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';
const GROWTH_ORG = 'org-growth';
const STARTER_ORG = 'org-starter';
const ENTERPRISE_ORG = 'org-enterprise';

const TOKEN_PATTERN = /^obtk_[0-9a-f]{64}$/;
const MAX_NAME_LENGTH = 100;
const DEFAULT_NAME = 'Default';

const BASE_ENV: Record<string, string> = {
  SUPABASE_URL: FAKE_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: EDGE_RUNTIME_SERVICE_KEY,
  CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN: CF_API_TOKEN,
  KV_NAMESPACE_ID,
};

/**
 * The starting world: USER_ID is an active member of the growth org only, and carries a
 * stale `users.tier` of enterprise that nothing may read (UA11).
 */
function baseTables(): Record<string, Row[]> {
  return {
    users: [
      { id: USER_ID, email: 'owner@example.com', tier: 'enterprise' },
      { id: OTHER_USER_ID, email: 'other@example.com', tier: 'starter' },
    ],
    organizations: [
      { id: GROWTH_ORG, current_plan: 'growth' },
      { id: STARTER_ORG, current_plan: 'starter' },
      { id: ENTERPRISE_ORG, current_plan: 'enterprise' },
    ],
    organization_memberships: [
      { user_id: USER_ID, organization_id: GROWTH_ORG, status: 'active' },
      { user_id: OTHER_USER_ID, organization_id: STARTER_ORG, status: 'active' },
      { user_id: OTHER_USER_ID, organization_id: ENTERPRISE_ORG, status: 'active' },
    ],
    api_keys: [],
  };
}

interface SetupOptions {
  tables?: Record<string, Row[]>;
  env?: Record<string, string | undefined>;
}

function setup(options: SetupOptions = {}) {
  const backend = new FakeBackend({
    serviceKeys: [EDGE_RUNTIME_SERVICE_KEY, RECEIVER_SERVICE_KEY],
    cloudflareToken: CF_API_TOKEN,
    tables: options.tables ?? baseTables(),
  });
  const env = { ...BASE_ENV, ...options.env };
  const handler = createApiKeysCreateHandler({
    env: (name) => env[name],
    fetch: backend.fetch,
    createClient,
  });

  const send = (init: RequestInit) => handler(new Request(FUNCTION_URL, init));
  const post = (body: unknown, authorization: string | null = `Bearer ${RECEIVER_SERVICE_KEY}`) =>
    send({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authorization === null ? {} : { Authorization: authorization }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  return { backend, send, post };
}

interface CreatedKey {
  token: string;
  keyId: string;
  prefix: string;
  tier: string;
  name: string;
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

function kvRecord(backend: FakeBackend, token: string): Record<string, unknown> | undefined {
  const entry = backend.kvEntry(CF_ACCOUNT_ID, KV_NAMESPACE_ID, `apikey:${sha256Hex(token)}`);
  return entry && JSON.parse(entry.value);
}

function expectNothingMinted(backend: FakeBackend) {
  expect(backend.rows('api_keys')).toEqual([]);
  expect(backend.kv.size).toBe(0);
}

describe('api-keys-create: transport', () => {
  it('answers a CORS preflight with 204 and no body', async () => {
    const { send } = setup();

    const res = await send({ method: 'OPTIONS' });

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(res.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('authorization');
  });

  it.each(['GET', 'PUT', 'DELETE'])('rejects %s with 405', async (method) => {
    const { backend, send } = setup();

    const res = await send({ method, headers: { Authorization: `Bearer ${RECEIVER_SERVICE_KEY}` } });

    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ error: 'Method not allowed' });
    expectNothingMinted(backend);
  });

  it.each([
    ['a success', () => ({ userId: USER_ID }), `Bearer ${RECEIVER_SERVICE_KEY}`, 201],
    ['an auth failure', () => ({ userId: USER_ID }), null, 401],
    ['a validation failure', () => ({}), `Bearer ${RECEIVER_SERVICE_KEY}`, 400],
  ] as const)('answers %s as JSON with CORS headers', async (_label, body, authorization, status) => {
    const { post } = setup();

    const res = await post(body(), authorization);

    expect(res.status).toBe(status);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('api-keys-create: caller authentication', () => {
  it.each([
    ['no Authorization header', null],
    ['a non-Bearer scheme', `Basic ${RECEIVER_SERVICE_KEY}`],
    ['an empty Bearer token', 'Bearer    '],
    ['a publishable (anon) key', `Bearer ${PUBLISHABLE_KEY}`],
    ['an unknown key', 'Bearer not-a-key'],
  ])('refuses %s with 401 and mints nothing', async (_label, authorization) => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID }, authorization);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expectNothingMinted(backend);
  });

  it('accepts a service key other than the one the function itself holds', async () => {
    const { post } = setup();

    const res = await post({ userId: USER_ID }, `Bearer ${RECEIVER_SERVICE_KEY}`);

    expect(res.status).toBe(201);
  });

  // A check that could not be made says nothing about the credential: 503, so the receiver
  // retries. Answered 401 it read as the receiver's own key having been revoked.
  it('fails closed with 503, not 401, when the Auth admin API is unreachable', async () => {
    const { backend, post } = setup();
    backend.fail('auth', { kind: 'network' });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });

  it('fails closed with 503, not 401, when the Auth admin API errors', async () => {
    const { backend, post } = setup();
    backend.fail('auth', { kind: 'http', status: 500, body: { msg: 'internal' } });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });

  it('still answers 401 when the Auth admin API refuses the credential', async () => {
    const { backend, post } = setup();
    backend.fail('auth', { kind: 'http', status: 403, body: { msg: 'forbidden' } });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(401);
    expectNothingMinted(backend);
  });
});

describe('api-keys-create: request validation', () => {
  it.each([
    ['no userId', { name: 'k' }],
    ['a numeric userId', { userId: 42 }],
    ['an empty userId', { userId: '' }],
  ])('rejects a body with %s with 400', async (_label, body) => {
    const { backend, post } = setup();

    const res = await post(body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'userId is required' });
    expectNothingMinted(backend);
  });

  it('treats a body that is not JSON as empty, so it fails on the missing userId', async () => {
    const { backend, post } = setup();

    const res = await post('{not json');

    expect(res.status).toBe(400);
    expectNothingMinted(backend);
  });

  it('answers 404 for a userId with no users row', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: 'no-such-user' });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found.' });
    expectNothingMinted(backend);
  });

  // TS20: a database failure must surface as 5xx, not 404, so the receiver can
  // distinguish an outage from a genuinely missing user and choose to retry.
  it('answers 503 and mints nothing when the user lookup fails with a database error', async () => {
    const { backend, post } = setup();
    backend.fail('select:users', { kind: 'http', status: 500, body: { message: 'db down' } });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });
});

describe('api-keys-create: organization resolution', () => {
  it('mints into the requested organization when the user is an active member of it', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, organizationId: GROWTH_ORG });

    expect(res.status).toBe(201);
    expect(backend.rows('api_keys')).toEqual([expect.objectContaining({ organization_id: GROWTH_ORG })]);
  });

  it('refuses an organization the user does not belong to, even one another user does', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, organizationId: ENTERPRISE_ORG });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'User is not an active member of that organization.' });
    expectNothingMinted(backend);
  });

  it.each(['invited', 'suspended', 'removed'])(
    'refuses an organization where the membership is %s',
    async (status) => {
      const tables = baseTables();
      tables.organization_memberships.push({ user_id: USER_ID, organization_id: ENTERPRISE_ORG, status });
      const { backend, post } = setup({ tables });

      const res = await post({ userId: USER_ID, organizationId: ENTERPRISE_ORG });

      expect(res.status).toBe(403);
      expectNothingMinted(backend);
    },
  );

  it('uses the user\'s active membership when no organization is requested', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    expect(backend.rows('api_keys')).toEqual([expect.objectContaining({ organization_id: GROWTH_ORG })]);
  });

  it('ignores inactive memberships when choosing the organization', async () => {
    const tables = baseTables();
    tables.organization_memberships = [
      { user_id: USER_ID, organization_id: ENTERPRISE_ORG, status: 'suspended' },
      { user_id: USER_ID, organization_id: GROWTH_ORG, status: 'active' },
    ];
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    expect(backend.rows('api_keys')).toEqual([expect.objectContaining({ organization_id: GROWTH_ORG })]);
  });

  it.each([
    ['no memberships', []],
    ['only an inactive membership', [{ user_id: USER_ID, organization_id: GROWTH_ORG, status: 'suspended' }]],
  ])('refuses a user with %s and no requested organization', async (_label, memberships) => {
    const tables = baseTables();
    tables.organization_memberships = memberships;
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'User has no organization. Contact support.' });
    expectNothingMinted(backend);
  });
});

describe('api-keys-create: organization resolution (TS21)', () => {
  it('prefers users.default_organization_id over the first active membership', async () => {
    const tables = baseTables();
    tables.users = [{ id: USER_ID, email: 'owner@example.com', tier: 'enterprise', default_organization_id: ENTERPRISE_ORG }];
    tables.organization_memberships = [
      { user_id: USER_ID, organization_id: GROWTH_ORG, status: 'active' },
      { user_id: USER_ID, organization_id: ENTERPRISE_ORG, status: 'active' },
    ];
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    expect(backend.rows('api_keys')).toEqual([expect.objectContaining({ organization_id: ENTERPRISE_ORG })]);
  });

  it('falls back to the oldest active membership when default_organization_id is absent', async () => {
    const tables = baseTables();
    tables.organization_memberships = [
      { user_id: USER_ID, organization_id: ENTERPRISE_ORG, status: 'active', created_at: '2020-06-01T00:00:00Z' },
      { user_id: USER_ID, organization_id: STARTER_ORG, status: 'active', created_at: '2020-01-01T00:00:00Z' },
    ];
    tables.organizations = [
      { id: STARTER_ORG, current_plan: 'starter' },
      { id: ENTERPRISE_ORG, current_plan: 'enterprise' },
    ];
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    // STARTER_ORG has the earliest created_at so it must win
    expect(backend.rows('api_keys')).toEqual([expect.objectContaining({ organization_id: STARTER_ORG })]);
  });

  it('falls back past an inactive default_organization_id to the oldest active membership', async () => {
    const tables = baseTables();
    tables.users = [{ id: USER_ID, email: 'owner@example.com', tier: 'enterprise', default_organization_id: ENTERPRISE_ORG }];
    tables.organization_memberships = [
      { user_id: USER_ID, organization_id: GROWTH_ORG, status: 'active', created_at: '2020-01-01T00:00:00Z' },
      { user_id: USER_ID, organization_id: ENTERPRISE_ORG, status: 'suspended' },
    ];
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    expect(backend.rows('api_keys')).toEqual([expect.objectContaining({ organization_id: GROWTH_ORG })]);
  });

  // TS20: a failed membership query is an outage, not "no membership", so it must not
  // become a 403 or silently fall through to another org.
  const MEMBERSHIPS_DOWN = { kind: 'http', status: 500, body: { message: 'db down' } } as const;

  it('answers 503 and mints nothing when the requested organization\'s membership lookup fails', async () => {
    const { backend, post } = setup();
    backend.fail('select:organization_memberships', MEMBERSHIPS_DOWN);

    const res = await post({ userId: USER_ID, organizationId: GROWTH_ORG });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });

  it('answers 503 rather than falling back to another org when the default org\'s membership lookup fails', async () => {
    const tables = baseTables();
    tables.users = [{ id: USER_ID, email: 'owner@example.com', tier: 'enterprise', default_organization_id: ENTERPRISE_ORG }];
    tables.organization_memberships = [
      { user_id: USER_ID, organization_id: GROWTH_ORG, status: 'active', created_at: '2020-01-01T00:00:00Z' },
      { user_id: USER_ID, organization_id: ENTERPRISE_ORG, status: 'active' },
    ];
    const { backend, post } = setup({ tables });
    // Only the default-org query fails; the fallback query would succeed with GROWTH_ORG.
    backend.fail('select:organization_memberships', MEMBERSHIPS_DOWN, 1);

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });

  it('answers 503 and mints nothing when the oldest-membership fallback lookup fails', async () => {
    const { backend, post } = setup();
    backend.fail('select:organization_memberships', MEMBERSHIPS_DOWN);

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });
});

describe('api-keys-create: tier', () => {
  it.each([
    ['growth', GROWTH_ORG],
    ['starter', STARTER_ORG],
    ['enterprise', ENTERPRISE_ORG],
  ])('mints a %s key for an org on that plan, everywhere the tier is recorded', async (plan, orgId) => {
    const tables = baseTables();
    tables.organization_memberships.push({ user_id: USER_ID, organization_id: orgId, status: 'active' });
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID, organizationId: orgId });
    const body = (await res.json()) as CreatedKey;

    expect(body.tier).toBe(plan);
    expect(backend.rows('api_keys')[0].tier).toBe(plan);
    expect(kvRecord(backend, body.token)?.tier).toBe(plan);
  });

  it('ignores a tier in the request body', async () => {
    const tables = baseTables();
    tables.organization_memberships.push({ user_id: USER_ID, organization_id: STARTER_ORG, status: 'active' });
    const { post } = setup({ tables });

    const res = await post({ userId: USER_ID, organizationId: STARTER_ORG, tier: 'enterprise' });

    expect(((await res.json()) as CreatedKey).tier).toBe('starter');
  });

  it('ignores users.tier, even when it names a higher plan than the org (UA11)', async () => {
    const tables = baseTables();
    tables.organization_memberships.push({ user_id: USER_ID, organization_id: STARTER_ORG, status: 'active' });
    const { post } = setup({ tables });

    const res = await post({ userId: USER_ID, organizationId: STARTER_ORG });

    expect(((await res.json()) as CreatedKey).tier).toBe('starter');
  });

  it.each([
    ['a plan that is not a key tier', 'free'],
    ['an empty plan', ''],
  ])('falls back to starter for %s', async (_label, plan) => {
    const tables = baseTables();
    tables.organizations = [{ id: GROWTH_ORG, current_plan: plan }];
    const { post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(((await res.json()) as CreatedKey).tier).toBe('starter');
  });

  it('falls back to starter when the organization row does not exist', async () => {
    const tables = baseTables();
    tables.organizations = [];
    const { post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    expect(((await res.json()) as CreatedKey).tier).toBe('starter');
  });

  // TS20: a database failure on the org lookup must surface as 5xx rather than
  // silently downgrading the key to starter tier.
  it('answers 503 and mints nothing when the organizations lookup fails', async () => {
    const { backend, post } = setup();
    backend.fail('select:organizations', { kind: 'http', status: 500, body: { message: 'db down' } });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expectNothingMinted(backend);
  });

  // TS21: current_plan comparison is case-insensitive; stripe-webhook writes the
  // plan as-is, but the UA04 trigger lower-cases before writing users.tier, so a
  // "Growth" or "ENTERPRISE" value in the DB must still produce the right tier.
  it.each([
    ['Growth', 'growth'],
    ['ENTERPRISE', 'enterprise'],
    ['STARTER', 'starter'],
  ])('treats a mixed-case plan "%s" as "%s"', async (plan, expectedTier) => {
    const tables = baseTables();
    tables.organizations = [{ id: GROWTH_ORG, current_plan: plan }];
    const { post } = setup({ tables });

    const res = await post({ userId: USER_ID });

    expect(((await res.json()) as CreatedKey).tier).toBe(expectedTier);
  });
});

describe('api-keys-create: the minted key', () => {
  it('returns a token the caller can use, and stores only its hash', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, name: 'CI key' });
    const body = (await res.json()) as CreatedKey;

    expect(res.status).toBe(201);
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(body.prefix).toBe(body.token.slice('obtk_'.length, 'obtk_'.length + 8));
    const [row] = backend.rows('api_keys');
    expect(row).toMatchObject({
      id: body.keyId,
      user_id: USER_ID,
      organization_id: GROWTH_ORG,
      prefix: body.prefix,
      hash: sha256Hex(body.token),
      name: 'CI key',
      tier: 'growth',
      status: 'active',
    });
    expect(JSON.stringify(row)).not.toContain(body.token);
  });

  it('answers with exactly the created key\'s fields', async () => {
    const { post } = setup();

    const res = await post({ userId: USER_ID, name: 'CI key' });

    expect(Object.keys(await res.json()).sort()).toEqual(['keyId', 'name', 'prefix', 'tier', 'token']);
  });

  it('mints a different token on every call', async () => {
    const { backend, post } = setup();

    const first = (await (await post({ userId: USER_ID })).json()) as CreatedKey;
    const second = (await (await post({ userId: USER_ID })).json()) as CreatedKey;

    expect(first.token).not.toBe(second.token);
    expect(backend.rows('api_keys')).toHaveLength(2);
  });

  it('syncs the key to the AUTH KV namespace under its hash, with the org the readers require', async () => {
    const { backend, post } = setup();

    const body = (await (await post({ userId: USER_ID })).json()) as CreatedKey;

    expect(kvRecord(backend, body.token)).toEqual({
      tier: 'growth',
      status: 'active',
      userId: USER_ID,
      keyId: body.keyId,
      prefix: body.prefix,
      organizationId: GROWTH_ORG,
    });
    const entry = backend.kvEntry(CF_ACCOUNT_ID, KV_NAMESPACE_ID, `apikey:${sha256Hex(body.token)}`);
    expect(entry?.value).not.toContain(body.token);
  });
});

describe('api-keys-create: key name', () => {
  it.each([
    ['absent', undefined, DEFAULT_NAME],
    ['not a string', 7, DEFAULT_NAME],
    // TS21: a whitespace-only name is truthy but trims to ""; fall back to "Default"
    // rather than storing an empty string.
    ['whitespace-only', '   ', DEFAULT_NAME],
    ['padded with spaces', '  deploy bot  ', 'deploy bot'],
    ['exactly the maximum length', 'n'.repeat(MAX_NAME_LENGTH), 'n'.repeat(MAX_NAME_LENGTH)],
    ['one past the maximum length', 'n'.repeat(MAX_NAME_LENGTH + 1), 'n'.repeat(MAX_NAME_LENGTH)],
  ])('stores the name when it is %s', async (_label, name, expected) => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, name });

    expect(((await res.json()) as CreatedKey).name).toBe(expected);
    expect(backend.rows('api_keys')[0].name).toBe(expected);
  });
});

describe('api-keys-create: downstream failures', () => {
  it.each(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'KV_NAMESPACE_ID'])(
    'refuses with 500 and writes no key row when %s is unset',
    async (name) => {
      const { backend, post } = setup({ env: { [name]: undefined } });

      const res = await post({ userId: USER_ID });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Server misconfigured: missing Cloudflare credentials' });
      expectNothingMinted(backend);
    },
  );

  it('answers 500 and syncs nothing to KV when the key row cannot be inserted', async () => {
    const { backend, post } = setup();
    backend.fail('insert:api_keys', {
      kind: 'http',
      status: 409,
      body: { code: '23505', message: 'duplicate key value violates unique constraint "api_keys_hash_key"' },
    });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain('duplicate key value');
    expectNothingMinted(backend);
  });

  it.each([
    ['rejects the write', { kind: 'http', status: 500, body: { success: false, errors: [{ code: 10001 }] } } as const],
    ['is unreachable', { kind: 'network' } as const],
  ])('answers 503, issues no token and revokes the row when KV %s on every attempt', async (_label, failure) => {
    const { backend, post } = setup();
    backend.fail('kv', failure);

    const res = await post({ userId: USER_ID });
    const body = (await res.json()) as Partial<CreatedKey> & { error?: string };

    expect(res.status).toBe(503);
    expect(body.token).toBeUndefined();
    expect(body.error).toContain('retry');
    expect(backend.rows('api_keys')).toHaveLength(1);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'revoked', revoked_at: expect.any(String) });
    expect(backend.kv.size).toBe(0);
  });

  it('retries a KV write that fails once, then issues the key', async () => {
    const { backend, post } = setup();
    backend.fail('kv', { kind: 'network' }, 1);

    const res = await post({ userId: USER_ID });
    const body = (await res.json()) as CreatedKey;

    expect(res.status).toBe(201);
    expect(kvRecord(backend, body.token)).toMatchObject({ status: 'active', organizationId: GROWTH_ORG });
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'active' });
  });

  it('still answers 503 when revoking the row after a KV failure also fails', async () => {
    const { backend, post } = setup();
    backend.fail('kv', { kind: 'network' });
    backend.fail('update:api_keys', { kind: 'http', status: 500, body: { message: 'update failed' } });

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(503);
    expect(backend.kv.size).toBe(0);
  });
});

// Per-attempt request ids (20261010000000_api_key_requests): the receiver sends one so that,
// having lost the response, it can abandon the attempt and revoke exactly the key it created.
describe('api-keys-create: request ids', () => {
  const REQUEST_ID = '3f2b8c1e-5d4a-4f6b-9c7d-1a2b3c4d5e6f';

  it.each([
    ['a non-UUID string', 'not-a-uuid'],
    ['a number', 42],
    ['an empty string', ''],
  ])('answers 400 and mints nothing for %s', async (_label, requestId) => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, requestId });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'requestId must be a UUID' });
    expectNothingMinted(backend);
    expect(backend.rows('api_key_requests')).toEqual([]);
  });

  it('creates through create_api_key_for_request and records which key the request made', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID });
    const body = (await res.json()) as CreatedKey;

    expect(res.status).toBe(201);
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(backend.rows('api_keys')).toHaveLength(1);
    expect(backend.rows('api_key_requests')).toEqual([
      { request_id: REQUEST_ID, api_key_id: body.keyId, abandoned_at: null },
    ]);
    expect(kvRecord(backend, body.token)).toMatchObject({ keyId: body.keyId, status: 'active', organizationId: GROWTH_ORG });
  });

  it('inserts directly, claiming no request, when no requestId is sent', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID });

    expect(res.status).toBe(201);
    expect(backend.rows('api_keys')).toHaveLength(1);
    expect(backend.rows('api_key_requests')).toEqual([]);
  });

  it('answers 409 and mints nothing when the caller already abandoned the request', async () => {
    const tables = baseTables();
    tables.api_key_requests = [{ request_id: REQUEST_ID, api_key_id: null, abandoned_at: '2026-10-10T00:00:00.000Z' }];
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'request abandoned' });
    expectNothingMinted(backend);
  });

  it('takes the KV record down and answers 409 when the key is revoked between insert and KV write', async () => {
    const { backend, post } = setup();
    backend.onKvPut = () => {
      for (const row of backend.rows('api_keys')) Object.assign(row, { status: 'revoked', revoked_at: '2026-10-10T00:00:00.000Z' });
    };

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'key revoked during creation' });
    expect(backend.kv.size).toBe(0);
    expect(backend.rows('api_keys')).toMatchObject([{ status: 'revoked' }]);
  });

  it('answers 503 to a requestId caller when the post-write status re-check fails, so it abandons and revokes', async () => {
    const { backend, post } = setup();
    backend.fail('select:api_keys', { kind: 'http', status: 500, body: { message: 'db down' } });

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'key status unconfirmed; retry' });
    expect(backend.rows('api_key_requests')).toMatchObject([{ request_id: REQUEST_ID, abandoned_at: null }]);
  });

  it('still returns the token to a direct caller when the post-write status re-check fails', async () => {
    const { backend, post } = setup();
    backend.fail('select:api_keys', { kind: 'http', status: 500, body: { message: 'db down' } });

    const res = await post({ userId: USER_ID });
    const body = (await res.json()) as CreatedKey;

    expect(res.status).toBe(201);
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(kvRecord(backend, body.token)).toMatchObject({ keyId: body.keyId });
  });

  it('answers 409 quota_exceeded and mints nothing when the org already holds keyLimit keys', async () => {
    const tables = baseTables();
    tables.api_keys = [
      { id: 'held-1', organization_id: GROWTH_ORG, status: 'active', hash: 'h1' },
      { id: 'held-2', organization_id: GROWTH_ORG, status: 'inactive', hash: 'h2' },
      { id: 'gone-1', organization_id: GROWTH_ORG, status: 'revoked', hash: 'h3' },
    ];
    const { backend, post } = setup({ tables });

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID, keyLimit: 2 });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'API key quota exceeded', code: 'quota_exceeded' });
    expect(backend.rows('api_keys')).toHaveLength(3);
    expect(backend.kv.size).toBe(0);
  });

  it('mints under keyLimit, counting only active and inactive keys', async () => {
    const tables = baseTables();
    tables.api_keys = [{ id: 'gone-1', organization_id: GROWTH_ORG, status: 'revoked', hash: 'h3' }];
    const { post } = setup({ tables });

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID, keyLimit: 1 });

    expect(res.status).toBe(201);
  });

  it.each([
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a string', '3'],
  ])('answers 400 and mints nothing for a keyLimit that is %s', async (_label, keyLimit) => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, requestId: REQUEST_ID, keyLimit });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'keyLimit must be a non-negative integer' });
    expectNothingMinted(backend);
  });

  it('answers 400 to a keyLimit without a requestId, which the direct insert could not enforce', async () => {
    const { backend, post } = setup();

    const res = await post({ userId: USER_ID, keyLimit: 3 });

    expect(res.status).toBe(400);
    expectNothingMinted(backend);
  });

  it('echoes the requestId in the 201 so the caller can tell its claim was honoured', async () => {
    const { post } = setup();

    const withId = (await (await post({ userId: USER_ID, requestId: REQUEST_ID })).json()) as Record<string, unknown>;
    const withoutId = (await (await setup().post({ userId: USER_ID })).json()) as Record<string, unknown>;

    expect(withId.requestId).toBe(REQUEST_ID);
    expect(withoutId).not.toHaveProperty('requestId');
  });
});
