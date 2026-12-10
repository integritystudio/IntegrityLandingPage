/**
 * An operator alert: one `console.error` line opening with `ALERT <kind>` (sign-up review
 * S5). The daily worker-signals check queries Workers Logs for that prefix and fails, so
 * emails the repo owner, on any (SIGNAL 7, docs/observability-signals.md). `detail` is
 * serialised on the same line so the line stands on its own.
 */
export function alert(kind: string, detail: Record<string, unknown>): void {
  console.error(`ALERT ${kind} ${JSON.stringify(detail)}`);
}
