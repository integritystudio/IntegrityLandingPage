import { expect, Page } from '@playwright/test';
import {
  FLUTTER_INIT_TIMEOUT_MS,
  ROUTE_CHANGE_TIMEOUT_MS,
  ROUTE_RENDER_TIMEOUT_MS,
  SEMANTICS_CLICK_TIMEOUT_MS,
  SEMANTICS_TIMEOUT_MS,
  SCRIPT_INJECT_TIMEOUT_MS,
} from './constants';

/**
 * Wait for Flutter to fully initialize.
 *
 * Uses a deterministic approach instead of arbitrary timeouts:
 * 1. Wait for loading container to be hidden OR Flutter rendering surface to appear
 * 2. Verify Flutter is actually rendering content
 *
 * @param page - Playwright page object
 * @param timeout - Maximum time to wait in milliseconds (default: FLUTTER_INIT_TIMEOUT_MS = 120_000)
 */
export async function waitForFlutter(page: Page, timeout = FLUTTER_INIT_TIMEOUT_MS): Promise<void> {
  // Wait for Flutter rendering surface to appear.
  // Note: waitForFunction(fn, arg, options) - pass undefined as arg to avoid
  // Playwright treating the options object as a function argument.
  // We only check for the rendering surface (flutter-view/canvas), not the
  // loading container, because the production site's .flutter-ready class
  // is never applied so the loading container stays visible in the DOM
  // even after Flutter renders.
  await page.waitForFunction(
    () => {
      return !!(
        document.querySelector('flt-glass-pane') ||
        document.querySelector('flutter-view') ||
        document.querySelector('canvas')
      );
    },
    undefined,
    { timeout }
  );
}

/**
 * Assert that Flutter is rendering.
 *
 * @param page - Playwright page object
 */
export async function assertFlutterRendering(page: Page): Promise<void> {
  const hasFlutter = await page.evaluate(() => {
    return !!(
      document.querySelector('flt-glass-pane') ||
      document.querySelector('flutter-view') ||
      document.querySelector('canvas')
    );
  });
  expect(hasFlutter).toBe(true);
}

/**
 * Wait for Flutter route change to complete.
 *
 * @param page - Playwright page object
 * @param urlPattern - URL pattern to match (string or regex)
 * @param timeout - Maximum time to wait in milliseconds (default: 10000)
 */
export async function waitForRoute(
  page: Page,
  urlPattern: string | RegExp,
  timeout = ROUTE_CHANGE_TIMEOUT_MS
): Promise<void> {
  await page.waitForURL(urlPattern, { timeout });
  // Wait for Flutter to re-render after route change
  await page.waitForFunction(
    () => {
      return !!(
        document.querySelector('flt-glass-pane') ||
        document.querySelector('flutter-view') ||
        document.querySelector('canvas')
      );
    },
    undefined,
    { timeout: ROUTE_RENDER_TIMEOUT_MS }
  );
}

/**
 * Navigate to a route and wait for Flutter to load.
 *
 * @param page - Playwright page object
 * @param path - Route path to navigate to
 */
export async function navigateAndWaitForFlutter(
  page: Page,
  path: string
): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await waitForFlutter(page);
}

/**
 * Click the Flutter semantics placeholder to ensure the semantics tree is enabled.
 *
 * Belt-and-suspenders: `SemanticsBinding.instance.ensureSemantics()` in main.dart
 * enables the tree at startup, but on some browsers the placeholder click is
 * needed to fully materialise ARIA nodes in the DOM shadow tree.
 *
 * @param page - Playwright page object
 */
export async function enableFlutterSemantics(page: Page): Promise<void> {
  const placeholder = page.locator('flt-semantics-placeholder');
  if (await placeholder.count() > 0) {
    await placeholder.first().click({ force: true, timeout: SEMANTICS_CLICK_TIMEOUT_MS }).catch(() => {
      // Placeholder may not exist if semantics already active
    });
  }
}

/**
 * Wait for a Flutter semantics label to be attached to the accessibility tree.
 *
 * @param page - Playwright page object
 * @param label - Accessibility label to search for
 * @param timeout - Maximum time to wait (default: SEMANTICS_TIMEOUT_MS)
 */
export async function waitForSemantics(
  page: Page,
  label: string | RegExp,
  timeout = SEMANTICS_TIMEOUT_MS
): Promise<void> {
  await page.getByLabel(label).first().waitFor({ state: 'attached', timeout });
}

/**
 * Build a ConsentPreferences-compatible JSON string (consent_preferences.dart).
 *
 * @param analytics - Whether analytics consent is given
 * @param marketing - Whether marketing consent is given
 */
export function consentJson(analytics: boolean, marketing: boolean): string {
  return JSON.stringify({
    essential: true,
    analytics,
    marketing,
    timestamp: new Date().toISOString(),
    consentVersion: '1.0',
  });
}

/**
 * Wait until a `<script src>` containing `srcSubstring` is in the document.
 *
 * Use this for POSITIVE injection assertions instead of a fixed sleep: it returns as soon as
 * the script appears and fails with a clear timeout if it never does. A NEGATIVE assertion
 * ("never injected") has no condition to wait for and still needs a settle delay.
 */
export async function waitForScriptSrc(page: Page, srcSubstring: string, timeout = SCRIPT_INJECT_TIMEOUT_MS): Promise<void> {
  await page.waitForFunction(
    (needle) => Array.from(document.querySelectorAll('script[src]')).some((s) => (s as HTMLScriptElement).src.includes(needle)),
    srcSubstring,
    { timeout }
  );
}

/**
 * Let a Flutter canvas page run for `ms` before the next assertion.
 *
 * Use this ONLY where nothing observable changes: after a wheel, click, Tab or scroll on
 * the CanvasKit surface, a test that asserts "the app did not crash" has no DOM state to
 * wait on, and for a negative assertion ("never injected") the elapsed time IS the test.
 * Anywhere a condition exists, wait on it instead: `waitForScriptSrc`, `waitForRoute`,
 * `waitForFlutter`, or an auto-retrying `expect(locator)`.
 *
 * Two animation frames run first so the input has been processed before the clock starts.
 */
export async function settleCanvas(page: Page, ms: number): Promise<void> {
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  await page.waitForTimeout(ms);
}
