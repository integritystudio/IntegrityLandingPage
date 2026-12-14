/**
 * provider-accounts — the provider-account registry (env-settings
 * docs/architecture/IDENTITY_KEY_RESOLUTION.md, "Phase 2 contract"). One POST with an
 * `action`:
 *
 *   enrol   mint a key (as api-keys-create does), bind the digest to it, write both KV records
 *   share   bind the digest to the key already bound to `shareKeyOf` (many-to-one orgs only)
 *   list    the user's active bindings
 *   unbind  revoke the binding, rewrite the accounts record, optionally revoke the emptied key
 *   rotate      replace the key bound to the digest (as api-keys-rotate does); every binding on it moves
 *   set_policy  an org owner or admin sets the org's key_binding_policy, then every bound key's
 *               accounts record is rewritten with it
 *   split       keep the oldest binding on the digest's key and move each other one to a key
 *               minted for it, so the org can return to one-to-one
 *
 * Server-to-server only: api-provisioning-receiver authenticates the user through Auth0 and
 * calls here with a service key, checked as api-keys-create checks it. The table's trigger
 * enforces every binding rule again, so a write that skips this function is refused too.
 */
import {
  CORS_HEADERS,
  errorMessage,
  errorResponse,
  type HandlerDeps,
  jsonResponse,
  refuseUnlessServiceCaller,
  type SupabaseClient,
} from "../_shared/edge.ts";
import { rotateApiKey } from "../_shared/api-key-rotate.ts";
import { keyName, mintApiKey, type MintedKey, mintFieldsProblem, readMintFields, revokeKeyRow } from "../_shared/api-key-mint.ts";
import {
  API_KEY_KV_PREFIX,
  deleteKvRecord,
  KV_DELETE_ATTEMPTS,
  MISSING_CLOUDFLARE_CREDENTIALS,
  readKvConfig,
  withKvRetries,
} from "../_shared/kv.ts";
import {
  activeDigestsOfKey,
  DatabaseUnavailable,
  KEY_BINDING_MANY_TO_ONE,
  KEY_BINDING_ONE_TO_ONE,
  type KeyBinding,
  readKeyBindingPolicy,
  syncAccountsRecord,
} from "../_shared/provider-accounts.ts";

export type { HandlerDeps } from "../_shared/edge.ts";

const LOG_PREFIX = "provider-accounts";
const ACTIONS = ["enrol", "share", "list", "unbind", "rotate", "set_policy", "split"] as const;
type Action = typeof ACTIONS[number];
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const MAX_LABEL_LENGTH = 100;

// Raised by the provider_accounts trigger and bind_provider_account, and answered as `code`.
export const ACCOUNT_ALREADY_BOUND = "provider_account_already_bound";
export const KEY_ALREADY_BOUND = "provider_account_key_already_bound";
export const KEY_NOT_ACTIVE = "provider_account_key_not_active";
export const ACCOUNT_NOT_FOUND = "provider_account_not_found";
const CONFLICT_CODES = [ACCOUNT_ALREADY_BOUND, KEY_ALREADY_BOUND, KEY_NOT_ACTIVE];

// Raised by set_key_binding_policy (20261214000000), answered as `code`.
export const POLICY_FORBIDDEN = "key_binding_policy_forbidden";
export const POLICY_KEY_SHARED = "key_binding_policy_key_shared";
const KEY_BINDINGS: readonly string[] = [KEY_BINDING_ONE_TO_ONE, KEY_BINDING_MANY_TO_ONE];
const SPLIT_MOVE_UNKNOWN = "Whether the bindings moved is unknown; check with list, and rotate any account whose key you do not hold";
const SPLIT_ACCOUNTS_STALE = "Bindings moved, but some accounts records could not be rewritten; ingest accepts the moved accounts meanwhile";

const ACCOUNTS_SYNC_FAILED = "Provider accounts could not be synced to the auth cache; retry";

