/**
 * Everything a handler reaches outside itself, passed in so the same code runs under
 * the edge runtime (index.ts) and under tests against an in-memory backend.
 * `createClient` is supabase-js's own factory; handlers pass it `fetch` so every
 * database call goes through the same injected transport as the auth check and KV sync.
 */
export interface HandlerDeps {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  // supabase-js's client type cannot be imported here without a runtime-specific specifier
  // (jsr: under Deno, npm under Node), so the factory's return type is left open.
  // deno-lint-ignore no-explicit-any
  createClient: (url: string, key: string, options: { global: { fetch: typeof fetch } }) => any;
}

// deno-lint-ignore no-explicit-any
export type SupabaseClient = any;

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

export function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

export function bearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  return auth.slice("Bearer ".length).trim() || null;
}

// Is the presented credential a service-level key for THIS project? Decided by
// capability, not equality: the Auth admin API answers 200 only to the legacy
// service_role JWT or an sb_secret_ key, and 401 to anon/publishable keys, user
// JWTs and garbage (verified 2026-09-11 against production). Equality against
// one env value cannot work here — the receiver sends the sb_secret_ key held in
// Doppler as SUPABASE_PROVISIONING_KEY, the edge runtime injects the legacy JWT
// as SUPABASE_SERVICE_ROLE_KEY, and the project has more than one sb_secret_
// key in circulation.
//
// Three answers, not two: the Auth admin API failing to answer, or answering anything but
// 200, 401 or 403, says nothing about the credential. That is "unverified", answered 503 so
// the receiver retries; answered 401 it read as its own key having been revoked.
export type CredentialCheck = "accepted" | "refused" | "unverified";

const CREDENTIAL_REFUSED_STATUSES = new Set([401, 403]);
export const CREDENTIAL_UNVERIFIED = "Could not verify the caller's credential; retry";

export async function checkServiceCredential(
  fetchFn: typeof fetch,
  supabaseUrl: string,
  presented: string,
): Promise<CredentialCheck> {
  let status: number;
  try {
    const res = await fetchFn(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=1`, {
      headers: { apikey: presented, Authorization: `Bearer ${presented}` },
    });
    status = res.status;
  } catch {
    return "unverified";
  }
  if (status === 200) return "accepted";
  return CREDENTIAL_REFUSED_STATUSES.has(status) ? "refused" : "unverified";
}

/** The service-credential gate as a response: null when the caller may proceed. */
export async function refuseUnlessServiceCaller(
  deps: HandlerDeps,
  req: Request,
  supabaseUrl: string,
): Promise<Response | null> {
  const presented = bearerToken(req);
  if (!presented) return errorResponse("Unauthorized", 401);
  const credential = await checkServiceCredential(deps.fetch, supabaseUrl, presented);
  if (credential === "unverified") return errorResponse(CREDENTIAL_UNVERIFIED, 503);
  if (credential === "refused") return errorResponse("Unauthorized", 401);
  return null;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
