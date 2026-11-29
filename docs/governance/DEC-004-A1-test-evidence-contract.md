# DEC-004 — A1 disposable test and revision evidence contract

Status: proposed for owner and engineering review. This is a test specification, not executed evidence or implementation authorization.

Reviewed baseline: `244050d435ed6ff6d71b26d0968c574489f48b59`. Traceability: A1 / TEN-005 AC-1 and AC-2; regressions TEN-004 AC-1–AC-5 and TEN-007 AC-1–AC-2. DEC-004 also informs A2a, A2b and G-A; their scopes remain separate.

## Fixture and safety contract

Use a disposable, isolated PostgreSQL instance or dedicated test cluster, with a separate uniquely named synthetic database per suite and no production credentials or connectivity. Prefer the existing PostgreSQL fixture utilities after verifying their target safety and cleanup contract. PostgreSQL test admin credentials must be confined to that isolated test server, supplied through process environment or CI secret mechanisms, never recorded. Reject missing or ambiguous test targets before any destructive operation. SQLite uses unique temporary database paths, never the application's existing SQLite file. Use synthetic tenant owners, students and financial records, isolated temporary receipt directories and mocked provider/email transports; no real recipients, charges or institutional data. Validate effective PostgreSQL isolation and SQLite transaction mode. Establish timeouts, barrier synchronization, teardown and cleanup ownership; delete only fixtures positively identified as owned by that run. Fail closed on unsafe targets and cleanup failures. Retain non-sensitive logs and metadata outside disposable databases.

## Proposed test groups

| ID | Scenario | Required evidence | Engine |
|---|---|---|---|
| TX-01 | Mixed raw/service commit | Both APIs persist the expected markers under one outer commit | Both |
| TX-02 | Mixed raw/service rollback | Late throw removes every marker | Both |
| TX-03 | Read own writes | Both APIs see the current owner's uncommitted writes | Both |
| TX-04 | Nested success | Sequential/re-entrant nesting shares one boundary; inner success remains provisional | Both |
| TX-05 | Nested JS failure | Caught and uncaught failures roll back all writes, retaining first cause | Both |
| TX-06 | SQL failure | Caught and uncaught nested/direct statement errors latch rollback-only; valid business returns remain valid | Both |
| TX-07 | Overlapping siblings | Deterministic barrier-based rejection and rollback, no independent nested commit | Both |
| TX-08 | Awaited ordinary queries | Compatible ordinary batches use owned handle; preserve result ordering and failure contract | Both |
| TX-09 | Detached after commit | Inherited run/get/all/transaction reject before dispatch | Both |
| TX-10 | Detached after rollback | Same rejection, no unexpected writes | Both |
| TX-11 | Pending work | Fail rather than report success; settle or safely dispose before handle reuse | Both |
| TX-12 | Acquire and BEGIN failure | No leaked client; appropriate cleanup and later independent success or fail-closed state | PostgreSQL |
| TX-13 | Commit failure | Distinguish known failure, ROLLBACK tag and lost acknowledgement; no replay | PostgreSQL |
| TX-14 | Rollback/cleanup failure | First cause preserved, unsafe client discarded exactly once | PostgreSQL |
| TX-15 | Mounted two-tenant overlap | Barrier-controlled independent owners: A rolls back, B commits only its rows; positive and negative authorized reads | PostgreSQL |
| TX-16 | SQLite unrelated access | Raw/service commands queue during ownership; no intermediate read or write, independent later success | SQLite |
| TX-17 | SQLite commit/cleanup failure | No release before confirmed cleanup; quarantine on uncertainty; test BUSY behaviour | SQLite |
| TX-18 | Result compatibility | Baseline versus candidate probes for aliases, IDs, counts, no rows, typed params, RETURNING and engine error codes | Both |
| TX-19 | Expected startup error | Existing SQLite duplicate-column behaviour survives repeated migration; unexpected error rolls back | SQLite |
| TX-20 | Startup regression | Fresh, repeat, legacy, concurrent startup, failure rollback/retry; preserve PostgreSQL advisory lock and SQLite ownership | Both |

Test groups are not a fixed test-case count. Expand each group to named cases, establish expected engine-specific case counts before candidate execution, and fail for missing, skipped or stale required cases. Driver fault injection supplements but does not replace real database tests. Include a context-loss assertion at explicitly owned boundaries and verify subsequent independent work after failure.

## Evidence and gates

Preserve the five existing PostgreSQL startup migration cases, 22 existing PR #12 tenant cases and the 13-stage revision-linked integration gate (`build`, `check:env`, `check:legacy`, `check:tenant`, `check:security`, `test:data-safety`, `test:postgres:migrations`, `test:tenant-isolation`, `test:mail`, `test:authz`, `test:imports`, `test:smoke`, `test:ui`). Verify suite definitions and counts at the actual main/candidate revision rather than assuming these historical counts are immutable. Ensure new required A1 tests are included in a required verification stage. Record exact tested commit/tree, PR head/base if applicable, run URL/attempt, timestamp, runtime and driver versions, engine/fixture identifiers without credentials, expected and actual case IDs/counts, pass/fail/skip totals, cleanup outcome, artifact digests, and criterion mappings. Report failures and blockers explicitly; do not promote features from historical or partial evidence. Independently review test coverage and results. No release, merge or implementation authorization is implied.
