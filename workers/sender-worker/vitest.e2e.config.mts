import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { REPLAY_WINDOW_MS } from "../constants.ts";
import { TEST_AUTH0_AUDIENCE, TEST_AUTH0_DOMAIN } from "../lib/test-helpers/auth0-jwt-stub.ts";

/**
 * E2E config — runs the worker in the real workerd runtime via
 * @cloudflare/vitest-plugin (renamed from @cloudflare/vitest-pool-workers at 1.0.0), which is what provides the `cloudflare:test`
 * module the suite imports for `SELF` and `fetchMock`. A bare `defineConfig`
 * with no plugin cannot supply it, which is why this suite previously collected
 * zero tests.
 *
 * Note the shape: in the Vitest v4 line the pool is applied as a **Vite plugin**
 * (`cloudflareTest(...)`), not via `test.poolOptions.workers`, and there is no
 * `@cloudflare/vitest-pool-workers/config` entry point to import
 * `defineWorkersConfig` from — that export belongs to the v3 API. The package
 * ships a `vitest-v3-to-v4` codemod that performs exactly this rewrite.
 *
 * Bindings are declared here rather than sourced from Doppler or wrangler.toml
 * so the suite is hermetic: every outbound call is intercepted by `fetchMock`,
 * so the values only have to match the hosts the suite mocks, and no real
 * credential or deployed service is ever contacted.
 */

/** Compatibility settings mirror wrangler.toml so behaviour matches production. */
const COMPATIBILITY_DATE = "2026-03-19";
const COMPATIBILITY_FLAGS = ["nodejs_compat"];

/** Host of the e2e Sentry DSN; `index.e2e.test.ts` answers it with the same literal. */
const SENTRY_E2E_HOST = "sentry.test";

const RECEIVER_STUB_NAME = "receiver-stub";

/** The active key id and its secret. `/send` cannot sign without both (CR29 step 2). */
const E2E_KEY_ID = "v2";
const E2E_SIGNING_KEYS = JSON.stringify({ [E2E_KEY_ID]: "e2e-rotated-secret-v2" });

/**
 * `fetchMock` intercepts global fetch, not service bindings, so `/send`'s RECEIVER hop needs a
 * real worker to talk to. This stub plays the receiver's side of the wire contract rather than
 * echoing blindly: it looks `x-key-id` up in the same key map the sender signs from, checks
 * `x-timestamp` against the production replay window, and verifies `x-signature` as
 * HMAC-SHA256 over `<timestamp>.<body>` with `crypto.subtle.verify` (constant-time). Anything
 * else is the same 401, whatever the cause — the real receiver's rejections are deliberately
 * indistinguishable so key ids cannot be enumerated.
 *
 * Without this, a sender that signed the wrong string, or sent a stale timestamp, still got a
 * 200 here: the suite's own signature helper mirrored the sender's algorithm, so the two could
 * be wrong together. This is a re-implementation of the contract, not the receiver itself —
 * the real one lives in observability-toolkit — but it is written independently of the
 * sender's signing code.
 *
 * A verified request is answered `{ ok: true, received: body, keyId, verified: true,
 * forwardedFor }`, which is what the suite's `/send` cases assert against; a `name` that is a key
 * of `RECEIVER_SCENARIOS` gets that canned answer instead, after the same verification. The echoed `keyId` lets the suite prove the
 * header survives the real service-binding subrequest in workerd.
 */
/**
 * What the stub answers, once the signature has verified, when a request's `name` is one of
 * these keys instead of an ordinary name (TS40). Every case a unit test used to fake with a
 * `vi.fn` receiver now runs through the real service binding: the answer crosses a `Fetcher`,
 * its body and headers are re-read by `forwardToReceiver`, and the browser-facing headers are
 * added on top. The codes are literals: importing the sender's table here makes Vite warn about
 * loading `src/types.ts` as CommonJS, and the suite's description assertions (looked up by the
 * sender's own constants) fail if a renamed code leaves a scenario describing nothing.
 */
