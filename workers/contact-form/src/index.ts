/**
 * Integrity Studio Contact Form Worker
 *
 * Receives contact form submissions and sends emails via Resend API.
 * Includes rate limiting, validation, and CORS handling.
 */

import { Resend } from 'resend';
import { hmacSign, arrayBufferToBase64Url, secretsEqual } from '../../lib/crypto';
import {
  CSRF_TOKEN_MAX_AGE_MS,
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_WINDOW_SECONDS,
  IDEMPOTENCY_TTL_SECONDS,
  IN_MEMORY_CLEANUP_THRESHOLD,
  KV_CIRCUIT_BREAKER_THRESHOLD,
  KV_CIRCUIT_RESET_COOLDOWN_MS,
  KV_CIRCUIT_RESET_JITTER_MS,
  MAX_IN_MEMORY_ENTRIES,
  MAX_REQUEST_BODY_BYTES,
  RESEND_API_TIMEOUT_MS,
} from '../../constants';
import { MIN_KV_TTL_SECONDS } from '../../lib/constants';
import { buildCors } from '../../lib/http/cors';
import { HTTP_STATUS, RETRY_AFTER_HEADER } from '../../lib/http/status';
import { validateContactForm, type ContactFormData } from './schemas';

interface Env {
  RESEND_API_KEY: string;
  RECIPIENT_EMAIL: string;
  SENDER_EMAIL: string;
  RATE_LIMIT_KV?: KVNamespace;
  RATE_LIMIT_MAX?: string;
  RATE_LIMIT_WINDOW_SECONDS?: string;
  CSRF_SECRET?: string;
  ENVIRONMENT?: string; // 'production' | 'staging' | 'development'
  ALLOWED_ORIGINS_JSON?: string; // JSON array of allowed CORS origins; overrides prod defaults (set in dev Doppler to allow localhost)
}

interface RateLimitData {
  count: number;
  resetAt: number;
}

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  error?: string;
  degraded?: boolean;
}

// In-memory rate limit store (fallback when KV unavailable).
// Uses Worker global scope - persists across requests within an isolate.
const inMemoryRateLimit = new Map<string, RateLimitData>();

// Circuit breaker: track consecutive KV failures
let kvFailureCount = 0;
let kvCircuitResetAt = 0;

/** True while the KV circuit breaker is open: callers then skip KV altogether. */
function kvCircuitOpen(now: number = Date.now()): boolean {
  return kvFailureCount >= KV_CIRCUIT_BREAKER_THRESHOLD && now < kvCircuitResetAt;
}

/**
 * In-memory rate limiting fallback.
 * Less precise than KV (per-isolate, not global) but prevents abuse.
 */
function checkInMemoryRateLimit(
  ip: string,
  maxRequests: number,
  windowSeconds: number
): RateLimitResult {
  const now = Date.now();
  const stored = inMemoryRateLimit.get(ip);

  let data: RateLimitData;
  if (!stored || stored.resetAt < now) {
    data = { count: 1, resetAt: now + windowSeconds * 1000 };
  } else {
    data = { count: stored.count + 1, resetAt: stored.resetAt };
  }

  inMemoryRateLimit.set(ip, data);

  // Cleanup: remove expired entries when map grows large
  if (inMemoryRateLimit.size > IN_MEMORY_CLEANUP_THRESHOLD) {
    for (const [key, val] of inMemoryRateLimit) {
      if (val.resetAt < now) {
        inMemoryRateLimit.delete(key);
      }
    }
  }

  // Hard cap: evict oldest entries if still over limit (prevent OOM)
  if (inMemoryRateLimit.size > MAX_IN_MEMORY_ENTRIES) {
    const excess = inMemoryRateLimit.size - MAX_IN_MEMORY_ENTRIES;
    let evicted = 0;
    for (const key of inMemoryRateLimit.keys()) {
      if (evicted >= excess) break;
      inMemoryRateLimit.delete(key);
      evicted++;
    }
  }

  return {
    allowed: data.count <= maxRequests,
    remaining: Math.max(0, maxRequests - data.count),
    resetAt: data.resetAt,
  };
}