interface BindingRow {
  id: string;
  account_ref_digest: string;
  api_key_id: string;
  user_id: string;
  organization_id: string;
  label: string | null;
  created_at: string;
}

const BINDING_COLUMNS = "id, account_ref_digest, api_key_id, user_id, organization_id, label, created_at";

function failure(message: string, status: number, code: string): Response {
  return jsonResponse({ error: message, code }, status);
}

function digestProblem(name: string, value: unknown): string | null {
  return typeof value === "string" && DIGEST_PATTERN.test(value) ? null : `${name} must be 64 lowercase hex characters`;
}

/** An optional label: trimmed, at most MAX_LABEL_LENGTH, null when blank. */
function readLabel(raw: unknown): { label: string | null } | { problem: string } {
  if (raw === undefined || raw === null) return { label: null };
  if (typeof raw !== "string") return { problem: "label must be a string" };
  return { label: raw.trim().slice(0, MAX_LABEL_LENGTH) || null };
}

async function activeBindingOf(supabase: SupabaseClient, digest: string): Promise<BindingRow | null> {
  const { data, error } = await supabase
    .from("provider_accounts")
    .select(BINDING_COLUMNS)
    .eq("account_ref_digest", digest)
    .is("revoked_at", null)
    .maybeSingle();
  if (error) throw new DatabaseUnavailable(`reading a binding: ${error.message}`);
  return data ?? null;
}

async function bindingKey(supabase: SupabaseClient, keyId: string): Promise<{ hash: string; prefix: string; tier: string }> {
  const { data, error } = await supabase.from("api_keys").select("hash, prefix, tier").eq("id", keyId).single();
  if (error || !data) throw new DatabaseUnavailable(`reading key ${keyId}: ${error?.message ?? "no row"}`);
  return data;
}

/** bind_provider_account; returns the new row's id, or the refusal as a response. */
async function bind(
  supabase: SupabaseClient,
  userId: string,
  keyId: string,
  digest: string,
  label: string | null,
): Promise<{ bindingId: string } | { response: Response }> {
  const { data, error } = await supabase.rpc("bind_provider_account", {
    p_user_id: userId,
    p_api_key_id: keyId,
    p_account_ref_digest: digest,
    p_label: label,
  });
  if (!error) return { bindingId: data as string };
  const message = String(error.message ?? "");
  const code = CONFLICT_CODES.find((candidate) => message.includes(candidate));
  if (code) return { response: failure(message, 409, code) };
  console.error(`${LOG_PREFIX}: binding ${digest} to ${keyId} failed: ${message}`);
  return { response: errorResponse("Failed to bind provider account", 500) };
}

async function revokeBindingRow(supabase: SupabaseClient, bindingId: string): Promise<string | null> {
  const { error } = await supabase
    .from("provider_accounts")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", bindingId)
    .is("revoked_at", null);
  return error ? errorMessage(error.message ?? error) : null;
}

/** Take a freshly minted key back down: its binding, its row and its AUTH KV record. */
async function abandonMintedKey(deps: HandlerDeps, supabase: SupabaseClient, key: MintedKey, bindingId: string | null) {
  if (bindingId) {
    const bindingError = await revokeBindingRow(supabase, bindingId);
    if (bindingError) console.error(`${LOG_PREFIX}: revoking binding ${bindingId} failed, revoke by hand: ${bindingError}`);
  }
  const keyError = await revokeKeyRow(supabase, key.keyId);
  if (keyError) console.error(`${LOG_PREFIX}: revoking ${key.keyId} failed, revoke by hand: ${keyError}`);
  const kvFailure = await withKvRetries(
    KV_DELETE_ATTEMPTS,
    () => deleteKvRecord(deps.fetch, key.kv, `${API_KEY_KV_PREFIX}${key.hash}`),
  );
  if (kvFailure) console.error(`${LOG_PREFIX}: deleting the KV record of ${key.keyId} failed, delete by hand: ${kvFailure}`);
}

