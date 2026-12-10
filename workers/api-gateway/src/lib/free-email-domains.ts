import freeEmailProviders from 'email-providers/all.json';

/**
 * Mailbox providers anyone can sign up for that `email-providers/all.json` lacks, as
 * registrable domains. Each was checked absent from all.json 2.28.0.
 *
 * The only copy: the receiver kept one until it stopped grouping users by domain
 * (sign-up review S1, option A). Since team orgs are created by an operator, this is a
 * second guard behind that, for POST /v1/me/team.
 */
export const OPEN_MAILBOX_DOMAINS_SUPPLEMENT: readonly string[] = [
  'duck.com', // DuckDuckGo Email Protection
  'fastmail.com',
  'tuta.io', 'tuta.com', 'tutanota.com', 'tutanota.de', 'tutamail.com', 'keemail.me',
  'posteo.de', 'posteo.net',
  'zohomail.com',
  'skiff.com',
  'passmail.net', 'passinbox.com', // Proton Pass aliases
  'simplelogin.com',
  'anonaddy.me', 'addy.io',
  'mozmail.com', // Firefox Relay
  'appleid.com', // registrable domain of privaterelay.appleid.com (Hide My Email)
];

const FREE_EMAIL_DOMAINS: ReadonlySet<string> = new Set(
  [...(freeEmailProviders as readonly string[]), ...OPEN_MAILBOX_DOMAINS_SUPPLEMENT].map(d => d.toLowerCase()),
);

/**
 * True when `domain` is a mailbox provider open to anyone (gmail.com, duck.com, pm.me, …).
 * Such a domain identifies no organization, so no one may be grouped by it: a team org
 * for it would pool strangers, with their telemetry, under whoever founded it (review S1).
 */
export function isFreeEmailDomain(domain: string): boolean {
  return FREE_EMAIL_DOMAINS.has(domain.trim().toLowerCase());
}