/**
 * Count one KV failure toward the circuit breaker, and log it. The breaker opens after
 * KV_CIRCUIT_BREAKER_THRESHOLD consecutive failures, for a jittered cooldown.
 */
function recordKvFailure(env: Env, ip: string, error: unknown, now: number): void {
  kvFailureCount++;
  // Jittered cooldown: avoid thundering herd on recovery
  const jitter = Math.floor(Math.random() * KV_CIRCUIT_RESET_JITTER_MS);
  kvCircuitResetAt = now + KV_CIRCUIT_RESET_COOLDOWN_MS + jitter;

  console.error(JSON.stringify({
    level: 'error',
    event: 'rate_limit_kv_error',
    environment: env.ENVIRONMENT || 'unknown',
    ip,
    error: String(error),
    kvFailureCount,
    circuitOpen: kvFailureCount >= KV_CIRCUIT_BREAKER_THRESHOLD,
    timestamp: new Date().toISOString(),
    message: 'Rate limit KV error - using in-memory fallback',
  }));
}

/**
 * Check and update rate limit for an IP address.
 *
 * Uses KV when available, falls back to in-memory rate limiting.
 * Circuit breaker trips after KV_CIRCUIT_BREAKER_THRESHOLD consecutive KV failures.
 *
 * The verdict comes from the KV read. The write of the new count goes to `waitUntil` when one
 * is given, so it finishes after the response rather than before it; without one it is awaited.
 * A failed write counts toward the breaker but does not change this request's verdict.
 */
async function checkRateLimit(
  ip: string,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<RateLimitResult> {
  const maxRequests = parseInt(env.RATE_LIMIT_MAX || '') || DEFAULT_RATE_LIMIT_MAX;
  const windowSeconds = parseInt(env.RATE_LIMIT_WINDOW_SECONDS || '') || DEFAULT_RATE_LIMIT_WINDOW_SECONDS;
  const now = Date.now();

  // Always enforce in-memory rate limit first (per-isolate consistency).
  // This bounds the consistency window regardless of KV availability.
  const inMemoryResult = checkInMemoryRateLimit(ip, maxRequests, windowSeconds);
  if (!inMemoryResult.allowed) {
    // Denial is accurate (in-memory) — not degraded
    return inMemoryResult;
  }

  // If KV is not configured, in-memory is the sole mechanism — mark degraded
  if (!env.RATE_LIMIT_KV) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'rate_limit_kv_unavailable',
      environment: env.ENVIRONMENT || 'unknown',
      ip,
      timestamp: new Date().toISOString(),
      message: 'Rate limit KV not configured - using in-memory fallback',
    }));
    return { ...inMemoryResult, degraded: true };
  }

  // Circuit breaker: skip KV if too many recent failures — in-memory is sole mechanism
  if (kvCircuitOpen(now)) {
    return { ...inMemoryResult, degraded: true };
  }

  // Reset circuit breaker after cooldown
  if (now >= kvCircuitResetAt) {
    kvFailureCount = 0;
  }

  const key = `rate_limit:${ip}`;

  let stored: RateLimitData | null;
  try {
    stored = await env.RATE_LIMIT_KV.get(key, 'json') as RateLimitData | null;
  } catch (error) {
    recordKvFailure(env, ip, error, now);
    // KV errored — in-memory already allowed, but it's now the sole mechanism
    return { ...inMemoryResult, degraded: true };
  }
  // KV answered - reset failure count
  kvFailureCount = 0;

  const data: RateLimitData = !stored || stored.resetAt < now
    ? { count: 1, resetAt: now + windowSeconds * 1000 }
    : { count: stored.count + 1, resetAt: stored.resetAt };

  const ttl = Math.ceil((data.resetAt - now) / 1000);
  const write = env.RATE_LIMIT_KV
    .put(key, JSON.stringify(data), { expirationTtl: Math.max(ttl, MIN_KV_TTL_SECONDS) })
    .catch((error: unknown) => recordKvFailure(env, ip, error, Date.now()));
  if (waitUntil) waitUntil(write);
  else await write;

  // Both in-memory and KV must allow; KV is the authoritative cross-DC count
  return {
    allowed: data.count <= maxRequests,
    remaining: Math.max(0, maxRequests - data.count),
    resetAt: data.resetAt,
  };
}

