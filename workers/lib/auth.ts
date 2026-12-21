import { HTTP_STATUS, type Failure } from './http';

/** Seconds of clock-skew tolerance applied to the `nbf` (Not Before) check. */
const NBF_CLOCK_SKEW_SECONDS = 30;

/**
 * Path of an Auth0 tenant's published JSON Web Key Set. Note this is the bare
 * well-known path — Auth0 does not nest it under a prefix the way Supabase does.
 */
const AUTH0_JWKS_PATH = '/.well-known/jwks.json';
/** How long a fetched key set is reused before being refreshed. */
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
/**
 * How long past its TTL a key set may still verify tokens while refetches fail. Bounded so a
 * key the issuer has rotated out, for instance after a compromise, stops verifying once the
 * outage outlasts it: past this the set is dropped and verification fails closed.
 */
const JWKS_MAX_STALE_MS = 60 * 60 * 1000;
/**
 * Minimum gap between refetches triggered by the same unrecognised `kid`. Without it,
 * tokens bearing a bogus kid would force one upstream fetch per request.
 */
const JWKS_UNKNOWN_KID_REFETCH_COOLDOWN_MS = 30 * 1000;
/**
 * How many distinct unrecognised `kid`s may each trigger a refetch inside one cooldown
 * window. The window is per kid so that a stray or forged kid cannot use up the refetch a
 * newly published key needs; this cap is what keeps a stream of distinct forged kids from
 * driving unbounded upstream traffic.
 */
const JWKS_UNKNOWN_KID_MAX_TRACKED = 4;
/**
 * How long after a failed key set fetch the next one is skipped. While it runs, callers get
 * the answer the failure gave (a stale set inside its grace period, or `jwks_unavailable`)
 * without waiting on the issuer again. Short, because it is also how long recovery can go
 * unnoticed.
 */
const JWKS_FAILED_FETCH_COOLDOWN_MS = 10 * 1000;
/** Upper bound on the JWKS request; verification fails closed if exceeded. */
const JWKS_FETCH_TIMEOUT_MS = 3000;

const ALG_ES256 = 'ES256';
const ALG_RS256 = 'RS256';

/**
 * WebCrypto parameters per supported asymmetric algorithm. Membership in this
 * map *is* the allowlist — an `alg` absent from it is rejected outright, so
 * `none` and unexpected algorithms can never reach a verification path.
 */
const ASYMMETRIC_ALGS = {
  [ALG_ES256]: {
    importParams: { name: 'ECDSA', namedCurve: 'P-256' },
    verifyParams: { name: 'ECDSA', hash: 'SHA-256' },
  },
  [ALG_RS256]: {
    importParams: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    verifyParams: { name: 'RSASSA-PKCS1-v1_5' },
  },
} as const satisfies Record<string, { importParams: SubtleCryptoImportKeyAlgorithm; verifyParams: SubtleCryptoImportKeyAlgorithm }>;

type AsymmetricAlg = keyof typeof ASYMMETRIC_ALGS;

/**
 * How to verify a token's signature: always asymmetric, against the key set
 * published at `jwksUrl`.
 *
 * There is deliberately no symmetric option. A shared-secret (HS256) branch was
 * removed on 2026-07-31 once nothing reached it — browser tokens are Auth0-issued
 * and verified against Auth0's JWKS, and `SUPABASE_JWT_SECRET` had already been
 * unbound in production, so the path could not have verified anything. Keeping it
 * would leave an unreachable branch that only widens the algorithm-confusion
 * surface. Do not reintroduce one without a token that actually needs it.
 */
export type JwtVerificationKey = { jwksUrl: string };

/**
 * Normalise an Auth0 tenant domain to a bare host. Accepts the plain host
 * (`tenant.us.auth0.com`) as well as a full origin, because AUTH0_DOMAIN is
 * spelled both ways across our Workers and a doubled scheme yields a JWKS URL
 * that 404s — which surfaces as an opaque "Invalid JWT signature".
 */
