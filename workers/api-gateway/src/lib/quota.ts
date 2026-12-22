/**
 * Quota service: Client for Durable Object quota checks
 */

import { createSupabaseClient } from '../../../lib/supabase';
import { effectivePlan } from '../../../lib/billing';
import { MS_PER_SECOND } from '../../../lib/constants';
import { HTTP_STATUS, RETRY_AFTER_HEADER } from '../../../lib/http/status';
import { QUOTA_MINUTE_WINDOW_SECONDS } from '../durable-objects/quota';
import { UNITS_PER_REQUEST, USAGE_METRIC_REQUESTS } from './usage-ledger';
import { recordQuotaFailOpen } from './quota-fail-open';
import { GATEWAY_ERROR_CODE } from '../error-codes';
import { inDependencySpan, recordDependencyFailure, supabaseErrorType, type DependencyTracer } from './dependency-span';
import { readOrgRow, type OrgRowRead } from './helpers';

/** Names of the spans around the two dependency calls (step 3). */
export const QUOTA_SPAN = { PLAN_LOOKUP: 'supabase.organizations_plan', RESERVE: 'quota_do.check_and_reserve' } as const;

/**
 * `error.type` of a failed quota call (observability-toolkit
 * docs/reliability/error-and-limit-handling.md step 2), the twin of
 * `ORG_QUOTA_ERROR_TYPE` in that repo's `services/shared/org-quota.ts`; the two
 * repos share no code. A non-2xx reply that is not a 429 is its status as a
 * string instead. This call sets no timeout, so there is no `timeout` class.
 */
export const QUOTA_ERROR_TYPE = {
  /** The object is shedding load (`.overloaded`); never retried. */
  OVERLOADED: 'do_overloaded',
  /** Would have passed on a retry (`.retryable`). */
  TRANSIENT: 'do_transient',
  /**
   * Thrown in the object (`.remote`): usually `QuotaDurableObject`'s own code,
   * outside the handler's catch; an exceeded memory or CPU limit sets it too.
   */
  REMOTE_EXCEPTION: 'do_remote_exception',
  /** A reply that does not parse or does not match the schema. */
  INVALID_REPLY: 'do_invalid_reply',
  OTHER: '_OTHER',
} as const;

/** A reply from the quota object this module cannot use, with its class. */
export class QuotaReplyError extends Error {
  constructor(readonly errorType: string, message: string) {
    super(message);
    this.name = 'QuotaReplyError';
  }
}

/** The flags Cloudflare sets on an error a Durable Object call throws. */
type DurableObjectErrorFlags = { overloaded?: unknown; retryable?: unknown; remote?: unknown };

/**
 * The class of an error a quota call threw. Tested in this order, so an
 * overloaded error, which can also be retryable, is never read as transient.
 */
export function classifyQuotaError(error: unknown): string {
  if (error instanceof QuotaReplyError) return error.errorType;
  if (typeof error !== 'object' || error === null) return QUOTA_ERROR_TYPE.OTHER;
  const flags = error as DurableObjectErrorFlags;
  if (flags.overloaded === true) return QUOTA_ERROR_TYPE.OVERLOADED;
  if (flags.retryable === true) return QUOTA_ERROR_TYPE.TRANSIENT;
  if (flags.remote === true) return QUOTA_ERROR_TYPE.REMOTE_EXCEPTION;
  return QUOTA_ERROR_TYPE.OTHER;
}
import {
  QuotaCheckResponseSchema,
  QuotaStatusResponseSchema,
} from '../../../lib/types/schemas';
import type {
  OrgPlanRow,
  OrgQuotaMiddlewareOptions,
  QuotaCheckRequest,
  QuotaCheckResponse,
  QuotaStatusResponse,
} from '../../../lib/types/schemas';

// Re-export for backward compatibility
export type {
  OrgPlanRow,
  OrgQuotaMiddlewareOptions,
  QuotaCheckRequest,
  QuotaCheckResponse,
  QuotaStatusResponse,
};

function extractErrorMessage(raw: unknown, fallback: string): string {
  if (raw !== null && typeof raw === 'object' && 'error' in raw) {
    return String((raw as { error: unknown }).error);
  }
  return fallback;
}

