import {
  ROUTES,
  HTTP_METHODS,
  HTTP_STATUS,
  ERROR_CODE,
  ERROR_DESCRIPTIONS,
  REASON_DESCRIPTIONS,
  SENDER_REASON,
  HEADER_NAMES,
  CONTENT_TYPES,
  CORS_ALLOW_METHODS,
  CORS_ALLOW_HEADERS,
  CORS_EXPOSE_HEADERS,
  PAGES_PREVIEW_HOST_SUFFIX,
  RECEIVER_PATHS,
  SERVICE_NAME,
  SendRequestSchema,
  type ErrorCode,
  type Env,
} from "./types.js";
import * as Sentry from "@sentry/cloudflare";
import { json } from "../../lib/http/responses.js";
import { auth0IssuerFor, auth0JwtKey, verifyJwt } from "../../lib/auth.js";
import { buildCors } from "../../lib/http/cors.js";
import { errorResponse, resolveOutboundSigningKey, getClientIp, type ErrorExtras } from "./utils.js";
import { signMessage } from "./crypto.js";
import { VERSION } from "./version.js";



/** CORS decision for this Worker: the shared allowlist plus Pages previews; an unlisted origin gets no Allow-Origin. */
function senderCors(origin: string | null, env: Env) {
  return buildCors(origin, {
    allowedOriginsJson: env.ALLOWED_ORIGINS_JSON,
    previewHostSuffix: PAGES_PREVIEW_HOST_SUFFIX,
    allowMethods: CORS_ALLOW_METHODS,
    allowHeaders: CORS_ALLOW_HEADERS,
    exposeHeaders: CORS_EXPOSE_HEADERS,
  });
}

// Key rotation deployment sequence (deploy receiver FIRST):
// 1. Add new key to receiver's SIGNING_KEYS (e.g. { v2: "new-secret" }) and deploy receiver
// 2. Add same key to sender's SIGNING_KEYS and set ACTIVE_KEY_ID="v2", then deploy sender
// 3. Once rotation is verified, remove the old key from both workers' SIGNING_KEYS
//
// If sender is deployed before receiver, the receiver gets an x-key-id it doesn't recognise and
// rejects it with 401 INVALID_SIGNATURE — from `auth.key_unresolved` in the receiver's audit log,
// which is the event that distinguishes a rejected key id from a genuine signature mismatch (the
// two 401s are byte-identical by design, so key ids cannot be enumerated by diffing responses).
//
// This sender never signs with a key the operator did not choose, and never signs keylessly:
// any ACTIVE_KEY_ID/SIGNING_KEYS configuration that does not resolve fails with a 500 instead of
// downgrading to SHARED_SECRET. See resolveOutboundSigningKey and BACKLOG.md CR29.
type LogLevel = "error" | "warning" | "info";

/**
 * Sentry event kinds that must fire at most once per isolate. `jwt_verification_unavailable`
 * is the canonical case: it fires on every request when `AUTH0_DOMAIN` or `AUTH0_AUDIENCE` is
 * unset, so a mis-bound dev Worker under traffic would flood the shared project quota (BD05).
 * Other 5xx kinds are intermittent by nature and are not suppressed.
 */
const SENTRY_ONCE_KINDS: ReadonlySet<string> = new Set([SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE]);
const sentOnceKinds = new Set<string>();

/** Test-only: forget which once-per-isolate Sentry events have been sent. */
export function _resetSentryOnce(): void {
  sentOnceKinds.clear();
}

/** Test-only: check whether a kind has already been sent in this isolate. */
export function _isSentryOnceSent(kind: string): boolean {
  return sentOnceKinds.has(kind);
}

/**
 * One JSON line for Workers Logs and the OTel export behind them: the copy of an event
 * that can be counted beside the request logs. Never the body, the JWT or the email.
 */
function logEvent(level: LogLevel, fields: Record<string, unknown>): void {
  const write = { error: console.error, warning: console.warn, info: console.log }[level];
  try {
    write(JSON.stringify({ ...fields, level }));
  } catch {
    // Telemetry must never change the answer.
  }
}

/**
 * Records one of the sender's own failures and returns its response. Every failure gets a
 * structured log line, `sender.<reason or code>`. Only the server's own faults (5xx) also go
 * to Sentry, one event per type. A 4xx is the caller's doing and anyone can produce them
 * without limit, so reporting them would let a loop burn the shared Sentry quota; the log
 * lines carry them for counting. Only the code, reason, status and field names are recorded;
 * never the body, the JWT or the email (see sentryOptions).
 *
 * Kinds listed in `SENTRY_ONCE_KINDS` are reported to Sentry at most once per isolate; they
 * still produce a log line on every call (BD05).
 *
 * The receiver's answers are not reported here: it raises its own event for each. A 404
 * is not reported either, for the same reason as the other 4xx.
 */
