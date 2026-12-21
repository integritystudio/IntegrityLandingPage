/**
 * Minimal Supabase REST client for edge workers.
 * Uses native fetch API - no npm dependencies.
 */

import type {
  InsertOptions,
  QueryAllOptions,
  QueryFilter,
  QueryOptions,
  QueryOrder,
  SupabaseReturning,
  SupabaseRow,
  UpdateOptions,
} from './types/supabase';

export type {
  SupabaseQueryResult,
  SupabaseRow,
  SupabaseRpcResult,
} from './types/supabase';

/** Mirrors DEFAULT_RETURNING in ./types/supabase, declared as a local literal so
 * this module stays type-only against the schemas and does not pull Zod into
 * workers that need nothing but REST calls. */
const REPRESENTATION: SupabaseReturning = 'representation';

type OkResult<T> = { ok: true; data: T };
type ErrResult = { ok: false; error: string };

/**
 * One member of a PostgREST `in` list, double-quoted with `\` and `"` escaped. Unquoted,
 * a member containing `,` or `)` would split or end the list (CR44).
 */
function quoteListMember(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * A PATCH or DELETE with no filter applies to every row in the table. Nothing sends one
 * today; this makes the mistake an error instead of a table-wide write (CR44).
 */
function refuseUnfiltered(method: 'PATCH' | 'DELETE', table: string): ErrResult {
  return { ok: false, error: `Refusing ${method} on ${table} with no filters: it would affect every row` };
}

function serializeFilters(
  url: URL,
  filters: QueryFilter[],
): void {
  for (const { column, operator, value } of filters) {
    let serialized: string;
    if (Array.isArray(value)) {
      serialized = `(${value.map(quoteListMember).join(',')})`;
    } else if (typeof value === 'string') {
      serialized = value;
    } else {
      serialized = JSON.stringify(value);
    }
    url.searchParams.append(column, `${operator}.${serialized}`);
  }
}

function serializeOrder(order: QueryOrder | readonly QueryOrder[]): string {
  const columns: readonly QueryOrder[] = Array.isArray(order) ? order : [order as QueryOrder];
  return columns.map(({ column, ascending }) => `${column}.${ascending !== false ? 'asc' : 'desc'}`).join(',');
}

/** PostgREST's default `max-rows`, and the value both projects run with: the most rows one response carries. */
export const POSTGREST_MAX_ROWS = 1_000;
/** Rows asked for per request by `queryAll`. A server that returns fewer is handled; see there. */
const QUERY_ALL_PAGE_SIZE = POSTGREST_MAX_ROWS;
/** `queryAll`'s default ceiling: 20 requests' worth, well inside a Worker's subrequest limit. */
const QUERY_ALL_DEFAULT_MAX_ROWS = 20_000;

// The total from a PostgREST `Content-Range` (`0-999/2345`, or `*/0` for no rows), or null
// when it gives none (`0-999/*`). A line comment, because those examples would end a block one.
function totalFromContentRange(contentRange: string | null): number | null {
  const total = contentRange?.match(/\/(\d+)$/)?.[1];
  return total === undefined ? null : Number(total);
}

async function extractHttpError(response: Response): Promise<ErrResult> {
  const text = await response.text();
  return { ok: false, error: `HTTP ${response.status}: ${text}` };
}

export function createSupabaseClient(
  supabaseUrl: string,
  serviceRoleKey: string,
) {
  const headers = {
    'authorization': `Bearer ${serviceRoleKey}`,
    'apikey': serviceRoleKey,
    'content-type': 'application/json',
  };

  /**
   * A select resolves to the matching rows, but to no more of them than the server's
   * `max-rows` (1,000 on both projects), whatever `limit` asks for, and with nothing in the
   * answer to say that it stopped there. Use it where the filter or `limit` bounds the result
   * below that; read an unbounded set with {@link queryAll}.
   */
  async function query<T extends SupabaseRow = SupabaseRow>(
    table: string,
    options?: QueryOptions & { single?: false },
  ): Promise<OkResult<T[]> | ErrResult>;
  /** With `single`, it resolves to the first row, or null when none matched. */
  async function query<T extends SupabaseRow = SupabaseRow>(
    table: string,
    options: QueryOptions & { single: true },
  ): Promise<OkResult<T | null> | ErrResult>;
  async function query<T extends SupabaseRow = SupabaseRow>(
    table: string,
    options?: QueryOptions,
  ): Promise<OkResult<T[] | T | null> | ErrResult> {
    try {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);

      if (options?.select) {
        url.searchParams.set('select', options.select);
      }

      if (options?.filters) {
        serializeFilters(url, options.filters);
      }

      if (options?.order) {
        url.searchParams.set('order', serializeOrder(options.order));
      }

      if (options?.single) {
        url.searchParams.set('limit', '1');
      } else if (options?.limit) {
        url.searchParams.set('limit', options.limit.toString());
      }

      const response = await fetch(url, { method: 'GET', headers });

      if (!response.ok) {
        return extractHttpError(response);
      }

      const data = await response.json();

      if (options?.single) {
        return { ok: true, data: Array.isArray(data) ? (data[0] ?? null) : data };
      }

      return { ok: true, data: Array.isArray(data) ? data : [data] };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /**
   * Every row a select matches, read in pages of {@link QUERY_ALL_PAGE_SIZE}.
   *
   * The first request asks for an exact count, and reading goes on until that many rows are
   * held, so the result is complete whatever the server's `max-rows` is. More than `maxRows`
   * rows is an error, never a short answer: a caller that sums or compares these rows would
   * otherwise be wrong without a sign. An answer with no count (not PostgREST) ends at the
   * first page that is not full.
   */
  async function queryAll<T extends SupabaseRow = SupabaseRow>(
    table: string,
    options: QueryAllOptions,
  ): Promise<OkResult<T[]> | ErrResult> {
    const maxRows = options.maxRows ?? QUERY_ALL_DEFAULT_MAX_ROWS;
    const tooMany = (count: number): ErrResult =>
      ({ ok: false, error: `Refusing to read ${count} rows of ${table}: more than the ${maxRows} allowed` });
    try {
      const rows: T[] = [];
      let total: number | null = null;

      for (let page = 0; ; page++) {
        const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
        if (options.select) url.searchParams.set('select', options.select);
        if (options.filters) serializeFilters(url, options.filters);
        url.searchParams.set('order', serializeOrder(options.order));
        url.searchParams.set('limit', QUERY_ALL_PAGE_SIZE.toString());
        if (rows.length > 0) url.searchParams.set('offset', rows.length.toString());

        const response = await fetch(url, {
          method: 'GET',
          headers: page === 0 ? { ...headers, prefer: 'count=exact' } : headers,
        });
        if (!response.ok) {
          return extractHttpError(response);
        }

        const data = await response.json();
        const pageRows: T[] = Array.isArray(data) ? data : [data];
        if (page === 0) {
          total = totalFromContentRange(response.headers.get('content-range'));
          if (total !== null && total > maxRows) return tooMany(total);
        }
        rows.push(...pageRows);
        if (rows.length > maxRows) return tooMany(rows.length);

        // An empty page ends the read even short of the count: rows were deleted meanwhile.
        if (pageRows.length === 0) break;
        if (total !== null ? rows.length >= total : pageRows.length < QUERY_ALL_PAGE_SIZE) break;
      }

      return { ok: true, data: rows };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async function insert<T extends SupabaseRow = SupabaseRow>(
    table: string,
    records: T | T[],
    options?: InsertOptions,
  ): Promise<OkResult<T[] | null> | ErrResult> {
    try {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
      const returning = options?.returning ?? REPRESENTATION;

      const response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'prefer': `return=${returning}` },
        body: JSON.stringify(Array.isArray(records) ? records : [records]),
      });

      if (!response.ok) {
        return extractHttpError(response);
      }

      if (returning === REPRESENTATION && response.status === 201) {
        const data = await response.json();
        return { ok: true, data: Array.isArray(data) ? data : [data] };
      }

      return { ok: true, data: null };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async function update<T extends SupabaseRow = SupabaseRow>(
    table: string,
    updates: Partial<T>,
    filters: QueryFilter[],
    options?: UpdateOptions,
  ): Promise<OkResult<T[] | null> | ErrResult> {
    if (filters.length === 0) return refuseUnfiltered('PATCH', table);
    try {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
      const returning = options?.returning ?? REPRESENTATION;

      serializeFilters(url, filters);

      const response = await fetch(url, {
        method: 'PATCH',
        headers: { ...headers, 'prefer': `return=${returning}` },
        body: JSON.stringify(updates),
      });

      if (!response.ok) {
        return extractHttpError(response);
      }

      if (returning === REPRESENTATION && response.status === 200) {
        const data = await response.json();
        return { ok: true, data: Array.isArray(data) ? data : [data] };
      }

      return { ok: true, data: null };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async function upsert<T extends SupabaseRow = SupabaseRow>(
    table: string,
    records: T | T[],
    conflictColumns: string,
  ): Promise<OkResult<T[] | null> | ErrResult> {
    try {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
      url.searchParams.set('on_conflict', conflictColumns);

      const upsertHeaders = {
        ...headers,
        'prefer': 'resolution=merge-duplicates,return=representation',
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: upsertHeaders,
        body: JSON.stringify(Array.isArray(records) ? records : [records]),
      });

      if (!response.ok) {
        return extractHttpError(response);
      }

      const data = await response.json();
      return { ok: true, data: Array.isArray(data) ? data : [data] };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /**
   * INSERT with ON CONFLICT DO NOTHING (ignore-duplicates).
   *
   * Returns `{ ok: true, data: rows }` where `rows` is an empty array when
   * the row was a duplicate (conflict) and a one-element array when the row
   * was newly inserted.  The caller can distinguish the two cases by checking
   * `data.length > 0`.
   *
   * Requires the table to have a UNIQUE constraint on [conflictColumns].
   */
  async function insertOrIgnore<T extends SupabaseRow = SupabaseRow>(
    table: string,
    records: T | T[],
    conflictColumns: string,
  ): Promise<OkResult<T[]> | ErrResult> {
    try {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
      url.searchParams.set('on_conflict', conflictColumns);

      const response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'prefer': 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify(Array.isArray(records) ? records : [records]),
      });

      if (!response.ok) {
        return extractHttpError(response);
      }

      const data = await response.json();
      return { ok: true, data: Array.isArray(data) ? data : [data] };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /**
   * Delete rows matching the given filters.
   *
   * Returns `{ ok: true, data: null }` on success (rows may or may not have
   * existed).  Returns `{ ok: false, error }` on network or HTTP failure.
   */
  async function deleteRows(
    table: string,
    filters: import('./types/supabase').QueryFilter[],
  ): Promise<OkResult<null> | ErrResult> {
    if (filters.length === 0) return refuseUnfiltered('DELETE', table);
    try {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
      serializeFilters(url, filters);

      const response = await fetch(url, {
        method: 'DELETE',
        headers: { ...headers, 'prefer': 'return=minimal' },
      });

      if (!response.ok) {
        return extractHttpError(response);
      }

      return { ok: true, data: null };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async function rpc(
    functionName: string,
    args: Record<string, unknown>,
  ): Promise<OkResult<unknown> | ErrResult> {
    try {
      const response = await fetch(
        `${supabaseUrl}/rest/v1/rpc/${functionName}`,
        { method: 'POST', headers, body: JSON.stringify(args) },
      );

      if (!response.ok) {
        return extractHttpError(response);
      }

      const data = await response.json();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  return { query, queryAll, insert, update, upsert, insertOrIgnore, deleteRows, rpc };
}

export type SupabaseClient = ReturnType<typeof createSupabaseClient>;