export async function checkAndReserve(
  doNamespace: DurableObjectNamespace,
  request: QuotaCheckRequest,
): Promise<QuotaCheckResponse> {
  const id = doNamespace.idFromName(request.orgId);
  const obj = doNamespace.get(id);

  const response = await obj.fetch(
    new Request('http://quota.local/check-and-reserve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }),
  );

  const raw: unknown = await response.json().catch(() => undefined);

  if (!response.ok && response.status !== 429) {
    // 429 falls through to parse: the DO always returns a full QuotaCheckResponse body
    // on rate-limit rejections (allowed: false, reason, remainingMinute/remainingMonthly).
    throw new QuotaReplyError(String(response.status), `Quota check failed: ${extractErrorMessage(raw, response.statusText)}`);
  }

  const parsed = QuotaCheckResponseSchema.safeParse(raw);
  if (!parsed.success) throw new QuotaReplyError(QUOTA_ERROR_TYPE.INVALID_REPLY, `Quota check reply ${response.status} does not match the schema`);
  return parsed.data;
}

/**
 * Name of the quota object that counts an org's telemetry ingest, one unit per
 * authenticated request to `obtool-ingest`. That Worker writes it through its own binding
 * to this class; the name is a contract with `orgQuotaObjectName` in
 * observability-toolkit `services/shared/org-quota.ts`. The gateway only reads it: its own
 * requests are counted in the object named by the bare org id.
 */
export function ingestQuotaObjectName(orgId: string): string {
  return `${orgId}:ingest`;
}

/** `/status` of one quota object: an org id for the gateway's own meter, or a name above. */
export async function getQuotaStatus(
  doNamespace: DurableObjectNamespace,
  objectName: string,
): Promise<QuotaStatusResponse> {
  const id = doNamespace.idFromName(objectName);
  const obj = doNamespace.get(id);

  const response = await obj.fetch(
    new Request('http://quota.local/status', {
      method: 'GET',
    }),
  );

  if (!response.ok) {
    throw new Error(`Status check failed: ${response.statusText}`);
  }

  return QuotaStatusResponseSchema.parse(await response.json());
}

/**
 * Seconds from `now` until midnight UTC on the first day of the next calendar month.
 * Used for the monthly `Retry-After` value and the IETF RateLimit `t=` field.
 */
const FIRST_DAY_OF_MONTH = 1;

export function secondsToMonthReset(now: number = Date.now()): number {
  const d = new Date(now);
  // Date.UTC rolls month 12 over to January of the next year.
  const reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, FIRST_DAY_OF_MONTH);
  return Math.max(0, Math.ceil((reset - now) / MS_PER_SECOND));
}

/**
 * IETF draft-ietf-httpapi-ratelimit-headers-11 `RateLimit-Policy` header value.
 * Enterprise (monthlyLimit null) has no "month" item because there is no limit to declare.
 * Returns an empty string when no limit information is available.
 */
export function buildRateLimitPolicyHeader(
  minuteLimit: number | null | undefined,
  monthlyLimit: number | null | undefined,
): string {
  const parts: string[] = [];
  if (minuteLimit != null) parts.push(`"minute";q=${minuteLimit};w=${QUOTA_MINUTE_WINDOW_SECONDS}`);
  if (monthlyLimit != null) parts.push(`"month";q=${monthlyLimit}`);
  return parts.join(', ');
}

/**
 * IETF draft-ietf-httpapi-ratelimit-headers-11 `RateLimit` header value.
 * `t=` is the time-to-reset in seconds for each window.
 * Returns an empty string when no remaining information is available.
 */
export function buildRateLimitHeader(
  remainingMinute: number | null | undefined,
  minuteWindowResetsIn: number | null | undefined,
  remainingMonthly: number | null | undefined,
  monthlyLimit: number | null | undefined,
  now: number = Date.now(),
): string {
  const parts: string[] = [];
  if (remainingMinute != null) {
    const t = minuteWindowResetsIn ?? QUOTA_MINUTE_WINDOW_SECONDS;
    parts.push(`"minute";r=${remainingMinute};t=${t}`);
  }
  // Include the month item only when the plan has a finite ceiling. The DO sets
  // remainingMonthly=null and monthlyLimit=null for enterprise (unlimited), so both
  // guards fire together. monthlyLimit is not used in the value itself — it is a
  // "plan has a monthly ceiling" flag that mirrors why remainingMonthly is non-null.
  if (remainingMonthly != null && monthlyLimit != null) {
    parts.push(`"month";r=${remainingMonthly};t=${secondsToMonthReset(now)}`);
  }
  return parts.join(', ');
}

/**
 * The org row for a request, read once inside the plan-lookup span. The router reads it here
 * and hands the same answer to `enforceOrgQuota` and to the route handler.
 */
export function readOrgRowTraced(
  opts: Pick<OrgQuotaMiddlewareOptions, 'supabaseUrl' | 'serviceRoleKey'>,
  orgId: string,
  tracer?: DependencyTracer,
): Promise<OrgRowRead> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  return inDependencySpan(tracer, QUOTA_SPAN.PLAN_LOOKUP, async (span) => {
    const read = await readOrgRow(sb, orgId);
    if (read.status === 'failed') recordDependencyFailure(span, supabaseErrorType(read.error));
    return read;
  });
}

