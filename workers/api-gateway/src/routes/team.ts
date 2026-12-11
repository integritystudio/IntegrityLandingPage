import { conflict, forbidden, getBearerToken, notFound, ok, serviceUnavailable, unauthorized } from '../../../lib/http';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import { getDomain } from 'tldts';
import { isFreeEmailDomain } from '../lib/free-email-domains';
import { issuerHost, resolveJwtRateLimited, resolveUserId, writeAuditLog, type UserTokenOptions } from '../lib/helpers';
import { GATEWAY_ERROR_CODE } from '../error-codes';

/**
 * "Join your team" (CR54). The receiver gives every signup a personal org and never creates
 * a team org (sign-up review S1, option A): an operator creates one per customer domain.
 * These routes let a user join the team org for their email domain on request: GET says
 * whether there is one to join, POST joins it as a member once Auth0 says the address is
 * verified. Only an existing team org can be joined. Later provisions put the member's keys
 * in it. A domain of an open mailbox provider is never a team, even if an org for it exists
 * (review S1). Self-serve team creation is observability-toolkit
 * `docs/roadmap/team-org-domain-verification.md`.
 */
interface TeamHandlerOptions extends UserTokenOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
}

interface TeamOrgRow extends Record<string, unknown> {
  id: string;
  name: string;
}

interface MembershipRow extends Record<string, unknown> {
  role: string;
  status: string;
}

interface UserinfoBody {
  email?: unknown;
  email_verified?: unknown;
}

const TEAM_ORG_TYPE = 'team';
const ACTIVE_MEMBERSHIP = 'active';
/** Joiners are members, never owners: an owner is set by the operator who creates the team org. */
const JOINED_ROLE = 'member';
const MEMBERSHIP_CONFLICT_COLUMNS = 'organization_id,user_id';
const AUTH0_USERINFO_PATH = '/userinfo';
/** Auth0 statuses on /userinfo that mean the token, not Auth0, is the problem. */
const USERINFO_TOKEN_REJECTED = new Set([401, 403]);

/**
 * The registrable domain of an address (`bob@eu.acme.com` → `acme.com`), lower-cased;
 * `null` when there is no `@` or the part after it is not under a public suffix.
 *
 * `organizations.domain` holds a registrable domain: the provisioning receiver
 * (observability-toolkit `emailToRegistrableDomainSchema`) derives it with the same
 * `tldts.getDomain` and the same default options. This returned the raw part after `@`
 * until 2026-12-10, so an address on a subdomain never found its team (sign-up review S13).
 * Change one side and the other must follow.
 */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 0 || at === email.length - 1) return null;
  return getDomain(email.slice(at + 1).trim());
}

/** The part after the last `@` as written, lower-cased, for the open-provider check. */
function mailboxHost(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();
}

/**
 * True when the address is on an open mailbox provider, by its host or its registrable
 * domain: reducing `a@mail.provider.com` to `provider.com` must not lose a listed host.
 */
function isOpenProviderAddress(email: string, domain: string): boolean {
  return isFreeEmailDomain(domain) || isFreeEmailDomain(mailboxHost(email));
}

type TeamLookup = { ok: true; team: TeamOrgRow | null } | { ok: false; error: Response };

async function findTeamOrg(sb: SupabaseClient, domain: string): Promise<TeamLookup> {
  const result = await sb.query<TeamOrgRow>('organizations', {
    select: 'id, name',
    filters: [
      { column: 'type', operator: 'eq', value: TEAM_ORG_TYPE },
      { column: 'domain', operator: 'eq', value: domain },
    ],
    limit: 1,
  });
  if (!result.ok) {
    console.error('[team] team org lookup failed for domain', domain, result.error);
    return { ok: false, error: serviceUnavailable('Failed to look up team', undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE) };
  }
  return { ok: true, team: result.data[0] ?? null };
}

type MembershipLookup = { ok: true; membership: MembershipRow | null } | { ok: false; error: Response };

async function findMembership(sb: SupabaseClient, orgId: string, userId: string): Promise<MembershipLookup> {
  const result = await sb.query<MembershipRow>('organization_memberships', {
    select: 'role, status',
    filters: [
      { column: 'organization_id', operator: 'eq', value: orgId },
      { column: 'user_id', operator: 'eq', value: userId },
    ],
    limit: 1,
  });
  if (!result.ok) {
    console.error('[team] membership lookup failed for org', orgId, result.error);
    return { ok: false, error: serviceUnavailable('Failed to look up membership', undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE) };
  }
  return { ok: true, membership: result.data[0] ?? null };
}

type VerifiedEmail = { ok: true; email: string } | { ok: false; error: Response };

/**
 * The verified address, from Auth0 itself. An access token carries no `email_verified` claim,
 * and `users.email` says nothing about verification, so /userinfo is the authority.
 *
 * `auth0Host` is the host the token was issued through, not the tenant domain: Auth0 serves
 * /userinfo for a token only on the hostname in its `iss`, so a token obtained via the custom
 * domain is refused by the tenant hostname and vice versa (CR70).
 */
