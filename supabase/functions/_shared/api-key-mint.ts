/**
 * Minting an API key: resolve the user's org and tier, insert the row, write its AUTH KV
 * record, and take the key back down if anything after the insert fails. Shared by
 * api-keys-create and provider-accounts (enrol), so both issue keys the same way.
 */
import { errorMessage, errorResponse, jsonResponse, type HandlerDeps, type SupabaseClient } from "./edge.ts";
import {
  API_KEY_KV_PREFIX,
  deleteKvRecord,
  type KvConfig,
  KV_PUT_ATTEMPTS,
  MISSING_CLOUDFLARE_CREDENTIALS,
  putKvRecord,
  readKvConfig,
  withKvRetries,
} from "./kv.ts";

const VALID_TIERS = new Set(["starter", "growth", "enterprise"]);
const DEFAULT_TIER = "starter";
export const DEFAULT_KEY_NAME = "Default";
export const MAX_NAME_LENGTH = 100;
const TOKEN_PREFIX = "obtk_";
const TOKEN_BYTES = 32;
const KEY_PREFIX_CHARS = 8;
const HEX_RADIX = 16;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// PostgREST's "JSON object requested, multiple (or no) rows returned": not found.
const NO_ROWS = "PGRST116";
// Raised by create_api_key_for_request when abandon_api_key_request claimed the id first.
const REQUEST_ABANDONED = "api_key_request_abandoned";
// Raised by create_api_key_for_request when the org already holds keyLimit keys (20261122010000).
const QUOTA_EXCEEDED = "api_key_quota_exceeded";
const QUOTA_EXCEEDED_CODE = "quota_exceeded";
// A failed membership query is an outage, not "no membership": answer 5xx so the
// receiver can retry rather than read it as a 403 (TS20).
const MEMBERSHIP_LOOKUP_FAILED = "Database error resolving membership.";
const KV_SYNC_FAILED = "API key could not be synced to the auth cache and was not issued; retry";

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(HEX_RADIX).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(new Uint8Array(hash));
}

function generateToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return `${TOKEN_PREFIX}${toHex(bytes)}`;
}

/** The body fields that steer a mint, as a caller sent them. */
export interface MintFields {
  userId: string | null;
  organizationId: string | null;
  // Optional per-attempt id (20261010000000_api_key_requests): with it, a caller that loses
  // the response can abandon the attempt and revoke exactly the key it created.
  requestId: string | null;
  // Optional per-org key limit the receiver decides (its QUOTA_LIMITS); enforced inside the
  // create transaction so concurrent creates cannot all pass a count taken before them.
  keyLimit: number | null;
  requestIdInvalid: boolean;
  keyLimitInvalid: boolean;
}

export function readMintFields(body: Record<string, unknown>): MintFields {
  const fields: MintFields = {
    userId: null,
    organizationId: null,
    requestId: null,
    keyLimit: null,
    requestIdInvalid: false,
    keyLimitInvalid: false,
  };
  if (body.organizationId && typeof body.organizationId === "string") {
    fields.organizationId = body.organizationId;
  }
  if (body.userId && typeof body.userId === "string") {
    fields.userId = body.userId;
  }
  if (body.keyLimit !== undefined) {
    if (Number.isInteger(body.keyLimit) && (body.keyLimit as number) >= 0) {
      fields.keyLimit = body.keyLimit as number;
    } else {
      fields.keyLimitInvalid = true;
    }
  }
  if (body.requestId !== undefined) {
    if (typeof body.requestId === "string" && UUID_PATTERN.test(body.requestId)) {
      fields.requestId = body.requestId;
    } else {
      fields.requestIdInvalid = true;
    }
  }
  return fields;
}

/** Why the fields cannot mint, as a 400 message, or null when they can. */
export function mintFieldsProblem(fields: MintFields): string | null {
  if (!fields.userId) return "userId is required";
  if (fields.requestIdInvalid) return "requestId must be a UUID";
  if (fields.keyLimitInvalid) return "keyLimit must be a non-negative integer";
  if (fields.keyLimit !== null && !fields.requestId) return "keyLimit requires a requestId";
  return null;
}

/** A name trimmed to MAX_NAME_LENGTH; whitespace-only falls back (TS21). */
export function keyName(raw: unknown): string {
  if (!raw || typeof raw !== "string") return DEFAULT_KEY_NAME;
  return raw.trim().slice(0, MAX_NAME_LENGTH) || DEFAULT_KEY_NAME;
}