function reported(response: Response, code: string, extras: ErrorExtras = {}): Response {
  const kind = extras.reason ?? code.toLowerCase();
  const fields = extras.details?.fields;
  const level = response.status >= HTTP_STATUS.INTERNAL_SERVER_ERROR ? "error" : "warning";
  logEvent(level, { event: `sender.${kind}`, code, status: response.status, ...(Array.isArray(fields) && { fields }) });
  if (response.status < HTTP_STATUS.INTERNAL_SERVER_ERROR) return response;
  if (SENTRY_ONCE_KINDS.has(kind) && sentOnceKinds.has(kind)) return response;
  try {
    Sentry.captureMessage(`sender.${kind}`, {
      level,
      fingerprint: ["sender-failure", kind],
      tags: { failure: kind, code, status: String(response.status) },
      ...(Array.isArray(fields) && { extra: { fields } }),
    });
    if (SENTRY_ONCE_KINDS.has(kind)) sentOnceKinds.add(kind);
  } catch {
    // Telemetry must never change the answer.
  }
  return response;
}

/** `errorResponse`, reported to Sentry. */
function failure(error: string, code: string, status: number, extras: ErrorExtras = {}): Response {
  return reported(errorResponse(error, code, status, extras), code, extras);
}

/** The receiver's answer arrived but its body could not be read. */
class ReceiverResponseUnreadableError extends Error {}

async function forwardToReceiver(
  env: Env,
  payload: Record<string, unknown>,
  clientIp?: string,
): Promise<Response> {
  const key = resolveOutboundSigningKey(env);
  if (key.secret === null) {
    // The miss reason is logged by the resolver, not returned: a caller learns only that the
    // worker is misconfigured, never which key id the operator meant to use.
    return failure(
      "Signing key unavailable",
      ERROR_CODE.SIGNING_KEY_UNRESOLVED,
      HTTP_STATUS.INTERNAL_SERVER_ERROR,
      { reason: SENDER_REASON.SIGNING_KEY_UNRESOLVED },
    );
  }
  const { secret, keyId } = key;
  const ts = Date.now().toString();
  const bodyStr = JSON.stringify(payload);
  const signature = await signMessage(secret, `${ts}.${bodyStr}`);
  const headers: Record<string, string> = {
    [HEADER_NAMES.CONTENT_TYPE]: CONTENT_TYPES.JSON,
    [HEADER_NAMES.TIMESTAMP]: ts,
    [HEADER_NAMES.SIGNATURE]: signature,
  };
  // Unconditional: a resolved key always has an id, and the receiver rejects a request without
  // one (CR29 step 2). The old `if (keyId)` guard was the sender half of the keyless path.
  headers[HEADER_NAMES.KEY_ID] = keyId;
  // Service-binding subrequests don't inherit the client's CF-Connecting-IP;
  // forward it so the receiver's per-IP metrics see the real caller, not "unknown".
  if (clientIp) headers[HEADER_NAMES.X_FORWARDED_FOR] = clientIp;
  const receiverRes = await env.RECEIVER.fetch(`https://receiver${RECEIVER_PATHS.INBOX}`, {
    method: HTTP_METHODS.POST,
    headers,
    body: bodyStr,
  });
  let receiverBody: string;
  try {
    receiverBody = await receiverRes.text();
  } catch (err) {
    // The receiver has answered, so unlike an unreachable one it may have minted a key.
    logEvent("error", { event: "sender.receiver_body_unreadable", receiverStatus: receiverRes.status, error: err instanceof Error ? err.message : String(err) });
    throw new ReceiverResponseUnreadableError();
  }
  // This line is the record of what the sender signed after verifying the token:
  // each forward, the key it signed with and what the receiver answered. The receiver
  // raises the Sentry event for its own answer.
  logEvent("info", { event: "sender.forwarded", action: payload.action, keyId, receiverStatus: receiverRes.status });
  const contentType = receiverRes.headers.get(HEADER_NAMES.CONTENT_TYPE) ?? CONTENT_TYPES.JSON;
  const enrichedBody = enrichReceiverErrorBody(receiverRes.status, receiverBody, contentType);
  const responseHeaders: Record<string, string> = { [HEADER_NAMES.CONTENT_TYPE]: contentType };
  // A 429 tells the caller when to come back; dropping the header leaves a client with a
  // number only in the body, which a generic HTTP client never reads.
  const retryAfter = receiverRes.headers.get(HEADER_NAMES.RETRY_AFTER);
  if (retryAfter !== null) responseHeaders[HEADER_NAMES.RETRY_AFTER] = retryAfter;
  return new Response(enrichedBody, {
    status: receiverRes.status,
    headers: responseHeaders,
  });
}

