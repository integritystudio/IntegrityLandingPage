/**
 * Replace one of a user's active API keys with a new one, in `api_keys` and in the AUTH KV,
 * move its provider-account bindings to the new key, and return the new plaintext token once.
 * Shared by api-keys-rotate and provider-accounts' `rotate` action.
 *
 * Order matters: the new key is created and synced to KV before the old one is revoked, so a
 * failure at any step before the revoke leaves the old key working.
 */
import { activeDigestsOfKey, KEY_BINDING_ONE_TO_ONE, type KeyBinding, readKeyBindingPolicy, syncAccountsRecord } from "./provider-accounts.ts";
import {
  API_KEY_KV_PREFIX,
  deleteKvRecord,
  KV_DELETE_ATTEMPTS,
  kvValueUrl,
  MISSING_CLOUDFLARE_CREDENTIALS,
  PROVIDER_ACCOUNTS_KV_PREFIX,
  readKvConfig,
  withKvRetries,
} from "./kv.ts";
import { errorResponse, type HandlerDeps, jsonResponse, type SupabaseClient } from "./edge.ts";

const TOKEN_PREFIX = "obtk_";
const TOKEN_BYTES = 32;
const KEY_PREFIX_CHARS = 8;
const HEX_RADIX = 16;
export const ROTATE_KEY_NOT_FOUND = "Key not found or already revoked";
export const ROTATE_KEY_CONFLICT = "Key was rotated or revoked by another request; nothing changed";
const ROTATE_RACED_KEEPING_BINDINGS = "The previous key was rotated by another request at the same time. This key holds its provider-account bindings and is live, as is the other request's replacement; revoke whichever you do not want";
const OLD_KEY_NOT_REVOKED = "New key issued, but the previous key could not be revoked and still works; revoke previousKeyId";
const BINDINGS_NOT_MOVED = "Failed to move the key's provider-account bindings to the new key. Old key is unchanged.";
const BINDINGS_MOVE_UNKNOWN = "Whether the key's bindings moved is unknown; the old key still works. Rotate again to replace whichever key they are on.";
const OLD_KEY_STILL_AUTHENTICATES = "New key issued and the previous key revoked, but its auth-cache record remains, so it still works; revoke previousKeyId again";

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

/**
 * 201 `{ token, keyId, previousKeyId, prefix, tier, organizationId, accountRefDigests, keyBinding, warning? }`,
 * or the refusal. `accountRefDigests` are the bindings that moved to the new key.
 */
