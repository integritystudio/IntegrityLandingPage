import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { FAKE_SUPABASE_URL, FakeBackend, type Row } from './fake-backend';
import { createProviderAccountsHandler } from '../../functions/provider-accounts/handler.ts';

// Server-to-server: api-provisioning-receiver calls with its own sb_secret_ key.
const EDGE_RUNTIME_SERVICE_KEY = 'legacy-service-role-jwt';
const RECEIVER_SERVICE_KEY = 'sb_secret_receiver';
const PUBLISHABLE_KEY = 'sb_publishable_anon';

const CF_ACCOUNT_ID = 'cf-account';
const CF_API_TOKEN = 'cf-kv-write-token';
const KV_NAMESPACE_ID = 'auth-kv-namespace';

const FUNCTION_URL = `${FAKE_SUPABASE_URL}/functions/v1/provider-accounts`;

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';
const SOLO_ORG = 'org-one-to-one';
const SHARED_ORG = 'org-many-to-one';
const ONE_TO_ONE = 'one-to-one';
const MANY_TO_ONE = 'many-to-one';

const ACCOUNT_ALREADY_BOUND = 'provider_account_already_bound';
const KEY_ALREADY_BOUND = 'provider_account_key_already_bound';
const ACCOUNT_NOT_FOUND = 'provider_account_not_found';

const TOKEN_PATTERN = /^obtk_[0-9a-f]{64}$/;
const API_KEY_KV_PREFIX = 'apikey:';
const ACCOUNTS_KV_PREFIX = 'apikey-accounts:';

const BASE_ENV: Record<string, string> = {
  SUPABASE_URL: FAKE_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: EDGE_RUNTIME_SERVICE_KEY,
  CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN: CF_API_TOKEN,
  KV_NAMESPACE_ID,
};

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
const PERSONAL = sha256Hex('personal-account');
const WORK = sha256Hex('work-account');
const THIRD = sha256Hex('third-account');

/**
 * USER_ID defaults to SOLO_ORG (one-to-one, its owner) and is also an active admin of SHARED_ORG
 * (many-to-one). OTHER_USER_ID is a member of SHARED_ORG only.
 */
function baseTables(): Record<string, Row[]> {
  return {
    users: [
      { id: USER_ID, default_organization_id: SOLO_ORG },
      { id: OTHER_USER_ID, default_organization_id: SHARED_ORG },
    ],
    organizations: [
      { id: SOLO_ORG, current_plan: 'growth', key_binding_policy: ONE_TO_ONE },
      { id: SHARED_ORG, current_plan: 'starter', key_binding_policy: MANY_TO_ONE },
    ],
    organization_memberships: [
      { user_id: USER_ID, organization_id: SOLO_ORG, role: 'owner', status: 'active', created_at: '2026-01-01' },
      { user_id: USER_ID, organization_id: SHARED_ORG, role: 'admin', status: 'active', created_at: '2026-01-02' },
      { user_id: OTHER_USER_ID, organization_id: SHARED_ORG, role: 'member', status: 'active', created_at: '2026-01-01' },
    ],
    api_keys: [],
    provider_accounts: [],
  };
}

function setup(env: Record<string, string | undefined> = {}) {
  const backend = new FakeBackend({
    serviceKeys: [EDGE_RUNTIME_SERVICE_KEY, RECEIVER_SERVICE_KEY],
    cloudflareToken: CF_API_TOKEN,
    tables: baseTables(),
  });
  const mergedEnv = { ...BASE_ENV, ...env };
  const handler = createProviderAccountsHandler({
    env: (name) => mergedEnv[name],
    fetch: backend.fetch,
    createClient,
  });

  const post = (body: unknown, authorization: string | null = `Bearer ${RECEIVER_SERVICE_KEY}`) =>
    handler(new Request(FUNCTION_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authorization === null ? {} : { Authorization: authorization }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }));
  const kvJson = (key: string) => {
    const entry = backend.kvEntry(CF_ACCOUNT_ID, KV_NAMESPACE_ID, key);
    return entry && JSON.parse(entry.value);
  };
  const accountsRecord = (token: string) => kvJson(`${ACCOUNTS_KV_PREFIX}${sha256Hex(token)}`);
  const authRecord = (token: string) => kvJson(`${API_KEY_KV_PREFIX}${sha256Hex(token)}`);
  const keyRow = (id: string) => backend.rows('api_keys').find((row) => row.id === id);
  const activeBindings = () => backend.rows('provider_accounts').filter((row) => !row.revoked_at);

  const enrol = async (fields: Record<string, unknown> = {}) => {
    const res = await post({ action: 'enrol', userId: USER_ID, accountRefDigest: PERSONAL, ...fields });
    return { res, body: await res.json() };
  };

  return { backend, post, kvJson, accountsRecord, authRecord, keyRow, activeBindings, enrol };
}

