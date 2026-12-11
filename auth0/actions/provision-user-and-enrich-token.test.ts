import { createRequire } from 'node:module';
import { describe, it, expect, vi, afterEach } from 'vitest';

// Loaded exactly as Auth0 runs it: a CommonJS module exporting onExecutePostLogin.
const require = createRequire(import.meta.url);
const { onExecutePostLogin } = require('./provision-user-and-enrich-token.cjs') as {
  onExecutePostLogin: (event: unknown, api: unknown) => Promise<void>;
};

const SUPABASE_URL = 'https://project.supabase.co';
const AUTH0_ID = 'auth0|user-1';
const EMAIL = 'user@example.com';
const APP_USER_ID = '00000000-0000-4000-8000-000000000001';
const LOGINS_COUNT = 7;
const CLAIM = 'https://integritystudio.dev/';
const SUPABASE_CLIENT_ID = 'client-supabase-spa';
const OTHER_CLIENT_ID = 'client-native-app';
// A pre-Auth0 subject (a Supabase Auth uuid): the only kind of auth0_id the email re-link may claim (CR65).
const PLACEHOLDER_SUBJECT = '00000000-0000-4000-8000-0000000000aa';
const OTHER_AUTH0_ID = 'auth0|user-2';
const EMAIL_KEY_CONFLICT = { code: '23505', message: 'duplicate key value violates unique constraint "users_email_key"' };

interface Call { method: string; url: URL; body: Record<string, unknown> | undefined }
type Responder = (call: Call) => Response;

const rows = (data: unknown, status = 200) => () => Response.json(data, { status });

/**
 * Stubs fetch, routing on "<METHOD> <table>[?<column>]"; every call is recorded. A request
 * with no route throws, naming it, so a call a test forbids fails by name rather than as a
 * JSON parse error further on.
 */
function stubFetch(routes: Record<string, Responder>) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const call = { method, url, body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const table = url.pathname.split('/').pop();
    const column = [...url.searchParams.keys()].find((k) => k !== 'select' && k !== 'limit');
    const key = `${method} ${table}?${column}`;
    const responder = routes[key] ?? routes[`${method} ${table}`];
    if (!responder) throw new Error(`unrouted request: ${key}`);
    return responder(call);
  }));
  return calls;
}

/**
 * `user` fields are merged over a verified default user, e.g. `{ user: { email_verified: false } }`;
 * `secrets` over the two the Action always has. The default client is not Supabase-bound.
 * The default connection is `auth0` (the built-in database connection), which is the only
 * strategy allowed to do email-based re-linking (CR65).
 */
function makeEvent(overrides: {
  protocol?: string;
  stats?: unknown;
  user?: Record<string, unknown>;
  secrets?: Record<string, string>;
  clientId?: string;
  connection?: { strategy: string; name?: string };
  authentication?: { methods: Array<{ name: string; timestamp: string }> };
} = {}) {
  return {
    secrets: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'service-role-key', ...overrides.secrets },
    client: { client_id: overrides.clientId ?? OTHER_CLIENT_ID },
    connection: overrides.connection ?? { strategy: 'auth0', name: 'Username-Password-Authentication' },
    user: {
      user_id: AUTH0_ID, email: EMAIL, name: 'User One', nickname: 'user', picture: 'https://pic.example/u.png', email_verified: true,
      ...overrides.user,
    },
    stats: 'stats' in overrides ? overrides.stats : { logins_count: LOGINS_COUNT },
    transaction: { protocol: overrides.protocol ?? 'oidc-basic-profile' },
    ...(overrides.authentication ? { authentication: overrides.authentication } : {}),
  };
}

function makeApi() {
  const idClaims: Record<string, unknown> = {};
  const accessClaims: Record<string, unknown> = {};
  const denials: string[] = [];
  return {
    idClaims,
    accessClaims,
    denials,
    api: {
      idToken: { setCustomClaim: (k: string, v: unknown) => { idClaims[k] = v; } },
      accessToken: { setCustomClaim: (k: string, v: unknown) => { accessClaims[k] = v; } },
      access: { deny: (reason: string) => { denials.push(reason); } },
    },
  };
}