export async function rotateApiKey(deps: HandlerDeps, supabase: SupabaseClient, keyId: string, userId: string): Promise<Response> {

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
    return errorResponse(ROTATE_KEY_NOT_FOUND, 404);
  }

  const kv = readKvConfig(deps.env);
  if (!kv) {
    return errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500);
  }

  // Create the new key BEFORE revoking the old one, so any failure here leaves the old key working.
  const token = generateToken();
  const hash = await sha256Hex(token);
  const prefix = token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + KEY_PREFIX_CHARS);

  // The tier is copied from the old key, not resolved from the org's current plan. A key
  // created after an upgrade carries the new plan's tier; a rotation keeps the old one until
  // the user creates a fresh key. This is intentional: a rotation must never downgrade a key
  // that was created when the org held a higher plan.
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
  // so a row that cannot be deleted is revoked instead. A KV record that cannot be deleted
  // still authenticates, so its row is revoked, never deleted: the key id stays findable.
  const rollBackNewKey = async (kvKeys: string[]) => {
    let kvLeft = false;
    for (const key of kvKeys) {
      const failure = await withKvRetries(KV_DELETE_ATTEMPTS, () => deleteKvRecord(deps.fetch, kv, key));
      if (failure) {
        kvLeft = true;
        console.error(`Failed to delete ${key} of unissued key ${newKey.id}, delete by hand: ${failure}`);
      }
    }
    const { error: rollbackError } = kvLeft
      ? { error: { message: "a KV record of the key remains" } }
      : await supabase.from("api_keys").delete().eq("id", newKey.id);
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
    // A PUT whose answer was lost may have landed, so its record is deleted too.
    await rollBackNewKey([newKvKey]);
    return errorResponse("Failed to sync new key to auth cache. Old key is unchanged.", 500);
  }

  // Move the old key's provider-account bindings to the new key, still before the revoke:
  // the accounts record under the new hash first, then the rows. Revoking the old key with
  // its rows in place would revoke them too (20261213000000).
  const newAccountsKvKey = `${PROVIDER_ACCOUNTS_KV_PREFIX}${hash}`;
  let boundDigests: string[];
  let movedDigests: string[] = [];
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
    let moved: string[];
    if (moveError) {
      console.error(`Moving the bindings of ${oldKey.id} failed: ${moveError.message}`);
      // An update whose answer was lost may have committed; revoking the new key then would
      // revoke the bindings with it. Roll back only once none is seen on the new key.
      let onNewKey: string[];
      try {
        onNewKey = await activeDigestsOfKey(supabase, newKey.id);
      } catch (err) {
        console.error(`Whether the bindings of ${oldKey.id} moved to ${newKey.id} is unknown: ${err instanceof Error ? err.message : String(err)}`);
        return errorResponse(BINDINGS_MOVE_UNKNOWN, 503);
      }
      if (onNewKey.length === 0) {
        await rollBackNewKey([newKvKey, newAccountsKvKey]);
        return errorResponse(BINDINGS_NOT_MOVED, 500);
      }
      moved = onNewKey;
    } else {
      moved = (movedRows ?? []).map((row: { account_ref_digest: string }) => row.account_ref_digest);
    }
    // A share or unbind between the read and the move changed the set: record what moved.
    movedDigests = moved;
    if (moved.length !== boundDigests.length || moved.some((digest: string) => !boundDigests.includes(digest))) {
      const resyncFailure = await syncAccountsRecord(deps.fetch, kv, hash, keyBinding, moved);
      if (resyncFailure !== null) console.error(`Accounts record for new key ${newKey.id} is stale: ${resyncFailure}`);
    }
  }

  // The new key is live. Now revoke the old one. Its KV record goes only once the row says
  // revoked: deleting it first would leave a row that says active for a key ingest refuses.
  // Either failure still hands back the new token, which is live, with a warning naming the
  // old key; api-keys-revoke on previousKeyId finishes the job.
  // Conditional on the key still being active: of two concurrent rotates of one key, only
  // the one whose revoke matches a row may keep its replacement. The other has minted a
  // second live key, so it is rolled back and refused.
  const { data: revokedRows, error: revokeError } = await supabase
    .from("api_keys")
    .update({ status: "revoked", revoked_at: new Date().toISOString() })
    .eq("id", oldKey.id)
    .eq("user_id", userId)
    .eq("status", "active")
    .select("id");
  const lostRace = !revokeError && (revokedRows ?? []).length === 0;
  if (lostRace && movedDigests.length === 0) {
    console.error(`Old key ${oldKey.id} was revoked by another call during rotation; rolling back ${newKey.id}`);
    await rollBackNewKey([newKvKey]);
    return errorResponse(ROTATE_KEY_CONFLICT, 409);
  }
  let warning: string | undefined;
  if (lostRace) {
    // The bindings already moved to this key, and rolling it back would revoke them with it
    // (20261213000000). Keep it, and say so: the other call's replacement is live as well.
    console.error(`Old key ${oldKey.id} was revoked by another call; keeping ${newKey.id}, which holds its bindings`);
    warning = ROTATE_RACED_KEEPING_BINDINGS;
  } else if (revokeError) {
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
    organizationId: oldKey.organization_id,
    accountRefDigests: movedDigests,
    keyBinding,
    ...(warning ? { warning } : {}),
  }, 201);
}