async function fetchVerifiedEmail(auth0Host: string, token: string): Promise<VerifiedEmail> {
  let res: Response;
  try {
    res = await fetch(`https://${auth0Host}${AUTH0_USERINFO_PATH}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (err) {
    console.error('[team] Auth0 /userinfo unreachable', err);
    return { ok: false, error: serviceUnavailable('Could not verify email', undefined, GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE) };
  }
  if (USERINFO_TOKEN_REJECTED.has(res.status)) {
    return { ok: false, error: unauthorized('Could not verify email', undefined, GATEWAY_ERROR_CODE.USERINFO_REFUSED) };
  }
  if (!res.ok) {
    console.error('[team] Auth0 /userinfo returned', res.status);
    return { ok: false, error: serviceUnavailable('Could not verify email', undefined, GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE) };
  }
  // A 2xx whose body is not JSON is a reply this Worker cannot use: Auth0 is down for this
  // purpose (§ 2, "answered unreadably"). Uncaught, it escaped `route` as a 500.
  let body: UserinfoBody;
  try {
    body = await res.json() as UserinfoBody;
  } catch (err) {
    console.error('[team] Auth0 /userinfo answered a body that is not JSON', err);
    return { ok: false, error: serviceUnavailable('Could not verify email', undefined, GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE) };
  }
  if (typeof body !== 'object' || body === null) {
    console.error('[team] Auth0 /userinfo answered JSON that is not an object');
    return { ok: false, error: serviceUnavailable('Could not verify email', undefined, GATEWAY_ERROR_CODE.AUTH0_UNAVAILABLE) };
  }
  if (typeof body.email !== 'string' || body.email_verified !== true) {
    return { ok: false, error: forbidden('Verify your email address before joining your team', undefined, GATEWAY_ERROR_CODE.EMAIL_UNVERIFIED) };
  }
  return { ok: true, email: body.email };
}

/** GET /v1/me/team — the team org for the caller's email domain, if there is one, and whether they belong to it. */
export async function handleGetTeam(request: Request, opts: TeamHandlerOptions): Promise<Response> {
  const auth = await resolveJwtRateLimited(request, opts);
  if (!auth.ok) return auth.error;

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return user.error;

  const domain = emailDomain(user.email);
  if (!domain) return ok({ domain: null, team: null, member: false });
  if (isOpenProviderAddress(user.email, domain)) return ok({ domain, team: null, member: false });

  const lookup = await findTeamOrg(sb, domain);
  if (!lookup.ok) return lookup.error;
  if (!lookup.team) return ok({ domain, team: null, member: false });

  const membership = await findMembership(sb, lookup.team.id, user.userId);
  if (!membership.ok) return membership.error;

  return ok({
    domain,
    team: { id: lookup.team.id, name: lookup.team.name },
    member: membership.membership?.status === ACTIVE_MEMBERSHIP,
  });
}

/**
 * POST /v1/me/team — join the team org for the caller's verified email domain as a member.
 * Idempotent for an active member. A suspended or invited row is left alone (409): someone
 * put it in that state, and this route must not undo a removal.
 */
export async function handleJoinTeam(request: Request, opts: TeamHandlerOptions): Promise<Response> {
  const auth = await resolveJwtRateLimited(request, opts);
  if (!auth.ok) return auth.error;
  const token = getBearerToken(request);
  if (!token) return unauthorized('Missing bearer token', undefined, GATEWAY_ERROR_CODE.AUTH_MISSING);

  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const user = await resolveUserId(auth.sub, sb);
  if (!user.ok) return user.error;

  const verified = await fetchVerifiedEmail(issuerHost(auth.issuer), token);
  if (!verified.ok) return verified.error;

  const domain = emailDomain(verified.email);
  if (!domain) return forbidden('Your email address has no domain', undefined, GATEWAY_ERROR_CODE.TEAM_DOMAIN_INELIGIBLE);
  // A team org on such a domain would pool strangers' telemetry under its owner. None
  // exists (audited 2026-12-09) and the receiver no longer creates any; this keeps an
  // operator's mistake from opening one to joiners (review S1).
  if (isOpenProviderAddress(verified.email, domain)) return forbidden('Your email provider is not a team domain', undefined, GATEWAY_ERROR_CODE.TEAM_DOMAIN_INELIGIBLE);

  const lookup = await findTeamOrg(sb, domain);
  if (!lookup.ok) return lookup.error;
  if (!lookup.team) return notFound('No team exists for your email domain', undefined, GATEWAY_ERROR_CODE.TEAM_NOT_FOUND);
  const team = lookup.team;

  const inserted = await sb.insertOrIgnore('organization_memberships', {
    organization_id: team.id,
    user_id: user.userId,
    role: JOINED_ROLE,
    status: ACTIVE_MEMBERSHIP,
  }, MEMBERSHIP_CONFLICT_COLUMNS);
  if (!inserted.ok) {
    console.error('[team] membership insert failed for org', team.id, inserted.error);
    return serviceUnavailable('Failed to join team', undefined, GATEWAY_ERROR_CODE.SUPABASE_UNAVAILABLE);
  }

  if (inserted.data.length === 0) {
    const existing = await findMembership(sb, team.id, user.userId);
    if (!existing.ok) return existing.error;
    if (existing.membership?.status !== ACTIVE_MEMBERSHIP) {
      return conflict('Your membership of this team is not active; ask a team owner', undefined, GATEWAY_ERROR_CODE.TEAM_MEMBERSHIP_INACTIVE);
    }
    return ok({ organizationId: team.id, name: team.name, role: existing.membership.role, joined: false });
  }

  await writeAuditLog(sb, {
    organization_id: team.id,
    actor_user_id: user.userId,
    action: 'org.member_joined',
    target_type: 'organization_membership',
    target_id: user.userId,
    new_values: { role: JOINED_ROLE, domain },
  });

  return ok({ organizationId: team.id, name: team.name, role: JOINED_ROLE, joined: true });
}
