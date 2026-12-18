/**
 * api-keys-list handler — injectable for testing. `index.ts` supplies the real JWT verifier
 * (jose, against the Supabase and Auth0 key sets); the tests supply a stand-in, so the user
 * lookup, the columns returned and the error answers are exercised without a network.
 */
export interface HandlerDeps {
  env: (name: string) => string | undefined;
  // deno-lint-ignore no-explicit-any
  createClient: (url: string, key: string) => any;
  /** The bearer token's verified `sub`, or null for a missing or invalid token. */
  verifySub: (req: Request, supabaseUrl: string) => Promise<string | null>;
}

// Same rule as `workers/lib/http/cors.ts` (CR46, BD02): never `*`, never an unlisted origin,
// the list env-driven. Edge functions cannot import from `workers/`, so the rule is repeated
// here; keep the two in step. These defaults are production's.
const DEFAULT_ALLOWED_ORIGINS = [
  "https://integritystudio.ai",
  "https://www.integritystudio.ai",
  "https://integritystudio.dev",
  "https://www.integritystudio.dev",
];

/**
 * `ALLOWED_ORIGINS_JSON` (a JSON array of exact origins), or the defaults when unset or
 * malformed. An explicit `[]` allows no origin; a `"*"` entry is dropped.
 */
export function parseAllowedOrigins(json: string | undefined): string[] {
  if (!json) return [...DEFAULT_ALLOWED_ORIGINS];
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) {
      return parsed.filter((origin) => origin !== "*");
    }
    console.error("api-keys-list: ALLOWED_ORIGINS_JSON must be a JSON array of strings; using defaults");
  } catch {
    console.error("api-keys-list: ALLOWED_ORIGINS_JSON is not valid JSON; using defaults");
  }
  return [...DEFAULT_ALLOWED_ORIGINS];
}

function corsHeaders(req: Request, deps: HandlerDeps): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    Vary: "Origin",
  };
  const origin = req.headers.get("origin");
  // No header for an unlisted origin: the browser refuses, and a server-to-server caller
  // (no Origin) is unaffected.
  if (origin && parseAllowedOrigins(deps.env("ALLOWED_ORIGINS_JSON")).includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(body: Record<string, unknown>, cors: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

function errorResponse(message: string, cors: Record<string, string>, status: number): Response {
  return jsonResponse({ error: message }, cors, status);
}

export function createApiKeysListHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const cors = corsHeaders(req, deps);
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (req.method !== "GET") {
      return errorResponse("Method not allowed", cors, 405);
    }

    // Both are platform-injected on hosted projects; checked anyway so a bad deploy is loud.
    const supabaseUrl = deps.env("SUPABASE_URL");
    const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) {
      console.error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set");
      return errorResponse("Server configuration error", cors, 500);
    }

    const sub = await deps.verifySub(req, supabaseUrl);
    if (!sub) {
      return errorResponse("Missing or invalid JWT", cors, 401);
    }
    const supabase = deps.createClient(supabaseUrl, serviceRoleKey);

    // Look up user by auth0_id. `.limit(2)` distinguishes zero rows (404) from multiple rows
    // (500 — data integrity error that `.single()` would mask as PGRST116 / 404). A database
    // failure is a 503, so a caller does not read an outage as "you have no account" (BD06).
    const { data: users, error: userError } = await supabase
      .from("users")
      .select("id")
      .eq("auth0_id", sub)
      .limit(2);

    if (userError) {
      console.error(`api-keys-list: user lookup failed: ${userError.message ?? userError.code}`);
      return errorResponse("Database error reading the user", cors, 503);
    }
    if (!users || users.length === 0) {
      return errorResponse("User not found", cors, 404);
    }
    if (users.length > 1) {
      console.error(`api-keys-list: duplicate users for sub ${sub}: ${users.map((u: { id: string }) => u.id).join(", ")}`);
      return errorResponse("Data integrity error: multiple users for this identity", cors, 500);
    }
    const user = users[0] as { id: string };

    // Fetch keys — never expose hash
    const { data: keys, error: keysError } = await supabase
      .from("api_keys")
      .select("id, prefix, name, tier, status, expires_at, last_used_at, created_at, revoked_at")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false });

    if (keysError) {
      return errorResponse(`Failed to fetch keys: ${keysError.message}`, cors, 500);
    }

    return jsonResponse({ keys: keys ?? [] }, cors);
  };
}