function auth0Host(domain: string): string {
  // An unbound AUTH0_DOMAIN must fail closed, not throw. Returning '' gives `auth0JwtKey` an
  // empty JWKS URL and an issuer no token can match, which `verifyJwt` answers 503
  // `issuer_unconfigured` rather than an unhandled TypeError surfacing as a 500 on every request.
  if (!domain) return '';
  return domain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

/**
 * Canonical `iss` value for an Auth0 tenant. Auth0 always emits the issuer with
 * a trailing slash, and verifyJwt compares `iss` by exact string equality, so
 * omitting it rejects every otherwise-valid token.
 */
export function auth0IssuerFor(domain: string): string {
  return `https://${auth0Host(domain)}/`;
}

/**
 * Verification key for an Auth0 tenant: RS256 against the tenant's published key set.
 *
 * Auth0 signs these tokens with RS256 only. The symmetric fallback this comment
 * once argued against no longer exists anywhere — see {@link JwtVerificationKey}.
 */
export function auth0JwtKey(opts: { auth0Domain: string }): JwtVerificationKey {
  const host = auth0Host(opts.auth0Domain);
  // No host, no key set to fetch: `verifyJwt` answers an empty `jwksUrl` 503 with
  // `reason: 'issuer_unconfigured'` (not configured: an operator binds AUTH0_DOMAIN), never a
  // 401, which tells a caller its token is bad, and never a fetch whose failure would read as
  // "the key set is unavailable" (a dependency outage that heals by itself).
  if (!host) return { jwksUrl: '' };
  return { jwksUrl: `https://${host}${AUTH0_JWKS_PATH}` };
}

interface JwksCacheEntry {
  keys: JsonWebKey[];
  fetchedAt: number;
  /** When each unrecognised kid last triggered a refetch. Holds at most
   *  {@link JWKS_UNKNOWN_KID_MAX_TRACKED} kids; see {@link mayRefetchForUnknownKid}. */
  unknownKidFetchAt: Map<string, number>;
  imported: Map<string, CryptoKey>;
}

const jwksCache = new Map<string, JwksCacheEntry>();
/** When the last fetch of each key set failed. Cleared by a fetch that succeeds. Keyed by
 *  JWKS URL, which comes from configuration, so it is as bounded as `jwksCache`. */
const jwksFetchFailedAt = new Map<string, number>();

/** Drop all cached key sets. Exported for tests; not used in request paths. */
export function resetJwksCache(): void {
  jwksCache.clear();
  jwksFetchFailedAt.clear();
}

async function fetchJwks(jwksUrl: string): Promise<JsonWebKey[] | null> {
  try {
    const response = await fetch(jwksUrl, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      console.error('[auth] JWKS fetch failed with status', response.status, jwksUrl);
      return null;
    }
    const body = (await response.json()) as { keys?: JsonWebKey[] };
    if (!Array.isArray(body.keys)) {
      console.error('[auth] JWKS response has no keys array', jwksUrl);
      return null;
    }
    return body.keys;
  } catch (e) {
    console.error('[auth] JWKS fetch threw for', jwksUrl, e);
    return null;
  }
}

/**
 * Fetch the key set, unless a fetch of it failed within {@link JWKS_FAILED_FETCH_COOLDOWN_MS}:
 * then answer `null`, as that failure did, without another request. Without this, every
 * request made during an issuer outage waits out {@link JWKS_FETCH_TIMEOUT_MS} before it
 * falls back to the stale set or answers 503.
 *
 * Requests already waiting on a fetch when it fails are not spared: an in-flight fetch is
 * not shared, because a Worker must not await a promise another request created.
 */
async function fetchJwksUnlessRecentlyFailed(jwksUrl: string): Promise<JsonWebKey[] | null> {
  const failedAt = jwksFetchFailedAt.get(jwksUrl);
  if (failedAt !== undefined && Date.now() - failedAt <= JWKS_FAILED_FETCH_COOLDOWN_MS) return null;

  const keys = await fetchJwks(jwksUrl);
  if (keys) jwksFetchFailedAt.delete(jwksUrl);
  else jwksFetchFailedAt.set(jwksUrl, Date.now());
  return keys;
}

/**
 * Whether an unrecognised `kid` may trigger a refetch now: not while the same kid is inside
 * its cooldown, and not while {@link JWKS_UNKNOWN_KID_MAX_TRACKED} other kids are inside
 * theirs.
 */
function mayRefetchForUnknownKid(entry: JwksCacheEntry, kid: string, now: number): boolean {
  for (const [trackedKid, fetchedAt] of entry.unknownKidFetchAt) {
    if (now - fetchedAt > JWKS_UNKNOWN_KID_REFETCH_COOLDOWN_MS) entry.unknownKidFetchAt.delete(trackedKid);
  }
  if (entry.unknownKidFetchAt.has(kid)) return false;
  return entry.unknownKidFetchAt.size < JWKS_UNKNOWN_KID_MAX_TRACKED;
}

/**
 * What `resolveSigningKey` found: the key, no key for this `kid` in a key set it holds
 * (the token's problem), or no key set at all because none could be fetched and no cached
 * one is within its grace period (the issuer's problem: a dependency outage).
 */
type SigningKeyResult =
  | { outcome: 'key'; key: CryptoKey }
  | { outcome: 'unknown_kid' }
  | { outcome: 'jwks_unavailable' };

const UNKNOWN_KID: SigningKeyResult = { outcome: 'unknown_kid' };
const JWKS_UNAVAILABLE: SigningKeyResult = { outcome: 'jwks_unavailable' };

/**
 * Resolve the signing key for `kid`, fetching the key set when it is absent or
 * stale. An unrecognised kid triggers at most one refetch per cooldown window, and
 * only {@link JWKS_UNKNOWN_KID_MAX_TRACKED} distinct kids may do so inside one window,
 * so key rotation is picked up promptly without letting forged kids drive unbounded
 * upstream traffic. The window is per kid: one kid's refetch does not refuse the next
 * kid its own, which is what a key published in between needs. A fetch that failed is
 * not repeated until {@link JWKS_FAILED_FETCH_COOLDOWN_MS} has passed.
 *
 * "No key set" and "kid not in the key set" are told apart: the first is
 * `jwks_unavailable` (the token cannot be judged, so `verifyJwt` answers 503), the
 * second `unknown_kid` (401). A kid missing from a held set stays `unknown_kid` even when
 * its refetch fails, because the set that was read says the kid is not the issuer's.
 */
async function resolveSigningKey(jwksUrl: string, kid: string, alg: AsymmetricAlg): Promise<SigningKeyResult> {
  const now = Date.now();
  let entry = jwksCache.get(jwksUrl);

  if (!entry || now - entry.fetchedAt > JWKS_CACHE_TTL_MS) {
    const keys = await fetchJwksUnlessRecentlyFailed(jwksUrl);
    // Fail closed on fetch failure, but keep a cached entry for a bounded grace
    // period (JWKS_MAX_STALE_MS) rather than discarding it — a transient upstream
    // blip should not turn every request into a 401 while the cached key is still valid.
    if (keys) {
      entry = { keys, fetchedAt: now, unknownKidFetchAt: new Map(), imported: new Map() };
      jwksCache.set(jwksUrl, entry);
    } else if (!entry) {
      return JWKS_UNAVAILABLE;
    } else {
      const staleForMs = now - entry.fetchedAt - JWKS_CACHE_TTL_MS;
      if (staleForMs > JWKS_MAX_STALE_MS) {
        console.error('[auth] JWKS refetch still failing and the cached set is past its grace period; dropping it', jwksUrl);
        jwksCache.delete(jwksUrl);
        return JWKS_UNAVAILABLE;
      }
      console.warn('[auth] JWKS refetch failed; verifying against a stale key set', jwksUrl, { staleForMs });
    }
  }

  const cachedKey = entry.imported.get(kid);
  if (cachedKey) return { outcome: 'key', key: cachedKey };

  let jwk = entry.keys.find((k) => (k as { kid?: string }).kid === kid);

  if (!jwk && mayRefetchForUnknownKid(entry, kid, now)) {
    // Marked before the await, so concurrent requests bearing this kid do not each fetch.
    entry.unknownKidFetchAt.set(kid, now);
    const keys = await fetchJwksUnlessRecentlyFailed(jwksUrl);
    if (keys) {
      entry.keys = keys;
      entry.fetchedAt = now;
      entry.imported.clear();
      jwk = keys.find((k) => (k as { kid?: string }).kid === kid);
    } else {
      // A fetch that failed, or was skipped because one just did, read no key set, so it
      // must not hold this kid off for the whole window. The failed-fetch cooldown paces
      // the retry instead.
      entry.unknownKidFetchAt.delete(kid);
    }
  }

  if (!jwk) return UNKNOWN_KID;

  try {
    const key = await crypto.subtle.importKey('jwk', jwk, ASYMMETRIC_ALGS[alg].importParams, false, ['verify']);
    entry.imported.set(kid, key);
    return { outcome: 'key', key };
  } catch (e) {
    console.error('[auth] JWKS key import failed for kid', kid, e);
    return UNKNOWN_KID;
  }
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}

/** Decode the JOSE header. Untrusted: `alg` selects a path, never a key. */
function parseJwtHeader(encodedHeader: string): JwtHeader | null {
  try {
    return JSON.parse(new TextDecoder().decode(base64urlToBytes(encodedHeader))) as JwtHeader;
  } catch {
    return null;
  }
}

/**
 * Check a token's signature against `key`.
 *
 * Membership in {@link ASYMMETRIC_ALGS} is the whole allowlist, so `none`,
 * `HS256`, and any unexpected `alg` are rejected before any key material is
 * touched. That is what closes algorithm confusion: there is no symmetric path
 * a JWKS public key could be replayed into as a shared secret.
 */
async function verifySignature(
  key: JwtVerificationKey,
  header: JwtHeader,
  signingInput: string,
  sigBytes: Uint8Array,
): Promise<boolean | 'jwks_unavailable'> {
  const alg = header.alg;
  if (!alg) return false;

  if (!(alg in ASYMMETRIC_ALGS)) return false;
  if (!header.kid) return false;
  // Defence in depth. The type guarantees `jwksUrl`, but a miscast or a widened
  // type would otherwise reach `fetch(undefined)` and depend on that failing to
  // reject the token — fail-closed by accident rather than by construction.
  if (typeof key !== 'object' || key === null || !key.jwksUrl) return false;

  const asymmetricAlg = alg as AsymmetricAlg;
  const resolved = await resolveSigningKey(key.jwksUrl, header.kid, asymmetricAlg);
  if (resolved.outcome === 'jwks_unavailable') return 'jwks_unavailable';
  if (resolved.outcome === 'unknown_kid') return false;

  try {
    return await crypto.subtle.verify(
      ASYMMETRIC_ALGS[asymmetricAlg].verifyParams,
      resolved.key,
      sigBytes as unknown as BufferSource,
      new TextEncoder().encode(signingInput),
    );
  } catch (e) {
    console.error('[auth] asymmetric JWT verification threw', e);
    return false;
  }
}

export interface JwtPayload {
  sub: string;
  email: string;
  iat: number;
  exp: number;
  /** RFC 7519 §4.1.1 — Issuer. Optional; validated when VerifyJwtOptions.issuerUrl is set. */
  iss?: string;
  /** RFC 7519 §4.1.5 — Not Before. Optional; validated when present. */
  nbf?: number;
  /** RFC 7519 §4.1.3 — Audience. Optional; validated when VerifyJwtOptions.audience is set. */
  aud?: string | string[];
  [key: string]: unknown;
}

/** Decode a base64url-encoded string to a Uint8Array. */
function base64urlToBytes(value: string): Uint8Array {
  return new Uint8Array(
    atob(value.replace(/-/g, '+').replace(/_/g, '/'))
      .split('')
      .map((c) => c.charCodeAt(0)),
  );
}

/**
 * Parse JWT payload without signature verification.
 * IMPORTANT: Must be followed by verifyJwt before trusting the result.
 * Returns `parts` so callers can reuse the split for signature verification.
 */
export function parseJwtPayload(token: string): { ok: true; payload: JwtPayload; parts: string[] } | { ok: false; error: string } {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { ok: false, error: 'invalid jwt format' };
    }
    const payload = JSON.parse(new TextDecoder().decode(base64urlToBytes(parts[1])));
    return { ok: true, payload, parts };
  } catch {
    return { ok: false, error: 'failed to parse jwt' };
  }
}

