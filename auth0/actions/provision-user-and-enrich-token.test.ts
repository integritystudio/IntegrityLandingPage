import { createRequire } from 'node:module';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProvisionUserBodySchema } from '../../workers/lib/types/request-bodies';

// Loaded exactly as Auth0 runs it: a CommonJS module exporting onExecutePostLogin.
const require = createRequire(import.meta.url);
const { onExecutePostLogin } = require('./provision-user-and-enrich-token.cjs') as {
  onExecutePostLogin: (event: unknown, api: unknown) => Promise<void>;
};

const PROVISION_ENDPOINT_URL = 'https://api.example.test/v1/internal/provision';
const PROVISION_ACTION_TOKEN = 'provision-action-token';
const AUTH0_ID = 'auth0|user-1';
const EMAIL = 'user@example.com';
const APP_USER_ID = '00000000-0000-4000-8000-000000000001';
const STORED_APP_USER_ID = '00000000-0000-4000-8000-000000000009';
const LOGINS_COUNT = 7;
const CLAIM = 'https://integritystudio.dev/';
const APP_USER_ID_CLAIM = `${CLAIM}app_user_id`;
const SUPABASE_CLIENT_ID = 'client-supabase-spa';
const OTHER_CLIENT_ID = 'client-native-app';
const REFRESH_PROTOCOL = 'oauth2-refresh-token';
const DENY_MESSAGE = 'Unable to provision user account. Please try again.';
const STATUS = { OK: 200, CONFLICT: 409, BAD_GATEWAY: 502, UNAVAILABLE: 503 } as const;

interface Call { url: string; init: RequestInit; body: Record<string, unknown> }
type Responder = () => Response | Promise<Response>;

const resolved = (appUserId = APP_USER_ID): Responder => () => Response.json({ app_user_id: appUserId });
const refused = (status: number, code: string): Responder => () => Response.json({ error: { message: 'refused', code } }, { status });

/** Every body sent in the current test, checked against the endpoint's schema after it. */
let sentBodies: unknown[] = [];

/** Stubs fetch (the network boundary); every call is recorded with its parsed JSON body. */
function stubFetch(responder: Responder = resolved()) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body));
    sentBodies.push(body);
    calls.push({ url, init, body });
    return responder();
  }));
  return calls;
}

/**
 * `user` fields are merged over a verified default user, e.g. `{ user: { email_verified: false } }`;
 * `secrets` over the two the Action always has. The default client is not Supabase-bound, and
 * the default user has no `app_user_id` stored in app_metadata (a first login).
 */
