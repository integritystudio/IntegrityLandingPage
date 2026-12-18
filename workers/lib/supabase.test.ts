import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSupabaseClient } from './supabase';
import { createSupabaseFetchStub, httpError, okRows, pagedRows, type RouteResponder } from './test-helpers/supabase-fetch-stub';

const SUPABASE_URL = 'https://project.supabase.co';
const SERVICE_ROLE_KEY = 'test-service-role-key';
const PREFER_HEADER = 'prefer';
const RETURN_REPRESENTATION = 'return=representation';
const RETURN_MINIMAL = 'return=minimal';

function lastRequest(fetchMock: ReturnType<typeof vi.fn>) {
  const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
  return { url: new URL(url), headers: (init.headers ?? {}) as Record<string, string> };
}

describe('supabase client write paths', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('insert', () => {
    it('requests the representation via the Prefer header, not a query param', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify([{ id: 'row-1' }]), { status: 201 }),
      );
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.insert('api_keys', { name: 'Default' });

      const { url, headers } = lastRequest(fetchMock);
      expect(headers[PREFER_HEADER]).toBe(RETURN_REPRESENTATION);
      expect(url.searchParams.has('returning')).toBe(false);
      expect(result).toEqual({ ok: true, data: [{ id: 'row-1' }] });
    });

    it('asks for a minimal return and does not parse the empty body', async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.insert('audit_log', { action: 'test' }, { returning: 'minimal' });

      expect(lastRequest(fetchMock).headers[PREFER_HEADER]).toBe(RETURN_MINIMAL);
      expect(result).toEqual({ ok: true, data: null });
    });

    it('reports the HTTP error body when the insert fails', async () => {
      fetchMock.mockResolvedValue(new Response('duplicate key', { status: 409 }));
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.insert('api_keys', { name: 'Default' });

      expect(result).toEqual({ ok: false, error: 'HTTP 409: duplicate key' });
    });
  });

  describe('query', () => {
    it('appends multiple filters on the same column instead of overwriting them', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify([{ id: 1 }]), { status: 200 }),
      );
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      await sb.query('usage_events', {
        filters: [
          { column: 'recorded_at', operator: 'gte', value: '2026-01-01T00:00:00Z' },
          { column: 'recorded_at', operator: 'lte', value: '2026-01-31T23:59:59Z' },
        ],
      });

      const { url } = lastRequest(fetchMock);
      const allValues = url.searchParams.getAll('recorded_at');
      expect(allValues).toContain('gte.2026-01-01T00:00:00Z');
      expect(allValues).toContain('lte.2026-01-31T23:59:59Z');
      // Both filters must be present — set() would have dropped the first one.
      expect(allValues).toHaveLength(2);
    });
  });

  describe('update', () => {
    it('requests the representation via the Prefer header and returns the updated rows', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify([{ id: 'row-1', status: 'revoked' }]), { status: 200 }),
      );
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.update(
        'api_keys',
        { status: 'revoked' },
        [{ column: 'id', operator: 'eq', value: 'row-1' }],
      );

      const { url, headers } = lastRequest(fetchMock);
      expect(headers[PREFER_HEADER]).toBe(RETURN_REPRESENTATION);
      expect(url.searchParams.has('returning')).toBe(false);
      expect(url.searchParams.get('id')).toBe('eq.row-1');
      expect(result).toEqual({ ok: true, data: [{ id: 'row-1', status: 'revoked' }] });
    });

    it('asks for a minimal return and handles the 204 response', async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.update(
        'api_keys',
        { status: 'revoked' },
        [{ column: 'id', operator: 'eq', value: 'row-1' }],
        { returning: 'minimal' },
      );

      expect(lastRequest(fetchMock).headers[PREFER_HEADER]).toBe(RETURN_MINIMAL);
      expect(result).toEqual({ ok: true, data: null });
    });
  });

  describe('filters that could widen a write or a list (CR44)', () => {
    it('refuses an update with no filters, without a request', async () => {
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.update('api_keys', { status: 'revoked' }, []);

      expect(result.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a delete with no filters, without a request', async () => {
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      const result = await sb.deleteRows('api_keys', []);

      expect(result.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('quotes in-list members so a comma or quote cannot split the list', async () => {
      fetchMock.mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }));
      const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

      await sb.query('organizations', {
        filters: [{ column: 'id', operator: 'in', value: ['org-1', 'a,b', 'say "hi"', 'back\\slash'] }],
      });

      expect(lastRequest(fetchMock).url.searchParams.get('id'))
        .toBe('in.("org-1","a,b","say \\"hi\\"","back\\\\slash")');
    });
  });
});

// ---------------------------------------------------------------------------
// queryAll: a read of every matching row. `query` returns no more than the server's
// max-rows (1,000 on both projects) and gives no sign that it stopped there.
// ---------------------------------------------------------------------------

