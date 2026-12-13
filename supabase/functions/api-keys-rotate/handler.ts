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
import { activeDigestsOfKey, KEY_BINDING_ONE_TO_ONE, type KeyBinding, readKeyBindingPolicy, syncAccountsRecord } from "../_shared/provider-accounts.ts";
import {
  API_KEY_KV_PREFIX,
  deleteKvRecord,
  KV_DELETE_ATTEMPTS,
  kvValueUrl,
  MISSING_CLOUDFLARE_CREDENTIALS,
  PROVIDER_ACCOUNTS_KV_PREFIX,
  readKvConfig,
  withKvRetries,
} from "../_shared/kv.ts";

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

const TOKEN_PREFIX = "obtk_";
const TOKEN_BYTES = 32;
const KEY_PREFIX_CHARS = 8;
const HEX_RADIX = 16;
const OLD_KEY_NOT_REVOKED = "New key issued, but the previous key could not be revoked and still works; revoke previousKeyId";
const BINDINGS_NOT_MOVED = "Failed to move the key's provider-account bindings to the new key. Old key is unchanged.";
const OLD_KEY_STILL_AUTHENTICATES = "New key issued and the previous key revoked, but its auth-cache record remains, so it still works; revoke previousKeyId again";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(HEX_RADIX).padStart(2, "0")).join("");
}

async function sha256Hex(input: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(new Uint8Array(hash));
}

function generateToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return `${TOKEN_PREFIX}${toHex(bytes)}`;
}

function bearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  return auth.slice("Bearer ".length).trim() || null;
}