/**
 * On non-2xx JSON responses from the receiver, attach an ERROR_DESCRIPTIONS entry when the
 * receiver's `code` matches a known value. Leaves the body untouched if parsing fails, the
 * status is 2xx, the code is absent/unknown, or a description is already present.
 */
function enrichReceiverErrorBody(status: number, body: string, contentType: string): string {
  if (status < HTTP_STATUS.BAD_REQUEST) return body;
  if (!contentType.includes("application/json")) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return body;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.code !== "string" || obj.description !== undefined) return body;
  // The reason is the narrower of the two, so its description wins when it has one.
  const byReason = typeof obj.reason === "string" && Object.hasOwn(REASON_DESCRIPTIONS, obj.reason)
    ? REASON_DESCRIPTIONS[obj.reason]
    : undefined;
  const description = byReason ?? ERROR_DESCRIPTIONS[obj.code as ErrorCode];
  if (!description) return body;
  obj.description = description;
  return JSON.stringify(obj);
}

async function handleSend(env: Env, req: Record<string, unknown>, clientIp?: string): Promise<Response> {
  if (!env.RECEIVER) {
    return failure("RECEIVER service binding not configured", ERROR_CODE.INTERNAL_ERROR, HTTP_STATUS.INTERNAL_SERVER_ERROR, { reason: SENDER_REASON.RECEIVER_BINDING_MISSING });
  }
  // No signing-credential pre-flight here on purpose. It used to check
  // `!env.SHARED_SECRET && !env.ACTIVE_KEY_ID`, which after CR29 step 2 is the wrong question
  // twice over: SHARED_SECRET is no longer read at all, and ACTIVE_KEY_ID being *present* says
  // nothing about whether it resolves. forwardToReceiver is the single authority — it fails
  // closed with SIGNING_KEY_UNRESOLVED, a code that names the actual fault, where this returned
  // a misleading "SHARED_SECRET not configured". Two 500s for one condition is worse than one.
  const parsed = SendRequestSchema.safeParse(req);
  if (!parsed.success) {
    const field = parsed.error.issues[0].path[0];
    // Every field that failed, not only the first; never a value.
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")).filter((path) => path !== ""))].sort();
    const extras = { reason: SENDER_REASON.REQUEST_FIELDS_INVALID, ...(fields.length > 0 && { details: { fields } }) };
    if (field === "action") {
      return failure("unknown action", ERROR_CODE.UNKNOWN_ACTION, HTTP_STATUS.BAD_REQUEST);
    }
    if (field === "jwt") {
      return failure("invalid or expired jwt", ERROR_CODE.INVALID_AUTH, HTTP_STATUS.UNAUTHORIZED);
    }
    const code = field === "email" ? ERROR_CODE.INVALID_EMAIL : ERROR_CODE.MISSING_FIELDS;
    return failure(`invalid ${String(field)}`, code, HTTP_STATUS.BAD_REQUEST, extras);
  }

  const data = parsed.data;

  // The token is verified here, against the tenant's key set, before anything is signed: the
  // HMAC below only proves a request passed through this Worker, so signing an unchecked
  // token would vouch for anything JWT-shaped. Fails closed, so a missing AUTH0_* var
  // refuses every request instead of skipping the check.
  const verified = await verifyJwt(data.jwt, auth0JwtKey({ auth0Domain: env.AUTH0_DOMAIN ?? "" }), {
    issuerUrl: [
      auth0IssuerFor(env.AUTH0_DOMAIN ?? ""),
      ...(env.AUTH0_CUSTOM_DOMAIN ? [auth0IssuerFor(env.AUTH0_CUSTOM_DOMAIN)] : []),
    ],
    audience: env.AUTH0_AUDIENCE,
    requireAudience: true,
  });
  if (!verified.ok) {
    if (verified.reason !== undefined) {
      return failure(
        "token verification unavailable",
        ERROR_CODE.INTERNAL_ERROR,
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { reason: SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE },
      );
    }
    return failure("invalid or expired jwt", ERROR_CODE.INVALID_AUTH, HTTP_STATUS.UNAUTHORIZED);
  }

  try {
    const outbound: Record<string, unknown> = {
      action: data.action,
      jwt: data.jwt,
      name: data.name,
      email: data.email,
      org_name: data.org_name,
      request_id: data.request_id,
    };
    return await forwardToReceiver(env, outbound, clientIp);
  } catch (err) {
    if (err instanceof ReceiverResponseUnreadableError) {
      return failure("receiver response unreadable", ERROR_CODE.INTERNAL_ERROR, HTTP_STATUS.BAD_GATEWAY, { reason: SENDER_REASON.RECEIVER_RESPONSE_UNREADABLE });
    }
    if (err instanceof TypeError) {
      return failure("receiver-worker unreachable", ERROR_CODE.INTERNAL_ERROR, HTTP_STATUS.BAD_GATEWAY, { reason: SENDER_REASON.RECEIVER_UNREACHABLE });
    }
    console.error("[send]", err instanceof Error ? err.message : err);
    return failure("send failed", ERROR_CODE.INTERNAL_ERROR, HTTP_STATUS.INTERNAL_SERVER_ERROR, { reason: SENDER_REASON.SEND_FAILED });
  }
}

