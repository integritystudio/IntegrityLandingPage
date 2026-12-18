import { test as base } from '@playwright/test';
import { ANALYTICS_HOST_SUFFIXES, GOOGLE_TAG_GATEWAY_PATH } from './constants';

export { expect } from '@playwright/test';

function isAnalyticsUrl(url: URL): boolean {
  return (
    url.pathname.startsWith(GOOGLE_TAG_GATEWAY_PATH) ||
    ANALYTICS_HOST_SUFFIXES.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))
  );
}

/**
 * Console-error patterns that are expected noise in every Flutter-web spec.
 * `Failed to load resource` covers SRI-pinned beacon failures and aborted analytics
 * requests (the fixture's `route.abort` produces "Failed to load resource: net::ERR_BLOCKED_BY_CLIENT"
 * for resource-type requests; fetch/XHR aborts log via the network panel rather than
 * the console, so they produce no console error).
 */
export const KNOWN_FLUTTER_ERRORS = [
  'service-worker',
  'CanvasKit',
  'Failed to load resource',
  'Content Security Policy directive',
  'is ignored when delivered via a <meta>',
] as const;

/** Returns true when `msg` is recognised Flutter/browser noise that every spec ignores. */
export function isKnownFlutterError(msg: string): boolean {
  return KNOWN_FLUTTER_ERRORS.some((s) => msg.includes(s));
}

/**
 * Specs run against production, so unblocked analytics would report every run as
 * real visitors. Requests are aborted rather than fulfilled empty: the Cloudflare
 * beacon is SRI-pinned and an empty body logs a digest error, whereas
 * `Failed to load resource` is already in every console-error allowlist.
 * `page.on('request')` still observes blocked requests, so consent-gating specs
 * keep their meaning.
 *
 * The `consoleErrors` fixture collects every browser console error for the
 * duration of one test so specs can assert on them without wiring their own
 * listener.  Use `isKnownFlutterError` to filter expected noise before asserting.
 *
 * The listener is attached in the `page` fixture override below, which Playwright
 * resolves before any `beforeEach` body runs.  This means navigation in `beforeEach`
 * is captured — matching the behaviour of the per-describe wiring it replaces.
 */
export const test = base.extend<{ consoleErrors: string[] }>({
  context: async ({ context }, use) => {
    await context.route(isAnalyticsUrl, (route) => route.abort('blockedbyclient'));
    await use(context);
  },
  consoleErrors: async ({}, use) => {
    await use([]);
  },
  // Override page so the console listener is attached as soon as the page fixture is
  // resolved — before any beforeEach body executes.  consoleErrors is a dependency so
  // Playwright sets up the shared array first, then this override attaches to it.
  page: async ({ page, consoleErrors }, use) => {
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await use(page);
  },
});
