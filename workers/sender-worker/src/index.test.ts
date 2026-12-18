/**
 * Tests for Integrity Studio Sender Worker
 *
 * Tests inter-worker request signing and forwarding to api-provisioning-receiver.
 * Run with: npm test
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createAuth0JwtFixture, TEST_AUTH0_AUDIENCE, TEST_AUTH0_DOMAIN, type Auth0JwtFixture } from '../../lib/test-helpers/auth0-jwt-stub';
import { DEFAULT_ALLOWED_ORIGINS } from '../../lib/http/cors';
import {
  CONTENT_TYPES,
  CORS_EXPOSE_HEADERS,
  ERROR_CODE,
  ERROR_DESCRIPTIONS,
  HEADER_NAMES,
  PAGES_PREVIEW_HOST_SUFFIX,
  REASON_DESCRIPTIONS,
  RECEIVER_PATHS,
  SENDER_REASON,
  type Env,
} from './types';


interface SuccessResponse {
  ok: boolean;
  received: Record<string, unknown>;
}

interface ErrorResponse {
  error: string;
  code: string;
}

type ApiResponse = SuccessResponse | ErrorResponse;

import worker, { _resetSentryOnce, _isSentryOnceSent } from './index';

// Mock receiver service binding
const mockReceiverFetch = vi.fn<(...args: unknown[]) => Promise<Response>>();
const mockReceiver = { fetch: mockReceiverFetch } as unknown as Fetcher;

/** The active key id and its secret, mirroring production's `v2`. */
const TEST_KEY_ID = 'v2';
const TEST_SECRET_V2 = 'rotated-secret-v2';

// Mock environment. ACTIVE_KEY_ID + SIGNING_KEYS are part of the baseline because they are the
// only credential /send can sign with (CR29 step 2) — a fixture without them describes a worker
// that forwards nothing, which is what the "missing configuration" block below asserts.
// TEST_SECRET_V2 is deliberately different from SHARED_SECRET: if a fallback to the legacy
// credential were ever restored, an identical value would let every signature assertion still
// pass. SHARED_SECRET stays bound because nothing reading it must be proven with it present.
const SENTRY_TEST_HOST = 'sentry.test';
const SENTRY_TEST_DSN = `https://0123456789abcdef0123456789abcdef@${SENTRY_TEST_HOST}/4501`;

const mockEnv: Env = {
  SHARED_SECRET: 'test-shared-secret-key',
  ACTIVE_KEY_ID: TEST_KEY_ID,
  SIGNING_KEYS: JSON.stringify({ [TEST_KEY_ID]: TEST_SECRET_V2 }),
  RECEIVER: mockReceiver,
  AUTH0_DOMAIN: TEST_AUTH0_DOMAIN,
  AUTH0_AUDIENCE: TEST_AUTH0_AUDIENCE,
  // The SDK caches one client per isolate, built from the first request's options, so every test
  // runs with the same DSN, as production does. The fetch stub below answers its host.
  SENTRY_DSN: SENTRY_TEST_DSN,
  // Read by the SDK itself. Without it every test event is tagged `production`.
  SENTRY_ENVIRONMENT: 'dev',
};

