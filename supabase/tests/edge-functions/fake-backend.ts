/**
 * In-memory stand-in for everything an Edge Function reaches over HTTP: PostgREST,
 * the Auth admin API, and the Cloudflare KV REST API.
 *
 * It is a fake, not a mock. It keeps real state (tables, KV entries), answers with the
 * status codes and error shapes the real services use, and is driven by the real
 * supabase-js client, so a test asserts on what ended up stored — never on which calls
 * were made. It implements only the protocol subset the functions use and throws on
 * anything else, so a handler that starts making a new kind of request fails loudly
 * here instead of being answered with something plausible.
 *
 * The harness lives outside supabase/functions so nothing Node-specific sits in the tree
 * the Supabase CLI bundles. To type-check a function under Deno from inside this repo, pass
 * `--node-modules-dir=none`: the repo-root package.json otherwise switches Deno to npm
 * resolution and the edge-runtime types fail to resolve.
 */

import { tableSchema, type Row } from './migration-schema';

export type { Row };

export const FAKE_SUPABASE_URL = 'https://fake-project.supabase.test';
const CLOUDFLARE_ORIGIN = 'https://api.cloudflare.com';

const OBJECT_MEDIA_TYPE = 'application/vnd.pgrst.object+json';
const REST_PREFIX = '/rest/v1/';
const RPC_PREFIX = 'rpc/';
const AUTH_ADMIN_USERS = '/auth/v1/admin/users';
const KV_PATH = /^\/client\/v4\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/;
const KV_LIST_PATH = /^\/client\/v4\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/keys$/;
const DEFAULT_KV_LIST_PAGE = 1000;

export interface KvEntry {
  value: string;
  contentType: string | null;
}

export interface FakeBackendOptions {
  /** Keys the project treats as service-level: they pass the Auth admin check and bypass RLS. */
  serviceKeys: string[];
  /** The one Cloudflare API token that may write to KV. */
  cloudflareToken: string;
  tables?: Record<string, Row[]>;
  /** Keys per page when listing KV, so a test can make pagination happen. */
  kvListPageSize?: number;
}

/** A way for one kind of request to fail, set per test. */
export type Failure =
  | { kind: 'network' }
  | { kind: 'http'; status: number; body: unknown };

/** `[api] max_rows` in supabase/config.toml. */
const POSTGREST_MAX_ROWS = 1000;

const NETWORK_ERROR = (target: string) => new TypeError(`fake backend: network failure reaching ${target}`);

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** PostgREST's answer to a write naming a column the table does not have. */
function unknownWriteColumn(table: string, column: string): Response {
  return json(400, { code: 'PGRST204', details: null, hint: null, message: `Could not find the '${column}' column of '${table}' in the schema cache` });
}

/** Postgres's answer (through PostgREST) to a read naming a column the table does not have. */
function unknownReadColumn(table: string, column: string): Response {
  return json(400, { code: '42703', details: null, hint: null, message: `column ${table}.${column} does not exist` });
}

/** The first column of `columns` the table does not have, or undefined. */
function firstUnknownColumn(table: string, columns: Iterable<string>): string | undefined {
  const known = new Set(tableSchema(table).columns);
  for (const column of columns) if (!known.has(column)) return column;
  return undefined;
}

/** Columns a GET names in `select` and in its filters. */
function readColumns(params: URLSearchParams): string[] {
  const columns: string[] = [];
  for (const [key, value] of params) {
    if (key === 'limit' || key === 'offset') continue;
    if (key === 'select') {
      if (value !== '*') columns.push(...value.split(',').map((c) => c.trim()));
    } else if (key === 'order') {
      columns.push(value.split('.')[0]);
    } else {
      columns.push(key);
    }
  }
  return columns;
}

function respondWithFailure(failure: Failure, target: string): Response {
  if (failure.kind === 'network') throw NETWORK_ERROR(target);
  return json(failure.status, failure.body);
}

export class FakeBackend {
  readonly tables = new Map<string, Row[]>();
  /** KV entries keyed `<accountId>/<namespaceId>/<key>`. */
  readonly kv = new Map<string, KvEntry>();

  private readonly serviceKeys: Set<string>;
  private readonly cloudflareToken: string;
  private readonly kvListPageSize: number;
  private readonly failures = new Map<string, { failure: Failure; remaining: number }>();
  private nextId = 1;

