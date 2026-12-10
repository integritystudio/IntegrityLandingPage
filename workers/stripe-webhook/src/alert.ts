/**
 * An operator alert: one `console.error` line opening with `ALERT <kind>`, so a Workers
 * Logs query or alert rule on that prefix finds every one (sign-up review S5). `detail`
 * is serialised on the same line so the line stands on its own.
 */
export function alert(kind: string, detail: Record<string, unknown>): void {
  console.error(`ALERT ${kind} ${JSON.stringify(detail)}`);
}
