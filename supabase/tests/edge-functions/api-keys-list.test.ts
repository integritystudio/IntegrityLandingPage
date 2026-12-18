import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { FAKE_SUPABASE_URL, FakeBackend, type Row } from './fake-backend';
import { createApiKeysListHandler } from '../../functions/api-keys-list/handler.ts';

const SERVICE_KEY = 'sb_secret_service';
const FUNCTION_URL = `${FAKE_SUPABASE_URL}/functions/v1/api-keys-list`;

const AUTH0_ID = 'auth0|user-1';
const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';
const GOOD_TOKEN = 'token-for-user-1';

const ENV: Record<string, string> = {
  SUPABASE_URL: FAKE_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
};

function tables(): Record<string, Row[]> {
  return {
    users: [{ id: USER_ID, auth0_id: AUTH0_ID }, { id: OTHER_USER_ID, auth0_id: 'auth0|user-2' }],
    api_keys: [
      { id: 'key-old', user_id: USER_ID, hash: 'secret-hash-old', prefix: 'aaaa1111', name: 'old', tier: 'starter', status: 'revoked', created_at: '2026-01-01T00:00:00Z', revoked_at: '2026-02-01T00:00:00Z' },
      { id: 'key-new', user_id: USER_ID, hash: 'secret-hash-new', prefix: 'bbbb2222', name: 'new', tier: 'growth', status: 'active', created_at: '2026-03-01T00:00:00Z' },
      { id: 'key-other', user_id: OTHER_USER_ID, hash: 'secret-hash-other', prefix: 'cccc3333', name: 'theirs', tier: 'starter', status: 'active', created_at: '2026-03-02T00:00:00Z' },
    ],
  };
}