  /**
   * Runs after every successful KV write, with the written key, so a test can change the
   * world between a function's KV PUT and whatever it does next (e.g. revoke the key).
   */
  onKvPut: ((key: string) => void) | null = null;

  constructor(options: FakeBackendOptions) {
    this.serviceKeys = new Set(options.serviceKeys);
    this.cloudflareToken = options.cloudflareToken;
    this.kvListPageSize = options.kvListPageSize ?? DEFAULT_KV_LIST_PAGE;
    for (const [table, rows] of Object.entries(options.tables ?? {})) {
      for (const row of rows) {
        const unknown = firstUnknownColumn(table, Object.keys(row));
        if (unknown) throw new Error(`fake backend: seeded ${table} row has column ${unknown}, which no migration defines`);
      }
      this.tables.set(table, rows.map((row) => ({ ...row })));
    }
  }

  /**
   * The unique constraint `candidate` would break, as Postgres reports it through PostgREST
   * (409, 23505), or undefined. `others` are the rows it must not collide with; NULLs never
   * collide, and a partial index covers only the rows its predicate selects.
   */
  private uniqueViolation(table: string, candidate: Row, others: Row[]): Response | undefined {
    for (const unique of tableSchema(table).uniques) {
      if (!unique.covers(candidate) || unique.columns.some((c) => candidate[c] == null)) continue;
      const clash = others.some((row) => unique.covers(row) && unique.columns.every((c) => row[c] === candidate[c]));
      if (clash) {
        return json(409, {
          code: '23505',
          details: `Key (${unique.columns.join(', ')})=(${unique.columns.map((c) => String(candidate[c])).join(', ')}) already exists.`,
          hint: null,
          message: `duplicate key value violates unique constraint "${unique.name}"`,
        });
      }
    }
    return undefined;
  }

  /** Default values the table's columns get on insert, for the columns it has. */
  private insertDefaults(table: string): Row {
    const columns = tableSchema(table).columns;
    return {
      ...(columns.includes('id') && { id: `${table}-${this.nextId++}` }),
      ...(columns.includes('created_at') && { created_at: new Date().toISOString() }),
    };
  }

  /**
   * Make one kind of request fail from now on, or only the next `times` of them. Targets:
   * `auth`, `kv` (writes), `kv-read`, `kv-delete`, `kv-list`, `select:<table>`,
   * `insert:<table>`, `update:<table>`, `delete:<table>`, `rpc:<function>`.
   */
  fail(target: string, failure: Failure, times = Infinity): void {
    this.failures.set(target, { failure, remaining: times });
  }

  private takeFailure(target: string): Failure | undefined {
    const entry = this.failures.get(target);
    if (!entry) return undefined;
    entry.remaining -= 1;
    if (entry.remaining <= 0) this.failures.delete(target);
    return entry.failure;
  }

  rows(table: string): Row[] {
    return this.tables.get(table) ?? [];
  }

  kvEntry(accountId: string, namespaceId: string, key: string): KvEntry | undefined {
    return this.kv.get(`${accountId}/${namespaceId}/${key}`);
  }

  /** Put a KV entry in place before the code under test runs. */
  seedKv(accountId: string, namespaceId: string, key: string, value: string): void {
    this.kv.set(`${accountId}/${namespaceId}/${key}`, { value, contentType: 'text/plain' });
  }

  private lostAnswers: Array<{ match: (method: string, url: URL) => boolean; remaining: number }> = [];

  /**
   * Let the next `times` requests that `match` take effect, then lose their answer: the caller
   * sees a network error for a write that landed.
   */
  loseAnswer(match: (method: string, url: URL) => boolean, times = 1): void {
    this.lostAnswers.push({ match, remaining: times });
  }

  /** A `fetch` that routes to this backend. Pass it wherever the code under test takes one. */
  readonly fetch: typeof fetch = async (input, init) => {
    const method = new Request(input, init).method;
    const url = new URL(new Request(input, init).url);
    const response = await this.route(input, init);
    const lost = this.lostAnswers.find((entry) => entry.remaining > 0 && entry.match(method, url));
    if (!lost) return response;
    lost.remaining -= 1;
    throw NETWORK_ERROR(`${method} ${url.pathname}`);
  };

