import { describe, it, expect, vi, afterEach } from 'vitest';
import { rollupMonthlyBucket } from './aggregation';
import { MonthlyUsageSummarySchema } from '../../lib/types/usage';
import { createSupabaseClient } from '../../lib/supabase';
import {
  TEST_SERVICE_ROLE_KEY,
  TEST_SUPABASE_URL,
  createSupabaseFetchStub,
  httpError,
  okRows,
  pagedRows,
  type RouteResponder,
} from '../../lib/test-helpers/supabase-fetch-stub';

const makeDailyBuckets = (overrides: Partial<{
  organization_id: string;
  metric_key: string;
  total_quantity: number;
  request_count: number;
  avg_latency_ms: number | null;
}>[] = []) =>
  overrides.map(o => ({
    organization_id: '00000000-0000-4000-8000-000000000001',
    metric_key: 'api_requests',
    total_quantity: 1,
    request_count: 1,
    avg_latency_ms: null,
    ...o,
  }));

afterEach(() => vi.unstubAllGlobals());

/**
 * Rolls up one month with a real `createSupabaseClient` over a fetch stub answering
 * `GET usage_buckets_daily`, so the query the rollup builds is serialized and its answer parsed
 * exactly as in production. Returns the stub too, so tests can read the request that went out.
 */
async function rollup(answer: RouteResponder | unknown[], yearMonth = '2026-03') {
  const stub = createSupabaseFetchStub({
    'GET usage_buckets_daily': Array.isArray(answer) ? okRows(answer) : answer,
  });
  vi.stubGlobal('fetch', stub.fetch);
  const sb = createSupabaseClient(TEST_SUPABASE_URL, TEST_SERVICE_ROLE_KEY);
  const result = await rollupMonthlyBucket(ORG_UUID, yearMonth, sb);
  return { result, stub };
}

const ORG_UUID = '00000000-0000-4000-8000-000000000001';