describe('provider-accounts: trust boundary and request shape', () => {
  it.each([
    ['no credential', null],
    ['a publishable key', `Bearer ${PUBLISHABLE_KEY}`],
  ])('refuses %s with 401 and mints nothing', async (_label, authorization) => {
    const { post, backend } = setup();

    const res = await post({ action: 'enrol', userId: USER_ID, accountRefDigest: PERSONAL }, authorization);

    expect(res.status).toBe(401);
    expect(backend.rows('api_keys')).toEqual([]);
  });

  it('answers 503 when the credential cannot be verified', async () => {
    const { post, backend } = setup();
    backend.fail('auth', { kind: 'network' });

    const res = await post({ action: 'list', userId: USER_ID });

    expect(res.status).toBe(503);
  });

  it.each([
    ['invalid JSON', '{not json', 'Invalid JSON body'],
    ['an unknown action', { action: 'rebind', userId: USER_ID }, 'action must be one of enrol, share, list, unbind, rotate, set_policy, split'],
    ['a missing userId', { action: 'list' }, 'userId is required'],
    ['an uppercase digest', { action: 'enrol', userId: USER_ID, accountRefDigest: PERSONAL.toUpperCase() },
      'accountRefDigest must be 64 lowercase hex characters'],
    ['a short shareKeyOf', { action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: 'abc' },
      'shareKeyOf must be 64 lowercase hex characters'],
    ['a non-boolean revokeKey', { action: 'unbind', userId: USER_ID, accountRefDigest: PERSONAL, revokeKey: 'yes' },
      'revokeKey must be a boolean'],
  ])('answers 400 to %s', async (_label, body, message) => {
    const { post } = setup();

    const res = await post(body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
  });
});

describe('provider-accounts: enrol', () => {
  it('mints a key, binds the digest and writes both KV records', async () => {
    const { enrol, authRecord, accountsRecord, keyRow, activeBindings } = setup();

    const { res, body } = await enrol({ label: '  Personal Claude  ' });

    expect(res.status).toBe(201);
    expect(Object.keys(body).sort()).toEqual(
      ['accountRefDigest', 'keyBinding', 'keyId', 'organizationId', 'prefix', 'tier', 'token'],
    );
    expect(body).toMatchObject({
      accountRefDigest: PERSONAL,
      keyBinding: ONE_TO_ONE,
      organizationId: SOLO_ORG,
      tier: 'growth',
    });
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(keyRow(body.keyId)).toMatchObject({ status: 'active', hash: sha256Hex(body.token), name: 'Personal Claude' });
    expect(authRecord(body.token)).toMatchObject({ status: 'active', keyId: body.keyId, organizationId: SOLO_ORG });
    expect(accountsRecord(body.token)).toEqual({ keyBinding: ONE_TO_ONE, accountDigests: [PERSONAL] });
    expect(activeBindings()).toEqual([expect.objectContaining({
      account_ref_digest: PERSONAL,
      api_key_id: body.keyId,
      user_id: USER_ID,
      organization_id: SOLO_ORG,
      label: 'Personal Claude',
    })]);
  });

  it("reports the org's many-to-one policy when enrolled into it", async () => {
    const { enrol, accountsRecord } = setup();

    const { body } = await enrol({ organizationId: SHARED_ORG });

    expect(body.keyBinding).toBe(MANY_TO_ONE);
    expect(accountsRecord(body.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL] });
  });

  it('answers 409 with a distinct code, and mints nothing, for a digest that is already bound', async () => {
    const { enrol, backend } = setup();
    await enrol();
    const kvBefore = backend.kv.size;

    const { res, body } = await enrol();

    expect(res.status).toBe(409);
    expect(body.code).toBe(ACCOUNT_ALREADY_BOUND);
    expect(backend.rows('api_keys')).toHaveLength(1);
    expect(backend.kv.size).toBe(kvBefore);
  });

  it('revokes the minted key when a racing bind takes the digest first', async () => {
    const { enrol, backend, activeBindings } = setup();
    backend.onKvPut = (key) => {
      if (!key.startsWith(API_KEY_KV_PREFIX)) return;
      backend.onKvPut = null;
      backend.tables.set('provider_accounts', [
        { id: 'racer', account_ref_digest: PERSONAL, api_key_id: 'other-key', user_id: OTHER_USER_ID, revoked_at: null },
      ]);
    };

    const { res, body } = await enrol();

    expect(res.status).toBe(409);
    expect(body.code).toBe(ACCOUNT_ALREADY_BOUND);
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'revoked' });
    expect(backend.kv.size).toBe(0);
    expect(activeBindings().map((row) => row.id)).toEqual(['racer']);
  });

  it('revokes the minted key and deletes its KV record when the bind fails', async () => {
    const { enrol, backend } = setup();
    backend.fail('rpc:bind_provider_account', { kind: 'http', status: 500, body: { message: 'db down' } });

    const { res, body } = await enrol();

    expect(res.status).toBe(500);
    expect(body.token).toBeUndefined();
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'revoked', revoked_at: expect.any(String) });
    expect(backend.kv.size).toBe(0);
  });

  it('takes the key and its binding back down when the accounts record cannot be written', async () => {
    const { enrol, backend, activeBindings } = setup();
    backend.onKvPut = (key) => {
      if (key.startsWith(API_KEY_KV_PREFIX)) backend.fail('kv', { kind: 'network' });
    };

    const { res, body } = await enrol();

    expect(res.status).toBe(503);
    expect(body.token).toBeUndefined();
    expect(backend.rows('api_keys')[0]).toMatchObject({ status: 'revoked' });
    expect(activeBindings()).toEqual([]);
    expect(backend.kv.size).toBe(0);
  });

  it("passes the mint's refusals through: an org the user is not in", async () => {
    const { enrol, backend } = setup();

    const { res } = await enrol({ organizationId: 'org-unknown' });

    expect(res.status).toBe(403);
    expect(backend.rows('api_keys')).toEqual([]);
  });
});

