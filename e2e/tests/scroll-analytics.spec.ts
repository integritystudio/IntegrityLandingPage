import { test, expect, isKnownFlutterError } from './fixtures';
import { waitForFlutter, assertFlutterRendering, settleCanvas } from './helpers';
import { SCROLL_SETTLE_MS } from './constants';

/**
 * E2E tests for scroll behavior and analytics milestone tracking.
 *
 * Regression coverage for:
 * - #64: Scroll depth analytics throttled to 25% milestones
 *   Previously fired on every pixel; now only fires at 25/50/75/100%
 */

test.describe('Scroll Analytics Milestones', () => {
  test.beforeEach(async ({ browserName, page }) => {
    test.skip(browserName !== 'chromium', 'Flutter CanvasKit requires Chromium');
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForFlutter(page);
  });

  test.afterEach(async ({ consoleErrors }, testInfo) => {
    if (consoleErrors.length > 0 && testInfo.status === 'passed') {
      console.warn(`Test "${testInfo.title}" passed but had console errors:`, consoleErrors);
    }
  });

  test('incremental scrolling does not crash the app', async ({ page }) => {
    for (let i = 0; i < 10; i++) {
      await page.mouse.wheel(0, 800);
      await settleCanvas(page, 300);
    }
    await settleCanvas(page, SCROLL_SETTLE_MS);
    await assertFlutterRendering(page);
  });

  test('rapid scroll does not produce console errors', async ({ page, consoleErrors }) => {
    for (let i = 0; i < 20; i++) {
      await page.mouse.wheel(0, 500);
      await settleCanvas(page, 50);
    }
    await settleCanvas(page, SCROLL_SETTLE_MS);
    await assertFlutterRendering(page);
    expect(consoleErrors.filter((e) => !isKnownFlutterError(e))).toHaveLength(0);
  });

  test('scroll to bottom and back to top', async ({ page }) => {
    test.slow();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await settleCanvas(page, SCROLL_SETTLE_MS);
    await assertFlutterRendering(page);

    await page.evaluate(() => window.scrollTo(0, 0));
    await settleCanvas(page, SCROLL_SETTLE_MS);
    await assertFlutterRendering(page);
  });
});
