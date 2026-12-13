import { errorResponse, type HandlerDeps, jsonResponse, CORS_HEADERS, refuseUnlessServiceCaller } from "../_shared/edge.ts";
import { keyName, mintApiKey, mintFieldsProblem, readMintFields } from "../_shared/api-key-mint.ts";

export type { HandlerDeps } from "../_shared/edge.ts";

const LOG_PREFIX = "api-keys-create";

export function createApiKeysCreateHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }

    const supabaseUrl = deps.env("SUPABASE_URL")!;
    const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY")!;

    // Trust boundary: this function is server-to-server ONLY. supabase/config.toml
    // sets verify_jwt = false so the provisioning receiver can call it with the
    // service key, which means the platform verifies nothing — so the function
    // must. The receiver is the only caller (no frontend code calls this function),
    // so a service-level key is required on every request (see checkServiceCredential).
    const refusal = await refuseUnlessServiceCaller(deps, req, supabaseUrl);
    if (refusal) return refusal;

    // `tier` is deliberately NOT read: the key's tier comes from the organization's
    // current_plan (AUTH-PER-USER-QUOTAS gap 4). The receiver still sends it for backward
    // compatibility; it is ignored here.
    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch {
      // Empty body is fine — use defaults
    }
    const fields = readMintFields(body ?? {});
    const problem = mintFieldsProblem(fields);
    if (problem) return errorResponse(problem, 400);

    const supabase = deps.createClient(supabaseUrl, serviceRoleKey, { global: { fetch: deps.fetch } });
    const name = keyName(body?.name);
    const minted = await mintApiKey(deps, supabase, {
      userId: fields.userId!,
      organizationId: fields.organizationId,
      name,
      requestId: fields.requestId,
      keyLimit: fields.keyLimit,
    }, LOG_PREFIX);
    if (!minted.ok) return minted.response;

    const { token, keyId, prefix, tier } = minted.key;
    const requestId = fields.requestId;
    return jsonResponse({ token, keyId, prefix, tier, name, ...(requestId ? { requestId } : {}) }, 201);
  };
}
