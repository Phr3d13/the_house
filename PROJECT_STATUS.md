# The House — Project Status

## Current state

**Stage: House-native resident autonomy POC. Resident decision/rest semantics, owner lifecycle controls, interrupted-work recovery, capability revocation safeguards, and event-based work admission policy are implemented and locally verified by the project owner. Live resident activity and working-state updates are implemented in both clients and are awaiting local verification.**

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
- Newly created sessions receive only currently enabled capabilities; previously issued tools re-check durable grants at invocation and immediately before operation dispatch.
- Revocation during pending owner approval prevents execution; revocation after dispatch blocks subsequent calls without forcibly interrupting an in-progress operation. Protected workspace writes still require one-shot owner approval.
- Tool definitions created as metadata are not executable code.
- Arbitrary JavaScript, arbitrary shell execution, and unrestricted filesystem/network access remain unavailable.

## Verification

- The project owner reported both repositories' test suites passing after the owner lifecycle controls and lifecycle UI were implemented.
- The interrupted-work recovery pass adds backend, persistence/restart, and UI contract tests. The project owner confirmed both local suites pass.
- Capability revocation adds coverage for stale tool definitions, pending-approval revocation, the final pre-dispatch race, and safe settlement of already-running operations. The project owner confirmed the updated server suite passes; the standalone client was unchanged and its suite had already passed.
- Event classification, rest-interruption rules, and cross-resident priority admission were verified by the project owner with all 562 server tests passing. The new lifecycle event stream and both-client UI updates are not yet locally verified.
- No CI pass is claimed. Live resident/model testing is not a substitute for deterministic tests and is not required for this milestone.

## Remaining milestones

1. Verify live resident activity and working-state updates in both local repositories.
2. Consider further activity-history presentation only after the live state projection is validated.
3. Normalize provider usage accounting before enforcing inference-spend budgets; cloud-provider accounting remains deferred.

## Strategic direction under design (not yet implemented)

The consolidated product sequence, including the agreed UI overhaul and owner-supplied Library, is maintained in [Product Roadmap](docs/PRODUCT_ROADMAP.md). That roadmap distinguishes existing foundations from genuinely future work.

The next product horizon is a persistent, agentic House community:
- One Common Room for authorized House members, a private Resident Room for every resident, role-owned offices for continuing jobs, and additional invite-only rooms.
- Multiple conversations can run within a room; conversation, room membership, and actual work remain separate House concepts.
- Residents choose which visible or invited conversations to contribute to during normal autonomy opportunities. Human prompts are not the only way to initiate a resident turn, and owner arrival must not wake the fleet.
- A resident-appointed Steward owns ongoing House operations and recovery follow-through, consulting a separate confidential Doctor role while remaining accountable for decisions within deterministic House safety controls.
- Durable owner summons are reserved for genuine human intent/consent or outside intervention, not routine technical recovery.

This is planned direction, not a statement that room offices, resident-initiated room participation, the full Steward role, or outbound summons are implemented. The design and sequence are documented in [Resident Roles, Offices, and Operational Stewardship](docs/RESIDENT_ROLES_AND_OFFICES.md), [House Social System](docs/HOUSE_SOCIAL_SYSTEM.md), and [Immediately Next Roadmap](docs/IMMEDIATELY_NEXT.md).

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
