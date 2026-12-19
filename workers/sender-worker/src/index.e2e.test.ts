/**
 * E2E tests for sender-worker — runs in the workerd runtime via @cloudflare/vitest-plugin.
 *
 * Uses SELF.fetch() to make real HTTP requests to the worker and fetchMock to
 * intercept outbound calls (Stripe; the Supabase org lookup is left unmocked and
 * fails best-effort), verifying the full request pipeline including routing,
 * CORS headers, body parsing, and error responses.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createAuth0JwtFixture } from "../../lib/test-helpers/auth0-jwt-stub";
import { SELF, env } from "cloudflare:test";
// `fetchMock` was removed from `cloudflare:test` in the pool's Vitest v4 line;
// `./e2e-fetch-mock` reimplements the slice of that API this suite uses.
import { fetchMock } from "./e2e-fetch-mock";
import { CORS_EXPOSE_HEADERS, ERROR_CODE, ERROR_DESCRIPTIONS, HEADER_NAMES, REASON_DESCRIPTIONS } from "./types";

// /send verifies the token (PR01), so the suite signs real RS256 tokens with a throwaway key and
// answers the JWKS request itself; every other outbound call still reaches fetchMock.
let signedJwt = "";

// The production Sentry client posts to the DSN bound in vitest.e2e.config.mts. Nothing in the
// SDK is mocked: what the tests read is the envelope that would leave the Worker.
const SENTRY_E2E_HOST = "sentry.test";
const sentryEnvelopes: string[] = [];

interface SentryEvent {
  message?: string;
  level?: string;
  environment?: string;
  tags?: Record<string, string>;
  exception?: { values?: Array<{ value?: string }> };
}

/** An envelope is newline-delimited JSON: its header, then an (item header, payload) pair per item. */
function sentryEvents(): SentryEvent[] {
  return sentryEnvelopes.flatMap((envelope) => {
    const lines = envelope.split("\n").filter((line) => line !== "");
    const events: SentryEvent[] = [];
    for (let at = 1; at + 1 < lines.length; at += 2) {
      if ((JSON.parse(lines[at]!) as { type?: string }).type !== "event") continue;
      const event = JSON.parse(lines[at + 1]!) as SentryEvent;
      // This SDK version carries a captured message as the value of a synthetic exception.
      events.push({ ...event, message: event.message ?? event.exception?.values?.[0]?.value });
    }
    return events;
  });
}

// Activate fetchMock once for the suite; reset mocks after each test
beforeAll(async () => {
  fetchMock.activate();
  const fixture = await createAuth0JwtFixture();
  signedJwt = await fixture.sign({ sub: "user123" });
  const withJwks = fixture.wrap(globalThis.fetch);
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== SENTRY_E2E_HOST) return withJwks(input, init);
    const body = init?.body;
    sentryEnvelopes.push(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array));
    return new Response("{}", { status: 200 });
  }) as typeof fetch);
  validSendPayload.jwt = signedJwt;
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

// ─── GET /health ─────────────────────────────────────────────────────────────

describe("GET /health", () => {
  it("returns 200 with ok: true and service name", async () => {
    const res = await SELF.fetch("https://worker.test/health");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; service: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("api-provisioning-sender");
  });
});

// ─── POST /send — provision_api_key ─────────────────────────────────────────

const validSendPayload = {
  action: "provision_api_key",
  jwt: "",
  name: "My API Key",
  email: "user@example.com",
  tier: "starter",
};

// POST /send uses the RECEIVER service binding (stub worker defined in vitest.e2e.config.ts),
// so no fetchMock is needed — the stub worker echoes back { ok: true, received: body }.

describe("POST /send — token verification", () => {
  it("refuses a token that only has the right shape, and never reaches the receiver", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...validSendPayload,
        jwt: "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signature",
      }),
    });
    expect(res.status).toBe(401);
    // The receiver stub echoes what it gets as `received`; a forwarded request would be a 200.
    expect(await res.json()).toMatchObject({ code: "INVALID_AUTH" });
  });
});

describe("POST /send — valid provision_api_key", () => {
  it("forwards to receiver /inbox and returns 200", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validSendPayload),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it("defaults tier to starter when absent", async () => {
    const { tier: _t, ...noTier } = validSendPayload;
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(noTier),
    });
    expect(res.status).toBe(200);
  });

  it("includes org_name when provided", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validSendPayload, org_name: "Acme Corp" }),
    });
    expect(res.status).toBe(200);
  });

  // CR29 step 2: the real receiver 401s a request with no x-key-id, and its rejection is
  // byte-identical to a forged signature — so a header that silently went missing would look
  // like an attack, not a bug. Asserted here rather than only in the unit tests because this
  // runs in workerd: it proves the header survives the actual service-binding subrequest.
  it("sends x-key-id on the forwarded request", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validSendPayload),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { keyId: string | null };
    expect(body.keyId).toBe("v2");
  });
});

