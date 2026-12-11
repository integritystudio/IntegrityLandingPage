import { describe, it, expect, vi } from 'vitest';
import { QuotaDurableObject } from './quota';
import { MockStorage, stubDurableObjectState } from '../../../lib/test-helpers/durable-object-state-stub';

interface QuotaState {
  orgId: string;
  planKey: string;
  quotaVersion: number;
  minuteLimit: number;
  monthlyLimit: number | null;
  minuteUsedAt: number;
  minuteUsed: number;
  monthlyUsed: number;
  lastMonthlyResetAt: number;
  seenRequestIds: Record<string, number>;
}

/** A DO over `storage`; pass a pre-seeded one to simulate a fresh instance loading state. */
function makeDO(storage = new MockStorage()): { do_: QuotaDurableObject; storage: MockStorage } {
  return { do_: new QuotaDurableObject(stubDurableObjectState(storage)), storage };
}

/** Seed storage with a complete quota state record. */
async function seedQuota(storage: MockStorage, overrides: Partial<QuotaState> = {}): Promise<void> {
  const base: QuotaState = {
    orgId: 'org-1',
    planKey: 'starter',
    quotaVersion: 1,
    minuteLimit: 60,
    monthlyLimit: 10000,
    minuteUsedAt: Date.now() - 70_000, // expired minute window (forces reset)
    minuteUsed: 0,
    monthlyUsed: 0,
    lastMonthlyResetAt: Date.now(),
    seenRequestIds: {},
  };
  await storage.put('quota', { ...base, ...overrides });
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

const BASE = 'http://quota.local';
/** Always inside an earlier calendar month, whatever today's date. */
const FORTY_DAYS_MS = 40 * 24 * 60 * 60 * 1000;

function checkReq(overrides: Partial<{
  orgId: string;
  metricKey: string;
  units: number;
  requestId: string;
  planKey: string;
  quotaVersion: number;
  chargeMonthly: boolean;
}> = {}): Request {
  const body = {
    orgId: 'org-1',
    metricKey: 'requests',
    units: 1,
    requestId: crypto.randomUUID(),
    planKey: 'starter',
    quotaVersion: 1,
    ...overrides,
  };
  return new Request(`${BASE}/check-and-reserve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function releaseReq(requestId: string, orgId = 'org-1'): Request {
  return new Request(`${BASE}/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgId, requestId }),
  });
}

function flushReq(): Request {
  return new Request(`${BASE}/flush-usage`, { method: 'POST' });
}

function statusReq(): Request {
  return new Request(`${BASE}/status`, { method: 'GET' });
}

interface StatusBody {
  orgId: string;
  planKey: string;
  minuteLimit: number;
  monthlyLimit: number | null;
  minuteUsed: number;
  monthlyUsed: number;
}