// x-session-data is base64-wrapped to avoid WAF JWT pattern matching on the header value.
function extractJwt(request: Request, body: Record<string, unknown>): string | undefined {
  const sessionData = request.headers.get("x-session-data");
  if (sessionData) {
    try { return atob(sessionData); } catch { return sessionData; }
  }
  if (body.jwt) return body.jwt as string;
  const authHeader = request.headers.get(HEADER_NAMES.AUTHORIZATION);
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);
  return undefined;
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown> | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure("invalid json", ERROR_CODE.JSON_PARSE_ERROR, HTTP_STATUS.BAD_REQUEST);
  }
  // `null`, a number, a string or an array is valid JSON but not a request: assigning
  // `body.jwt` below would throw on null and the platform would answer a bare 500.
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return failure("invalid json", ERROR_CODE.JSON_PARSE_ERROR, HTTP_STATUS.BAD_REQUEST);
  }
  return body as Record<string, unknown>;
}

async function routeRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === HTTP_METHODS.GET && url.pathname === ROUTES.HEALTH) {
    return json({
      ok: true,
      service: SERVICE_NAME,
      version: VERSION,
      timestamp: new Date().toISOString(),
    });
  }

  if (request.method === HTTP_METHODS.POST && url.pathname === ROUTES.SEND) {
    const body = await parseJsonBody(request);
    if (body instanceof Response) return body;
    body.jwt = extractJwt(request, body);
    return handleSend(env, body, getClientIp(request));
  }

  return errorResponse("not found", ERROR_CODE.NOT_FOUND, HTTP_STATUS.NOT_FOUND);
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Attaches the request, body included: /send bodies carry a JWT and an email. */
const REQUEST_DATA_INTEGRATION = "RequestData";

/**
 * Errors only, with nothing from the request. Breadcrumbs are off too: the console lines
 * and the Supabase lookup URLs they would record contain the customer's email.
 */
const sentryOptions = (env: Env): Sentry.CloudflareOptions => ({
  dsn: env.SENTRY_DSN,
  maxBreadcrumbs: 0,
  integrations: (defaults) => defaults.filter((integration) => integration.name !== REQUEST_DATA_INTEGRATION),
});

export default Sentry.withSentry(sentryOptions, {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("origin");
    const cors = senderCors(origin, env);

    if (request.method === HTTP_METHODS.OPTIONS) {
      return new Response(null, { status: HTTP_STATUS.NO_CONTENT, headers: cors.headers });
    }

    if (origin !== null && !cors.allowed) {
      return withSecurityHeaders(failure("forbidden", ERROR_CODE.FORBIDDEN, HTTP_STATUS.FORBIDDEN));
    }

    const res = await routeRequest(request, env);

    if (cors.allowed) {
      const secured = withSecurityHeaders(res);
      const headers = new Headers(secured.headers);
      for (const [name, value] of Object.entries(cors.headers)) headers.set(name, value);
      return new Response(secured.body, { status: secured.status, statusText: secured.statusText, headers });
    }

    return withSecurityHeaders(res);
  },
} satisfies ExportedHandler<Env>);
