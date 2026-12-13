import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { FAKE_SUPABASE_URL, FakeBackend, type Row } from './fake-backend';
import { createApiKeysRevokeHandler } from '../../functions/api-keys-revoke/handler.ts';

const GATEWAY_SERVICE_KEY = 'sb_secret_gateway';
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

function setup(options: { accountsRecord?: boolean } = {}) {
  const tables: Record<string, Row[]> = {
    api_keys: [{ id: KEY_ID, hash: KEY_HASH, status: 'active', revoked_at: null }],
  };
  const backend = new FakeBackend({ serviceKeys: [GATEWAY_SERVICE_KEY], cloudflareToken: CF_API_TOKEN, tables });
  backend.seedKv(CF_ACCOUNT_ID, KV_NAMESPACE_ID, AUTH_KV_KEY, JSON.stringify({ status: 'active' }));
  if (options.accountsRecord ?? true) {
    backend.seedKv(CF_ACCOUNT_ID, KV_NAMESPACE_ID, ACCOUNTS_KV_KEY,
      JSON.stringify({ keyBinding: 'one-to-one', accountDigests: ['a'.repeat(64)] }));
  }
  const handler = createApiKeysRevokeHandler({ env: (name) => ENV[name], fetch: backend.fetch, createClient });
  const revoke = () => handler(new Request(FUNCTION_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GATEWAY_SERVICE_KEY}` },
    body: JSON.stringify({ keyId: KEY_ID }),
  }));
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
