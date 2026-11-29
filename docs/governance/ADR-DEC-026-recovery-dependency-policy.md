# ADR DEC-026 — Recovery dependency policy

Status: policy conditionally approved; publication draft for owner review. No implementation, merge or release authorization.

Reviewed baseline: `244050d435ed6ff6d71b26d0968c574489f48b59`.

## Decision

Retain the original recovery graph of 39 nodes and 42 mandatory typed edges: 14 implementation, 23 verification and five release-order edges. Retain optional sequencing preferences and external authorization gates separately. This ADR does not modify the graph or planned case counts.

## Edge semantics

- Implementation: the predecessor supplies an earlier implementation contract required by the successor.
- Verification: the predecessor supplies required test behaviour or evidence.
- Release-order: the predecessor must satisfy the reviewed release sequencing policy before the successor proceeds. The five existing release-order edges carry Phase A acceptance into the first product tasks.

A task with no incoming mandatory edge is not automatically authorized. Apply external prerequisites, owner approval, applicable independent review and a fresh main-based revision check separately.

## Conditional relationships — not mandatory

| Candidate | Evidence required before promotion |
| --- | --- |
| A1 → A5b | Establish that ownership reconciliation uses mixed raw and service callers and requires A1 shared transaction ownership. |
| A5c → A5f | Establish whether assessment depends on implemented attendance behaviour or a shared role and batch contract that both can adopt independently. |
| A2b → G-A | Confirm owner-approved staging acceptance scope includes PostgreSQL opening-balance import and reversal evidence. |

## Change control

Keep each proposed edge pending until supporting implementation, verification or release evidence is reviewed and the owner accepts the change. Identify the edge type, rationale, affected tasks and acceptance criteria. Recalculate graph size, cycle detection and reachability; check affected eligibility and release sequencing; update the linked task registry and evidence references. Do not promote an optional relationship merely because it appears convenient. Revalidate expected verification cases if the scope changes. Preserve the original graph until a separately reviewed revision is approved.

## Evidence boundary

Based on the owner-reviewed recovery dependency policy and validation report dated 29 November 2026. The detailed recovery graph, private decision register and supporting audit evidence remain in the controlled review records; this publication draft contains no private file paths, backup details or unpublished operational evidence. No canonical feature status or task implementation status changes are implied.
