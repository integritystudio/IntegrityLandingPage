import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleProvision, PROVISION_ROUTE, unverifiedPlaceholderEmail } from './provision';
import {
  createSupabaseFetchStub,
  httpError,
  type RecordedRequest,
  type RouteResponder,
  TEST_SERVICE_ROLE_KEY,
  TEST_SUPABASE_URL,
} from '../../../lib/test-helpers/supabase-fetch-stub';
import { GATEWAY_ERROR_CODE } from '../error-codes';

const ACTION_TOKEN = 'provision-token-0123456789abcdef';
const ENV = { supabaseUrl: TEST_SUPABASE_URL, serviceRoleKey: TEST_SERVICE_ROLE_KEY, actionToken: ACTION_TOKEN };
const AUTH0_ID = 'auth0|user-1';
const OTHER_AUTH0_ID = 'auth0|user-2';
const EMAIL = 'user@example.com';
const APP_USER_ID = '00000000-0000-4000-8000-000000000001';
const NEW_APP_USER_ID = '00000000-0000-4000-8000-000000000002';
// A pre-Auth0 subject (a Supabase Auth uuid): the only kind of auth0_id the email re-link may claim (CR65).
const PLACEHOLDER_SUBJECT = '00000000-0000-4000-8000-0000000000aa';
// `printf '%s' 'auth0|user-1' | shasum -a 256`, first 32 hex digits.
const PLACEHOLDER_EMAIL = 'unverified-4db8f78c80fbc983b62d57e2d441968c@invalid';
const LEGACY_PLACEHOLDER_PREFIX = 'unverified+';
const RFC_5321_LOCAL_PART_MAX_OCTETS = 64;
const LONG_ID_LENGTH = 1000;
const LOGINS_COUNT = 7;
const LAST_LOGIN = '2026-09-30T05:02:20.000Z';
const USERS = 'users';
const EMAIL_KEY_CONFLICT = { code: '23505', message: 'duplicate key value violates unique constraint "users_email_key"' };
const AUTH0_ID_KEY_CONFLICT = { code: '23505', message: 'duplicate key value violates unique constraint "users_auth0_id_key"' };
const EMAIL_NOT_NULL = { code: '23502', message: 'null value in column "email" violates not-null constraint' };
const STATUS = { OK: 200, CREATED: 201, BAD_REQUEST: 400, UNAUTHORIZED: 401, CONFLICT: 409, UNPROCESSABLE: 422, BAD_GATEWAY: 502, UNAVAILABLE: 503 } as const;

/** The body the post-login Action sends for a verified database-connection user. */
const makeBody = (overrides: Record<string, unknown> = {}) => ({
  auth0_id: AUTH0_ID,
  email: EMAIL,
  email_verified: true,
  connection_strategy: 'auth0',
  name: 'User One',
  nickname: 'user',
  picture: 'https://pic.example/u.png',
  login_count: LOGINS_COUNT,
  last_login: LAST_LOGIN,
  ...overrides,
});

const PROFILE = {
  name: 'User One',
  nickname: 'user',
  picture: 'https://pic.example/u.png',
  email_verified: true,
  login_count: LOGINS_COUNT,
  last_login: LAST_LOGIN,
};