/**
 * Get client IP from request headers (Cloudflare provides CF-Connecting-IP).
 */
function getClientIP(request: Request): string {
  return request.headers.get('CF-Connecting-IP') ||
         request.headers.get('X-Forwarded-For')?.split(',')[0].trim() ||
         'unknown';
}

/** KV key prefix marking a CSRF token as spent; the suffix is the token's signature. */
const CSRF_USED_KEY_PREFIX = 'csrf-used:';

type CsrfCheck = { error: string } | { error: null; id: string; issuedAt: number };

/**
 * Validate a CSRF token using HMAC-SHA256.
 * Token format: `{timestamp}.{nonce}.{signature}`, signed over `{timestamp}.{nonce}`.
 * The pre-nonce form `{timestamp}.{signature}` is still accepted until the last one
 * minted before the change expires (CSRF_TOKEN_MAX_AGE_MS); it is single-use too.
 * On success returns the signature as the token's id, which the caller marks spent.
 */
async function validateCsrfToken(
  token: string | null,
  secret: string
): Promise<CsrfCheck> {
  if (!token) {
    return { error: 'Missing CSRF token' };
  }

  const parts = token.split('.');
  if (parts.length !== 2 && parts.length !== 3) {
    return { error: 'Invalid CSRF token format' };
  }

  const timestampStr = parts[0];
  const signature = parts[parts.length - 1];
  const signed = parts.slice(0, -1).join('.');
  const timestamp = parseInt(timestampStr, 10);

  if (isNaN(timestamp)) {
    return { error: 'Invalid CSRF token timestamp' };
  }

  // Check token age
  const now = Date.now();
  if (now - timestamp > CSRF_TOKEN_MAX_AGE_MS) {
    return { error: 'CSRF token expired' };
  }

  const signatureBytes = await hmacSign(secret, signed);
  const expectedSignature = arrayBufferToBase64Url(signatureBytes);

  // Constant-time, and unlike a length check first, it does not reveal the length either.
  if (!(await secretsEqual(expectedSignature, signature))) {
    return { error: 'Invalid CSRF token' };
  }

  return { error: null, id: signature, issuedAt: timestamp };
}

/** Seconds until a token issued at `issuedAt` expires, floored at KV's minimum TTL. */
function csrfUsedTtlSeconds(issuedAt: number): number {
  return Math.max(MIN_KV_TTL_SECONDS, Math.ceil((issuedAt + CSRF_TOKEN_MAX_AGE_MS - Date.now()) / 1000));
}


const CORS_ALLOW_HEADERS = 'Content-Type, X-CSRF-Token, X-Idempotency-Key, X-Request-ID';

/**
 * Get CORS headers for a request.
 * Returns null if the origin is not allowed (for non-preflight requests).
 */
function getCorsHeaders(request: Request, env: Env): Record<string, string> | null {
  const origin = request.headers.get('Origin') || '';
  // Credentials only for an allowed origin; a preflight from any other origin is answered
  // with the first allowed origin, never its own (shared helper, CR46).
  const { allowed, headers } = buildCors(origin, {
    allowedOriginsJson: env.ALLOWED_ORIGINS_JSON,
    allowHeaders: CORS_ALLOW_HEADERS,
    allowCredentials: true,
    exposeHeaders: RETRY_AFTER_HEADER,
    disallowedOriginHeader: 'first-allowed',
  });

  // For non-preflight requests from disallowed origins, return null to signal rejection
  if (!allowed && request.method !== 'OPTIONS') {
    console.warn(JSON.stringify({
      level: 'warn',
      event: 'cors_violation',
      origin,
      method: request.method,
      timestamp: new Date().toISOString(),
      message: 'Request from unauthorized origin',
    }));
    return null;
  }

  return headers;
}