describe('provider-accounts: share', () => {
  it('binds a second digest to the same key under many-to-one and rewrites the accounts record', async () => {
    const { post, enrol, accountsRecord, activeBindings } = setup();
    const { body: enrolled } = await enrol({ organizationId: SHARED_ORG });

    const res = await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL, label: 'Work' });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body).toEqual({
      keyId: enrolled.keyId,
      prefix: enrolled.prefix,
      tier: enrolled.tier,
      organizationId: SHARED_ORG,
      accountRefDigest: WORK,
      keyBinding: MANY_TO_ONE,
    });
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL, WORK] });
    expect(activeBindings().map((row) => row.api_key_id)).toEqual([enrolled.keyId, enrolled.keyId]);
  });

  it('refuses under one-to-one with the key-already-bound code', async () => {
    const { post, enrol, accountsRecord, activeBindings } = setup();
    const { body: enrolled } = await enrol();

    const res = await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(KEY_ALREADY_BOUND);
    expect(activeBindings()).toHaveLength(1);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: ONE_TO_ONE, accountDigests: [PERSONAL] });
  });

  it("refuses another user's key, as not found", async () => {
    const { post, activeBindings } = setup();
    await post({ action: 'enrol', userId: OTHER_USER_ID, accountRefDigest: WORK });

    const res = await post({ action: 'share', userId: USER_ID, accountRefDigest: PERSONAL, shareKeyOf: WORK });

    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe(ACCOUNT_NOT_FOUND);
    expect(activeBindings().map((row) => row.account_ref_digest)).toEqual([WORK]);
  });

  it('answers 409 with the account code for a digest bound elsewhere', async () => {
    const { post, enrol } = setup();
    await enrol({ organizationId: SHARED_ORG });
    await post({ action: 'enrol', userId: USER_ID, accountRefDigest: WORK });

    const res = await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(ACCOUNT_ALREADY_BOUND);
  });

  it('revokes the new binding when the accounts record cannot be rewritten', async () => {
    const { post, enrol, backend, accountsRecord, activeBindings } = setup();
    const { body: enrolled } = await enrol({ organizationId: SHARED_ORG });
    backend.fail('kv', { kind: 'network' });

    const res = await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });

    expect(res.status).toBe(503);
    expect(activeBindings().map((row) => row.account_ref_digest)).toEqual([PERSONAL]);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL] });
  });
});

