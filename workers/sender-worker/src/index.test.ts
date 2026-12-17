/**
 * Tests for Integrity Studio Sender Worker
 *
 * Tests inter-worker request signing and forwarding to api-provisioning-receiver.
 * Run with: npm test
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createAuth0JwtFixture, TEST_AUTH0_AUDIENCE, TEST_AUTH0_DOMAIN, type Auth0JwtFixture } from '../../lib/test-helpers/auth0-jwt-stub';
import { ERROR_CODE } from './types';


interface SuccessResponse {
  ok: boolean;
  received: Record<string, unknown>;
}

interface ErrorResponse {
  error: string;
  code: string;
}

type ApiResponse = SuccessResponse | ErrorResponse;

interface Env {
  /** Optional, mirroring the real Env: nothing reads it, and CR29 step 3 unbinds it. */
  SHARED_SECRET?: string;
  SIGNING_KEYS?: string;
  ACTIVE_KEY_ID?: string;
  RECEIVER: Fetcher;
  AUTH0_DOMAIN?: string;
  AUTH0_CUSTOM_DOMAIN?: string;
  AUTH0_AUDIENCE?: string;
  ALLOWED_ORIGINS_JSON?: string;
}

import * as Sentry from '@sentry/cloudflare';
import worker from './index';

// An ESM namespace cannot be spied on, so captureMessage is replaced at the module.
vi.mock('@sentry/cloudflare', async (importOriginal) => ({
  ...await importOriginal<typeof import('@sentry/cloudflare')>(),
  captureMessage: vi.fn(() => 'event-id'),
}));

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
const mockEnv: Env = {
  SHARED_SECRET: 'test-shared-secret-key',
  ACTIVE_KEY_ID: TEST_KEY_ID,
  SIGNING_KEYS: JSON.stringify({ [TEST_KEY_ID]: TEST_SECRET_V2 }),
  RECEIVER: mockReceiver,
  AUTH0_DOMAIN: TEST_AUTH0_DOMAIN,
  AUTH0_AUDIENCE: TEST_AUTH0_AUDIENCE,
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
      headers: { 'content-type': 'application/json; charset=utf-8' },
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

beforeAll(async () => {
  jwtFixture = await createAuth0JwtFixture();
  validSendPayload.jwt = await jwtFixture.sign({ sub: 'user123' });
  vi.stubGlobal('fetch', jwtFixture.wrap(realFetch));
});

// Restore after every test, pass or fail, so a failed assertion cannot leave a console spy or a
// rejecting fetch behind for the next test. Restoring the JWKS-serving fetch re-stubs the wrapper
// rather than unstubbing, because unstubAllGlobals would expose the unwrapped realFetch.
afterEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', jwtFixture.wrap(realFetch));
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
      expect(callArgs[0]).toBe('https://receiver/inbox');
      const fetchRequest = callArgs[1] as RequestInit;
      expect(fetchRequest.headers).toHaveProperty('x-timestamp');
      expect(fetchRequest.headers).toHaveProperty('x-signature');
      // x-key-id is mandatory since CR29 step 2 — the receiver 401s a request without it.
      expect((fetchRequest.headers as Record<string, string>)['x-key-id']).toBe(TEST_KEY_ID);
    });

    it('forwards the client IP to the receiver as X-Forwarded-For', async () => {
      mockReceiverResponse(validApiKeyResponse, 201);

      const request = makeSendRequest(validSendPayload, { 'CF-Connecting-IP': '203.0.113.9' });
      await worker.fetch(request, mockEnv);

      const headers = (mockReceiverFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
      expect(headers['X-Forwarded-For']).toBe('203.0.113.9');
    });

    it('omits X-Forwarded-For when the inbound request has no client IP', async () => {
      mockReceiverResponse(validApiKeyResponse, 201);

      const request = makeSendRequest(validSendPayload);
      await worker.fetch(request, mockEnv);

      const headers = (mockReceiverFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
      expect(headers['X-Forwarded-For']).toBeUndefined();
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
        capturedTimestamp = headers['x-timestamp'];
        capturedSignature = headers['x-signature'];
        capturedBody = (init as RequestInit)?.body as string;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      });

      const request = makeSendRequest(validSendPayload);
      await worker.fetch(request, mockEnv);

      // Signed with the key ACTIVE_KEY_ID names, not SHARED_SECRET. The two fixtures hold
      // different values on purpose, so this assertion fails if the legacy fallback returns.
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
            headers: { 'content-type': 'application/json; charset=utf-8' },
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
          headers: { 'content-type': 'application/json; charset=utf-8' },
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
          headers: { 'content-type': 'application/json; charset=utf-8' },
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
          headers: { 'content-type': 'application/json; charset=utf-8' },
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

    const linesOf = (spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> =>
      spy.mock.calls.map(([line]) => JSON.parse(line as string) as Record<string, unknown>);

    it('records each forward with the key it signed with and what the receiver answered', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      mockReceiverResponse(validApiKeyResponse, 201);

      await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(linesOf(info)).toEqual([
        { event: 'sender.forwarded', level: 'info', action: 'provision_api_key', keyId: TEST_KEY_ID, receiverStatus: 201 },
      ]);
    });

    it('records one of its own refusals as a warning, with no body, token or email', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await worker.fetch(new Request('https://worker.test/send', { method: 'POST', body: 'not valid json {' }), mockEnv);

      expect(linesOf(warn)).toEqual([{ event: 'sender.json_parse_error', level: 'warning', code: 'JSON_PARSE_ERROR', status: 400 }]);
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
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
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
      expect((await response.json() as ErrorResponse).code).toBe('SIGNING_KEY_UNRESOLVED');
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
      expect((await response.json() as ErrorResponse).code).toBe('SIGNING_KEY_UNRESOLVED');
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    // CR29 step 3 unbinds SHARED_SECRET once the legacy path is proven dead. A guard that
    // required it unconditionally would turn that step into a /send outage.
    it('signs with the rotated key when ACTIVE_KEY_ID is set and SHARED_SECRET is absent', async () => {
      let capturedKeyId: string | undefined;
      mockReceiverFetch.mockImplementation(async (_url, init) => {
        capturedKeyId = ((init as RequestInit)?.headers as Record<string, string>)['x-key-id'];
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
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
      expect(body.code).toBe('SIGNING_KEY_UNRESOLVED');
      // No key id, and no hint of which one was expected.
      expect(body.error).not.toContain('v99');
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    it('returns 500 and forwards nothing when SIGNING_KEYS is malformed', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = { ...mockEnv, ACTIVE_KEY_ID: 'v2', SIGNING_KEYS: '{oops' } as unknown as Env;
      const response = await worker.fetch(makeSendRequest(validSendPayload), env);

      expect(response.status).toBe(500);
      expect((await response.json() as ErrorResponse).code).toBe('SIGNING_KEY_UNRESOLVED');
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
      const fetchSpy = vi.fn().mockRejectedValue(new Error('unexpected outbound fetch'));
      vi.stubGlobal('fetch', fetchSpy);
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
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    });
  });

  describe('CORS — OPTIONS preflight', () => {
    it('returns 204 with CORS headers for allowed origin', async () => {
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: 'https://integritystudio.ai' },
      });

      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://integritystudio.ai');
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

      const request = makeSendRequest(validSendPayload, { Origin: 'https://www.integritystudio.ai' });
      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://www.integritystudio.ai');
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

    const previewOrigin = 'https://bc710702.integritystudio-ai-c1a.pages.dev';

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
        ALLOWED_ORIGINS_JSON: JSON.stringify(['https://integritystudio.ai']),
      };
      mockReceiverResponse({ ok: true }, 200);
      const request = makeSendRequest(validSendPayload, { Origin: previewOrigin });
      const response = await worker.fetch(request, envWithCustom);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(previewOrigin);
    });

    it('rejects a non-https preview-looking origin', async () => {
      const request = makeSendRequest(validSendPayload, {
        Origin: 'http://bc710702.integritystudio-ai-c1a.pages.dev',
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(403);
      expect((await response.json() as ErrorResponse).error).toBe('forbidden');
    });

    it('rejects a lookalike host that only contains the suffix as a prefix', async () => {
      const request = makeSendRequest(validSendPayload, {
        Origin: 'https://bc710702.integritystudio-ai-c1a.pages.dev.attacker.com',
      });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(403);
      expect((await response.json() as ErrorResponse).error).toBe('forbidden');
    });

    it('rejects the bare project alias (no subdomain boundary)', async () => {
      const request = makeSendRequest(validSendPayload, {
        Origin: 'https://integritystudio-ai-c1a.pages.dev',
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
        ALLOWED_ORIGINS_JSON: JSON.stringify(['http://localhost:8081', 'https://integritystudio.ai']),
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
        ALLOWED_ORIGINS_JSON: JSON.stringify(['https://staging.integritystudio.ai', 'https://www.integritystudio.ai']),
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
      const request = makeSendRequest(validSendPayload, { Origin: 'https://integritystudio.ai' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://integritystudio.ai');
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is invalid JSON', async () => {
      const envWithBadJson: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: 'not-valid-json',
      };
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: 'https://integritystudio.ai' },
      });
      const response = await worker.fetch(request, envWithBadJson);
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://integritystudio.ai');
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is a JSON string, not an array', async () => {
      // A JSON string like `"https://attacker.com"` would previously pass as string[] and allow
      // substring matching — e.g. any origin containing that value would match .includes().
      const envWithStringJson: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify('https://integritystudio.ai'),
      };
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: 'https://integritystudio.ai' },
      });
      const response = await worker.fetch(request, envWithStringJson);
      // Falls back to hardcoded defaults, which include integritystudio.ai — still 204
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://integritystudio.ai');
    });

    it('falls back to hardcoded defaults when ALLOWED_ORIGINS_JSON is a JSON object, not an array', async () => {
      // A JSON object would previously crash every request with TypeError (no .includes method).
      const envWithObjectJson: Env = {
        ...mockEnv,
        ALLOWED_ORIGINS_JSON: JSON.stringify({ origin: 'https://integritystudio.ai' }),
      };
      const request = new Request('https://worker.test/send', {
        method: 'OPTIONS',
        headers: { Origin: 'https://integritystudio.ai' },
      });
      const response = await worker.fetch(request, envWithObjectJson);
      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://integritystudio.ai');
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
      // Build a response where the content-type header is explicitly null
      const receiverRes = new Response(JSON.stringify({ ok: true }), { status: 200 });
      // Remove content-type by constructing with no headers
      const noCtRes = new Response(receiverRes.body, { status: 200, headers: {} });
      mockReceiverFetch.mockResolvedValueOnce(noCtRes);
      const request = makeSendRequest(validSendPayload);
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      // The worker falls back to CONTENT_TYPES.JSON when content-type is null
      expect(response.headers.get('content-type')).toBeTruthy();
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
      const receiverBody = { error: 'key not found', code: 'MISSING_FIELDS' };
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
      expect(typeof data['description']).toBe('string');
      expect((data['description'] as string).length).toBeGreaterThan(0);
    });

    it('describes an inactive organization membership as something a retry cannot fix', async () => {
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'your membership of this organization is not active; no key was created', code: 'ORG_MEMBERSHIP_INACTIVE' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.status).toBe(403);
      const data = await response.json() as Record<string, unknown>;
      expect(data['description']).toContain('membership of that organization is not active');
      expect(data['description']).toContain('repeating the request cannot help');
    });

    it('prefers the description of the reason over the code\'s, and relays reason and details', async () => {
      const receiverBody = {
        error: 'too many API key requests for this account; try again in about 12 minutes',
        code: 'RATE_LIMITED',
        reason: 'rate_limit_user',
        details: { retryAfterSeconds: 700 },
      };
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify(receiverBody), { status: 429, headers: { 'content-type': 'application/json' } }),
      );

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);
      const data = await response.json() as Record<string, unknown>;

      expect(data).toMatchObject(receiverBody);
      expect(data['description']).toContain('This account asked for too many API keys');
    });

    it('falls back to the code\'s description for a reason it does not know', async () => {
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'x', code: 'QUOTA_EXCEEDED', reason: 'some_future_reason' }), {
          status: 429, headers: { 'content-type': 'application/json' },
        }),
      );

      const data = await (await worker.fetch(makeSendRequest(validSendPayload), mockEnv)).json() as Record<string, unknown>;

      expect(data['description']).toContain('Tier quota reached');
    });

    it('names every field its own validation rejects, without their values', async () => {
      const response = await worker.fetch(makeSendRequest({ ...validSendPayload, email: 'not-an-email', name: '' }), mockEnv);
      const text = await response.clone().text();
      const data = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(400);
      expect(data['reason']).toBe('request_fields_invalid');
      expect((data['details'] as { fields: string[] }).fields).toEqual(expect.arrayContaining(['email']));
      expect(text).not.toContain('not-an-email');
      expect(mockReceiverFetch).not.toHaveBeenCalled();
    });

    // The sender's own server faults (5xx) reach Sentry once, by type, with nothing from the body.
    // A 4xx is the caller's doing and anyone can send unlimited ones, so it is logged, never
    // reported (PR02): a loop of bad requests must not burn the shared Sentry quota.
    it('reports its own 5xx failures to Sentry by type, and neither 4xx nor the receiver\'s', async () => {
      const captured = vi.mocked(Sentry.captureMessage);
      captured.mockClear();

      await worker.fetch(makeSendRequest({ ...validSendPayload, email: 'not-an-email' }), mockEnv);
      mockReceiverFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
      await worker.fetch(makeSendRequest(validSendPayload), mockEnv);
      mockReceiverFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'x', code: 'QUOTA_EXCEEDED' }), { status: 429, headers: { 'content-type': 'application/json' } }),
      );
      await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(captured.mock.calls.map(([message]) => message)).toEqual(['sender.receiver_unreachable']);
      expect(captured.mock.calls[0][1]).toMatchObject({ level: 'error', tags: { code: 'INTERNAL_ERROR', status: '502' } });
      expect(JSON.stringify(captured.mock.calls)).not.toContain('not-an-email');
    });

    it('still writes a log line for a 4xx it does not report', async () => {
      const captured = vi.mocked(Sentry.captureMessage);
      captured.mockClear();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await worker.fetch(makeSendRequest({ ...validSendPayload, email: 'not-an-email' }), mockEnv);

      expect(response.status).toBe(400);
      expect(captured).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual(
        expect.objectContaining({ event: 'sender.request_fields_invalid', status: 400, level: 'warning' }),
      );
    });

    it('marks an unreachable receiver with its own reason', async () => {
      mockReceiverFetch.mockRejectedValueOnce(new TypeError('fetch failed'));

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: 'INTERNAL_ERROR', reason: 'receiver_unreachable' });
    });

    it('leaves the body unchanged when a description is already present', async () => {
      const receiverBody = { error: 'bad input', code: 'MISSING_FIELDS', description: 'already set' };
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
    });

    const rejected = async (jwt: string, env: Env = mockEnv) => {
      const response = await worker.fetch(makeSendRequest({ ...validSendPayload, jwt }), env);
      expect(mockReceiverFetch).not.toHaveBeenCalled();
      return response;
    };

    it('answers 401 and forwards nothing for a token that only has the right shape', async () => {
      const response = await rejected('eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signature');
      expect(response.status).toBe(401);
      expect((await response.json() as ErrorResponse).code).toBe('INVALID_AUTH');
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
      expect(await response.json()).toMatchObject({ reason: 'jwt_verification_unavailable' });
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
      expect((await response.json() as ErrorResponse).code).toBe('JSON_PARSE_ERROR');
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
        JSON.stringify({ error: 'slow down', code: 'RATE_LIMITED' }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '37' } },
      ));

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('37');
    });

    it('exposes Retry-After to a browser caller from an allowed origin', async () => {
      mockReceiverResponse({ ok: true });

      const response = await worker.fetch(
        makeSendRequest(validSendPayload, { origin: 'https://integritystudio.ai' }),
        mockEnv,
      );

      expect(response.headers.get('access-control-expose-headers')).toBe('Retry-After');
    });

    it('adds no Retry-After when the receiver sent none', async () => {
      mockReceiverResponse({ ok: true });

      const response = await worker.fetch(makeSendRequest(validSendPayload), mockEnv);

      expect(response.headers.has('retry-after')).toBe(false);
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

  describe('Environment Variable Validation (Regression Tests)', () => {
    // SHARED_SECRET is deliberately absent from the required list. It is still in mockEnv (the
    // signature tests need it present to prove it is not what /send signs with), but nothing
    // reads it since CR29 step 2 — listing it as required would make its removal fail a test.
    it('the outbound signing credential is present in mockEnv and SHARED_SECRET is not it', () => {
      expect(mockEnv.ACTIVE_KEY_ID).toBe(TEST_KEY_ID);
      expect(JSON.parse(mockEnv.SIGNING_KEYS!) as Record<string, string>).toHaveProperty(TEST_KEY_ID);
      expect(mockEnv).toHaveProperty('SHARED_SECRET');
      expect(mockEnv.SHARED_SECRET).not.toBe(TEST_SECRET_V2);
    });

    it('all required environment variables are present in mockEnv', () => {
      const requiredVars = ['RECEIVER', 'AUTH0_DOMAIN', 'AUTH0_AUDIENCE'];

      requiredVars.forEach((varName) => {
        expect(mockEnv).toHaveProperty(varName);
      });
    });
  });
});
