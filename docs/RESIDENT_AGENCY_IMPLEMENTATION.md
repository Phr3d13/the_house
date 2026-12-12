> **Architecture/status correction (2026-12-11):** This document began as an implementation plan and contains historical proposals and status notes. The runtime architecture has since changed: House-native `house-text` is authoritative. House owns identity, canonical conversations, work/lifecycle state, permissions, and checkpoints. There is no Letta runtime dependency or Letta SDK execution path in the current architecture. Read the current runtime and autonomy documentation before treating any older checklist below as current.
>
> The original completion gates and dated progress notes are retained as historical planning context; they are not a current status report. In particular, references to implementing or validating a Letta bridge, using Letta as the default runtime, or keeping work on an old feature branch are superseded.

# Resident Agency and Capability Implementation Plan

This plan defines the work required to move House residents from request/response agents toward persistent, self-directed participants. It is an implementation contract, not a claim that these capabilities already exist.

## Non-negotiable boundaries
- House owns resident identity, canonical memory, goals, tasks, projects, relationships, permissions, capability definitions, audit history, and conversation history.
- Letta remains a replaceable cognition/execution adapter. Letta agent IDs, conversation IDs, tool registration, and runtime state are adapter details only.
- Ollama remains a replaceable inference provider. Do not change the House default model (ollama/qwen3:0.6b) as part of this work.
- Clients remain stateless windows into House-owned APIs.
- Preserve Ship-of-Theseus modularity: stable House contracts, migrations, compatibility, verification, and rollback.
- Do not grant a resident authority over another resident merely because it can create tools or propose actions.
- No arbitrary JavaScript execution, unrestricted shell, unrestricted filesystem, or unrestricted network access as a side effect of registering a tool.
- Do not run tests against or terminate a user's live Letta Code App Server or unrelated House instance.

## Workstreams and acceptance criteria

### 0. Establish a safe baseline
- Verify the latest server and client commits and inspect existing migrations, APIs, tool/action paths, and tests.
- Add integration tests with isolated temporary databases, data directories, ports, and mocked runtime adapters.
- Record current behavior before changing persistence or runtime contracts.
- Keep the existing resident records, conversations, and runtime mappings intact.

### 1. House-owned agency domain
Introduce House-owned, versioned contracts and persistence for:
- resident goals (owner, description, status, priority, rationale, review time);
- tasks (goal/project linkage, status, due/next-action metadata, provenance);
- projects (owner/member residents, status, shared context, milestones);
- resident activity/decision records (what was considered, chosen, deferred, or declined);
- capability proposals and approvals.
All records must have House-owned IDs, timestamps, ownership checks, and audit metadata. Use additive schema migrations; do not overload Letta IDs or generic memory records as the canonical data model. Memories may reference these records.

### 2. Real House capability bridge
- Expose approved House capabilities as SDK client tools for the specific resident/conversation.
- Keep tool definitions and authorization in House; Letta only transports tool calls.
- Route every execution through a House capability service that validates resident identity, schema, permissions, resource scope, and approval policy.
- Persist tool invocation/result/failure records in House.
- Replace the current custom-tool placeholder with an explicit proposal lifecycle. A tool definition must not imply executable code.
- Support resident-authored tool proposals and test plans, but require owner approval for installing executable implementations initially.
- No eval of arbitrary code. Tool implementations must be trusted built-ins or explicitly installed, sandboxed adapters.
- Verify that a tool registered for one resident cannot leak to another resident's session.

### 3. Goal-directed resident agency
- Add an opt-in, bounded agency cycle: load House-owned goals/tasks/context; ask the resident to propose a next action; validate the proposed action; execute only permitted actions; persist the decision and outcome.
- Include budgets, maximum steps, cooldowns, cancellation, per-resident serialization, and a clear pause/disable switch.
- A resident may choose to wait, reflect, ask for help, or decline work. Silence is never interpreted as success.
- Scheduling is a wake-up mechanism only; it must not itself invent resident intent.
- Start with manual/owner-triggered cycles. Enable unattended cycles only after safety and restart tests pass.

### 4. Continuity and memory
- Preserve House canonical conversations as the source of truth.
- Add durable work checkpoints: goal/task, intent, completed steps, findings, unresolved questions, next action, and relevant House message/tool IDs.
- Resume from House checkpoints after restart rather than relying exclusively on runtime conversation state.
- Keep long-term memory distinct from activity logs and project/task state.
- Add tests for interrupted turns, failed tools, restart, duplicate requests, and reconciliation.

### 5. Relationships and shared spaces
- Add House-owned resident-to-resident message/conversation APIs with explicit participant membership and visibility rules.
- Support shared project/workspace membership and shared artifacts with provenance.
- Preserve private resident memory by default; sharing requires explicit scope.
- Add constructive disagreement and collaboration as behavioral guidance, not as hard-coded personality sameness.
- Prevent one resident from modifying another resident's identity, private memory, permissions, or goals without authorization.

### 6. Learning and capability growth
- Support resident-proposed learning goals, research/tasks, notes, and reviewed lessons.
- Separate verified facts, hypotheses, preferences, and unresolved questions.
- Require provenance for external information and record which tools/sources produced a finding.
- Do not claim a resident has learned or changed its durable identity unless the House has persisted an explicit, reviewable update.