async function enrol(deps: HandlerDeps, supabase: SupabaseClient, body: Record<string, unknown>): Promise<Response> {
  const digest = body.accountRefDigest as string;
  const digestError = digestProblem("accountRefDigest", digest);
  if (digestError) return errorResponse(digestError, 400);
  const labelResult = readLabel(body.label);
  if ("problem" in labelResult) return errorResponse(labelResult.problem, 400);
  const fields = readMintFields(body);
  const fieldsProblem = mintFieldsProblem(fields);
  if (fieldsProblem) return errorResponse(fieldsProblem, 400);

  // Checked before minting so a bound account costs no key; bind_provider_account
  // still refuses one that races in after this.
  if (await activeBindingOf(supabase, digest)) {
    return failure("Provider account is already bound to a key", 409, ACCOUNT_ALREADY_BOUND);
  }

  const minted = await mintApiKey(deps, supabase, {
    userId: fields.userId!,
    organizationId: fields.organizationId,
    name: keyName(labelResult.label),
    requestId: fields.requestId,
    keyLimit: fields.keyLimit,
  }, LOG_PREFIX);
  if (!minted.ok) return minted.response;
  const key = minted.key;

  const bound = await bind(supabase, key.userId, key.keyId, digest, labelResult.label);
  if ("response" in bound) {
    await abandonMintedKey(deps, supabase, key, null);
    return bound.response;
  }

  let keyBinding: KeyBinding;
  try {
    keyBinding = await readKeyBindingPolicy(supabase, key.organizationId);
  } catch (err) {
    await abandonMintedKey(deps, supabase, key, bound.bindingId);
    throw err;
  }
  const kvFailure = await syncAccountsRecord(deps.fetch, key.kv, key.hash, keyBinding, [digest]);
  if (kvFailure !== null) {
    console.error(`${LOG_PREFIX}: accounts record for ${key.keyId} failed: ${kvFailure}`);
    await abandonMintedKey(deps, supabase, key, bound.bindingId);
    return errorResponse(ACCOUNTS_SYNC_FAILED, 503);
  }

  return jsonResponse({
    token: key.token,
    keyId: key.keyId,
    prefix: key.prefix,
    tier: key.tier,
    organizationId: key.organizationId,
    accountRefDigest: digest,
    keyBinding,
  }, 201);
}

async function share(deps: HandlerDeps, supabase: SupabaseClient, userId: string, body: Record<string, unknown>): Promise<Response> {
  const digest = body.accountRefDigest as string;
  const shareKeyOf = body.shareKeyOf as string;
  const digestError = digestProblem("accountRefDigest", digest) ?? digestProblem("shareKeyOf", shareKeyOf);
  if (digestError) return errorResponse(digestError, 400);
  const labelResult = readLabel(body.label);
  if ("problem" in labelResult) return errorResponse(labelResult.problem, 400);
  const kv = readKvConfig(deps.env);
  if (!kv) return errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500);

  const source = await activeBindingOf(supabase, shareKeyOf);
  if (!source || source.user_id !== userId) {
    return failure("shareKeyOf is not bound to a key of this user", 404, ACCOUNT_NOT_FOUND);
  }
  const keyBinding = await readKeyBindingPolicy(supabase, source.organization_id);
  if (keyBinding === KEY_BINDING_ONE_TO_ONE) {
    return failure("The organization binds one provider account per key", 409, KEY_ALREADY_BOUND);
  }
  if (await activeBindingOf(supabase, digest)) {
    return failure("Provider account is already bound to a key", 409, ACCOUNT_ALREADY_BOUND);
  }
  const key = await bindingKey(supabase, source.api_key_id);

  const bound = await bind(supabase, userId, source.api_key_id, digest, labelResult.label);
  if ("response" in bound) return bound.response;

  let kvFailure: string | null;
  try {
    const digests = await activeDigestsOfKey(supabase, source.api_key_id);
    kvFailure = await syncAccountsRecord(deps.fetch, kv, key.hash, keyBinding, digests);
  } catch (err) {
    kvFailure = errorMessage(err);
  }
  if (kvFailure !== null) {
    console.error(`${LOG_PREFIX}: accounts record for ${source.api_key_id} failed: ${kvFailure}`);
    const revokeError = await revokeBindingRow(supabase, bound.bindingId);
    if (revokeError) console.error(`${LOG_PREFIX}: revoking binding ${bound.bindingId} failed, revoke by hand: ${revokeError}`);
    return errorResponse(ACCOUNTS_SYNC_FAILED, 503);
  }

  return jsonResponse({
    keyId: source.api_key_id,
    prefix: key.prefix,
    tier: key.tier,
    organizationId: source.organization_id,
    accountRefDigest: digest,
    keyBinding,
  }, 201);
}

