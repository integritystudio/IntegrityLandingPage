// Post-login runs on refresh-token exchanges too; those are not logins (UA02).
const REFRESH_TOKEN_PROTOCOL = 'oauth2-refresh-token';

// A silent sign-in — an /authorize that reuses the Auth0 session, e.g. opening
// integritystudio.dev after signing in to integritystudio.ai, which share one session since
// CR48 — also runs post-login, and Auth0 does not count it as a login (CR60). The event does
// not say whether the session was reused, but `event.authentication.methods` lists the
// methods completed during the *session*, each with the time it was used, so the latest
// timestamp is when Auth0 last authenticated the user: this transaction on a login, the
// original login on a session reuse. A method older than this is a session reuse, not a
// slow login: `mfa` is stamped when the challenge completes, and first-party clients show
// no consent screen after the password step.
const SILENT_SIGN_IN_MAX_AGE_MS = 60_000;

/** Latest `event.authentication.methods[].timestamp` as epoch ms, or null when absent. */
function lastAuthenticatedAtMs(event) {
  const methods = event.authentication?.methods;
  if (!Array.isArray(methods)) return null;
  let latest = null;
  for (const method of methods) {
    const used = Date.parse(method?.timestamp);
    if (!Number.isNaN(used) && (latest === null || used > latest)) latest = used;
  }
  return latest;
}

/**
 * Supabase Third-Party Auth maps a token to the `authenticated` database role only when it
 * carries a bare `role` claim (CR62). Auth0 strips non-namespaced claims from access tokens,
 * so it goes on the ID token — and only for the clients named in the SUPABASE_TPA_CLIENT_IDS
 * secret (comma-separated client ids). Every other client's ID token stays a plain OIDC
 * token that Supabase rejects, so switching the integration on did not turn every login
 * into a database credential.
 */
const SUPABASE_ROLE_CLAIM = 'role';
const SUPABASE_AUTHENTICATED_ROLE = 'authenticated';
const CLIENT_ID_LIST_SEPARATOR = ',';

function supabaseClientIds(secrets) {
  return (secrets.SUPABASE_TPA_CLIENT_IDS ?? '')
    .split(CLIENT_ID_LIST_SEPARATOR)
    .map((id) => id.trim())
    .filter(Boolean);
}

/**
 * Profile columns the gateway writes to public.users on every provisioning call (UA02).
 * `login_count` is Auth0's own count, so a repeated call cannot inflate it; `last_login` is skipped on a refresh-token
 * exchange, which is not a login, and on any other run it is the time Auth0 last
 * authenticated the user, so a silent sign-in rewrites the original login time rather than
 * its own start time (CR60). Only an event with no authentication methods falls back to now.
 */
function profileFields(event) {
  const { user, stats, transaction } = event;
  const fields = {
    name: user.name ?? null,
    nickname: user.nickname ?? null,
    picture: user.picture ?? null,
    email_verified: user.email_verified === true,
  };
  if (typeof stats?.logins_count === 'number') fields.login_count = stats.logins_count;
  if (transaction?.protocol === REFRESH_TOKEN_PROTOCOL) return fields;

  const authenticatedAt = lastAuthenticatedAtMs(event);
  if (authenticatedAt === null) {
    fields.last_login = new Date().toISOString();
    return fields;
  }
  fields.last_login = new Date(authenticatedAt).toISOString();
  if (Date.now() - authenticatedAt > SILENT_SIGN_IN_MAX_AGE_MS) {
    console.log(`silent sign-in for ${user.user_id}: session authenticated ${fields.last_login}, not counted as a login; last_login kept at that time (CR60)`);
  }
  return fields;
}

/**
 * Users-row provisioning lives in api-gateway's POST /v1/internal/provision, which holds the
 * service-role key; this Action holds only that route's bearer token. PROVISION_ENDPOINT_URL is
 * the full route URL, e.g. https://api.integritystudio.dev/v1/internal/provision.
 */