function makeEvent(overrides: {
  protocol?: string;
  stats?: unknown;
  user?: Record<string, unknown>;
  storedAppUserId?: string;
  secrets?: Record<string, string>;
  clientId?: string;
  connection?: { strategy: string; name?: string };
  authentication?: { methods: Array<{ name: string; timestamp: string }> };
} = {}) {
  return {
    secrets: { PROVISION_ENDPOINT_URL, PROVISION_ACTION_TOKEN, ...overrides.secrets },
    client: { client_id: overrides.clientId ?? OTHER_CLIENT_ID },
    connection: overrides.connection ?? { strategy: 'auth0', name: 'Username-Password-Authentication' },
    user: {
      user_id: AUTH0_ID, email: EMAIL, name: 'User One', nickname: 'user', picture: 'https://pic.example/u.png', email_verified: true,
      app_metadata: overrides.storedAppUserId ? { app_user_id: overrides.storedAppUserId } : {},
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
  const appMetadataWrites: Array<[string, unknown]> = [];
  const denials: string[] = [];
  return {
    idClaims,
    accessClaims,
    appMetadataWrites,
    denials,
    api: {
      idToken: { setCustomClaim: (k: string, v: unknown) => { idClaims[k] = v; } },
      accessToken: { setCustomClaim: (k: string, v: unknown) => { accessClaims[k] = v; } },
      user: { setAppMetadata: (k: string, v: unknown) => { appMetadataWrites.push([k, v]); } },
      access: { deny: (reason: string) => { denials.push(reason); } },
    },
  };
}

beforeEach(() => {
  sentBodies = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// The endpoint's schema is `.strict()`: a field the Action adds, renames or sends as the wrong
// type answers 422 and denies every login. Checking every sent body here makes each scenario
// below a contract test against the real schema (workers/lib/types/request-bodies.ts).
afterEach(() => {
  for (const body of sentBodies) {
    expect(ProvisionUserBodySchema.safeParse(body).error?.issues).toBeUndefined();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('post-login Action — the provisioning call', () => {
  it('posts the identity and profile to PROVISION_ENDPOINT_URL with the Action token, bounded by a timeout', async () => {
    const calls = stubFetch();

    await onExecutePostLogin(makeEvent(), makeApi().api);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(PROVISION_ENDPOINT_URL);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toMatchObject({ Authorization: `Bearer ${PROVISION_ACTION_TOKEN}` });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0].body).toEqual({
      auth0_id: AUTH0_ID,
      email: EMAIL,
      connection_strategy: 'auth0',
      name: 'User One',
      nickname: 'user',
      picture: 'https://pic.example/u.png',
      email_verified: true,
      login_count: LOGINS_COUNT,
      last_login: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it('calls only the gateway, sending the connection strategy as Auth0 reports it', async () => {
    const calls = stubFetch();

    await onExecutePostLogin(makeEvent({ connection: { strategy: 'google-oauth2' } }), makeApi().api);

    expect(calls.map((c) => c.url)).toEqual([PROVISION_ENDPOINT_URL]);
    expect(calls[0].body.connection_strategy).toBe('google-oauth2');
  });

  // Only a literal `true` counts as verified: a missing flag or a string is not verification (CR51).
  it.each([false, undefined, null, 'false', 'true'])('sends email_verified false when Auth0 reports %j', async (emailVerified) => {
    const calls = stubFetch();

    await onExecutePostLogin(makeEvent({ user: { email_verified: emailVerified } }), makeApi().api);

    expect(calls[0].body.email_verified).toBe(false);
  });

  it('leaves login_count out when Auth0 supplies no stats', async () => {
    const calls = stubFetch();

    await onExecutePostLogin(makeEvent({ stats: undefined }), makeApi().api);

    expect(calls[0].body).not.toHaveProperty('login_count');
  });

  // CR60: a silent sign-in (an /authorize that reuses the Auth0 session) runs post-login too,
  // and Auth0 does not count it. `event.authentication.methods` carries the session's methods
  // with the time each was used, so last_login is that time on a login and on a session reuse.
  describe('last_login follows event.authentication.methods (CR60)', () => {
    const NOW = new Date('2026-09-30T05:05:36.000Z');

    it('sends the latest method timestamp on a login, without a silent sign-in log line', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      const calls = stubFetch();
      const authentication = {
        methods: [
          { name: 'pwd', timestamp: '2026-09-30T05:05:30.000Z' },
          { name: 'mfa', timestamp: '2026-09-30T05:05:34.000Z' },
        ],
      };

      await onExecutePostLogin(makeEvent({ authentication }), makeApi().api);

      expect(calls[0].body).toHaveProperty('last_login', '2026-09-30T05:05:34.000Z');
      expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toMatch(/silent sign-in/);
    });

    it('keeps last_login at the session\'s login time on a silent sign-in, logs it, and still provisions', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      const calls = stubFetch();
      const authentication = { methods: [{ name: 'pwd', timestamp: '2026-09-30T05:02:20.000Z' }] };

      await onExecutePostLogin(makeEvent({ authentication, storedAppUserId: APP_USER_ID }), makeApi().api);

      expect(calls).toHaveLength(1);
      expect(calls[0].body).toHaveProperty('last_login', '2026-09-30T05:02:20.000Z');
      expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toMatch(/silent sign-in for auth0\|user-1: session authenticated 2026-09-30T05:02:20.000Z/);
    });

    it('falls back to now when the event carries no authentication methods', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
      const calls = stubFetch();

      await onExecutePostLogin(makeEvent({ authentication: { methods: [] } }), makeApi().api);

      expect(calls[0].body).toHaveProperty('last_login', NOW.toISOString());
    });
  });
});

describe('post-login Action — refresh-token exchange', () => {
  it('makes no call and issues the stored app_user_id when app_metadata holds one', async () => {
    const calls = stubFetch();
    const { api, accessClaims, appMetadataWrites, denials } = makeApi();

    await onExecutePostLogin(makeEvent({ protocol: REFRESH_PROTOCOL, storedAppUserId: STORED_APP_USER_ID }), api);

    expect(calls).toHaveLength(0);
    expect(accessClaims[APP_USER_ID_CLAIM]).toBe(STORED_APP_USER_ID);
    expect(appMetadataWrites).toEqual([]);
    expect(denials).toEqual([]);
  });

  it('falls through to the login path, without touching last_login, when nothing is stored', async () => {
    const calls = stubFetch();
    const { api, accessClaims, appMetadataWrites } = makeApi();

    await onExecutePostLogin(makeEvent({ protocol: REFRESH_PROTOCOL }), api);

    expect(calls).toHaveLength(1);
    expect(calls[0].body).not.toHaveProperty('last_login');
    expect(calls[0].body.login_count).toBe(LOGINS_COUNT);
    expect(appMetadataWrites).toEqual([['app_user_id', APP_USER_ID]]);
    expect(accessClaims[APP_USER_ID_CLAIM]).toBe(APP_USER_ID);
  });

  it('denies a refresh with nothing stored when provisioning fails', async () => {
    stubFetch(refused(STATUS.UNAVAILABLE, 'gateway_supabase_unavailable'));
    const { api, denials } = makeApi();

    await onExecutePostLogin(makeEvent({ protocol: REFRESH_PROTOCOL }), api);

    expect(denials).toEqual([DENY_MESSAGE]);
  });
});

describe('post-login Action — storing app_user_id in app_metadata', () => {
  it('stores the id on a first login', async () => {
    stubFetch();
    const { api, appMetadataWrites, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(appMetadataWrites).toEqual([['app_user_id', APP_USER_ID]]);
    expect(accessClaims[APP_USER_ID_CLAIM]).toBe(APP_USER_ID);
  });

  it('does not write app_metadata when the returned id matches the stored one', async () => {
    stubFetch();
    const { api, appMetadataWrites } = makeApi();

    await onExecutePostLogin(makeEvent({ storedAppUserId: APP_USER_ID }), api);

    expect(appMetadataWrites).toEqual([]);
  });

  it('replaces a stored id that differs from the one returned, and issues the returned one', async () => {
    stubFetch();
    const { api, appMetadataWrites, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ storedAppUserId: STORED_APP_USER_ID }), api);

    expect(appMetadataWrites).toEqual([['app_user_id', APP_USER_ID]]);
    expect(accessClaims[APP_USER_ID_CLAIM]).toBe(APP_USER_ID);
  });
});

describe('post-login Action — provisioning failure', () => {
  const FAILURES: Array<[string, Responder]> = [
    ['the gateway answers 409 (user unresolved)', refused(STATUS.CONFLICT, 'gateway_provision_user_unresolved')],
    ['the gateway answers 503 (Supabase down)', refused(STATUS.UNAVAILABLE, 'gateway_supabase_unavailable')],
    ['the gateway answers a non-JSON 502', () => new Response('<html>Bad Gateway</html>', { status: STATUS.BAD_GATEWAY })],
    ['the call fails in transport', () => { throw new TypeError('fetch failed'); }],
    ['the call times out', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }],
    ['the gateway answers 200 without an app_user_id', () => Response.json({})],
    ['the gateway answers 200 with a body that is not JSON', () => new Response('ok', { status: STATUS.OK })],
  ];

  it.each(FAILURES)('denies a first login, with no claims, when %s', async (_case, responder) => {
    stubFetch(responder);
    const { api, accessClaims, idClaims, appMetadataWrites, denials } = makeApi();
    const event = makeEvent({ secrets: { SUPABASE_TPA_CLIENT_IDS: SUPABASE_CLIENT_ID }, clientId: SUPABASE_CLIENT_ID });

    await expect(onExecutePostLogin(event, api)).resolves.toBeUndefined();

    expect(denials).toEqual([DENY_MESSAGE]);
    expect(accessClaims).toEqual({});
    expect(idClaims).toEqual({});
    expect(appMetadataWrites).toEqual([]);
  });

  it.each(FAILURES)('lets a returning user in on the stored id when %s', async (_case, responder) => {
    stubFetch(responder);
    const { api, accessClaims, appMetadataWrites, denials } = makeApi();

    await onExecutePostLogin(makeEvent({ storedAppUserId: STORED_APP_USER_ID }), api);

    expect(denials).toEqual([]);
    expect(accessClaims[APP_USER_ID_CLAIM]).toBe(STORED_APP_USER_ID);
    expect(appMetadataWrites).toEqual([]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('continuing with the stored app_user_id'));
  });

  it('logs the gateway\'s refusal code', async () => {
    stubFetch(refused(STATUS.CONFLICT, 'gateway_provision_user_unresolved'));

    await onExecutePostLogin(makeEvent(), makeApi().api);

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('409 (gateway_provision_user_unresolved)'));
  });
});

describe('post-login Action — claims', () => {
  it('issues only app_user_id: no roles or permissions claims on either token', async () => {
    stubFetch();
    const { api, idClaims, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent(), api);

    expect(accessClaims).toEqual({ [APP_USER_ID_CLAIM]: APP_USER_ID });
    expect(idClaims).toEqual({});
  });
});

describe('post-login Action — Supabase third-party auth role claim (CR62)', () => {
  const bound = { SUPABASE_TPA_CLIENT_IDS: ` ${OTHER_CLIENT_ID}, ${SUPABASE_CLIENT_ID} ` };

  it('puts role=authenticated on the ID token, and only there, for a listed client', async () => {
    stubFetch();
    const { api, idClaims, accessClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ secrets: bound, clientId: SUPABASE_CLIENT_ID }), api);

    expect(idClaims.role).toBe('authenticated');
    expect(accessClaims).not.toHaveProperty('role');
  });

  it('puts the role claim on a refresh for a listed client, from the stored id, without a call', async () => {
    const calls = stubFetch();
    const { api, idClaims } = makeApi();
    const event = makeEvent({ secrets: bound, clientId: SUPABASE_CLIENT_ID, protocol: REFRESH_PROTOCOL, storedAppUserId: APP_USER_ID });

    await onExecutePostLogin(event, api);

    expect(calls).toHaveLength(0);
    expect(idClaims.role).toBe('authenticated');
  });

  it('sets no role claim for a client that is not listed', async () => {
    stubFetch();
    const { api, idClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ secrets: { SUPABASE_TPA_CLIENT_IDS: SUPABASE_CLIENT_ID } }), api);

    expect(idClaims).not.toHaveProperty('role');
  });

  it('sets no role claim when the secret is absent, whatever the client', async () => {
    stubFetch();
    const { api, idClaims } = makeApi();

    await onExecutePostLogin(makeEvent({ clientId: SUPABASE_CLIENT_ID }), api);

    expect(idClaims).not.toHaveProperty('role');
  });
});