describe('queryAll', () => {
  const TABLE = 'usage_buckets_daily';
  const ORDER = [{ column: 'bucket_date' }, { column: 'metric_key' }] as const;
  const numbered = (count: number) => Array.from({ length: count }, (_, id) => ({ id }));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function readAll(responder: RouteResponder, maxRows?: number) {
    const stub = createSupabaseFetchStub({ [`GET ${TABLE}`]: responder });
    vi.stubGlobal('fetch', stub.fetch);
    const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    return { stub, result: sb.queryAll<{ id: number }>(TABLE, { select: 'id', order: ORDER, maxRows }) };
  }

  it('reads every row of a result longer than the server returns per request, in order', async () => {
    const rows = numbered(2_500);
    const { stub, result } = readAll(pagedRows(rows));

    expect(await result).toEqual({ ok: true, data: rows });
    const requests = stub.findAll('GET', TABLE);
    expect(requests.map((r) => r.url.searchParams.get('offset'))).toEqual([null, '1000', '2000']);
    // The count is asked for once; the later pages do not pay for it again.
    expect(requests.map((r) => r.headers.prefer)).toEqual(['count=exact', undefined, undefined]);
  });

  it('still reads every row when the server returns fewer per request than a page asks for', async () => {
    const rows = numbered(700);
    const { stub, result } = readAll(pagedRows(rows, 300));

    expect(await result).toEqual({ ok: true, data: rows });
    expect(stub.findAll('GET', TABLE).map((r) => r.url.searchParams.get('offset'))).toEqual([null, '300', '600']);
  });

  it('reads a result that fits one page in one request', async () => {
    const rows = numbered(3);
    const { stub, result } = readAll(pagedRows(rows));

    expect(await result).toEqual({ ok: true, data: rows });
    expect(stub.findAll('GET', TABLE)).toHaveLength(1);
  });

  it('answers an empty result with no rows', async () => {
    const { stub, result } = readAll(pagedRows([]));

    expect(await result).toEqual({ ok: true, data: [] });
    expect(stub.findAll('GET', TABLE)).toHaveLength(1);
  });

  it('refuses a result over maxRows as an error, after the one request that counted it', async () => {
    const { stub, result } = readAll(pagedRows(numbered(1_500)), 1_200);

    expect(await result).toEqual({ ok: false, error: expect.stringContaining('1500 rows') });
    expect(stub.findAll('GET', TABLE)).toHaveLength(1);
  });

  it('reads a result of exactly maxRows', async () => {
    const rows = numbered(1_200);
    const { result } = readAll(pagedRows(rows), 1_200);

    expect(await result).toEqual({ ok: true, data: rows });
  });

  it('answers the error of a later page, not the rows read before it', async () => {
    const paged = pagedRows(numbered(1_500));
    const { result } = readAll((request) =>
      request.url.searchParams.has('offset') ? new Response('down', { status: 503 }) : (paged as (r: typeof request) => Response)(request));

    expect(await result).toEqual({ ok: false, error: 'HTTP 503: down' });
  });

  it('stops at an empty page when rows were deleted after they were counted', async () => {
    const rows = numbered(1_000);
    const { result } = readAll(({ url, headers }) => {
      const firstPage = !url.searchParams.has('offset');
      return new Response(JSON.stringify(firstPage ? rows : []), {
        status: 200,
        headers: headers.prefer ? { 'content-range': '0-999/1400' } : {},
      });
    });

    expect(await result).toEqual({ ok: true, data: rows });
  });

  it('ends at the first page that is not full when the answer carries no count', async () => {
    const { stub, result } = readAll(okRows(numbered(4)));

    expect(await result).toEqual({ ok: true, data: numbered(4) });
    expect(stub.findAll('GET', TABLE)).toHaveLength(1);
  });

  it('answers an HTTP error on the first page', async () => {
    const { result } = readAll(httpError(500, 'down'));

    expect(await result).toEqual({ ok: false, error: 'HTTP 500: down' });
  });

  it('sends the filters, the select and every order column on each page', async () => {
    const stub = createSupabaseFetchStub({ [`GET ${TABLE}`]: pagedRows(numbered(1_001)) });
    vi.stubGlobal('fetch', stub.fetch);
    const sb = createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    await sb.queryAll(TABLE, {
      select: 'id',
      filters: [{ column: 'organization_id', operator: 'eq', value: 'org-1' }],
      order: [{ column: 'bucket_date', ascending: false }, { column: 'metric_key' }],
    });

    const requests = stub.findAll('GET', TABLE);
    expect(requests).toHaveLength(2);
    for (const { url } of requests) {
      expect(url.searchParams.get('select')).toBe('id');
      expect(url.searchParams.get('organization_id')).toBe('eq.org-1');
      expect(url.searchParams.get('order')).toBe('bucket_date.desc,metric_key.asc');
      expect(url.searchParams.get('limit')).toBe('1000');
    }
  });
});

describe('query order', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['one column', { column: 'name' }, 'name.asc'],
    ['one column, descending', { column: 'name', ascending: false }, 'name.desc'],
    ['several columns', [{ column: 'name', ascending: false }, { column: 'id' }], 'name.desc,id.asc'],
  ])('serializes %s', async (_label, order, expected) => {
    const stub = createSupabaseFetchStub({ 'GET organizations': okRows([]) });
    vi.stubGlobal('fetch', stub.fetch);

    await createSupabaseClient(SUPABASE_URL, SERVICE_ROLE_KEY).query('organizations', { order });

    expect(stub.find('GET', 'organizations')!.url.searchParams.get('order')).toBe(expected);
  });
});
