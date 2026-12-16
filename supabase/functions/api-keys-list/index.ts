import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as jose from "npm:jose@5";
import { createApiKeysListHandler } from "./handler.ts";

/**
 * Verify the bearer JWT and return its `sub`, which is what `users.auth0_id` holds.
 *
 * Two issuers are accepted, the same two the platform's `verify_jwt` admits:
 *   - the project's own Supabase Auth (`${SUPABASE_URL}/auth/v1`, ES256 keys from its
 *     JWKS endpoint, audience `authenticated`) — what the toolkit e2e suite sends after
 *     `signInWithPassword`;
 *   - the Auth0 tenant (`https://${AUTH0_DOMAIN}/`, audience `AUTH0_AUDIENCE`), admitted
 *     through Third-Party Auth; only when both secrets are set — and, when `AUTH0_CUSTOM_DOMAIN`
 *     is also set, the same tenant under its custom domain (`https://${AUTH0_CUSTOM_DOMAIN}/`),
 *     which Auth0 stamps as `iss` on tokens obtained through that hostname; same key set (CR70).
 * The token's `iss` picks the verifier; a token from anywhere else is refused.
 *
 * This replaces the previous `atob`-based read, which decoded the payload without
 * verifying the signature and was safe only while `verify_jwt = true` made the platform
 * verify the token first — a fragile, deployment-dependent guarantee. Verifying here means
 * the function is safe regardless of how it is deployed.
 *
 * The JWKS objects are module-level so jose's key cache survives across requests in the
 * same isolate.
 */
interface Issuer {
  issuer: string;
  audience: string;
  jwks: ReturnType<typeof jose.createRemoteJWKSet>;
}

let issuers: Issuer[] | undefined;

function getIssuers(supabaseUrl: string): Issuer[] {
  if (issuers) return issuers;
  const list: Issuer[] = [{
    issuer: `${supabaseUrl}/auth/v1`,
    audience: "authenticated",
    jwks: jose.createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`)),
  }];
  const auth0Domain = Deno.env.get("AUTH0_DOMAIN");
  const auth0Audience = Deno.env.get("AUTH0_AUDIENCE");
  const auth0CustomDomain = Deno.env.get("AUTH0_CUSTOM_DOMAIN");
  if (auth0Domain && auth0Audience) {
    // One key set serves both issuers, so one remote JWKS (and one cache) is shared.
    const auth0Jwks = jose.createRemoteJWKSet(new URL(`https://${auth0Domain}/.well-known/jwks.json`));
    list.push({ issuer: `https://${auth0Domain}/`, audience: auth0Audience, jwks: auth0Jwks });
    if (auth0CustomDomain) {
      list.push({ issuer: `https://${auth0CustomDomain}/`, audience: auth0Audience, jwks: auth0Jwks });
    }
  }
  issuers = list;
  return list;
}

async function verifyAndGetSub(req: Request, supabaseUrl: string): Promise<string | null> {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const token = auth.slice("Bearer ".length).trim();
  // Built outside the try: a throw here is a config fault (malformed SUPABASE_URL / AUTH0_*
  // values), not a bad token, and must surface as a 500 rather than a silent 401 on every call.
  const issuers = getIssuers(supabaseUrl);
  try {
    // `iss` is read unverified only to choose the verifier; jwtVerify re-checks it.
    const claimedIssuer = jose.decodeJwt(token).iss;
    const match = issuers.find((i) => i.issuer === claimedIssuer);
    if (!match) return null;
    const { payload } = await jose.jwtVerify(token, match.jwks, {
      issuer: match.issuer,
      audience: match.audience,
    });
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

Deno.serve(createApiKeysListHandler({
  env: (name) => Deno.env.get(name),
  createClient,
  // Built per request, outside the handler's try: a throw from `getIssuers` is a config fault
  // (malformed SUPABASE_URL / AUTH0_* values) and surfaces as a 500, never a silent 401.
  verifySub: verifyAndGetSub,
}));
