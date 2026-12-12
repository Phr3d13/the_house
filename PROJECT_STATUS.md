# The House — Project Status

## Current state

**Stage: House-native resident autonomy POC. Resident decision/rest semantics and owner lifecycle controls are implemented. The owner reported both repositories' test suites passing after the lifecycle UI milestone. Interrupted-work review and checkpoint continuation are now implemented across the backend and both clients; this newest pass awaits local verification.**

The House is a local-first, self-hosted environment for persistent AI residents. House owns resident identity, canonical conversations, memories, experiences, goals, intentions, work queues, checkpoints, permissions, and recovery. The supported default runtime is House-native `house-text`; inference providers are replaceable adapters. Letta is not a runtime authority or required dependency. Any remaining historical compatibility artifacts must not regain ownership of resident state or lifecycle.

The project owner confirmed all tests passed in both repositories after the owner lifecycle controls were added to the server client and standalone client client. The newer interrupted-work recovery changes add further deterministic tests and have not yet been run locally. GitHub Actions/CI verification is not available.

## Implemented foundations

### House identity and persistence
- Persistent House resident identities and SQLite-backed state.
- House-owned canonical conversation and message history.
- Durable conversation-turn lifecycle with idempotency and explicit pending, running, completed, failed, and interrupted states.
- Startup recovery of unfinished turns after exclusive database ownership is acquired.
- SQLite instance lease with same-machine process identity checks and fail-closed behavior for a different machine.

### Runtime boundary
- House-native `house-text` runtime is the supported default.
- House owns canonical resident state, conversations, lifecycle, scheduling, tools, authorization, and recovery.
- Runtime adapters and inference providers are replaceable; no external agent framework owns canonical resident state.
- Runtime process identity and data paths are scoped to each House instance. Process discovery is diagnostic only and never kills an ambiguous process.

### Resident agency and work lifecycle
- Durable desires and intentions with explicit consideration, pursuit, decline, deferral, completion, and abandonment semantics.
- Intention abandonment returns its linked desire to considered; completion marks it fulfilled.
- Resident decision history is bounded and records action, source, timestamp, and House turn provenance.
- Explicit resident rest is durable and open-ended. Queued work and intentions are preserved; scheduler continuation, routine dreaming, same-turn continuations, and post-tool runtime failures cannot override it. A genuinely new external event can wake the resident.
- Work items carry type-derived classifications. Tool results remain in the turn/tool journal; informational activity does not become autonomous assignments.
- Pending continuations coalesce while preserving contributing source-event IDs.
- Autonomous planning cycles enforce one mutating capability attempt at the native execution boundary; read-only intention/desire listing is exempt.
- Versioned work checkpoints preserve attempt/session/source-event provenance and reconcile after persistence failures without replaying completed work.

### Security and capabilities
- Resident principals are minted only by trusted House orchestration and scoped to one resident.
- Capability grants are checked at execution time; protected workspace writes require owner approval.
- Tool definitions created as metadata are not executable code.
- Arbitrary JavaScript, arbitrary shell execution, and unrestricted filesystem/network access remain unavailable.

## Verification

- Prior local baseline: 523 tests passed, reported by the project owner on 2026-12-11.
- Current decision-semantics pass adds tests for desire transitions, intention reconciliation, resident rest, same-turn wake suppression, capability execution, mutation-budget enforcement, continuation provenance, and database restart persistence.
- The previously completed lifecycle milestone was reported green by the project owner in both repositories.
- **The current interrupted-work recovery implementation is awaiting local execution in both repositories.** Do not treat the prior green result as validation of these newest changes.
- No CI pass is claimed. Live resident/model testing is not a substitute for deterministic tests and is not required for this milestone.

## Remaining milestones

1. Run `npm test` on the target Arch Linux environment and fix every regression before declaring the current milestone verified.
2. Owner lifecycle controls and interrupted-work review/continuation are implemented in the backend, server client, and standalone client client; run both local suites and fix regressions.
3. Finish capability revocation semantics, including enforcement against work already queued or admitted.
6. Normalize provider usage accounting before enforcing inference-spend budgets.
7. Review whether event classifications should influence wake priority or admission policy.

## Important constraints

- Preserve the configured House default model; do not change it as part of autonomy work.
- Keep House-owned IDs, namespaces, storage, APIs, events, permissions, and client-facing concepts distinct from historical framework-specific details.
- Preserve incremental replacement without disrupting resident identity, memories, conversations, relationships, or unrelated services.
- Keep clients stateless; the House server owns resident identity and durable state.
- Never run tests against the user's live House database or unrelated processes.
- No unrestricted shell, filesystem, or network execution.
- Defer language migration evaluation until after a working POC; Rust remains a candidate, not an approved rewrite.

## Source of truth

- `docs/resident-autonomy.md` — current House-native autonomy and lifecycle behavior.
- `docs/RESIDENT_AUTONOMY_READINESS.md` — readiness assessment and verification status.
- `docs/RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md` — milestone plan and completion checklist.
- `docs/CORE_ARCHITECTURE.md` — core architecture.
