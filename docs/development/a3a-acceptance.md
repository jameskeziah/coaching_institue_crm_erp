# A3a formal acceptance and governance reconciliation

On 9 December 2026, the owner approved IAM-003 as `COMPLETE`, AC-1 and AC-2 as `PASSED`, and testing as `COMPLETE` at merge commit `3c8814ed90bda60330878516f16a0a646b36d5fe`. The accepted disposition is `PASS_WITH_LIMITATIONS`. Production readiness is `UNVERIFIED`.

## Approved implementation scope

A3a governs tenant session authorization, revocation, and migration of existing session rows. The accepted implementation uses the A1 transaction boundaries and A2a revision-bound verification. The browser requests server-side logout, and unverified staff retain access to verification resend and logout. Platform administrator session lifecycle and release acceptance remain separate. [A3a implementation handoff](a3a-active-session-authorization.md) · [Implementation PR #19](https://github.com/jameskeziah/coaching_institue_crm_erp/pull/19)

| Decision | Accepted behavior |
| --- | --- |
| D01 | Protected tenant requests validate the session and current account and institution state against the database. |
| D02 | Logout revokes the initiating session. A failed write returns a controlled error and permits retry. |
| D03 | Disabling a user revokes all their sessions. |
| D04 | A role downgrade removes earlier write privileges at subsequent admission. |
| D05 | Role upgrades and incomparable transitions require fresh sign-in. Old refresh credentials confer no new permission. |
| D06 | Password reset atomically consumes the reset token, changes the password, and revokes all sessions. |
| D07 | Institution suspension blocks access and advances the institution epoch while revoking existing sessions. |
| D08 | Account and institution reactivation preserve previous revocations. |
| D09 | Invalid or unavailable validation denies admission. Signed access expiry is checked again after the live lookup. |
| D10 | Database visibility fixes the lifecycle state used for admission. Deterministic barriers verify the concurrent outcomes and rollback boundaries. |
| D11 | Legacy tenant access and refresh credentials without the required purpose or session bindings require fresh login. |
| D12 | Each protected request performs a fresh authorization read. |

## Six policy clarifications

The owner approved the following six policy clarifications for synthetic local implementation and testing. These are substantive summaries, not verbatim transcriptions of the original numbered approval. The original numbering and exact wording have not been independently recovered.

1. Each actual tenant role transition requires fresh sign-in. Downgrade, re-upgrade, and incomparable role changes invalidate old sessions.
2. A request admitted before a revocation commits may finish, including an already-authorized write. The next admission checks current committed state.
3. A refresh admitted before logout may return an access credential, but subsequent admission rejects it once its session is revoked.
4. An authenticated password change preserves the still-valid initiating session and revokes sibling sessions. Password reset revokes all sessions.
5. Subscription-only interruption blocks access and refresh while ineligible without necessarily permanently revoking sessions. Institution suspension revokes sessions and advances the epoch.
6. Legacy tenant access and refresh credentials lacking required session bindings require fresh sign-in.

Platform administrator tokens and session lifecycle remain separately governed and outside A3a.

Sources: owner policy approval recorded in the A3a development conversation (summarized), [Implementation PR #19](https://github.com/jameskeziah/coaching_institue_crm_erp/pull/19), and [authorization and compatibility contract](a3a-active-session-authorization.md#authorization-contract).

## Criterion evidence and review closure

| Criterion | Evaluated behavior | Passed evidence at the merged revision |
| --- | --- | --- |
| IAM-003 AC-1 | A logged-out or disabled session loses its former access privileges at subsequent admission. The accepted in-flight boundary allows earlier admissions to finish. | The PostgreSQL and SQLite logout and disablement cases verify persisted revocation, continued access from an unaffected session, and fresh sign-in after reactivation. The mounted PostgreSQL cases reject subsequent protected writes and old refresh credentials. The in-flight write and refresh/logout barrier cases verify the allowed concurrent outcomes. [Merged-main verification job](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112452/job/148171868989) |
| IAM-003 AC-2 | Downgrade removes write access from existing sessions, and re-upgrade or an incomparable transition cannot restore old privileges. | The PostgreSQL downgrade and re-upgrade case rejects `POST /users` with the old credentials and verifies that the denied write creates no user. The accountant-to-teacher case directly checks a protected read and refresh. Rejection at the same admission guard prevents those credentials from reaching protected writes. [Merged-main verification job](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112452/job/148171868989) |

- **REV-009 closed.** Fault injection verifies a controlled logout error, a live API, an unrevoked session after failure, and successful retry that revokes both access and refresh credentials.
- **REV-010 closed.** The deterministic expiry test advances the clock during the live lookup. The expired JWT receives `401 TOKEN_EXPIRED` before the protected handler executes.
- **REV-011 closed.** PostgreSQL and SQLite tests prove legacy-session invalidation, refresh rejection, preservation of new sessions across repeated migration, and atomic rollback after an injected late failure. [Named review cases and local results](a3a-active-session-authorization.md#independent-review-corrections)

## Verification and owner authorization

The owner explicitly accepted the reviewed local candidate as PASS_WITH_LIMITATIONS for the verified local scope and authorized publication and PR creation for remote CI verification only. The owner then provided the following separate merge authorization in the A3a development conversation:

> I accept the independent remote CI assessment of A3a as PASS_WITH_LIMITATIONS. I authorize merging PR #19 at head 7e7ba90e39180650ebe078b89a7273658facdc12 into main, followed by merged-main verification. No production deployment or production data access is authorized.

The authorized merge was executed through the GitHub connection. GitHub records PR #19 as merged on 9 December 2026 at 14:29 IST (08:59 UTC), producing commit `3c8814ed90bda60330878516f16a0a646b36d5fe`.

The owner subsequently authorized this separate governance-only candidate:

> I approve IAM-003 registry reconciliation to COMPLETE, AC-1 and AC-2 to PASSED, and testing to COMPLETE, based on merged commit 3c8814ed90bda60330878516f16a0a646b36d5fe. Retain all applicable limitations and production readiness as UNVERIFIED. Authorize preparation and verification of a separate governance-only candidate.

Sources: owner messages in the A3a development conversation and [Implementation PR #19 and merge record](https://github.com/jameskeziah/coaching_institue_crm_erp/pull/19). This authorization does not authorize publication or merging of the governance candidate.

The local reviewed commit, GitHub's PR test merge, and merged `main` share verified tree `e69c7e02444773967c4d1448b78ba3622840c0b4`. Verification passed all **188 named cases** and **13 integration stages**, including the original 158 baseline cases and 30 A3a cases. Named results had zero failures, skips, or cancellations. The local and pre-merge verification harness passed **18/18**. The two CI proofs record a PostgreSQL 18 GitHub Actions service and pg 8.22.0.

| Record | Tested revision and artifact |
| --- | --- |
| Reviewed local proof | `7e7ba90e39180650ebe078b89a7273658facdc12`. `storage/readiness/latest-verification-proof.json` SHA-256 `ab2a74ddb4d087a5b7793977a4960cae67ddb50eadbbe633efe146fd840ee9fb`. [PR evidence record](https://github.com/jameskeziah/coaching_institue_crm_erp/pull/19) |
| PR verification | Run `48265211462` tested GitHub's PR merge SHA `cac920276f135de664b5f9bffa877df68e5c7847` for reviewed head `7e7ba90e39180650ebe078b89a7273658facdc12`. The ZIP `verification-48265211462-1` has SHA-256 `e5bb48dba526e409f4134ecbd01dcb88817f2312999114a74a33a19ca536bffd`. [PR run](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48265211462) · [PR artifact](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48265211462/artifacts/16264587116) |
| Merged-main verification | Run `48266112452` tested `3c8814ed90bda60330878516f16a0a646b36d5fe`. The ZIP `verification-48266112452-1` has SHA-256 `4a9fe57ff7ac4bb9b77d5bd6bff4a3252f604002f85d14e03d55c62fa989ae6c`. [Merged-main run](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112452) · [Merged-main artifact](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112452/artifacts/16265416848) |
| Merged registry snapshot | Run `48266112362` published `feature-registry-3c8814ed90bda60330878516f16a0a646b36d5fe`. The ZIP SHA-256 is `ccc3b327016cf28d62b189d2419dc695d2df7da54d2bde4bfdf5d7fd2f1b1242`. The snapshot records registry blob `f62c4bd80bb2997c78e0c706a41f8f18b3f9d09d` at the merge. [Snapshot run](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112362) · [Snapshot artifact](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112362/artifacts/16264862307) |

The proof binds the merged tree to registry SHA-256 `09433e8c5f5ff1d38fe95f0e4361824e26090559afd200888adc804471fc2bdf` and case manifest SHA-256 `3228fc3f53b1fdc8265abea3aa4cef87cab5c24cb8de8b94e9edae3e82ddc624`. The registry snapshot describes the implementation merge before this reconciliation.

The `ci-verification-evidence.json` member has SHA-256 `045fa2cee357cfdda0668af3b7a1797331be4c7f88ad51543fae8ad5c51494b4` for the PR run and `5fb6465f5ccdd076e6e099d6f9f303edd606f752460977c7203d2d07803b900d` for merged main. The registry ZIP records its revision and digest in `registry-snapshot.json`.

## Retained limitations and follow-up

- A1 retains the bounded T06 settlement contract, including possible conservative rollback and incomplete detection of already-settled unawaited promises. The disposition covers exercised synthetic cases. Broader runtime certification and the high-risk caller evidence for TEN-005 AC-2 remain separate. [A1 transaction architecture](../governance/ADR-DEC-003-A1-transaction-architecture.md)
- A2a proof remains tied to the independently selected revision, tree, registry and case manifest, latest successful attempt, and freshness window. Failed or interrupted attempts invalidate previous proof. Recovery from an interrupted lock requires confirming the owned processes have stopped. The named CI artifacts establish only their recorded synthetic runs. [A2a verification evidence](a02-verification.md#a2a-disposable-verification-evidence)
- The six policy boundaries above still apply. Old tenant credentials require fresh sign-in. An indeterminate logout write is resolved by checking persisted session state on the next request. The migration evidence uses representative synthetic data.
- The 34 reported dependency advisories remain open for separate triage. The audit count alone does not establish exploitability. Platform administrator session lifecycle and staging and production acceptance require separate work and authorization. [PR #19 scope](https://github.com/jameskeziah/coaching_institue_crm_erp/pull/19)

## Governance candidate handoff

The changed files are `docs/product/feature-registry.json` and this report. The original registry history remains intact, followed by one IAM-003 event.

| IAM-003 field | Before | Proposed |
| --- | --- | --- |
| `status` | `INCOMPLETE` | `COMPLETE` |
| `acceptanceCriteria` results | AC-1 and AC-2 `UNVERIFIED` | AC-1 and AC-2 `PASSED` |
| `testing` | `UNVERIFIED` | `COMPLETE` |
| `productionReadiness` | `UNVERIFIED` | `UNVERIFIED` |
| `lastVerifiedCommit` and `lastVerifiedDate` | `null`, `null` | `3c8814ed90bda60330878516f16a0a646b36d5fe`, `2026-12-09` |
| `relatedPullRequests` | `[4]` | `[4, 19]` |
| `sourceEvidence` | Three implementation files | Original files plus five PostgreSQL, SQLite, race, and migration test paths |
| `verification` | Empty | Two criterion-specific acceptance-test records tied to the merged-main job |
| `remainingImplementation` | Independent review and revision-bound verification | Empty for the accepted A3a scope |
| `knownLimitations` | Local-candidate and pending-review caveats | Retained concurrency, credential, scope, and release limits and deferred advisory triage |

The browser now supports server-side logout and verification resend. A later owner-authorized dimension review could consider `frontend: PARTIAL` against that evidence. The remaining implementation dimensions keep their current registry values in this reconciliation.

```json
{
  "featureId": "IAM-003",
  "from": "INCOMPLETE",
  "to": "COMPLETE",
  "date": "2026-12-09",
  "summary": "Reconcile owner acceptance of A3a as PASS_WITH_LIMITATIONS. AC-1, AC-2 and testing are verified at the merged implementation revision. Staging and production readiness require separate evidence.",
  "reference": "https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112452/job/148171868989"
}
```

### Manual report generation and governance validation

The generated reports reflect the implementation baseline until the owner runs these commands. The coverage command uses the raw PR description below and the exact baseline. Review the unstaged file scope separately with Git.

```powershell
Set-Location -LiteralPath 'C:\Users\james\Downloads\institute-os-a05'
$acceptanceReport = Get-Content -LiteralPath 'docs/development/a3a-acceptance.md' -Raw -Encoding UTF8
$prDescription = [regex]::Match($acceptanceReport, '(?ms)^```markdown\r?\n(.*?)^```\r?$')
if (-not $prDescription.Success) { throw 'Missing draft PR description.' }
$prDescriptionFile = [IO.Path]::GetTempFileName()
try {
    [IO.File]::WriteAllText($prDescriptionFile, $prDescription.Groups[1].Value, [Text.UTF8Encoding]::new($false))
    foreach ($governanceTask in @('product:generate', 'product:check', 'product:test')) {
        npm.cmd run $governanceTask
        if ($LASTEXITCODE -ne 0) { throw "Governance check failed ($governanceTask)." }
    }
    npm.cmd run product:coverage -- --base 3c8814ed90bda60330878516f16a0a646b36d5fe --body-file $prDescriptionFile
    if ($LASTEXITCODE -ne 0) { throw 'Feature coverage check failed.' }
    git diff --check
    if ($LASTEXITCODE -ne 0) { throw 'Diff check failed.' }
} finally {
    Remove-Item -LiteralPath $prDescriptionFile
}
```

### Proposed PR title

`docs(governance): reconcile A3a acceptance for IAM-003`

### Raw PR description

```markdown
## Feature status changes

| Feature ID | Previous status | Proposed status |
| --- | --- | --- |
| IAM-003 | INCOMPLETE | COMPLETE |

## No feature impact

## Changed functionality

Record the owner's PASS_WITH_LIMITATIONS acceptance of the tenant session authorization and revocation behavior already merged in PR #19. This change updates the IAM-003 registry and records formal acceptance.

## Acceptance criteria

- IAM-003 AC-1 PASSED. Logout and disablement deny later protected access and refresh. Reactivation requires fresh sign-in after revocation. The tested admission boundary permits an already-admitted request to finish.
- IAM-003 AC-2 PASSED. Downgrade and re-upgrade reject protected writes using prior sessions. The incomparable-role case rejects old access at the shared admission guard and rejects old refresh.

## Verification evidence

The reviewed implementation head 7e7ba90e39180650ebe078b89a7273658facdc12 and merged-main commit 3c8814ed90bda60330878516f16a0a646b36d5fe have tree e69c7e02444773967c4d1448b78ba3622840c0b4. The accepted gate passed 188/188 named cases and 13/13 stages. The pre-merge harness passed 18/18. REV-009, REV-010, and REV-011 are closed. [Reviewed implementation PR](https://github.com/jameskeziah/coaching_institue_crm_erp/pull/19) · [PR verification](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48265211462) · [Merged-main verification](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112452) · [Registry snapshot](https://github.com/jameskeziah/coaching_institue_crm_erp/actions/runs/48266112362)

## Remaining limitations

The adopted admission rules and other A1 and A2a limitations still apply. Platform administrator session lifecycle, staging acceptance, and production readiness require separate evidence. Production readiness is UNVERIFIED. The 34 previously reported dependency advisories are deferred for triage.

## Security and privacy impact

The evidence covers tenant authorization, revocation, and absence of protected-data changes on denied writes in synthetic tests. This reconciliation records evidence only. Staging and production data, credentials, runtime changes, and release actions are outside the authorization.
```

### Proposed commit message

```text
docs(governance): reconcile IAM-003 A3a acceptance
```
