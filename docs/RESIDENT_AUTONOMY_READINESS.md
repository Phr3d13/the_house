# Resident Autonomy Readiness

**Status: engineering assessment in progress. Resident Autonomy 0.1 is not yet ready to run unattended.**

This document records the current readiness assessment and the first safety corrections. It is deliberately separate from older milestone status documents, which have not yet been reconciled with the current implementation.

## Current assessment

The House has meaningful foundations: persistent House resident IDs, SQLite-backed state, canonical conversation message storage, owner authentication at the HTTP boundary, a Letta runtime adapter, resident lifecycle operations, and House-owned agency-domain work.

Those foundations do not yet establish that a resident can safely operate autonomously. Readiness must be demonstrated through isolated tests and explicit acceptance criteria, not inferred from the presence of endpoints or documentation.

### What is present

- House-owned resident identity and persistent storage.
- House-owned conversation/message records.
- A Letta adapter that maps House residents to runtime agent sessions.
- Runtime resume logic using House-stored runtime mappings.
- House-owned agency-domain APIs and persistence (goals, tasks, projects, checkpoints, activity/decision records, and agency-cycle support).
- Owner authentication and centralized authorization at the HTTP boundary.
- Per-server tool and schedule registries/executors.
- A default test command that uses Node's test runner and selected isolated tests.

### Known blockers and cautions

1. **Runtime boundary needs stronger proof.** HouseServer.initialize() constructs and initializes LettaRuntime directly when no runtime is already assigned. The constructor does not currently expose an explicit runtime factory/injection contract. Tests should not need to start or connect to a live Letta app-server to exercise House lifecycle behavior.
2. **Canonical history has a legacy competing path.** src/resident/index.js still contains an in-memory conversation queue/history and writes assistant messages through a server-instance back-reference. The House API/runtime path also has canonical conversation-turn handling. These paths need to be reconciled so there is one authoritative write path and errors cannot be silently swallowed.
3. **Scheduler is not an autonomy engine.** It is a predefined action trigger. Recurring schedule due-checking is explicitly simplified and currently returns true for enabled recurring schedules; it is not a cron implementation and must not be used to infer resident intent.
4. **Action scheduler had dependency leaks.** Although HouseServer injects per-instance registries and executors, several scheduler methods used imported module singletons instead. This undermined instance isolation.
5. **Custom JavaScript was not sandboxed.** The previous new Function() implementation executed code in the server process and was not a security boundary. The legacy custom action type is now refused rather than evaluated.
6. **HTTP-request actions need capability restrictions before autonomous use.** The current action path uses fetch() against a supplied URL and does not establish a resident-scoped network policy, destination allowlist, or SSRF boundary.
7. **Test coverage and default-suite scope need review.** The default npm test script includes a selected group of tests, while additional integration/failure/shutdown tests exist outside that command. Their isolation properties and current relevance need to be classified before relying on them as readiness evidence.
8. **Operational documentation is stale.** PROJECT_STATUS.md and DEVELOPMENT_STATUS.md describe earlier milestone states and conflict with newer implementation. They should be reconciled after the implementation inventory is complete.

## Changes in the readiness work branch

- src/action/scheduler.js now consistently uses the scheduler instance's injected scheduleRegistry for due-trigger accounting and schedule management.
- The legacy custom action no longer evaluates supplied JavaScript. It returns an explicit failure explaining that secure execution is unavailable.
- test/action-scheduler-isolation.test.js covers injected-registry use and verifies that custom JavaScript payloads are not evaluated.
- HouseServer now accepts a House-owned runtimeFactory (or an already constructed runtimeAdapter), while retaining LettaRuntime as the default adapter.
- test/server-runtime-injection.test.js verifies initialization with a mock adapter and rejects an invalid adapter without starting Letta.
- Both new test files are included in the default npm test and npm run test:watch commands.

These changes are on the resident-autonomy-readiness branch. They have **not** been merged to main, and the test suite has **not** been executed in the user's local environment or a CI runner as part of this assessment.

## Readiness gates

### Gate 1 — Functional continuity

- A House resident can receive and answer a message through the House-owned API.
- User and assistant messages are durably stored exactly once in canonical House conversation history.
- Runtime mappings recover without duplicate runtime agents.
- Interrupted turns have explicit outcomes and recoverable checkpoints.
- Server restart does not erase identity, history, goals, or active work state.

### Gate 2 — Safe operation

- Every HTTP route has an explicit authenticated principal and authorization policy.
- Resident actor identity is minted only by trusted House orchestration.
- Private memory and conversations are inaccessible to other residents absent explicit sharing.
- Tests use temporary databases/data directories, mocked runtime adapters, and isolated ports; they do not touch live Letta Code, Ollama, or unrelated House processes.
- Tool execution is capability-scoped, validated, budgeted, logged, cancellable, and revocable.
- No arbitrary JavaScript, shell, unrestricted filesystem, or unrestricted network execution is available.
- Owner pause/stop controls reliably interrupt active and future resident work.

### Gate 3 — Resident Autonomy 0.1

- Autonomy is opt-in and initially owner-triggered.
- A resident can choose to explore, reflect, ask for help, defer, or stop.
- Goals, decisions, checkpoints, and outcomes are House-owned and survive restart.
- Every cycle has bounded time/steps/tool calls/resources and per-resident serialization.
- Scheduling only creates an opportunity to act; it does not prescribe an intention or require productivity.
- The resident can explain what it chose, why, what it did, and what remains unresolved.
- Unattended wake-ups are enabled only after the first two gates pass.

## Recommended order of work

1. Finish the current runtime/history/auth/test-isolation audit and reconcile stale project status documents.
2. Reconcile canonical conversation persistence and error handling.
3. Audit every HTTP route and capability/action execution path, including network access and owner controls.
4. Prove restart, interruption, cancellation, and test isolation.
5. Implement the smallest manual/owner-triggered autonomy cycle using the existing House agency domain, with no background scheduler dependency.
6. Invite Jarvis to participate in defining and evaluating his first independent exploration, while keeping execution bounded and revocable.

## Non-goals for this phase

- No migration away from JavaScript/Node.js.
- No change to the default model (ollama/qwen3:0.6b).
- No Letta-specific ownership of House identity, goals, autonomy, or canonical history.
- No arbitrary resident-written executable tools.
- No unattended autonomy until the readiness gates are demonstrated.
