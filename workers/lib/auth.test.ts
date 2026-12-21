import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { verifyJwt, parseJwtPayload, resetJwksCache, auth0JwtKey, auth0IssuerFor } from './auth';
import type { JwtVerificationKey } from './auth';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Base64url-encode a string without padding. */
function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

/**
 * Build a compact JWT signed with HS256. The library no longer verifies HS256 at all
 * (removed 2026-07-31), so this exists to forge tokens the verifier must *reject* —
 * plus the parse-only tests, which never reach signature checking.
 */
async function buildJwt(
  claims: Record<string, unknown>,
  secret: string,
): Promise<string> {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify(claims));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${header}.${payload}`),
  );
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return `${header}.${payload}.${sigB64}`;
}

const NOW = Math.floor(Date.now() / 1000);

// A single ES256 key pair shared by the claim suites below. Verification is
// asymmetric-only since the HS256 path was removed (2026-07-31), so tests whose
// subject is a *claim* — exp, iss, nbf, aud — still need a real signature to get
// past the signature check before the claim under test is reached.
/** Only ever used to *sign tokens that must be rejected*, plus parse-only tests. */
const FORGED_SECRET = 'test-jwt-secret-32-bytes-minimum!!';

let esKey: CryptoKey;
let esJwk: TestJwk;

beforeAll(async () => {
  const pair = await generateEs256KeyPair();
  esKey = pair.privateKey;
  esJwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
});

/** Reset the cache and serve the shared key set. Suites that assert on JWKS
 *  mechanics (caching, rotation, fetch failure) stub fetch themselves instead. */
function useSharedJwks(): void {
  resetJwksCache();
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ keys: [esJwk] }), { status: 200 }));
}

// ---------------------------------------------------------------------------
// parseJwtPayload
// ---------------------------------------------------------------------------

describe('parseJwtPayload', () => {
  it('returns ok:false for a non-JWT string', () => {
    const result = parseJwtPayload('not-a-jwt');
    expect(result.ok).toBe(false);
  });

  it('returns ok:false for a JWT with invalid base64 payload', () => {
    const result = parseJwtPayload('header.!!!.sig');
    expect(result.ok).toBe(false);
  });

  it('returns ok:true and exposes parts for a well-formed JWT', async () => {
    const token = await buildJwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, FORGED_SECRET);
    const result = parseJwtPayload(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.sub).toBe('u1');
      expect(result.parts).toHaveLength(3);
    }
  });
});

// ---------------------------------------------------------------------------
// verifyJwt — signature
// ---------------------------------------------------------------------------

describe('verifyJwt — signature', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  it('rejects a tampered payload', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    const [h, , s] = token.split('.');
    const tampered = `${h}.${b64url(JSON.stringify({ sub: 'attacker', exp: NOW + 60, iat: NOW }))}.${s}`;
    const result = await verifyJwt(tampered, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });

  it('rejects a token signed by a key outside the published set', async () => {
    const attacker = await generateEs256KeyPair();
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, attacker.privateKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });

  it('accepts a validly signed token', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// verifyJwt — exp claim
// ---------------------------------------------------------------------------

describe('verifyJwt — exp claim', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  it('rejects an expired token', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW - 1, iat: NOW - 120 }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });

  it('accepts a non-expired token', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 300, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// verifyJwt — exp missing or non-numeric
// ---------------------------------------------------------------------------

describe('verifyJwt — missing or non-numeric exp', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  // Positive control. Every other assertion here is a rejection, so without this
  // the suite would still pass if the JWKS stub broke — the tokens would fail
  // signature verification and each `ok === false` would hold for the wrong
  // reason. This proves the rejections below are attributable to `exp`.
  it('accepts an otherwise identical token with a valid numeric exp', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(true);
  });

  it('rejects a token with no exp claim', async () => {
    // Build a token without exp; JwtPayload type has exp: number but JS allows omission.
    const token = await buildEs256Jwt({ sub: 'u1', iat: NOW } as Record<string, unknown>, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });

  it('rejects a token with a string exp claim', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: 'never', iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });

  it('rejects a token with null exp claim', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: null, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// verifyJwt — iss claim (V-02, already done)
// ---------------------------------------------------------------------------

describe('verifyJwt — iss claim', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  it('rejects a token whose iss does not match issuerUrl', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 60, iat: NOW, iss: 'https://attacker.example' },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: 'https://trusted.example' });
    expect(result.ok).toBe(false);
  });

  it('accepts a token with matching iss', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 60, iat: NOW, iss: 'https://trusted.example' },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: 'https://trusted.example' });
    expect(result.ok).toBe(true);
  });

  it('accepts a token when issuerUrl is not provided', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });

  // CR70: a tenant that also serves logins on a custom domain issues under two names.
  describe('issuerUrl as a list', () => {
    const ISSUERS = ['https://tenant.example/', 'https://auth.custom.example/'] as const;

    it.each(ISSUERS)('accepts a token whose iss is %s, one of the listed issuers', async (iss) => {
      const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW, iss }, esKey);
      const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: ISSUERS });
      expect(result.ok).toBe(true);
    });

    it('rejects a token whose iss is in neither listed issuer', async () => {
      const token = await buildEs256Jwt(
        { sub: 'u1', exp: NOW + 60, iat: NOW, iss: 'https://attacker.example/' },
        esKey,
      );
      const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: ISSUERS });
      expect(result.ok).toBe(false);
    });

    it('rejects a token with no iss when a list is given', async () => {
      const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
      const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: ISSUERS });
      expect(result.ok).toBe(false);
    });

    it('rejects every token when the list is empty', async () => {
      const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW, iss: ISSUERS[0] }, esKey);
      const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: [] });
      expect(result.ok).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// verifyJwt — nbf claim (V-06)
// ---------------------------------------------------------------------------

describe('verifyJwt — nbf claim (V-06)', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  it('rejects a token with nbf more than 30s in the future', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 600, iat: NOW, nbf: NOW + 60 },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
  });

  it('accepts a token with nbf within the 30s clock-skew window', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 600, iat: NOW, nbf: NOW + 25 },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });

  it('accepts a token with nbf in the past', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 600, iat: NOW, nbf: NOW - 60 },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });

  it('accepts a token with no nbf claim', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });

  it('accepts a token with nbf exactly at the 30s boundary', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 600, iat: NOW, nbf: NOW + 30 },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    // nbf == now + 30 means nbf > now + 30 is false → should accept
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// verifyJwt — aud claim (V-18)
// ---------------------------------------------------------------------------

describe('verifyJwt — aud claim (V-18)', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  it('rejects a token whose aud does not include the expected audience', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 60, iat: NOW, aud: 'https://other.api' },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, {
      audience: 'https://api.integritystudio.dev',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects a token with an aud array that does not include the expected audience', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 60, iat: NOW, aud: ['https://other.api', 'https://another.api'] },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, {
      audience: 'https://api.integritystudio.dev',
    });
    expect(result.ok).toBe(false);
  });

  it('accepts a token with matching aud string', async () => {
    const token = await buildEs256Jwt(
      { sub: 'u1', exp: NOW + 60, iat: NOW, aud: 'https://api.integritystudio.dev' },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, {
      audience: 'https://api.integritystudio.dev',
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a token with aud array containing the expected audience', async () => {
    const token = await buildEs256Jwt(
      {
        sub: 'u1',
        exp: NOW + 60,
        iat: NOW,
        aud: ['https://api.integritystudio.dev', 'https://other.api'],
      },
      esKey,
    );
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, {
      audience: 'https://api.integritystudio.dev',
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a token with no aud claim when audience option is not provided', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });

  it('rejects a token with no aud claim when audience option is provided', async () => {
    const token = await buildEs256Jwt({ sub: 'u1', exp: NOW + 60, iat: NOW }, esKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, {
      audience: 'https://api.integritystudio.dev',
    });
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ES256 / JWKS verification
//
// Tests the asymmetric JWKS verification path used by `verifyJwtWithJwks`.
// Production verifies Auth0 RS256 tokens; this suite exercises the same JWKS
// fetch-and-verify code path with locally generated P-256 keys so no network
// access is required. The JWKS_URL below is a test fixture — it is not the
// production Auth0 JWKS URL.
// ---------------------------------------------------------------------------

/** workers-types' JsonWebKey omits the JOSE registered members we need to set. */
type TestJwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

const JWKS_URL = 'https://project.supabase.co/auth/v1/.well-known/jwks.json';
const TEST_KID = 'test-key-id-1';

function b64urlBytes(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function generateEs256KeyPair(): Promise<{ privateKey: CryptoKey; jwk: TestJwk }> {
  // generateKey is typed as CryptoKey | CryptoKeyPair; ECDSA always yields a pair.
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as TestJwk;
  return { privateKey: pair.privateKey, jwk };
}

async function buildEs256Jwt(
  claims: Record<string, unknown>,
  privateKey: CryptoKey,
  header: Record<string, unknown> = { alg: 'ES256', typ: 'JWT', kid: TEST_KID },
): Promise<string> {
  const encodedHeader = b64url(JSON.stringify(header));
  const encodedPayload = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  return `${encodedHeader}.${encodedPayload}.${b64urlBytes(new Uint8Array(sig))}`;
}

function futureClaims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: 'user-1', email: 'a@b.c', iat: NOW, exp: NOW + 3600, ...extra };
}

describe('verifyJwt — ES256 via JWKS', () => {
  let privateKey: CryptoKey;
  let jwk: TestJwk;
  let fetchCalls: number;

  /** Serve the key set from memory, counting calls so caching is observable. */
  function stubJwks(keys: TestJwk[], status = 200): void {
    fetchCalls = 0;
    vi.stubGlobal('fetch', async (url: string | URL) => {
      fetchCalls += 1;
      expect(String(url)).toBe(JWKS_URL);
      return new Response(JSON.stringify({ keys }), { status, headers: { 'content-type': 'application/json' } });
    });
  }

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts a token signed by the published key', async () => {
    stubJwks([jwk]);
    const token = await buildEs256Jwt(futureClaims(), privateKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.sub).toBe('user-1');
  });

  it('still enforces exp, iss, and aud on asymmetric tokens', async () => {
    stubJwks([jwk]);
    const expired = await buildEs256Jwt(futureClaims({ exp: NOW - 1 }), privateKey);
    expect((await verifyJwt(expired, { jwksUrl: JWKS_URL })).ok).toBe(false);

    const token = await buildEs256Jwt(futureClaims({ iss: 'https://other.example' }), privateKey);
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL }, { issuerUrl: 'https://project.supabase.co/auth/v1' })).ok).toBe(false);

    const wrongAud = await buildEs256Jwt(futureClaims({ aud: 'someone-else' }), privateKey);
    expect((await verifyJwt(wrongAud, { jwksUrl: JWKS_URL }, { audience: 'expected' })).ok).toBe(false);
  });

  it('rejects a token whose kid is not in the key set', async () => {
    stubJwks([{ ...jwk, kid: 'a-different-kid' }]);
    const token = await buildEs256Jwt(futureClaims(), privateKey);
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(false);
  });

  it('rejects an ES256 token with no kid header', async () => {
    stubJwks([jwk]);
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT' });
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(false);
  });

  it('rejects a signature made by a different key', async () => {
    stubJwks([jwk]);
    const attacker = await generateEs256KeyPair();
    const token = await buildEs256Jwt(futureClaims(), attacker.privateKey);
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(false);
  });

  it('fails closed when the JWKS endpoint errors, as a 503 the caller can tell from a bad token', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubJwks([], 500);
    const token = await buildEs256Jwt(futureClaims(), privateKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(503);
      expect(result.failure.reason).toBe('jwks_unavailable');
    }
    vi.restoreAllMocks();
  });

  it.each([
    ['throws', () => { throw new TypeError('network down'); }],
    ['answers a body with no keys array', () => new Response('{}', { status: 200 })],
    ['answers a body that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('answers 503 jwks_unavailable when the key set fetch %s and nothing is cached', async (_label, reply) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => reply());
    const token = await buildEs256Jwt(futureClaims(), privateKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result).toMatchObject({ ok: false, failure: { reason: 'jwks_unavailable' } });
    if (!result.ok) expect(result.failure.status).toBe(503);
    vi.restoreAllMocks();
  });

  it('keeps a kid missing from a fetched key set a 401, not jwks_unavailable', async () => {
    stubJwks([{ ...jwk, kid: 'other-kid' }]);
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT', kid: 'never-there' });
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(401);
      expect(result.failure.reason).toBe('bad_signature');
    }
  });

  it('keeps an unknown kid a 401 when the set is held but its refetch fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let up = true;
    vi.stubGlobal('fetch', async () =>
      up ? new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }) : new Response('down', { status: 503 }));
    expect((await verifyJwt(await buildEs256Jwt(futureClaims(), privateKey), { jwksUrl: JWKS_URL })).ok).toBe(true);
    up = false;
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT', kid: 'never-there' });
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(401);
    vi.restoreAllMocks();
  });

  it('caches the key set across verifications', async () => {
    stubJwks([jwk]);
    const token = await buildEs256Jwt(futureClaims(), privateKey);
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(fetchCalls).toBe(1);
  });

  it('refetches once when an unknown kid appears, so rotation is picked up', async () => {
    const rotatedKid = 'rotated-key-id';
    let served: TestJwk[] = [{ ...jwk, kid: 'stale-kid' }];
    fetchCalls = 0;
    vi.stubGlobal('fetch', async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ keys: served }), { status: 200 });
    });

    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT', kid: rotatedKid });
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(false);
    const callsAfterMiss = fetchCalls;
    expect(callsAfterMiss).toBeGreaterThan(1); // initial fetch + one refetch on unknown kid

    served = [{ ...jwk, kid: rotatedKid }];
    resetJwksCache();
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result.ok).toBe(true);
  });
});

describe('verifyJwt — algorithm confusion defences', () => {
  let privateKey: CryptoKey;
  let jwk: TestJwk;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refuses an HS256 token outright — the algorithm is not in the allowlist', async () => {
    // The classic attack: sign with the public key as if it were a shared secret.
    // Since 2026-07-31 there is no symmetric path at all, so this is rejected by
    // the allowlist rather than by "no secret happens to be configured" — the
    // property no longer depends on how the caller built its key.
    const token = await buildJwt(futureClaims(), JSON.stringify(jwk));
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(false);
  });

  it('rejects alg: none', async () => {
    const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const payload = b64url(JSON.stringify(futureClaims()));
    expect((await verifyJwt(`${header}.${payload}.`, { jwksUrl: JWKS_URL })).ok).toBe(false);
  });

  it('rejects an unlisted algorithm', async () => {
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES384', typ: 'JWT', kid: TEST_KID });
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// The removed symmetric path stays removed
//
// Ported from the suites that used to document the HS256 fallback
// (`supabaseJwtKey`'s "carries the legacy secret as a fallback" / "falls back to
// a bare secret", and "rejects an ES256 token when only an HMAC secret is
// configured"). Those asserted the fallback existed; these assert it cannot come
// back unnoticed, which is the property worth keeping.
//
// Written deliberately against shapes TypeScript now forbids, hence the casts: a
// type cannot fail at runtime. If someone widens JwtVerificationKey again or
// re-adds an hmacSecret read, the compiler goes quiet and only these notice.
// ---------------------------------------------------------------------------

describe('verifyJwt — the symmetric path stays removed', () => {
  beforeEach(useSharedJwks);
  afterEach(() => vi.unstubAllGlobals());

  it('does not treat a bare-string key as an HMAC secret', async () => {
    const token = await buildJwt(futureClaims(), FORGED_SECRET);
    const key = FORGED_SECRET as unknown as JwtVerificationKey;
    expect((await verifyJwt(token, key)).ok).toBe(false);
  });

  it('does not verify an HS256 token against an hmacSecret smuggled onto the key', async () => {
    const token = await buildJwt(futureClaims(), FORGED_SECRET);
    const key = { jwksUrl: JWKS_URL, hmacSecret: FORGED_SECRET } as unknown as JwtVerificationKey;
    expect((await verifyJwt(token, key)).ok).toBe(false);
  });

  it('rejects rather than throws when handed a bare-string key with an ES256 token', async () => {
    // The direct port of "rejects an ES256 token when only an HMAC secret is
    // configured": there is no jwksUrl to resolve, so it must fail closed as a
    // 401 rather than surface as an unhandled error.
    const token = await buildEs256Jwt(futureClaims(), esKey);
    const key = FORGED_SECRET as unknown as JwtVerificationKey;
    await expect(verifyJwt(token, key)).resolves.toMatchObject({ ok: false });
  });
});

describe('auth0JwtKey', () => {
  it('builds the tenant JWKS URL from a bare host', () => {
    expect(auth0JwtKey({ auth0Domain: 'tenant.us.auth0.com' })).toEqual({
      jwksUrl: 'https://tenant.us.auth0.com/.well-known/jwks.json',
    });
  });

  // AUTH0_DOMAIN is spelled as a host in some places and a full origin in others; a doubled
  // scheme would produce a URL that 404s and surface as an opaque "Invalid JWT signature".
  it('normalises a full origin and a trailing slash to the same URL', () => {
    const expected = { jwksUrl: 'https://tenant.us.auth0.com/.well-known/jwks.json' };
    expect(auth0JwtKey({ auth0Domain: 'https://tenant.us.auth0.com' })).toEqual(expected);
    expect(auth0JwtKey({ auth0Domain: 'https://tenant.us.auth0.com/' })).toEqual(expected);
  });

  // No hmacSecret: Auth0 signs with RS256 only, so a symmetric fallback would add an
  // unreachable path while widening the algorithm-confusion surface.
  it('never offers an HMAC fallback', () => {
    expect(auth0JwtKey({ auth0Domain: 'tenant.us.auth0.com' })).not.toHaveProperty('hmacSecret');
  });

  it('fails closed rather than throwing when the domain is unset', () => {
    // An unbound AUTH0_DOMAIN must not turn every request into a 500.
    expect(() => auth0JwtKey({ auth0Domain: '' })).not.toThrow();
  });

  it('gives an unset domain no JWKS URL, so its tokens answer 503 issuer_unconfigured, never a 401 or a key-set outage', async () => {
    expect(auth0JwtKey({ auth0Domain: '' })).toEqual({ jwksUrl: '' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const token = await buildEs256Jwt(futureClaims(), esKey);
    const result = await verifyJwt(token, auth0JwtKey({ auth0Domain: '' }));
    expect(result).toMatchObject({ ok: false, failure: { reason: 'issuer_unconfigured' } });
    // A failure carries no headers: whether a 503 asks for a retry is the caller's to say.
    const status = result.ok ? undefined : result.failure.status;
    expect(status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('answers a malformed token 503 too while the domain is unset: no token can verify', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await verifyJwt('not-a-jwt', auth0JwtKey({ auth0Domain: '' }));
    expect(result).toMatchObject({ ok: false, failure: { reason: 'issuer_unconfigured' } });
    vi.restoreAllMocks();
  });
});

describe('auth0IssuerFor', () => {
  // verifyJwt compares `iss` by exact string equality and Auth0 emits the trailing slash,
  // so dropping it would reject every otherwise-valid token.
  it('includes the trailing slash Auth0 emits', () => {
    expect(auth0IssuerFor('tenant.us.auth0.com')).toBe('https://tenant.us.auth0.com/');
  });

  it('does not double the scheme when given an origin', () => {
    expect(auth0IssuerFor('https://tenant.us.auth0.com')).toBe('https://tenant.us.auth0.com/');
  });
});

// ---------------------------------------------------------------------------
// RS256 via JWKS
//
// Auth0 signs its tokens with RS256. These tests exercise the RSA-PKCS1-v1_5
// path using locally-generated keys so no network access is needed.
// The ASYMMETRIC_ALGS map covers both ES256 and RS256 identically from the
// caller's perspective; the tests below prove the RS256 branch is reachable
// and correct.
// ---------------------------------------------------------------------------

const RS256_JWKS_URL = 'https://my-tenant.auth0.com/.well-known/jwks.json';
const RS256_KID = 'rsa-test-key-1';

async function generateRs256KeyPair(): Promise<{ privateKey: CryptoKey; jwk: TestJwk }> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as TestJwk;
  return { privateKey: pair.privateKey, jwk };
}

async function buildRs256Jwt(
  claims: Record<string, unknown>,
  privateKey: CryptoKey,
  kid = RS256_KID,
): Promise<string> {
  const encodedHeader = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const encodedPayload = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    privateKey,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  return `${encodedHeader}.${encodedPayload}.${b64urlBytes(new Uint8Array(sig))}`;
}

describe('verifyJwt — RS256 via JWKS', () => {
  let privateKey: CryptoKey;
  let rsaJwk: TestJwk;

  beforeAll(async () => {
    const pair = await generateRs256KeyPair();
    privateKey = pair.privateKey;
    rsaJwk = { ...pair.jwk, kid: RS256_KID, alg: 'RS256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ keys: [rsaJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts a token signed with an RSA-2048 private key', async () => {
    const token = await buildRs256Jwt(futureClaims(), privateKey);
    const result = await verifyJwt(token, { jwksUrl: RS256_JWKS_URL });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.sub).toBe('user-1');
  });

  it('rejects an RS256 token signed by a different key', async () => {
    const other = await generateRs256KeyPair();
    const token = await buildRs256Jwt(futureClaims(), other.privateKey);
    expect((await verifyJwt(token, { jwksUrl: RS256_JWKS_URL })).ok).toBe(false);
  });

  it('rejects an RS256 token whose kid is absent from the key set', async () => {
    const token = await buildRs256Jwt(futureClaims(), privateKey, 'unknown-kid');
    expect((await verifyJwt(token, { jwksUrl: RS256_JWKS_URL })).ok).toBe(false);
  });

  it('enforces exp on RS256 tokens', async () => {
    const token = await buildRs256Jwt({ ...futureClaims(), exp: NOW - 1 }, privateKey);
    expect((await verifyJwt(token, { jwksUrl: RS256_JWKS_URL })).ok).toBe(false);
  });

  it('enforces issuer on RS256 tokens', async () => {
    const token = await buildRs256Jwt({ ...futureClaims(), iss: 'https://other.example/' }, privateKey);
    expect((await verifyJwt(token, { jwksUrl: RS256_JWKS_URL }, { issuerUrl: 'https://my-tenant.auth0.com/' })).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// JWKS TTL and cooldown
//
// The cache has three time-based gates:
//   JWKS_CACHE_TTL_MS (10 min): a stale entry triggers a refetch.
//   JWKS_UNKNOWN_KID_REFETCH_COOLDOWN_MS (30 s): an unrecognised kid triggers
//     at most one upstream refetch per window, and at most
//     JWKS_UNKNOWN_KID_MAX_TRACKED (4) distinct kids may do so inside one window,
//     so a stream of forged-kid requests cannot drive unbounded JWKS fetches.
//   JWKS_FAILED_FETCH_COOLDOWN_MS (10 s): a fetch that failed is not repeated
//     until the window has passed.
//
// All are tested by controlling Date.now() via vi.setSystemTime.
// ---------------------------------------------------------------------------

describe('verifyJwt — JWKS TTL expiry', () => {
  let privateKey: CryptoKey;
  let jwk: TestJwk;
  let fetchCalls: number;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    fetchCalls = 0;
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('refetches after the TTL window expires', async () => {
    const token = await buildEs256Jwt(futureClaims(), privateKey);

    // First verification primes the cache.
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(fetchCalls).toBe(1);

    // Advance time past JWKS_CACHE_TTL_MS (10 minutes + 1 ms).
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);

    // Second verification must refetch because the entry is stale.
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(fetchCalls).toBe(2);
  });

  it('does not refetch before the TTL window expires', async () => {
    const token = await buildEs256Jwt(futureClaims(), privateKey);

    await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(fetchCalls).toBe(1);

    // Advance to just under TTL (9 minutes 59 seconds).
    vi.advanceTimersByTime(9 * 60 * 1000 + 59 * 1000);

    await verifyJwt(token, { jwksUrl: JWKS_URL });
    // Still served from cache.
    expect(fetchCalls).toBe(1);
  });
});

describe('verifyJwt — JWKS unknown-kid cooldown', () => {
  let privateKey: CryptoKey;
  let jwk: TestJwk;
  let fetchCalls: number;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    fetchCalls = 0;
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      // Serve only a key with a different kid so the requesting token's kid is always unknown.
      return new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'other-kid' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('limits refetch to one per cooldown window for an unknown kid', async () => {
    // Token with a kid that is never in the key set.
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT', kid: 'never-there' });

    // First request: initial fetch + one refetch on unknown kid.
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    const callsAfterFirst = fetchCalls;
    expect(callsAfterFirst).toBeGreaterThanOrEqual(2);

    // Second request within cooldown window: no additional refetch.
    await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(fetchCalls).toBe(callsAfterFirst);
  });

  it('allows another refetch after the cooldown window elapses', async () => {
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT', kid: 'never-there' });

    await verifyJwt(token, { jwksUrl: JWKS_URL });
    const callsAfterFirst = fetchCalls;

    // Advance past JWKS_UNKNOWN_KID_REFETCH_COOLDOWN_MS (30 s + 1 ms).
    vi.advanceTimersByTime(30 * 1000 + 1);

    await verifyJwt(token, { jwksUrl: JWKS_URL });
    // One more refetch should have fired.
    expect(fetchCalls).toBeGreaterThan(callsAfterFirst);
  });
});

// ---------------------------------------------------------------------------
// The unknown-kid window is per kid. One shared window let any unrecognised kid use up
// the refetch a newly published key needed, so a valid token was answered 401.
// ---------------------------------------------------------------------------

describe('verifyJwt — JWKS unknown-kid cooldown is per kid', () => {
  const COOLDOWN_MS = 30 * 1000;
  const FAILED_FETCH_COOLDOWN_MS = 10 * 1000;
  const MAX_TRACKED = 4;
  const ROTATED_KID = 'rotated-key-id';
  let privateKey: CryptoKey;
  let jwk: TestJwk;
  let served: TestJwk[];
  let upstreamUp: boolean;
  let fetchCalls: number;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    served = [jwk];
    upstreamUp = true;
    fetchCalls = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      return upstreamUp ? new Response(JSON.stringify({ keys: served }), { status: 200 }) : new Response('down', { status: 503 });
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function verifyWithKid(kid: string) {
    const token = await buildEs256Jwt(futureClaims(), privateKey, { alg: 'ES256', typ: 'JWT', kid });
    return verifyJwt(token, { jwksUrl: JWKS_URL });
  }

  it('verifies a key published after another unknown kid used its refetch', async () => {
    expect((await verifyWithKid('junk')).ok).toBe(false);

    // The issuer publishes the new key while 'junk' is still inside its window.
    served = [jwk, { ...jwk, kid: ROTATED_KID }];
    vi.advanceTimersByTime(5 * 1000);

    expect((await verifyWithKid(ROTATED_KID)).ok).toBe(true);
  });

  it('refetches for a limited number of distinct unknown kids per window, then answers 401 without one', async () => {
    for (let i = 0; i < MAX_TRACKED; i++) await verifyWithKid(`junk-${i}`);
    // The initial fetch, then one refetch per kid.
    expect(fetchCalls).toBe(1 + MAX_TRACKED);

    const result = await verifyWithKid('one-too-many');
    expect(fetchCalls).toBe(1 + MAX_TRACKED);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(401);
  });

  it('refetches for a further unknown kid once an earlier one has left its window', async () => {
    for (let i = 0; i < MAX_TRACKED; i++) await verifyWithKid(`junk-${i}`);
    vi.advanceTimersByTime(COOLDOWN_MS + 1);

    await verifyWithKid('later');
    expect(fetchCalls).toBe(2 + MAX_TRACKED);
  });

  it('does not hold a kid off for its whole window when its refetch failed', async () => {
    expect((await verifyWithKid(TEST_KID)).ok).toBe(true);

    // The refetch for the new kid fails, and the held set says 401.
    upstreamUp = false;
    const refused = await verifyWithKid(ROTATED_KID);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.status).toBe(401);

    // The issuer is back with the key published. Only the failed-fetch cooldown has to pass.
    upstreamUp = true;
    served = [jwk, { ...jwk, kid: ROTATED_KID }];
    vi.advanceTimersByTime(FAILED_FETCH_COOLDOWN_MS + 1);
    expect(FAILED_FETCH_COOLDOWN_MS).toBeLessThan(COOLDOWN_MS);

    expect((await verifyWithKid(ROTATED_KID)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A key set fetch that failed is not repeated on the next request. Without the
// cooldown, every request made during an issuer outage waited on the fetch again.
// ---------------------------------------------------------------------------

describe('verifyJwt — failed JWKS fetch cooldown', () => {
  const TTL_MS = 10 * 60 * 1000;
  const FAILED_FETCH_COOLDOWN_MS = 10 * 1000;
  const FAR_FUTURE_SECONDS = 4_000_000_000;
  let privateKey: CryptoKey;
  let jwk: TestJwk;
  let upstreamUp: boolean;
  let fetchCalls: number;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    upstreamUp = true;
    fetchCalls = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      return upstreamUp ? new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }) : new Response('down', { status: 503 });
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function verify() {
    const token = await buildEs256Jwt({ ...futureClaims(), exp: FAR_FUTURE_SECONDS }, privateKey);
    return verifyJwt(token, { jwksUrl: JWKS_URL });
  }

  it('answers 503 without another fetch while nothing is cached and a fetch has just failed', async () => {
    upstreamUp = false;
    expect(await verify()).toMatchObject({ ok: false, failure: { reason: 'jwks_unavailable' } });
    expect(fetchCalls).toBe(1);

    vi.advanceTimersByTime(FAILED_FETCH_COOLDOWN_MS);
    expect(await verify()).toMatchObject({ ok: false, failure: { reason: 'jwks_unavailable' } });
    expect(fetchCalls).toBe(1);
  });

  it('fetches again once the cooldown has passed', async () => {
    upstreamUp = false;
    await verify();
    vi.advanceTimersByTime(FAILED_FETCH_COOLDOWN_MS + 1);

    await verify();
    expect(fetchCalls).toBe(2);
  });

  it('verifies against the stale set without another fetch while a refetch has just failed', async () => {
    expect((await verify()).ok).toBe(true);
    upstreamUp = false;
    vi.advanceTimersByTime(TTL_MS + 1);

    expect((await verify()).ok).toBe(true);
    expect(fetchCalls).toBe(2);

    expect((await verify()).ok).toBe(true);
    expect((await verify()).ok).toBe(true);
    expect(fetchCalls).toBe(2);

    vi.advanceTimersByTime(FAILED_FETCH_COOLDOWN_MS + 1);
    expect((await verify()).ok).toBe(true);
    expect(fetchCalls).toBe(3);
  });

  it('does not skip a fetch after one that succeeded', async () => {
    upstreamUp = false;
    await verify();
    upstreamUp = true;
    vi.advanceTimersByTime(FAILED_FETCH_COOLDOWN_MS + 1);
    expect((await verify()).ok).toBe(true);

    // The success cleared the failure: the next refetch, at TTL expiry, is not skipped.
    upstreamUp = false;
    vi.advanceTimersByTime(TTL_MS + 1);
    await verify();
    expect(fetchCalls).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Auth review F2: an audience the caller requires but has not configured refuses
// every token, instead of skipping the `aud` check.
// ---------------------------------------------------------------------------

describe('verifyJwt — requireAudience', () => {
  let privateKey: CryptoKey;
  let jwk: TestJwk;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([undefined, ''])('answers 503 to a valid token when the audience is %j', async (audience) => {
    const token = await buildEs256Jwt(futureClaims(), privateKey);

    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { audience, requireAudience: true });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(503);
      expect(result.failure.reason).toBe('audience_unconfigured');
    }
  });

  it('verifies as before when the audience is configured', async () => {
    const token = await buildEs256Jwt({ ...futureClaims(), aud: 'https://api.example.test' }, privateKey);

    const result = await verifyJwt(token, { jwksUrl: JWKS_URL }, { audience: 'https://api.example.test', requireAudience: true });

    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Auth review F3: a key set that cannot be refreshed keeps verifying for a bounded
// grace period past its TTL (JWKS_MAX_STALE_MS, 1 hour), then is dropped.
// ---------------------------------------------------------------------------

describe('verifyJwt — stale JWKS while refetches fail', () => {
  const TTL_MS = 10 * 60 * 1000;
  const MAX_STALE_MS = 60 * 60 * 1000;
  const FAILED_FETCH_COOLDOWN_MS = 10 * 1000;
  const FAR_FUTURE_SECONDS = 4_000_000_000;
  let privateKey: CryptoKey;
  let jwk: TestJwk;
  let upstreamUp: boolean;

  beforeAll(async () => {
    const pair = await generateEs256KeyPair();
    privateKey = pair.privateKey;
    jwk = { ...pair.jwk, kid: TEST_KID, alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    resetJwksCache();
    upstreamUp = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () =>
      upstreamUp ? new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }) : new Response('down', { status: 503 }));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function verifyAfterOutageOf(ms: number): Promise<boolean> {
    const token = await buildEs256Jwt({ ...futureClaims(), exp: FAR_FUTURE_SECONDS }, privateKey);
    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(true);
    upstreamUp = false;
    vi.advanceTimersByTime(ms);
    return (await verifyJwt(token, { jwksUrl: JWKS_URL })).ok;
  }

  it('still verifies inside the grace period, and logs that the set is stale', async () => {
    expect(await verifyAfterOutageOf(TTL_MS + MAX_STALE_MS)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('stale key set'), JWKS_URL, expect.anything());
  });

  it('refuses once the outage outlasts the grace period, as 503 jwks_unavailable', async () => {
    expect(await verifyAfterOutageOf(TTL_MS + MAX_STALE_MS + 1)).toBe(false);
    const token = await buildEs256Jwt({ ...futureClaims(), exp: FAR_FUTURE_SECONDS }, privateKey);
    const result = await verifyJwt(token, { jwksUrl: JWKS_URL });
    expect(result).toMatchObject({ ok: false, failure: { reason: 'jwks_unavailable' } });
    if (!result.ok) expect(result.failure.status).toBe(503);
  });

  it('verifies again once the key set can be fetched and the failed-fetch cooldown has passed', async () => {
    expect(await verifyAfterOutageOf(TTL_MS + MAX_STALE_MS + 1)).toBe(false);
    upstreamUp = true;
    vi.advanceTimersByTime(FAILED_FETCH_COOLDOWN_MS + 1);
    const token = await buildEs256Jwt({ ...futureClaims(), exp: FAR_FUTURE_SECONDS }, privateKey);

    expect((await verifyJwt(token, { jwksUrl: JWKS_URL })).ok).toBe(true);
  });
});