async function statusOf(do_: QuotaDurableObject): Promise<StatusBody> {
  return await (await do_.fetch(statusReq())).json() as StatusBody;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('QuotaDurableObject', () => {
  describe('unknown routes', () => {
    it('returns 404 for unknown path', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(new Request(`${BASE}/unknown`, { method: 'GET' }));
      expect(res.status).toBe(404);
    });
  });

  describe('checkAndReserve — validation', () => {
    it('returns 400 when required fields are missing', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(new Request(`${BASE}/check-and-reserve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: 'org-1' }),
      }));
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBeTruthy();
    });

    it('returns 400 on malformed JSON body', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(new Request(`${BASE}/check-and-reserve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'not-json',
      }));
      expect(res.status).toBe(400);
    });
  });

  describe('checkAndReserve — default quota initialisation', () => {
    it('initialises free plan from DEFAULT_QUOTAS when org is new', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(checkReq({ planKey: 'starter' }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean; remainingMinute: number; remainingMonthly: number };
      expect(body.allowed).toBe(true);
      expect(body.remainingMinute).toBe(59); // 60 - 1
      expect(body.remainingMonthly).toBe(9999); // 10000 - 1
    });

    it('initialises growth plan limits (600 rpm, 500k monthly)', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(checkReq({ planKey: 'growth' }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean; remainingMinute: number; remainingMonthly: number };
      expect(body.remainingMinute).toBe(599);
      expect(body.remainingMonthly).toBe(499999);
    });

    it('falls back to free-plan limits for unknown plan keys', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(checkReq({ planKey: 'unknown-plan' }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean; remainingMinute: number };
      expect(body.allowed).toBe(true);
      expect(body.remainingMinute).toBe(59); // free fallback: 60 rpm
    });
  });

  describe('checkAndReserve — minute limit', () => {
    it('allows requests below the minute limit', async () => {
      const { do_ } = makeDO();
      for (let i = 0; i < 59; i++) {
        const res = await do_.fetch(checkReq());
        expect(res.status).toBe(200);
      }
    });

    it('rejects the request that exceeds the minute limit with reason "minute_limit"', async () => {
      const { do_ } = makeDO();
      for (let i = 0; i < 60; i++) {
        await do_.fetch(checkReq());
      }
      const res = await do_.fetch(checkReq());
      expect(res.status).toBe(429);
      const body = await res.json() as { allowed: boolean; reason: string; remainingMinute: number };
      expect(body.allowed).toBe(false);
      expect(body.reason).toBe('minute_limit');
      expect(body.remainingMinute).toBe(0);
    });

    it('returns 429 at exact boundary (minuteUsed + units > minuteLimit)', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { minuteUsed: 60, minuteUsedAt: Date.now() });
      const res = await do_.fetch(checkReq({ units: 1 }));
      expect(res.status).toBe(429);
      const body = await res.json() as { reason: string };
      expect(body.reason).toBe('minute_limit');
    });

    it('resets minuteUsed after the 60-second window expires', async () => {
      const { do_ } = makeDO();
      for (let i = 0; i < 60; i++) {
        await do_.fetch(checkReq());
      }
      const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      try {
        const res = await do_.fetch(checkReq());
        expect(res.status).toBe(200);
        const body = await res.json() as { allowed: boolean };
        expect(body.allowed).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // CR59: feeds Retry-After and the RateLimit `t=` field.
  describe('checkAndReserve — minute window reset time', () => {
    const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);

    async function resetsInAfter(elapsedMs: number, minuteUsed: number): Promise<{ status: number; resetsIn: number }> {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        const { do_, storage } = makeDO();
        await seedQuota(storage, { minuteUsed, minuteUsedAt: NOW - elapsedMs });
        const res = await do_.fetch(checkReq());
        const body = await res.json() as { minuteWindowResetsIn: number };
        return { status: res.status, resetsIn: body.minuteWindowResetsIn };
      } finally {
        spy.mockRestore();
      }
    }

    it('reports the seconds left in the window on a minute_limit 429', async () => {
      const ELAPSED_MS = 15_000;
      const { status, resetsIn } = await resetsInAfter(ELAPSED_MS, 60);
      expect(status).toBe(429);
      expect(resetsIn).toBe(45);
    });

    it('rounds a partial second up, so a client never retries early', async () => {
      const ELAPSED_MS = 20_500; // 39.5 s left
      const { status, resetsIn } = await resetsInAfter(ELAPSED_MS, 0);
      expect(status).toBe(200);
      expect(resetsIn).toBe(40);
    });
  });

  describe('checkAndReserve — monthly limit', () => {
    it('rejects when monthly limit is exceeded with reason "monthly_limit"', async () => {
      const { do_, storage } = makeDO();
      // Seed: 1 unit below limit; minute window already expired so minute check passes.
      await seedQuota(storage, { monthlyUsed: 9999, minuteUsedAt: Date.now() - 70_000 });
      const res = await do_.fetch(checkReq({ units: 2 })); // 9999 + 2 > 10000
      expect(res.status).toBe(429);
      const body = await res.json() as { allowed: boolean; reason: string; remainingMonthly: number };
      expect(body.allowed).toBe(false);
      expect(body.reason).toBe('monthly_limit');
      expect(body.remainingMonthly).toBe(1); // 10000 - 9999
    });

    // The minute check runs first, so a caller over both limits is told to wait a minute;
    // the retry after it is then refused for the month.
    it('reports the minute limit when the minute and the month are both used up', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { minuteUsed: 60, minuteUsedAt: Date.now(), monthlyUsed: 10000 });
      const res = await do_.fetch(checkReq());
      expect(res.status).toBe(429);
      expect((await res.json() as { reason: string }).reason).toBe('minute_limit');
    });

    it('resets monthly counter automatically on month boundary', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, {
        monthlyUsed: 10000,
        lastMonthlyResetAt: Date.now() - FORTY_DAYS_MS,
        minuteUsedAt: Date.now() - 70_000,
      });
      const res = await do_.fetch(checkReq({ units: 1 }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean };
      expect(body.allowed).toBe(true);
    });
  });

  describe('checkAndReserve — monthly counting after a rollover', () => {
    // Without recording the reset, every request of the new month would zero the counter
    // again, and no org would ever reach its monthly limit.
    it('counts every request after the rollover, not just the first', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 9000, lastMonthlyResetAt: Date.now() - FORTY_DAYS_MS });
      await do_.fetch(checkReq());
      await do_.fetch(checkReq());
      const body = await statusOf(do_);
      expect(body.monthlyUsed).toBe(2);
    });
  });

  describe('checkAndReserve — enterprise plan (unlimited monthly)', () => {
    it('allows requests when monthly limit is null (enterprise)', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(checkReq({ planKey: 'enterprise', units: 5000 }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean; remainingMonthly: null };
      expect(body.allowed).toBe(true);
      expect(body.remainingMonthly).toBeNull();
    });

    it('still enforces minute limit for enterprise plan', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, {
        planKey: 'enterprise',
        minuteLimit: 6000,
        monthlyLimit: null,
        minuteUsed: 6000,
        minuteUsedAt: Date.now(), // fresh window — would not expire
      });
      const res = await do_.fetch(checkReq({ planKey: 'enterprise', units: 1, quotaVersion: 1 }));
      expect(res.status).toBe(429);
      const body = await res.json() as { reason: string };
      expect(body.reason).toBe('minute_limit');
    });
  });

  describe('checkAndReserve — idempotency', () => {
    it('allows a duplicate requestId without double-counting usage', async () => {
      const { do_, storage } = makeDO();
      const requestId = crypto.randomUUID();
      const now = Date.now();

      // Seed storage with the requestId already in seenRequestIds and minuteUsed=5.
      // This simulates the state after a prior request was made and persisted.
      await seedQuota(storage, {
        minuteUsed: 5,
        minuteUsedAt: now,
        seenRequestIds: { [requestId]: now },
      });

      // Duplicate submission — should be allowed without counting again.
      const res = await do_.fetch(checkReq({ requestId }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean };
      expect(body.allowed).toBe(true);

      // minuteUsed must remain 5 — no double-count.
      const status = await statusOf(do_);
      expect(status.minuteUsed).toBe(5);
    });

    it('treats expired requestIds as new (past 5-minute TTL)', async () => {
      const { do_, storage } = makeDO();
      const oldRequestId = crypto.randomUUID();
      const fiveMinAgo = Date.now() - 6 * 60_000;

      // Seed storage with an old seenRequestId that is past the TTL.
      await seedQuota(storage, {
        seenRequestIds: { [oldRequestId]: fiveMinAgo },
        minuteUsed: 5,
        minuteUsedAt: Date.now(),
      });

      // Send a new unique request to trigger cleanup, then confirm minuteUsed state.
      await do_.fetch(checkReq()); // triggers cleanup of old ids; minuteUsed = 6

      const statusBefore = await statusOf(do_);
      const usedBefore = statusBefore.minuteUsed;

      // Re-submit the old requestId — should be treated as new (not idempotent).
      await do_.fetch(checkReq({ requestId: oldRequestId }));

      const statusAfter = await statusOf(do_);
      expect(statusAfter.minuteUsed).toBe(usedBefore + 1);
    });
  });

  describe('checkAndReserve — quotaVersion bump', () => {
    it('resets minute counter and applies new plan limits when quotaVersion is bumped', async () => {
      const { do_, storage } = makeDO();
      // Seed: exhausted free plan at version 1.
      await seedQuota(storage, {
        planKey: 'starter',
        quotaVersion: 1,
        minuteLimit: 60,
        monthlyLimit: 10000,
        minuteUsed: 60,
        monthlyUsed: 9990,
        minuteUsedAt: Date.now(), // fresh window
      });
      // Bump version to 2 and upgrade to growth plan.
      const res = await do_.fetch(checkReq({ planKey: 'growth', quotaVersion: 2 }));
      expect(res.status).toBe(200);
      const body = await res.json() as { allowed: boolean; remainingMinute: number; remainingMonthly: number };
      expect(body.allowed).toBe(true);
      expect(body.remainingMinute).toBe(599); // growth 600 rpm - 1 (minute reset on bump)
      // monthlyUsed is preserved (9990 + 1 = 9991) so plan cycling cannot evade monthly limits.
      // remainingMonthly reflects the new growth limit (500000) minus carried-over usage.
      expect(body.remainingMonthly).toBe(500000 - 9991);
    });

    it('preserves monthlyUsed on quotaVersion bump to prevent quota evasion by plan cycling', async () => {
      const { do_, storage } = makeDO();
      // Seed: one slot below the monthly limit at version 1.
      // With monthlyLimit = 10000 and check being `> limit`, we need 10000 used before a request
      // is blocked (the 10001st request). Start at 9999 so the version-bump request uses the
      // last slot (9999 → 10000) and the very next request is blocked (10001 > 10000).
      await seedQuota(storage, {
        planKey: 'starter',
        quotaVersion: 1,
        minuteLimit: 60,
        monthlyLimit: 10000,
        minuteUsed: 10,
        monthlyUsed: 9999,
        minuteUsedAt: Date.now(),
      });
      // Bump to version 2, staying on starter — monthlyUsed should NOT reset.
      // This request uses the last slot: 9999 → 10000.
      await do_.fetch(checkReq({ planKey: 'starter', quotaVersion: 2 }));
      // Next request exceeds limit: 10000 + 1 = 10001 > 10000 → blocked.
      const res = await do_.fetch(checkReq({ planKey: 'starter', quotaVersion: 2 }));
      const body = await res.json() as { allowed: boolean };
      expect(body.allowed).toBe(false);
    });

    it('does not reset counters when quotaVersion is unchanged', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, {
        quotaVersion: 1,
        minuteUsed: 30,
        minuteUsedAt: Date.now(), // fresh window
      });
      const res = await do_.fetch(checkReq({ quotaVersion: 1 }));
      const body = await res.json() as { remainingMinute: number };
      expect(body.remainingMinute).toBe(29); // 60 - 30 - 1
    });

    it('applies a different planKey at the same quotaVersion (CR37 billing gate)', async () => {
      const { do_, storage } = makeDO();
      // Seed: an org initialised on enterprise limits whose version never moved.
      await seedQuota(storage, {
        planKey: 'enterprise',
        quotaVersion: 1,
        minuteLimit: 6000,
        monthlyLimit: null,
        monthlyUsed: 20000,
        minuteUsedAt: Date.now(),
      });
      // The gateway now derives starter for it at the same version.
      const res = await do_.fetch(checkReq({ planKey: 'starter', quotaVersion: 1 }));
      const body = await res.json() as { allowed: boolean; reason?: string };
      expect(body.allowed).toBe(false);
      expect(body.reason).toBe('monthly_limit');
    });

    it('ignores a different planKey from a lower quotaVersion (stale read)', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, {
        planKey: 'growth',
        quotaVersion: 2,
        minuteLimit: 600,
        monthlyLimit: 500000,
        monthlyUsed: 20000,
        minuteUsedAt: Date.now(),
      });
      const res = await do_.fetch(checkReq({ planKey: 'starter', quotaVersion: 1 }));
      const body = await res.json() as { allowed: boolean; remainingMonthly: number };
      expect(body.allowed).toBe(true);
      expect(body.remainingMonthly).toBe(500000 - 20001);
    });
  });

  describe('/flush-usage (removed, CR45)', () => {
    it('is not a route: it answers 404 and leaves the monthly counter alone', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 5 });

      const res = await do_.fetch(flushReq());

      expect(res.status).toBe(404);
      const status = await statusOf(do_);
      expect(status.monthlyUsed).toBe(5);
    });
  });

  describe('checkAndReserve — uncharged reads (CR58)', () => {
    it('counts toward the minute window but not the month', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 5 });
      const res = await do_.fetch(checkReq({ chargeMonthly: false }));
      expect(res.status).toBe(200);
      const status = await statusOf(do_);
      expect(status.minuteUsed).toBe(1);
      expect(status.monthlyUsed).toBe(5);
    });

    it('admits the read when the month is exhausted, so the org can still see its usage', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 10000 });
      expect((await do_.fetch(checkReq({ chargeMonthly: false }))).status).toBe(200);
      expect((await do_.fetch(checkReq())).status).toBe(429);
    });

    it('does not count a retried read (same requestId) twice', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 5 });
      const requestId = crypto.randomUUID();
      await do_.fetch(checkReq({ requestId, chargeMonthly: false }));
      const retry = await do_.fetch(checkReq({ requestId, chargeMonthly: false }));
      expect(retry.status).toBe(200);
      const status = await statusOf(do_);
      expect(status.minuteUsed).toBe(1);
      expect(status.monthlyUsed).toBe(5);
    });

    it('still enforces the minute limit', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { minuteUsed: 60, minuteUsedAt: Date.now() });
      const res = await do_.fetch(checkReq({ chargeMonthly: false }));
      expect(res.status).toBe(429);
      expect((await res.json() as { reason: string }).reason).toBe('minute_limit');
    });

    it('applies a month rollover and a plan change, so the /status read after it is current', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 9000, lastMonthlyResetAt: Date.now() - FORTY_DAYS_MS });
      const res = await do_.fetch(checkReq({ chargeMonthly: false, planKey: 'growth', quotaVersion: 2 }));
      // Read from the check's own answer: /status rolls the month over by itself, so it
      // cannot show that the check did.
      expect((await res.json() as { remainingMonthly: number }).remainingMonthly).toBe(500000);
      const status = await statusOf(do_);
      expect(status.monthlyUsed).toBe(0);
      expect(status.planKey).toBe('growth');
      expect(status.monthlyLimit).toBe(500000);
    });
  });

  describe('/status', () => {
    it('reports the new month on its own, before any request of it (CR58)', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 9000, lastMonthlyResetAt: Date.now() - FORTY_DAYS_MS });
      const body = await statusOf(do_);
      expect(body.monthlyUsed).toBe(0);
    });

    it('returns { status: "uninitialized" } before any request', async () => {
      const { do_ } = makeDO();
      const res = await do_.fetch(statusReq());
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string };
      expect(body.status).toBe('uninitialized');
    });

    it('returns current quota state after initialisation', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { minuteUsed: 3, monthlyUsed: 3 });
      const res = await do_.fetch(statusReq());
      expect(res.status).toBe(200);
      const body = await res.json() as {
        orgId: string;
        planKey: string;
        minuteLimit: number;
        monthlyLimit: number;
        minuteUsed: number;
        monthlyUsed: number;
      };
      expect(body.orgId).toBe('org-1');
      expect(body.planKey).toBe('starter');
      expect(body.minuteLimit).toBe(60);
      expect(body.monthlyLimit).toBe(10000);
      expect(body.minuteUsed).toBe(3);
      expect(body.monthlyUsed).toBe(3);
    });
  });

  describe('storage persistence', () => {
    it('restores quota state from storage on second instance', async () => {
      const storage = new MockStorage();

      // State persisted by an earlier instance (the flush route that used to force a
      // save here was deleted, CR45).
      await storage.put('quota', {
        orgId: 'org-1', planKey: 'starter', quotaVersion: 1,
        minuteLimit: 60, monthlyLimit: 10000,
        minuteUsedAt: Date.now() - 70_000, minuteUsed: 0,
        monthlyUsed: 42, lastMonthlyResetAt: Date.now(), seenRequestIds: {},
      });

      // A fresh instance should load it rather than start empty.
      const { do_: do2 } = makeDO(storage);
      const body = await statusOf(do2);
      expect(body.orgId).toBe('org-1');
      expect(body.monthlyUsed).toBe(42);
    });

    it('backfills missing fields on legacy stored state', async () => {
      const storage = new MockStorage();
      // Simulate stored state without lastMonthlyResetAt or seenRequestIds.
      await storage.put('quota', {
        orgId: 'org-1', planKey: 'starter', quotaVersion: 1,
        minuteLimit: 60, monthlyLimit: 10000,
        minuteUsedAt: Date.now() - 70_000, minuteUsed: 0, monthlyUsed: 0,
      });
      const { do_ } = makeDO(storage);
      const res = await do_.fetch(checkReq());
      expect(res.status).toBe(200);
    });

    // State stored before lastMonthlyResetAt existed reads as an epoch reset: an earlier
    // month, so the counter starts over, rather than an invalid date that throws.
    it('/status reads legacy stored state with no lastMonthlyResetAt as an earlier month', async () => {
      const storage = new MockStorage();
      await storage.put('quota', {
        orgId: 'org-1', planKey: 'starter', quotaVersion: 1,
        minuteLimit: 60, monthlyLimit: 10000,
        minuteUsedAt: Date.now() - 70_000, minuteUsed: 0, monthlyUsed: 42,
      });
      const { do_ } = makeDO(storage);

      const body = await statusOf(do_);

      expect(body.monthlyUsed).toBe(0);
    });
  });

  describe('alarm — flush on eviction', () => {
    it('schedules an alarm after each quota update so counts survive eviction', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 0 });

      expect(storage.scheduledAlarmAt).toBeNull();
      await do_.fetch(checkReq());
      expect(storage.scheduledAlarmAt).not.toBeNull();
      // Alarm should fire within the next 10 seconds.
      expect(storage.scheduledAlarmAt).toBeGreaterThan(Date.now());
      expect(storage.scheduledAlarmAt).toBeLessThanOrEqual(Date.now() + 11_000);
    });

    it('alarm handler persists in-memory quota to storage', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 5 });

      // Process a request — updates in-memory quota but may not have persisted yet.
      await do_.fetch(checkReq({ planKey: 'starter', quotaVersion: 1 }));

      // Corrupt storage to simulate eviction loss (clear persisted state).
      await storage.delete('quota');
      expect(await storage.get('quota')).toBeUndefined();

      // Alarm fires — should re-persist in-memory state.
      await do_.alarm();

      const persisted = await storage.get<{ monthlyUsed: number }>('quota');
      expect(persisted).not.toBeUndefined();
      // monthlyUsed should be 5 (seeded) + 1 (request) = 6.
      expect(persisted?.monthlyUsed).toBe(6);
    });

    it('alarm does not persist if quota was never initialised', async () => {
      const { do_, storage } = makeDO();
      // No seedQuota — DO has no in-memory quota.
      await do_.alarm();
      // Storage should remain empty (nothing to flush).
      expect(await storage.get('quota')).toBeUndefined();
    });

    it('multiple requests within 10 s window do not reschedule the alarm', async () => {
      const { do_, storage } = makeDO();
      await seedQuota(storage, { monthlyUsed: 0 });

      await do_.fetch(checkReq());
      const firstAlarm = storage.scheduledAlarmAt;
      expect(firstAlarm).not.toBeNull();

      // Second request — alarmArmed is still true, so scheduledAlarmAt must not change.
      await do_.fetch(checkReq({ requestId: 'req-2' }));
      expect(storage.scheduledAlarmAt).toBe(firstAlarm);
    });
  });
});

