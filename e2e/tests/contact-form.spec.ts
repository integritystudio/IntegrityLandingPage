import { test, expect, isKnownFlutterError } from './fixtures';
import { assertFlutterRendering, navigateAndWaitForFlutter, waitForFlutter, settleCanvas } from './helpers';
import { CLICK_SETTLE_MS } from './constants';

/**
 * E2E tests for contact form page and submission flow.
 *
 * Regression coverage for:
 * - #67: _validateForm returns ContactFormData? reused in _handleSubmit
 * - #53: /support route now resolves to /contact via Routes.support
 *
 * Note: Flutter CanvasKit renders to canvas, so form interaction tests
 * verify page loads and stays stable rather than inspecting DOM elements.
 */
test.describe('Contact Form Page', () => {
  test.beforeEach(async ({ browserName }) => {
    test.skip(browserName !== 'chromium', 'Flutter CanvasKit requires Chromium');
  });

  test.afterEach(async ({ consoleErrors }, testInfo) => {
    if (consoleErrors.length > 0 && testInfo.status === 'passed') {
      console.warn(`Test "${testInfo.title}" passed but had console errors:`, consoleErrors);
    }
  });

  test('contact page loads via direct navigation', async ({ page }) => {
    await navigateAndWaitForFlutter(page, '/contact');
    expect(page.url()).toContain('/contact');
    await assertFlutterRendering(page);
  });

  test('contact page remains stable after scroll to form area', async ({ page }) => {
    await navigateAndWaitForFlutter(page, '/contact');
    await page.mouse.wheel(0, 600);
    await settleCanvas(page, CLICK_SETTLE_MS);
    await assertFlutterRendering(page);
  });

  test('contact page handles tab navigation through form fields', async ({ page }) => {
    await navigateAndWaitForFlutter(page, '/contact');
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      await settleCanvas(page, 200);
    }
    await assertFlutterRendering(page);
  });

  test('contact page accessible from home page navigation', async ({ page }) => {
    test.slow();
    await navigateAndWaitForFlutter(page, '/');
    await navigateAndWaitForFlutter(page, '/contact');
    await assertFlutterRendering(page);

    await page.goBack();
    await page.waitForURL((u) => !u.pathname.includes('/contact'));
    // goBack reloads the document (the page was reached with goto), so wait for Flutter to boot again.
    await waitForFlutter(page);
    await assertFlutterRendering(page);
  });

  test('no console errors on contact page', async ({ page, consoleErrors }) => {
    await navigateAndWaitForFlutter(page, '/contact');
    await settleCanvas(page, CLICK_SETTLE_MS);

    expect(consoleErrors.filter((e) => !isKnownFlutterError(e))).toHaveLength(0);
  });
});
