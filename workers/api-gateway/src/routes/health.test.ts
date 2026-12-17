import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleHealthCheck, HEALTH_QUOTA_OBJECT } from './health';
import {
  TEST_SUPABASE_URL,
  createSupabaseFetchStub,
  httpError,
  okRows,
  type RouteResponder,
} from '../../../lib/test-helpers/supabase-fetch-stub';

/**
 * The health probe runs a real `createSupabaseClient`, so the database check goes through the
 * same URL, header and status handling as production. Global `fetch` serves two peers here:
 * Supabase, answered by the stub, and PagerDuty, answered by the returned mock — which is what
 * the alert assertions read, so Supabase traffic never counts as an alert.
 */
function stubFetch(
  database: RouteResponder = okRows([]),
  pagerDuty: () => Promise<Response> = async () => new Response('ok', { status: 202 }),
) {
  const supabase = createSupabaseFetchStub({ 'GET organizations': database });
  const pagerDutyFetch = vi.fn<(...args: unknown[]) => Promise<Response>>(pagerDuty);
  vi.stubGlobal('fetch', (input: URL | RequestInfo, init?: RequestInit) =>
    String(input).startsWith(TEST_SUPABASE_URL) ? supabase.fetch(input, init) : pagerDutyFetch(input, init),
  );
  return { supabase, pagerDutyFetch };
}

afterEach(() => vi.unstubAllGlobals());

/** A quota namespace whose objects answer `/status` with `answer`; null when `present` is false. */
function makeQuotaDO(present = true, answer: () => Promise<Response> = async () => Response.json({ status: 'uninitialized' })): DurableObjectNamespace {
  if (!present) return null as unknown as DurableObjectNamespace;
  return { idFromName: (name: string) => name, get: () => ({ fetch: answer }) } as unknown as DurableObjectNamespace;
}

