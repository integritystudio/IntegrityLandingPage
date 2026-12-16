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

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

/** PostgREST's answer to `.single()` when no row matches. */
const NO_ROWS = "PGRST116";

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

export function createApiKeysListHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "GET") {
      return errorResponse("Method not allowed", 405);
    }

    // Both are platform-injected on hosted projects; checked anyway so a bad deploy is loud.
    const supabaseUrl = deps.env("SUPABASE_URL");
    const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) {
      console.error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set");
      return errorResponse("Server configuration error", 500);
    }

    const sub = await deps.verifySub(req, supabaseUrl);
    if (!sub) {
      return errorResponse("Missing or invalid JWT", 401);
    }
    const supabase = deps.createClient(supabaseUrl, serviceRoleKey);

    // Look up user by auth0_id. Only "no such row" is a 404; a database failure is a 503, so
    // a caller does not read an outage as "you have no account".
    const { data: user, error: userError } = await supabase
      .from("users")
      .select("id")
      .eq("auth0_id", sub)
      .single();

    if (userError && userError.code !== NO_ROWS) {
      console.error(`api-keys-list: user lookup failed: ${userError.message ?? userError.code}`);
      return errorResponse("Database error reading the user", 503);
    }
    if (!user) {
      return errorResponse("User not found", 404);
    }

    // Fetch keys — never expose hash
    const { data: keys, error: keysError } = await supabase
      .from("api_keys")
      .select("id, prefix, name, tier, status, expires_at, last_used_at, created_at, revoked_at")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false });

    if (keysError) {
      return errorResponse(`Failed to fetch keys: ${keysError.message}`, 500);
    }

    return jsonResponse({ keys: keys ?? [] });
  };
}