  private async route(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin === FAKE_SUPABASE_URL && url.pathname === AUTH_ADMIN_USERS) {
      return this.handleAuthAdmin(request);
    }
    if (url.origin === FAKE_SUPABASE_URL && url.pathname.startsWith(REST_PREFIX)) {
      return this.handleRest(request, url);
    }
    const kvMatch = url.origin === CLOUDFLARE_ORIGIN ? url.pathname.match(KV_PATH) : null;
    if (kvMatch) {
      return this.handleKv(request, kvMatch[1], kvMatch[2], decodeURIComponent(kvMatch[3]));
    }
    const kvListMatch = url.origin === CLOUDFLARE_ORIGIN ? url.pathname.match(KV_LIST_PATH) : null;
    if (kvListMatch) {
      return this.handleKvList(request, url, kvListMatch[1], kvListMatch[2]);
    }
    throw new Error(`fake backend: unexpected request ${request.method} ${request.url}`);
  }

  /** GoTrue admin API: 200 only when the caller presents a service-level key. */
  private handleAuthAdmin(request: Request): Response {
    const failure = this.takeFailure('auth');
    if (failure) return respondWithFailure(failure, 'auth');
    if (request.method !== 'GET') throw new Error(`fake backend: unsupported auth admin method ${request.method}`);

    const apikey = request.headers.get('apikey');
    const bearer = request.headers.get('Authorization')?.replace(/^Bearer /, '');
    if (!apikey || apikey !== bearer || !this.serviceKeys.has(apikey)) {
      return json(401, { code: 401, error_code: 'no_authorization', msg: 'This endpoint requires a valid Bearer token' });
    }
    return json(200, { users: [], aud: 'authenticated' });
  }

  private async handleRest(request: Request, url: URL): Promise<Response> {
    const apikey = request.headers.get('apikey');
    if (!apikey || !this.serviceKeys.has(apikey)) {
      return json(401, { message: 'Invalid API key', hint: 'Double check your Supabase `anon` or `service_role` API key.' });
    }

    const table = url.pathname.slice(REST_PREFIX.length);
    if (table.startsWith(RPC_PREFIX)) return this.handleRpc(request, table.slice(RPC_PREFIX.length));
    const wantsObject = (request.headers.get('Accept') ?? '').includes(OBJECT_MEDIA_TYPE);

    if (request.method === 'GET') {
      const failure = this.takeFailure(`select:${table}`);
      if (failure) return respondWithFailure(failure, `select:${table}`);
      const unknown = firstUnknownColumn(table, readColumns(url.searchParams));
      if (unknown) return unknownReadColumn(table, unknown);
      return this.respondWithRows(this.select(table, url.searchParams), url.searchParams, wantsObject);
    }

    if (request.method === 'POST') {
      const failure = this.takeFailure(`insert:${table}`);
      if (failure) return respondWithFailure(failure, `insert:${table}`);
      const payload = (await request.json()) as Row | Row[];
      const records = Array.isArray(payload) ? payload : [payload];
      for (const record of records) {
        const unknown = firstUnknownColumn(table, Object.keys(record));
        if (unknown) return unknownWriteColumn(table, unknown);
      }
      const inserted: Row[] = [];
      for (const record of records) {
        const row = { ...this.insertDefaults(table), ...record };
        const violation = this.uniqueViolation(table, row, [...this.rows(table), ...inserted]);
        if (violation) return violation;
        inserted.push(row);
      }
      this.tables.set(table, [...this.rows(table), ...inserted]);
      const wantsRepresentation = (request.headers.get('Prefer') ?? '').includes('return=representation');
      if (!wantsRepresentation) return new Response(null, { status: 201 });
      return this.respondWithRows(inserted, url.searchParams, wantsObject, 201);
    }

    if (request.method === 'PATCH') {
      const failure = this.takeFailure(`update:${table}`);
      if (failure) return respondWithFailure(failure, `update:${table}`);
      const changes = (await request.json()) as Row;
      const unknown = firstUnknownColumn(table, [...Object.keys(changes), ...readColumns(url.searchParams)]);
      if (unknown) return unknownWriteColumn(table, unknown);
      const updated = this.rows(table).filter((row) => matches(row, url.searchParams));
      for (const row of updated) {
        const others = this.rows(table).filter((other) => !updated.includes(other));
        const violation = this.uniqueViolation(table, { ...row, ...changes }, others);
        if (violation) return violation;
      }
      for (const row of updated) Object.assign(row, changes);
      const wantsRepresentation = (request.headers.get('Prefer') ?? '').includes('return=representation');
      if (!wantsRepresentation) return new Response(null, { status: 204 });
      return this.respondWithRows(updated, url.searchParams, wantsObject);
    }

    if (request.method === 'DELETE') {
      const failure = this.takeFailure(`delete:${table}`);
      if (failure) return respondWithFailure(failure, `delete:${table}`);
      const kept = this.rows(table).filter((row) => !matches(row, url.searchParams));
      this.tables.set(table, kept);
      return new Response(null, { status: 204 });
    }

    throw new Error(`fake backend: unsupported PostgREST method ${request.method} on ${table}`);
  }

  /**
   * PostgREST `POST /rpc/<fn>` for the SQL functions the edge functions call, with the
   * semantics their migrations define (20261010000000_api_key_requests,
   * 20261213000000_provider_accounts, 20261214000000_key_binding_policy_change). A scalar result
   * is answered as bare JSON; a `raise exception` as PostgREST's 400 with code P0001.
   */
  private async handleRpc(request: Request, fn: string): Promise<Response> {
    const failure = this.takeFailure(`rpc:${fn}`);
    if (failure) return respondWithFailure(failure, `rpc:${fn}`);
    if (request.method !== 'POST') throw new Error(`fake backend: unsupported RPC method ${request.method} on ${fn}`);
    const args = (await request.json()) as Row;
    const requests = this.rows('api_key_requests');
    const claim = requests.find((row) => row.request_id === args.p_request_id);

    if (fn === 'create_api_key_for_request') {
      if (claim) {
        return json(400, { code: 'P0001', details: null, hint: null, message: 'api_key_request_abandoned' });
      }
      if (typeof args.p_key_limit === 'number') {
        const held = this.rows('api_keys').filter((row) =>
          row.organization_id === args.p_organization_id && (row.status === 'active' || row.status === 'inactive'));
        if (held.length >= args.p_key_limit) {
          return json(400, { code: 'P0001', details: null, hint: null, message: 'api_key_quota_exceeded' });
        }
      }
      const key: Row = {
        ...this.insertDefaults('api_keys'),
        user_id: args.p_user_id,
        organization_id: args.p_organization_id,
        prefix: args.p_prefix,
        hash: args.p_hash,
        name: args.p_name,
        tier: args.p_tier,
        status: 'active',
      };
      const violation = this.uniqueViolation('api_keys', key, this.rows('api_keys'));
      if (violation) return violation;
      const keyId = key.id;
      this.tables.set('api_keys', [...this.rows('api_keys'), key]);
      this.tables.set('api_key_requests', [...requests, { request_id: args.p_request_id, api_key_id: keyId, abandoned_at: null }]);
      return json(200, keyId);
    }

    if (fn === 'abandon_api_key_request') {
      if (claim) {
        claim.abandoned_at ??= new Date().toISOString();
        return json(200, claim.api_key_id ?? null);
      }
      this.tables.set('api_key_requests', [...requests, { request_id: args.p_request_id, api_key_id: null, abandoned_at: new Date().toISOString() }]);
      return json(200, null);
    }

    if (fn === 'bind_provider_account') return this.bindProviderAccount(args);
    if (fn === 'set_key_binding_policy') return this.setKeyBindingPolicy(args);
    if (fn === 'move_provider_accounts') return this.moveProviderAccounts(args);

    throw new Error(`fake backend: unsupported RPC ${fn}`);
  }

  /**
   * bind_provider_account with the checks its trigger makes (20261213000000), raised as
   * PostgREST answers a `raise exception`.
   */
  private bindProviderAccount(args: Row): Response {
    const raise = (message: string) => json(400, { code: 'P0001', details: null, hint: null, message });
    const key = this.rows('api_keys').find((row) => row.id === args.p_api_key_id);
    if (!key || key.status !== 'active' || key.revoked_at) return raise('provider_account_key_not_active');
    if (key.user_id !== args.p_user_id) return raise('provider_account_key_mismatch');
    const active = this.rows('provider_accounts').filter((row) => !row.revoked_at);
    if (active.some((row) => row.account_ref_digest === args.p_account_ref_digest)) {
      return raise('provider_account_already_bound');
    }
    const org = this.rows('organizations').find((row) => row.id === key.organization_id);
    const policy = org?.key_binding_policy ?? 'one-to-one';
    if (policy === 'one-to-one' && active.some((row) => row.api_key_id === key.id)) {
      return raise('provider_account_key_already_bound');
    }
    const account: Row = {
      ...this.insertDefaults('provider_accounts'),
      account_ref_digest: args.p_account_ref_digest,
      api_key_id: key.id,
      user_id: args.p_user_id,
      organization_id: key.organization_id,
      label: args.p_label ?? null,
      revoked_at: null,
    };
    const violation = this.uniqueViolation('provider_accounts', account, this.rows('provider_accounts'));
    if (violation) return violation;
    this.tables.set('provider_accounts', [...this.rows('provider_accounts'), account]);
    return json(200, account.id);
  }

  /** set_key_binding_policy (20261214000000): an active owner or admin; one-to-one only with no shared key. */
  private setKeyBindingPolicy(args: Row): Response {
    const raise = (message: string) => json(400, { code: 'P0001', details: null, hint: null, message });
    if (args.p_policy !== 'one-to-one' && args.p_policy !== 'many-to-one') return raise('key_binding_policy_invalid');
    const admin = this.rows('organization_memberships').some((row) =>
      row.organization_id === args.p_organization_id && row.user_id === args.p_user_id
      && row.status === 'active' && (row.role === 'owner' || row.role === 'admin'));
    if (!admin) return raise('key_binding_policy_forbidden');
    if (args.p_policy === 'one-to-one') {
      const keys = this.rows('provider_accounts')
        .filter((row) => !row.revoked_at && row.organization_id === args.p_organization_id)
        .map((row) => row.api_key_id);
      if (new Set(keys).size !== keys.length) return raise('key_binding_policy_key_shared');
    }
    const org = this.rows('organizations').find((row) => row.id === args.p_organization_id);
    if (org) org.key_binding_policy = args.p_policy;
    return json(200, null);
  }

  /** move_provider_accounts (20261214000000): every move or none, each checked as the trigger checks it. */
  private moveProviderAccounts(args: Row): Response {
    const raise = (message: string) => json(400, { code: 'P0001', details: null, hint: null, message });
    const moves = args.p_moves as Array<{ accountRefDigest: string; apiKeyId: string }>;
    const planned: Array<[Row, string]> = [];
    for (const move of moves) {
      const row = this.rows('provider_accounts').find((candidate) =>
        !candidate.revoked_at && candidate.account_ref_digest === move.accountRefDigest && candidate.user_id === args.p_user_id);
      if (!row) return raise('provider_account_not_found');
      const key = this.rows('api_keys').find((candidate) => candidate.id === move.apiKeyId);
      if (!key || key.status !== 'active' || key.revoked_at) return raise('provider_account_key_not_active');
      if (key.user_id !== row.user_id || key.organization_id !== row.organization_id) return raise('provider_account_key_mismatch');
      planned.push([row, move.apiKeyId]);
    }
    for (const [row, keyId] of planned) row.api_key_id = keyId;
    return json(200, null);
  }

  /** Apply the `eq` filters, `order` and `limit` a PostgREST GET carries. */
  private select(table: string, params: URLSearchParams): Row[] {
    let rows = this.rows(table).filter((row) => matches(row, params));
    const order = params.get('order');
    if (order) {
      const [column, direction] = order.split('.');
      // Code-unit comparison (the same comparator `gt` / `lt` filters use) keeps the ordering
      // consistent with keyset paging: a cursor built from one ordering and filtered with the
      // other can skip or repeat rows on mixed-case or punctuated values.
      rows.sort((a, b) => {
        const av = String(a[column]);
        const bv = String(b[column]);
        const cmp = av < bv ? -1 : av > bv ? 1 : 0;
        return direction === 'desc' ? -cmp : cmp;
      });
    }
    // `.range(a, b)` arrives as offset + limit. Like PostgREST, never answer with more than
    // `max_rows` (supabase/config.toml [api]) and say nothing when it cuts the result.
    const offset = Number(params.get('offset') ?? 0);
    const limit = params.get('limit');
    const wanted = limit === null ? Infinity : Number(limit);
    return rows.slice(offset, offset + Math.min(wanted, POSTGREST_MAX_ROWS));
  }

  private respondWithRows(rows: Row[], params: URLSearchParams, wantsObject: boolean, status = 200): Response {
    const projected = rows.map((row) => project(row, params.get('select')));
    if (!wantsObject) return json(status, projected);
    if (projected.length !== 1) {
      return json(406, {
        code: 'PGRST116',
        details: `The result contains ${projected.length} rows`,
        hint: null,
        message: 'JSON object requested, multiple (or no) rows returned',
      });
    }
    return json(status, projected[0]);
  }

  private unauthorizedForKv(request: Request): Response | null {
    if (request.headers.get('Authorization') === `Bearer ${this.cloudflareToken}`) return null;
    return json(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
  }

  /**
   * Cloudflare KV "read key-value pair" (GET, raw value or 404), "write key-value pair"
   * (PUT) and "delete key-value pair" (DELETE, 200 whether or not the key existed). All
   * require the account's API token.
   */
  private async handleKv(request: Request, accountId: string, namespaceId: string, key: string): Promise<Response> {
    if (request.method === 'GET') {
      const failure = this.takeFailure('kv-read');
      if (failure) return respondWithFailure(failure, 'kv-read');
      const denied = this.unauthorizedForKv(request);
      if (denied) return denied;
      const entry = this.kvEntry(accountId, namespaceId, key);
      if (!entry) return json(404, { success: false, errors: [{ code: 10009, message: "get: 'key not found'" }] });
      return new Response(entry.value, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    if (request.method === 'DELETE') {
      const failure = this.takeFailure('kv-delete');
      if (failure) return respondWithFailure(failure, 'kv-delete');
      const denied = this.unauthorizedForKv(request);
      if (denied) return denied;
      this.kv.delete(`${accountId}/${namespaceId}/${key}`);
      return json(200, { success: true, errors: [], messages: [], result: null });
    }
    const failure = this.takeFailure('kv');
    if (failure) return respondWithFailure(failure, 'kv');
    if (request.method !== 'PUT') throw new Error(`fake backend: unsupported KV method ${request.method}`);
    const denied = this.unauthorizedForKv(request);
    if (denied) return denied;
    this.kv.set(`${accountId}/${namespaceId}/${key}`, {
      value: await request.text(),
      contentType: request.headers.get('Content-Type'),
    });
    this.onKvPut?.(key);
    return json(200, { success: true, errors: [], messages: [], result: null });
  }

  /** Cloudflare KV "list keys": names only, `prefix` filter, cursor pagination. */
  private handleKvList(request: Request, url: URL, accountId: string, namespaceId: string): Response {
    const failure = this.takeFailure('kv-list');
    if (failure) return respondWithFailure(failure, 'kv-list');
    if (request.method !== 'GET') throw new Error(`fake backend: unsupported KV list method ${request.method}`);
    const denied = this.unauthorizedForKv(request);
    if (denied) return denied;
    const scope = `${accountId}/${namespaceId}/`;
    const prefix = url.searchParams.get('prefix') ?? '';
    const names = [...this.kv.keys()]
      .filter((k) => k.startsWith(scope))
      .map((k) => k.slice(scope.length))
      .filter((name) => name.startsWith(prefix))
      .sort();
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const page = names.slice(start, start + this.kvListPageSize);
    const next = start + page.length;
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: page.map((name) => ({ name })),
      result_info: { count: page.length, cursor: next < names.length ? String(next) : '' },
    });
  }
}