describe('provider-accounts: list', () => {
  it("returns the user's active bindings only", async () => {
    const { post, enrol } = setup();
    const { body: shared } = await enrol({ organizationId: SHARED_ORG, label: 'Personal' });
    await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });
    await post({ action: 'enrol', userId: USER_ID, accountRefDigest: THIRD });
    await post({ action: 'unbind', userId: USER_ID, accountRefDigest: THIRD });
    await post({ action: 'enrol', userId: OTHER_USER_ID, accountRefDigest: THIRD });

    const res = await post({ action: 'list', userId: USER_ID });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      bindings: [
        {
          accountRefDigest: PERSONAL,
          keyId: shared.keyId,
          prefix: shared.prefix,
          organizationId: SHARED_ORG,
          label: 'Personal',
          keyBinding: MANY_TO_ONE,
          createdAt: expect.any(String),
        },
        expect.objectContaining({ accountRefDigest: WORK, keyId: shared.keyId, label: null }),
      ],
    });
  });

  it('returns an empty list for a user with no bindings', async () => {
    const { post } = setup();

    const res = await post({ action: 'list', userId: USER_ID });

    expect(await res.json()).toEqual({ bindings: [] });
  });
});

describe('provider-accounts: unbind', () => {
  async function sharedPair() {
    const context = setup();
    const { body: enrolled } = await context.enrol({ organizationId: SHARED_ORG });
    await context.post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });
    return { ...context, enrolled };
  }

  it('rewrites the accounts record with the digests that remain, and keeps the key', async () => {
    const { post, enrolled, accountsRecord, keyRow, activeBindings } = await sharedPair();

    const res = await post({ action: 'unbind', userId: USER_ID, accountRefDigest: PERSONAL, revokeKey: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unbound: true, accountRefDigest: PERSONAL, keyId: enrolled.keyId, keyRevoked: false });
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [WORK] });
    expect(activeBindings().map((row) => row.account_ref_digest)).toEqual([WORK]);
    expect(keyRow(enrolled.keyId)?.status).toBe('active');
  });

  it('deletes the accounts record with the last digest, and keeps the key without revokeKey', async () => {
    const { post, enrol, accountsRecord, authRecord, keyRow } = setup();
    const { body: enrolled } = await enrol();

    const res = await post({ action: 'unbind', userId: USER_ID, accountRefDigest: PERSONAL });

    expect((await res.json()).keyRevoked).toBe(false);
    expect(accountsRecord(enrolled.token)).toBeUndefined();
    expect(authRecord(enrolled.token)).toBeDefined();
    expect(keyRow(enrolled.keyId)?.status).toBe('active');
  });

  it('revokes the key once no binding remains on it, when asked', async () => {
    const { post, enrolled, accountsRecord, authRecord, keyRow } = await sharedPair();
    await post({ action: 'unbind', userId: USER_ID, accountRefDigest: WORK, revokeKey: true });

    const res = await post({ action: 'unbind', userId: USER_ID, accountRefDigest: PERSONAL, revokeKey: true });

    expect((await res.json()).keyRevoked).toBe(true);
    expect(keyRow(enrolled.keyId)).toMatchObject({ status: 'revoked', revoked_at: expect.any(String) });
    expect(authRecord(enrolled.token)).toBeUndefined();
    expect(accountsRecord(enrolled.token)).toBeUndefined();
  });

  it("answers 404 for another user's digest and changes nothing", async () => {
    const { post, enrol, accountsRecord, activeBindings } = setup();
    const { body: enrolled } = await enrol();

    const res = await post({ action: 'unbind', userId: OTHER_USER_ID, accountRefDigest: PERSONAL, revokeKey: true });

    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe(ACCOUNT_NOT_FOUND);
    expect(activeBindings()).toHaveLength(1);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: ONE_TO_ONE, accountDigests: [PERSONAL] });
  });

  it('answers 503 and leaves the binding active when the accounts record cannot be changed', async () => {
    const { post, enrolled, backend, accountsRecord, activeBindings } = await sharedPair();
    backend.fail('kv', { kind: 'network' });

    const res = await post({ action: 'unbind', userId: USER_ID, accountRefDigest: PERSONAL });

    expect(res.status).toBe(503);
    expect(activeBindings()).toHaveLength(2);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL, WORK] });
  });
});