// Helper to compute HMAC-SHA256 signature (matches receiver verification)
async function computeSignature(
  body: string,
  secret: string,
  timestamp: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestamp}.${body}`),
  );
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// /send verifies the token against the tenant's key set (PR01), so the suite signs real RS256
// tokens with a throwaway key and serves the matching JWKS through a wrapped global fetch.
// `jwt` is filled in by the beforeAll below.
let jwtFixture: Auth0JwtFixture;
const realFetch = globalThis.fetch;

const validSendPayload = {
  action: 'provision_api_key',
  jwt: '',
  name: 'My API Key',
  email: 'user@example.com',
  tier: 'starter',
};

// Shape returned by api-provisioning-receiver after full provisioning (steps 8-9 in wire doc)
const validApiKeyResponse = {
  ok: true,
  token: `obtk_${'a'.repeat(64)}`,
  keyId: 'key-uuid-1234',
  prefix: 'obtk_',
  tier: 'starter',
};

// --- DRY helpers for /send tests ---

/**
 * Sets up mockReceiverFetch to return a one-shot JSON response.
 * Only for use in POST /send tests — those call env.RECEIVER.fetch(), not global.fetch().
 */
function mockReceiverResponse(body: unknown, status = 200): void {
  mockReceiverFetch.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': CONTENT_TYPES.JSON },
    }),
  );
}

/**
 * Builds a POST /send request with a JSON body.
 */
function makeSendRequest(body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request('https://worker.test/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
}

/** The origins production allows when `ALLOWED_ORIGINS_JSON` is unset. */
const PRIMARY_ORIGIN = DEFAULT_ALLOWED_ORIGINS[0]!;
const WWW_ORIGIN = DEFAULT_ALLOWED_ORIGINS[1]!;

/** The JSON lines a console spy received; the resolver and the JWKS code also log plain text. */
function jsonLines(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(([line]) => {
    try {
      const parsed: unknown = JSON.parse(line as string);
      return typeof parsed === 'object' && parsed !== null ? [parsed as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

/** The sender's own failure line for `reason`, as Workers Logs would carry it. */
const expectFailureLogged = (spy: { mock: { calls: unknown[][] } }, reason: string, status: number): void => {
  expect(jsonLines(spy)).toContainEqual(expect.objectContaining({ event: `sender.${reason}`, level: 'error', status }));
};

// The production Sentry client posts to SENTRY_TEST_DSN; the fetch stub records what it sends.
// Nothing in the SDK is mocked: what the tests read is the envelope that would leave the Worker.
const sentryEnvelopes: string[] = [];

/** `fetch` for every test: the tenant's JWKS from the fixture, the Sentry DSN host recorded, the rest real. */
function testFetch(): typeof fetch {
  const withJwks = jwtFixture.wrap(realFetch);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== SENTRY_TEST_HOST) return withJwks(input, init);
    const body = init?.body;
    sentryEnvelopes.push(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
}

interface SentryEvent {
  message?: string;
  level?: string;
  tags?: Record<string, string>;
  [field: string]: unknown;
}

/** An envelope is newline-delimited JSON: its header, then an (item header, payload) pair per item. */
function eventsIn(envelope: string): SentryEvent[] {
  const lines = envelope.split('\n').filter((line) => line !== '');
  const events: SentryEvent[] = [];
  for (let at = 1; at + 1 < lines.length; at += 2) {
    if ((JSON.parse(lines[at]!) as { type?: string }).type !== 'event') continue;
    const event = JSON.parse(lines[at + 1]!) as SentryEvent & { exception?: { values?: Array<{ value?: string }> } };
    // This SDK version carries a captured message as the value of a synthetic exception.
    events.push({ ...event, message: event.message ?? event.exception?.values?.[0]?.value });
  }
  return events;
}

/**
 * Runs `send` with a context whose `waitUntil` is awaited, so Sentry's flush completes, and
 * returns every event the Worker posted to the DSN while it ran. Pass `env` to test a
 * different environment (defaults to `mockEnv`).
 */
async function sentryEventsDuring(
  send: (sendRequest: (request: Request) => Promise<Response>) => Promise<unknown>,
  env: Env = mockEnv,
): Promise<SentryEvent[]> {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => { pending.push(work); }, passThroughOnException: () => undefined } as unknown as ExecutionContext;
  // The Sentry wrapper takes the platform's third argument, which the handler's own type omits.
  const handler = worker as unknown as { fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> };
  // Sentry flushes when the response is done, which for a streamed body is when it is read.
  const sendRequest = async (request: Request): Promise<Response> => {
    const response = await handler.fetch(request, env, ctx);
    await response.clone().text();
    await Promise.all(pending.splice(0));
    return response;
  };

  // Earlier tests pass no context, so the cached client still holds their events. One request
  // that does flush sends them; they are dropped so only this test's remain.
  await handler.fetch(new Request('https://worker.test/health'), mockEnv, ctx);
  await Promise.all(pending.splice(0));
  sentryEnvelopes.length = 0;

  await send(sendRequest);
  return sentryEnvelopes.flatMap(eventsIn);
}

beforeAll(async () => {
  jwtFixture = await createAuth0JwtFixture();
  validSendPayload.jwt = await jwtFixture.sign({ sub: 'user123' });
  vi.stubGlobal('fetch', testFetch());
});

// Restore after every test, pass or fail, so a failed assertion cannot leave a console spy or a
// rejecting fetch behind for the next test. Restoring the JWKS-serving fetch re-stubs the wrapper
// rather than unstubbing, because unstubAllGlobals would expose the unwrapped realFetch.
afterEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', testFetch());
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('Sender Worker', () => {
  describe('POST /send — valid provision_api_key requests', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('forwards provision_api_key payload to receiver via service binding with HMAC signature', async () => {
      mockReceiverResponse(validApiKeyResponse, 201);

      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(201);
      expect(mockReceiverFetch).toHaveBeenCalled();
      const callArgs = mockReceiverFetch.mock.calls[0];
      expect(callArgs[0]).toBe(`https://receiver${RECEIVER_PATHS.INBOX}`);
      const fetchRequest = callArgs[1] as RequestInit;
      expect(fetchRequest.headers).toHaveProperty(HEADER_NAMES.TIMESTAMP);
      expect(fetchRequest.headers).toHaveProperty(HEADER_NAMES.SIGNATURE);
      // x-key-id is mandatory since CR29 step 2 — the receiver 401s a request without it.
      expect((fetchRequest.headers as Record<string, string>)[HEADER_NAMES.KEY_ID]).toBe(TEST_KEY_ID);
    });

    it('forwards the client IP to the receiver as X-Forwarded-For', async () => {
      mockReceiverResponse(validApiKeyResponse, 201);

      const request = makeSendRequest(validSendPayload, { [HEADER_NAMES.CF_CONNECTING_IP]: '203.0.113.9' });
      await worker.fetch(request, mockEnv);

      const headers = (mockReceiverFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
      expect(headers[HEADER_NAMES.X_FORWARDED_FOR]).toBe('203.0.113.9');
    });

    it('omits X-Forwarded-For when the inbound request has no client IP', async () => {
      mockReceiverResponse(validApiKeyResponse, 201);

      const request = makeSendRequest(validSendPayload);
      await worker.fetch(request, mockEnv);

      const headers = (mockReceiverFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
      expect(headers[HEADER_NAMES.X_FORWARDED_FOR]).toBeUndefined();
    });

    it('proxies API key response body (token, keyId, prefix, tier) with 201 status unchanged', async () => {
      mockReceiverResponse(validApiKeyResponse, 201);

      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(201);
      const data = await response.json() as typeof validApiKeyResponse;
      expect(data.ok).toBe(true);
      expect(data.token).toBe(validApiKeyResponse.token);
      expect(data.keyId).toBe(validApiKeyResponse.keyId);
      expect(data.prefix).toBe(validApiKeyResponse.prefix);
      expect(data.tier).toBe(validApiKeyResponse.tier);
    });

    it('computes signature over the normalized payload using timestamp.body format', async () => {
      let capturedTimestamp = '';
      let capturedSignature = '';
      let capturedBody = '';

      mockReceiverFetch.mockImplementation(async (_url, init) => {
        const headers = (init as RequestInit)?.headers as Record<string, string>;
        capturedTimestamp = headers[HEADER_NAMES.TIMESTAMP];
        capturedSignature = headers[HEADER_NAMES.SIGNATURE];
        capturedBody = (init as RequestInit)?.body as string;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': CONTENT_TYPES.JSON },
        });
      });

      const request = makeSendRequest(validSendPayload);
      await worker.fetch(request, mockEnv);

      // Signed with the key ACTIVE_KEY_ID names, not SHARED_SECRET. The two fixtures hold
      // different values on purpose, so this assertion fails if the legacy fallback returns.
      // The proof only holds while the legacy secret is bound and differs from the active key.
      expect(mockEnv.SHARED_SECRET).toBeTruthy();
      expect(mockEnv.SHARED_SECRET).not.toBe(TEST_SECRET_V2);
      const expectedSig = await computeSignature(capturedBody, TEST_SECRET_V2, capturedTimestamp);
      expect(capturedSignature).toBe(expectedSig);
      expect(capturedSignature).not.toBe(
        await computeSignature(capturedBody, mockEnv.SHARED_SECRET!, capturedTimestamp),
      );
    });

    it.each(['enterprise', 'growth', 'invalid-tier'])(
      'accepts a caller-supplied tier of %s but never forwards it (CR37)',
      async (tier) => {
        let forwardedPayload: Record<string, unknown> | null = null;

        mockReceiverFetch.mockImplementation(async (_url, init) => {
          forwardedPayload = JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': CONTENT_TYPES.JSON },
          });
        });

        const res = await worker.fetch(makeSendRequest({ ...validSendPayload, tier }), mockEnv);

        expect(res.status).toBe(200);
        expect(forwardedPayload).not.toBeNull();
        expect(forwardedPayload).not.toHaveProperty('tier');
      },
    );

    it('includes org_name in forwarded payload when provided', async () => {
      let forwardedPayload: Record<string, unknown> | null = null;

      mockReceiverFetch.mockImplementation(async (_url, init) => {
        forwardedPayload = JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': CONTENT_TYPES.JSON },
        });
      });

      const request = makeSendRequest({ ...validSendPayload, org_name: 'Acme Corp' });
      await worker.fetch(request, mockEnv);

      expect(forwardedPayload!['org_name']).toBe('Acme Corp');
    });

    it('omits org_name from forwarded payload when not provided (receiver derives from registrable domain)', async () => {
      let forwardedPayload: Record<string, unknown> | null = null;

      mockReceiverFetch.mockImplementation(async (_url, init) => {
        forwardedPayload = JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': CONTENT_TYPES.JSON },
        });
      });

      const request = makeSendRequest(validSendPayload);
      await worker.fetch(request, mockEnv);

      // org_name must be absent so the receiver's tldts-based domain normalization runs,
      // ensuring subdomain emails (e.g. user@mail.co.uk) get the correct registrable domain.
      expect(forwardedPayload!['org_name']).toBeUndefined();
    });

    // Sign-up review S8: the click's idempotency key must reach the receiver unchanged.
    it('forwards request_id when provided and omits it otherwise', async () => {
      const forwarded: Array<Record<string, unknown>> = [];
      mockReceiverFetch.mockImplementation(async (_url, init) => {
        forwarded.push(JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': CONTENT_TYPES.JSON },
        });
      });
      const requestId = '3f2b8c1e-6d4a-4f7b-9a2e-1c5d8e7f0a3b';

      await worker.fetch(makeSendRequest({ ...validSendPayload, request_id: requestId }), mockEnv);
      await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(forwarded[0]!['request_id']).toBe(requestId);
      expect(forwarded[1]).not.toHaveProperty('request_id');
    });

    it('rejects a request_id that is not a UUID without reaching the receiver', async () => {
      const response = await worker.fetch(makeSendRequest({ ...validSendPayload, request_id: 'retry-1' }), mockEnv);

      expect(response.status).toBe(400);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    it('passes through receiver error responses unchanged', async () => {
      mockReceiverResponse({ error: 'invalid signature' }, 401);

      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(401);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('invalid signature');
    });
  });

  describe('POST /send — payload validation', () => {
    it('returns 400 when action is missing (treated as unknown action)', async () => {
      const { action: _a, ...noAction } = validSendPayload;
      const request = makeSendRequest(noAction);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).error).toContain('unknown action');
    });

    it('returns 400 for unknown action', async () => {
      const request = makeSendRequest({ ...validSendPayload, action: 'unknown_action' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).error).toContain('unknown action');
    });

    it('returns 400 for the removed sign_in action without calling the receiver', async () => {
      const request = makeSendRequest({
        action: 'sign_in',
        jwt: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signature',
        email: 'user@example.com',
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).error).toContain('unknown action');
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    it('returns 401 when jwt is missing', async () => {
      const { jwt: _j, ...noJwt } = validSendPayload;
      const request = makeSendRequest(noJwt);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(401);
      expect((await response.json() as ErrorResponse).error).toContain('jwt');
    });

    it('returns 400 when name is missing', async () => {
      const { name: _n, ...noName } = validSendPayload;
      const request = makeSendRequest(noName);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).error).toContain('name');
    });

    it('returns 400 when email is missing', async () => {
      const { email: _e, ...noEmail } = validSendPayload;
      const request = makeSendRequest(noEmail);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).error).toContain('email');
    });

    it('returns 400 for invalid email format', async () => {
      const request = makeSendRequest({ ...validSendPayload, email: 'not-an-email' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).error).toContain('email');
    });
  });

  // Sentry holds the failures; these lines are the copy Workers Logs and the OTel export carry.
  describe('POST /send — structured log lines', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
      vi.restoreAllMocks();
    });

    it('records each forward with the key it signed with and what the receiver answered', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      mockReceiverResponse(validApiKeyResponse, 201);

      await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(jsonLines(info)).toEqual([
        { event: 'sender.forwarded', level: 'info', action: 'provision_api_key', keyId: TEST_KEY_ID, receiverStatus: 201 },
      ]);
    });

    it('records one of its own refusals as a warning, with no body, token or email', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await worker.fetch(new Request('https://worker.test/send', { method: 'POST', body: 'not valid json {' }), mockEnv);

      expect(jsonLines(warn)).toEqual([{ event: 'sender.json_parse_error', level: 'warning', code: 'JSON_PARSE_ERROR', status: 400 }]);
    });

    it('keeps the token and the email out of the forward line', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      mockReceiverResponse(validApiKeyResponse, 201);

      await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      const line = info.mock.calls.map(([text]) => text as string).join('\n');
      expect(line).not.toContain(validSendPayload.jwt);
      expect(line).not.toContain(validSendPayload.email);
    });
  });

  describe('POST /send — invalid JSON body', () => {
    it('returns 400 with invalid json error when body is not valid JSON', async () => {
      const body = 'not valid json {';

      const request = new Request('https://worker.test/send', {
        method: 'POST',
        body,
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(400);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('invalid json');
    });

    it('sets content-type to application/json; charset=utf-8 on 400 error', async () => {
      const request = new Request('https://worker.test/send', {
        method: 'POST',
        body: 'not valid json {',
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toBe(CONTENT_TYPES.JSON);
    });
  });

  describe('POST /send — missing configuration', () => {
    // The fail-closed tests below assert the receiver was never called, so the mock has to start
    // clean regardless of which describe block ran before this one.
    beforeEach(() => {
      mockReceiverFetch.mockReset();
    });

    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('returns 500 when RECEIVER service binding is missing', async () => {
      const envMissingReceiver = { ...mockEnv, RECEIVER: undefined } as unknown as Env;
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, envMissingReceiver);
      expect(response.status).toBe(500);
      expect((await response.json() as ErrorResponse).error).toContain('not configured');
    });

    // CR29 step 2. Previously this asserted a 500 "SHARED_SECRET not configured" — a worker with
    // no signing credential at all. The credential that matters is now ACTIVE_KEY_ID +
    // SIGNING_KEYS, so the same env is still a 500, but for the right reason and with a code that
    // names it. `not.toHaveBeenCalled()` is the load-bearing assertion, not the status: a
    // downgraded keyless request used to be *accepted* by the receiver, so a restored fallback
    // returns 200 here and a status-only test would pass while testing nothing.
    it('returns 500 and forwards nothing when no signing credential is configured', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const envMissingSecret = { RECEIVER: mockReceiver, AUTH0_DOMAIN: TEST_AUTH0_DOMAIN, AUTH0_AUDIENCE: TEST_AUTH0_AUDIENCE } as unknown as Env;
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, envMissingSecret);
      expect(response.status).toBe(500);
      expect((await response.json() as ErrorResponse).code).toBe(ERROR_CODE.SIGNING_KEY_UNRESOLVED);
      expectFailureLogged(error, SENDER_REASON.SIGNING_KEY_UNRESOLVED, 500);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    // The legacy path itself: SHARED_SECRET bound, ACTIVE_KEY_ID unset. This used to be a valid
    // configuration that signed keylessly, and the receiver accepted it — which is precisely why
    // no key could ever be retired. Nothing may reach the receiver now.
    it('returns 500 and forwards nothing when ACTIVE_KEY_ID is unset but SHARED_SECRET is bound', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = {
        ...mockEnv,
        ACTIVE_KEY_ID: undefined,
        SIGNING_KEYS: undefined,
      } as unknown as Env;
      const response = await worker.fetch(makeSendRequest(validSendPayload), env);

      expect(response.status).toBe(500);
      expect((await response.json() as ErrorResponse).code).toBe(ERROR_CODE.SIGNING_KEY_UNRESOLVED);
      expectFailureLogged(error, SENDER_REASON.SIGNING_KEY_UNRESOLVED, 500);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    // CR29 step 3 unbinds SHARED_SECRET once the legacy path is proven dead. A guard that
    // required it unconditionally would turn that step into a /send outage.
    it('signs with the rotated key when ACTIVE_KEY_ID is set and SHARED_SECRET is absent', async () => {
      let capturedKeyId: string | undefined;
      mockReceiverFetch.mockImplementation(async (_url, init) => {
        capturedKeyId = ((init as RequestInit)?.headers as Record<string, string>)[HEADER_NAMES.KEY_ID];
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': CONTENT_TYPES.JSON },
        });
      });

      const env = {
        ...mockEnv,
        SHARED_SECRET: '',
        ACTIVE_KEY_ID: 'v2',
        SIGNING_KEYS: JSON.stringify({ v2: 'rotated-secret' }),
      } as unknown as Env;
      const response = await worker.fetch(makeSendRequest(validSendPayload), env);

      expect(response.status).toBe(200);
      expect(capturedKeyId).toBe('v2');
    });

    // The point of failing closed is that nothing reaches the receiver. A request signed with
    // SHARED_SECRET and no x-key-id is accepted by the receiver as legacy-signed, so a fallback
    // here would return 200 and leave the broken ACTIVE_KEY_ID invisible — hence the assertion
    // on the receiver never being called, not just on the status code.
    it('returns 500 and forwards nothing when ACTIVE_KEY_ID is not in SIGNING_KEYS', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = {
        ...mockEnv,
        ACTIVE_KEY_ID: 'v99',
        SIGNING_KEYS: JSON.stringify({ v2: 'rotated-secret' }),
      } as unknown as Env;
      const response = await worker.fetch(makeSendRequest(validSendPayload), env);

      expect(response.status).toBe(500);
      const body = await response.json() as ErrorResponse;
      expect(body.code).toBe(ERROR_CODE.SIGNING_KEY_UNRESOLVED);
      // No key id, and no hint of which one was expected.
      expect(body.error).not.toContain('v99');
      expectFailureLogged(error, SENDER_REASON.SIGNING_KEY_UNRESOLVED, 500);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    it('returns 500 and forwards nothing when SIGNING_KEYS is malformed', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = { ...mockEnv, ACTIVE_KEY_ID: 'v2', SIGNING_KEYS: '{oops' } as unknown as Env;
      const response = await worker.fetch(makeSendRequest(validSendPayload), env);

      expect(response.status).toBe(500);
      expect((await response.json() as ErrorResponse).code).toBe(ERROR_CODE.SIGNING_KEY_UNRESOLVED);
      expectFailureLogged(error, SENDER_REASON.SIGNING_KEY_UNRESOLVED, 500);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });
  });

  describe('POST /send — network errors', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('returns 502 when the receiver is unreachable', async () => {
      mockReceiverFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(502);
      expect((await response.json() as ErrorResponse).error).toBe('receiver-worker unreachable');
    });
  });

  describe('Unknown routes', () => {
    // CR49: the inline auth routes were removed (sign-in is Auth0 Universal Login). They must
    // fall through to the router's 404 rather than reach any handler or upstream call.
    it.each(['/signup', '/signin', '/forgot-password', '/create-checkout-session'])('returns 404 NOT_FOUND for removed route POST %s', async (path) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const request = new Request(`https://worker.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'user@example.com', password: 'Passw0rd!' }),
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(404);
      expect((await response.json() as ErrorResponse).code).toBe(ERROR_CODE.NOT_FOUND);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('returns 404 for unknown POST routes', async () => {
      const request = new Request('https://worker.test/unknown', {
        method: 'POST',
        body: JSON.stringify({ data: 'test' }),
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(404);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('not found');
    });

    it('returns 404 for GET requests', async () => {
      const request = new Request('https://worker.test/send', { method: 'GET' });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(404);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('not found');
    });

    it('sets content-type to application/json; charset=utf-8 on 404 error', async () => {
      const request = new Request('https://worker.test/send', { method: 'GET' });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe(CONTENT_TYPES.JSON);
    });
  });

  describe('CORS — OPTIONS preflight', () => {
    it('returns 204 with CORS headers for allowed origin', async () => {
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: PRIMARY_ORIGIN },
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRIMARY_ORIGIN);
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('POST');
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('OPTIONS');
    });

    it('returns 204 with no CORS headers for disallowed origin', async () => {
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' },
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });
  });

  describe('CORS — POST requests', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('includes CORS headers on POST response from allowed origin', async () => {
      mockReceiverResponse({ ok: true }, 200);

      const request = makeSendRequest(validSendPayload, { Origin: WWW_ORIGIN });
      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(WWW_ORIGIN);
    });

    it('returns 403 for POST from disallowed origin', async () => {
      const request = new Request('https://worker.test/send', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ data: 'test' }),
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(403);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('forbidden');
    });
  });

  describe('CORS — Cloudflare Pages preview origins', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    const previewOrigin = `https://bc710702${PAGES_PREVIEW_HOST_SUFFIX}`;

    it('returns 204 with CORS headers for a Pages preview-deploy origin (OPTIONS)', async () => {
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: previewOrigin },
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(previewOrigin);
    });

    it('includes CORS headers on POST response from a Pages preview origin', async () => {
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: previewOrigin });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(previewOrigin);
    });

    it('allows preview origins even when ALLOWED_ORIGINS_JSON omits them', async () => {
      const envWithCustom: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify([PRIMARY_ORIGIN]),
      };
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: previewOrigin });
      const response = await worker.fetch(request, envWithCustom);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(previewOrigin);
    });

    it('rejects a non-https preview-looking origin', async () => {
      const request = makeSendRequest(validSendPayload, {
        Origin: previewOrigin.replace('https:', 'http:'),
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(403);
      expect((await response.json() as ErrorResponse).error).toBe('forbidden');
    });

    it('rejects a lookalike host that only contains the suffix as a prefix', async () => {
      const request = makeSendRequest(validSendPayload, {
        Origin: `${previewOrigin}.attacker.com`,
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(403);
      expect((await response.json() as ErrorResponse).error).toBe('forbidden');
    });

    it('rejects the bare project alias (no subdomain boundary)', async () => {
      const request = makeSendRequest(validSendPayload, {
        Origin: `https://${PAGES_PREVIEW_HOST_SUFFIX.slice(1)}`,
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(403);
      expect((await response.json() as ErrorResponse).error).toBe('forbidden');
    });
  });


  describe('CORS — Environment-based origin configuration', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('allows development origin when ALLOWED_ORIGINS_JSON is configured', async () => {
      const envWithDevOrigin: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify(['http://localhost:8081', PRIMARY_ORIGIN]),
      };
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: 'http://localhost:8081' });
      const response = await worker.fetch(request, envWithDevOrigin);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8081');
    });

    it('allows staging origin when configured', async () => {
      const envWithStaging: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify(['https://staging.integritystudio.ai', WWW_ORIGIN]),
      };
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: 'https://staging.integritystudio.ai' });
      const response = await worker.fetch(request, envWithStaging);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://staging.integritystudio.ai');
    });

    it('rejects unregistered origins even with ALLOWED_ORIGINS_JSON configured', async () => {
      const envWithDevOrigin: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify(['http://localhost:8081']),
      };
      const request = makeSendRequest(validSendPayload, { Origin: 'https://evil.example.com' });
      const response = await worker.fetch(request, envWithDevOrigin);
      expect(response.status).toBe(403);
      expect((await response.json() as ErrorResponse).error).toBe('forbidden');
    });

    it('uses ALLOWED_ORIGINS_JSON when provided, ignoring hardcoded defaults', async () => {
      const customOrigin = 'https://custom.example.com';
      const envWithCustomOrigins: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify([customOrigin]),
      };
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: customOrigin });
      const response = await worker.fetch(request, envWithCustomOrigins);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(customOrigin);
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is not set', async () => {
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: PRIMARY_ORIGIN });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRIMARY_ORIGIN);
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is invalid JSON', async () => {
      const envWithBadJson: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: 'not-valid-json',
      };
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: PRIMARY_ORIGIN },
      });
      const response = await worker.fetch(request, envWithBadJson);
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRIMARY_ORIGIN);
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is a JSON string, not an array', async () => {
      // A JSON string like `"https://attacker.com"` would previously pass as string[] and allow
      // substring matching — e.g. any origin containing that value would match .includes().
      const envWithStringJson: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify(PRIMARY_ORIGIN),
      };
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: PRIMARY_ORIGIN },
      });
      const response = await worker.fetch(request, envWithStringJson);
      // Falls back to hardcoded defaults, which include integritystudio.ai — still 204
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRIMARY_ORIGIN);
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is a JSON object, not an array', async () => {
      // A JSON object would previously crash every request with TypeError (no .includes method).
      const envWithObjectJson: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify({ origin: PRIMARY_ORIGIN }),
      };
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: PRIMARY_ORIGIN },
      });
      const response = await worker.fetch(request, envWithObjectJson);
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PRIMARY_ORIGIN);
    });
  });


  describe('POST /send — JWT extraction fallbacks', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('extracts JWT from Authorization Bearer header when jwt absent in body', async () => {
      let capturedPayload: Record<string, unknown> | null = null;
      mockReceiverFetch.mockImplementation(async (_url, init) => {
        capturedPayload = JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const { jwt, ...noJwt } = validSendPayload;
      const request = new Request('https://worker.test/send', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify(noJwt),
      });
      await worker.fetch(request, mockEnv);
      expect(capturedPayload!['jwt']).toBe(jwt);
    });

    it('extracts JWT from x-session-data header (base64-encoded)', async () => {
      let capturedPayload: Record<string, unknown> | null = null;
      mockReceiverFetch.mockImplementation(async (_url, init) => {
        capturedPayload = JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const { jwt, ...noJwt } = validSendPayload;
      const encoded = btoa(jwt);
      const request = new Request('https://worker.test/send', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-session-data': encoded,
        },
        body: JSON.stringify(noJwt),
      });
      await worker.fetch(request, mockEnv);
      expect(capturedPayload!['jwt']).toBe(jwt);
    });

    it('uses x-session-data value as-is when base64 decode fails', async () => {
      let capturedPayload: Record<string, unknown> | null = null;
      mockReceiverFetch.mockImplementation(async (_url, init) => {
        capturedPayload = JSON.parse((init as RequestInit)?.body as string) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const rawJwt = validSendPayload.jwt;
      const { jwt: _j, ...noJwt } = validSendPayload;
      // Pass the raw JWT directly — atob will fail on the '.' characters in a JWT
      // but the fallback assigns sessionData directly
      const request = new Request('https://worker.test/send', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-session-data': rawJwt,
        },
        body: JSON.stringify(noJwt),
      });
      await worker.fetch(request, mockEnv);
      // Either decoded or raw value is set; key point is jwt is populated
      expect(capturedPayload!['jwt']).toBeTruthy();
    });
  });


  describe('POST /send — non-TypeError exception from receiver', () => {
    afterEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('returns 500 when receiver throws a non-TypeError error', async () => {
      mockReceiverFetch.mockRejectedValueOnce(new Error('internal error'));
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(500);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('send failed');
    });

    it('returns 500 when receiver throws a non-Error value', async () => {
      mockReceiverFetch.mockRejectedValueOnce('string error');
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(500);
      const data = await response.json() as ErrorResponse;
      expect(data.error).toBe('send failed');
    });

    it('proxies receiver response and sets a content-type when receiver omits content-type header', async () => {
      // A byte body, unlike a string one, gets no content-type from the Response constructor.
      const noCtRes = new Response(new TextEncoder().encode(JSON.stringify({ ok: true })), { status: 200 });
      expect(noCtRes.headers.has('content-type')).toBe(false);
      mockReceiverFetch.mockResolvedValueOnce(noCtRes);
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(CONTENT_TYPES.JSON);
    });
  });

  describe('POST /send — enrichReceiverErrorBody', () => {
    // enrichReceiverErrorBody is not exported; it is exercised through the /send endpoint
    // when the receiver returns a non-2xx JSON body with a known error code.

    beforeEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('attaches a description for a known receiver error code', async () => {
      // Simulate a receiver returning a known code with no description yet.
      const receiverBody = { error: 'key not found', code: ERROR_CODE.MISSING_FIELDS };
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify(receiverBody), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      const data = await response.json() as Record<string, unknown>;
      expect(data['description']).toBe(ERROR_DESCRIPTIONS[ERROR_CODE.MISSING_FIELDS]);
    });

    it('describes an inactive organization membership as something a retry cannot fix', async () => {
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'your membership of this organization is not active; no key was created', code: ERROR_CODE.RECEIVER_ORG_MEMBERSHIP_INACTIVE }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.status).toBe(403);
      const data = await response.json() as Record<string, unknown>;
      expect(data['description']).toBe(ERROR_DESCRIPTIONS[ERROR_CODE.RECEIVER_ORG_MEMBERSHIP_INACTIVE]);
      expect(data['description']).toContain('repeating the request cannot help');
    });

    it('prefers the description of the reason over the code\'s, and relays reason and details', async () => {
      const receiverBody = {
        error: 'too many API key requests for this account; try again in about 12 minutes',
        code: ERROR_CODE.RECEIVER_RATE_LIMITED,
        reason: 'rate_limit_user',
        details: { retryAfterSeconds: 700 },
      };
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify(receiverBody), { status: 429, headers: { 'content-type': 'application/json' } }),
      );

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);
      const data = await response.json() as Record<string, unknown>;

      expect(data).toMatchObject(receiverBody);
      expect(data['description']).toBe(REASON_DESCRIPTIONS['rate_limit_user']);
    });

    it('falls back to the code\'s description for a reason it does not know', async () => {
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'x', code: ERROR_CODE.RECEIVER_QUOTA_EXCEEDED, reason: 'some_future_reason' }), {
          status: 429, headers: { 'content-type': 'application/json' },
        }),
      );

      const data = await (await worker.fetch(makeSendRequest(validSendPayload), mockEnv)).json() as Record<string, unknown>;

      expect(data['description']).toBe(ERROR_DESCRIPTIONS[ERROR_CODE.RECEIVER_QUOTA_EXCEEDED]);
    });

    it('names every field its own validation rejects, without their values', async () => {
      const response = await worker.fetch(makeSendRequest({ ...validSendPayload, email: 'not-an-email', name: '' }), mockEnv);
      const text = await response.clone().text();
      const data = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(400);
      expect(data['reason']).toBe(SENDER_REASON.REQUEST_FIELDS_INVALID);
      expect((data['details'] as { fields: string[] }).fields).toEqual(expect.arrayContaining(['email']));
      expect(text).not.toContain('not-an-email');
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    // The sender's own server faults (5xx) reach Sentry once, by type, with nothing from the body.
    // A 4xx is the caller's doing and anyone can send unlimited ones, so it is logged, never
    // reported (PR02): a loop of bad requests must not burn the shared Sentry quota.
    it('reports its own 5xx failures to Sentry by type, and neither 4xx nor the receiver\'s', async () => {
      const events = await sentryEventsDuring(async (sendRequest) => {
        await sendRequest(makeSendRequest({ ...validSendPayload, email: 'not-an-email' }));
        mockReceiverFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
        await sendRequest(makeSendRequest(validSendPayload));
        mockReceiverResponse({ error: 'x', code: ERROR_CODE.RECEIVER_QUOTA_EXCEEDED }, 429);
        await sendRequest(makeSendRequest(validSendPayload));
      });

      expect(events.map(({ message }) => message)).toEqual([`sender.${SENDER_REASON.RECEIVER_UNREACHABLE}`]);
      expect(events[0]).toMatchObject({ level: 'error', environment: 'dev', tags: { code: ERROR_CODE.INTERNAL_ERROR, status: '502' } });
      // Nothing from the request body or headers may ride along (the RequestData integration is off).
      const wire = JSON.stringify(events);
      for (const secret of ['not-an-email', validSendPayload.email, validSendPayload.jwt]) {
        expect(wire).not.toContain(secret);
      }
    });

    it('still writes a log line for a 4xx it does not report', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let status = 0;

      const events = await sentryEventsDuring(async (sendRequest) => {
        status = (await sendRequest(makeSendRequest({ ...validSendPayload, email: 'not-an-email' }))).status;
      });

      expect(status).toBe(400);
      expect(events).toEqual([]);
      expect(jsonLines(warn)).toContainEqual(
        expect.objectContaining({ event: `sender.${SENDER_REASON.REQUEST_FIELDS_INVALID}`, status: 400, level: 'warning' }),
      );
    });

    it('marks an unreachable receiver with its own reason', async () => {
      mockReceiverFetch.mockRejectedValueOnce(new TypeError('fetch failed'));

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: ERROR_CODE.INTERNAL_ERROR, reason: SENDER_REASON.RECEIVER_UNREACHABLE });
    });

    it('leaves the body unchanged when a description is already present', async () => {
      const receiverBody = { error: 'bad input', code: ERROR_CODE.MISSING_FIELDS, description: 'already set' };
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify(receiverBody), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      const data = await response.json() as Record<string, unknown>;
      expect(data['description']).toBe('already set');
    });

    it('leaves the body unchanged for an unknown error code', async () => {
      const receiverBody = { error: 'something obscure', code: 'TOTALLY_UNKNOWN_CODE_XYZ' };
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify(receiverBody), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      const data = await response.json() as Record<string, unknown>;
      expect(data['description']).toBeUndefined();
    });

    it('leaves the body unchanged when the receiver returns 2xx', async () => {
      // enrichReceiverErrorBody skips bodies whose status < 400
      mockReceiverResponse({ ok: true, received: {} }, 200);
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      const data = await response.json() as Record<string, unknown>;
      expect(data['description']).toBeUndefined();
    });

    it('leaves a non-JSON error body unchanged', async () => {
      mockReceiverFetch.mockResolvedValueOnce(
        new Response('gateway error', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        }),
      );
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(502);
      const text = await response.text();
      expect(text).toBe('gateway error');
    });

    it('leaves an invalid-JSON error body unchanged', async () => {
      mockReceiverFetch.mockResolvedValueOnce(
        new Response('not json {', {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      const text = await response.text();
      expect(text).toBe('not json {');
    });
  });

  // PR01: the token is verified before anything is signed.
  describe('POST /send — token verification', () => {
    beforeEach(() => {
      mockReceiverFetch.mockReset();
      _resetSentryOnce();
    });

    const rejected = async (jwt: string, env: Env = mockEnv) => {
      const response = await worker.fetch(makeSendRequest({ ...validSendPayload, jwt }), env);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
      return response;
    };

    it('answers 401 and forwards nothing for a token that only has the right shape', async () => {
      const response = await rejected('eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signature');
      expect(response.status).toBe(401);
      expect((await response.json() as ErrorResponse).code).toBe(ERROR_CODE.INVALID_AUTH);
    });

    it('answers 401 for a token issued for another audience', async () => {
      const response = await rejected(await jwtFixture.sign({ sub: 'user123', aud: 'https://another.api' }));
      expect(response.status).toBe(401);
    });

    it('answers 401 for a token from another issuer', async () => {
      const response = await rejected(await jwtFixture.sign({ sub: 'user123', iss: 'https://attacker.example/' }));
      expect(response.status).toBe(401);
    });

    it('answers 401 for an expired token', async () => {
      const response = await rejected(await jwtFixture.sign({ sub: 'user123', exp: 1 }));
      expect(response.status).toBe(401);
    });

    it('accepts a token issued under the custom domain when one is configured, and only then', async () => {
      const customIssuer = 'https://auth.test.example/';
      const token = await jwtFixture.sign({ sub: 'user123', iss: customIssuer });
      expect((await rejected(token)).status).toBe(401);

      mockReceiverResponse({ ok: true });
      const response = await worker.fetch(
        makeSendRequest({ ...validSendPayload, jwt: token }),
        { ...mockEnv, AUTH0_CUSTOM_DOMAIN: 'auth.test.example' },
      );
      expect(response.status).toBe(200);
    });

    // Fails closed: with the vars unset every request is refused, the receiver never called.
    it.each([
      ['AUTH0_DOMAIN', { ...mockEnv, AUTH0_DOMAIN: undefined }],
      ['AUTH0_AUDIENCE', { ...mockEnv, AUTH0_AUDIENCE: undefined }],
    ])('answers 503 and forwards nothing when %s is not configured', async (_name, env) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const response = await rejected(validSendPayload.jwt, env as Env);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ reason: SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE });
      expectFailureLogged(error, SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE, 503);
    });

    // BD05: a misconfigured Worker floods Sentry on every request; report to Sentry once per
    // isolate, but keep logging every occurrence so the count is visible in Workers Logs.
    it('marks jwt_verification_unavailable as sent after the first request so subsequent ones skip Sentry', async () => {
      const brokenEnv = { ...mockEnv, AUTH0_DOMAIN: undefined } as unknown as Env;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      // Before any request the kind is unknown.
      expect(_isSentryOnceSent(SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE)).toBe(false);

      await worker.fetch(makeSendRequest(validSendPayload), brokenEnv);
      // After the first request the kind is recorded; a second request would skip Sentry.
      expect(_isSentryOnceSent(SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE)).toBe(true);

      await worker.fetch(makeSendRequest(validSendPayload), brokenEnv);
      // State is still set after the second request.
      expect(_isSentryOnceSent(SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE)).toBe(true);

      // Both requests produced a log line.
      const logged = jsonLines(error).filter((l) => l.event === `sender.${SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE}`);
      expect(logged.length).toBe(2);

      // _resetSentryOnce clears the state so the next isolate sends again.
      _resetSentryOnce();
      expect(_isSentryOnceSent(SENDER_REASON.JWT_VERIFICATION_UNAVAILABLE)).toBe(false);
    });

    it('forwards a verified token to the receiver', async () => {
      mockReceiverResponse({ ok: true });
      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);
      expect(response.status).toBe(200);
      expect(mockReceiverFetch).toHaveBeenCalledTimes(1);
    });
  });

  // PR03: valid JSON that is not an object used to throw out of the handler.
  describe('POST /send — JSON bodies that are not objects', () => {
    beforeEach(() => {
      mockReceiverFetch.mockReset();
    });

    it.each([['null'], ['42'], ['"text"'], ['true'], ['[1, 2]']])('answers 400 JSON_PARSE_ERROR for %s', async (raw) => {
      const request = new Request('https://worker.test/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw,
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(400);
      expect((await response.json() as ErrorResponse).code).toBe(ERROR_CODE.JSON_PARSE_ERROR);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });
  });

  // PR04: the receiver's Retry-After must reach the caller.
  describe('POST /send — Retry-After from the receiver', () => {
    beforeEach(() => {
      mockReceiverFetch.mockReset();
    });

    it('passes Retry-After through on a 429', async () => {
      mockReceiverFetch.mockResolvedValueOnce(new Response(
        JSON.stringify({ error: 'slow down', code: ERROR_CODE.RECEIVER_RATE_LIMITED }),
        { status: 429, headers: { 'content-type': 'application/json', [HEADER_NAMES.RETRY_AFTER]: '37' } },
      ));

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.status).toBe(429);
      expect(response.headers.get(HEADER_NAMES.RETRY_AFTER)).toBe('37');
    });

    it('exposes Retry-After to a browser caller from an allowed origin', async () => {
      mockReceiverResponse({ ok: true });

      const response = await worker.fetch(
        makeSendRequest(validSendPayload, { origin: PRIMARY_ORIGIN }),
        mockEnv,
      );

      expect(response.headers.get('access-control-expose-headers')).toBe(CORS_EXPOSE_HEADERS);
    });

    it('adds no Retry-After when the receiver sent none', async () => {
      mockReceiverResponse({ ok: true });

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.headers.has(HEADER_NAMES.RETRY_AFTER)).toBe(false);
    });
  });

  describe('GET /health', () => {
    it('returns 200 with service info', async () => {
      const request = new Request('https://worker.test/health', { method: 'GET' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      const data = await response.json() as { ok: boolean; service: string; version: string; timestamp: string };
      expect(data.ok).toBe(true);
      expect(typeof data.service).toBe('string');
      expect(typeof data.version).toBe('string');
      expect(typeof data.timestamp).toBe('string');
    });
  });

});
