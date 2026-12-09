# A3a active-session authorization and revocation

Local review candidate for IAM-003, based on `a7e7ae076b9d68b9c6d73ab201cf72874dc1ce8c` on `fix/a3a-active-session-authorization-20261208`. The owner approved D01–D12 and accepted the A2a closure with its retained limitations for synthetic local work. The registry keeps IAM-003 `INCOMPLETE` and both acceptance criteria `UNVERIFIED` pending independent review and revision-bound evidence.

## Authorization contract

- A tenant access JWT carries the signed `tenant_access` purpose and the user, tenant and session identifiers. Established display claims remain for browser compatibility. The server ignores them as authorization inputs. The joined live read validates the session's owner, tenant, role and institution epoch, and loads current account, verification and institution/subscription state. It rejects revoked, missing, expired and legacy sessions and denies requests when the read fails. The result supplies the principal to tenant, email, role and resource guards. Each protected request reads PostgreSQL or SQLite. The student router retains its existing prefix and route guards and uses the final successful guard for admission.
- The final successful protected-route guard uses the statement's database visibility point. It checks the signed JWT expiry again after the asynchronous session read and before admitting the handler. A request whose admission read starts after a relevant lifecycle commit sees the committed state. A request admitted earlier may finish, including its already-authorized write. Account-dependent lifecycle writes use the existing A1 transaction owner and their own write-boundary checks.
- Login checks the password outside the transaction, then conditions the account write on the same credential hash, active account and tenant. It reads the current account and institution, inserts the role and epoch on the session, and rechecks it before returning only after commit. This serializes login with password and account writes using existing database write behavior. An institution suspension advances the epoch in its own mutation. An overlapping login that captured the previous epoch cannot survive that change, even if the revocation update could not see its session insert.
- Refresh reads the same live session state, requires a verified email and issues a new access JWT for the same session. An overlapping refresh can return a token from an earlier valid read. Every later request checks that session again, so logout or another committed revocation prevents use of the returned token.

## Lifecycle and route coverage

| Surface | Candidate behavior |
| --- | --- |
| Tenant authentication | Shared by users, invites, protected onboarding, admissions, leads and source analytics, students, imports, fees and payment links, academic and attendance, communications, teacher score and protected legacy routes. Existing tenant-specific data filters and role guards still apply. |
| Credential lifecycle | Logout revokes the current session. A failed revocation returns `500 LOGOUT_FAILED`, leaving the browser signed in so the user can retry. Reset consumes one valid reset credential, replaces the password and revokes all user sessions in one A1 transaction. Authenticated password change compares the previously verified hash and rechecks the current session before revoking sibling sessions in the same A1 transaction. |
| Account lifecycle | Database triggers revoke sessions on role change, disablement, soft or hard deletion and tenant reassignment. Reactivation leaves prior revocations in place. There is no mounted staff disable/delete endpoint at baseline. The triggers cover supported database mutations without adding a staff management API. |
| Role updates | Existing verified, tenant-bound PATCH and PUT continue through the canonical route. A changed role and its revocation commit with the audit. All actual transitions require fresh sign-in, including downgrades. Teacher, counsellor, accountant and management roles have route-specific privileges that do not form one safe ranking. |
| Institution lifecycle | The platform status route commits the existing audit, status, epoch and session revocation together. Reactivation preserves the new epoch and all revoked sessions. A subscription-only eligibility change blocks requests and refresh while ineligible under the existing active/trialing subscription rule. |
| Verification and recovery | Unverified staff can sign in for authenticated resend and logout. Business routes and refresh require current verification. Pending owner verification retains its existing public flow, and owner recovery creates a new account after its existing purpose-specific checks. |
| Platform and public boundaries | Platform-admin JWTs and live platform-admin account checks remain separate. Public enquiry, registration/onboarding and recovery links keep their own policies. Webhooks retain their provider signature checks. The canonical login, registration, password-change and user routes now have sole ownership where legacy copies were mounted after them. |

## Policy and acceptance evidence