/**
 * Generate a signed CSRF token.
 * Token format: {timestamp}.{nonce}.{signature}. The nonce keeps two tokens minted in
 * the same millisecond distinct, since each is spent on its first successful use.
 */
async function generateCsrfToken(secret: string): Promise<string> {
  const timestamp = Date.now().toString();
  const nonce = arrayBufferToBase64Url(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const signatureBytes = await hmacSign(secret, `${timestamp}.${nonce}`);
  const signature = arrayBufferToBase64Url(signatureBytes);

  return `${timestamp}.${nonce}.${signature}`;
}

/** Reset in-memory rate limit state (for testing only). */
export function _resetRateLimitState(): void {
  inMemoryRateLimit.clear();
  kvFailureCount = 0;
  kvCircuitResetAt = 0;
}

export default {
  /**
   * Outermost guard. `handleRequest` covers the request body in its own
   * try/catch, but everything before that — CORS resolution, CSRF generation
   * and validation, rate limiting — ran unguarded, and so did the Response
   * construction inside that catch. Anything thrown there escaped the handler
   * and became a Cloudflare 1101: no CORS headers, so a browser reports it as a
   * CORS failure rather than a server error, and no log line, so it cannot be
   * diagnosed after the fact.
   *
   * Production threw 3 of these on 2026-07-30 (~9% of that day's requests) and
   * they are unexplained precisely because nothing recorded them — see
   * docs/observability-signals.md. This does not identify that throw; it makes
   * the failure mode survivable and the next occurrence diagnosable.
   */
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const requestId = request.headers.get('X-Request-ID') || crypto.randomUUID();
    try {
      return await handleRequest(request, env, requestId, ctx);
    } catch (err) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'worker_uncaught_exception',
        requestId,
        error: String(err),
        stack: err instanceof Error ? err.stack : undefined,
        method: request.method,
        // The origin is the one request attribute most likely to explain a
        // throw in the prologue, and it is not secret.
        origin: request.headers.get('Origin'),
        timestamp: new Date().toISOString(),
        message: 'Uncaught exception escaped the request handler',
      }));

      // Rebuild CORS headers independently: the throw may have come from the
      // code that produced them, so they cannot be reused here.
      let corsHeaders: Record<string, string> = {};
      try {
        corsHeaders = getCorsHeaders(request, env) ?? {};
      } catch {
        // Fall through with no CORS headers rather than throwing again.
      }

      return new Response(
        JSON.stringify({ error: 'An unexpected error occurred. Please try again.' }),
        {
          status: HTTP_STATUS.INTERNAL_SERVER_ERROR,
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'X-Request-ID': requestId },
        }
      );
    }
  },
};