export interface VerifyJwtOptions {
  /** Accepted value(s) of the `iss` (issuer) claim. When provided, tokens from
   *  any other issuer are rejected — prevents forgery via attacker-controlled JWTs.
   *  Set to the Auth0 tenant's issuer via {@link auth0IssuerFor}, e.g.
   *  https://<tenant>.us.auth0.com/ — with the trailing slash Auth0 always emits.
   *  A list accepts any one of them: Auth0 stamps `iss` with whichever hostname the
   *  token was obtained through, so a tenant that also serves logins on a custom
   *  domain issues under two names for the same key set (CR70). An empty list
   *  accepts nothing. */
  issuerUrl?: string | readonly string[];
  /** Expected value of the `aud` (audience) claim (RFC 7519 §4.1.3).
   *  When provided, tokens missing this audience or containing a different one
   *  are rejected — prevents tokens issued for one service from being replayed
   *  against another. Set to your API identifier, e.g. https://api.example.com */
  audience?: string;
  /** Refuse every token with a 503 while `audience` is unset, instead of skipping the `aud`
   *  check. For a caller whose audience comes from configuration: an unset variable must
   *  stop verification, not quietly accept tokens issued for any API of the tenant. */
  requireAudience?: boolean;
}

/**
 * Why `verifyJwt` answered 503 rather than refusing the token: the audience is not
 * configured, or the key has no JWKS URL because the issuer's domain is not configured
 * (an operator binds either), or no key set could be fetched and no cached one is within
 * its grace period (the issuer is down; the token was not judged). Each of these answers
 * 503; every other reason ({@link VerifyJwtInvalidReason}) is a 401. A caller sorts
 * failures by `reason`, never by the message.
 */