/**
 * Middleware helper: resolve the org's plan from the row read for this request, run the quota
 * check, return 429 if exceeded.
 * If the quota DO is unavailable, allows the request through (fail-open) and
 * writes the `ALERT quota_fail_open` record (`quota-fail-open.ts`). The edge
 * rate limit is the second limit behind it.
 * `chargeMonthly: false` (CR58) counts the request toward the minute window only.
 */
export async function enforceOrgQuota(
  orgId: string,
  opts: OrgQuotaMiddlewareOptions,
  {
    chargeMonthly = true,
    tracer,
    org: orgRead,
  }: {
    chargeMonthly?: boolean;
    tracer?: DependencyTracer | undefined;
    /**
     * The org row as read for this request (`readOrgRowTraced`). The router and ingest always
     * pass it; absent, it is read here, which only the unit tests rely on.
     */
    org?: OrgRowRead;
  } = {},
): Promise<{ ok: true; rateLimitHeaders: Record<string, string> } | { ok: false; response: Response }> {
  const read = orgRead ?? await readOrgRowTraced(opts, orgId, tracer);

  // Step 5: a plan that cannot be read is not the unpaid plan. Counting under it
  // would switch an org the object holds at quota_version 0 to starter limits and
  // answer a paying org 429 during a Supabase outage. Send no reservation, admit
  // the request, and say so; the edge rate limit still bounds the rate.
  if (read.status === 'failed') {
    recordQuotaFailOpen({ orgId, reason: 'plan_unreadable', errorType: supabaseErrorType(read.error), rateLimitKvBound: opts.rateLimitKvBound === true });
    return { ok: true, rateLimitHeaders: {} };
  }
  // An org with no row keeps the unpaid plan.
  const org = read.status === 'found' ? read.org : null;

  // CR37: a stored paid plan counts only while billing is in good standing.
  const planKey = effectivePlan(org?.current_plan, org?.billing_status);
  const quotaVersion: number = org?.quota_version ?? 0;
  const requestId = crypto.randomUUID();

  let quota: QuotaCheckResponse;
  try {
    quota = await inDependencySpan(tracer, QUOTA_SPAN.RESERVE, async (span) => {
      try {
        return await checkAndReserve(opts.doNamespace as DurableObjectNamespace, {
          orgId,
          metricKey: USAGE_METRIC_REQUESTS,
          units: UNITS_PER_REQUEST,
          requestId,
          planKey,
          quotaVersion,
          chargeMonthly,
        });
      } catch (error) {
        recordDependencyFailure(span, classifyQuotaError(error));
        throw error;
      }
    });
  } catch (error) {
    // Fail-open: if DO is unavailable, allow request through with no rate limit headers, and say so.
    recordQuotaFailOpen({ orgId, reason: 'quota_unavailable', errorType: classifyQuotaError(error), rateLimitKvBound: opts.rateLimitKvBound === true });
    return { ok: true, rateLimitHeaders: {} };
  }

  const rateLimitHeaders: Record<string, string> = {};

  // Legacy X-RateLimit-* headers (kept until callers migrate to the IETF draft fields).
  if (quota.remainingMinute != null) {
    rateLimitHeaders['X-RateLimit-Remaining-Minute'] = String(quota.remainingMinute);
  }
  if (quota.remainingMonthly != null) {
    rateLimitHeaders['X-RateLimit-Remaining-Monthly'] = String(quota.remainingMonthly);
  }

  // IETF draft-ietf-httpapi-ratelimit-headers-11 fields.
  const policy = buildRateLimitPolicyHeader(quota.minuteLimit, quota.monthlyLimit);
  if (policy) rateLimitHeaders['RateLimit-Policy'] = policy;
  const rl = buildRateLimitHeader(
    quota.remainingMinute,
    quota.minuteWindowResetsIn,
    quota.remainingMonthly,
    quota.monthlyLimit,
  );
  if (rl) rateLimitHeaders['RateLimit'] = rl;

  if (!quota.allowed) {
    const retryAfter = quota.reason === 'minute_limit'
      ? (quota.minuteWindowResetsIn ?? QUOTA_MINUTE_WINDOW_SECONDS)
      : secondsToMonthReset();
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ error: { message: 'Too Many Requests', code: GATEWAY_ERROR_CODE.ORG_QUOTA_EXCEEDED, reason: quota.reason } }),
        {
          status: HTTP_STATUS.TOO_MANY_REQUESTS,
          headers: {
            'Content-Type': 'application/json',
            [RETRY_AFTER_HEADER]: String(retryAfter),
            ...rateLimitHeaders,
          },
        },
      ),
    };
  }

  return { ok: true, rateLimitHeaders };
}