function post(body: unknown, authorization: string | null = `Bearer ${ACTION_TOKEN}`): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authorization !== null) headers.Authorization = authorization;
  return new Request(`https://api.integritystudio.dev${PROVISION_ROUTE}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const jsonResponse = (data: unknown, status: number = STATUS.OK): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const json = (data: unknown, status: number = STATUS.OK): RouteResponder => () => jsonResponse(data, status);

/** The filter column of a users request other than select/limit, e.g. `auth0_id` or `id`. */
const filterColumn = (r: RecordedRequest) => [...r.url.searchParams.keys()].find((k) => k !== 'select' && k !== 'limit');

/**
 * Users requests the current test made with no route. Not thrown: the client catches a throw
 * from fetch as a transport failure, so the handler would answer 503 and a 503 test would pass.
 * Checked after every test instead.
 */
let unroutedUsersRequests: string[] = [];
const UNROUTED_STATUS = 501;

/**
 * Users routes keyed `"<METHOD> <column>"` (`"PATCH auth0_id"`, `"GET email"`, `"POST"`); a
 * users request with no route fails the test by name.
 */
function stubUsers(routes: Record<string, RouteResponder>) {
  const responder = (r: RecordedRequest): Response => {
    const key = r.method === 'POST' ? 'POST' : `${r.method} ${filterColumn(r)}`;
    const route = routes[key];
    if (!route) {
      unroutedUsersRequests.push(key);
      return new Response(`unrouted users request: ${key}`, { status: UNROUTED_STATUS });
    }
    return typeof route === 'function' ? route(r) : route.clone();
  };
  const stub = createSupabaseFetchStub({ [`GET ${USERS}`]: responder, [`PATCH ${USERS}`]: responder, [`POST ${USERS}`]: responder });
  vi.stubGlobal('fetch', stub.fetch);
  return stub;
}

type UserRecord = Record<string, unknown>;

/** `users`' unique keys, named as Postgres names their constraints. */
const USERS_UNIQUE_COLUMNS = ['auth0_id', 'email'] as const;
const USERS_NOT_NULL_COLUMNS = ['auth0_id', 'email'] as const;
const PG_UNIQUE_VIOLATION = '23505';
const PG_NOT_NULL_VIOLATION = '23502';
const PG_RESERVED_PARAMS = new Set(['select', 'limit']);
const EQ_PREFIX = 'eq.';

const pgError = (status: number, code: string, message: string) => jsonResponse({ code, message }, status);

/**
 * A `users` table that answers the handler's PostgREST requests as Postgres would: `eq` filters
 * (a NULL matches nothing), `select` and `limit`, and the table's unique and NOT NULL constraints
 * checked on every insert and update. Each request is applied whole before the next, so two
 * concurrent logins race the way they do against the real table.
 */
function stubUsersTable(initial: UserRecord[] = [], options: { holdInsertsUntil?: number } = {}) {
  const rows: UserRecord[] = initial.map((r) => ({ ...r }));
  let nextId = 0x100;
  const newId = () => `00000000-0000-4000-8000-${(nextId++).toString(16).padStart(12, '0')}`;
  const matching = (url: URL) => rows.filter((row) => [...url.searchParams]
    .filter(([column]) => !PG_RESERVED_PARAMS.has(column))
    .every(([column, filter]) => filter.startsWith(EQ_PREFIX) && row[column] != null && String(row[column]) === filter.slice(EQ_PREFIX.length)));
  const project = (url: URL, row: UserRecord) => {
    const select = url.searchParams.get('select');
    return select ? Object.fromEntries(select.split(',').map((c) => [c, row[c]])) : { ...row };
  };
  /** The constraint `candidate` breaks against every row but `self`, or undefined. */
  const violation = (candidate: UserRecord, self?: UserRecord): Response | undefined => {
    for (const column of USERS_NOT_NULL_COLUMNS) {
      if (candidate[column] == null) return pgError(STATUS.BAD_REQUEST, PG_NOT_NULL_VIOLATION, `null value in column "${column}" violates not-null constraint`);
    }
    for (const column of USERS_UNIQUE_COLUMNS) {
      if (rows.some((row) => row !== self && row[column] === candidate[column])) {
        return pgError(STATUS.CONFLICT, PG_UNIQUE_VIOLATION, `duplicate key value violates unique constraint "users_${column}_key"`);
      }
    }
    return undefined;
  };

  const handle = ({ method, url, body }: RecordedRequest): Response => {
    if (method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? Infinity);
      return jsonResponse(matching(url).slice(0, limit).map((row) => project(url, row)));
    }
    if (method === 'PATCH') {
      const targets = matching(url);
      for (const row of targets) {
        const broken = violation({ ...row, ...(body as UserRecord) }, row);
        if (broken) return broken;
      }
      targets.forEach((row) => Object.assign(row, body));
      return jsonResponse(targets.map((row) => ({ ...row })));
    }
    const inserted: UserRecord[] = [];
    for (const record of body as UserRecord[]) {
      const row = { id: newId(), ...record };
      const broken = violation(row);
      if (broken) return broken;
      rows.push(row);
      inserted.push({ ...row });
    }
    return jsonResponse(inserted, STATUS.CREATED);
  };
  const stub = createSupabaseFetchStub({ [`GET ${USERS}`]: handle, [`PATCH ${USERS}`]: handle, [`POST ${USERS}`]: handle });
  // `holdInsertsUntil: n` holds every insert until n are waiting, so n first logins all read
  // "no row" before any of them writes one: the interleaving that makes the S14 race.
  let releaseInserts: () => void = () => undefined;
  const insertsReleased = new Promise<void>((resolve) => { releaseInserts = resolve; });
  let heldInserts = 0;
  vi.stubGlobal('fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    if (options.holdInsertsUntil && init?.method === 'POST') {
      heldInserts += 1;
      if (heldInserts >= options.holdInsertsUntil) releaseInserts();
      await insertsReleased;
    }
    return stub.fetch(input, init);
  });
  return { rows, stub };
}

const usersCalls = (stub: ReturnType<typeof stubUsers>) => stub.requests.filter((r) => r.table === USERS);
const insertBody = (stub: ReturnType<typeof stubUsers>) => (stub.find('POST', USERS)?.body as Record<string, unknown>[] | undefined)?.[0];

async function provision(body: unknown = makeBody()) {
  const res = await handleProvision(post(body), ENV);
  return { res, body: await res.json() as Record<string, unknown> & { error?: { code?: string } } };
}

beforeEach(() => {
  unroutedUsersRequests = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  expect(unroutedUsersRequests, 'users requests no route answered').toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('handleProvision — authentication', () => {
  it('answers 503 and touches nothing while PROVISION_ACTION_TOKEN is unbound', async () => {
    const stub = stubUsers({});

    const res = await handleProvision(post(makeBody()), { ...ENV, actionToken: undefined });

    expect(res.status).toBe(STATUS.UNAVAILABLE);
    expect((await res.json() as { error: { code: string } }).error.code).toBe(GATEWAY_ERROR_CODE.PROVISION_UNCONFIGURED);
    expect(stub.requests).toHaveLength(0);
  });

  it.each([
    ['no Authorization header', null],
    ['a wrong token', 'Bearer not-the-action-token'],
    ['the token without the Bearer scheme', ACTION_TOKEN],
    ['the token with characters appended', `Bearer ${ACTION_TOKEN}x`],
    ['the token cut short', `Bearer ${ACTION_TOKEN.slice(0, -1)}`],
  ])('answers 401 and touches nothing for %s', async (_label, authorization) => {
    const stub = stubUsers({});

    const res = await handleProvision(post(makeBody(), authorization), ENV);

    expect(res.status).toBe(STATUS.UNAUTHORIZED);
    expect((await res.json() as { error: { code: string } }).error.code).toBe(GATEWAY_ERROR_CODE.PROVISION_TOKEN_INVALID);
    expect(stub.requests).toHaveLength(0);
  });
});

// The scheme is case-insensitive (RFC 7235); the token is not.
it('accepts the token under a lowercase bearer scheme', async () => {
  stubUsersTable();

  const res = await handleProvision(post(makeBody(), `bearer ${ACTION_TOKEN}`), ENV);

  expect(res.status).toBe(STATUS.OK);
});

describe('handleProvision — body', () => {
  it('answers 400 for a body that is not JSON', async () => {
    stubUsers({});

    const { res, body } = await provision('{');

    expect(res.status).toBe(STATUS.BAD_REQUEST);
    expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.BODY_NOT_JSON);
  });

  // Only a literal boolean counts: a string 'true' or a missing flag is not verification (CR51).
  it.each([
    ['no auth0_id', { auth0_id: undefined }],
    ['an empty auth0_id', { auth0_id: '' }],
    ['email_verified as a string', { email_verified: 'true' }],
    ['email_verified missing', { email_verified: undefined }],
    ['email_verified null', { email_verified: null }],
    ['a last_login that is not a timestamp', { last_login: 'yesterday' }],
    ['a negative login_count', { login_count: -1 }],
    ['an unknown field', { roles: ['admin'] }],
  ])('answers 422 and touches nothing for %s', async (_label, overrides) => {
    const stub = stubUsers({});

    const { res, body } = await provision(makeBody(overrides));

    expect(res.status).toBe(STATUS.UNPROCESSABLE);
    expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.REQUEST_INVALID);
    expect(stub.requests).toHaveLength(0);
  });
});

describe('handleProvision — step 1: profile write (UA02, S13)', () => {
  it('writes the profile onto the auth0_id row in the same request that finds it', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID, email: EMAIL }]) });

    const { res, body } = await provision();

    expect(res.status).toBe(STATUS.OK);
    expect(body).toEqual({ app_user_id: APP_USER_ID });
    const calls = usersCalls(stub);
    expect(calls.map((c) => c.method)).toEqual(['PATCH']);
    expect(calls[0].url.searchParams.get('auth0_id')).toBe(`eq.${AUTH0_ID}`);
    expect(calls[0].headers.prefer).toBe('return=representation');
    expect(calls[0].body).toEqual({ ...PROFILE, email: EMAIL });
  });

  it('is idempotent: a repeated call resolves the same row and inserts nothing', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID, email: EMAIL }]) });

    const first = await provision();
    const second = await provision();

    expect([first.body, second.body]).toEqual([{ app_user_id: APP_USER_ID }, { app_user_id: APP_USER_ID }]);
    expect(stub.find('POST', USERS)).toBeUndefined();
  });

  it('never writes an unverified address onto the row', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID, email: EMAIL }]) });

    await provision(makeBody({ email: 'victim@corp.com', email_verified: false }));

    expect(stub.find('PATCH', USERS)?.body).not.toHaveProperty('email');
  });

  it('writes the profile without the email when another row already holds the address', async () => {
    let writes = 0;
    const stub = stubUsers({
      'PATCH auth0_id': () => {
        writes += 1;
        return writes === 1
          ? new Response(JSON.stringify(EMAIL_KEY_CONFLICT), { status: STATUS.CONFLICT })
          : new Response(JSON.stringify([{ id: APP_USER_ID, email: 'old@example.com' }]), { status: STATUS.OK });
      },
    });

    const { res, body } = await provision();

    const patches = stub.findAll('PATCH', USERS);
    expect(patches).toHaveLength(2);
    expect(patches[1].body).not.toHaveProperty('email');
    expect(patches[1].body).toMatchObject({ name: 'User One', login_count: LOGINS_COUNT });
    expect(res.status).toBe(STATUS.OK);
    expect(body).toEqual({ app_user_id: APP_USER_ID });
  });

  // CR60 and UA02: the Action decides last_login (absent on a refresh-token exchange, the
  // session's authentication time on a silent sign-in); the gateway stores exactly that.
  it('stores last_login as sent, so a silent sign-in keeps the session\'s login time', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID }]) });

    await provision(makeBody({ last_login: LAST_LOGIN }));

    expect(stub.find('PATCH', USERS)?.body).toHaveProperty('last_login', LAST_LOGIN);
  });

  it('does not touch last_login when the Action sends none (a refresh-token exchange)', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID }]) });

    await provision(makeBody({ last_login: undefined }));

    const patched = stub.find('PATCH', USERS)?.body;
    expect(patched).not.toHaveProperty('last_login');
    expect(patched).toHaveProperty('login_count', LOGINS_COUNT);
  });

  it('leaves login_count alone when Auth0 supplied no stats', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID }]) });

    await provision(makeBody({ login_count: undefined }));

    expect(stub.find('PATCH', USERS)?.body).not.toHaveProperty('login_count');
  });

  it('falls back to a read when the profile write fails, so the user still resolves', async () => {
    const stub = stubUsers({
      'PATCH auth0_id': json({ message: 'column does not exist' }, STATUS.BAD_REQUEST),
      'GET auth0_id': json([{ id: APP_USER_ID, email: EMAIL }]),
    });

    const { body } = await provision();

    expect(usersCalls(stub).map((c) => c.method)).toEqual(['PATCH', 'PATCH', 'GET']);
    expect(body).toEqual({ app_user_id: APP_USER_ID });
  });

  it('replaces the placeholder with the real address on the first login after verification', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([{ id: APP_USER_ID, email: PLACEHOLDER_EMAIL }]) });

    await provision();

    expect(stub.find('PATCH', USERS)?.body).toMatchObject({ email: EMAIL });
  });
});

describe('handleProvision — step 2: email re-link (CR51, CR65)', () => {
  it('backfills auth0_id and the profile onto a placeholder row found by email, by compare-and-set', async () => {
    const stub = stubUsers({
      'PATCH auth0_id': json([]),
      'GET email': json([{ id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT }]),
      'PATCH id': json([{ id: APP_USER_ID }]),
    });

    const { body } = await provision();

    const lookup = stub.requests.find((r) => r.method === 'GET' && r.url.searchParams.has('email'));
    expect(lookup?.url.searchParams.get('email')).toBe(`eq.${EMAIL}`);
    const backfill = stub.requests.find((r) => r.method === 'PATCH' && r.url.searchParams.has('id'));
    expect(backfill?.url.searchParams.get('id')).toBe(`eq.${APP_USER_ID}`);
    expect(backfill?.url.searchParams.get('auth0_id')).toBe(`eq.${PLACEHOLDER_SUBJECT}`);
    expect(backfill?.body).toMatchObject({ auth0_id: AUTH0_ID, name: 'User One', login_count: LOGINS_COUNT });
    expect(body).toEqual({ app_user_id: APP_USER_ID });
  });

  it('provisions a fresh row, holding a placeholder, without an email lookup when the email is unverified', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([]), 'POST': json([{ id: NEW_APP_USER_ID }], STATUS.CREATED) });

    const { body } = await provision(makeBody({ email_verified: false }));

    expect(stub.requests.some((r) => r.method === 'GET')).toBe(false);
    expect(stub.requests.some((r) => r.url.searchParams.has('id') || r.url.searchParams.has('email'))).toBe(false);
    expect(insertBody(stub)).toMatchObject({ auth0_id: AUTH0_ID, email: PLACEHOLDER_EMAIL, email_verified: false });
    expect(body).toEqual({ app_user_id: NEW_APP_USER_ID });
  });

  it('stores a placeholder, not an unverified address, so the address stays free for its owner', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([]), 'POST': json([{ id: APP_USER_ID }], STATUS.CREATED) });

    await provision(makeBody({ email: 'victim@corp.com', email_verified: false }));

    expect(insertBody(stub)?.email).toBe(PLACEHOLDER_EMAIL);
  });

  it('gives each unverified identity its own placeholder, so two cannot collide on users_email_key', async () => {
    const placeholders: unknown[] = [];
    for (const auth0_id of [AUTH0_ID, OTHER_AUTH0_ID]) {
      const stub = stubUsers({ 'PATCH auth0_id': json([]), 'POST': json([{ id: APP_USER_ID }], STATUS.CREATED) });
      await provision(makeBody({ auth0_id, email: 'same@corp.com', email_verified: false }));
      placeholders.push(insertBody(stub)?.email);
    }

    expect(new Set(placeholders).size).toBe(2);
  });

  it.each([
    ['samlp|acme|john.doe', 'samlp|acme|john-doe'],
    ['auth0|a-b', 'auth0|a|b'],
    ['oidc|ü', 'oidc|-c3-bc'],
    ['oidc|\u{1F600}', 'oidc|\u{1F601}'],
    ['auth0|2fab', 'auth0/ab'],
  ])('gives %s and %s different placeholders', async (first, second) => {
    expect(await unverifiedPlaceholderEmail(first)).not.toBe(await unverifiedPlaceholderEmail(second));
  });

  it('derives the placeholder from a SHA-256 digest of the Auth0 id', async () => {
    expect(await unverifiedPlaceholderEmail('samlp|acme|john.doe')).toBe('unverified-07febd4b5088077153d8b82cb364fd25@invalid');
  });

  it.each([
    ['a long id', `samlp|acme|${'x'.repeat(LONG_ID_LENGTH)}`],
    ['an astral id', `oidc|${'\u{1F600}'.repeat(LONG_ID_LENGTH)}`],
    ['an empty id', ''],
  ])('keeps the local part within RFC 5321 for %s, outside the legacy format', async (_label, auth0Id) => {
    const placeholder = await unverifiedPlaceholderEmail(auth0Id);
    const [localPart] = placeholder.split('@');

    expect(placeholder).toMatch(/^unverified-[0-9a-f]{32}@invalid$/);
    expect(new TextEncoder().encode(localPart).length).toBeLessThanOrEqual(RFC_5321_LOCAL_PART_MAX_OCTETS);
    expect(placeholder.startsWith(LEGACY_PLACEHOLDER_PREFIX)).toBe(false);
  });

  it.each(['google-oauth2', 'github', 'samlp', 'windowslive', 'oidc'])(
    'skips the email re-link for the "%s" strategy even when the email is verified',
    async (strategy) => {
      const stub = stubUsers({ 'PATCH auth0_id': json([]), 'POST': json([{ id: APP_USER_ID }], STATUS.CREATED) });

      const { body } = await provision(makeBody({ connection_strategy: strategy }));

      expect(stub.requests.some((r) => r.method === 'GET')).toBe(false);
      expect(insertBody(stub)).toMatchObject({ auth0_id: AUTH0_ID, email: EMAIL });
      expect(body).toEqual({ app_user_id: APP_USER_ID });
    },
  );

  it('skips the email re-link when no connection strategy is sent', async () => {
    const stub = stubUsers({ 'PATCH auth0_id': json([]), 'POST': json([{ id: APP_USER_ID }], STATUS.CREATED) });

    await provision(makeBody({ connection_strategy: undefined }));

    expect(stub.requests.some((r) => r.method === 'GET')).toBe(false);
  });

  describe('the re-link is one-way', () => {
    it.each([OTHER_AUTH0_ID, 'google-oauth2|1234'])('refuses to take a row held by %s and answers 409', async (heldBy) => {
      const stub = stubUsers({
        'PATCH auth0_id': json([]),
        'GET email': json([{ id: APP_USER_ID, email: EMAIL, auth0_id: heldBy }]),
        'POST': json(EMAIL_KEY_CONFLICT, STATUS.CONFLICT),
        'GET auth0_id': json([]),
      });

      const { res, body } = await provision();

      expect(stub.requests.some((r) => r.method === 'PATCH' && r.url.searchParams.has('id'))).toBe(false);
      expect(res.status).toBe(STATUS.CONFLICT);
      expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.PROVISION_USER_UNRESOLVED);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('refusing to re-link'));
    });

    it('answers 409 when another login claimed the placeholder first', async () => {
      stubUsers({
        'PATCH auth0_id': json([]),
        'GET email': json([{ id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT }]),
        'PATCH id': json([]),
        'POST': json(EMAIL_KEY_CONFLICT, STATUS.CONFLICT),
        'GET auth0_id': json([]),
      });

      const { res, body } = await provision();

      expect(res.status).toBe(STATUS.CONFLICT);
      expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.PROVISION_USER_UNRESOLVED);
    });

    it('keeps a re-linked row with its first identity across alternate logins', async () => {
      // One users row, filtered the way PostgREST would.
      const row: Record<string, string> = { id: APP_USER_ID, email: EMAIL, auth0_id: PLACEHOLDER_SUBJECT };
      const matches = (url: URL) => [...url.searchParams].every(([column, filter]) =>
        column === 'select' || column === 'limit' || filter === `eq.${row[column]}`);
      const patchRow = ({ url, body }: RecordedRequest) =>
        new Response(JSON.stringify(matches(url) ? [Object.assign(row, body)] : []), { status: STATUS.OK });
      stubUsers({
        'PATCH auth0_id': patchRow,
        'GET email': ({ url }) => new Response(JSON.stringify(matches(url) ? [row] : []), { status: STATUS.OK }),
        'PATCH id': patchRow,
        'POST': json(EMAIL_KEY_CONFLICT, STATUS.CONFLICT),
        'GET auth0_id': json([]),
      });

      const first = await provision(makeBody({ auth0_id: AUTH0_ID }));
      const second = await provision(makeBody({ auth0_id: OTHER_AUTH0_ID }));
      const firstAgain = await provision(makeBody({ auth0_id: AUTH0_ID }));

      expect(first.body).toEqual({ app_user_id: APP_USER_ID });
      expect(second.res.status).toBe(STATUS.CONFLICT);
      expect(firstAgain.body).toEqual({ app_user_id: APP_USER_ID });
      expect(row.auth0_id).toBe(AUTH0_ID);
    });
  });
});

describe('handleProvision — step 3: insert (S14, CR69)', () => {
  it('provisions a new user with the profile', async () => {
    const stub = stubUsers({
      'PATCH auth0_id': json([]),
      'GET email': json([]),
      'POST': json([{ id: APP_USER_ID }], STATUS.CREATED),
    });

    const { res, body } = await provision();

    expect(insertBody(stub)).toEqual({ auth0_id: AUTH0_ID, email: EMAIL, ...PROFILE });
    expect(res.status).toBe(STATUS.OK);
    expect(body).toEqual({ app_user_id: APP_USER_ID });
  });

  it('resolves the row a concurrent first login created when its own insert hits users_auth0_id_key', async () => {
    const stub = stubUsers({
      'PATCH auth0_id': json([]),
      'GET email': json([]),
      'POST': json(AUTH0_ID_KEY_CONFLICT, STATUS.CONFLICT),
      'GET auth0_id': json([{ id: APP_USER_ID, email: EMAIL }]),
    });

    const { res, body } = await provision();

    expect(res.status).toBe(STATUS.OK);
    expect(body).toEqual({ app_user_id: APP_USER_ID });
    expect(usersCalls(stub).at(-1)?.url.searchParams.get('auth0_id')).toBe(`eq.${AUTH0_ID}`);
  });

  it('answers 409 when Supabase rejects the insert and no row exists', async () => {
    stubUsers({
      'PATCH auth0_id': json([]),
      'GET email': json([]),
      'POST': json({ message: 'insert failed' }, STATUS.CONFLICT),
      'GET auth0_id': json([]),
    });

    const { res, body } = await provision();

    expect(res.status).toBe(STATUS.CONFLICT);
    expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.PROVISION_USER_UNRESOLVED);
  });

  it('inserts no email for an identity with none, and answers 409 when the insert is rejected', async () => {
    const stub = stubUsers({
      'PATCH auth0_id': json([]),
      'POST': json(EMAIL_NOT_NULL, STATUS.BAD_REQUEST),
      'GET auth0_id': json([]),
    });

    const { res, body } = await provision(makeBody({ email: undefined }));

    expect(insertBody(stub)).not.toHaveProperty('email');
    expect(stub.requests.some((r) => r.url.searchParams.has('email'))).toBe(false);
    expect(res.status).toBe(STATUS.CONFLICT);
    expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.PROVISION_USER_UNRESOLVED);
  });
});

describe('handleProvision — Supabase down or refusing', () => {
  const throwing: RouteResponder = () => { throw new TypeError('fetch failed'); };

  it.each([
    ['every call fails with 503', httpError(STATUS.UNAVAILABLE)],
    ['every call answers a non-JSON 502', httpError(STATUS.BAD_GATEWAY, '<html>Bad Gateway</html>')],
    ['every call fails in transport', throwing],
  ])('answers 503 gateway_supabase_unavailable, with Retry-After, when %s', async (_label, responder) => {
    stubUsers({ 'PATCH auth0_id': responder, 'GET auth0_id': responder, 'GET email': responder, 'POST': responder });

    const { res, body } = await provision();

    expect(res.status).toBe(STATUS.UNAVAILABLE);
    expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE);
    expect(res.headers.get('Retry-After')).not.toBeNull();
  });

  it('answers 503 gateway_supabase_refused when Supabase refuses the service-role key', async () => {
    const refused = httpError(STATUS.UNAUTHORIZED);
    stubUsers({ 'PATCH auth0_id': refused, 'GET auth0_id': refused, 'GET email': refused, 'POST': refused });

    const { res, body } = await provision();

    expect(res.status).toBe(STATUS.UNAVAILABLE);
    expect(body.error?.code).toBe(GATEWAY_ERROR_CODE.SUPABASE_REFUSED);
  });
});

describe('handleProvision — against a users table with its constraints', () => {
  it('creates the row on the first login and finds and updates it on the next', async () => {
    const { rows } = stubUsersTable();

    const first = await provision(makeBody({ login_count: 1 }));
    const second = await provision(makeBody({ login_count: 2 }));

    expect(first.res.status).toBe(STATUS.OK);
    expect(second.body).toEqual(first.body);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.body.app_user_id, auth0_id: AUTH0_ID, email: EMAIL, login_count: 2 });
  });

  it('gives two concurrent first logins of one identity the same row (S14)', async () => {
    const { rows, stub } = stubUsersTable([], { holdInsertsUntil: 2 });

    const [a, b] = await Promise.all([provision(), provision()]);

    // Both inserted, so the race happened and one insert hit users_auth0_id_key.
    expect(stub.findAll('POST', USERS)).toHaveLength(2);
    expect(a.res.status).toBe(STATUS.OK);
    expect(b.res.status).toBe(STATUS.OK);
    expect(b.body).toEqual(a.body);
    expect(rows).toHaveLength(1);
  });

  it('keeps unverified identities whose ids differ only in punctuation apart, and the address free', async () => {
    const { rows } = stubUsersTable();
    const claimed = { email: 'victim@corp.com', email_verified: false, connection_strategy: 'samlp' };

    const dot = await provision(makeBody({ auth0_id: 'samlp|acme|john.doe', ...claimed }));
    const dash = await provision(makeBody({ auth0_id: 'samlp|acme|john-doe', ...claimed }));
    const owner = await provision(makeBody({ auth0_id: AUTH0_ID, email: 'victim@corp.com' }));

    expect([dot.res.status, dash.res.status, owner.res.status]).toEqual([STATUS.OK, STATUS.OK, STATUS.OK]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(rows.find((row) => row.auth0_id === AUTH0_ID)?.email).toBe('victim@corp.com');
  });
});