export type VerifyJwtUnavailableReason = 'audience_unconfigured' | 'issuer_unconfigured' | 'jwks_unavailable';

/** Why a token was refused: the 401s, each the token's fault. */
export type VerifyJwtInvalidReason =
  | 'malformed'
  | 'bad_signature'
  | 'expired'
  | 'issuer_mismatch'
  | 'not_yet_valid'
  | 'audience_mismatch';

export type VerifyJwtResult =
  | { ok: true; payload: JwtPayload }
  | { ok: false; failure: Failure<VerifyJwtUnavailableReason | VerifyJwtInvalidReason> };

const tokenInvalid = (message: string, reason: VerifyJwtInvalidReason): VerifyJwtResult =>
  ({ ok: false, failure: { status: HTTP_STATUS.UNAUTHORIZED, message, reason } });
const verificationUnavailable = (message: string, reason: VerifyJwtUnavailableReason): VerifyJwtResult =>
  ({ ok: false, failure: { status: HTTP_STATUS.SERVICE_UNAVAILABLE, message, reason } });

/**
 * Verify a JWT's signature, expiration, and optional issuer/audience claims.
 *
 * `key` is a JWKS source (see {@link JwtVerificationKey}); build one with
 * {@link auth0JwtKey}. Verification is asymmetric only.
 *
 * A key set that cannot be fetched (and has no cached copy within its grace period) answers
 * 503 with `reason: 'jwks_unavailable'`, not a 401: the token was never judged, and a 401
 * tells the caller to discard a session that may be valid.
 */
