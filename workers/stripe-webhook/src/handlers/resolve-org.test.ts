import { describe, it, expect, afterEach, vi } from 'vitest';
import { resolveOrgId } from './resolve-org';
import { firstRow, httpError, okRows, updatedRows, world } from '../test-support';

const ORG_ID = '550e8400-e29b-41d4-a716-446655440000';
const CUSTOMER_ID = 'cus_1';

// A real `createSupabaseAdmin` over a stubbed transport (see test-support.ts): what each lookup
// asks Supabase, and what it makes of the answer, is the production code's.
afterEach(() => vi.unstubAllGlobals());

/** An unlinked customer: no org holds it, so the lookup answers no rows. */
const UNLINKED = { 'GET organizations': okRows([]) };

describe('resolveOrgId', () => {
  it('returns the linked org without touching the link', async () => {
    const w = world({ 'GET organizations': okRows([{ id: 'org-linked' }]) });

    expect(await resolveOrgId(CUSTOMER_ID, w.db, ORG_ID)).toEqual({ ok: true, orgId: 'org-linked' });
    expect(w.supabase.find('GET', 'organizations')!.url.searchParams.get('stripe_customer_id')).toBe(`eq.${CUSTOMER_ID}`);
    expect(w.supabase.find('PATCH', 'organizations')).toBeUndefined();
  });

  it('links an unlinked customer to the org its metadata names, only where that org has no customer', async () => {
    const w = world({ ...UNLINKED, 'PATCH organizations': updatedRows([{ id: ORG_ID }]) });

    expect(await resolveOrgId(CUSTOMER_ID, w.db, ORG_ID)).toEqual({ ok: true, orgId: ORG_ID });

    const link = w.supabase.find('PATCH', 'organizations')!;
    expect(firstRow(link)).toEqual({ stripe_customer_id: CUSTOMER_ID });
    // The guard against overwriting: an org already linked matches no row and is left alone.
    expect(link.url.searchParams.get('id')).toBe(`eq.${ORG_ID}`);
    expect(link.url.searchParams.get('stripe_customer_id')).toBe('is.null');
  });

  it.each([undefined, null, ''])('fails without linking when metadata names no org (%s)', async (metadataOrgId) => {
    const w = world(UNLINKED);

    expect(await resolveOrgId(CUSTOMER_ID, w.db, metadataOrgId)).toEqual({ ok: false, error: `No org found for Stripe customer ${CUSTOMER_ID}` });
    expect(w.supabase.find('PATCH', 'organizations')).toBeUndefined();
  });

  it('refuses a metadata org id that is not a UUID before it reaches a query', async () => {
    const w = world(UNLINKED);

    const result = await resolveOrgId(CUSTOMER_ID, w.db, 'x&id=neq.y');

    expect(result).toEqual({ ok: false, error: `No org found for Stripe customer ${CUSTOMER_ID}: metadata.org_id is not a UUID` });
    // Only the customer lookup went out; nothing carries the hostile value.
    expect(w.trail()).toEqual(['GET organizations']);
    expect(w.supabase.requests.some((request) => request.url.href.includes('neq.y'))).toBe(false);
  });

  it('fails when the named org is missing or already linked to another customer', async () => {
    const w = world({ ...UNLINKED, 'PATCH organizations': updatedRows([]) });

    expect(await resolveOrgId(CUSTOMER_ID, w.db, ORG_ID)).toEqual({
      ok: false,
      error: `No org found for Stripe customer ${CUSTOMER_ID}: org ${ORG_ID} from metadata.org_id is missing or linked to another customer`,
    });
  });

  it('propagates a lookup failure', async () => {
    const w = world({ 'GET organizations': httpError(500, 'timeout') });

    expect(await resolveOrgId(CUSTOMER_ID, w.db, ORG_ID)).toEqual({ ok: false, error: 'Failed to find org: HTTP 500: timeout' });
  });

  it('propagates a link failure', async () => {
    const w = world({ ...UNLINKED, 'PATCH organizations': httpError(500, 'timeout') });

    expect(await resolveOrgId(CUSTOMER_ID, w.db, ORG_ID)).toEqual({ ok: false, error: 'Failed to link Stripe customer: HTTP 500: timeout' });
  });
});
