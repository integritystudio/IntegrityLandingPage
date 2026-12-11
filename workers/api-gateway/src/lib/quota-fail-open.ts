/**
 * The record of a quota check that failed open (observability-toolkit
 * docs/reliability/error-and-limit-handling.md § 4 and step 1): when the quota
 * Durable Object cannot answer, `enforceOrgQuota` admits the request, and this
 * writes one `ALERT quota_fail_open <json>` line, the form the daily
 * worker-signals check (SIGNAL 7) reads.
 *
 * The line is per org and interval, not per request: an outage fails every
 * request open, so each org gets one line per `QUOTA_FAIL_OPEN_INTERVAL_MS`,
 * carrying how many it suppressed since the last. The map of orgs is capped;
 * past `MAX_QUOTA_FAIL_OPEN_ORGS` the rest share one slot. The state is per
 * isolate. Logged at `console.warn`: the request was served (§ 6).
 */

export const QUOTA_FAIL_OPEN_INTERVAL_MS = 300_000;
export const MAX_QUOTA_FAIL_OPEN_ORGS = 100;
const SHARED_SLOT = 'every other org';

type Slot = { sentAt: number; suppressed: number };
const slots = new Map<string, Slot>();

/**
 * Why the request went through uncounted: the quota object could not answer
 * (`quota_unavailable`), or the org's plan could not be read, so no reservation
 * was sent at all (`plan_unreadable`, step 5).
 */
export type QuotaFailOpenReason = 'quota_unavailable' | 'plan_unreadable';

export type QuotaFailOpen = {
  orgId: string;
  reason: QuotaFailOpenReason;
  /** How the call failed, from a bounded set. */
  errorType: string;
  /**
   * Whether `RATE_LIMIT_KV` is bound: the edge limit, which always runs, is then
   * shared across isolates, and otherwise counted per isolate.
   */
  rateLimitKvBound: boolean;
};

/** Test-only: forget what has been logged. */
export function _resetQuotaFailOpenLog(): void {
  slots.clear();
}

/** Writes the `ALERT quota_fail_open` line when this org's slot is due, and counts the request otherwise. */
export function recordQuotaFailOpen(record: QuotaFailOpen, now: number = Date.now()): void {
  for (const [key, slot] of slots) {
    if (now - slot.sentAt >= QUOTA_FAIL_OPEN_INTERVAL_MS && slot.suppressed === 0) slots.delete(key);
  }
  const key = slots.has(record.orgId) || slots.size < MAX_QUOTA_FAIL_OPEN_ORGS ? record.orgId : SHARED_SLOT;
  const slot = slots.get(key);
  if (slot !== undefined && now - slot.sentAt < QUOTA_FAIL_OPEN_INTERVAL_MS) {
    slot.suppressed += 1;
    return;
  }
  slots.set(key, { sentAt: now, suppressed: 0 });
  console.warn(`ALERT quota_fail_open ${JSON.stringify({
    orgId: key === SHARED_SLOT ? SHARED_SLOT : record.orgId,
    reason: record.reason,
    'error.type': record.errorType,
    rateLimitKvBound: record.rateLimitKvBound,
    suppressedSinceLast: slot?.suppressed ?? 0,
  })}`);
}
