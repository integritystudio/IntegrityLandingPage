import { describe, it, expect } from 'vitest';
import { KV_KEY_PREFIX } from './kv-keys';

describe('KV_KEY_PREFIX', () => {
  const prefixes = Object.values(KV_KEY_PREFIX);

  it('ends every prefix with the `:` separator', () => {
    for (const prefix of prefixes) expect(prefix).toMatch(/^[a-z0-9_]+:$/);
  });

  it('never lets one prefix start with another, so no two features can share a key', () => {
    for (const a of prefixes) {
      for (const b of prefixes) {
        if (a !== b) expect(a.startsWith(b), `${a} starts with ${b}`).toBe(false);
      }
    }
  });

  it('keeps the stored values, since changing one orphans the entries under it', () => {
    expect(KV_KEY_PREFIX).toEqual({
      IDENTITY_RATE_LIMIT: 'gw_id_rl:',
      ORG_RATE_LIMIT: 'gw_org_rl:',
      ADMIN_VIEW_AUDIT: 'gw_admin_view:',
      AUTH0_LOGS: 'auth0_logs:',
    });
  });
});