// TS40: what /send does with the receiver's answer, run through the real service binding. The
// stub answers a canned response (RECEIVER_SCENARIOS in vitest.e2e.config.mts) once it has
// verified the signature, selected by `name`. The unit suite keeps the answers a real receiver
// cannot be made to give: a thrown TypeError, a thrown non-Error, a body with no content-type,
// an invalid-JSON error body.
describe("POST /send — the receiver's answer", () => {
  const PRIMARY_ORIGIN = "https://integritystudio.ai";

  const send = (overrides: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ ...validSendPayload, ...overrides }),
    });
  const scenario = (name: string, headers: Record<string, string> = {}) => send({ name: `scenario:${name}` }, headers);

  it("forwards the client IP as X-Forwarded-For, and omits it when there is none", async () => {
    const withIp = await (await send({}, { [HEADER_NAMES.CF_CONNECTING_IP]: "203.0.113.9" })).json() as { forwardedFor: string | null };
    const without = await (await send()).json() as { forwardedFor: string | null };

    expect(withIp.forwardedFor).toBe("203.0.113.9");
    expect(without.forwardedFor).toBeNull();
  });

  it("proxies a 201 key response unchanged", async () => {
    const res = await scenario("created");

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true, token: `obtk_${"a".repeat(64)}`, keyId: "key-uuid-1234", prefix: "obtk_", tier: "starter",
    });
  });

  it("passes an error without a code through unchanged", async () => {
    const res = await scenario("plain-error");

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid signature" });
  });

  describe("error-body enrichment", () => {
    const body = async (res: Response) => await res.json() as Record<string, unknown>;

    it("attaches a description for a known receiver code", async () => {
      const res = await scenario("known-code");

      expect(res.status).toBe(400);
      expect((await body(res)).description).toBe(ERROR_DESCRIPTIONS[ERROR_CODE.MISSING_FIELDS]);
    });

    it("describes an inactive organization membership as something a retry cannot fix", async () => {
      const res = await scenario("membership-inactive");

      expect(res.status).toBe(403);
      const description = (await body(res)).description;
      expect(description).toBe(ERROR_DESCRIPTIONS[ERROR_CODE.RECEIVER_ORG_MEMBERSHIP_INACTIVE]);
      expect(description).toContain("repeating the request cannot help");
    });

    it("prefers the reason's description over the code's, and relays reason and details", async () => {
      const data = await body(await scenario("rate-limited"));

      expect(data).toMatchObject({
        code: ERROR_CODE.RECEIVER_RATE_LIMITED,
        reason: "rate_limit_user",
        details: { retryAfterSeconds: 700 },
      });
      expect(data.description).toBe(REASON_DESCRIPTIONS["rate_limit_user"]);
    });

    it("falls back to the code's description for a reason it does not know", async () => {
      const data = await body(await scenario("unknown-reason"));

      expect(data.description).toBe(ERROR_DESCRIPTIONS[ERROR_CODE.RECEIVER_QUOTA_EXCEEDED]);
    });

    it("leaves a description the receiver already set", async () => {
      expect((await body(await scenario("described"))).description).toBe("already set");
    });

    it("adds nothing for an unknown code", async () => {
      const res = await scenario("unknown-code");

      expect(res.status).toBe(500);
      expect((await body(res)).description).toBeUndefined();
    });

    it("adds nothing to a 2xx, even one carrying a known code", async () => {
      const res = await scenario("success-with-code");

      expect(res.status).toBe(200);
      expect((await body(res)).description).toBeUndefined();
    });

    it("leaves a non-JSON error body alone", async () => {
      const res = await scenario("non-json");

      expect(res.status).toBe(502);
      expect(await res.text()).toBe("gateway error");
    });
  });

  describe("Retry-After", () => {
    it("passes the receiver's value through on a 429", async () => {
      const res = await scenario("rate-limited");

      expect(res.status).toBe(429);
      expect(res.headers.get(HEADER_NAMES.RETRY_AFTER)).toBe("37");
    });

    it("adds none when the receiver sent none", async () => {
      expect((await send()).headers.has(HEADER_NAMES.RETRY_AFTER)).toBe(false);
    });

    it("exposes it to a browser caller from an allowed origin", async () => {
      const res = await send({}, { origin: PRIMARY_ORIGIN });

      expect(res.headers.get("access-control-expose-headers")).toBe(CORS_EXPOSE_HEADERS);
    });
  });
});

