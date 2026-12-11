# The House — Development Status

## Current development target

**Resident POC continuity and safe autonomy readiness.**

`main` is the canonical development branch. The `resident-autonomy-readiness` work was merged into `main` on 2026-12-11 (merge commit `f8d4eece`). The merged source has not been verified against the user's live installation.

The implementation direction is House-first:
- House owns resident identity, canonical conversation history, durable turns, goals, tasks, projects, relationships, permissions, activity, and capability policy.
- The House-native runtime and House-owned contracts are the intended architecture. Legacy Letta packages and compatibility code still exist in this snapshot; their removal is not yet complete.
- Ollama is the replaceable inference provider.
- Desktop, web, mobile, and future AR/VR clients are stateless windows into House-owned APIs.

## Current implementation inventory

- SQLite persistence with an exclusive database-instance lease.
- Canonical conversation messages and an idempotent durable turn ledger.
- Restart recovery of unfinished turns after exclusive database ownership is established.
- Versioned House runtime adapter contract v1 and runtime injection for isolated tests.
- Per-instance runtime process identity; process discovery is report-only and never kills ambiguous processes.
- Startup rollback and shutdown cleanup that continue releasing resources when runtime initialization or shutdown fails.
- House-owned goals, tasks, projects, relationships, shared conversations, activity, and work checkpoints.
- Resident-bound House SDK capabilities with ownership checks and bounded input validation.
- Owner-triggered bounded planning cycle with a one-mutating-attempt budget, timeout, idempotency, per-resident serialization, and matching-turn cancellation.
- Owner-authenticated HTTP API; resident-specific HTTP authentication is not yet implemented.
- Arbitrary JavaScript, arbitrary HTTP actions, and scheduled direct runtime messaging remain disabled.

## Test status

The default `npm test` and `npm run test:watch` commands include the isolated test set for database leases, process isolation, runtime adapter contracts/lifecycle/cancellation, conversation turns, agency tools, authorization, and HTTP boundaries.

**Tests have not been run as part of this assessment.** Do not report them as passing. GitHub Actions are disabled for billing, and the live local House/Letta installation must not be used as a substitute for isolated tests.

## Next engineering sequence

1. Run the isolated suite locally and fix failures before treating any gate as verified.
2. Perform the real local Letta/Ollama smoke test without touching the separate Letta Code app-server.
3. Expand adapter lifecycle and failure conformance tests.
4. Implement and test general owner pause/stop and capability revocation.
5. Design resident-proposed capability review/approval before any executable resident-authored tools.
6. Reconcile remaining status, API, and architecture documentation.

## Operational rules

- Do not change the default model `ollama/qwen3:0.6b`.
- Do not test against live user data, live Letta Code sessions, or unrelated House processes.
- Keep House-owned namespaces separate from Letta-specific namespaces.
- Keep each subsystem behind a stable House-owned contract and preserve incremental replacement/migration paths.
- No unrestricted shell, filesystem, or network execution.
- Defer language migration evaluation until after a working POC; Rust is the leading candidate, not an approved rewrite.

See `docs/RESIDENT_AUTONOMY_READINESS.md` for the detailed gates and implementation notes.
