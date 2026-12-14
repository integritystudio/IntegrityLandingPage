import { ok, conflict, unauthorized, serviceUnavailable, getBearerToken } from '../../../lib/http';
import { secretsEqual } from '../../../lib/crypto';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import { ProvisionUserBodySchema, type ProvisionUserBody } from '../../../lib/types/request-bodies';
import { codedValidationError, isSupabaseRefusal, parseJsonBody, supabaseFailure } from '../lib/coded-errors';
import { supabaseErrorType } from '../lib/dependency-span';
import { GATEWAY_ERROR_CODE } from '../error-codes';

const LOG_PREFIX = '[provision]';
const USERS_TABLE = 'users';
const UNRESOLVED_MESSAGE = 'Unable to provision user account';

export const PROVISION_ROUTE = '/v1/internal/provision';

export interface ProvisionEnv {
  supabaseUrl: string;
  serviceRoleKey: string;
  /** Shared secret the post-login Action sends as `Authorization: Bearer <token>` (PROVISION_ACTION_TOKEN). */
  actionToken?: string;
}

interface UserRow extends Record<string, unknown> {
  id: string;
  email?: string;
  auth0_id?: string;
}

/** The only strategy allowed to re-link by email: the built-in database connection (CR65). */
const RELINK_CONNECTION_STRATEGY = 'auth0';

/**
 * Every Auth0 user_id is `<provider>|<id>` (`auth0|…`, `google-oauth2|…`). A users row whose
 * auth0_id has that shape belongs to an Auth0 identity, and the email re-link never takes it
 * from that identity (CR65); anything else is a pre-Auth0 placeholder the re-link may claim once.
 */
const AUTH0_SUBJECT_SEPARATOR = '|';

function isAuth0Subject(value: unknown): boolean {
  return typeof value === 'string' && value.includes(AUTH0_SUBJECT_SEPARATOR);
}

/**
 * users.email is NOT NULL and unique, so a row needs an address before one is verified. An
 * unverified address is never stored there (it would let anyone hold an address and make
 * `users_email_key` deny its real owner's first login); the row gets this placeholder instead,
 * on the reserved `.invalid` domain (RFC 2606), unique per identity. Step 1 replaces it with
 * the real address on the first login after the address is verified.
 */
const UNVERIFIED_EMAIL_DOMAIN = 'invalid';
const UNVERIFIED_EMAIL_LOCAL_PREFIX = 'unverified+';
const NON_ALPHANUMERIC = /[^A-Za-z0-9]/gu;
const BYTE_ESCAPE = '-';
const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;
const utf8 = new TextEncoder();

/** Each UTF-8 byte as `-` and two hex digits: every escape has one width, so the encoding is reversible. */
function escapeBytes(char: string): string {
  return [...utf8.encode(char)]
    .map((byte) => BYTE_ESCAPE + byte.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, '0'))
    .join('');
}

/**
 * The local part keeps letters and digits and escapes every other character, `-` included, so
 * two Auth0 ids never share a placeholder (`samlp|acme|john.doe` and `samlp|acme|john-doe` did
 * when both mapped to `-`, and the second identity's first login hit `users_email_key`).
 */
export function unverifiedPlaceholderEmail(auth0Id: string): string {
  return `${UNVERIFIED_EMAIL_LOCAL_PREFIX}${auth0Id.replace(NON_ALPHANUMERIC, escapeBytes)}@${UNVERIFIED_EMAIL_DOMAIN}`;
}

const SERVER_ERROR_PREFIX = '5';
const TRANSPORT_ERROR_TYPE = '_OTHER';

/** A failure that says Supabase is down or refused us, rather than that it rejected the row. */
function isDependencyFailure(error: string): boolean {
  const type = supabaseErrorType(error);
  return type === TRANSPORT_ERROR_TYPE || type.startsWith(SERVER_ERROR_PREFIX) || isSupabaseRefusal(error);
}

/**
 * Steps 1-3 of resolving an Auth0 identity to its `users` row. A failed call reads as "no row",
 * as each step's fallback expects; every failure is kept so the caller can tell Supabase being
 * down from Supabase rejecting the row.
 */