/**
 * The `eq`, `is.null`, `in` and `gt` filters a PostgREST request carries; `select`, `limit`
 * and `order` are not filters.
 */
function matches(row: Row, params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (key === 'select' || key === 'limit' || key === 'offset' || key === 'order') continue;
    if (value === 'is.null') {
      if (row[key] !== null && row[key] !== undefined) return false;
      continue;
    }
    const inList = value.match(/^in\.\((.*)\)$/);
    if (inList) {
      const members = inList[1].split(',').map((member) => member.replace(/^"(.*)"$/, '$1'));
      if (!members.includes(String(row[key]))) return false;
      continue;
    }
    const gt = value.match(/^gt\.(.*)$/);
    if (gt) {
      if (String(row[key]) <= gt[1]) return false;
      continue;
    }
    const eq = value.match(/^eq\.(.*)$/);
    if (!eq) throw new Error(`fake backend: unsupported filter ${key}=${value}`);
    if (String(row[key]) !== eq[1]) return false;
  }
  return true;
}

/** PostgREST column projection for a flat `select=a,b,c` (or `*`). */
function project(row: Row, select: string | null): Row {
  if (!select || select === '*') return { ...row };
  const columns = select.split(',').map((column) => column.trim());
  for (const column of columns) {
    if (!/^[a-z_][a-z0-9_]*$/.test(column)) throw new Error(`fake backend: unsupported select ${select}`);
  }
  // A column the schema has but the row never set reads as NULL, as Postgres returns it.
  return Object.fromEntries(columns.map((column) => [column, row[column] ?? null]));
}
