import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  API_KEY_PREFIX,
  API_KEY_REGEX,
  parseApiKey,
  hashApiKeyToken,
  hashApiKeySecret,
  verifyApiKeyHash,
  verifyApiKey,
  generateApiKey,
  type VerifyApiKeyResult,
} from './api-keys';
import { createSupabaseClient } from './supabase';
import { failureResponse } from './http';
import {
  createSupabaseFetchStub,
  httpError,
  type RecordedRequest,
  type RouteResponder,
  TEST_SERVICE_ROLE_KEY,
  TEST_SUPABASE_URL,
} from './test-helpers/supabase-fetch-stub';
import type { ApiKey } from './types';

const TEST_HMAC_SECRET = 'test-hmac-secret-32-chars-minimum';
const API_KEYS = 'api_keys';
const STATUS = { UNAUTHORIZED: 401, UNAVAILABLE: 503 } as const;
const EQ_PREFIX = 'eq.';
const RESERVED_PARAMS = new Set(['select', 'limit']);

/**
 * The real Supabase client over an `api_keys` table that applies the request's `eq`
 * filters and `limit` as PostgREST does, so a lookup on the wrong column finds nothing.
 */
function apiKeysTable(rows: ApiKey[]) {
  const answer = ({ url }: RecordedRequest): Response => {
    const filters = [...url.searchParams].filter(([column]) => !RESERVED_PARAMS.has(column));
    const matches = rows.filter((row) => filters.every(([column, filter]) =>
      filter === `${EQ_PREFIX}${String(row[column as keyof ApiKey])}`));
    const limit = Number(url.searchParams.get('limit') ?? matches.length);
    return new Response(JSON.stringify(matches.slice(0, limit)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return tableAnswering(answer);
}

function tableAnswering(answer: RouteResponder) {
  const stub = createSupabaseFetchStub({ [`GET ${API_KEYS}`]: answer });
  vi.stubGlobal('fetch', stub.fetch);
  return { stub, sb: createSupabaseClient(TEST_SUPABASE_URL, TEST_SERVICE_ROLE_KEY) };
}

/** The refusal's status and body text; fails the test on a success. */
async function refusal(result: VerifyApiKeyResult) {
  if (result.ok) throw new Error('expected a refusal, got ok');
  const res = failureResponse(result.failure);
  return { status: res.status, text: await res.text() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('api-keys', () => {
  describe('parseApiKey', () => {
    it('parses a valid api key', () => {
      const result = parseApiKey('int_live_abc12345_supersecretvalue32chars00');
      expect(result).toEqual({
        ok: true,
        format: 'legacy',
        prefix: 'abc12345',
        secret: 'supersecretvalue32chars00',
      });
    });

    it('rejects a key missing the int_live_ prefix', () => {
      const result = parseApiKey('bad_abc12345_secret');
      expect(result.ok).toBe(false);
    });

    it('rejects a key with no separator', () => {
      const result = parseApiKey('int_live_nosecret');
      expect(result.ok).toBe(false);
    });

    it('rejects an empty string', () => {
      const result = parseApiKey('');
      expect(result.ok).toBe(false);
    });
  });

  describe('hashApiKeySecret', () => {
    it('produces a hex string for a given secret', async () => {
      const hash = await hashApiKeySecret('mysecret', TEST_HMAC_SECRET);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('produces the same hash for the same inputs', async () => {
      const a = await hashApiKeySecret('mysecret', TEST_HMAC_SECRET);
      const b = await hashApiKeySecret('mysecret', TEST_HMAC_SECRET);
      expect(a).toBe(b);
    });

    it('produces different hashes for different secrets', async () => {
      const a = await hashApiKeySecret('secret1', TEST_HMAC_SECRET);
      const b = await hashApiKeySecret('secret2', TEST_HMAC_SECRET);
      expect(a).not.toBe(b);
    });

    it('produces different hashes for different hmac secrets', async () => {
      const a = await hashApiKeySecret('mysecret', 'hmac-key-a');
      const b = await hashApiKeySecret('mysecret', 'hmac-key-b');
      expect(a).not.toBe(b);
    });
  });

  describe('verifyApiKeyHash', () => {
    it('returns true when secret matches stored hash', async () => {
      const secret = 'correct-secret-value';
      const storedHash = await hashApiKeySecret(secret, TEST_HMAC_SECRET);
      const result = await verifyApiKeyHash(secret, storedHash, TEST_HMAC_SECRET);
      expect(result).toBe(true);
    });

    it('returns false when secret does not match', async () => {
      const storedHash = await hashApiKeySecret('correct-secret', TEST_HMAC_SECRET);
      const result = await verifyApiKeyHash('wrong-secret', storedHash, TEST_HMAC_SECRET);
      expect(result).toBe(false);
    });
  });

  describe('verifyApiKey', () => {
    const PREFIX = 'abc12345';
    const SECRET = 'validsecret32charsminimum00000000';
    const TOKEN = `int_live_${PREFIX}_${SECRET}`;

    const makeApiKey = async (overrides: Partial<ApiKey> = {}): Promise<ApiKey> => ({
      id: 'key-id-1',
      user_id: 'user-id-1',
      organization_id: 'org-id-1',
      prefix: PREFIX,
      hash: await hashApiKeySecret(SECRET, TEST_HMAC_SECRET),
      name: 'Default',
      tier: 'starter',
      status: 'active',
      expires_at: null,
      last_used_at: null,
      created_at: '2026-01-01T00:00:00Z',
      revoked_at: null,
      ...overrides,
    });

    it('returns ok when token is valid and active', async () => {
      const { sb } = apiKeysTable([await makeApiKey()]);

      const result = await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.userId).toBe('user-id-1');
        expect(result.organizationId).toBe('org-id-1');
        expect(result.apiKey.id).toBe('key-id-1');
      }
    });

    it('looks a legacy key up by its prefix, so another prefix finds nothing', async () => {
      const { sb, stub } = apiKeysTable([await makeApiKey({ prefix: 'zzz99999' })]);

      expect((await refusal(await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb))).status).toBe(STATUS.UNAUTHORIZED);
      expect(stub.find('GET', API_KEYS)!.url.searchParams.get('prefix')).toBe(`${EQ_PREFIX}${PREFIX}`);
    });

    it('refuses an invalid format without reading the table', async () => {
      const { sb, stub } = apiKeysTable([]);

      expect(await refusal(await verifyApiKey('badtoken', TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining('Invalid API key format') });
      expect(stub.requests).toHaveLength(0);
    });

    it('returns 401 when key not found in db', async () => {
      const { sb } = apiKeysTable([]);

      expect(await refusal(await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining('Invalid API key') });
    });

    // The legacy row is found by its display prefix, which is not a secret. Until the caller
    // proves it holds the secret, the answer must not say whether the key exists or what
    // state it is in.
    describe('a caller that knows the prefix but not the secret', () => {
      const WRONG_SECRET_TOKEN = `int_live_${PREFIX}_wrongsecret32charsminimum0000000`;

      async function refusalFor(rows: ApiKey[]) {
        const { sb } = apiKeysTable(rows);
        return refusal(await verifyApiKey(WRONG_SECRET_TOKEN, TEST_HMAC_SECRET, sb));
      }

      it.each([
        ['no such key', async () => []],
        ['a revoked key', async () => [await makeApiKey({ status: 'revoked', revoked_at: '2026-01-01T00:00:00Z' })]],
        ['an inactive key', async () => [await makeApiKey({ status: 'inactive' })]],
        ['an expired key', async () => [await makeApiKey({ expires_at: '2020-01-01T00:00:00Z' })]],
      ])('gets the same answer for %s as for an active key', async (_label, rows) => {
        const forActiveKey = await refusalFor([await makeApiKey()]);
        expect(forActiveKey.status).toBe(STATUS.UNAUTHORIZED);

        expect(await refusalFor(await rows())).toEqual(forActiveKey);
      });

      it('does the HMAC comparison for an unknown prefix as for a known one', async () => {
        // Built first: making the fixture row signs too, and that is not the work under test.
        const activeKey = await makeApiKey();
        const sign = vi.spyOn(crypto.subtle, 'sign');
        const verify = vi.spyOn(crypto.subtle, 'verify');
        await refusalFor([activeKey]);
        const callsForKnownPrefix = sign.mock.calls.length + verify.mock.calls.length;
        sign.mockClear();
        verify.mockClear();

        await refusalFor([]);

        expect(callsForKnownPrefix).toBeGreaterThan(0);
        expect(sign.mock.calls.length + verify.mock.calls.length).toBe(callsForKnownPrefix);
      });
    });

    it.each([
      ['an int_live_ key', TOKEN],
      ['an obtk_ key', `obtk_a3b04102${'f'.repeat(56)}`],
    ])('answers 503, not 401, for %s when the api_keys read fails', async (_label, token) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { sb } = tableAnswering(httpError(STATUS.UNAVAILABLE, 'upstream down'));

      expect((await refusal(await verifyApiKey(token, TEST_HMAC_SECRET, sb))).status).toBe(STATUS.UNAVAILABLE);
    });

    it.each([
      ['status revoked', { status: 'revoked' as const, revoked_at: '2026-01-01T00:00:00Z' }],
      // Only `revoked_at` says so: the status update lagged. The first check alone refuses it.
      ['revoked_at set while status is still active', { revoked_at: '2026-01-01T00:00:00Z' }],
    ])('refuses a revoked key (%s)', async (_label, overrides) => {
      const { sb } = apiKeysTable([await makeApiKey(overrides)]);

      expect(await refusal(await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining('API key is revoked') });
    });

    it('refuses an inactive key and says so', async () => {
      const { sb } = apiKeysTable([await makeApiKey({ status: 'inactive' })]);

      expect(await refusal(await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining('API key is inactive') });
    });

    it('refuses an expired key', async () => {
      const { sb } = apiKeysTable([await makeApiKey({ expires_at: '2020-01-01T00:00:00Z' })]);

      expect(await refusal(await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining('API key is expired') });
    });

    it('refuses a secret whose full-length hash differs from the stored one', async () => {
      const otherSecretHash = await hashApiKeySecret('othersecret32charsminimum0000000', TEST_HMAC_SECRET);
      const { sb } = apiKeysTable([await makeApiKey({ hash: otherSecretHash })]);

      expect(await refusal(await verifyApiKey(TOKEN, TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining('Invalid API key') });
    });
  });

  // ── obtk_: the format every live key uses (BACKLOG UA07) ────────────────────
  describe('obtk_ tokens', () => {
    // Fixed vector: sha256 over the WHOLE token, as api-keys-create stores it.
    const OBTOOL_TOKEN = `obtk_a3b04102${'f'.repeat(56)}`;
    const OBTOOL_HASH = '3bb195d74926d133a50e5c56264cebb627ed4d415c5cc749e6f5774a7ab947d2';

    const makeObtoolKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
      id: 'key-id-1',
      user_id: 'user-id-1',
      organization_id: 'org-id-1',
      prefix: 'a3b04102',
      hash: OBTOOL_HASH,
      name: 'inventoryai-growth',
      tier: 'growth',
      status: 'active',
      expires_at: null,
      last_used_at: null,
      created_at: '2026-01-01T00:00:00Z',
      revoked_at: null,
      ...overrides,
    });

    it('parses as the obtool format, prefix being the first 8 hex of the body', () => {
      const result = parseApiKey(OBTOOL_TOKEN);
      expect(result).toEqual({ ok: true, format: 'obtool', prefix: 'a3b04102' });
    });

    it.each([
      ['too short a body', `obtk_${'a'.repeat(63)}`],
      ['too long a body', `obtk_${'a'.repeat(65)}`],
      ['uppercase hex', `obtk_${'A'.repeat(64)}`],
      ['non-hex body', `obtk_${'g'.repeat(64)}`],
      ['no body', 'obtk_'],
      ['wrong scheme', `obtool_${'a'.repeat(64)}`],
    ])('rejects %s', (_label, token) => {
      expect(parseApiKey(token)).toEqual({ ok: false });
    });

    it('hashes the whole token, not the body', async () => {
      expect(await hashApiKeyToken(OBTOOL_TOKEN)).toBe(OBTOOL_HASH);
      expect(await hashApiKeyToken(OBTOOL_TOKEN.slice('obtk_'.length))).not.toBe(OBTOOL_HASH);
    });

    it('verifies by digest, looking the row up on the unique hash column', async () => {
      const { sb, stub } = apiKeysTable([makeObtoolKey()]);

      const result = await verifyApiKey(OBTOOL_TOKEN, TEST_HMAC_SECRET, sb);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.userId).toBe('user-id-1');
        expect(result.organizationId).toBe('org-id-1');
      }
      // Not by prefix: `(organization_id, prefix)` is unique per org, `hash` globally.
      const lookup = stub.find('GET', API_KEYS)!.url.searchParams;
      expect(lookup.get('hash')).toBe(`${EQ_PREFIX}${OBTOOL_HASH}`);
      expect(lookup.has('prefix')).toBe(false);
      expect(lookup.get('limit')).toBe('1');
    });

    it('does not match a row with the same prefix but another digest', async () => {
      const { sb } = apiKeysTable([makeObtoolKey({ hash: 'f'.repeat(64) })]);

      expect((await refusal(await verifyApiKey(OBTOOL_TOKEN, TEST_HMAC_SECRET, sb))).status).toBe(STATUS.UNAUTHORIZED);
    });

    // The digest keys on nothing, so a gateway without API_KEY_HMAC_SECRET — or with
    // a rotated one — must still accept a valid obtk_ key.
    it('does not consult the HMAC secret', async () => {
      const { sb } = apiKeysTable([makeObtoolKey()]);
      const result = await verifyApiKey(OBTOOL_TOKEN, 'a-completely-unrelated-secret', sb);
      expect(result.ok).toBe(true);
    });

    it('rejects a token whose digest matches no row', async () => {
      const { sb } = apiKeysTable([]);
      expect((await refusal(await verifyApiKey(OBTOOL_TOKEN, TEST_HMAC_SECRET, sb))).status).toBe(STATUS.UNAUTHORIZED);
    });

    it.each([
      ['revoked', { status: 'revoked' as const, revoked_at: '2026-09-20T00:00:00Z' }, 'API key is revoked'],
      ['expired', { expires_at: '2020-01-01T00:00:00Z' }, 'API key is expired'],
    ])('rejects a %s key even though the digest matched', async (_label, overrides, message) => {
      const { sb } = apiKeysTable([makeObtoolKey(overrides)]);
      expect(await refusal(await verifyApiKey(OBTOOL_TOKEN, TEST_HMAC_SECRET, sb)))
        .toEqual({ status: STATUS.UNAUTHORIZED, text: expect.stringContaining(message) });
    });
  });

  describe('generateApiKey', () => {
    it('generates a key that parses back to its own prefix and secret', () => {
      const { token, prefix, secret } = generateApiKey();
      expect(token).toMatch(API_KEY_REGEX);
      expect(token.startsWith(API_KEY_PREFIX)).toBe(true);
      expect(parseApiKey(token)).toEqual({ ok: true, format: 'legacy', prefix, secret });
    });

    it('generates unique keys on each call', () => {
      const a = generateApiKey();
      const b = generateApiKey();
      expect(a.token).not.toBe(b.token);
    });
  });
});
