import { errorMessage, type HandlerDeps } from "./edge.ts";

/** The AUTH KV record ingest authenticates a key from. */
export const API_KEY_KV_PREFIX = "apikey:";
/** The provider accounts bound to a key; absent for a key with none. */
export const PROVIDER_ACCOUNTS_KV_PREFIX = "apikey-accounts:";
export const KV_PUT_ATTEMPTS = 2;
export const KV_DELETE_ATTEMPTS = 2;
export const MISSING_CLOUDFLARE_CREDENTIALS = "Server misconfigured: missing Cloudflare credentials";

export interface KvConfig {
  accountId: string;
  apiToken: string;
  namespaceId: string;
}

export function readKvConfig(env: HandlerDeps["env"]): KvConfig | null {
  const accountId = env("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = env("CLOUDFLARE_API_TOKEN");
  const namespaceId = env("KV_NAMESPACE_ID");
  if (!accountId || !apiToken || !namespaceId) return null;
  return { accountId, apiToken, namespaceId };
}

export function kvValueUrl(kv: KvConfig, key: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${kv.accountId}/storage/kv/namespaces/${kv.namespaceId}/values/${key}`;
}

/** PUT a KV record; returns why it failed, or null on success. */
export async function putKvRecord(fetchFn: typeof fetch, kv: KvConfig, key: string, value: string): Promise<string | null> {
  try {
    const res = await fetchFn(kvValueUrl(kv, key), {
      method: "PUT",
      headers: { Authorization: `Bearer ${kv.apiToken}`, "Content-Type": "text/plain" },
      body: value,
    });
    return res.ok ? null : await res.text();
  } catch (err) {
    return errorMessage(err);
  }
}

/** DELETE a KV record; returns why it failed, or null on success. 404 means already gone. */
export async function deleteKvRecord(fetchFn: typeof fetch, kv: KvConfig, key: string): Promise<string | null> {
  try {
    const res = await fetchFn(kvValueUrl(kv, key), { method: "DELETE", headers: { Authorization: `Bearer ${kv.apiToken}` } });
    return res.ok || res.status === 404 ? null : await res.text();
  } catch (err) {
    return errorMessage(err);
  }
}

/** Repeat a KV write until it succeeds or the attempts run out; returns the last failure. */
export async function withKvRetries(attempts: number, write: () => Promise<string | null>): Promise<string | null> {
  let failure: string | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    failure = await write();
    if (failure === null) break;
  }
  return failure;
}