## Completion gates
1. Unit and integration tests pass on isolated test resources.
2. Tool calls are observed end-to-end through the real supported Letta SDK path and persisted by House.
3. Resident permissions are tested for both allowed and denied cases, including cross-resident isolation.
4. A resident can create and update its own goal/task, propose a next step, and persist the outcome.
5. A resident can be paused, restarted, and resumed without losing canonical identity, conversations, goals, tasks, or checkpoints.
6. Two residents can communicate through House-owned records without gaining access to each other's private memory.
7. The UI exposes meaningful status and owner controls for agency, approvals, and activity.
8. The user has run the final local Ollama/Letta smoke test. Remote code review alone cannot establish live local runtime success.



### 5a. Relationship and shared-conversation foundation

- Added House-owned relationship records and resident-scoped relationship listing.
- Added shared-conversation creation, membership listing, message posting, and paginated history APIs.
- Shared conversation membership is explicit. The creator is always included as owner; additional members must be existing House residents.
- Reads and writes are checked against the shared-conversation membership table. Non-members receive no conversation metadata or message history and cannot post.
- Shared messages are stored separately from private resident conversations and private memories. Message activity is audited without copying message content into the audit record.
- Added isolated tests for relationship visibility, shared message exchange, unknown-member rejection, non-member denial, and private-memory separation.


- Added owner-controlled archival for shared conversations. Only the creator can archive; archived conversations remain readable to existing members but reject new messages. This is a lifecycle boundary, not a membership-revocation mechanism.
- Added regression coverage for owner-only archival, non-owner denial, rejection of post-archive messages, and repeat-archive behavior.

**Important security boundary:** the HTTP server now requires a House owner credential for every `/api/` route and binds an owner principal at the HTTP boundary. Browser login/logout and cookie-authenticated mutations reject supplied cross-origin requests. The resident ID in a route still identifies a requested House actor; it is not proof of resident identity. The public HTTP API is owner-only for now; resident principals are minted only by trusted internal runtime orchestration, and resident-specific HTTP authentication/authorization remains unimplemented. Do not expose this service to untrusted networks until transport protection, route-level policy, and integration verification are complete.

## Delivery approach

Implement in small, reviewable changes on `resident-autonomy-readiness`. Do not merge incomplete work to `main`. Report each gate as implemented, covered by tests, or awaiting local verification; never conflate those states.

## Current implementation progress — Dec 8, 2026

### House-owned persistence and continuity
- Added additive schema migrations for House-owned goals, tasks, projects, project membership, agency activity, durable work checkpoints, conversation turns, and database-instance ownership.
- Canonical user/assistant conversation history is stored by House. Turn creation and user-message persistence are atomic; assistant-message persistence and turn completion are atomic.
- Per-resident idempotency keys prevent duplicate runtime execution on retries. Turn states distinguish pending, running, completed, failed, and interrupted.
- Startup marks unfinished turns interrupted only after the SQLite database lease is acquired.
- Conversation retrieval uses deterministic insertion order when messages share a timestamp second.

### Runtime boundary and process ownership
- HouseServer enforces versioned House runtime adapter contract v1. Letta remains the default implementation behind that House-owned contract.
- Runtime adapters can be injected for isolated tests. Resident identity, canonical history, and durable turn state remain House-owned.
- Runtime process identity and data paths are scoped to each House instance. Process discovery is report-only; ambiguous process records never authorize termination. A runtime may stop only the ChildProcess handle it created and still owns.
- If server initialization fails, the partially initialized runtime is stopped where possible and the database lease is released.
- Shutdown closes the HTTP listener before stopping scheduled triggers, drains accepted requests before stopping the runtime, and continues cleanup if a runtime shutdown phase fails.
- Runtime cancellation is bound to the exact House turn ID and fails closed when the SDK session cannot confirm abort.

### Capabilities and bounded planning
- Reviewed House capabilities are bound to the canonical resident identity, require a trusted House principal, validate input and resource ownership, and record invocation/result activity.
- Resident-bound built-in tool calls re-check active resident status at execution time.
- Metadata-only tool registrations do not execute code. Arbitrary JavaScript, arbitrary HTTP requests, and scheduled direct-runtime messages remain disabled.
- The owner-triggered agency cycle uses the canonical durable conversation pipeline, idempotency, per-resident serialization, a bounded timeout, and a one-mutating-tool-call-attempt budget.
- Prohibited attempts to close tasks or checkpoints consume the agency mutation budget even though the underlying state change is rejected.
- An authenticated owner route can cancel only the currently active planning turn. General pause/stop controls and broader capability revocation remain unimplemented.

### Security and shared spaces
- The HTTP API remains owner-authenticated. Resident principals are minted only by trusted internal House orchestration; resident-specific HTTP authentication is future work.
- House-owned resident relationships and shared conversations use explicit membership and visibility rules. Private resident history is not implicitly shared.
- Scheduled HTTP, custom JavaScript, and direct-runtime message actions are disabled rather than exposed without a safe capability boundary.

### Tests and verification state
- The default test suite includes isolated database-lease, process-isolation, runtime adapter contract/lifecycle/cancellation, conversation-turn, agency-domain, tool-bridge, authorization, and HTTP-boundary coverage.
- Tests have **not** been executed in this assessment. GitHub Actions are unavailable because of the repository billing restriction. The presence of tests is not evidence that they pass.
- Local verification must use temporary databases/data directories and mock runtime adapters. Do not touch the user's live House installation, Ollama, Letta Code app-server, or unrelated House processes.
- The final local Ollama/Letta smoke test remains outstanding.

All current changes are on `resident-autonomy-readiness`, not merged to `main`. See `docs/RESIDENT_AUTONOMY_READINESS.md`, `PROJECT_STATUS.md`, and `DEVELOPMENT_STATUS.md` for the current readiness gates and operational inventory.
