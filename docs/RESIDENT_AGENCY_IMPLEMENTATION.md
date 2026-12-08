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
Implement in small, reviewable changes on the resident-agency-foundation branch. Do not merge incomplete work to main. Report each gate as implemented, tested, or awaiting local verification; never conflate those states.
## Implementation progress

The first implementation slice is now on `resident-agency-foundation`:

- Added additive schema migration 1.3.0 for House-owned goals, tasks, projects, project membership, agency activity, and durable work checkpoints.
- Added storage and House API operations for resident-owned goals/tasks, owner-created projects, activity history, and checkpoints.
- Enforced resident ownership when goals, tasks, and checkpoints reference one another or a canonical conversation.
- Connected reviewed House capabilities to each resident's Letta SDK session: date/time, basic system information, goal/task listing and creation, task updates, and checkpoint listing/creation/updates.
- Resident capability calls are recorded in House activity history. Tool arguments are not copied into audit records by default.
- Metadata-only custom tool registrations remain non-executable. No arbitrary code execution has been introduced.
- Added an explicit owner-triggered planning-cycle endpoint. It is not scheduled automatically, has a one-mutating-tool-call-attempt budget, and cannot mark tasks completed/cancelled or close/abandon work checkpoints.
- Added isolated tests and a CI workflow for syntax checks plus the agency/tool/runtime test slice.

These changes are implementation in progress, not yet verified. CI runs have been observed, but the GitHub Actions job terminates before exposing any executed steps or logs (`steps: null`, `logs_url: null`), so neither a code failure nor a passing test result can be established. Local Ollama/Letta behavior remains unverified until the owner runs the eventual smoke test.


### Current security implementation and verification

- Added House-owned principal branding and centralized owner/resident/service authorization policy.
- Added owner API-key enforcement, eight-hour process-local browser sessions, HttpOnly/SameSite cookies, loopback default binding, request-body limits, and origin checks for login, logout, and cookie-authenticated mutations.
- The current HTTP surface authenticates the owner only. Resident HTTP authentication and route-specific resident principal binding remain future work; resident principals are used only by trusted internal runtime capability orchestration.
- Resident tool capabilities now validate their trusted resident principal, resource ownership, bounded input shapes, and agency-cycle mutation limits before writing.
- Runtime timeout handling now preserves the House timeout error even when the SDK rejects its in-flight operation after abort.
- GitHub Actions is unavailable because the repository owner's account is blocked from using Actions by a billing restriction. Tests are present but have not been executed here; static review must not be reported as a passing test run. Local isolated verification remains outstanding.


## Follow-up implementation on `resident-autonomy-readiness` (Dec 8, 2026)

The owner-triggered planning cycle has been moved onto the canonical House conversation-turn path. It no longer writes separate transcript messages around a direct runtime call. The cycle now:
- records the prompt as a durable user turn before runtime execution;
- uses the House turn ID as the runtime request ID;
- forwards the bounded agency-cycle runtime options (one mutating tool-call attempt, planning-only tool policy, validated 1–120 second timeout);
- accepts an idempotency key from the HTTP header or request body;
- returns an existing turn for same-key retries, including while the original turn is running;
- serializes distinct concurrent cycles per resident and returns HTTP 409 for a competing cycle;
- records the decision outcome in House agency activity.

Agency-cycle tools cannot mark tasks completed/cancelled or close/abandon work checkpoints. Scheduled direct-runtime message actions, arbitrary HTTP requests, and custom JavaScript actions remain disabled. The database-instance lease now guards startup interrupted-turn recovery, and the HTTP route audit fixed idempotency-header forwarding and several route-match defects.

These changes are committed on `resident-autonomy-readiness`, not merged to `main`. Tests have been added to the default test command but have not been executed in this environment. The local Ollama/Letta smoke test and all test execution remain outstanding.

The owner can now cancel an active planning cycle through an authenticated House route. The runtime checks the exact House turn ID before aborting its SDK session; cancellation is recorded on the durable turn rather than deleting transcript history. This is a stop control for the active planning cycle, not yet a general pause/resume or capability-revocation system.

The runtime boundary is now defined as House-owned adapter contract v1 (`src/runtime/contract.js`). HouseServer validates the required initialize/create/resume/generate/delete/stop methods and initialized runtime identity before serving. Turn cancellation is an optional adapter capability; the current Letta adapter implements it with exact House turn-ID matching. Cross-adapter lifecycle and failure conformance still need broader tests.