describe('provider-accounts: rotate', () => {
  it('replaces the bound key, moves the binding and retires the old key everywhere', async () => {
    const { post, enrol, accountsRecord, authRecord, keyRow, activeBindings } = setup();
    const { body: enrolled } = await enrol();

    const res = await post({ action: 'rotate', userId: USER_ID, accountRefDigest: PERSONAL });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body).toMatchObject({
      previousKeyId: enrolled.keyId,
      organizationId: SOLO_ORG,
      accountRefDigest: PERSONAL,
      accountRefDigests: [PERSONAL],
      keyBinding: ONE_TO_ONE,
    });
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(body.warning).toBeUndefined();
    expect(activeBindings().map((row) => row.api_key_id)).toEqual([body.keyId]);
    expect(keyRow(enrolled.keyId)?.status).toBe('revoked');
    expect(authRecord(enrolled.token)).toBeUndefined();
    expect(accountsRecord(enrolled.token)).toBeUndefined();
    expect(authRecord(body.token)).toMatchObject({ organizationId: SOLO_ORG, keyId: body.keyId });
    expect(accountsRecord(body.token)).toEqual({ keyBinding: ONE_TO_ONE, accountDigests: [PERSONAL] });
  });

  it('moves every account sharing the key under many-to-one', async () => {
    const { post, enrol, accountsRecord, activeBindings } = setup();
    await enrol({ organizationId: SHARED_ORG });
    await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });

    const res = await post({ action: 'rotate', userId: USER_ID, accountRefDigest: WORK });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.accountRefDigests).toEqual([PERSONAL, WORK]);
    expect(body.keyBinding).toBe(MANY_TO_ONE);
    expect(activeBindings().map((row) => row.api_key_id)).toEqual([body.keyId, body.keyId]);
    expect(accountsRecord(body.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL, WORK] });
  });

  it.each([
    ['another user', OTHER_USER_ID, PERSONAL],
    ['an unbound digest', USER_ID, THIRD],
  ])('answers 404 for %s and changes nothing', async (_label, userId, digest) => {
    const { post, enrol, keyRow, activeBindings } = setup();
    const { body: enrolled } = await enrol();

    const res = await post({ action: 'rotate', userId, accountRefDigest: digest });

    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe(ACCOUNT_NOT_FOUND);
    expect(keyRow(enrolled.keyId)?.status).toBe('active');
    expect(activeBindings().map((row) => row.api_key_id)).toEqual([enrolled.keyId]);
  });

  it('leaves the old key and its binding working when the binding cannot be moved', async () => {
    const { post, enrol, backend, authRecord, keyRow, activeBindings } = setup();
    const { body: enrolled } = await enrol();
    backend.fail('update:provider_accounts', { kind: 'http', status: 500, body: { message: 'db down' } });

    const res = await post({ action: 'rotate', userId: USER_ID, accountRefDigest: PERSONAL });

    expect(res.status).toBe(500);
    expect((await res.json()).token).toBeUndefined();
    expect(keyRow(enrolled.keyId)?.status).toBe('active');
    expect(authRecord(enrolled.token)).toBeDefined();
    expect(activeBindings().map((row) => row.api_key_id)).toEqual([enrolled.keyId]);
    expect(backend.rows('api_keys').filter((row) => row.status === 'active')).toHaveLength(1);
  });
});