// The receiver stub verifies signatures (see vitest.e2e.config.mts), so a green /send above now
// proves the sender's signature is one a receiver accepts. These cases prove the stub is not
// vacuous: they hit the RECEIVER binding directly with a request /send would never produce.
// Without them a stub that accepted everything would pass the whole suite.
// TS43: what reaches Sentry, with the platform's own ExecutionContext doing the flush.
describe("POST /send — Sentry reporting", () => {
  const post = async (body: unknown) => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    await res.text();
    return res.status;
  };

  // The sender's own server faults (5xx) reach Sentry, by type, with nothing from the body.
  // A 4xx is the caller's doing and anyone can send unlimited ones, so it is logged, never
  // reported (PR02). The 5xx goes last, so its arrival is what shows the others sent nothing.
  it("reports its own 5xx failures to Sentry by type, and neither 4xx nor the receiver's", async () => {
    sentryEnvelopes.length = 0;

    expect(await post({ ...validSendPayload, email: "not-an-email" })).toBe(400);
    expect(await post({ ...validSendPayload, name: "scenario:rate-limited" })).toBe(429);
    expect(await post({ ...validSendPayload, name: "scenario:throws" })).toBeGreaterThanOrEqual(500);

    await vi.waitFor(() => expect(sentryEvents().length).toBeGreaterThan(0));
    const events = sentryEvents();
    expect(events.map(({ message }) => message)).toEqual([expect.stringMatching(/^sender\.(send_failed|receiver_unreachable)$/)]);
    expect(events[0]).toMatchObject({ level: "error", environment: "dev", tags: { code: ERROR_CODE.INTERNAL_ERROR } });
    // Nothing from the request body or headers may ride along (the RequestData integration is off).
    const wire = JSON.stringify(events);
    for (const secret of ["not-an-email", "scenario:throws", validSendPayload.email, validSendPayload.jwt]) {
      expect(wire).not.toContain(secret);
    }
  });
});

describe("RECEIVER stub — rejects what /send must never send", () => {
  const KEY_ID = "v2";
  const SECRET = "e2e-rotated-secret-v2";
  // `cloudflare:test`'s `env` is typed from the worker's own `Env`, which has no RECEIVER here.
  const receiver = (env as unknown as { RECEIVER: Fetcher }).RECEIVER;
  const BODY = JSON.stringify({ action: "provision_api_key", email: "user@example.com" });

  async function sign(secret: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function inbox(overrides: { keyId?: string | null; timestamp?: string; secret?: string; body?: string; signedBody?: string } = {}) {
    const timestamp = overrides.timestamp ?? Date.now().toString();
    const body = overrides.body ?? BODY;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-timestamp": timestamp,
      "x-signature": await sign(overrides.secret ?? SECRET, `${timestamp}.${overrides.signedBody ?? body}`),
    };
    if (overrides.keyId !== null) headers["x-key-id"] = overrides.keyId ?? KEY_ID;
    return receiver.fetch("https://receiver/inbox", { method: "POST", headers, body });
  }

  it("accepts a correctly signed request (positive control)", async () => {
    const res = await inbox();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, verified: true, keyId: KEY_ID });
  });

  it.each([
    ["no x-key-id", { keyId: null }],
    ["an unknown key id", { keyId: "v9" }],
    ["a key id that is an Object.prototype member", { keyId: "constructor" }],
    ["a signature made with the wrong secret", { secret: "e2e-shared-secret" }],
    ["a body altered after signing", { signedBody: "{}" }],
    ["a timestamp older than the replay window", { timestamp: (Date.now() - 10 * 60 * 1000).toString() }],
    ["a timestamp from the future beyond the window", { timestamp: (Date.now() + 10 * 60 * 1000).toString() }],
    ["a non-numeric timestamp", { timestamp: "yesterday" }],
  ])("answers 401 for %s", async (_label, overrides) => {
    const res = await inbox(overrides);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "INVALID_SIGNATURE" });
  });
});

describe("POST /send — validation", () => {
  it("returns 400 when action is missing (treated as unknown action)", async () => {
    const { action: _a, ...noAction } = validSendPayload;
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(noAction),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("unknown action");
  });

  it("returns 400 for unknown action", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validSendPayload, action: "bad_action" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("unknown action");
  });

  it("returns 401 when jwt is missing", async () => {
    const { jwt: _j, ...noJwt } = validSendPayload;
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(noJwt),
    });
    expect(res.status).toBe(401);
    expect((await res.json() as { error: string }).error).toContain("jwt");
  });

  it("returns 400 when name is missing", async () => {
    const { name: _n, ...noName } = validSendPayload;
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(noName),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("name");
  });

  it("returns 400 when email is missing", async () => {
    const { email: _e, ...noEmail } = validSendPayload;
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(noEmail),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("email");
  });

  it("returns 400 for invalid email format", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...validSendPayload, email: "not-an-email" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("email");
  });
});

// ─── CORS — preflight ────────────────────────────────────────────────────────

describe("CORS — OPTIONS preflight", () => {
  it("returns 204 with CORS headers for allowed origin", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "OPTIONS",
      headers: { origin: "https://integritystudio.ai" },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://integritystudio.ai");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it("returns 204 without access-control-allow-origin for disallowed origin", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example.com" },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

// ─── CORS — POST requests ────────────────────────────────────────────────────

describe("CORS — POST from disallowed origin", () => {
  it("returns 403 for POST from disallowed origin", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example.com",
      },
      body: JSON.stringify(validSendPayload),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("forbidden");
  });

  it("includes access-control-allow-origin on 200 response for allowed origin", async () => {
    const res = await SELF.fetch("https://worker.test/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://integritystudio.ai",
      },
      body: JSON.stringify(validSendPayload),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://integritystudio.ai");
  });
});
