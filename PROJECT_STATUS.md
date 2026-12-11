# The House — Project Status

## Current state

**Stage: Local resident POC / autonomy-readiness work in progress.**

The House is a local-first, self-hosted environment for persistent AI residents. House-owned services are the source of truth for resident identity, canonical conversations, goals, tasks, projects, relationships, permissions, and activity. The House-native text runtime is the default cognition path. Legacy Letta packages and compatibility code still exist in this snapshot; their removal is not yet complete and remains required by the House-owned architecture decision. Ollama remains the replaceable inference provider.

The `resident-autonomy-readiness` work was merged into the canonical `main` branch on 2026-12-11 (merge commit `f8d4eece`). The merged source has not been verified against the user's live House instance.

## Implemented foundations in the current main snapshot

### House identity and persistence
- Persistent House resident identities and SQLite-backed state.
- House-owned canonical conversation and message history.
- Durable conversation-turn lifecycle with idempotency and explicit pending, running, completed, failed, and interrupted states.
- Atomic persistence of user messages/turn creation and assistant messages/turn completion.
- Startup recovery of unfinished turns only after exclusive database ownership is acquired.
- SQLite instance lease with same-machine process identity checks and fail-closed behavior for a different machine.

### Runtime boundary
- The House-native text runtime is the default implementation behind House-owned runtime adapter contract v1; Letta remains an explicit compatibility profile.
- HouseServer accepts an injected runtime adapter/factory for isolated testing and future runtime replacement.
- Runtime process identity and data paths are scoped to each House instance.
- Process discovery is diagnostic only; orphan discovery never kills a process. A runtime may stop only the app-server process handle it owns.
- Startup rollback and shutdown paths attempt to release runtime and database resources even when initialization or runtime shutdown fails.

### Resident work and capabilities
- House-owned goals, tasks, projects, project membership, activity records, and durable work checkpoints.
- Resident SDK tools are bound to a canonical House resident and validate resident ownership and supplied values.
- Tool definitions created as metadata are not executable code.
- Arbitrary JavaScript, arbitrary HTTP requests, and direct scheduled runtime messages are disabled.
- Scheduled tool calls cannot override the resident identity attached to a schedule.
- Owner-triggered agency planning cycle uses canonical durable conversation turns, idempotency, per-resident serialization, a bounded timeout, and a one-mutating-attempt budget.
- An owner can cancel the currently active agency turn when the runtime confirms that the matching House turn was aborted.

### Security and collaboration
- HTTP data/action routes under `/api/` are owner-authenticated.
- Resident principals are minted only by trusted internal House orchestration; route parameters are not proof of resident identity.
- House-owned resident relationships and shared conversations use explicit membership and visibility checks.
- Private resident conversations and memories remain separate from shared-conversation records.
- Resident-bound built-in tools re-check that the resident is active at invocation time.

## Readiness assessment

| Area | Status |
|---|---|
| Canonical identity and conversation persistence | Implemented on branch; local verification pending |
| Durable turn idempotency and restart recovery | Implemented on branch; local verification pending |
| Database-instance ownership | Implemented on branch; Linux/SQLite verification pending |
| Replaceable runtime adapter boundary | Contract v1 implemented; broader conformance pending |
| Runtime process ownership and isolation | Safer per-instance ownership implemented; local process verification pending |
| Resident-owned goals/tasks/checkpoints | Implemented on branch; local verification pending |
| Resident read-only workspace listing/reading/search | Implemented on branch; explicit owner grant required; local verification pending |
| Bounded owner-triggered planning cycle | Implemented on branch; live Letta/SDK verification pending |
| Active planning-turn cancellation | Implemented for adapters that confirm abort; local SDK verification pending |
| General pause/stop and capability revocation | Not implemented |
| Resident-authored executable tools | Not implemented; proposals/metadata are not executable |
| Unrestricted shell, filesystem, or network access | Intentionally unavailable |
| Resident-specific HTTP authentication | Not implemented; public HTTP API remains owner-only |
| Client/UI and AR/VR integration | Separate workstream; not a readiness gate for the server POC |

## Immediate blockers and next steps

1. Run the default isolated Node test suite on the target Arch Linux / Node environment. The suite has not been executed in this assessment. GitHub Actions are unavailable because repository Actions are disabled for billing.
2. Perform the local Letta/Ollama smoke test, including turn streaming, timeout, cancellation, restart recovery, and ensuring the House never interferes with a separately running Letta Code session.
3. Expand runtime adapter conformance coverage for resident provision, resume, deletion, shutdown, and partial failures.
4. Complete the owner control model: general resident pause/stop, future-work prevention, and capability revocation.
5. Validate the bounded read-only workspace tools locally, then grant them selectively to Jarvis for project inspection. Keep writes and command execution unavailable until separately scoped and reviewed.
6. Define an approval lifecycle for resident-proposed capabilities before any resident-created implementation can execute.
7. Reconcile remaining architecture and operational documents with the current House-owned contracts and namespaces.

## Important constraints

- Do not change the House default model: `ollama/qwen3:0.6b`.
- Keep House-owned IDs, namespaces, storage, APIs, events, permissions, and client-facing concepts distinct from Letta-specific implementation details.
- Preserve Ship-of-Theseus modularity: subsystems must be replaceable incrementally without disrupting resident identity, memories, conversations, relationships, or unrelated services.
- Keep clients stateless; the House server owns resident identity and durable state.
- Never run tests against the user's live House database, live Letta Code app-server, or unrelated House processes.
- Rust remains the leading candidate for a future language evaluation, but that evaluation is deferred until after a working POC. No rewrite is approved.

## Source of truth

- `docs/RESIDENT_AUTONOMY_READINESS.md` — readiness gates, current blockers, and branch implementation notes.
- `docs/RESIDENT_AGENCY_IMPLEMENTATION.md` — resident agency and capability design contract.
- `docs/CORE_ARCHITECTURE.md` — core architecture.
- `docs/IMPLEMENTATION_PLAN.md` — broader roadmap.