const RECEIVER_SCENARIOS = {
  "scenario:created": {
    status: 201,
    json: { ok: true, token: "obtk_" + "a".repeat(64), keyId: "key-uuid-1234", prefix: "obtk_", tier: "starter" },
  },
  "scenario:plain-error": { status: 401, json: { error: "invalid signature" } },
  "scenario:known-code": { status: 400, json: { error: "key not found", code: "MISSING_FIELDS" } },
  "scenario:membership-inactive": {
    status: 403,
    json: { error: "your membership of this organization is not active; no key was created", code: "ORG_MEMBERSHIP_INACTIVE" },
  },
  "scenario:rate-limited": {
    status: 429,
    json: {
      error: "too many API key requests for this account; try again in about 12 minutes",
      code: "RATE_LIMITED",
      reason: "rate_limit_user",
      details: { retryAfterSeconds: 700 },
    },
    headers: { "retry-after": "37" },
  },
  "scenario:unknown-reason": {
    status: 429,
    json: { error: "x", code: "QUOTA_EXCEEDED", reason: "some_future_reason" },
  },
  "scenario:described": {
    status: 400,
    json: { error: "bad input", code: "MISSING_FIELDS", description: "already set" },
  },
  "scenario:unknown-code": { status: 500, json: { error: "something obscure", code: "TOTALLY_UNKNOWN_CODE_XYZ" } },
  "scenario:success-with-code": {
    status: 200,
    json: { ok: true, code: "MISSING_FIELDS" },
  },
  // The only way to make the sender fail on its own side (5xx) from a request: the stub throws,
  // so the service-binding fetch rejects.
  "scenario:throws": { throws: true },
  "scenario:non-json": { status: 502, text: "gateway error", headers: { "content-type": "text/plain" } },
};

const RECEIVER_STUB_SCRIPT = `
const KEYS = ${E2E_SIGNING_KEYS};
const SCENARIOS = ${JSON.stringify(RECEIVER_SCENARIOS)};
const REPLAY_WINDOW_MS = ${REPLAY_WINDOW_MS};
const reject = () => Response.json({ error: "Invalid signature", code: "INVALID_SIGNATURE" }, { status: 401 });

function fromHex(hex) {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null;
  return Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16));
}

export default {
  async fetch(request) {
    const keyId = request.headers.get("x-key-id");
    const timestamp = request.headers.get("x-timestamp") ?? "";
    const signature = fromHex(request.headers.get("x-signature") ?? "");
    const secret = keyId !== null && Object.hasOwn(KEYS, keyId) ? KEYS[keyId] : undefined;
    const age = Math.abs(Date.now() - Number(timestamp));
    if (secret === undefined || signature === null || !/^\\d+$/.test(timestamp) || !(age <= REPLAY_WINDOW_MS)) {
      return reject();
    }

    const raw = await request.text();
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    );
    const ok = await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(timestamp + "." + raw));
    if (!ok) return reject();

    let received = {};
    try { received = JSON.parse(raw); } catch {}
    const scenario = Object.hasOwn(SCENARIOS, received.name) ? SCENARIOS[received.name] : undefined;
    if (scenario?.throws) throw new Error("receiver stub threw");
    if (scenario !== undefined) {
      const headers = scenario.headers ?? {};
      return scenario.text !== undefined
        ? new Response(scenario.text, { status: scenario.status, headers })
        : Response.json(scenario.json, { status: scenario.status, headers });
    }
    return Response.json({
      ok: true, received, keyId, verified: true,
      forwardedFor: request.headers.get("x-forwarded-for"),
    });
  },
};
`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "src/index.ts",
      miniflare: {
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: COMPATIBILITY_FLAGS,
        bindings: {
          // Never read — nothing falls back to it since CR29 step 2, and production unbound it
          // 2026-08-03 (CR29 closed). Kept here, and kept different from the SIGNING_KEYS entry,
          // so the suite proves the legacy credential is unreachable while PRESENT rather than
          // merely absent. Removing it would weaken that proof; do not tidy it out.
          SHARED_SECRET: "e2e-shared-secret",
          SIGNING_KEYS: E2E_SIGNING_KEYS,
          ACTIVE_KEY_ID: E2E_KEY_ID,
          // What /send verifies the token against (PR01). The suite signs its own tokens with
          // the fixture in lib/test-helpers and serves the matching JWKS through fetchMock.
          AUTH0_DOMAIN: TEST_AUTH0_DOMAIN,
          AUTH0_AUDIENCE: TEST_AUTH0_AUDIENCE,
          STRIPE_SECRET_KEY: "sk_test_e2e",
          // Must cover every tier the suite requests checkout for.
          STRIPE_PLAN_TO_PRICE_JSON: JSON.stringify({
            starter: "price_e2e_starter",
            growth: "price_e2e_growth",
            pro: "price_e2e_pro",
            enterprise: "price_e2e_enterprise",
          }),
          APP_BASE_URL: "https://app.e2e.test",
          // The real Sentry client posts here; the suite's fetch stub records the envelopes.
          SENTRY_DSN: `https://0123456789abcdef0123456789abcdef@${SENTRY_E2E_HOST}/4501`,
          // Read by the SDK itself. Without it every test event is tagged `production`.
          SENTRY_ENVIRONMENT: "dev",
        },
        serviceBindings: { RECEIVER: RECEIVER_STUB_NAME },
        workers: [
          {
            name: RECEIVER_STUB_NAME,
            modules: true,
            script: RECEIVER_STUB_SCRIPT,
            compatibilityDate: COMPATIBILITY_DATE,
          },
        ],
      },
    }),
  ],
  test: {
    include: ["src/**/*.e2e.test.ts"],
  },
});