// observability-toolkit docs/reliability/error-and-limit-handling.md § 3: a call that failed is not charged.
describe('QuotaDurableObject — release', () => {
  const TEN = 10;

  it('gives back the minute and monthly units a reservation counted', async () => {
    const { do_ } = makeDO();
    const requestId = crypto.randomUUID();
    await do_.fetch(checkReq({ requestId, units: TEN }));

    const res = await do_.fetch(releaseReq(requestId));

    expect(await res.json()).toEqual({ released: true, units: TEN, minute: true, monthly: true });
    expect(await statusOf(do_)).toMatchObject({ minuteUsed: 0, monthlyUsed: 0 });
  });

  it('gives back only what that reservation took, leaving the others counted', async () => {
    const { do_ } = makeDO();
    const kept = crypto.randomUUID();
    const failed = crypto.randomUUID();
    await do_.fetch(checkReq({ requestId: kept, units: 3 }));
    await do_.fetch(checkReq({ requestId: failed, units: TEN }));

    await do_.fetch(releaseReq(failed));

    expect(await statusOf(do_)).toMatchObject({ minuteUsed: 3, monthlyUsed: 3 });
  });

  it('gives back nothing a second time, and counts a retry under the same requestId afresh', async () => {
    const { do_ } = makeDO();
    const requestId = crypto.randomUUID();
    await do_.fetch(checkReq({ requestId, units: TEN }));
    await do_.fetch(releaseReq(requestId));

    const again = await (await do_.fetch(releaseReq(requestId))).json();
    await do_.fetch(checkReq({ requestId, units: TEN }));

    expect(again).toEqual({ released: false });
    expect(await statusOf(do_)).toMatchObject({ minuteUsed: TEN, monthlyUsed: TEN });
  });

  it('gives back nothing for an unknown requestId or another org', async () => {
    const { do_ } = makeDO();
    const requestId = crypto.randomUUID();
    await do_.fetch(checkReq({ requestId, units: TEN }));

    const unknown = await (await do_.fetch(releaseReq(crypto.randomUUID()))).json();
    const otherOrg = await (await do_.fetch(releaseReq(requestId, 'org-2'))).json();

    expect([unknown, otherOrg]).toEqual([{ released: false }, { released: false }]);
    expect(await statusOf(do_)).toMatchObject({ minuteUsed: TEN, monthlyUsed: TEN });
  });

  it('leaves a later minute window alone, giving back only the month', async () => {
    const { do_ } = makeDO();
    const requestId = crypto.randomUUID();
    await do_.fetch(checkReq({ requestId, units: TEN }));
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      await do_.fetch(checkReq({ units: 1 })); // opens a new minute window
      const res = await (await do_.fetch(releaseReq(requestId))).json();

      expect(res).toEqual({ released: true, units: TEN, minute: false, monthly: true });
      expect(await statusOf(do_)).toMatchObject({ minuteUsed: 1, monthlyUsed: 1 });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not touch the month for a reservation that did not count toward it', async () => {
    const { do_ } = makeDO();
    const requestId = crypto.randomUUID();
    await do_.fetch(checkReq({ requestId, units: TEN, chargeMonthly: false }));

    const res = await (await do_.fetch(releaseReq(requestId))).json();

    expect(res).toEqual({ released: true, units: TEN, minute: true, monthly: false });
    expect(await statusOf(do_)).toMatchObject({ minuteUsed: 0, monthlyUsed: 0 });
  });

  it('answers 400 to a request without its fields', async () => {
    const { do_ } = makeDO();

    const res = await do_.fetch(new Request(`${BASE}/release`, { method: 'POST', body: JSON.stringify({ orgId: 'org-1' }) }));

    expect(res.status).toBe(400);
  });
});
