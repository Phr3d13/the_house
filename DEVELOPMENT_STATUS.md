# The House — Development Status

## Current development target

**Resident decision/rest semantics, owner lifecycle controls, interrupted-work recovery, capability revocation, and event-based work admission are verified by the project owner. Live resident activity and working-state updates are now implemented in the backend and both clients; this pass awaits local test verification.**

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

The project owner reported both repositories' full test suites passing after owner lifecycle controls, interrupted-work recovery, and capability revocation. The event-classification and wake-admission milestone was then verified with all 562 server tests passing. **Both local suites must be run again to verify the new lifecycle event stream and resident activity UI parity.** GitHub Actions/CI verification is not available. Do not use a live resident or live House database as a substitute for isolated tests.

The default `npm test` command recursively collects every `*.test.js` file under `test/`, including the new regression files.

## Immediate next roadmap

The next feature sequence is tracked in [`docs/IMMEDIATELY_NEXT.md`](docs/IMMEDIATELY_NEXT.md). It is gated on Jarvis finishing the current re-exploration, the owner synchronizing both repositories to current `main`, and the owner running/fixing both full test suites before any new feature implementation begins.

## Next engineering sequence

1. Run `npm test` in both repositories and fix every failure before calling live resident activity visibility verified.
2. Evaluate whether a richer resident activity-history surface is warranted after validating the current live state projection.
3. Normalize provider usage accounting before introducing inference-spend budgets; cloud-provider accounting remains deferred.

## Operational rules

- Preserve the configured House default model; do not change it as part of autonomy work.
- Do not test against live user data or unrelated processes.
- Keep House-owned namespaces separate from historical framework-specific namespaces.
- Keep each subsystem behind a stable House-owned contract and preserve incremental replacement.
- No unrestricted shell, filesystem, or network execution.
- Defer language migration evaluation until after a working POC; Rust remains a candidate, not an approved rewrite.

See `docs/resident-autonomy.md`, `docs/RESIDENT_AUTONOMY_READINESS.md`, and `docs/RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md` for current architecture, behavior, and milestone gates.
