import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { FAKE_SUPABASE_URL, FakeBackend, type Row } from './fake-backend';
import { createApiKeysRevokeHandler } from '../../functions/api-keys-revoke/handler.ts';

const GATEWAY_SERVICE_KEY = 'sb_secret_gateway';
const PUBLISHABLE_KEY = 'sb_publishable_anon';
const USER_JWT = `header.${Buffer.from(JSON.stringify({ sub: 'auth0|user-1' })).toString('base64')}.signature`;
const UNKNOWN_KEY_ID = 'key-missing';
const AUTH_KV_VALUE = JSON.stringify({ status: 'active' });
const CF_ACCOUNT_ID = 'cf-account';
const CF_API_TOKEN = 'cf-kv-write-token';
const KV_NAMESPACE_ID = 'auth-kv-namespace';
const FUNCTION_URL = `${FAKE_SUPABASE_URL}/functions/v1/api-keys-revoke`;

const KEY_ID = 'key-1';
const KEY_HASH = 'key-hash';
const AUTH_KV_KEY = `apikey:${KEY_HASH}`;
const ACCOUNTS_KV_KEY = `apikey-accounts:${KEY_HASH}`;

const ENV: Record<string, string> = {
  SUPABASE_URL: FAKE_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: GATEWAY_SERVICE_KEY,
  CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN: CF_API_TOKEN,
  KV_NAMESPACE_ID,
};

type RevokeRequest = { authorization?: string | null; keyId?: string };

function setup(options: { accountsRecord?: boolean; env?: Record<string, string | undefined> } = {}) {
  const tables: Record<string, Row[]> = {
    api_keys: [{ id: KEY_ID, hash: KEY_HASH, status: 'active', revoked_at: null }],
  };
  const backend = new FakeBackend({ serviceKeys: [GATEWAY_SERVICE_KEY], cloudflareToken: CF_API_TOKEN, tables });
  backend.seedKv(CF_ACCOUNT_ID, KV_NAMESPACE_ID, AUTH_KV_KEY, AUTH_KV_VALUE);
  if (options.accountsRecord ?? true) {
    backend.seedKv(CF_ACCOUNT_ID, KV_NAMESPACE_ID, ACCOUNTS_KV_KEY,
      JSON.stringify({ keyBinding: 'one-to-one', accountDigests: ['a'.repeat(64)] }));
  }
  const env = { ...ENV, ...options.env };
  const handler = createApiKeysRevokeHandler({ env: (name) => env[name], fetch: backend.fetch, createClient });
  const revoke = ({ authorization = `Bearer ${GATEWAY_SERVICE_KEY}`, keyId = KEY_ID }: RevokeRequest = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authorization !== null) headers.Authorization = authorization;
    return handler(new Request(FUNCTION_URL, { method: 'POST', headers, body: JSON.stringify({ keyId }) }));
  };
  const kvValue = (key: string) => backend.kvEntry(CF_ACCOUNT_ID, KV_NAMESPACE_ID, key)?.value;
  return { backend, revoke, kvValue };
}

describe('api-keys-revoke: KV records', () => {
  it("deletes the key's auth record and its provider-accounts record", async () => {
    const { revoke, backend, kvValue } = setup();

    const res = await revoke();

    expect(res.status).toBe(200);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'revoked', revoked_at: expect.any(String) });
    expect(kvValue(AUTH_KV_KEY)).toBeUndefined();
    expect(kvValue(ACCOUNTS_KV_KEY)).toBeUndefined();
  });

  it('revokes a key that never had a provider-accounts record', async () => {
    const { revoke, kvValue } = setup({ accountsRecord: false });

    const res = await revoke();

    expect(res.status).toBe(200);
    expect(kvValue(AUTH_KV_KEY)).toBeUndefined();
  });

  it('answers 500 when a KV delete fails, and a retry deletes both records', async () => {
    const { revoke, backend, kvValue } = setup();
    backend.fail('kv-delete', { kind: 'http', status: 500, body: { success: false } }, 1);

    const first = await revoke();

    expect(first.status).toBe(500);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'revoked' });
    expect(kvValue(ACCOUNTS_KV_KEY)).toBeDefined();

    const retry = await revoke();

    expect(retry.status).toBe(200);
    expect(kvValue(AUTH_KV_KEY)).toBeUndefined();
    expect(kvValue(ACCOUNTS_KV_KEY)).toBeUndefined();
  });
});

// verify_jwt = false: the function's own service-credential check is the only gate.
describe('api-keys-revoke: trust boundary', () => {
  it.each([
    ['no credential', null],
    ["a user's own JWT", `Bearer ${USER_JWT}`],
    ['a publishable key', `Bearer ${PUBLISHABLE_KEY}`],
    ['an empty bearer', 'Bearer '],
  ])('refuses %s with 401 and changes nothing', async (_label, authorization) => {
    const { revoke, backend, kvValue } = setup();

    const res = await revoke({ authorization });

    expect(res.status).toBe(401);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'active', revoked_at: null });
    expect(kvValue(AUTH_KV_KEY)).toBe(AUTH_KV_VALUE);
  });

  // 503, not 401: a 401 reads as the caller's own key having been revoked, so it is not retried
  // and the AUTH KV record stays live (_shared/edge.ts checkServiceCredential).
  it('answers 503 when the credential check cannot reach the Auth admin API', async () => {
    const { revoke, backend, kvValue } = setup();
    backend.fail('auth', { kind: 'network' });

    const res = await revoke();

    expect(res.status).toBe(503);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'active' });
    expect(kvValue(AUTH_KV_KEY)).toBe(AUTH_KV_VALUE);
  });
});

describe('api-keys-revoke: which key', () => {
  // The api-gateway maps this answer to its own 404 (workers/api-gateway/src/routes/api-keys.ts).
  it('answers 404 with "Key not found" for an unknown key and touches no KV record', async () => {
    const { revoke, kvValue } = setup();

    const res = await revoke({ keyId: UNKNOWN_KEY_ID });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Key not found' });
    expect(kvValue(AUTH_KV_KEY)).toBe(AUTH_KV_VALUE);
  });
});

describe('api-keys-revoke: database failures', () => {
  // Only PGRST116 means "no such key". Anything else is the database, which the caller must
  // be able to tell apart from a missing key, since only one of them is worth retrying.
  it('answers 503, not 404, on a 500 from PostgREST reading the key, and touches nothing', async () => {
    const { revoke, backend, kvValue } = setup();
    backend.fail('select:api_keys', { kind: 'http', status: 500, body: { code: 'XX000', message: 'boom' } });

    const res = await revoke();

    expect(res.status).toBe(503);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'active', revoked_at: null });
    expect(kvValue(AUTH_KV_KEY)).toBe(AUTH_KV_VALUE);
  });
});

describe('api-keys-revoke: configuration', () => {
  it.each(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'KV_NAMESPACE_ID'])(
    'answers 500 without %s before revoking the row, so it never leaves the KV record live',
    async (missing) => {
      const { revoke, backend } = setup({ env: { [missing]: undefined } });

      const res = await revoke();

      expect(res.status).toBe(500);
      expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'active', revoked_at: null });
    },
  );
});