const noRoles = { 'GET user_roles': rows([]) };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('post-login Action — profile write (UA02)', () => {
  it('writes the profile onto the auth0_id row in the same request that finds it', async () => {
    const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID, email: EMAIL }]), ...noRoles });
    const { api, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    const userCalls = calls.filter((c) => c.url.pathname.endsWith('/users'));
    expect(userCalls.map((c) => c.method)).toEqual(['PATCH']);
    expect(userCalls[0].url.searchParams.get('auth0_id')).toBe(`eq.${AUTH0_ID}`);
    expect(userCalls[0].body).toEqual({
      name: 'User One',
      nickname: 'user',
      picture: 'https://pic.example/u.png',
      email_verified: true,
      login_count: LOGINS_COUNT,
      last_login: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      email: EMAIL,
    });
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
  });

  // Sign-up review S13: users.email follows a verified change of address at Auth0.
  it('never writes an unverified address onto the row', async () => {
    const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID, email: EMAIL }]), ...noRoles });

    await onExecutePostLogin(makeEvent({ user: { email: 'victim@corp.com', email_verified: false } }), makeApi().api);

    expect(calls.find((c) => c.method === 'PATCH')?.body).not.toHaveProperty('email');
  });

  it('writes the profile without the email when another row already holds the address', async () => {
    let writes = 0;
    const calls = stubFetch({
      'PATCH users?auth0_id': () => {
        writes += 1;
        return writes === 1
          ? Response.json(EMAIL_KEY_CONFLICT, { status: 409 })
          : Response.json([{ id: APP_USER_ID, email: 'old@example.com' }]);
      },
      ...noRoles,
    });
    const { api, accessClaims, denials } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1].body).not.toHaveProperty('email');
    expect(patches[1].body).toMatchObject({ name: 'User One', login_count: LOGINS_COUNT });
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
    expect(denials).toEqual([]);
  });

  // CR60: a silent sign-in (an /authorize that reuses the Auth0 session) runs post-login too,
  // and Auth0 does not count it. `event.authentication.methods` carries the session's methods
  // with the time each was used, so last_login is that time on a login and on a session reuse.
  describe('last_login follows event.authentication.methods (CR60)', () => {
    const NOW = new Date('2026-09-30T05:05:36.000Z');

    afterEach(() => {
      vi.useRealTimers();
    });

    it('writes the latest method timestamp on a login, without a silent sign-in log line', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles });
      const authentication = {
        methods: [
          { name: 'pwd', timestamp: '2026-09-30T05:05:30.000Z' },
          { name: 'mfa', timestamp: '2026-09-30T05:05:34.000Z' },
        ],
      };

      await onExecutePostLogin(makeEvent({ authentication }), makeApi().api);

      const body = calls.find((c) => c.method === 'PATCH')?.body;
      expect(body).toHaveProperty('last_login', '2026-09-30T05:05:34.000Z');
      expect(log.mock.calls.flat().join('\n')).not.toMatch(/silent sign-in/);
    });

    it('keeps last_login at the session\'s login time on a silent sign-in, and logs it as one', async () => {
      // The measured case: login at 05:02:20Z, then a session-reusing /authorize at 05:05:36Z.
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles });
      const authentication = { methods: [{ name: 'pwd', timestamp: '2026-09-30T05:02:20.000Z' }] };

      await onExecutePostLogin(makeEvent({ authentication }), makeApi().api);

      const body = calls.find((c) => c.method === 'PATCH')?.body;
      expect(body).toHaveProperty('last_login', '2026-09-30T05:02:20.000Z');
      expect(log.mock.calls.flat().join('\n')).toMatch(/silent sign-in for auth0\|user-1: session authenticated 2026-09-30T05:02:20.000Z/);
    });

    it('falls back to now when the event carries no authentication methods', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles });

      await onExecutePostLogin(makeEvent({ authentication: { methods: [] } }), makeApi().api);

      const body = calls.find((c) => c.method === 'PATCH')?.body;
      expect(body).toHaveProperty('last_login', NOW.toISOString());
    });
  });

  it('does not touch last_login on a refresh-token exchange, which is not a login', async () => {
    const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles });

    await onExecutePostLogin(makeEvent({ protocol: 'oauth2-refresh-token' }), makeApi().api);

    const body = calls.find((c) => c.method === 'PATCH')?.body;
    expect(body).not.toHaveProperty('last_login');
    expect(body?.login_count).toBe(LOGINS_COUNT);
  });

  it('leaves login_count alone when Auth0 supplies no stats', async () => {
    const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles });

    await onExecutePostLogin(makeEvent({ stats: undefined }), makeApi().api);

    expect(calls.find((c) => c.method === 'PATCH')?.body).not.toHaveProperty('login_count');
  });

  it('falls back to a read when the profile write fails, so claims still resolve', async () => {
    const calls = stubFetch({
      'PATCH users?auth0_id': rows({ message: 'column does not exist' }, 400),
      'GET users?auth0_id': rows([{ id: APP_USER_ID, email: EMAIL }]),
      ...noRoles,
    });
    const { api, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(calls.filter((c) => c.url.pathname.endsWith('/users')).map((c) => c.method)).toEqual(['PATCH', 'PATCH', 'GET']);
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
  });

  it('backfills auth0_id and the profile onto a placeholder row found by email', async () => {
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([{ id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT }]),
      'PATCH users?id': rows([{ id: APP_USER_ID }]),
      ...noRoles,
    });
    const { api, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    const lookup = calls.find((c) => c.method === 'GET' && c.url.searchParams.has('email'));
    expect(lookup?.url.searchParams.get('email')).toBe(`eq.${EMAIL}`);
    const backfill = calls.find((c) => c.method === 'PATCH' && c.url.searchParams.has('id'));
    expect(backfill?.url.searchParams.get('id')).toBe(`eq.${APP_USER_ID}`);
    // Compare-and-set on the subject just read, so a concurrent claim cannot be overwritten (CR65).
    expect(backfill?.url.searchParams.get('auth0_id')).toBe(`eq.${PLACEHOLDER_SUBJECT}`);
    expect(backfill?.body).toMatchObject({ auth0_id: AUTH0_ID, name: 'User One', login_count: LOGINS_COUNT });
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
  });

  // Only a literal `true` counts as verified: a missing flag or a string is not verification.
  it.each([false, undefined, null, 'false', 'true'])(
    'provisions a fresh row without an email lookup when email_verified is %j (CR51)',
    async (emailVerified) => {
    // An unverified user matching by email must NOT inherit the existing row's memberships.
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      // No 'GET users?email' route — it must not be called.
      'POST users': rows([{ id: APP_USER_ID }], 201),
      ...noRoles,
    });
    const { api, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ user: { email_verified: emailVerified } }), api);

    // Email lookup must be skipped entirely.
    expect(calls.some((c) => c.method === 'GET' && c.url.pathname.endsWith('/users'))).toBe(false);
    // A new row must be provisioned (step 3), holding a placeholder, not the unverified address.
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      auth0_id: AUTH0_ID,
      email: 'unverified+auth0-user-1@invalid',
      email_verified: false,
    });
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
  },
  );

  it('gives an unverified identity that shares an existing row\'s email a fresh row, never the existing one (CR51)', async () => {
    const NEW_APP_USER_ID = '00000000-0000-4000-8000-000000000002';
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      // No 'GET users?email' route: an unverified identity must not look rows up by email.
      'POST users': rows([{ id: NEW_APP_USER_ID }], 201),
      ...noRoles,
    });
    const { api, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ user: { email_verified: false } }), api);

    // Nothing links the new identity to the old row, and its row holds no claimed address.
    expect(calls.some((c) => c.url.searchParams.has('id') || c.url.searchParams.has('email'))).toBe(false);
    expect(calls.find((c) => c.method === 'POST')?.body?.email).not.toBe(EMAIL);
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(NEW_APP_USER_ID);
  });

  // Review of 2026-12-11: an unverified sign-up used to store the claimed address, so the
  // address's real owner's first login hit users_email_key and was denied for good.
  it('stores a placeholder, not an unverified address, on a new row, so the address stays free for its owner', async () => {
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      'POST users': rows([{ id: APP_USER_ID }], 201),
      ...noRoles,
    });

    await onExecutePostLogin(makeEvent({ user: { email: 'victim@corp.com', email_verified: false } }), makeApi().api);

    const inserted = calls.find((c) => c.method === 'POST')?.body;
    expect(inserted?.email).toBe('unverified+auth0-user-1@invalid');
    expect(inserted?.email_verified).toBe(false);
  });

  it('gives each unverified identity its own placeholder, so two cannot collide on users_email_key', async () => {
    const placeholders: unknown[] = [];
    for (const user_id of [AUTH0_ID, OTHER_AUTH0_ID]) {
      const calls = stubFetch({ 'PATCH users?auth0_id': rows([]), 'POST users': rows([{ id: APP_USER_ID }], 201), ...noRoles });
      await onExecutePostLogin(makeEvent({ user: { user_id, email: 'same@corp.com', email_verified: false } }), makeApi().api);
      placeholders.push(calls.find((c) => c.method === 'POST')?.body?.email);
    }

    expect(new Set(placeholders).size).toBe(2);
  });

  it('replaces the placeholder with the real address on the first login after verification', async () => {
    const calls = stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID, email: 'unverified+auth0-user-1@invalid' }]), ...noRoles });

    await onExecutePostLogin(makeEvent(), makeApi().api);

    expect(calls[0]?.body).toMatchObject({ email: EMAIL });
  });

  // CR65: email-based re-linking is restricted to the `auth0` (database) connection strategy.
  // Social / enterprise IdPs (Google, GitHub, SAML) assert email_verified on the IdP's word;
  // allowing re-link from them would let any identity controlling the same email on any IdP
  // claim an existing row's memberships and API keys.
  it.each(['google-oauth2', 'github', 'samlp', 'windowslive', 'oidc'])(
    'skips email re-link for "%s" connection strategy even when email is verified (CR65)',
    async (strategy) => {
      const calls = stubFetch({
        'PATCH users?auth0_id': rows([]),
        // No 'GET users?email' route — the email lookup must not be called.
        'POST users': rows([{ id: APP_USER_ID }], 201),
        ...noRoles,
      });
      const { api, accessClaims } = makeApi();

      await onExecutePostLogin(
        makeEvent({ connection: { strategy, name: `${strategy}-connection` } }),
        api,
      );

      // Email lookup is forbidden for non-allowlisted connections.
      expect(calls.some((c) => c.method === 'GET' && c.url.pathname.endsWith('/users'))).toBe(false);
      // A new row is provisioned instead (step 3).
      expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
        auth0_id: AUTH0_ID,
        email: EMAIL,
      });
      expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
    },
  );

  it('allows email re-link from the auth0 (database) connection when email is verified (CR65)', async () => {
    // Baseline: confirm the allowlisted connection still re-links correctly.
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([{ id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT }]),
      'PATCH users?id': rows([{ id: APP_USER_ID }]),
      ...noRoles,
    });

    await onExecutePostLogin(
      makeEvent({ connection: { strategy: 'auth0', name: 'Username-Password-Authentication' } }),
      makeApi().api,
    );

    expect(calls.some((c) => c.method === 'GET' && c.url.searchParams.has('email'))).toBe(true);
    expect(calls.find((c) => c.method === 'PATCH' && c.url.searchParams.has('id'))?.body)
      .toMatchObject({ auth0_id: AUTH0_ID });
  });

  // CR65 one-way guard: a row that already belongs to an Auth0 identity is never re-linked.
  describe('email re-link is one-way (CR65)', () => {
    it.each([OTHER_AUTH0_ID, 'google-oauth2|1234'])(
      'refuses to take a row held by %s and denies the login',
      async (heldBy) => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const calls = stubFetch({
          'PATCH users?auth0_id': rows([]),
          'GET users?email': rows([{ id: APP_USER_ID, email: EMAIL, auth0_id: heldBy }]),
          // No 'PATCH users?id' route — the row must not be patched.
          'POST users': rows(EMAIL_KEY_CONFLICT, 409),
          // The insert's failure is followed by a re-read for a concurrent login's row (S14).
          'GET users?auth0_id': rows([]),
          ...noRoles,
        });
        const { api, accessClaims, idClaims, denials } = makeApi();

        await onExecutePostLogin(makeEvent(), api);

        expect(calls.some((c) => c.method === 'PATCH' && c.url.searchParams.has('id'))).toBe(false);
        expect(denials).toHaveLength(1);
        expect(accessClaims).toEqual({});
        expect(idClaims).toEqual({});
        expect(log).toHaveBeenCalledWith(expect.stringContaining('refusing to re-link'));
      },
    );

    it('denies the login when another login claimed the placeholder first', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      stubFetch({
        'PATCH users?auth0_id': rows([]),
        'GET users?email': rows([{ id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT }]),
        // The compare-and-set matched nothing: the row's auth0_id changed after the read.
        'PATCH users?id': rows([]),
        'POST users': rows(EMAIL_KEY_CONFLICT, 409),
        // The insert's failure is followed by a re-read for a concurrent login's row (S14).
        'GET users?auth0_id': rows([]),
        ...noRoles,
      });
      const { api, accessClaims, denials } = makeApi();

      await onExecutePostLogin(makeEvent(), api);

      expect(denials).toHaveLength(1);
      expect(accessClaims).toEqual({});
    });

    it('keeps a re-linked row with its first identity across alternate logins', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // One users row, filtered the way PostgREST would.
      const row = { id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT };
      const matches = (url: URL) => [...url.searchParams].every(([column, filter]) =>
        column === 'select' || column === 'limit' || filter === `eq.${(row as Record<string, string>)[column]}`);
      stubFetch({
        'PATCH users?auth0_id': ({ url, body }) => Response.json(matches(url) ? [Object.assign(row, body)] : []),
        'GET users?email': ({ url }) => Response.json(matches(url) ? [row] : []),
        'PATCH users?id': ({ url, body }) => Response.json(matches(url) ? [Object.assign(row, body)] : []),
        'POST users': rows(EMAIL_KEY_CONFLICT, 409),
        // The insert's failure is followed by a re-read for a concurrent login's row (S14).
        'GET users?auth0_id': rows([]),
        ...noRoles,
      });
      const loginAs = async (userId: string) => {
        const outcome = makeApi();
        await onExecutePostLogin(makeEvent({ user: { user_id: userId } }), outcome.api);
        return outcome;
      };

      const first = await loginAs(AUTH0_ID);
      const second = await loginAs(OTHER_AUTH0_ID);
      const firstAgain = await loginAs(AUTH0_ID);

      expect(first.accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
      expect(second.denials).toHaveLength(1);
      expect(second.accessClaims).toEqual({});
      expect(firstAgain.accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
      expect(row.auth0_id).toBe(AUTH0_ID);
    });
  });

  it('provisions a new user with the profile', async () => {
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([]),
      'POST users': rows([{ id: APP_USER_ID }], 201),
      ...noRoles,
    });
    const { api, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(calls.find((c) => c.method === 'POST')?.body)
      .toMatchObject({ auth0_id: AUTH0_ID, email: EMAIL, email_verified: true, login_count: LOGINS_COUNT });
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
  });
});

