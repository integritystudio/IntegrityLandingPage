/**
 * api-keys-revoke handler — injectable for testing.
 *
 * Accepts server-to-server calls from the api-gateway worker. The caller
 * verifies org membership; this function verifies only that the key exists
 * and is active before revoking it and deleting its AUTH KV record.
 */
import { API_KEY_KV_PREFIX, PROVIDER_ACCOUNTS_KV_PREFIX } from "../_shared/kv.ts";
import { refuseUnlessServiceCaller } from "../_shared/edge.ts";

export interface HandlerDeps {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  // deno-lint-ignore no-explicit-any
  createClient: (url: string, key: string, options: { global: { fetch: typeof fetch } }) => any;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

export function createApiKeysRevokeHandler(
  deps: HandlerDeps,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }

    const supabaseUrl = deps.env("SUPABASE_URL");
    const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) {
      return errorResponse("Server misconfigured: missing Supabase credentials", 500);
    }
    // Checked before any write so a misconfigured deploy fails whole, never with
    // the row revoked and the KV record still live (the CR64 state this exists to end).
    const cfAccountId = deps.env("CLOUDFLARE_ACCOUNT_ID");
    const cfApiToken = deps.env("CLOUDFLARE_API_TOKEN");
    const kvNamespaceId = deps.env("KV_NAMESPACE_ID");
    if (!cfAccountId || !cfApiToken || !kvNamespaceId) {
      return errorResponse("Server misconfigured: missing Cloudflare credentials", 500);
    }

    // Trust boundary: verify_jwt = false in config.toml; the function enforces
    // service-key authentication itself.
    const refused = await refuseUnlessServiceCaller(deps, req, supabaseUrl);
    if (refused) return refused;

    let keyId: unknown;
    try {
      const body = await req.json();
      keyId = body.keyId;
    } catch {
      return errorResponse("Invalid JSON body", 400);
    }
    if (!keyId || typeof keyId !== "string") {
      return errorResponse("keyId is required", 400);
    }

    const supabase = deps.createClient(supabaseUrl, serviceRoleKey, {
      global: { fetch: deps.fetch },
    });

    // Fetch the key to get its hash (needed for KV deletion) and any earlier revocation time.
    const { data: key, error: keyError } = await supabase
      .from("api_keys")
      .select("id, hash, status, revoked_at")
      .eq("id", keyId)
      .single();

    // Only PGRST116 (no row) means the key does not exist; any other failure is the
    // database, and reporting it as a missing key would tell the caller nothing needs retrying.
    if (keyError && keyError.code !== "PGRST116") {
      console.error(`api-keys-revoke: reading ${keyId} failed: ${keyError.message ?? keyError.code}`);
      return errorResponse("Database error reading the key", 503);
    }
    if (!key) {
      return errorResponse("Key not found", 404);
    }

    // Revoke in the database unless an earlier call already did. The KV delete
    // below still runs on that path, so a retry after a failed delete finishes
    // the job instead of reporting success for a key that still authenticates.
    let revokedAt: string = typeof key.revoked_at === "string" ? key.revoked_at : "";
    if (key.status !== "revoked" || !revokedAt) {
      revokedAt = new Date().toISOString();
      const { error: updateError } = await supabase
        .from("api_keys")
        .update({ status: "revoked", revoked_at: revokedAt })
        .eq("id", key.id);

      if (updateError) {
        return errorResponse("Failed to revoke key", 500);
      }
    }

    // Delete the AUTH KV record so telemetry workers stop accepting this key immediately,
    // then the key's provider-accounts record, which nothing reads once the key is gone.
    for (const kvKey of [`${API_KEY_KV_PREFIX}${key.hash}`, `${PROVIDER_ACCOUNTS_KV_PREFIX}${key.hash}`]) {
      const kvUrl = `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/storage/kv/namespaces/${kvNamespaceId}/values/${encodeURIComponent(kvKey)}`;
      const kvRes = await deps.fetch(kvUrl, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${cfApiToken}` },
      }).catch(() => null);

      // 404 means the record is already gone (expired, or a retry): the goal state.
      if (!kvRes || (!kvRes.ok && kvRes.status !== 404)) {
        const body = kvRes ? await kvRes.text().catch(() => "") : "network error";
        console.error(`api-keys-revoke: KV delete of ${kvKey} failed for ${keyId}: ${body}`);
        // 500 on purpose: the row says revoked but a record remains, and the caller must not
        // report success. Re-calling with the same keyId retries both deletes.
        return errorResponse("Key revoked in database but its KV record could not be deleted; retry", 500);
      }
    }

    return jsonResponse({ revoked: true, keyId: key.id, revokedAt });
  };
}