export async function verifyJwt(
  token: string,
  key: JwtVerificationKey,
  opts: VerifyJwtOptions = {},
): Promise<VerifyJwtResult> {
  if (opts.requireAudience && !opts.audience) {
    console.error('[auth] JWT audience is not configured; refusing to verify without it');
    return verificationUnavailable('Token verification is unavailable', 'audience_unconfigured');
  }
  // An empty JWKS URL is an issuer domain that is not configured (`auth0JwtKey` with an unbound
  // AUTH0_DOMAIN): no token can verify until an operator binds it, so it is not the token's fault.
  if (typeof key === 'object' && key !== null && key.jwksUrl === '') {
    console.error('[auth] JWT issuer domain is not configured; refusing to verify without it');
    return verificationUnavailable('Token verification is unavailable', 'issuer_unconfigured');
  }
  const parseResult = parseJwtPayload(token);
  if (!parseResult.ok) {
    return tokenInvalid('Invalid JWT format', 'malformed');
  }

  const { payload, parts } = parseResult;

  const header = parseJwtHeader(parts[0]);
  if (!header) {
    return tokenInvalid('Invalid JWT format', 'malformed');
  }

  // Verify signature before claims — avoids leaking claim structure to attacker-crafted tokens.
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64urlToBytes(parts[2]);
  } catch {
    return tokenInvalid('Invalid JWT signature', 'bad_signature');
  }
  const isValid = await verifySignature(key, header, parts.slice(0, 2).join('.'), sigBytes);
  if (isValid === 'jwks_unavailable') {
    return verificationUnavailable('Signing keys are unavailable', 'jwks_unavailable');
  }
  if (!isValid) {
    return tokenInvalid('Invalid JWT signature', 'bad_signature');
  }

  const now = Math.floor(Date.now() / 1000);
  // Reject tokens with a missing, non-numeric, or already-expired exp claim.
  // typeof guard is required: undefined < now evaluates to false in JS, so an
  // absent exp would otherwise be treated as a never-expiring token.
  if (typeof payload.exp !== 'number' || payload.exp < now) {
    return tokenInvalid('JWT expired', 'expired');
  }

  if (opts.issuerUrl != null) {
    const accepted = typeof opts.issuerUrl === 'string' ? [opts.issuerUrl] : opts.issuerUrl;
    if (typeof payload.iss !== 'string' || !accepted.includes(payload.iss)) {
      return tokenInvalid('JWT issuer mismatch', 'issuer_mismatch');
    }
  }

  // RFC 7519 §4.1.5 — nbf (Not Before): reject tokens used before their validity window.
  // NBF_CLOCK_SKEW_SECONDS tolerates minor time drift between services.
  if (typeof payload.nbf === 'number' && payload.nbf > now + NBF_CLOCK_SKEW_SECONDS) {
    return tokenInvalid('JWT not yet valid', 'not_yet_valid');
  }

  // RFC 7519 §4.1.3 — aud (Audience): reject tokens not intended for this service.
  if (opts.audience != null) {
    const aud = payload.aud;
    const audOk =
      aud === opts.audience ||
      (Array.isArray(aud) && aud.includes(opts.audience));
    if (!audOk) {
      return tokenInvalid('JWT audience mismatch', 'audience_mismatch');
    }
  }

  return { ok: true, payload };
}