async function list(supabase: SupabaseClient, userId: string): Promise<Response> {
  const { data: rows, error } = await supabase
    .from("provider_accounts")
    .select(BINDING_COLUMNS)
    .eq("user_id", userId)
    .is("revoked_at", null)
    .order("created_at", { ascending: true });
  if (error) throw new DatabaseUnavailable(`listing bindings: ${error.message}`);
  const bindings = (rows ?? []) as BindingRow[];
  if (bindings.length === 0) return jsonResponse({ bindings: [] });

  const keyIds = [...new Set(bindings.map((row) => row.api_key_id))];
  const orgIds = [...new Set(bindings.map((row) => row.organization_id))];
  const { data: keys, error: keysError } = await supabase.from("api_keys").select("id, prefix").in("id", keyIds);
  if (keysError) throw new DatabaseUnavailable(`reading keys: ${keysError.message}`);
  const policies = new Map<string, KeyBinding>();
  for (const orgId of orgIds) policies.set(orgId, await readKeyBindingPolicy(supabase, orgId));
  const prefixes = new Map<string, string>((keys ?? []).map((row: { id: string; prefix: string }) => [row.id, row.prefix]));

  return jsonResponse({
    bindings: bindings.map((row) => ({
      accountRefDigest: row.account_ref_digest,
      keyId: row.api_key_id,
      prefix: prefixes.get(row.api_key_id) ?? null,
      organizationId: row.organization_id,
      label: row.label,
      keyBinding: policies.get(row.organization_id),
      createdAt: row.created_at,
    })),
  });
}

/**
 * Order is for retries: the accounts record changes first, then the row, so a failure
 * leaves the binding active and a repeat call redoes every step. Revoking the emptied key
 * comes last; if it fails the binding is already gone, and the response names the key
 * for api-keys-revoke.
 */
