# ADR DEC-003 — A1 business transaction ownership

- Status: policy conditionally approved; revised technical specification proposed for review; implementation not authorized.
- Reviewed baseline: `244050d435ed6ff6d71b26d0968c574489f48b59`.
- Scope: A1. DEC-003 also informs A4a, A6a, A7 and B4b; their implementation is separate.
- Feature traceability: TEN-005 AC-1/AC-2; regression surfaces TEN-004 AC-1–AC-5 and TEN-007 AC-1/AC-2. Potential impact: ONB-002, FEE-003, ADM-008. No feature or criterion status is promoted by this ADR.

## Context

`server/db.js` (lines 14–19, 548–595, 4371–4440 at the reviewed baseline) routes raw PostgreSQL commands through a migration client or pool. `server/services/db.service.js` (lines 1–127) has a separate business context and service-only SQLite queue. Mixed adapter calls can escape business transaction ownership. Both interfaces must share business execution ownership while preserving their existing result contracts and the startup migration boundary. Tenant authorization remains a separate obligation.

## Decision and proposed contract

| ID | Contract |
|---|---|
| T01 | Explicit outer business-unit callback, not an implicit transaction for every HTTP request. New provider and filesystem side effects must not be introduced inside the unit. Existing receipt file publication is a separate A7 concern. |
| T02 | Adapter-owned `AsyncLocalStorage.run` and explicit ownership assertions at context-loss boundaries. One PostgreSQL client for all enclosed raw and service commands; outside transactions, ordinary queries remain independent. An operation requiring a transaction must reject missing ownership rather than silently fall back to the pool. |
| T03 | Sequential and re-entrant nested callbacks join the outer unit; success is provisional. Reject overlapping sibling transaction callbacks and mark the outer unit rollback-only. Serialize admitted driver commands on the owned handle; preserve compatible awaited batches of ordinary queries. |
| T04 | Rejected business SQL statements and nested callback failures mark the scope rollback-only, including caught errors. Preserve the first actionable cause and reject further work. Valid business results such as duplicate-payment or already-verified returns are not errors. Preserve the narrow startup-only SQLite duplicate-column handling in `server/db.js:1979–1992`; unexpected migration failures still abort startup. Never generalize this exception to business statements. |
| T05 | No new savepoint API or independent nested commit. Partial rollback requires separate reviewed policy. |
| T06 | Close admission synchronously when the outer callback completes. Reject inherited closing or closed scopes before driver dispatch; track admitted in-flight calls and fail the transaction if unresolved work remains. Settle or safely dispose of outstanding work before releasing ownership. Callers must await operations; tracking pending work cannot detect every unawaited promise that has already settled. |
| T07 | Outer boundary alone issues BEGIN/COMMIT/ROLLBACK. Release the owned PostgreSQL client exactly once; discard unsafe or uncertain connections. SQLite uses an ownership-aware process-local queue covering raw and service commands; unrelated callers wait until cleanup is confirmed, or fail closed if the handle is unsafe. |
| T08 | Preserve PostgreSQL Read Committed as baseline (verify effective setting), SQLite Deferred business BEGIN and Immediate startup BEGIN. Stronger isolation and locks for individual business invariants require separate review. |
| T09 | Share execution, not necessarily result normalization. Characterize and preserve raw/service insert IDs, affected counts, aliases, no-row behaviour, types, placeholders, and explicit/implicit RETURNING. |
| T10 | Preserve dedicated startup ownership, advisory transaction lock, migration promise, DDL and seed order, atomic rollback and retry. Startup must not join a business transaction or deadlock waiting on its own queue. Standalone maintenance is a distinct entry point. |
| T11 | No generic automatic replay. Retain original engine error codes and first cause. Classify known rollback versus unknown commit; a PostgreSQL COMMIT result tagged ROLLBACK is failure, never success. Unknown outcomes require reconciliation; later feature-specific retries need known rollback, idempotency, bounded attempts and review. |
| T12 | Real two-tenant PostgreSQL overlap with independent connections and mounted authorization checks; SQLite unrelated raw/service work cannot observe intermediate writes. Preserve existing tenant filters and RBAC. |

## Proposed lifecycle and diagnostics

Active -> finalizing -> closed; rollback-only is a latched failure condition. Reject further admission on failure or completion. Never recycle a handle with unresolved commands. Preserve cleanup failure as secondary diagnostic information without masking the original failure. Proposed internal classifications (names subject to review): TX_SCOPE_CLOSED, TX_CONTEXT_REQUIRED, TX_ROLLBACK_ONLY, TX_NESTED_OVERLAP, TX_PENDING_WORK, TX_COMMIT_UNKNOWN, TX_CONNECTION_UNSAFE. Preserve existing business error classes/status mapping and native codes (including 23505); do not expose raw SQL, credentials or sensitive driver diagnostics to API clients. No automatic replay after uncertain commit. Any caller-facing contract conflict must be reviewed before merging.

## Compatibility evidence and boundaries

Static discovery found 29 explicit business transaction call sites in 13 application files, 28 raw CommonJS imports and two additional ES module imports across application/test/maintenance scope. This is not an exhaustive dynamic call graph. Representative imports, onboarding, authentication, fee ledger, audit, teacher score and email outbox paths were inspected. `teacher-score.service.js:262–286` performs metric reads before its own write transaction. `feeLedger.service.js:236–254` returns an expected duplicate result. `auth.routes.js:654–814` has valid already-verified returns. The SQLite migration exception above is specifically preserved. No required overlapping nested callback was confirmed in inspected paths. Compatibility remains a test obligation. Existing receipt generation and email/provider uncertain-outcome handling are downstream domain concerns, not authorization to rewrite those workflows in A1.

## Acceptance and scope control

Use the DEC-004 A1 test evidence contract. Prove TEN-005 AC-1 (overlapping independent ownership) and AC-2 (mixed adapter membership, rollback and nested semantics), retain TEN-004 startup tests and TEN-007 isolation tests. Characterize the baseline before refactoring, run the candidate suites and retain revision-linked evidence. Restrict source changes to `server/db.js`, `server/services/db.service.js` and dedicated transaction tests unless a necessary compatibility change is separately reviewed. No migration rewrite, payment, receipt, account policy, admissions, tenant authorization redesign or unrelated feature promotion is authorized. Tests, implementation, merge and release approval are separate. No candidate test results are claimed here.