describe('post-login Action — claims (unchanged from v8)', () => {
  it('puts role names and the union of their permissions on both tokens', async () => {
    stubFetch({
      'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]),
      'GET user_roles': rows([
        { roles: { name: 'admin', permissions: ['read', 'write'] } },
        { roles: { name: 'viewer', permissions: ['read'] } },
        { roles: null },
      ]),
    });
    const { api, idClaims, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(idClaims[`${CLAIM}roles`]).toEqual(['admin', 'viewer']);
    expect(accessClaims[`${CLAIM}permissions`]).toEqual(['read', 'write']);
  });

  // Sign-up review S14: two first logins at once both insert; the loser reads the winner's row.
  it('resolves the row a concurrent first login created when its own insert hits users_auth0_id_key', async () => {
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([]),
      'POST users': rows({ code: '23505', message: 'duplicate key value violates unique constraint "users_auth0_id_key"' }, 409),
      'GET users?auth0_id': rows([{ id: APP_USER_ID, email: EMAIL }]),
      ...noRoles,
    });
    const { api, accessClaims, denials } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
    expect(denials).toEqual([]);
    expect(calls.at(-2)?.url.searchParams.get('auth0_id')).toBe(`eq.${AUTH0_ID}`);
  });

  // Review of 2026-12-11: a failed roles read issued a token with empty roles and permissions.
  it.each([
    ['answers 500', (): Response => Response.json({ message: 'boom' }, { status: 500 })],
    ['answers 200 with something that is not a list', (): Response => Response.json({ message: 'unexpected' })],
  ])('denies login, and sets no claims, when the roles read %s', async (_case, responder: Responder) => {
    stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), 'GET user_roles': responder });
    const { api, accessClaims, idClaims, denials } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(denials).toEqual(['Unable to load account permissions. Please try again.']);
    expect(accessClaims).toEqual({});
    expect(idClaims).toEqual({});
  });

  it('issues empty roles, and no denial, for a user who genuinely has none', async () => {
    stubFetch({ 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles });
    const { api, accessClaims, denials } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(denials).toEqual([]);
    expect(accessClaims[`${CLAIM}roles`]).toEqual([]);
    expect(accessClaims[`${CLAIM}app_user_id`]).toBe(APP_USER_ID);
  });

  it('denies login when Supabase cannot provision a user row (CR69)', async () => {
    stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([]),
      'POST users': rows({ message: 'insert failed' }, 409),
      'GET users?auth0_id': rows([]),
    });
    const { api, accessClaims, denials } = makeApi();

    await expect(onExecutePostLogin(makeEvent(), api)).resolves.toBeUndefined();
    expect(accessClaims).toEqual({});
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatch(/provision user account/i);
  });

  it('denies login for a user with no email when the insert is rejected (CR69)', async () => {
    const calls = stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([]),
      'POST users': rows({ code: '23502', message: 'null value in column "email" violates not-null constraint' }, 400),
      'GET users?auth0_id': rows([]),
    });
    const { api, accessClaims, denials } = makeApi();

    await expect(onExecutePostLogin(makeEvent({ user: { email: undefined } }), api)).resolves.toBeUndefined();
    expect(calls.find((c) => c.method === 'POST')?.body).not.toHaveProperty('email');
    expect(accessClaims).toEqual({});
    expect(denials).toHaveLength(1);
  });

  // Fail-open covers only an unresolved user. A transport failure throws, and Auth0 fails the
  // login; whether it should fail open instead is an owner decision (TS26).
  it.each([
    ['fetch rejects', () => { throw new TypeError('fetch failed'); }],
    ['Supabase answers with a non-JSON body', () => new Response('<html>Bad Gateway</html>', { status: 502 })],
  ])('throws, so the login fails, when %s', async (_case, responder: Responder) => {
    stubFetch({ 'PATCH users?auth0_id': responder, 'GET users?auth0_id': responder });

    await expect(onExecutePostLogin(makeEvent(), makeApi().api)).rejects.toThrow();
  });
});