async function resolveUser(sb: SupabaseClient, body: ProvisionUserBody, failures: string[]): Promise<string | undefined> {
  const { auth0_id: auth0Id, email, email_verified: emailVerified, connection_strategy: strategy } = body;
  const profile = {
    name: body.name,
    nickname: body.nickname,
    picture: body.picture,
    email_verified: emailVerified,
    ...(body.login_count !== undefined ? { login_count: body.login_count } : {}),
    ...(body.last_login !== undefined ? { last_login: body.last_login } : {}),
  };
  const byAuth0Id = [{ column: 'auth0_id', operator: 'eq' as const, value: auth0Id }];
  const rowsOrNone = (result: { ok: true; data: UserRow[] | null } | { ok: false; error: string }): UserRow[] => {
    if (result.ok) return result.data ?? [];
    failures.push(result.error);
    return [];
  };

  // 1. Write the profile onto the row with this auth0_id; the returned row supplies the id, so
  //    lookup and update are one request. A failed write falls back to a plain read.
  //
  //    A verified address is written too (S13): users.email was set once at insert, so after an
  //    email change at Auth0, GET /v1/me/team looked up the old domain. An unverified address is
  //    never written: anyone can set one, and holding it here would make `users_email_key` deny
  //    its real owner's first login. If another row already holds the address the write is
  //    rejected, so it is repeated without the email and the row keeps its old one.
  const hasAddress = typeof email === 'string' && email !== '';
  const verifiedEmail = emailVerified && hasAddress ? { email } : null;
  let write = await sb.update<UserRow>(USERS_TABLE, { ...profile, ...verifiedEmail }, byAuth0Id);
  if (!write.ok && verifiedEmail) {
    console.log(`${LOG_PREFIX} profile write with email failed (${write.error}); writing the profile without it`);
    failures.push(write.error);
    write = await sb.update<UserRow>(USERS_TABLE, profile, byAuth0Id);
  }
  let users: UserRow[];
  if (write.ok) {
    users = write.data ?? [];
  } else {
    console.log(`${LOG_PREFIX} profile write failed (${write.error}); reading the user instead`);
    failures.push(write.error);
    users = rowsOrNone(await sb.query<UserRow>(USERS_TABLE, { select: 'id,email', filters: byAuth0Id, limit: 1 }));
  }

  // 2. If not found by auth0_id, try by email, but only when BOTH:
  //    (a) the email is verified (CR51): an unverified address can be registered by anyone, and
  //        re-linking on it would let them inherit an existing row's memberships and roles;
  //    (b) the connection is the Auth0 database connection (CR65): social and enterprise IdPs
  //        assert email_verified on the IdP's word, so any identity controlling the address on
  //        any IdP could claim the row. The database connection verifies by an email click.
  //
  //    The re-link is one-way (CR65): it claims only a row whose auth0_id is not yet an Auth0
  //    subject. A second identity with the same verified email cannot take a row that already
  //    belongs to another identity; it falls through to step 3, whose insert `users_email_key`
  //    rejects. Linking two identities to one row is Auth0 account linking's job, not this one's.
  if (!users[0]) {
    if (emailVerified && strategy === RELINK_CONNECTION_STRATEGY) {
      const [existing] = !hasAddress ? [] : rowsOrNone(await sb.query<UserRow>(USERS_TABLE, {
        select: 'id,email,auth0_id',
        filters: [{ column: 'email', operator: 'eq', value: email }],
        limit: 1,
      }));
      if (existing && isAuth0Subject(existing.auth0_id)) {
        console.log(`${LOG_PREFIX} users row ${existing.id} already belongs to another Auth0 identity; refusing to re-link it to ${auth0Id} (CR65)`);
      } else if (existing) {
        // Compare-and-set on the auth0_id just read: if another login claimed the row in
        // between, nothing matches and this login falls through to step 3 like any refusal.
        users = rowsOrNone(await sb.update<UserRow>(USERS_TABLE, { auth0_id: auth0Id, ...profile }, [
          { column: 'id', operator: 'eq', value: existing.id },
          { column: 'auth0_id', operator: 'eq', value: existing.auth0_id ?? '' },
        ]));
      }
    } else if (!emailVerified) {
      console.log(`${LOG_PREFIX} email not verified for ${auth0Id}; skipping email-based re-link (CR51)`);
    } else {
      console.log(`${LOG_PREFIX} connection strategy "${strategy}" not in re-link allowlist; skipping email-based re-link (CR65)`);
    }
  }

  // 3. Insert a new row if still not found. Only a verified address is stored; an unverified one
  //    is replaced by a placeholder, so it cannot block the address's real owner. An identity
  //    with no address inserts none, which users.email's NOT NULL rejects.
  if (!users[0]) {
    const insertEmail = verifiedEmail ? email : hasAddress ? unverifiedPlaceholderEmail(auth0Id) : undefined;
    const inserted = await sb.insert<Record<string, unknown>>(USERS_TABLE, { auth0_id: auth0Id, email: insertEmail, ...profile });
    if (inserted.ok) {
      users = (inserted.data ?? []) as UserRow[];
    } else {
      // Two first logins at once both reach this insert, and the second hits
      // `users_auth0_id_key` (S14). The row it lost to is this identity's own, so read it. An
      // insert rejected for any other reason, such as `users_email_key`, finds no row here.
      console.log(`${LOG_PREFIX} user insert failed (${inserted.error}); reading the row for ${auth0Id} in case a concurrent login created it`);
      failures.push(inserted.error);
      users = rowsOrNone(await sb.query<UserRow>(USERS_TABLE, { select: 'id,email', filters: byAuth0Id, limit: 1 }));
    }
  }

  return users[0]?.id;
}