function setup(options: { env?: Record<string, string | undefined>; subFor?: Record<string, string> } = {}) {
  const backend = new FakeBackend({ serviceKeys: [SERVICE_KEY], cloudflareToken: 'unused', tables: tables() });
  const env = { ...ENV, ...options.env };
  const subFor = options.subFor ?? { [GOOD_TOKEN]: AUTH0_ID };
  const handler = createApiKeysListHandler({
    env: (name) => env[name],
    createClient: (url: string, key: string) => createClient(url, key, { global: { fetch: backend.fetch } }),
    // Stand-in for the jose verifier in index.ts: a known token has a sub, anything else none.
    verifySub: async (req) => subFor[req.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null,
  });
  const get = (init: { token?: string | null; method?: string; origin?: string } = {}) => {
    const { token = GOOD_TOKEN, method = 'GET', origin } = init;
    const headers: Record<string, string> = token === null ? {} : { Authorization: `Bearer ${token}` };
    if (origin) headers.Origin = origin;
    return handler(new Request(FUNCTION_URL, { method, headers }));
  };
  return { backend, get };
}

describe('api-keys-list', () => {
  it("lists only the caller's keys, newest first, and never the hash", async () => {
    const { get } = setup();

    const res = await get();
    const body = await res.json() as { keys: Row[] };

    expect(res.status).toBe(200);
    expect(body.keys.map((key) => key.id)).toEqual(['key-new', 'key-old']);
    expect(JSON.stringify(body)).not.toContain('secret-hash');
    expect(body.keys[0]).not.toHaveProperty('hash');
  });

  it.each([
    ['no credential', null],
    ['a token that does not verify', 'forged'],
  ])('answers 401 with %s', async (_label, token) => {
    const { get } = setup();

    const res = await get({ token });

    expect(res.status).toBe(401);
  });

  it('answers 404 when no user has the token\'s sub', async () => {
    const { get } = setup({ subFor: { [GOOD_TOKEN]: 'auth0|nobody' } });

    expect((await get()).status).toBe(404);
  });

  // BD06: .single() returns PGRST116 for both zero rows and multiple rows; use .limit(2) so a
  // duplicate auth0_id surfaces as 500 instead of silently appearing as "user not found" (404).
  it('answers 500, not 404, when two users share the same auth0_id', async () => {
    const backend = new FakeBackend({
      serviceKeys: [SERVICE_KEY],
      cloudflareToken: 'unused',
      tables: {
        ...tables(),
        users: [
          { id: 'dup-a', auth0_id: AUTH0_ID },
          { id: 'dup-b', auth0_id: AUTH0_ID },
        ],
      },
    });
    const handler = createApiKeysListHandler({
      env: (name) => ENV[name],
      createClient: (url: string, key: string) => createClient(url, key, { global: { fetch: backend.fetch } }),
      verifySub: async () => AUTH0_ID,
    });

    const res = await handler(new Request(FUNCTION_URL));
    expect(res.status).toBe(500);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/multiple users/i);
  });

  // Only a database error maps to 503; reporting an outage as 404 reads as "you have no account".
  it('answers 503, not 404, when the user lookup fails in the database', async () => {
    const { get, backend } = setup();
    backend.fail('select:users', { kind: 'http', status: 500, body: { code: 'XX000', message: 'boom' } });

    expect((await get()).status).toBe(503);
  });

  it('answers 500 when the keys cannot be read', async () => {
    const { get, backend } = setup();
    backend.fail('select:api_keys', { kind: 'http', status: 500, body: { message: 'boom' } });

    expect((await get()).status).toBe(500);
  });

  it.each(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'])('answers 500 without %s', async (missing) => {
    const { get } = setup({ env: { [missing]: undefined } });

    expect((await get()).status).toBe(500);
  });

  it('answers 405 to a POST and 204 to a preflight', async () => {
    const { get } = setup();

    expect((await get({ method: 'POST' })).status).toBe(405);
    expect((await get({ method: 'OPTIONS', token: null })).status).toBe(204);
  });

  describe('CORS (BD02)', () => {
    const ALLOWED = 'https://integritystudio.dev';
    const acao = (res: Response) => res.headers.get('Access-Control-Allow-Origin');

    it('echoes an allowed origin, on the answer and the preflight, and never answers *', async () => {
      const { get } = setup();

      for (const res of [await get({ origin: ALLOWED }), await get({ method: 'OPTIONS', token: null, origin: ALLOWED })]) {
        expect(acao(res)).toBe(ALLOWED);
        expect(res.headers.get('Vary')).toBe('Origin');
      }
    });

    it.each([
      ['an unlisted origin', 'https://evil.example'],
      ['a lookalike suffix', 'https://integritystudio.dev.evil.example'],
      ['the literal *', '*'],
    ])('sends no allow-origin header to %s', async (_name, origin) => {
      const { get } = setup();

      expect(acao(await get({ origin }))).toBeNull();
      expect(acao(await get({ method: 'OPTIONS', token: null, origin }))).toBeNull();
    });

    it('sends none to a caller with no Origin, and the answer is still 200', async () => {
      const { get } = setup();

      const res = await get();

      expect(res.status).toBe(200);
      expect(acao(res)).toBeNull();
    });

    it('sends none on an error answer to an unlisted origin', async () => {
      const { get } = setup();

      const res = await get({ token: 'bad', origin: 'https://evil.example' });

      expect(res.status).toBe(401);
      expect(acao(res)).toBeNull();
    });

    it('takes the list from ALLOWED_ORIGINS_JSON, drops "*", and honours []', async () => {
      const custom = setup({ env: { ALLOWED_ORIGINS_JSON: JSON.stringify(['https://dev.example', '*']) } });
      expect(acao(await custom.get({ origin: 'https://dev.example' }))).toBe('https://dev.example');
      expect(acao(await custom.get({ origin: ALLOWED }))).toBeNull();

      const empty = setup({ env: { ALLOWED_ORIGINS_JSON: '[]' } });
      expect(acao(await empty.get({ origin: ALLOWED }))).toBeNull();
    });

    it('falls back to the defaults when ALLOWED_ORIGINS_JSON is malformed', async () => {
      const { get } = setup({ env: { ALLOWED_ORIGINS_JSON: 'not json' } });

      expect(acao(await get({ origin: ALLOWED }))).toBe(ALLOWED);
    });
  });
});