| Policy | Required local cases |
| --- | --- |
| D01, D12 | `a valid session authorizes a protected write using current database data` plus separate live requests after logout, role change and tenant transitions. |
| D02 | `logout revokes its session while another session for that account stays active`, `refresh admitted before logout cannot authorize any request after revocation`, and the REV-009 failure and retry regression. |
| D03 | `disablement revokes all sessions and account reactivation requires a fresh login`, plus the SQLite logout and disablement case. |
| D04, D05 | `a role downgrade immediately removes former write access and re-upgrade needs fresh credentials` and `an incomparable role change cannot be acquired by an old access or refresh credential`. |
| D06 | Mounted password-reset and password-change cases, `revocation failure rolls back a password reset and token consumption together`, and the competing-use and login/reset races. |
| D07, D08 | Mounted platform suspension/reactivation, subscription and cross-tenant checks, user reactivation, and `suspension and reactivation during login cannot revive a stale tenant epoch`. |
| D09, D11 | Malformed, expired, wrong-purpose and legacy credentials, missing/revoked/expired sessions, mismatched bindings, deleted/unverified accounts, `a database validation error fails closed before the mounted write`, and the REV-010 and REV-011 regressions. |
| D10 | PostgreSQL lock and post-admission barriers cover reset/login, competing reset use, refresh/logout, an in-flight admitted write and login/suspension. PostgreSQL password reset and SQLite role change verify rollback when revocation fails. |
| IAM-003 AC-1 | D02 and D03 cases verify denied subsequent writes and unchanged protected records after logout or disablement. D10 verifies the accepted in-flight boundary. |
| IAM-003 AC-2 | D04 and D05 cases verify a previously privileged session cannot write after downgrade, cannot regain authority after re-upgrade or an incomparable role change, and requires fresh login to use the current role. |

## Baseline adaptations

- Existing authorization, import and outbox tests that built bearer credentials now seed real sessions with the associated account, role and institution epoch. The authenticated outbox resend case still uses an unverified account and still exercises deduplication. The cross-tenant probes keep distinct accounts and tenant IDs.
- The API smoke and browser role cases exercise the existing user creation route, then verify the synthetic staff identity inside the owned temporary SQLite fixture before checking role access. This replaces an implicit reliance on unverified users reaching protected routes. Business assertions and baseline case names remain.
- The existing `test:authz` and `test:postgres:migrations` stages run the review regression cases. The verification harness pins the ordered identities of all 158 baseline cases and all 24 original A3a cases. The corrected manifest contains 188 cases across the same 13 stages.

## Independent review corrections

| Finding | Candidate disposition |
| --- | --- |
| A3a-REV-009 | The canonical Express 4 logout handler catches the awaited revocation error and returns structured JSON. The PostgreSQL test verifies that the failed write leaves the session unrevoked, a subsequent request succeeds on the same API, and retry revokes access and refresh credentials. |
| A3a-REV-010 | The guard carries the signed expiry through live session validation. A mounted regression holds the PostgreSQL lookup result, advances a controlled clock to the exact expiry, and proves that the request receives `401 TOKEN_EXPIRED` without invoking the protected handler. |
| A3a-REV-011 | Both engine suites start with synthetic pre-A3a sessions. They verify revocation and mounted refresh rejection, preserve a newly authenticated access and refresh session across repeated startup, and inject a failure after legacy revocation to prove rollback of the schema and revocation. Retrying startup applies the migration. |

| Stage | Exact new case name |
| --- | --- |
| `test:authz` | `logout revocation failure returns a controlled error and allows a successful retry` |
| `test:authz` | `access JWT expiring during the live session lookup cannot reach the protected handler` |
| `test:postgres:migrations` | `PostgreSQL A3a migration invalidates legacy sessions and preserves new credentials on repeat` |
| `test:postgres:migrations` | `PostgreSQL A3a migration rolls back session revocation and schema after a late failure` |
| `test:postgres:migrations` | `SQLite A3a migration invalidates legacy sessions and preserves new credentials on repeat` |
| `test:postgres:migrations` | `SQLite A3a migration rolls back session revocation and schema after a late failure` |

## Targeted local verification

