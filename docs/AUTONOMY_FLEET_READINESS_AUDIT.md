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
- Cross-resident fairness and starvation bounds under sustained mixed demand.
- Queue growth, wake storms, synchronized rest expiry, and restart recovery at several population sizes.
- Polling/tick CPU and database cost at scale.
- Interactive-versus-background service latency and durable overload deferral.
- Inference/provider/model concurrency and real-host resource capacity.

The existing in-memory round-robin cursor and purpose-lane aging policy should be stress-tested under mixed workload before changing priorities or concurrency. This slice deliberately does not make those policy changes without measurements.