async function unbind(deps: HandlerDeps, supabase: SupabaseClient, userId: string, body: Record<string, unknown>): Promise<Response> {
  const digest = body.accountRefDigest as string;
  const digestError = digestProblem("accountRefDigest", digest);
  if (digestError) return errorResponse(digestError, 400);
  if (body.revokeKey !== undefined && typeof body.revokeKey !== "boolean") {
    return errorResponse("revokeKey must be a boolean", 400);
  }
  const revokeKey = body.revokeKey === true;
  const kv = readKvConfig(deps.env);
  if (!kv) return errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500);

  const binding = await activeBindingOf(supabase, digest);
  if (!binding || binding.user_id !== userId) {
    return failure("Provider account is not bound to a key of this user", 404, ACCOUNT_NOT_FOUND);
  }
  const keyId = binding.api_key_id;
  const key = await bindingKey(supabase, keyId);
  const remaining = (await activeDigestsOfKey(supabase, keyId)).filter((candidate) => candidate !== digest);
  const keyBinding = remaining.length > 0 ? await readKeyBindingPolicy(supabase, binding.organization_id) : KEY_BINDING_ONE_TO_ONE;

  const kvFailure = await syncAccountsRecord(deps.fetch, kv, key.hash, keyBinding, remaining);
  if (kvFailure !== null) {
    console.error(`${LOG_PREFIX}: accounts record for ${keyId} failed: ${kvFailure}`);
    return errorResponse(ACCOUNTS_SYNC_FAILED, 503);
  }
  const revokeError = await revokeBindingRow(supabase, binding.id);
  if (revokeError) throw new DatabaseUnavailable(`revoking binding ${binding.id}: ${revokeError}`);

  let keyRevoked = false;
  if (revokeKey && remaining.length === 0) {
    const keyError = await revokeKeyRow(supabase, keyId);
    const kvDeleteFailure = keyError ?? await withKvRetries(
      KV_DELETE_ATTEMPTS,
      () => deleteKvRecord(deps.fetch, kv, `${API_KEY_KV_PREFIX}${key.hash}`),
    );
    if (kvDeleteFailure !== null) {
      console.error(`${LOG_PREFIX}: revoking ${keyId} after unbinding failed: ${kvDeleteFailure}`);
      return jsonResponse({ error: "Provider account unbound, but its key could not be revoked; revoke keyId", keyId }, 500);
    }
    keyRevoked = true;
  }

  return jsonResponse({ unbound: true, accountRefDigest: digest, keyId, keyRevoked });
}

/**
 * Rotates the key bound to the digest. Under many-to-one every account on that key moves to
 * the new one, so the response lists them; the new token is returned once.
 */
async function rotate(deps: HandlerDeps, supabase: SupabaseClient, userId: string, body: Record<string, unknown>): Promise<Response> {
  const digest = body.accountRefDigest as string;
  const digestError = digestProblem("accountRefDigest", digest);
  if (digestError) return errorResponse(digestError, 400);

  const binding = await activeBindingOf(supabase, digest);
  if (!binding || binding.user_id !== userId) {
    return failure("Provider account is not bound to a key of this user", 404, ACCOUNT_NOT_FOUND);
  }
  const rotated = await rotateApiKey(deps, supabase, binding.api_key_id, userId);
  if (rotated.status !== 201) return rotated;
  return jsonResponse({ ...await rotated.json(), accountRefDigest: digest }, 201);
}

/**
 * Sets the org's policy, then rewrites the accounts record of every key in the org that carries a
 * binding, since ingest reads the policy from there. Repeating the call after a 503 redoes both.
 */
async function setPolicy(deps: HandlerDeps, supabase: SupabaseClient, userId: string, body: Record<string, unknown>): Promise<Response> {
  const organizationId = body.organizationId;
  const keyBinding = body.keyBinding;
  if (!organizationId || typeof organizationId !== "string") return errorResponse("organizationId is required", 400);
  if (typeof keyBinding !== "string" || !KEY_BINDINGS.includes(keyBinding)) {
    return errorResponse(`keyBinding must be one of ${KEY_BINDINGS.join(", ")}`, 400);
  }
  const kv = readKvConfig(deps.env);
  if (!kv) return errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500);

  const { error } = await supabase.rpc("set_key_binding_policy", {
    p_user_id: userId,
    p_organization_id: organizationId,
    p_policy: keyBinding,
  });
  if (error) {
    const message = String(error.message ?? "");
    if (message.includes(POLICY_FORBIDDEN)) return failure("Only an active owner or admin of the organization may change its policy", 403, POLICY_FORBIDDEN);
    if (message.includes(POLICY_KEY_SHARED)) return failure("A key in the organization carries several provider accounts; split it first", 409, POLICY_KEY_SHARED);
    throw new DatabaseUnavailable(`setting the policy of ${organizationId}: ${message}`);
  }

  const { data: rows, error: rowsError } = await supabase
    .from("provider_accounts")
    .select("api_key_id, account_ref_digest")
    .eq("organization_id", organizationId)
    .is("revoked_at", null);
  if (rowsError) throw new DatabaseUnavailable(`reading the bindings of ${organizationId}: ${rowsError.message}`);
  const digestsByKey = new Map<string, string[]>();
  for (const row of (rows ?? []) as Array<{ api_key_id: string; account_ref_digest: string }>) {
    digestsByKey.set(row.api_key_id, [...(digestsByKey.get(row.api_key_id) ?? []), row.account_ref_digest]);
  }
  for (const [keyId, digests] of digestsByKey) {
    const key = await bindingKey(supabase, keyId);
    const kvFailure = await syncAccountsRecord(deps.fetch, kv, key.hash, keyBinding as KeyBinding, digests);
    if (kvFailure !== null) {
      console.error(`${LOG_PREFIX}: accounts record for ${keyId} under the new policy failed: ${kvFailure}`);
      return errorResponse(ACCOUNTS_SYNC_FAILED, 503);
    }
  }
  return jsonResponse({ organizationId, keyBinding, keysSynced: digestsByKey.size });
}

