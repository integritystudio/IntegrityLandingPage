export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = Record<string, JsonValue>;

const CONTENT_TYPES = {
  json: 'application/json; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
} as const;

function withContentType(init: ResponseInit, contentType: string): Headers {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', contentType);
  return headers;
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: withContentType(init, CONTENT_TYPES.json),
  });
}

export function text(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { ...init, headers: withContentType(init, CONTENT_TYPES.text) });
}

export function html(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { ...init, headers: withContentType(init, CONTENT_TYPES.html) });
}

export function ok(data: unknown, init: ResponseInit = {}): Response {
  return json(data, { ...init, status: 200 });
}

export function created(data: unknown, init: ResponseInit = {}): Response {
  return json(data, { ...init, status: 201 });
}

export function noContent(init: ResponseInit = {}): Response {
  return new Response(null, { ...init, status: 204 });
}

/**
 * A path on this origin: a leading `/`, not followed by `/` or `\`, and no backslash,
 * whitespace or control character anywhere.
 *
 * Browsers read `\` as `/` and drop tabs and newlines from a URL, so `/\evil.com` and
 * `/<tab>/evil.com` both resolve to `//evil.com`, another host. Requiring the leading `/`
 * is what rejects a scheme (`https:`, `javascript:`, `data:`) and a value with whitespace
 * in front, which the Headers API would trim to expose whatever followed it.
 */
const SAME_ORIGIN_PATH = /^\/(?![/\\])[^\\\x00-\x20\x7f]*$/;

/**
 * Redirect response.
 * IMPORTANT: location MUST NOT contain user-controlled input.
 * Validate with URL/path parsing before passing.
 * Only allows a path on this origin (see {@link SAME_ORIGIN_PATH}); anything else throws.
 */
export function redirect(location: string, status = 302): Response {
  if (!SAME_ORIGIN_PATH.test(location)) {
    throw new Error('redirect: location must be a path on this origin, starting with a single "/"');
  }
  return new Response(null, { status, headers: { location } });
}
