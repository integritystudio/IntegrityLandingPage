/**
 * api-keys-rotate — replace one of a user's active API keys with a new one, in `api_keys`
 * and in the AUTH KV, and return the new plaintext token once.
 *
 * Server-to-server only: every request must present a service-level key (same check as
 * api-keys-create), and the body names the user the caller has already authenticated:
 *   { "keyId": "<uuid>", "userId": "<public.users id>" }
 * The one caller is the quality-metrics dashboard worker (`POST /api/admin/keys/:keyId/rotate`),
 * which verifies the user's Auth0 token itself, checks the key belongs to that user and their
 * active org, and then calls this with its `dashboard_worker` sb_secret_ key.
 *
 * Until 2026-10-05 the function read the user from the caller's own JWT, decoding `sub`
 * without checking a signature and relying on `verify_jwt = true` to do that. No end-user
 * client ever called it, and the dashboard's Auth0 tokens cannot pass Supabase's JWT check
 * (the project has no third-party auth), so that path is gone.
 *
 * Order matters: the new key is created and synced to KV before the old one is revoked, so a
 * failure at any step before the revoke leaves the old key working.
 */
import { CORS_HEADERS, errorResponse, type HandlerDeps, refuseUnlessServiceCaller } from "../_shared/edge.ts";
import { rotateApiKey } from "../_shared/api-key-rotate.ts";

export type { HandlerDeps } from "../_shared/edge.ts";

export function createApiKeysRotateHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }

    const supabaseUrl = deps.env("SUPABASE_URL")!;
    const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY")!;

    // Trust boundary: supabase/config.toml sets verify_jwt = false, so the platform verifies
    // nothing and the function must.
    const refused = await refuseUnlessServiceCaller(deps, req, supabaseUrl);
    if (refused) return refused;

    let keyId: unknown;
    let userId: unknown;
    try {
      const body = await req.json();
      keyId = body.keyId;
      userId = body.userId;
    } catch {
      return errorResponse("Invalid JSON body", 400);
    }
    if (!keyId || typeof keyId !== "string") return errorResponse("keyId is required", 400);
    if (!userId || typeof userId !== "string") return errorResponse("userId is required", 400);

    const supabase = deps.createClient(supabaseUrl, serviceRoleKey, { global: { fetch: deps.fetch } });
    return rotateApiKey(deps, supabase, keyId, userId);
  };
}