const PROVISION_TIMEOUT_MS = 5_000;
const APP_USER_ID_METADATA_KEY = 'app_user_id';
const APP_USER_ID_CLAIM = 'https://integritystudio.dev/app_user_id';
const PROVISION_FAILED_MESSAGE = 'Unable to provision user account. Please try again.';
const LOG_PREFIX = 'auth/provision-user:';

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function storedAppUserId(event) {
  return nonEmptyString(event.user.app_metadata?.[APP_USER_ID_METADATA_KEY]);
}

/** The gateway's `error.code` from a refusal body, or undefined when it has none. */
async function refusalCode(res) {
  try {
    return (await res.json())?.error?.code;
  } catch {
    return undefined;
  }
}

/** The app user id the gateway resolved, or undefined (logged) on any failure. */
async function provisionUser(event) {
  const { PROVISION_ENDPOINT_URL, PROVISION_ACTION_TOKEN } = event.secrets;
  const { user } = event;
  let res;
  try {
    res = await fetch(PROVISION_ENDPOINT_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${PROVISION_ACTION_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        auth0_id: user.user_id,
        email: user.email,
        connection_strategy: event.connection?.strategy,
        ...profileFields(event),
      }),
      signal: AbortSignal.timeout(PROVISION_TIMEOUT_MS),
    });
  } catch (err) {
    console.error(`${LOG_PREFIX} provisioning call failed for ${user.user_id}: ${err}`);
    return undefined;
  }
  if (!res.ok) {
    console.error(`${LOG_PREFIX} provisioning answered ${res.status} (${await refusalCode(res)}) for ${user.user_id}`);
    return undefined;
  }
  try {
    const appUserId = nonEmptyString((await res.json())?.app_user_id);
    if (!appUserId) console.error(`${LOG_PREFIX} provisioning answered no app_user_id for ${user.user_id}`);
    return appUserId;
  } catch (err) {
    console.error(`${LOG_PREFIX} provisioning answered a body that is not JSON for ${user.user_id}: ${err}`);
    return undefined;
  }
}

/**
 * A refresh-token exchange whose user already has `app_user_id` in app_metadata makes no call:
 * it is not a login. Every other run (a login, a silent sign-in, a refresh with nothing stored)
 * calls the gateway, which keeps the profile and the verified address in sync (UA02, S13).
 *
 * A failed call denies only a first login: a token without `app_user_id` would pass through the
 * API as a user with no row (CR69). A returning user keeps signing in on the stored id while
 * Supabase or the gateway is down.
 */
exports.onExecutePostLogin = async (event, api) => {
  const storedId = storedAppUserId(event);
  const isRefresh = event.transaction?.protocol === REFRESH_TOKEN_PROTOCOL;
  let appUserId = storedId;

  if (!(isRefresh && storedId)) {
    const provisionedId = await provisionUser(event);
    if (provisionedId) {
      if (provisionedId !== storedId) api.user.setAppMetadata(APP_USER_ID_METADATA_KEY, provisionedId);
      appUserId = provisionedId;
    } else if (storedId) {
      console.log(`${LOG_PREFIX} provisioning failed; continuing with the stored app_user_id ${storedId}`);
    } else {
      console.error(`${LOG_PREFIX} could not resolve app user id; denying login`);
      api.access.deny(PROVISION_FAILED_MESSAGE);
      return;
    }
  }

  api.accessToken.setCustomClaim(APP_USER_ID_CLAIM, appUserId);

  // A Supabase-bound client gets the role claim on its ID token, only once the user resolved:
  // the database resolves the subject through users.auth0_id (current_app_user_id()), so a
  // token for an unresolved user would authenticate as nobody.
  if (supabaseClientIds(event.secrets).includes(event.client?.client_id)) {
    api.idToken.setCustomClaim(SUPABASE_ROLE_CLAIM, SUPABASE_AUTHENTICATED_ROLE);
  }
};