describe('post-login Action — Supabase third-party auth role claim (CR62)', () => {
  const resolvedUser = { 'PATCH users?auth0_id': rows([{ id: APP_USER_ID }]), ...noRoles };
  const bound = { SUPABASE_TPA_CLIENT_IDS: ` ${OTHER_CLIENT_ID}, ${SUPABASE_CLIENT_ID} ` };

  it('puts role=authenticated on the ID token, and only there, for a listed client', async () => {
    stubFetch(resolvedUser);
    const { api, idClaims, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ secrets: bound, clientId: SUPABASE_CLIENT_ID }), api);

    expect(idClaims.role).toBe('authenticated');
    expect(accessClaims).not.toHaveProperty('role');
  });

  it('sets no role claim for a client that is not listed', async () => {
    stubFetch(resolvedUser);
    const { api, idClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ secrets: { SUPABASE_TPA_CLIENT_IDS: SUPABASE_CLIENT_ID } }), api);

    expect(idClaims).not.toHaveProperty('role');
  });

  it('sets no role claim when the secret is absent, whatever the client', async () => {
    stubFetch(resolvedUser);
    const { api, idClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ clientId: SUPABASE_CLIENT_ID }), api);

    expect(idClaims).not.toHaveProperty('role');
  });

  it('sets no role claim when no users row resolved, even for a listed client', async () => {
    stubFetch({
      'PATCH users?auth0_id': rows([]),
      'GET users?email': rows([]),
      'POST users': rows({ message: 'insert failed' }, 409),
      // The insert's failure is followed by a re-read for a concurrent login's row (S14).
      'GET users?auth0_id': rows([]),
    });
    const { api, idClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ secrets: bound, clientId: SUPABASE_CLIENT_ID }), api);

    expect(idClaims).toEqual({});
  });
});