/**
 * Takes the digest's key apart: the oldest binding stays on it, every other one gets a key minted
 * for it, and all move in one transaction (move_provider_accounts). A mint or the move failing
 * takes every minted key down again, so nothing changes. Once the move commits the tokens are
 * returned whatever happens to the accounts records. A key carrying one binding answers 200 with
 * nothing minted, so a retry after a lost answer is harmless, though the keys it minted are lost:
 * rotate each moved account to recover them.
 */
async function split(deps: HandlerDeps, supabase: SupabaseClient, userId: string, body: Record<string, unknown>): Promise<Response> {
  const digest = body.accountRefDigest as string;
  const digestError = digestProblem("accountRefDigest", digest);
  if (digestError) return errorResponse(digestError, 400);
  const fields = readMintFields({ ...body, requestId: undefined });
  if (fields.keyLimitInvalid) return errorResponse("keyLimit must be a non-negative integer", 400);
  const kv = readKvConfig(deps.env);
  if (!kv) return errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500);

  const binding = await activeBindingOf(supabase, digest);
  if (!binding || binding.user_id !== userId) {
    return failure("Provider account is not bound to a key of this user", 404, ACCOUNT_NOT_FOUND);
  }
  const { data: rows, error: rowsError } = await supabase
    .from("provider_accounts")
    .select(BINDING_COLUMNS)
    .eq("api_key_id", binding.api_key_id)
    .is("revoked_at", null)
    .order("created_at", { ascending: true });
  if (rowsError) throw new DatabaseUnavailable(`reading the bindings of ${binding.api_key_id}: ${rowsError.message}`);
  const [kept, ...others] = (rows ?? []) as BindingRow[];
  if (!kept) return failure("Provider account is not bound to a key of this user", 404, ACCOUNT_NOT_FOUND);
  const oldKey = await bindingKey(supabase, binding.api_key_id);
  if (others.length === 0) {
    return jsonResponse({ keyId: kept.api_key_id, prefix: oldKey.prefix, organizationId: kept.organization_id, accountRefDigest: kept.account_ref_digest, keys: [] });
  }

  const minted: Array<{ row: BindingRow; key: MintedKey }> = [];
  const abandonAll = async () => {
    for (const { key } of minted) await abandonMintedKey(deps, supabase, key, null);
  };
  for (const row of others) {
    const outcome = await mintApiKey(deps, supabase, {
      userId,
      organizationId: kept.organization_id,
      name: keyName(row.label),
      requestId: fields.keyLimit === null ? null : crypto.randomUUID(),
      keyLimit: fields.keyLimit,
    }, LOG_PREFIX);
    if (!outcome.ok) {
      await abandonAll();
      return outcome.response;
    }
    minted.push({ row, key: outcome.key });
  }

  const { error: moveError } = await supabase.rpc("move_provider_accounts", {
    p_user_id: userId,
    p_moves: minted.map(({ row, key }) => ({ accountRefDigest: row.account_ref_digest, apiKeyId: key.keyId })),
  });
  if (moveError) {
    console.error(`${LOG_PREFIX}: moving the bindings of ${kept.api_key_id} failed: ${moveError.message}`);
    // A move whose answer was lost may have committed, and revoking a minted key would then
    // revoke the binding just moved onto it. Abandon only once no minted key carries one.
    let moved: number;
    try {
      moved = (await Promise.all(minted.map(({ key }) => activeDigestsOfKey(supabase, key.keyId)))).flat().length;
    } catch (err) {
      console.error(`${LOG_PREFIX}: whether ${minted.map(({ key }) => key.keyId).join(", ")} carry bindings is unknown: ${errorMessage(err)}`);
      return errorResponse(SPLIT_MOVE_UNKNOWN, 503);
    }
    if (moved === 0) {
      await abandonAll();
      return errorResponse("Failed to move the bindings; nothing changed", 503);
    }
  }

  // The key was shared, so the org allowed many-to-one; that is the best guess if the read fails.
  const keyBinding = await readKeyBindingPolicy(supabase, kept.organization_id).catch((): KeyBinding => KEY_BINDING_MANY_TO_ONE);
  const syncFailures = [
    await syncAccountsRecord(deps.fetch, kv, oldKey.hash, keyBinding, [kept.account_ref_digest]),
    ...await Promise.all(minted.map(({ row, key }) => syncAccountsRecord(deps.fetch, kv, key.hash, keyBinding, [row.account_ref_digest]))),
  ].filter((kvFailure) => kvFailure !== null);
  if (syncFailures.length > 0) console.error(`${LOG_PREFIX}: accounts records after splitting ${kept.api_key_id}: ${syncFailures.join("; ")}`);

  return jsonResponse({
    keyId: kept.api_key_id,
    prefix: oldKey.prefix,
    organizationId: kept.organization_id,
    accountRefDigest: kept.account_ref_digest,
    keys: minted.map(({ row, key }) => ({ accountRefDigest: row.account_ref_digest, token: key.token, keyId: key.keyId, prefix: key.prefix, tier: key.tier })),
    ...(syncFailures.length > 0 ? { warning: SPLIT_ACCOUNTS_STALE } : {}),
  }, 201);
}

