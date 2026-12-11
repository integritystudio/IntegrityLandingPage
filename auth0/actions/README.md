# Auth0 Actions

Source for the Actions deployed to both tenants. Auth0 runs the code as uploaded; these files are
the reviewed copy, so change them here first and deploy from them.

| File | Action | Trigger | Secrets |
|---|---|---|---|
| `provision-user-and-enrich-token.cjs` | Provision User and Enrich Token — production `dev-68gg87ow4mg4kzyo`: `e5a1e2ee-bffa-4a80-8559-8fdb81a4bba6`; dev `dev-njjmghdzm23uy0p7`: `ff3ac594-3296-4549-939b-3a3dd837402a` (created and bound 2026-10-06, CR62) | `post-login` | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_TPA_CLIENT_IDS` |

`SUPABASE_TPA_CLIENT_IDS` is the comma-separated list of client ids whose **ID tokens** get the
bare `role = authenticated` claim Supabase Third-Party Auth requires (CR62). It is per tenant, so
each tenant lists its own clients: dev holds `integrity-dev-ropc` (the e2e suites' password-grant
client) and `integritystudio-dashboard-dev`; production holds `integritystudio-dashboard` since version 12. A
client not listed gets an ordinary OIDC ID token that Supabase rejects with 401, which is the
point — the integration being on does not make every login a database credential. The `role`
claim never goes on the access token: Auth0 strips non-namespaced claims there, and the
Workers that verify access tokens do not read it.

**Deploying rebinds every secret.** `PATCH /api/v2/actions/actions/{id}` *replaces* the `secrets`
list rather than merging it (measured on the dev tenant 2026-10-06: a PATCH carrying one secret left
the draft with that one secret), and bound values cannot be read back. So any deploy that touches
secrets must resend all of them, which means the Action's `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are rebound from Doppler's values of the same names on every deploy —
prove that pair answers against the right project first (a `GET /rest/v1/users?limit=1` with the
key; PostgREST returns 206 to a ranged read, not 200). Production's current version is 17
(2026-12-11, `11ef741`: the three changes below; dev is version 5 with the same code; rollback to
16, `97cc1ba8`, or dev's 4, which hold `47301d6`); 16 holds S13 and S14. Before them, 15
(2026-10-08, CR65: the email re-link is one-way — it claims only a row whose `auth0_id` is not
yet an Auth0 subject, by compare-and-set, so a second identity sharing a verified email is denied
rather than taking the row; deployed by patching `code` only, secrets untouched; dev is version 3
with the same code); 14 holds CR60 (2026-10-07: `last_login` is the latest `event.authentication.methods[].timestamp`, so a
silent sign-in keeps the session's login time and is logged as one; deployed by patching `code`
only, secrets untouched); 13 holds CR69 (deny login when Supabase cannot provision a user row —
`api.access.deny` when `appUserId` is absent; its live code predates the `930a410b` comment
rewording, which 14 carries); 12 holds CR62 (`role` gate, `SUPABASE_TPA_CLIENT_IDS` = dashboard SPA
`CNfd6xPPr2aLmvNyiearhmaLknAYvtnq`), 11 holds the same code with the gate closed, 10 predates it.

**Deployed in production 16 and dev 4 (2026-12-10, sign-up review S13 and S14; found live on 2026-12-11):** the profile write also sets
`users.email` when Auth0 reports the address verified (repeated without it if another row holds
the address), and a rejected insert is followed by a re-read by `auth0_id`, so the loser of two
concurrent first logins resolves the winner's row instead of being denied. Deploy by patching
`code` only.

**Deployed in production 17 and dev 5 (2026-12-11, review of this Action):** a new row stores an unverified
address as a placeholder, `unverified+<auth0 user id>@invalid`, not the address claimed. Before,
anyone could sign up with an address they do not own, never verify it, and hold it in
`users.email`, so its real owner's first login hit `users_email_key` and was denied for good.
`users.email` is `NOT NULL`, hence a placeholder rather than no value; the step 1 profile write
replaces it with the real address on the first login after verification. An identity with no
address at all still inserts none and is denied. Same deploy: patch `code` only.

**Deployed in production 17 and dev 5 (2026-12-11, same review):** a roles read that fails, or answers with
something that is not a list, denies the login (`Unable to load account permissions`) instead
of issuing a token with empty roles and permissions, which quietly withheld whatever the user
holds (the CR69 rule, applied to step 4). A user with no roles still gets empty lists. The app
keeps its refresh token through this denial (`access_denied` is not a dead grant), so the next
refresh retries. Same deploy: patch `code` only.

`.cjs` because Actions use CommonJS (`exports.onExecutePostLogin`) and this repo's root package is ESM.
Every production login runs the post-login Action, so a broken version stops logins: run
`npm run test:auth0-actions` before deploying, and keep the previous version number for a rollback
(`POST /api/v2/actions/actions/{id}/versions/{versionId}/deploy`).
CI runs the same suite on any change under `auth0/` (`.github/workflows/auth0-action-tests.yml`); it
does not deploy.
