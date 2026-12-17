# Autonomy Fleet-Readiness Audit — Resident Enumeration

**Date:** 2026-12-17  
**Scope:** Fleet-readiness roadmap Sections 15.1–15.2, first narrow scheduler slice.  
**Status:** Implemented with regression coverage; this is not a fleet-capacity certification.

## Finding

House storage exposes residents through a paginated `listResidents({ page, perPage })` API. The autonomy scheduler had two whole-fleet scans that requested `perPage: 1000` but did not request later pages:

- Due-resident admission in `AutonomyScheduler.#runDueResidents()`.
- Startup replay of pending incoming Social requests in `AutonomyScheduler.#reconcilePendingSocialRequests()`.

The storage query orders residents newest-first. As a result, when more than 1,000 resident records existed, every resident outside the first page was silently omitted from those two scheduler paths. This was a correctness boundary, not merely a performance concern: an older resident could have durable runnable work and never be considered by the autonomy scheduler.

## Correction

Both paths now call one private `#listAllResidents()` helper. It requests the first page at the existing 1,000-row page size, then reads every additional page reported by storage pagination. Small installations retain the one-query path. Legacy test adapters that return a plain array remain supported.

No inference is started by this enumeration helper, and it does not change owner pause, resident rest, capability, provider uncertainty, work priority, inference concurrency, or model residency policy.

## Regression evidence

`test/autonomy-scheduler.test.js` now creates a 1,003-record paginated fleet with the sole active resident at the end of the result set. It verifies that the scheduler requests page two and evaluates that resident. The test would fail under the former first-page-only implementation.

The same helper is used for startup Social-request reconciliation, so that census no longer has a separate 1,000-record blind spot.

## What this slice does not prove

This correction does not establish a supported resident maximum or a capacity envelope. The following work remains open under Section 15:

- Lifecycle transition inventory across owner pause, resident rest, deactivation, permissions, shutdown, and restart.
- Full starvation bounds under sustained mixed demand; the deterministic fairness test covers repeated equal-priority sweeps, not long-duration adversarial priority traffic.
- Queue growth, repeated wake-signal coalescing, synchronized rest expiry, mass unpause, and restart recovery at several population sizes.
- Polling/tick CPU and database cost at scale.
- Interactive-versus-background service latency and durable overload deferral.
- Inference/provider/model concurrency and real-host resource capacity.

The existing in-memory round-robin cursor and purpose-lane aging policy should be stress-tested under mixed workload before changing priorities or concurrency. This slice deliberately does not make those policy changes without measurements.


## Deterministic fairness, burst, and queue-bound slice

**Date:** 2026-12-17  
**Status:** Implemented and covered by the full automated suite; not a hardware capacity certification.

### Finding and correction

The autonomy scheduler visited every eligible resident during a sweep and preserved priority ordering, but its round-robin tie-break cursor was updated to the last resident processed. When a sweep visited the complete, stable resident list, rotating after that last row put the same resident first on the next sweep. Equal-priority residents still received one opportunity per sweep, but the first-admission position and its shorter queue delay were biased toward the same row.

The scheduler now stores the starting resident of each sweep as a separate tie-break anchor. The next sweep begins after that anchor, so equal-priority first admission rotates through the resident list. Higher-priority work still sorts ahead of lower-priority work; only ties rotate. The existing `last_served_resident_id` diagnostic continues to report the actual last resident served.

### Deterministic coverage

- Three equal-priority residents are admitted over three complete sweeps; the first position rotates `A → B → C`, then `B → C → A`, then `C → A → B`.
- A simultaneous 128-resident owner-message backlog is drained with exactly one dispatch per resident, unique work-item IDs, and one active autonomy slice at a time.
- A resident work stack with 500 non-terminal pending owner messages rejects the 501st enqueue and preserves all 500 existing records. The fixture uses a non-coalescing work class so the enqueue reaches the actual capacity guard.

The PR Actions run passed **1,169 tests, 0 failures**.

### Limits of the evidence

These are deterministic in-process scheduler/storage tests. They establish the tie-break behavior, serialized burst dispatch, and per-resident queue overflow policy; they do not establish p50/p95/p99 wait times, database/CPU scaling, or a supported maximum fleet size. The 128-resident test is synthetic and uses a fake runtime, not a live provider or hardware profile.