export function createProviderAccountsHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }

    const supabaseUrl = deps.env("SUPABASE_URL")!;
    const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY")!;
    // Trust boundary: verify_jwt = false in config.toml, so the function checks the caller.
    const refusal = await refuseUnlessServiceCaller(deps, req, supabaseUrl);
    if (refusal) return refusal;

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return errorResponse("Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object") return errorResponse("Invalid JSON body", 400);
    const action = body.action as Action;
    if (!ACTIONS.includes(action)) return errorResponse(`action must be one of ${ACTIONS.join(", ")}`, 400);
    const userId = body.userId;
    if (!userId || typeof userId !== "string") return errorResponse("userId is required", 400);

    const supabase = deps.createClient(supabaseUrl, serviceRoleKey, { global: { fetch: deps.fetch } });
    try {
      switch (action) {
        case "enrol":
          return await enrol(deps, supabase, body);
        case "share":
          return await share(deps, supabase, userId, body);
        case "list":
          return await list(supabase, userId);
        case "unbind":
          return await unbind(deps, supabase, userId, body);
        case "rotate":
          return await rotate(deps, supabase, userId, body);
        case "set_policy":
          return await setPolicy(deps, supabase, userId, body);
        case "split":
          return await split(deps, supabase, userId, body);
      }
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      console.error(`${LOG_PREFIX}: ${err.message}`);
      return errorResponse("Database error; retry", 503);
    }
  };
}

