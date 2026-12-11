import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleHealthCheck, HEALTH_QUOTA_OBJECT } from './health';

// Mock supabase to control database status in tests.
vi.mock('../../../lib/supabase', () => ({
  createSupabaseClient: () => ({
    query: vi.fn().mockResolvedValue({ ok: true }),
  }),
}));

/** A quota namespace whose objects answer `/status` with `answer`; null when `present` is false. */
function makeQuotaDO(present = true, answer: () => Promise<Response> = async () => Response.json({ status: 'uninitialized' })): DurableObjectNamespace {
  if (!present) return null as unknown as DurableObjectNamespace;
  return { idFromName: (name: string) => name, get: () => ({ fetch: answer }) } as unknown as DurableObjectNamespace;
}

describe('handleHealthCheck — PagerDuty alerting', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 202 })));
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
    expect(vi.mocked(fetch)).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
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
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('health response succeeds even when PagerDuty fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));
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
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 202 })));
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