// Same capability check as api-keys-create: only a service-level key gets a 200 from the
// Auth admin API, so equality against one env value is not needed (or possible).
async function isServiceCredential(fetchFn: typeof fetch, supabaseUrl: string, presented: string): Promise<boolean> {
  try {
    const res = await fetchFn(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=1`, {
      headers: { apikey: presented, Authorization: `Bearer ${presented}` },
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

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
    const presented = bearerToken(req);
    if (!presented || !(await isServiceCredential(deps.fetch, supabaseUrl, presented))) {
      return errorResponse("Unauthorized", 401);
    }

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

    // The old key must be this user's and still active. Its organization_id is read so the
    // replacement lands in the same org, not in an arbitrary membership.
    const { data: oldKey, error: oldKeyError } = await supabase
      .from("api_keys")
      .select("id, hash, name, tier, organization_id")
      .eq("id", keyId)
      .eq("user_id", userId)
      .eq("status", "active")
      .single();
    if (oldKeyError || !oldKey) {
      return errorResponse("Key not found or already revoked", 404);
    }

    const kv = readKvConfig(deps.env);
    if (!kv) {
      return errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500);
    }

    // Create the new key BEFORE revoking the old one, so any failure here leaves the old key working.
    const token = generateToken();
    const hash = await sha256Hex(token);
    const prefix = token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + KEY_PREFIX_CHARS);

    const { data: newKey, error: newKeyError } = await supabase
      .from("api_keys")
      .insert({
        user_id: userId,
        organization_id: oldKey.organization_id,
        prefix,
        hash,
        name: oldKey.name,
        tier: oldKey.tier,
        status: "active",
      })
      .select("id")
      .single();
    if (newKeyError || !newKey) {
      return errorResponse(`Failed to create replacement key: ${newKeyError?.message}`, 500);
    }

    // Sync the new key to KV, also before the revoke. Same record shape as api-keys-create:
    // obtool-ingest and obtool-api resolve the key's org from `organizationId` and reject a
    // record without it.
    const newKvKey = `${API_KEY_KV_PREFIX}${hash}`;
    const kvRes = await deps.fetch(kvValueUrl(kv, newKvKey), {
      method: "PUT",
      headers: { Authorization: `Bearer ${kv.apiToken}`, "Content-Type": "text/plain" },
      body: JSON.stringify({
        tier: oldKey.tier,
        status: "active",
        userId,
        keyId: newKey.id,
        prefix,
        organizationId: oldKey.organization_id,
      }),
    }).catch(() => null);
    // Roll back the new row, and any KV record already written for it; the old key is still
    // active. An active row with no KV record would hold a quota slot for a key nobody holds,
    // so a row that cannot be deleted is revoked instead.
    const rollBackNewKey = async (kvKeys: string[]) => {
      for (const key of kvKeys) {
        const failure = await deleteKvRecord(deps.fetch, kv, key);
        if (failure) console.error(`Failed to delete ${key} of unissued key ${newKey.id}, delete by hand: ${failure}`);
      }
      const { error: rollbackError } = await supabase.from("api_keys").delete().eq("id", newKey.id);
      if (rollbackError) {
        console.error(`Failed to roll back new key ${newKey.id}: ${rollbackError.message}`);
        const { error: revokeNewError } = await supabase
          .from("api_keys")
          .update({ status: "revoked", revoked_at: new Date().toISOString() })
          .eq("id", newKey.id);
        if (revokeNewError) console.error(`Failed to revoke unrolled-back key ${newKey.id}, revoke by hand: ${revokeNewError.message}`);
      }
    };

    if (!kvRes?.ok) {
      console.error(`KV sync failed for new key: ${kvRes ? await kvRes.text() : "network error"}`);
      await rollBackNewKey([]);
      return errorResponse("Failed to sync new key to auth cache. Old key is unchanged.", 500);
    }

    // Move the old key's provider-account bindings to the new key, still before the revoke:
    // the accounts record under the new hash first, then the rows. Revoking the old key with
    // its rows in place would revoke them too (20261213000000).
    const newAccountsKvKey = `${PROVIDER_ACCOUNTS_KV_PREFIX}${hash}`;
    let boundDigests: string[];
    let keyBinding: KeyBinding = KEY_BINDING_ONE_TO_ONE;
    try {
      boundDigests = await activeDigestsOfKey(supabase, oldKey.id);
      if (boundDigests.length > 0) keyBinding = await readKeyBindingPolicy(supabase, oldKey.organization_id);
    } catch (err) {
      console.error(`Reading the bindings of ${oldKey.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      await rollBackNewKey([newKvKey]);
      return errorResponse(BINDINGS_NOT_MOVED, 500);
    }
    if (boundDigests.length > 0) {
      const accountsFailure = await syncAccountsRecord(deps.fetch, kv, hash, keyBinding, boundDigests);
      if (accountsFailure !== null) {
        console.error(`Accounts record for new key ${newKey.id} failed: ${accountsFailure}`);
        await rollBackNewKey([newKvKey, newAccountsKvKey]);
        return errorResponse(BINDINGS_NOT_MOVED, 500);
      }
      const { data: movedRows, error: moveError } = await supabase
        .from("provider_accounts")
        .update({ api_key_id: newKey.id })
        .eq("api_key_id", oldKey.id)
        .is("revoked_at", null)
        .select("account_ref_digest");
      if (moveError) {
        console.error(`Moving the bindings of ${oldKey.id} failed: ${moveError.message}`);
        await rollBackNewKey([newKvKey, newAccountsKvKey]);
        return errorResponse(BINDINGS_NOT_MOVED, 500);
      }
      // A share or unbind between the read and the move changed the set: record what moved.
      const moved = (movedRows ?? []).map((row: { account_ref_digest: string }) => row.account_ref_digest);
      if (moved.length !== boundDigests.length || moved.some((digest: string) => !boundDigests.includes(digest))) {
        const resyncFailure = await syncAccountsRecord(deps.fetch, kv, hash, keyBinding, moved);
        if (resyncFailure !== null) console.error(`Accounts record for new key ${newKey.id} is stale: ${resyncFailure}`);
      }
    }

    // The new key is live. Now revoke the old one. Its KV record goes only once the row says
    // revoked: deleting it first would leave a row that says active for a key ingest refuses.
    // Either failure still hands back the new token, which is live, with a warning naming the
    // old key; api-keys-revoke on previousKeyId finishes the job.
    const { error: revokeError } = await supabase
      .from("api_keys")
      .update({ status: "revoked", revoked_at: new Date().toISOString() })
      .eq("id", oldKey.id)
      .eq("user_id", userId);
    let warning: string | undefined;
    if (revokeError) {
      console.error(`Failed to revoke old key ${oldKey.id}: ${revokeError.message}`);
      warning = OLD_KEY_NOT_REVOKED;
    } else {
      const oldKvKey = `${API_KEY_KV_PREFIX}${oldKey.hash}`;
      const deleteFailure = await withKvRetries(KV_DELETE_ATTEMPTS, () => deleteKvRecord(deps.fetch, kv, oldKvKey));
      if (deleteFailure !== null) {
        console.error(`Failed to delete old KV entry for key ${oldKey.id}: ${deleteFailure}`);
        warning = OLD_KEY_STILL_AUTHENTICATES;
      }
      if (boundDigests.length > 0) {
        const accountsKey = `${PROVIDER_ACCOUNTS_KV_PREFIX}${oldKey.hash}`;
        const accountsFailure = await withKvRetries(KV_DELETE_ATTEMPTS, () => deleteKvRecord(deps.fetch, kv, accountsKey));
        if (accountsFailure !== null) console.error(`Failed to delete ${accountsKey}, delete by hand: ${accountsFailure}`);
      }
    }

    return jsonResponse({
      token,
      keyId: newKey.id,
      previousKeyId: oldKey.id,
      prefix,
      tier: oldKey.tier,
      ...(warning ? { warning } : {}),
    }, 201);
  };
}