async function handleRequest(request: Request, env: Env, requestId: string, ctx?: ExecutionContext): Promise<Response> {
  {

    // Handle CORS preflight (always allowed to respond)
    if (request.method === 'OPTIONS') {
      const corsHeaders = getCorsHeaders(request, env)!;
      return new Response(null, { headers: { ...corsHeaders, 'X-Request-ID': requestId } });
    }

    // Reject requests from unauthorized origins
    const corsHeaders = getCorsHeaders(request, env);
    if (!corsHeaders) {
      return new Response(
        JSON.stringify({ error: 'Forbidden: unauthorized origin' }),
        { status: HTTP_STATUS.FORBIDDEN, headers: { 'Content-Type': 'application/json', 'X-Request-ID': requestId } }
      );
    }

    // Common response headers include request ID for tracing
    const responseHeaders = { ...corsHeaders, 'Content-Type': 'application/json', 'X-Request-ID': requestId };

    // Handle CSRF token request
    if (request.method === 'GET') {
      if (!env.CSRF_SECRET) {
        console.error(JSON.stringify({
          level: 'error',
          event: 'csrf_secret_missing',
          requestId,
          timestamp: new Date().toISOString(),
          message: 'CSRF_SECRET not configured',
        }));
        return new Response(
          JSON.stringify({ error: 'Service temporarily unavailable' }),
          { status: HTTP_STATUS.SERVICE_UNAVAILABLE, headers: responseHeaders }
        );
      }

      const token = await generateCsrfToken(env.CSRF_SECRET);
      return new Response(
        JSON.stringify({ csrfToken: token }),
        { status: HTTP_STATUS.OK, headers: { ...responseHeaders, 'Cache-Control': 'no-store' } }
      );
    }

    // Only accept POST requests for form submission
    if (request.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'Method not allowed' }),
        { status: HTTP_STATUS.METHOD_NOT_ALLOWED, headers: responseHeaders }
      );
    }

    // Check rate limit
    const clientIP = getClientIP(request);
    const rateLimit = await checkRateLimit(clientIP, env, ctx ? (p) => ctx.waitUntil(p) : undefined);

    // Log if operating in degraded mode (for monitoring dashboards)
    if (rateLimit.degraded) {
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'rate_limit_degraded_request',
        requestId,
        ip: clientIP,
        timestamp: new Date().toISOString(),
        message: 'Request processed in degraded rate limiting mode',
      }));
    }

    if (!rateLimit.allowed) {
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'rate_limit_rejected',
        requestId,
        ip: clientIP,
        remaining: rateLimit.remaining,
        resetAt: rateLimit.resetAt,
        degraded: rateLimit.degraded ?? false,
        timestamp: new Date().toISOString(),
      }));
      return new Response(
        JSON.stringify({
          error: 'Too many requests. Please try again later.',
          retryAfter: Math.ceil((rateLimit.resetAt - Date.now()) / 1000),
        }),
        {
          status: HTTP_STATUS.TOO_MANY_REQUESTS,
          headers: {
            ...responseHeaders,
            [RETRY_AFTER_HEADER]: String(Math.ceil((rateLimit.resetAt - Date.now()) / 1000)),
            'X-RateLimit-Limit': String(parseInt(env.RATE_LIMIT_MAX || '') || DEFAULT_RATE_LIMIT_MAX),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': String(Math.ceil(rateLimit.resetAt / 1000)),
          },
        }
      );
    }

    // Validate CSRF token. Fail closed: if CSRF_SECRET is not configured,
    // reject the request rather than silently bypassing the check.
    if (!env.CSRF_SECRET) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'csrf_secret_missing_on_post',
        requestId,
        timestamp: new Date().toISOString(),
        message: 'CSRF_SECRET not configured — rejecting POST to avoid fail-open',
      }));
      return new Response(
        JSON.stringify({ error: 'Service temporarily unavailable' }),
        { status: HTTP_STATUS.SERVICE_UNAVAILABLE, headers: responseHeaders }
      );
    }
    const csrfToken = request.headers.get('X-CSRF-Token');
    const csrf = await validateCsrfToken(csrfToken, env.CSRF_SECRET);
    if (csrf.error !== null) {
      const csrfError = csrf.error;
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'csrf_validation_failed',
        requestId,
        ip: clientIP,
        error: csrfError,
        timestamp: new Date().toISOString(),
      }));
      return new Response(
        JSON.stringify({ error: csrfError }),
        { status: HTTP_STATUS.FORBIDDEN, headers: responseHeaders }
      );
    }

    // Check idempotency key for duplicate submission prevention
    const idempotencyKey = request.headers.get('X-Idempotency-Key');
    if (idempotencyKey && env.RATE_LIMIT_KV) {
      const idempKey = `idempotency:${idempotencyKey}`;
      try {
        const existing = await env.RATE_LIMIT_KV.get(idempKey);
        if (existing) {
          console.info(JSON.stringify({
            level: 'info',
            event: 'idempotency_cache_hit',
            requestId,
            idempotencyKey,
            timestamp: new Date().toISOString(),
          }));
          return new Response(
            existing,
            { status: HTTP_STATUS.OK, headers: responseHeaders }
          );
        }
      } catch {
        // KV error - proceed without deduplication
      }
    }

    // A CSRF token is spent by its first successful submission (marked below). Checked
    // after the idempotency hit, so a client retrying a sent form gets the cached answer.
    // A 403 makes the client fetch a fresh token. KV unavailable or its circuit open:
    // proceed, logged.
    if (env.RATE_LIMIT_KV && kvCircuitOpen()) {
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'csrf_replay_check_unavailable',
        requestId,
        reason: 'kv_circuit_open',
        timestamp: new Date().toISOString(),
      }));
    } else if (env.RATE_LIMIT_KV) {
      let spent = false;
      try {
        spent = (await env.RATE_LIMIT_KV.get(`${CSRF_USED_KEY_PREFIX}${csrf.id}`)) !== null;
      } catch {
        console.warn(JSON.stringify({
          level: 'warn',
          event: 'csrf_replay_check_unavailable',
          requestId,
          timestamp: new Date().toISOString(),
        }));
      }
      if (spent) {
        console.warn(JSON.stringify({
          level: 'warn',
          event: 'csrf_token_replayed',
          requestId,
          ip: clientIP,
          timestamp: new Date().toISOString(),
        }));
        return new Response(
          JSON.stringify({ error: 'CSRF token already used' }),
          { status: HTTP_STATUS.FORBIDDEN, headers: responseHeaders }
        );
      }
    }

    // Check request body size before parsing
    const contentLength = parseInt(request.headers.get('Content-Length') || '0', 10);
    if (contentLength > MAX_REQUEST_BODY_BYTES) {
      return new Response(
        JSON.stringify({ error: 'Request body too large' }),
        { status: HTTP_STATUS.PAYLOAD_TOO_LARGE, headers: responseHeaders }
      );
    }

    try {
      // Parse request body
      const data: ContactFormData = await request.json();

      // Validate form data using Zod schema
      const validationError = validateContactForm(data);
      if (validationError) {
        return new Response(
          JSON.stringify({ error: validationError }),
          { status: HTTP_STATUS.BAD_REQUEST, headers: responseHeaders }
        );
      }

      // Initialize Resend client
      const resend = new Resend(env.RESEND_API_KEY);

      // Strip CR/LF from values interpolated into email headers to prevent CRLF injection.
      const sanitizeHeader = (val: string): string => val.replace(/[\r\n]/g, '');

      // Send email via Resend with timeout protection
      let emailResult;
      let error;
      try {
        const result = await withTimeout(
          resend.emails.send({
            from: `Integrity Studio Contact <${env.SENDER_EMAIL}>`,
            to: [env.RECIPIENT_EMAIL],
            replyTo: data.email,
            subject: `New Contact Form: ${sanitizeHeader(data.name)}${data.organization ? ` (${sanitizeHeader(data.organization)})` : ''}`,
            html: `
              <h2>New Contact Form Submission</h2>
              <p><strong>Name:</strong> ${escapeHtml(data.name)}</p>
              <p><strong>Email:</strong> <a href="mailto:${encodeURIComponent(data.email)}">${escapeHtml(data.email)}</a></p>
              ${data.organization ? `<p><strong>Organization:</strong> ${escapeHtml(data.organization)}</p>` : ''}
              ${data.companySize ? `<p><strong>Company Size:</strong> ${escapeHtml(data.companySize)}</p>` : ''}
              ${data.useCase ? `<p><strong>Primary Interest:</strong> ${escapeHtml(data.useCase)}</p>` : ''}
              ${data.message ? `<h3>Message:</h3>
              <p>${escapeHtml(data.message).replace(/\n/g, '<br>')}</p>` : ''}
              <hr>
              <p style="color: #666; font-size: 12px;">
                Sent from IntegrityStudio.ai contact form at ${new Date().toISOString()}
              </p>
            `,
            text: `
New Contact Form Submission

Name: ${data.name}
Email: ${data.email}
${data.organization ? `Organization: ${data.organization}\n` : ''}${data.companySize ? `Company Size: ${data.companySize}\n` : ''}${data.useCase ? `Primary Interest: ${data.useCase}\n` : ''}${data.message ? `\nMessage:\n${data.message}` : ''}

---
Sent from IntegrityStudio.ai contact form at ${new Date().toISOString()}
            `.trim(),
          }),
          RESEND_API_TIMEOUT_MS,
          'Resend API call'
        );
        emailResult = result.data;
        error = result.error;
      } catch (timeoutError) {
        console.error(JSON.stringify({
          level: 'error',
          event: 'resend_timeout',
          requestId,
          ip: clientIP,
          error: String(timeoutError),
          timestamp: new Date().toISOString(),
        }));
        return new Response(
          JSON.stringify({ error: 'Email service timeout. Please try again.' }),
          { status: HTTP_STATUS.GATEWAY_TIMEOUT, headers: responseHeaders }
        );
      }

      if (error) {
        console.error(JSON.stringify({
          level: 'error',
          event: 'resend_api_error',
          requestId,
          ip: clientIP,
          error: JSON.stringify(error),
          timestamp: new Date().toISOString(),
        }));
        return new Response(
          JSON.stringify({ error: 'Failed to send email. Please try again.' }),
          { status: HTTP_STATUS.INTERNAL_SERVER_ERROR, headers: responseHeaders }
        );
      }

      // Build success response
      const submissionId = emailResult?.id || `sub_${Date.now()}`;
      const successBody = JSON.stringify({
        success: true,
        message: "Thank you for your message! We'll respond within 24 hours.",
        submissionId,
      });

      // Spend the CSRF token, so it cannot send a second message
      if (env.RATE_LIMIT_KV && !kvCircuitOpen()) {
        try {
          await env.RATE_LIMIT_KV.put(
            `${CSRF_USED_KEY_PREFIX}${csrf.id}`,
            '1',
            { expirationTtl: csrfUsedTtlSeconds(csrf.issuedAt) }
          );
        } catch {
          // KV error - response still succeeds, the token stays reusable until it expires
        }
      }

      // Store idempotency key to prevent duplicate processing (5 min TTL)
      if (idempotencyKey && env.RATE_LIMIT_KV) {
        try {
          await env.RATE_LIMIT_KV.put(
            `idempotency:${idempotencyKey}`,
            successBody,
            { expirationTtl: IDEMPOTENCY_TTL_SECONDS }
          );
        } catch {
          // KV error - response still succeeds, just no dedup protection
        }
      }

      console.info(JSON.stringify({
        level: 'info',
        event: 'contact_form_success',
        requestId,
        ip: clientIP,
        submissionId,
        hasOrganization: !!data.organization,
        timestamp: new Date().toISOString(),
      }));

      return new Response(
        successBody,
        { status: HTTP_STATUS.OK, headers: responseHeaders }
      );

    } catch (err) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'worker_unhandled_error',
        requestId,
        error: String(err),
        timestamp: new Date().toISOString(),
      }));
      return new Response(
        JSON.stringify({ error: 'An unexpected error occurred. Please try again.' }),
        { status: HTTP_STATUS.INTERNAL_SERVER_ERROR, headers: responseHeaders }
      );
    }
  }
}

/**
 * Wrap a promise with a timeout.
 * Rejects with TimeoutError if the promise doesn't resolve within the timeout.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${operation} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId!);
  }
}

// Escape HTML to prevent XSS in email
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
