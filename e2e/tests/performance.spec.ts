import { mkdirSync, writeFileSync } from 'node:fs';
import { test, expect } from './fixtures';
import { waitForFlutter } from './helpers';
import { SCROLL_DELTA_PX, SCROLL_SETTLE_MS } from './constants';

/**
 * Landing-page scroll profile (opt-in: `PERF=1 npm run test:perf`).
 *
 * Flutter's `traceAction` / `TimelineSummary` cannot record on web, so this measures the
 * browser instead: a Chromium trace (open in https://ui.perfetto.dev or chrome://tracing),
 * plus per-frame timings sampled in the page while the landing page is wheel-scrolled.
 *
 * Numbers are only comparable run-to-run on the SAME build mode and machine. Profile a
 * release build (production, or `flutter build web --release` served locally), never
 * `flutter run`. Headless CI uses software rendering, so budgets are opt-in:
 *   PERF_MAX_P95_FRAME_MS, PERF_MAX_JANK_RATIO (fraction of frames over 2x the 60 fps budget).
 */
const FRAME_BUDGET_MS = 1000 / 60;
const SCROLL_STEPS = 20;
const MIN_FRAMES = 60;
const OUT_DIR = 'test-results/perf';

interface FrameStats {
  frames: number;
  avgMs: number;
  p95Ms: number;
  worstMs: number;
  jankRatio: number;
  longTasks: number;
  longTaskTotalMs: number;
}

/** A budget that is set but not a finite number must fail, not silently skip the check. */
function budget(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return n;
}

function summarize(deltas: number[], longTasks: number[]): FrameStats {
  const sorted = [...deltas].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  const sum = deltas.reduce((a, b) => a + b, 0);
  const janky = deltas.filter((d) => d > FRAME_BUDGET_MS * 2).length;
  return {
    frames: deltas.length,
    avgMs: deltas.length ? sum / deltas.length : 0,
    p95Ms: at(0.95),
    worstMs: sorted[sorted.length - 1] ?? 0,
    jankRatio: deltas.length ? janky / deltas.length : 0,
    longTasks: longTasks.length,
    longTaskTotalMs: longTasks.reduce((a, b) => a + b, 0),
  };
}

test.describe('Landing page scroll performance', () => {
  test.skip(!process.env.PERF, 'opt-in: set PERF=1');

  test('scroll profile', async ({ page, browser, browserName }, testInfo) => {
    test.skip(browserName !== 'chromium', 'Tracing and Flutter CanvasKit need Chromium');
    mkdirSync(OUT_DIR, { recursive: true });

    await page.addInitScript(() => {
      const w = window as unknown as { __perf: { deltas: number[]; longTasks: number[]; on: boolean } };
      w.__perf = { deltas: [], longTasks: [], on: false };
      let last = 0;
      const tick = (t: number) => {
        if (w.__perf.on && last) w.__perf.deltas.push(t - last);
        last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      try {
        new PerformanceObserver((list) => {
          if (!w.__perf.on) return;
          for (const e of list.getEntries()) w.__perf.longTasks.push(e.duration);
        }).observe({ entryTypes: ['longtask'] });
      } catch {
        // longtask entries unsupported: leave the count at zero
      }
    });

    const loadStart = Date.now();
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await waitForFlutter(page);
    const flutterReadyMs = Date.now() - loadStart;
    await page.waitForTimeout(SCROLL_SETTLE_MS);

    const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
    await page.mouse.move(viewport.width / 2, viewport.height / 2);

    const tracePath = `${OUT_DIR}/landing-scroll.trace.json`;
    let raw: { deltas: number[]; longTasks: number[] };
    await browser.startTracing(page, {
      path: tracePath,
      categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8.execute', 'blink.user_timing', 'gpu'],
    });
    try {
      await page.evaluate(() => {
        const p = (window as unknown as { __perf: { deltas: number[]; longTasks: number[]; on: boolean } }).__perf;
        p.deltas.length = 0;
        p.longTasks.length = 0;
        p.on = true;
      });

      for (let i = 0; i < SCROLL_STEPS; i++) {
        await page.mouse.wheel(0, SCROLL_DELTA_PX);
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(SCROLL_SETTLE_MS);

      raw = await page.evaluate(() => {
        const p = (window as unknown as { __perf: { deltas: number[]; longTasks: number[]; on: boolean } }).__perf;
        p.on = false;
        return { deltas: p.deltas, longTasks: p.longTasks };
      });
    } finally {
      // Always close the session, or a failed scroll leaves tracing open on the shared browser.
      await browser.stopTracing();
    }

    const stats = summarize(raw.deltas, raw.longTasks);
    const report = {
      url: page.url(),
      userAgent: await page.evaluate(() => navigator.userAgent),
      flutterReadyMs,
      scrollSteps: SCROLL_STEPS,
      scrollDeltaPx: SCROLL_DELTA_PX,
      frameBudgetMs: FRAME_BUDGET_MS,
      ...stats,
    };
    writeFileSync(`${OUT_DIR}/landing-scroll.summary.json`, JSON.stringify(report, null, 2));
    await testInfo.attach('landing-scroll.summary', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
    console.log(JSON.stringify(report, null, 2));

    // Sampling sanity: an idle page that never painted would make every budget pass vacuously.
    // The scroll plus settle lasts ~4 s; require at least a quarter of that at 60 fps.
    expect(stats.frames, 'too few frames sampled during the scroll').toBeGreaterThanOrEqual(MIN_FRAMES);

    const maxP95 = budget('PERF_MAX_P95_FRAME_MS');
    if (maxP95 !== undefined) expect(stats.p95Ms).toBeLessThanOrEqual(maxP95);
    const maxJank = budget('PERF_MAX_JANK_RATIO');
    if (maxJank !== undefined) expect(stats.jankRatio).toBeLessThanOrEqual(maxJank);
  });
});
