/**
 * A span around one call to a dependency, with `error.type` on it when the call
 * fails (observability-toolkit docs/reliability/error-and-limit-handling.md § 6
 * and step 3); the twin of that repo's `services/shared/dependency-span.ts`.
 *
 * Workers custom spans (`ctx.tracing.enterSpan`, Cloudflare's "Custom spans"
 * page, read 2026-12-10, modified 2026-10-26) nest under the request's own span.
 * The request's span is left alone: a request served through a failed call
 * keeps an unset status. The tracer comes from the request's ExecutionContext
 * and is passed in; without one (a unit test) the call runs with no span.
 */

/** The part of a Workers span this module writes. */
export type DependencySpan = {
  setAttribute: (key: string, value: string | number | boolean) => unknown;
  setStatus: (status: { code: 'unset' | 'ok' | 'error'; message?: string }) => unknown;
};

/** The part of `ExecutionContext.tracing` this module calls. */
export type DependencyTracer = {
  enterSpan: <T>(name: string, callback: (span: DependencySpan) => T) => T;
};

/** Runs `call` inside a span named `name` when there is a tracer, and without one otherwise. */
export async function inDependencySpan<T>(
  tracer: DependencyTracer | undefined,
  name: string,
  call: (span: DependencySpan | undefined) => Promise<T>,
): Promise<T> {
  if (tracer === undefined) return call(undefined);
  return tracer.enterSpan(name, async span => call(span));
}

/** Marks the dependency call failed: `error.type` and an `Error` status on its own span only. */
export function recordDependencyFailure(span: DependencySpan | undefined, errorType: string): void {
  if (span === undefined) return;
  span.setAttribute('error.type', errorType);
  span.setStatus({ code: 'error', message: errorType });
}

/** The request's tracer, when its ExecutionContext has one. */
export function contextTracer(ctx: ExecutionContext | undefined): DependencyTracer | undefined {
  const tracing = (ctx as { tracing?: unknown } | undefined)?.tracing;
  return typeof tracing === 'object' && tracing !== null && typeof (tracing as { enterSpan?: unknown }).enterSpan === 'function'
    ? tracing as DependencyTracer
    : undefined;
}

const HTTP_STATUS_IN_ERROR = /^HTTP (\d{3})\b/;

/** The class of a failed Supabase REST call from its `error` text: the status (`HTTP 503: …`) or `_OTHER`. */
export function supabaseErrorType(error: string): string {
  return HTTP_STATUS_IN_ERROR.exec(error)?.[1] ?? '_OTHER';
}
