# The House — Development Status

## Current development target

**Resident decision/rest semantics are verified by the project owner. Backend owner pause/resume/stop controls are implemented and awaiting local test verification; UI controls and permission/recovery hardening remain.**

`main` is the canonical development branch. Work is being done directly on `main`; do not create additional long-lived branches for this sequence.

The implementation direction is House-first:
- House owns resident identity, canonical conversation history, durable turns, memory/experience records, goals, tasks, intentions, work queues, checkpoints, permissions, and lifecycle recovery.
- The supported default runtime is House-native `house-text`. No external agent framework owns canonical resident state or autonomy scheduling.
- Inference providers are replaceable adapters.
- Web, desktop, mobile, and future AR/VR clients are stateless windows into House-owned APIs.

## Current implementation inventory

- SQLite persistence with an exclusive database-instance lease.
- Canonical conversation messages and an idempotent durable turn ledger.
- Restart recovery of unfinished turns after exclusive database ownership is established.
- House runtime adapter contract v1 and per-instance runtime ownership.
- House-owned goals, tasks, projects, relationships, shared conversations, activity, and versioned work checkpoints.
- Resident-bound House capabilities with ownership checks, bounded inputs, execution-time grants, and owner approval for protected writes.
- Explicit desire decisions (consider, decline, defer), pursuit/fulfillment reconciliation, and bounded decision history with turn provenance.
- Durable resident-chosen rest, preserved pending work, scheduler enforcement, same-turn continuation suppression, and recovery that does not undo rest after a later runtime failure.
- Work-item classification and continuation source-event provenance.
- One-mutating-attempt autonomy-cycle budget enforced at the native capability execution boundary; read-only intention/desire listing is exempt.
- Tool results remain in the canonical turn/tool journal rather than multiplying autonomous assignments.
- Arbitrary JavaScript, arbitrary shell execution, and unrestricted filesystem/network access remain disabled.

## Test status

The project owner reported **523 tests passing on 2026-12-11 before the current decision-semantics changes**.

The current pass adds deterministic tests for decision transitions, rest and scheduler enforcement, same-turn wake suppression, native capability execution, mutation-budget enforcement, event provenance, and a database-backed restart lifecycle. **The updated full suite has not yet been run.** GitHub Actions/CI verification is not available. Do not use a live resident or live House database as a substitute for isolated tests.

The default `npm test` command recursively collects every `*.test.js` file under `test/`, including the new regression files.

## Next engineering sequence

1. Run `npm test` locally and fix every failure before calling the current milestone verified.
2. Reconcile any test findings without using Jarvis or another live resident as a debugging instrument.
3. Implement owner lifecycle controls: general pause/stop, prevention of new work admission, and deterministic recovery of already-queued/in-flight work.
4. Complete capability revocation semantics, including already-queued/admitted work.
5. Add owner-visible autonomy and lifecycle controls to the UI.
6. Normalize provider usage accounting before introducing inference-spend budgets.
7. Review whether event classifications should affect wake priority or admission policy.

## Operational rules

- Preserve the configured House default model; do not change it as part of autonomy work.
- Do not test against live user data or unrelated processes.
- Keep House-owned namespaces separate from historical framework-specific namespaces.
- Keep each subsystem behind a stable House-owned contract and preserve incremental replacement.
- No unrestricted shell, filesystem, or network execution.
- Defer language migration evaluation until after a working POC; Rust remains a candidate, not an approved rewrite.

See `docs/resident-autonomy.md`, `docs/RESIDENT_AUTONOMY_READINESS.md`, and `docs/RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md` for current architecture, behavior, and milestone gates.