/**
 * POST /v1/internal/provision: resolve an Auth0 identity to its `users` row, creating or
 * re-linking it as needed, and write its profile. Called by the Auth0 post-login Action on
 * every login, never on a refresh-token exchange whose user already has `app_user_id` stored.
 * Idempotent by `auth0_id`.
 *
 * Authentication: `Authorization: Bearer <PROVISION_ACTION_TOKEN>`, checked in constant time
 * before the body is read. The writes run with the service-role key, so this check is the
 * route's only gate: an unbound secret answers 503 to everyone, a missing or wrong token 401.
 *
 * Answers 200 `{ app_user_id }`. An unresolved user answers 503 when a Supabase call failed
 * (down or refused) and 409 `gateway_provision_user_unresolved` when Supabase answered every
 * step and still no row could be found, claimed or created.
 */
export async function handleProvision(request: Request, env: ProvisionEnv): Promise<Response> {
  if (!env.actionToken) {
    console.error(`${LOG_PREFIX} PROVISION_ACTION_TOKEN is not bound; rejecting call`);
    return serviceUnavailable('Provisioning is not configured', undefined, GATEWAY_ERROR_CODE.PROVISION_UNCONFIGURED);
  }
  const presented = getBearerToken(request);
  if (!presented || !(await secretsEqual(env.actionToken, presented))) {
    return unauthorized('Invalid provisioning token', undefined, GATEWAY_ERROR_CODE.PROVISION_TOKEN_INVALID);
  }

  const raw = await parseJsonBody(request);
  if (!raw.ok) return raw.error;
  const parsed = ProvisionUserBodySchema.safeParse(raw.data);
  if (!parsed.success) return codedValidationError(parsed.error);

  const failures: string[] = [];
  const sb = createSupabaseClient(env.supabaseUrl, env.serviceRoleKey);
  const appUserId = await resolveUser(sb, parsed.data, failures);
  if (appUserId) return ok({ app_user_id: appUserId });

  console.error(`${LOG_PREFIX} could not resolve app user id for ${parsed.data.auth0_id}`);
  const dependencyError = failures.find(isDependencyFailure);
  if (dependencyError !== undefined) return supabaseFailure(UNRESOLVED_MESSAGE, dependencyError);
  return conflict(UNRESOLVED_MESSAGE, undefined, GATEWAY_ERROR_CODE.PROVISION_USER_UNRESOLVED);
}
