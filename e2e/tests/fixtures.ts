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
 *
 * `Failed to load resource` covers SRI-pinned beacon failures.
 * `net::ERR_BLOCKED_BY_CLIENT` is the error code Playwright's `route.abort('blockedbyclient')`
 * injects for analytics fetch/XHR that Chrome logs without the "Failed to load resource"
 * prefix; it is scoped to the specific blocked-by-client code so real app network
 * failures (ERR_FAILED, ERR_CONNECTION_REFUSED, …) are not silently suppressed.
 */
export const KNOWN_FLUTTER_ERRORS = [
  'service-worker',
  'CanvasKit',
  'Failed to load resource',
  'net::ERR_BLOCKED_BY_CLIENT',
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
 */
export const test = base.extend<{ consoleErrors: string[] }>({
  context: async ({ context }, use) => {
    await context.route(isAnalyticsUrl, (route) => route.abort('blockedbyclient'));
    await use(context);
  },
  // `auto: true` ensures the listener is attached before any beforeEach hook
  // runs, so page-load errors from navigation in beforeEach are captured.
  consoleErrors: [async ({ page }, use) => {
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await use(errors);
  }, { auto: true }],
});