export interface MintRequest {
  userId: string;
  organizationId: string | null;
  name: string;
  requestId: string | null;
  keyLimit: number | null;
}

export interface MintedKey {
  token: string;
  hash: string;
  keyId: string;
  prefix: string;
  tier: string;
  name: string;
  userId: string;
  organizationId: string;
  kv: KvConfig;
}

export type MintOutcome = { ok: true; key: MintedKey } | { ok: false; response: Response };

const refused = (response: Response): MintOutcome => ({ ok: false, response });

export async function mintApiKey(
  deps: HandlerDeps,
  supabase: SupabaseClient,
  request: MintRequest,
  logPrefix: string,
): Promise<MintOutcome> {
  const { name, requestId, keyLimit } = request;
  let organizationId = request.organizationId;

  const { data: user, error: userError } = await supabase
    .from("users")
    .select("id, default_organization_id")
    .eq("id", request.userId)
    .single();
  if (userError) {
    // Any error but "no rows" is a database / network failure — surface it as 5xx so
    // the receiver can distinguish an outage from a bad userId and retry.
    if (userError.code === NO_ROWS) return refused(errorResponse("User not found.", 404));
    return refused(errorResponse("Database error resolving user.", 503));
  }
  const userId: string = user.id;

  // Resolve organization. A caller-supplied organizationId is honoured only if
  // the user holds an ACTIVE membership in it; otherwise it would let a caller
  // mint keys into an org the user does not belong to.
  if (organizationId) {
    const { data: membership, error: membershipError } = await supabase
      .from("organization_memberships")
      .select("organization_id")
      .eq("user_id", userId)
      .eq("organization_id", organizationId)
      .eq("status", "active")
      .limit(1)
      .maybeSingle();
    if (membershipError) return refused(errorResponse(MEMBERSHIP_LOOKUP_FAILED, 503));
    if (!membership) {
      return refused(errorResponse("User is not an active member of that organization.", 403));
    }
  } else {
    // Prefer users.default_organization_id (mirrors custom_access_token_hook and
    // the gateway's supabaseFindOrgIdByEmail), then fall back to the oldest active
    // membership — deterministic for multi-org users (TS21).
    const defaultOrgId: string | null = user.default_organization_id ?? null;
    if (defaultOrgId) {
      const { data: defaultMembership, error: defaultMembershipError } = await supabase
        .from("organization_memberships")
        .select("organization_id")
        .eq("user_id", userId)
        .eq("organization_id", defaultOrgId)
        .eq("status", "active")
        .limit(1)
        .maybeSingle();
      if (defaultMembershipError) return refused(errorResponse(MEMBERSHIP_LOOKUP_FAILED, 503));
      if (defaultMembership) organizationId = defaultOrgId;
    }
    if (!organizationId) {
      const { data: membership, error: membershipError } = await supabase
        .from("organization_memberships")
        .select("organization_id")
        .eq("user_id", userId)
        .eq("status", "active")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (membershipError) return refused(errorResponse(MEMBERSHIP_LOOKUP_FAILED, 503));
      organizationId = membership?.organization_id ?? null;
    }
  }
  if (!organizationId) {
    return refused(errorResponse("User has no organization. Contact support.", 403));
  }

  // The org's current_plan is authoritative (the Stripe webhook is its writer); starter if
  // the org row is missing or the plan is not a known tier. A query error is an outage,
  // answered 5xx rather than minting a permanent starter-tier key (TS20). The comparison is
  // case-insensitive: stripe-webhook writes current_plan as-is (TS21).
  const { data: org, error: orgError } = await supabase
    .from("organizations")
    .select("current_plan")
    .eq("id", organizationId)
    .maybeSingle();
  if (orgError) return refused(errorResponse("Database error resolving plan.", 503));
  const candidate = (org?.current_plan ?? DEFAULT_TIER).toLowerCase();
  const tier: string = VALID_TIERS.has(candidate) ? candidate : DEFAULT_TIER;

  const kv = readKvConfig(deps.env);
  if (!kv) return refused(errorResponse(MISSING_CLOUDFLARE_CREDENTIALS, 500));

  const token = generateToken();
  const hash = await sha256Hex(token);
  const prefix = token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + KEY_PREFIX_CHARS);

  // With a requestId the insert goes through create_api_key_for_request, which claims the
  // id in the same transaction and fails if the caller abandoned it.
  let keyId: string;
  if (requestId) {
    const { data: createdId, error: rpcError } = await supabase.rpc("create_api_key_for_request", {
      p_request_id: requestId,
      p_user_id: userId,
      p_organization_id: organizationId,
      p_prefix: prefix,
      p_hash: hash,
      p_name: name,
      p_tier: tier,
      ...(keyLimit !== null ? { p_key_limit: keyLimit } : {}),
    });
    if (rpcError) {
      const rpcMessage = String(rpcError.message ?? "");
      if (rpcMessage.includes(REQUEST_ABANDONED)) return refused(errorResponse("request abandoned", 409));
      if (rpcMessage.includes(QUOTA_EXCEEDED)) {
        return refused(jsonResponse({ error: "API key quota exceeded", code: QUOTA_EXCEEDED_CODE }, 409));
      }
      return refused(errorResponse(`Failed to create API key: ${rpcError.message}`, 500));
    }
    keyId = createdId as string;
  } else {
    const { data: apiKey, error: keyError } = await supabase
      .from("api_keys")
      .insert({ user_id: userId, organization_id: organizationId, prefix, hash, name, tier, status: "active" })
      .select("id")
      .single();
    if (keyError) return refused(errorResponse(`Failed to create API key: ${keyError.message}`, 500));
    keyId = apiKey.id;
  }

  const kvKey = `${API_KEY_KV_PREFIX}${hash}`;
  const kvValue = JSON.stringify({
    tier,
    status: "active",
    userId,
    keyId,
    prefix,
    // obtool-ingest resolves the telemetry keyspace (org/<orgId>/...) from this field and
    // obtool-api scopes every read to it; both hard-reject a record without it.
    organizationId,
  });
  // The row already exists, so a KV failure must not hand back a token ingest would refuse
  // (no KV record means 401) while the row holds a quota slot. A transient failure gets
  // one more attempt; after that the row is revoked and the caller told to retry, and a
  // requestId caller also abandons and revokes on the 503, so a failed revoke here is covered.
  const kvFailure = await withKvRetries(KV_PUT_ATTEMPTS, () => putKvRecord(deps.fetch, kv, kvKey, kvValue));
  if (kvFailure !== null) {
    console.error(`${logPrefix}: KV sync failed for ${keyId}: ${kvFailure}`);
    const revokeError = await revokeKeyRow(supabase, keyId);
    if (revokeError) {
      console.error(`${logPrefix}: revoking ${keyId} after the KV failure failed, revoke by hand: ${revokeError}`);
    }
    return refused(errorResponse(KV_SYNC_FAILED, 503));
  }

  // api-keys-revoke deletes the KV record after marking the row revoked. If that ran
  // between the insert and the PUT above (the caller abandoned the attempt), the PUT just
  // brought the credential back, so re-read the row and take it down again.
  const { data: current, error: recheckError } = await supabase
    .from("api_keys")
    .select("status")
    .eq("id", keyId)
    .maybeSingle();
  if (recheckError) {
    console.error(`${logPrefix}: status re-check failed for ${keyId}: ${recheckError.message}`);
    // A requestId caller abandons and revokes on any non-201, so an unknown status is
    // handed back as retryable. A direct caller has no such cleanup: give it the token
    // rather than orphan a key that is probably live.
    if (requestId) return refused(errorResponse("key status unconfirmed; retry", 503));
  } else if (current?.status === "revoked") {
    const deleteFailure = await deleteKvRecord(deps.fetch, kv, kvKey);
    if (deleteFailure !== null) {
      console.error(`${logPrefix}: KV delete for revoked key ${keyId} failed: ${deleteFailure}`);
    }
    return refused(errorResponse("key revoked during creation", 409));
  }

  return { ok: true, key: { token, hash, keyId, prefix, tier, name, userId, organizationId, kv } };
}

/** Mark a key row revoked; returns why it failed, or null. */
export async function revokeKeyRow(supabase: SupabaseClient, keyId: string): Promise<string | null> {
  const { error } = await supabase
    .from("api_keys")
    .update({ status: "revoked", revoked_at: new Date().toISOString() })
    .eq("id", keyId);
  return error ? errorMessage(error.message ?? error) : null;
}