describe('rollupMonthlyBucket', () => {
  it('queries usage_buckets_daily for correct org and month range', async () => {
    const { stub } = await rollup([]);

    const { url } = stub.find('GET', 'usage_buckets_daily')!;
    expect(url.searchParams.get('organization_id')).toBe(`eq.${ORG_UUID}`);
    expect(url.searchParams.getAll('bucket_date')).toEqual(['gte.2026-03-01', 'lt.2026-04-01']);
    expect(stub.unexpected).toEqual([]);
  });

  it('sums every bucket of a month that holds more rows than the server returns per request', async () => {
    // 40 metric keys a day for 31 days: 1,240 rows, past the 1,000 PostgREST returns at once.
    const buckets = makeDailyBuckets(Array.from({ length: 1_240 }, (_, i) => ({ metric_key: `metric_${i % 40}` })));

    const { result, stub } = await rollup(pagedRows(buckets));

    expect(result.total_quantity).toBe(1_240);
    expect(result.total_requests).toBe(1_240);
    expect(Object.keys(result.metric_breakdown)).toHaveLength(40);
    const requests = stub.findAll('GET', 'usage_buckets_daily');
    expect(requests.map((r) => r.url.searchParams.get('offset'))).toEqual([null, '1000']);
    // The order identifies a row, so the two pages cannot overlap or leave a gap.
    expect(requests[0].url.searchParams.get('order')).toBe('bucket_date.asc,metric_key.asc');
  });

  it('throws rather than under-count when the month holds more rows than it will read', async () => {
    const buckets = makeDailyBuckets(Array.from({ length: 20_001 }, () => ({})));

    await expect(rollup(pagedRows(buckets))).rejects.toThrow('usage_buckets_daily query failed');
  });

  it('handles December month rollover correctly', async () => {
    const { stub } = await rollup([], '2026-12');

    const { url } = stub.find('GET', 'usage_buckets_daily')!;
    expect(url.searchParams.getAll('bucket_date')).toEqual(['gte.2026-12-01', 'lt.2027-01-01']);
  });

  it('returns zero totals and empty breakdown when no daily buckets', async () => {
    const { result } = await rollup([]);

    expect(result.organization_id).toBe(ORG_UUID);
    expect(result.year_month).toBe('2026-03');
    expect(result.total_quantity).toBe(0);
    expect(result.total_requests).toBe(0);
    expect(result.avg_latency_ms).toBeNull();
    expect(result.metric_breakdown).toEqual({});
  });

  it('aggregates single metric across multiple days', async () => {
    const buckets = makeDailyBuckets([
      { total_quantity: 5, request_count: 5, avg_latency_ms: 100 },
      { total_quantity: 10, request_count: 10, avg_latency_ms: 200 },
      { total_quantity: 3, request_count: 3, avg_latency_ms: null },
    ]);
    const { result } = await rollup(buckets);

    expect(result.total_quantity).toBe(18);
    expect(result.total_requests).toBe(18);
    expect(result.metric_breakdown['api_requests'].quantity).toBe(18);
    expect(result.metric_breakdown['api_requests'].requests).toBe(18);
    // weighted avg: (100*5 + 200*10) / (5+10) = (500 + 2000) / 15 = 166.67
    expect(result.metric_breakdown['api_requests'].avg_latency_ms).toBeCloseTo(166.67, 1);
  });

  it('aggregates multiple metrics into separate breakdown entries', async () => {
    const buckets = makeDailyBuckets([
      { metric_key: 'api_requests', total_quantity: 20, request_count: 20, avg_latency_ms: 50 },
      { metric_key: 'data_retention_days', total_quantity: 30, request_count: 1, avg_latency_ms: null },
      { metric_key: 'api_requests', total_quantity: 10, request_count: 10, avg_latency_ms: 100 },
    ]);
    const { result } = await rollup(buckets);

    expect(result.total_quantity).toBe(60);
    expect(result.total_requests).toBe(31);

    const reqBreakdown = result.metric_breakdown['api_requests'];
    expect(reqBreakdown.quantity).toBe(30);
    expect(reqBreakdown.requests).toBe(30);
    // weighted avg: (50*20 + 100*10) / (20+10) = (1000 + 1000) / 30 ≈ 66.67
    expect(reqBreakdown.avg_latency_ms).toBeCloseTo(66.67, 1);

    const retBreakdown = result.metric_breakdown['data_retention_days'];
    expect(retBreakdown.quantity).toBe(30);
    expect(retBreakdown.requests).toBe(1);
    expect(retBreakdown.avg_latency_ms).toBeNull();
  });

  it('returns null avg_latency_ms when all daily buckets have null latency', async () => {
    const buckets = makeDailyBuckets([
      { total_quantity: 1, request_count: 1, avg_latency_ms: null },
      { total_quantity: 2, request_count: 2, avg_latency_ms: null },
    ]);
    const { result } = await rollup(buckets);

    expect(result.avg_latency_ms).toBeNull();
    expect(result.metric_breakdown['api_requests'].avg_latency_ms).toBeNull();
  });

  it('throws for invalid yearMonth format, before any request is made', async () => {
    for (const bad of ['2026-3', '2026-03-01', 'bad', '2026-00', '2026-13']) {
      const stub = createSupabaseFetchStub();
      vi.stubGlobal('fetch', stub.fetch);
      const sb = createSupabaseClient(TEST_SUPABASE_URL, TEST_SERVICE_ROLE_KEY);
      await expect(rollupMonthlyBucket(ORG_UUID, bad, sb)).rejects.toThrow('invalid yearMonth format');
      expect(stub.requests).toEqual([]);
    }
  });

  it('throws when usage_buckets_daily query fails', async () => {
    await expect(rollup(httpError(500, 'DB error'))).rejects.toThrow('usage_buckets_daily query failed');
  });

  it('carries the HTTP status and body of a failed query in the error', async () => {
    await expect(rollup(httpError(503, 'upstream timeout'))).rejects.toThrow(/HTTP 503: upstream timeout/);
  });

  it('returns a Zod-validated MonthlyUsageSummary shape', async () => {
    const buckets = makeDailyBuckets([{ total_quantity: 5, request_count: 5, avg_latency_ms: 100 }]);
    const { result } = await rollup(buckets);

    // Zod validation would throw on parse — reaching here confirms shape is valid
    expect(result.organization_id).toBe(ORG_UUID);
    expect(result.year_month).toBe('2026-03');
    expect(typeof result.created_at).toBe('string');
    expect(typeof result.updated_at).toBe('string');
  });

  it('MonthlyUsageSummarySchema rejects non-UUID organization_id and negative quantities', () => {
    const base = {
      organization_id: ORG_UUID,
      year_month: '2026-03',
      total_quantity: 0,
      total_requests: 0,
      avg_latency_ms: null,
      metric_breakdown: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    expect(MonthlyUsageSummarySchema.safeParse({ ...base, organization_id: 'not-a-uuid' }).success).toBe(false);
    expect(MonthlyUsageSummarySchema.safeParse({ ...base, total_quantity: -1 }).success).toBe(false);
    expect(MonthlyUsageSummarySchema.safeParse({ ...base, total_requests: -1 }).success).toBe(false);
  });

  it('truncates float total_quantity and request_count from DB rows to integers', async () => {
    const buckets = makeDailyBuckets([
      { total_quantity: 5.7, request_count: 3.9, avg_latency_ms: null },
      { total_quantity: 2.2, request_count: 1.1, avg_latency_ms: null },
    ]);
    const { result } = await rollup(buckets);

    // Math.trunc(5.7) + Math.trunc(2.2) = 5 + 2 = 7
    expect(result.total_quantity).toBe(7);
    // Math.trunc(3.9) + Math.trunc(1.1) = 3 + 1 = 4
    expect(result.total_requests).toBe(4);
    // Zod int() check passes — no throw
    expect(Number.isInteger(result.total_quantity)).toBe(true);
    expect(Number.isInteger(result.total_requests)).toBe(true);
  });

  it('uses truncated request_count as latency weight to keep weighted average consistent', async () => {
    const buckets = makeDailyBuckets([
      // float request_count should be truncated before weighting: trunc(9.9) = 9
      { total_quantity: 10, request_count: 9.9, avg_latency_ms: 100 },
    ]);
    const { result } = await rollup(buckets);

    // weighted sum = 100 * trunc(9.9) = 100 * 9 = 900; count = 9; avg = 100
    expect(result.avg_latency_ms).toBeCloseTo(100, 5);
    expect(result.total_requests).toBe(9);
  });
});
