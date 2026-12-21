/**
 * Every key prefix written to `RATE_LIMIT_KV`, the one KV namespace this Worker binds.
 *
 * The rate limiters, the admin-view audit and the Auth0 log poller share it, so the
 * prefixes are what keep one feature from reading or overwriting another's entries. They
 * live together so a new one is written next to the others, and `kv-keys.test.ts` fails
 * if any prefix starts with another. Changing a value orphans the entries already stored
 * under it: a rate window or an audit window resets, and the poller loses its checkpoint and
 * restarts from Auth0's newest page, skipping whatever it had not yet read.
 */
export const KV_KEY_PREFIX = {
  /** Per-identity throttle (`rate-limit.ts`), keyed by the caller's identity. */
  IDENTITY_RATE_LIMIT: 'gw_id_rl:',
  /** Per-org throttle (`rate-limit.ts`), keyed by org id. */
  ORG_RATE_LIMIT: 'gw_org_rl:',
  /** Staff org-view audit dedup (`admin-view-audit.ts`), keyed by `<userId>:<orgId>`. */
  ADMIN_VIEW_AUDIT: 'gw_admin_view:',
  /** Auth0 log poller (`auth0-log-poller.ts`): its checkpoint and cached management token. */
  AUTH0_LOGS: 'auth0_logs:',
} as const;