Review corrections verified on 9 December 2026.

| Check | Observed result |
| --- | --- |
| Focused REV-009 and REV-010 | The mounted logout and expiry regressions each passed 1/1. The token unit file passed 2/2. |
| Focused REV-011 | The corrected run passed all four synthetic migration cases, two per engine. |
| Named authorization stage | 40/40, including both new authorization cases. |
| Named migration stage | 9/9, including all five baseline PostgreSQL migration cases and four new A3a migration cases. |
| Named tenant-isolation and A1 transaction stage | 87/87. |
| Verification harness and fixture-safety tests | 18/18 and 13/13 respectively. |
| Product and static checks | Product registry and generated reports, tenant enforcement, security baseline, and `git diff --check` passed. |

The three named stage runs reported zero failures, skips or cancellations. The first focused migration run had two PostgreSQL connection refusals because the disposable server was stopped. Both SQLite cases passed on that run. The same cluster was restarted and passed live fixture identity checks before the successful reruns. After testing, PostgreSQL contained only its three default databases and no remaining test connections.

The corrected manifest contains the 158 baseline cases, 24 original A3a cases and six review regression cases across 13 stages. The complete revision-bound gate is reserved for the independently reviewed local candidate commit.

The following results were recorded for the implementation candidate before this review round.

| Check | Observed result |
| --- | --- |
| Authz stage with the gate's named-case reporter | 38/38 passed, including all 14 baseline authorization cases and 24 new cases. The new cases included 2 token unit cases, 15 mounted PostgreSQL cases, 4 PostgreSQL races and 3 mounted SQLite cases. |
| Tenant isolation / A1 ownership | 87/87 passed against the owned PostgreSQL 18.3 and temporary SQLite fixtures. |
| PostgreSQL migration and fixture safety | 5/5 migration cases and 13/13 fixture safety cases passed. |
| Mail and import regressions | 26/26 mail and 3/3 import cases passed. |
| API smoke and browser | Standalone API smoke passed. Local Chromium passed 3/3 named cases, including browser sign-out followed by rejection of the revoked credential. A separate browser probe exercised verification resend with stubbed delivery. |
| Governance and static checks | Product validation and deterministic reports passed. Product governance 7/7 and verification harness 18/18 passed. Frontend build and environment, legacy, tenant and security checks passed. |

## Changed-file inventory

| Area | Files |
| --- | --- |
| Persistence and authorization | `server/db.js`, `server/services/session.service.js`, `server/services/token.service.js`, `server/middleware/auth.js`, `server/middleware/tenant.js`, `server/middleware/tenant-status.js` |
| Mounted lifecycle | `server/routes/auth.routes.js`, `server/routes/users.routes.js`, `server/routes/legacy.routes.js`, `server/routes/super-admin.routes.js` |
| Browser | `src/AuthContext.jsx`, `src/api.js`, `src/components/AuthBar.jsx` |
| New verification cases and fixtures | `server/tests/active-session-token.test.js`, `server/tests/active-session.postgres.test.js`, `server/tests/active-session.sqlite.test.js`, `server/tests/active-session-races.test.js`, `server/tests/active-session-fixture.js`, `server/tests/session-test-fixture.js` |
| Baseline regression setup and gate | `server/tests/student-followups.authorization.test.js`, `server/tests/email-outbox.lifecycle.test.js`, `server/tests/imports.transaction.test.js`, `tests/ui/app.spec.js`, `scripts/smoke-test.mjs`, `scripts/verification-role-fixture.mjs`, `scripts/verification-case-manifest.json`, `scripts/verification-cases.test.mjs`, `package.json` |
| Governance and handoff | This report, `docs/product/feature-registry.json`, the generated change history, development backlog, development dashboard, feature catalog, implementation workbook, gap analysis and release-readiness report under `docs/product/`. |

