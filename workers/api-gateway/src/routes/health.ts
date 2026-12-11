import { createSupabaseClient } from '../../../lib/supabase';
import { GATEWAY_ERROR_CODE } from '../error-codes';
import { dependencyRetryHeaders, isSupabaseRefusal } from '../lib/coded-errors';

type ComponentStatus = 'healthy' | 'degraded' | 'unhealthy';

const PAGERDUTY_EVENTS_URL = 'https://events.pagerduty.com/v2/enqueue';
const PAGERDUTY_DEDUP_KEY = 'api-gateway-health';
const DB_CHECK_TIMEOUT_MS = 5_000;
const DO_CHECK_TIMEOUT_MS = 2_000;
/**
 * The one quota object `/health` asks. A fixed name, so the probe reaches the same object
 * every time and creates it once; it cannot be a real counter, which the gateway names by
 * org id (a UUID) and the toolkit by `<orgId>:<meter>`. It is never charged, so `/status`
 * answers `uninitialized` without writing storage.
 */
export const HEALTH_QUOTA_OBJECT = '__health__';
const HEALTH_STATUS_URL = 'http://quota.local/status';

/** The database probe's answer, and whether Supabase refused the service-role key (401 or 403). */
interface DatabaseCheck {
  status: ComponentStatus;
  refused: boolean;
}

const DATABASE_UNREACHABLE: DatabaseCheck = { status: 'unhealthy', refused: false };

interface HealthCheckResult {
  database: ComponentStatus;
  // Healthy when the quota object answers `/status`; unhealthy when the binding is absent or the object does not answer.
  durableObjects: 'healthy' | 'unhealthy';
  timestamp: string;
}

/**
 * Health check handler: verifies Supabase connectivity and Durable Object liveness.
 * Returns 200 when all components are healthy, 503 otherwise.
 * Used for monitoring, uptime alerts, and load balancer health checks.
 *
 * When unhealthy and a PagerDuty integration key is configured, fires a trigger
 * event to PagerDuty as a fire-and-forget side effect via waitUntil.
 */
export async function handleHealthCheck(
  supabaseUrl: string,
  serviceRoleKey: string,
  quotaDO: DurableObjectNamespace,
  opts?: {
    pdKey?: string;
    waitUntil?: (p: Promise<unknown>) => void;
  },
): Promise<Response> {
  const [dbCheck, doCheck] = await Promise.allSettled([
    checkDatabase(supabaseUrl, serviceRoleKey),
    checkDurableObject(quotaDO),
  ]);

  const database = dbCheck.status === 'fulfilled' ? dbCheck.value : DATABASE_UNREACHABLE;
  const result: HealthCheckResult = {
    database: database.status,
    durableObjects: doCheck.status === 'fulfilled' ? doCheck.value : 'unhealthy',
    timestamp: new Date().toISOString(),
  };

  const allHealthy = result.database === 'healthy' && result.durableObjects === 'healthy';
  const status = allHealthy ? 200 : 503;

  if (!allHealthy && opts?.pdKey && opts?.waitUntil) {
    opts.waitUntil(firePagerDutyAlert(opts.pdKey, result));
  }

  // A 503 carries `code` beside the component fields; a 200 body is unchanged.
  const body = allHealthy ? result : { ...result, code: GATEWAY_ERROR_CODE.UNHEALTHY };
  const configured = Boolean(supabaseUrl) && Boolean(serviceRoleKey) && quotaDO != null;
  const retry = dependencyDown(result, database, configured) ? dependencyRetryHeaders() : {};
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...retry },
  });
}

/**
 * Whether the unhealthy answer is a dependency down, which a wait may fix, so it carries `Retry-After`: the
 * settings are set and the quota namespace bound (`configured`), Supabase did not refuse the key, and either the
 * database probe or the quota object's probe failed. An unbound `QUOTA_DO` or an unset `SUPABASE_URL` or
 * `SUPABASE_SERVICE_ROLE_KEY` is a missing setting, and a refused key needs an operator: no wait fixes either.
 */
function dependencyDown(result: HealthCheckResult, database: DatabaseCheck, configured: boolean): boolean {
  if (!configured || database.refused) return false;
  return database.status !== 'healthy' || result.durableObjects !== 'healthy';
}

async function checkDatabase(supabaseUrl: string, serviceRoleKey: string): Promise<DatabaseCheck> {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('db health check timeout')), DB_CHECK_TIMEOUT_MS),
  );
  try {
    const sb = createSupabaseClient(supabaseUrl, serviceRoleKey);
    const result = await Promise.race([
      sb.query('organizations', { select: 'id', limit: 1 }),
      timeout,
    ]);
    return result.ok ? { status: 'healthy', refused: false } : { status: 'degraded', refused: isSupabaseRefusal(result.error) };
  } catch {
    return DATABASE_UNREACHABLE;
  }
}

/**
 * Asks the one health object for `/status` (error-and-limit-handling.md step 9): the binding being
 * present says nothing about whether an object answers. One Durable Object request per probe, on the
 * same object every time (`HEALTH_QUOTA_OBJECT`), which only reads its state.
 */
async function checkDurableObject(quotaDO: DurableObjectNamespace): Promise<'healthy' | 'unhealthy'> {
  if (quotaDO == null) return 'unhealthy';
  try {
    const response = await quotaDO.get(quotaDO.idFromName(HEALTH_QUOTA_OBJECT)).fetch(HEALTH_STATUS_URL, {
      signal: AbortSignal.timeout(DO_CHECK_TIMEOUT_MS),
    });
    return response.ok ? 'healthy' : 'unhealthy';
  } catch {
    return 'unhealthy';
  }
}

async function firePagerDutyAlert(pdKey: string, result: HealthCheckResult): Promise<void> {
  const unhealthyComponents = [
    result.database !== 'healthy' ? `database=${result.database}` : null,
    result.durableObjects !== 'healthy' ? `durableObjects=${result.durableObjects}` : null,
  ]
    .filter(Boolean)
    .join(', ');

  const body = {
    routing_key: pdKey,
    event_action: 'trigger',
    dedup_key: PAGERDUTY_DEDUP_KEY,
    payload: {
      summary: `api-gateway health check failed: ${unhealthyComponents}`,
      severity: 'critical',
      source: 'api-gateway',
      timestamp: result.timestamp,
      custom_details: result,
    },
  };

  try {
    const res = await fetch(PAGERDUTY_EVENTS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.warn('[health] PagerDuty alert rejected:', res.status);
    }
  } catch {
    // Fire-and-forget: alerting failure must not affect the health response.
  }
}