describe('provider-accounts: set_policy', () => {
  const POLICY_FORBIDDEN = 'key_binding_policy_forbidden';
  const POLICY_KEY_SHARED = 'key_binding_policy_key_shared';
  const policyOf = (backend: FakeBackend, org: string) => backend.rows('organizations').find((row) => row.id === org)?.key_binding_policy;

  it('lets an admin return an org to one-to-one once no key is shared, and rewrites the accounts records', async () => {
    const { post, enrol, backend, accountsRecord } = setup();
    const { body: enrolled } = await enrol({ organizationId: SHARED_ORG });

    const res = await post({ action: 'set_policy', userId: USER_ID, organizationId: SHARED_ORG, keyBinding: ONE_TO_ONE });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ organizationId: SHARED_ORG, keyBinding: ONE_TO_ONE, keysSynced: 1 });
    expect(policyOf(backend, SHARED_ORG)).toBe(ONE_TO_ONE);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: ONE_TO_ONE, accountDigests: [PERSONAL] });
  });

  it('refuses one-to-one while a key is shared, and changes nothing', async () => {
    const { post, enrol, backend, accountsRecord } = setup();
    const { body: enrolled } = await enrol({ organizationId: SHARED_ORG });
    await post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL });

    const res = await post({ action: 'set_policy', userId: USER_ID, organizationId: SHARED_ORG, keyBinding: ONE_TO_ONE });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(POLICY_KEY_SHARED);
    expect(policyOf(backend, SHARED_ORG)).toBe(MANY_TO_ONE);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL, WORK] });
  });

  it('refuses a member with 403', async () => {
    const { post, backend } = setup();

    const res = await post({ action: 'set_policy', userId: OTHER_USER_ID, organizationId: SHARED_ORG, keyBinding: ONE_TO_ONE });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe(POLICY_FORBIDDEN);
    expect(policyOf(backend, SHARED_ORG)).toBe(MANY_TO_ONE);
  });

  it('answers 400 to a policy that is neither', async () => {
    const { post } = setup();
    const res = await post({ action: 'set_policy', userId: USER_ID, organizationId: SOLO_ORG, keyBinding: 'one-to-many' });
    expect(res.status).toBe(400);
  });

  it('answers 503 when an accounts record cannot be rewritten, and a repeat finishes the job', async () => {
    const { post, enrol, backend, accountsRecord } = setup();
    const { body: enrolled } = await enrol();
    const KV_PUT_ATTEMPTS = 2;
    backend.fail('kv', { kind: 'network' }, KV_PUT_ATTEMPTS);

    const first = await post({ action: 'set_policy', userId: USER_ID, organizationId: SOLO_ORG, keyBinding: MANY_TO_ONE });
    const second = await post({ action: 'set_policy', userId: USER_ID, organizationId: SOLO_ORG, keyBinding: MANY_TO_ONE });

    expect(first.status).toBe(503);
    expect(second.status).toBe(200);
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL] });
  });
});