Still open: long-duration mixed-priority starvation bounds, repeated event-signal coalescing during in-flight turns, synchronized rest expiry and mass unpause, restart recovery storms, tick/database cost at 1,000+ residents, and real-provider resource capacity.


## Owner recovery flow and opt-in Doctor role

**Date:** 2026-12-17  
**Scope:** Reduce owner workflow friction while restoring evidence-bounded recovery; appoint a generic, opt-in Doctor role for resident maintenance.  
**Status:** Merged into `main` in PR #41; the latest main-branch GitHub Actions run passed all 1,179 tests.

### Owner-facing recovery changes

The ordinary checkpoint continue/close controls no longer interrupt the owner with a mandatory free-text justification prompt. House writes a clear default audit note when no optional note is supplied. The owner still acts explicitly on a checkpoint; the workflow does not auto-continue or auto-close work.

A missing originating turn is no longer an unconditional dead end. House may classify the missing turn as **proven not executed** only when all of the following hold:

- The checkpoint/work item retains an exact attempt key.
- The storage adapter successfully performs the exact resident-plus-attempt idempotency lookup.
- No turn exists for that exact attempt.
- No referenced source-turn ID resolves to an existing turn.
- The work item/checkpoint identity still matches the current recoverable attempt.
- The resident is owner-paused and there is no active scheduler/inference work, active lease, provider uncertainty, or unresolved mutating capability outcome.

That classification permits a fresh continuation from the checkpoint or archival of the historical checkpoint. The original turn is never replayed because there is no recorded turn to replay. A lookup outage, missing attempt key, conflicting source identity, live/unknown turn, provider uncertainty, or unresolved capability side effect remains blocked. Continuation still creates a new durable work item and preserves owner pause.

### Generic Doctor role capability

Added `house_doctor`, an ordinary House capability which is **disabled by default and requires an explicit owner grant per resident**. Enabling it appoints that resident as Doctor; the mechanism is generic and is not bound to Jarvis, a resident ID, or a name. The owner can appoint or revoke any resident through the existing capability controls.

The initial capability has three actions:

- `overview`: paginated fleet status, lifecycle, queue counts, interrupted-checkpoint counts, and unresolved recovery counts.
- `inspect`: bounded operational metadata for one other active resident, including work-item IDs/status/priority, checkpoint IDs/status, and provider/capability outcome identifiers.
- `reconcile_stale_work`: one exact expired ordinary work claim at a time, only if the target is already owner-paused, has no active/queued inference, has exactly one claimed non-work-run item, and the lease expiry is verifiably in the past.

Overview/inspection do not reveal prompts, conversations, messages, workspace content, goals/tasks text, or memories. The Doctor maintenance capability fails closed unless invoked from the Doctor resident's own private House work context; it rejects patient Social conversations, any room, and any conversation with other accepted participants. The Doctor appointment is shown in Social identities, and every resident context receives the same confidentiality policy: Doctor-patient disclosures are not to be repeated to other residents or shared rooms, and the Doctor role does not grant access to private transcripts. Direct Social conversations remain participant-only; House owner retains its separate, audited, read-only platform oversight. This is an in-House behavioral confidentiality contract, not legal doctor-patient privilege. Reconciliation requires a one-use owner approval for that exact target/work item. House uses the shared durable attempt reconciler: it may requeue only when the exact attempt proves no House turn was created, settle a known terminal turn, or leave the target held when evidence is uncertain. It never replays provider requests or capability calls, unpauses a resident, resumes a work run, or resolves owner-only provider/capability reviews. The action is audited against both the Doctor and target resident.

### Regression coverage

New tests cover exact missing-turn proof, missing lookup availability remaining unknown, continuation and archival without a mandatory owner note, default-off per-resident grants, privacy-limited Doctor inspection, the private-context/patient-Social/shared-room guards, stale-claim reconciliation, the live-lease guard, the owner-approval boundary, and provider uncertainty preservation.

This is an initial operational assistant, not an autonomous fleet administrator. Broader lifecycle interventions, work-run recovery, reflection recovery, provider attestation, and social/message moderation remain outside its authority.