The review corrections updated `server/routes/auth.routes.js`, `server/middleware/auth.js`, `server/services/token.service.js`, `server/tests/active-session.postgres.test.js`, `server/tests/active-session-races.test.js`, `server/tests/active-session-token.test.js`, `package.json`, `scripts/verification-case-manifest.json`, `scripts/verification-cases.test.mjs` and this report. They added `server/tests/active-session-migration.postgres.test.js`, `server/tests/active-session-migration.sqlite.test.js` and `server/tests/active-session-migration-fixture.js`.

## Compatibility and limitations

Existing access tokens missing a tenant access purpose or session identity and existing refresh sessions without authenticated role and epoch require fresh sign-in. Any role change signs the affected user out on the next protected activity. Browser sign-out asks the server to revoke the current session and keeps the session available to retry if that fails. Unverified staff can request a verification email from the sign-in panel. Password change keeps its initiating valid session and revokes the others. Password reset revokes them all.

Server logout requires a valid current access credential. The browser stores an access credential only. It can clear an expired credential locally, while a separate API client holding an eligible refresh credential must obtain valid access to request server revocation. Browser verification display can require a fresh sign-in even when the database has already enabled access.

All evidence is synthetic and local. The verification email UI has a localhost browser probe with stubbed delivery. Production data, staging, provider delivery, hosted PostgreSQL service identity and hosted evidence upload remain outside this candidate's evidence. PostgreSQL uses the existing Read Committed behavior and SQLite retains the existing A1 ownership queue. Requests admitted before a revocation commit and out-of-band database administration outside the application's ordinary mutations remain bounded by the authorization contract above.

The injected logout failure proves a rejected revocation write and successful retry. For an indeterminate result such as a lost database reply, the handler also reports failure, and the next request checks the persisted session state. The migration checks use representative synthetic pre-A3a schema and session data on each engine.

## Manual targeted verification

Run the affected suites in PowerShell under the Windows account that owns the disposable cluster.

```powershell
Set-Location -LiteralPath 'C:\Users\james\Downloads\institute-os-a04'
. 'C:\Users\james\postgres-fixtures\institute-a1-disposable-0fedb800affcf0b6\fixture-env.ps1'
foreach ($stage in @('test:authz', 'test:postgres:migrations', 'test:tenant-isolation', 'test:verification-harness')) {
    npm.cmd run $stage
    if ($LASTEXITCODE -ne 0) { throw "Targeted stage failed ($stage)." }
}
```

## Manual revision-bound verification

After independent review and creation of the local candidate commit, run the following in a new PowerShell session under the account that owns the disposable fixture. Select the exact commit approved by the reviewer when prompted. The full gate requires a clean worktree and free local ports for its test servers.

```powershell
Set-Location -LiteralPath 'C:\Users\james\Downloads\institute-os-a04'
. 'C:\Users\james\postgres-fixtures\institute-a1-disposable-0fedb800affcf0b6\fixture-env.ps1'
$env:VERIFICATION_EXPECTED_REVISION = (Read-Host 'Reviewed candidate commit SHA').Trim()
if ($env:VERIFICATION_EXPECTED_REVISION -cnotmatch '^[a-f0-9]{40}$') { throw 'Enter the reviewed 40-character commit SHA.' }
if ((git rev-parse HEAD).Trim() -cne $env:VERIFICATION_EXPECTED_REVISION) { throw 'Checkout differs from the reviewed commit.' }
if (git status --porcelain=v1 --untracked-files=all) { throw 'Verification requires a clean worktree.' }
npm.cmd run product:check
if ($LASTEXITCODE -ne 0) { throw 'Product check failed.' }
npm.cmd run test:verification-harness
if ($LASTEXITCODE -ne 0) { throw 'Verification harness failed.' }
npm.cmd run verify
if ($LASTEXITCODE -ne 0) { throw 'Revision-bound verification failed.' }
```

Proof is written to `storage/readiness/latest-verification-proof.json` by `verify`. Check the selected commit and tree, manifest and registry digests, all 13 stage outcomes and the 188 required case identities. A clean pass is local revision-bound evidence for reviewer assessment.

Proposed commit message

```text
fix(auth): validate and revoke active tenant sessions

Handle logout revocation failures and check access expiry at admission.
Verify legacy-session migration and rollback on PostgreSQL and SQLite.
```
