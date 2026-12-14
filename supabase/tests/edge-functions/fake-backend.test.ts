/**
 * The fake answers as PostgREST over the migrations' schema would: a column no migration
 * defines is an error, and a unique constraint the migrations declare is enforced.
 */
import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { FAKE_SUPABASE_URL, FakeBackend, type Row } from './fake-backend';
import { tableSchema } from './migration-schema';

const SERVICE_KEY = 'sb_secret_test';
const HASH = 'a'.repeat(64);
const DIGEST = 'b'.repeat(64);
const PG_UNIQUE_VIOLATION = '23505';
const PG_UNDEFINED_COLUMN = '42703';
const PGRST_UNKNOWN_COLUMN = 'PGRST204';

const apiKey = (overrides: Row = {}): Row => ({
  id: 'key-1', user_id: 'user-1', organization_id: 'org-1', prefix: 'aaaaaaaa', hash: HASH,
  name: 'k', tier: 'starter', status: 'active', revoked_at: null, ...overrides,
});

function setup(tables: Record<string, Row[]> = {}) {
  const backend = new FakeBackend({ serviceKeys: [SERVICE_KEY], cloudflareToken: 'cf', tables });
  const db = createClient(FAKE_SUPABASE_URL, SERVICE_KEY, { global: { fetch: backend.fetch } });
  return { backend, db };
}

describe('fake backend: the schema comes from the migrations', () => {
  it('reads api_keys with its unique hash and (organization_id, prefix) keys', () => {
    const { columns, uniques } = tableSchema('api_keys');
    expect(columns).toEqual(expect.arrayContaining(['id', 'hash', 'prefix', 'organization_id', 'status', 'revoked_at']));
    expect(uniques.map((u) => u.name)).toEqual(expect.arrayContaining([
      'api_keys_pkey', 'api_keys_hash_key', 'api_keys_organization_id_prefix_key',
    ]));
  });

  it('refuses to seed a column no migration defines', () => {
    expect(() => setup({ api_keys: [apiKey({ secret: 'x' })] })).toThrow(/api_keys row has column secret/);
  });
});

describe('fake backend: unknown columns', () => {
  it('answers 42703 for a select naming an unknown column', async () => {
    const { db } = setup({ api_keys: [apiKey()] });

    const { error } = await db.from('api_keys').select('id, secret');

    expect(error?.code).toBe(PG_UNDEFINED_COLUMN);
  });

  it('answers 42703 for a filter on an unknown column', async () => {
    const { db } = setup({ api_keys: [apiKey()] });

    const { error } = await db.from('api_keys').select('id').eq('owner', 'user-1');

    expect(error?.code).toBe(PG_UNDEFINED_COLUMN);
  });

  it('answers PGRST204 for an insert or update naming an unknown column, and writes nothing', async () => {
    const { db, backend } = setup({ api_keys: [apiKey()] });

    const inserted = await db.from('api_keys').insert(apiKey({ id: 'key-2', hash: 'c'.repeat(64), secret: 'x' }));
    const updated = await db.from('api_keys').update({ secret: 'x' }).eq('id', 'key-1');

    expect(inserted.error?.code).toBe(PGRST_UNKNOWN_COLUMN);
    expect(updated.error?.code).toBe(PGRST_UNKNOWN_COLUMN);
    expect(backend.rows('api_keys')).toEqual([apiKey()]);
  });

  it('returns NULL for a known column a row never set', async () => {
    const { db } = setup({ api_keys: [apiKey()] });

    const { data } = await db.from('api_keys').select('id, expires_at').single();

    expect(data).toEqual({ id: 'key-1', expires_at: null });
  });
});

describe('fake backend: unique constraints', () => {
  it('refuses a second key with the same hash, naming api_keys_hash_key', async () => {
    const { db, backend } = setup({ api_keys: [apiKey()] });

    const { error } = await db.from('api_keys').insert(apiKey({ id: 'key-2', prefix: 'bbbbbbbb' }));

    expect(error?.code).toBe(PG_UNIQUE_VIOLATION);
    expect(error?.message).toContain('api_keys_hash_key');
    expect(backend.rows('api_keys')).toHaveLength(1);
  });

  it('refuses an update that makes two rows share a key', async () => {
    const { db } = setup({ api_keys: [apiKey(), apiKey({ id: 'key-2', prefix: 'bbbbbbbb', hash: 'c'.repeat(64) })] });

    const { error } = await db.from('api_keys').update({ prefix: 'aaaaaaaa' }).eq('id', 'key-2');

    expect(error?.message).toContain('api_keys_organization_id_prefix_key');
  });

  it('refuses the create RPC a hash already stored', async () => {
    const { db } = setup({ api_keys: [apiKey()] });

    const { error } = await db.rpc('create_api_key_for_request', {
      p_request_id: '00000000-0000-4000-8000-000000000001', p_user_id: 'user-2', p_organization_id: 'org-2',
      p_prefix: 'cccccccc', p_hash: HASH, p_name: 'k', p_tier: 'starter', p_key_limit: null,
    });

    expect(error?.code).toBe(PG_UNIQUE_VIOLATION);
  });

  it('lets NULLs repeat, as Postgres does', async () => {
    const { db } = setup({ organizations: [{ id: 'org-1', slug: 'a', stripe_customer_id: null }] });

    const { error } = await db.from('organizations').insert({ id: 'org-2', slug: 'b', stripe_customer_id: null });

    expect(error).toBeNull();
  });

  it('applies a partial index only to the rows it covers', async () => {
    const revoked = { id: 'pa-1', account_ref_digest: DIGEST, api_key_id: 'key-1', user_id: 'user-1', organization_id: 'org-1', revoked_at: '2026-01-01T00:00:00Z' };
    const { db } = setup({ provider_accounts: [revoked] });

    const rebind = await db.from('provider_accounts').insert({ ...revoked, id: 'pa-2', revoked_at: null });
    const twice = await db.from('provider_accounts').insert({ ...revoked, id: 'pa-3', revoked_at: null });

    expect(rebind.error).toBeNull();
    expect(twice.error?.message).toContain('provider_accounts_active_digest_key');
  });
});
