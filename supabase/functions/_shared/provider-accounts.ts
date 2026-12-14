/**
 * Provider-account bindings (20261213000000_provider_accounts): the org's key-binding
 * policy, a key's active digests, and the `apikey-accounts:<hash>` KV record ingest
 * checks a batch's account against.
 */
import type { SupabaseClient } from "./edge.ts";
import {
  deleteKvRecord,
  type KvConfig,
  KV_DELETE_ATTEMPTS,
  KV_PUT_ATTEMPTS,
  PROVIDER_ACCOUNTS_KV_PREFIX,
  putKvRecord,
  withKvRetries,
} from "./kv.ts";

export const KEY_BINDING_ONE_TO_ONE = "one-to-one";
export const KEY_BINDING_MANY_TO_ONE = "many-to-one";
export type KeyBinding = typeof KEY_BINDING_ONE_TO_ONE | typeof KEY_BINDING_MANY_TO_ONE;

/** A read the caller cannot answer without: surfaced as 503 so the caller retries. */
export class DatabaseUnavailable extends Error {}

export async function readKeyBindingPolicy(supabase: SupabaseClient, organizationId: string): Promise<KeyBinding> {
  const { data, error } = await supabase
    .from("organizations")
    .select("key_binding_policy")
    .eq("id", organizationId)
    .maybeSingle();
  if (error) throw new DatabaseUnavailable(`reading the key-binding policy: ${error.message}`);
  return data?.key_binding_policy === KEY_BINDING_MANY_TO_ONE ? KEY_BINDING_MANY_TO_ONE : KEY_BINDING_ONE_TO_ONE;
}

export async function activeDigestsOfKey(supabase: SupabaseClient, keyId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from("provider_accounts")
    .select("account_ref_digest")
    .eq("api_key_id", keyId)
    .is("revoked_at", null)
    .order("created_at", { ascending: true });
  if (error) throw new DatabaseUnavailable(`reading a key's bindings: ${error.message}`);
  return (data ?? []).map((row: { account_ref_digest: string }) => row.account_ref_digest);
}

/**
 * Write the key's accounts record, or delete it when no digest remains (no record means
 * ingest checks nothing). Returns why it failed, or null.
 */
export function syncAccountsRecord(
  fetchFn: typeof fetch,
  kv: KvConfig,
  keyHash: string,
  keyBinding: KeyBinding,
  accountDigests: string[],
): Promise<string | null> {
  const key = `${PROVIDER_ACCOUNTS_KV_PREFIX}${keyHash}`;
  if (accountDigests.length === 0) {
    return withKvRetries(KV_DELETE_ATTEMPTS, () => deleteKvRecord(fetchFn, kv, key));
  }
  const value = JSON.stringify({ keyBinding, accountDigests });
  return withKvRetries(KV_PUT_ATTEMPTS, () => putKvRecord(fetchFn, kv, key, value));
}