describe('handleHealthCheck — PagerDuty alerting', () => {
  let pagerDutyFetch: ReturnType<typeof stubFetch>['pagerDutyFetch'];

  beforeEach(() => {
    ({ pagerDutyFetch } = stubFetch());
  });

  it('does not fire PagerDuty when healthy', async () => {
    const waitUntil = vi.fn();
    const res = await handleHealthCheck(
      'https://test.supabase.co',
      'service-key',
      makeQuotaDO(true),
      { pdKey: 'pd-key-abc', waitUntil },
    );
    expect(res.status).toBe(200);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('fires PagerDuty when DO is absent (unhealthy)', async () => {
    const waitUntil = vi.fn();
    const res = await handleHealthCheck(
      'https://test.supabase.co',
      'service-key',
      makeQuotaDO(false),
      { pdKey: 'pd-key-abc', waitUntil },
    );
    expect(res.status).toBe(503);
    expect(waitUntil).toHaveBeenCalledOnce();
    // waitUntil receives a Promise; resolve it to trigger the fetch call.
    await waitUntil.mock.calls[0][0];
    expect(pagerDutyFetch).toHaveBeenCalledOnce();
    const [url, init] = pagerDutyFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://events.pagerduty.com/v2/enqueue');
    const body = JSON.parse(init.body as string);
    expect(body.routing_key).toBe('pd-key-abc');
    expect(body.event_action).toBe('trigger');
    expect(body.dedup_key).toBe('api-gateway-health');
    expect(body.payload.severity).toBe('critical');
  });

  it('does not fire PagerDuty when pdKey is absent', async () => {
    const waitUntil = vi.fn();
    const res = await handleHealthCheck(
      'https://test.supabase.co',
      'service-key',
      makeQuotaDO(false),
      { waitUntil },
    );
    expect(res.status).toBe(503);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('does not fire PagerDuty when waitUntil is absent', async () => {
    const res = await handleHealthCheck(
      'https://test.supabase.co',
      'service-key',
      makeQuotaDO(false),
      { pdKey: 'pd-key-abc' },
    );
    expect(res.status).toBe(503);
    expect(pagerDutyFetch).not.toHaveBeenCalled();
  });

  it('health response succeeds even when PagerDuty fetch throws', async () => {
    stubFetch(okRows([]), async () => { throw new Error('network error'); });
    const waitUntil = vi.fn();
    const res = await handleHealthCheck(
      'https://test.supabase.co',
      'service-key',
      makeQuotaDO(false),
      { pdKey: 'pd-key-abc', waitUntil },
    );
    expect(res.status).toBe(503);
    // Resolve the waitUntil promise — must not throw.
    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
  });
});

// error-and-limit-handling.md step 9: the binding being present says nothing about whether an object answers.
describe('handleHealthCheck — the quota object probe', () => {
  beforeEach(() => {
    stubFetch();
  });

  it('asks the one health object for /status, and is healthy when it answers', async () => {
    const asked: Array<{ name: unknown; url: string }> = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: (name: unknown) => ({ fetch: async (url: string) => { asked.push({ name, url }); return Response.json({ status: 'uninitialized' }); } }),
    } as unknown as DurableObjectNamespace;

    const res = await handleHealthCheck('https://test.supabase.co', 'service-key', namespace);

    expect(res.status).toBe(200);
    expect(asked).toEqual([{ name: HEALTH_QUOTA_OBJECT, url: 'http://quota.local/status' }]);
  });

  it.each([
    ['answers 500', async () => new Response('boom', { status: 500 })],
    ['throws', async () => { throw Object.assign(new Error('overloaded'), { overloaded: true }); }],
  ])('is unhealthy, 503 with Retry-After, when the bound object %s', async (_label, answer) => {
    const res = await handleHealthCheck('https://test.supabase.co', 'service-key', makeQuotaDO(true, answer));

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ durableObjects: 'unhealthy', database: 'healthy', code: 'gateway_unhealthy' });
    expect(res.headers.get('Retry-After')).not.toBeNull();
  });

  it('is unhealthy with no Retry-After when the namespace is not bound, which no wait fixes', async () => {
    const res = await handleHealthCheck('https://test.supabase.co', 'service-key', makeQuotaDO(false));

    expect(res.status).toBe(503);
    expect(res.headers.has('Retry-After')).toBe(false);
  });
});

// The old module mock answered `{ ok: true }` for every query, so none of the database branches
// ran. With the real client under a stub, each answer Supabase can give is reachable.
describe('handleHealthCheck — the database probe', () => {
  const healthyDO = makeQuotaDO(true);

  it('asks Supabase for one organization id, with the service-role key', async () => {
    const { supabase } = stubFetch();

    const res = await handleHealthCheck(TEST_SUPABASE_URL, 'service-key', healthyDO);

    expect(res.status).toBe(200);
    const request = supabase.find('GET', 'organizations')!;
    expect(request.url.searchParams.get('select')).toBe('id');
    expect(request.url.searchParams.get('limit')).toBe('1');
    expect(request.headers.apikey).toBe('service-key');
    expect(supabase.unexpected).toEqual([]);
  });

  it('is degraded, 503 with Retry-After, when Supabase answers 500', async () => {
    stubFetch(httpError(500, 'boom'));

    const res = await handleHealthCheck(TEST_SUPABASE_URL, 'service-key', healthyDO);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ database: 'degraded', durableObjects: 'healthy', code: 'gateway_unhealthy' });
    expect(res.headers.get('Retry-After')).not.toBeNull();
  });

  it.each([401, 403])('is degraded with no Retry-After when Supabase refuses the key with %i', async (status) => {
    stubFetch(httpError(status, 'Invalid API key'));

    const res = await handleHealthCheck(TEST_SUPABASE_URL, 'service-key', healthyDO);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ database: 'degraded' });
    expect(res.headers.has('Retry-After')).toBe(false);
  });

  it('is degraded when the Supabase request itself throws, which the client reports as a failed query', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed'); });

    const res = await handleHealthCheck(TEST_SUPABASE_URL, 'service-key', healthyDO);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ database: 'degraded' });
  });
});