describe('provider-accounts: split', () => {
  async function sharedTrio() {
    const context = setup();
    const { body: enrolled } = await context.enrol({ organizationId: SHARED_ORG });
    await context.post({ action: 'share', userId: USER_ID, accountRefDigest: WORK, shareKeyOf: PERSONAL, label: 'Work' });
    await context.post({ action: 'share', userId: USER_ID, accountRefDigest: THIRD, shareKeyOf: PERSONAL });
    return { ...context, enrolled };
  }
  const keyOf = (rows: Row[], digest: string) => rows.find((row) => row.account_ref_digest === digest)?.api_key_id;

  it('keeps the oldest binding on the key and gives every other one its own', async () => {
    const { post, enrolled, accountsRecord, authRecord, keyRow, activeBindings } = await sharedTrio();

    const res = await post({ action: 'split', userId: USER_ID, accountRefDigest: WORK });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body).toMatchObject({ keyId: enrolled.keyId, organizationId: SHARED_ORG, accountRefDigest: PERSONAL });
    expect(body.keys.map((key: { accountRefDigest: string }) => key.accountRefDigest)).toEqual([WORK, THIRD]);
    const bindings = activeBindings();
    expect(keyOf(bindings, PERSONAL)).toBe(enrolled.keyId);
    for (const key of body.keys) {
      expect(key.token).toMatch(TOKEN_PATTERN);
      expect(keyOf(bindings, key.accountRefDigest)).toBe(key.keyId);
      expect(authRecord(key.token)).toMatchObject({ keyId: key.keyId, organizationId: SHARED_ORG });
      expect(accountsRecord(key.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [key.accountRefDigest] });
    }
    expect(keyRow(body.keys[0].keyId)?.name).toBe('Work');
    expect(accountsRecord(enrolled.token)).toEqual({ keyBinding: MANY_TO_ONE, accountDigests: [PERSONAL] });
    expect(body.warning).toBeUndefined();
  });

  it('lets the org return to one-to-one afterwards', async () => {
    const { post } = await sharedTrio();
    await post({ action: 'split', userId: USER_ID, accountRefDigest: PERSONAL });

    const res = await post({ action: 'set_policy', userId: USER_ID, organizationId: SHARED_ORG, keyBinding: ONE_TO_ONE });

    expect(res.status).toBe(200);
  });

  it('mints nothing for a key that carries one binding', async () => {
    const { post, enrol, backend } = setup();
    const { body: enrolled } = await enrol();

    const res = await post({ action: 'split', userId: USER_ID, accountRefDigest: PERSONAL });

    expect(res.status).toBe(200);
    expect((await res.json()).keys).toEqual([]);
    expect(backend.rows('api_keys').map((row) => row.id)).toEqual([enrolled.keyId]);
  });

  it("answers 404 for another user's digest", async () => {
    const { post } = await sharedTrio();
    const res = await post({ action: 'split', userId: OTHER_USER_ID, accountRefDigest: WORK });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe(ACCOUNT_NOT_FOUND);
  });

  it('changes nothing, and takes every minted key down, when the move fails halfway', async () => {
    const { post, enrolled, backend, kvJson, activeBindings } = await sharedTrio();
    backend.fail('rpc:move_provider_accounts', { kind: 'http', status: 500, body: { message: 'db down' } });

    const res = await post({ action: 'split', userId: USER_ID, accountRefDigest: WORK });

    expect(res.status).toBe(503);
    expect((await res.json()).keys).toBeUndefined();
    expect(activeBindings().every((row) => row.api_key_id === enrolled.keyId)).toBe(true);
    const others = backend.rows('api_keys').filter((row) => row.id !== enrolled.keyId);
    expect(others).toHaveLength(2);
    expect(others.every((row) => row.status === 'revoked')).toBe(true);
    expect(others.map((row) => kvJson(`${API_KEY_KV_PREFIX}${row.hash}`))).toEqual([undefined, undefined]);
  });

  it('keeps the moved bindings and their keys when the move landed but its answer was lost', async () => {
    const { post, backend, enrolled, activeBindings } = await sharedTrio();
    backend.loseAnswer((method, url) => method === 'POST' && url.pathname.endsWith('/rpc/move_provider_accounts'));

    const res = await post({ action: 'split', userId: USER_ID, accountRefDigest: WORK });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.keys).toHaveLength(2);
    expect(activeBindings()).toHaveLength(3);
    expect(new Set(activeBindings().map((row) => row.api_key_id)).size).toBe(3);
    expect(backend.rows('api_keys').filter((row) => row.status === 'active').map((row) => row.id)).toContain(enrolled.keyId);
    expect(backend.rows('api_keys').every((row) => row.status === 'active')).toBe(true);
  });

  it('changes nothing when the org quota runs out partway through the mints', async () => {
    const { post, enrolled, backend, activeBindings } = await sharedTrio();
    const QUOTA_EXCEEDED = 'quota_exceeded';

    const res = await post({ action: 'split', userId: USER_ID, accountRefDigest: WORK, keyLimit: 2 });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(QUOTA_EXCEEDED);
    expect(activeBindings().every((row) => row.api_key_id === enrolled.keyId)).toBe(true);
    expect(backend.rows('api_keys').filter((row) => row.status === 'active').map((row) => row.id)).toEqual([enrolled.keyId]);
  });
});
