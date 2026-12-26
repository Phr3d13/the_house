> **Historical assessment note:** This document began as a readiness audit and contains dated findings from earlier architecture stages. It is not a description of the current runtime where it conflicts with the current-status addendum at the end. The active runtime is House-native `house-text`; Letta is not the runtime authority and must not be reintroduced as a dependency.

# Resident Autonomy Readiness

**Historical status (superseded):** the initial Resident Autonomy 0.1 assessment below predates the House-native runtime and the checkpoint lifecycle hardening completed on 2026-12-11.

This document records the current readiness assessment and the first safety corrections. It is deliberately separate from older milestone status documents, which have not yet been reconciled with the current implementation.

## Current assessment

The House has meaningful foundations: persistent House resident IDs, SQLite-backed state, canonical conversation message storage, owner authentication at the HTTP boundary, the House-native runtime, resident lifecycle operations, and House-owned agency-domain work.

Those foundations do not yet establish that a resident can safely operate autonomously. Readiness must be demonstrated through isolated tests and explicit acceptance criteria, not inferred from the presence of endpoints or documentation.

### What is present

- House-owned resident identity and persistent storage.
- House-owned conversation/message records and a durable conversation-turn ledger (pending, running, completed, failed, interrupted).
- A Letta adapter that maps House residents to runtime agent sessions.
- Runtime resume logic using House-stored runtime mappings.
- House-owned agency-domain APIs and persistence (goals, tasks, projects, checkpoints, activity/decision records, and agency-cycle support).
- Owner authentication and centralized authorization at the HTTP boundary.
- Per-server tool and schedule registries/executors.
- A default test command that uses Node's test runner and selected isolated tests.
- A SQLite database-instance lease acquired before migrations, recovery writes, or server initialization completes.

### Resident data ownership boundary (current pass)

The resident-scoped API methods already compare the requested resident ID with the owner of referenced goals, tasks, checkpoints, and conversations. This pass adds defense in depth at the storage boundary so future internal callers and resident capabilities cannot bypass those checks:

- Durable conversation-turn creation rejects a conversation whose canonical resident does not match the turn's resident, before inserting a message or turn.
- Task creation and task-goal reassignment require the linked goal to belong to the same resident.
- Checkpoint creation and reassignment validate every linked goal, task, and conversation against the checkpoint owner.
- Agency activity creation validates its resident and any linked goal/task ownership.
- Shared conversation message storage independently verifies active membership before accepting a sender; message listing returns no data to non-members.

Regression tests now exercise cross-resident conversation turns, task/goal links, checkpoint links, and activity links directly against storage, in addition to existing API-level ownership tests. These changes preserve House-owned resident IDs and keep the runtime adapter outside the ownership decision.

This is defense-in-depth within the current single-owner HTTP model, not resident-facing authorization. The HTTP API remains owner-authenticated; no resident-principal HTTP routes are exposed yet. A future resident client/API must authenticate a House resident principal and authorize each resource operation against its canonical resident ID, with shared-space access checked by explicit membership.

### Known blockers and cautions

**HTTP authorization audit (current pass):** The single active HTTP listener authenticates every path under `/api/` before dispatch. The only deliberate unauthenticated HTTP surfaces are `/health`, the static UI shell/module, `/api/auth/session` (returns only whether the presented session is valid), and `/api/auth/login` / `logout` (which have dedicated credential/origin handling). `OPTIONS` receives an empty 204 response without CORS permission headers. Cookie-authenticated mutations require a same-origin Origin when one is supplied; owner cookies are HttpOnly and SameSite=Strict. Owner API keys must be at least 32 characters and are compared using a fixed-length timing-safe digest. Request bodies are capped at 1 MiB; the HTTP listener applies 120-second request, 30-second header, and 5-second keep-alive timeouts. Responses set Cache-Control: no-store, X-Content-Type-Options: nosniff, Referrer-Policy: no-referrer, and X-Frame-Options: DENY. A route-matrix regression test now exercises representative resident, memory, conversation, agency, tools, and scheduler endpoints without credentials. The browser-session test's resident-creation expectation was corrected to the route's actual 201 response.

**Remaining HTTP security gaps:** There is no request/login rate limiter; no resident-specific HTTP authentication or resident-principal route dispatcher; no capability-level authorization within the owner-only HTTP API (the authenticated owner currently receives house:admin); and no configurable connection-count limit. The listener now applies fixed 120-second request, 30-second header, and 5-second keep-alive timeouts, alongside the existing 1 MiB body cap. The default listener binds to loopback unless configured otherwise, but deployments exposing it to a LAN or untrusted network need a separate deployment-hardening review. This pass establishes the owner boundary, not a complete security certification.


1. **Runtime boundary needs stronger proof.** HouseServer enforces versioned House runtime adapter contract v1 and supports injected mock adapters. Conformance is still partial: resident provision/resume/delete, shutdown, cancellation, resource ownership, and failure semantics need broader adapter-level coverage. Tests must not connect to a live Letta app-server.
2. **Legacy resident queue implementation has been removed after a repository-wide caller audit.** The public generateMessage() and sendMessage() compatibility methods delegate to the canonical House conversation-turn pipeline; getResponses() reads only canonical conversation_messages. The legacy clearResponses() method is non-destructive and explicitly refuses to clear durable history. `src/resident/index.js` had no imports or runtime callers in `src/`, no package export, and no README/public documentation reference; its only remaining consumer was an obsolete standalone smoke script. Both were removed. The live server and supported API paths now have one House-owned conversation pipeline.
3. **Scheduler is not an autonomy engine.** It is a predefined action trigger. Recurring schedule due-checking is explicitly simplified and currently returns true for enabled recurring schedules; it is not a cron implementation and must not be used to infer resident intent. Its network and direct-runtime message action types are disabled; custom JavaScript remains disabled.
5. **Custom JavaScript was not sandboxed.** The previous new Function() implementation executed code in the server process and was not a security boundary. The legacy custom action type is now refused rather than evaluated.
6. **Network actions are disabled pending a real capability boundary.** The previous HTTP-request action used fetch() against a supplied URL without a resident-scoped network policy, destination allowlist, redirect controls, or SSRF protection. It now refuses execution. Scheduled send-message actions are also disabled because direct runtime calls bypass the canonical House conversation-turn ledger.
7. **Test coverage and default-suite scope need review.** The default npm test script includes a selected group of tests, while additional integration/failure/shutdown tests exist outside that command. Their isolation properties and current relevance need to be classified before relying on them as readiness evidence.
8. **Database ownership is now guarded, but its operational assumptions need validation.** The lease binds to Linux machine identity, boot ID, PID, and `/proc` process start ticks. It deliberately refuses takeover from a different machine because remote process death cannot be proven. SQLite database files must remain on one host; network/shared-filesystem deployment is not supported by this lease design.
9. **Runtime adapter conformance is incomplete.** A versioned House-owned contract (v1) is now enforced at server startup, but lifecycle, cancellation, capability invocation, resource ownership, and error semantics still need cross-adapter conformance tests.
10. **Operational documentation is stale.** PROJECT_STATUS.md and DEVELOPMENT_STATUS.md describe earlier milestone states and conflict with newer implementation. They should be reconciled after the implementation inventory is complete.

## Changes in the readiness work branch

- src/action/scheduler.js now consistently uses the scheduler instance's injected scheduleRegistry for due-trigger accounting and schedule management.
- The legacy custom action no longer evaluates supplied JavaScript. It returns an explicit failure explaining that secure execution is unavailable.
- Scheduled HTTP-request actions refuse execution until a resident-scoped network capability and SSRF protections exist; the previous arbitrary fetch() path is removed.
- Scheduled send-message actions refuse execution until they can dispatch through House's durable canonical conversation-turn pipeline; they no longer call the runtime directly.
- Scheduled call-tool actions are bound to the resident ID on the schedule itself; payload fields cannot override the resident identity used for authorization/activity attribution.
- The unused Express tools/actions routers, which were not mounted by HouseServer and referenced module-level singleton executors/registries, have been removed. HouseServer's authenticated route dispatcher is the sole in-repository HTTP route surface for these features.
- Fixed HTTP routing defects found during the audit: request headers are explicitly passed to route dispatch for idempotency keys; schedule operation suffixes are parsed separately from schedule IDs; crash-recovery clear uses an exact route match rather than a truncating substring.
- Runtime process discovery and identity checks now use `execFile()` with fixed executable/argument vectors instead of shell-interpolated PID strings or shell-composed `pgrep` commands. Orphan discovery is report-only; only the runtime instance retaining the verified ChildProcess handle may stop its own app-server.
- The House now defines runtime adapter contract v1 in `src/runtime/contract.js` and validates required lifecycle methods, initialized state, and runtime identity before serving requests. `cancelResidentTurn()` is an optional capability; the core identity/history boundary remains House-owned. Contract tests are included in the default suite.
- Failed server initialization now stops any partially initialized runtime, clears the server back-reference, and releases the SQLite lease before rethrowing. Shutdown now closes the HTTP listener first, drains accepted requests before stopping the runtime, and continues storage cleanup even if runtime shutdown fails; lifecycle tests cover normal and failing shutdown paths.
- Runtime process identity paths are now passed per `LettaRuntime` instance; the former mutable module-global `HOUSE_DATA_DIR` and `/tmp` runtime-ID fallback are removed. Stable House identity creation uses exclusive file creation to avoid same-data-directory races, and runtime IDs include random UUID entropy so concurrent starts cannot accidentally share a session ID. Letta startup now handles spawn errors before asynchronous identity setup, bounds startup polling, caps captured output, and retains identity evidence until a timed-out child actually exits. `test/process-manager-isolation.test.js` covers two independent data directories and concurrent identity creation.
- Orphan cleanup is now report-only: it requires an explicit House data directory, verifies House/runtime identity and PID start time, and never signals a candidate because runtime-ID mismatch/match alone cannot prove orphan status. Only the owning runtime instance's retained ChildProcess handle may stop its own app-server. PID diagnostics return only processes owned by the requested House data directory.
- Runtime shutdown now refuses to signal a process unless its retained ChildProcess handle, PID, explicit House data directory, House identity, and runtime identity are all present and consistent. PID diagnostics also require an explicit data directory; no implicit `./data` fallback is used for process enumeration or shutdown. A focused regression test asserts that incomplete/mismatched metadata sends no signal.
- A stopped Letta runtime resets its shutdown latches when initialized again, so a HouseServer restart does not leave subsequent resident turns permanently rejected as shutdown.
- Tool/schedule statistics routes are matched before generic ID routes; regression coverage protects their route precedence.
- Built-in tool resolution now accepts the exact declared IDs (including kebab-case `builtin-system-info`) as well as internal registry keys, so scheduled/tool-bridge calls cannot silently fail due to name normalization.
- test/action-scheduler-isolation.test.js covers injected-registry use and verifies that custom JavaScript payloads are not evaluated.
- HouseServer now accepts a House-owned runtimeFactory (or an already constructed runtimeAdapter), while retaining LettaRuntime as the default adapter.
- Legacy generateMessage() and sendMessage() now delegate to the canonical House conversation pipeline rather than maintaining separate persistence/queue behavior.
- getResponses() now reads assistant replies only from House conversation storage; it no longer merges in-memory ResidentManager responses.
- clearResponses() no longer deletes assistant messages or clears an in-memory response queue. It returns an explicit refusal because durable conversation history must not be treated as a disposable response buffer.
- HouseServer no longer constructs, initializes, or attaches the legacy ResidentManager; the live server therefore has no in-memory message queue/history competing with canonical persistence.
- Repository-wide source/test import and call audit found no production callers of `src/resident/index.js`; the only caller was `test/resident-manager.test.js`, a standalone smoke script excluded from the maintained Node test suite. Neither file was a package export or documented public API, so both were removed rather than preserving an unsafe parallel resident implementation.
- test/server-runtime-injection.test.js asserts that the legacy ResidentManager is not attached to HouseServer.
- test/conversation-turns.test.js now covers the compatibility aliases, canonical response retrieval, and non-destructive clear behavior.
- Conversation message retrieval now orders by `created_at` and SQLite `rowid`, providing deterministic insertion order when multiple messages share the same second-level timestamp.
- Schema migration 1.4.0 adds `conversation_turns`, keyed to the canonical user message, with unique per-resident idempotency keys and explicit pending/running/completed/failed/interrupted states.
- User-message insertion and turn creation are one SQLite transaction. Duplicate idempotency keys return the original turn without invoking the runtime again; reusing a key for a different conversation or message body is rejected.
- Runtime completion writes the assistant message and marks the turn completed in one SQLite transaction. Runtime failures are recorded as failed while preserving the user message.
- HTTP `Idempotency-Key` headers are forwarded by the conversation and resident-message routes; compatibility methods also accept `idempotency_key` in the body. Callers should reuse the same key for retries.
- SQLite storage now acquires an exclusive `house_instance_lease` before migrations, initial-data writes, stale-resident recovery, or turn recovery. The lease records a random owner token, hostname, Linux machine ID, boot ID, PID, and `/proc` process start ticks. A second live process is refused; a stale same-machine lease can be reclaimed only after PID/start-time verification; a different machine fails closed. Release is compare-and-delete by owner token.
- Storage initialization now marks pending/running conversation turns as interrupted only after acquiring that exclusive lease. This closes the earlier race where a second live server could incorrectly recover another server's active turn.
- The owner-triggered agency cycle now delegates to `addConversationMessage()` instead of writing transcript rows directly. The planning prompt is a durable conversation turn; retries reuse an idempotency key, concurrent cycles are serialized per resident, same-key retries return the existing turn, competing keys receive a conflict, and timeout is bounded to 1–120 seconds. Runtime options enforce the one mutating tool-call attempt budget.
- Owners can cancel the currently active agency turn through an authenticated endpoint. Cancellation is matched to the House turn ID, aborts only the corresponding runtime session, and leaves a durable failed turn with an explicit owner-cancellation error. It fails closed if the adapter/session cannot confirm abort; a cancellation request cannot abort a different queued turn for the same resident.
- test/database-instance-lease.test.js covers live-process exclusion, dead-process reclaim, owner-token-safe release, different-machine refusal, and startup turn recovery after the prior owner closes.
- test/server-runtime-injection.test.js verifies initialization with a mock adapter, rejects an invalid adapter, and confirms a failed runtime startup stops the partial runtime and releases the database lease.
- Resident-bound built-in tool invocations now re-check active House resident status at execution time, preventing a previously created tool handle or scheduled call from continuing after deactivation.
- The lease, process-isolation, runtime cancellation/lifecycle, adapter contract, route, action-safety, tool-bridge, and agency-cycle tests are included in the default npm test and npm run test:watch commands.

These changes are on the resident-autonomy-readiness branch. They have **not** been merged to main, and the test suite has **not** been executed in the user's local environment or a CI runner as part of this assessment.

## Readiness gates

### Gate 1 — Functional continuity

- A House resident can receive and answer a message through the House-owned API.
- User and assistant messages are durably stored exactly once in canonical House conversation history.
- Runtime mappings recover without duplicate runtime agents.
- Interrupted turns have explicit outcomes and are marked during startup only after exclusive database ownership is acquired.
- Server restart does not erase identity, history, goals, or active work state.

### Gate 2 — Safe operation

- Every HTTP route has an explicit authenticated principal and authorization policy.
- Resident actor identity is minted only by trusted House orchestration.
- Private memory and conversations are inaccessible to other residents absent explicit sharing.
- Tests use temporary databases/data directories, mocked runtime adapters, and isolated ports; they do not touch live Letta Code, Ollama, or unrelated House processes.
- Resident capabilities are identity-bound, ownership-checked, validated, budgeted where applicable, logged, and now owner-revocable through durable per-resident controls. Active-turn cancellation is available for the owner-triggered agency cycle; general resident pause/stop controls remain unimplemented.
- No arbitrary JavaScript, shell, unrestricted filesystem, or unrestricted network execution is available.
- The current owner control cancels only the active planning turn; a general resident pause/stop control that blocks future work remains unimplemented.

### Gate 3 — Resident Autonomy 0.1

- Autonomy is opt-in and initially owner-triggered.
- A resident can choose to explore, reflect, ask for help, defer, or stop.
- Goals, decisions, checkpoints, and outcomes are House-owned and survive restart.
- Every cycle has bounded time/steps/tool calls/resources and per-resident serialization.
- Scheduling only creates an opportunity to act; it does not prescribe an intention or require productivity.
- The resident can explain what it chose, why, what it did, and what remains unresolved.
- Unattended wake-ups are enabled only after the first two gates pass.

## Recommended order of work

1. Legacy resident-engine audit is complete: the detached in-memory Resident/ResidentManager module and its obsolete smoke script are removed. Continue watching for downstream imports if external consumers emerge; no in-repository compatibility surface was found.
2. Database ownership and startup turn recovery are implemented on this branch. Next, validate the lease and restart tests on the target Linux/Node runtime, then review edge cases such as abnormal shutdown and filesystem assumptions.
3. Continue the HTTP authorization and capability audit, including all route patterns, owner controls, resident-principal minting, and schedule lifecycle semantics. The first pass confirmed that `/api/*` routes are owner-authenticated and removed the unused alternate Express routers; route regressions discovered in idempotency, schedule triggering, statistics precedence, and crash-recovery clearing now have regression tests.
4. Expand runtime adapter conformance tests across initialization failure, resident provision/resume/delete, cancellation, shutdown, and isolated process ownership.
5. Reconcile stale project status documents after the implementation inventory is complete.
6. Validate the manual/owner-triggered autonomy cycle end-to-end on the local runtime. Its first implementation now uses canonical durable turns, idempotency, per-resident serialization, bounded timeout, and a one mutating tool-call attempt budget; owner-triggered cancellation now aborts only the matching active House turn; pause and broader capability-revocation controls remain open.
7. Invite Jarvis to participate in defining and evaluating his first independent exploration, while keeping execution bounded and revocable.

## Non-goals for this phase

- No migration away from JavaScript/Node.js.
- No change to the default model (ollama/qwen3:0.6b).
- No Letta-specific ownership of House identity, goals, autonomy, or canonical history.
- No arbitrary resident-written executable tools.
- No unattended autonomy until the readiness gates are demonstrated.


## Follow-up boundary review — 2026-12-08

The next pass reviewed memory APIs/storage, shared conversations, resident lifecycle transitions, and the browser resident list. Findings are intentionally recorded separately from implemented protections:

- **Memory privacy is not yet resident-principal isolation.** The HTTP memory routes are behind the owner-authenticated API boundary today, but `getMemory(id)` and `deleteMemory(id)` are ID-only operations, and `createMemory(body)` accepts a caller-supplied `resident_id`. This is not currently a cross-resident HTTP privilege escalation because the API is owner-only; however, it is not an acceptable contract for future resident-authenticated clients or resident capabilities. Before introducing resident principals, add resident-scoped get/delete operations and mint the resident identity from trusted orchestration rather than request bodies. Audit all memory read/write/delete callers and preserve owner administrative behavior explicitly.
- **Memory API validation is incomplete.** `MemorySchema` is imported by the API module but the current create path constructs storage input directly. Validate memory type/content/metadata and confirm the resident exists before accepting writes; retain SQLite foreign-key enforcement as a second line of defense.
- **Shared conversations have a sound initial membership boundary.** Shared-message insertion checks sender membership and active conversation status in storage; listing checks membership before returning rows; member removal and archive operations verify the conversation owner. Keep these checks in storage even if route-level authorization evolves. The generic `getSharedMessage(id)` is an unscoped storage primitive and must remain internal to already-authorized flows or gain a membership-scoped wrapper before any resident-facing API exposes it.
- **Lifecycle provisioning is serialized for lazy resume/create**, and deactivation marks the House resident inactive before waiting for in-flight provisioning to finish. The separate initial `createResident()` path still provisions the runtime outside that per-resident queue; concurrent deletion during initial runtime creation deserves a dedicated race test and likely the same provisioning coordination/late-result cleanup. Do not assume this race is already closed.
- **Browser output hardening:** resident status is now passed through the existing `escapeHtml()` helper before insertion into the sidebar. Resident name was already escaped, and message bodies use `textContent`.

No resident-principal API was added in this pass: the correct actor/session contract must be designed before converting the current owner-only API. Tests have still not been executed; all findings and changes remain branch-only.


## Memory validation and initial provisioning race — 2026-12-08

Implemented on this branch:

- `HouseAPI.createMemory()` now validates input with the House-owned `MemorySchema`, generates a House ID when omitted, serializes metadata consistently, and rejects unknown residents and invalid memory payloads with a structured API error. SQLite foreign keys remain a second enforcement layer.
- Storage now provides `getMemoryForResident(id, residentId)` and `deleteMemoryForResident(id, residentId)`. Both enforce ownership in the SQL predicate; deletion is a single conditional statement rather than a read-then-delete sequence.
- Added resident-scoped HTTP read/delete routes at `/api/v1/residents/{residentId}/memories/{memoryId}`. The existing ID-only `/api/v1/memories/{id}` routes remain owner-administrative endpoints behind the existing owner-authenticated API boundary. They are not a resident-principal interface.
- Initial runtime provisioning during resident creation now registers its promise in the same per-resident provisioning map used by lazy resume. Deactivation/deletion marks the House record inactive before waiting for the in-flight operation. A late successful runtime creation rechecks the canonical House record and deletes its runtime mapping rather than persisting a mapping for an inactive/deleted resident.
- Added `test/memory-lifecycle-boundary.test.js` for invalid memory payloads, resident-scoped reads/deletes, and a controlled initial-provisioning/deletion race. Added it to both default test scripts.

Important boundaries still open:

- The ID-only memory GET/DELETE endpoints are intentionally retained for the authenticated owner. Before resident authentication exists, do not expose those owner routes or trust a caller-supplied `resident_id` as an actor identity.
- Memory creation currently remains an owner API operation: its body names the resident receiving the memory. A future resident-authenticated write route must derive the resident from a trusted principal, not from that body field.
- The new scoped read/delete route takes a resident ID in the path but is still protected by owner authentication. It is an ownership-safe domain contract, not proof of resident identity.
- The initial-provisioning race regression test is committed but not executed. Runtime behavior under actual Letta SDK/process conditions still requires isolated local verification.

No tests have been executed in this pass. Changes remain on `resident-autonomy-readiness`; no merge to `main` and no live-installation changes were made.


## Resident lifecycle stop/reactivation serialization — 2026-12-08

- Concurrent deactivation/deletion requests now share one per-resident runtime-stop promise, preventing duplicate runtime deletion calls for the same in-flight stop.
- Reactivation is asynchronous and waits for any outstanding stop to finish before changing the canonical House status back to active. If runtime shutdown fails, reactivation fails closed and reports the stop error rather than exposing an active resident whose runtime may still be shutting down.
- The HTTP activation route awaits the asynchronous lifecycle operation.
- Added a controlled regression test that holds runtime deletion open, requests reactivation during that interval, and verifies the resident remains deactivated until cleanup completes. It also checks that the runtime stop is invoked only once.
- This serializes the stop/reactivate boundary, but it is not a general lifecycle transaction system: concurrent create/delete and repeated delete response semantics remain separate review items. Tests have not been executed.


## Durable resident capability revocation — 2026-12-08

Implemented on `resident-autonomy-readiness`:

- Added the House-owned capability identifier contract in `src/security/resident-capabilities.js`. It defines the stable House capability names independently of Letta SDK tool naming.
- Added schema migration 1.6.0 with `resident_capability_controls`, keyed by House resident ID and House capability. Explicit enable/disable overrides survive server and runtime restarts; no row preserves the existing enabled-by-default policy for compatibility.
- Added storage read/write methods and owner API operations to list effective capability states and enable/revoke a known capability. Every change is recorded in House agency activity.
- Added owner-authenticated routes: `GET /api/v1/residents/{residentId}/capabilities` and `PATCH /api/v1/residents/{residentId}/capabilities/{capability}` with a boolean `enabled` field.
- Resident SDK tool closures and the shared resident-bound built-in executor check the durable control on each invocation, not only when the SDK tool list is created. Revoking a capability therefore also disables stale tool handles already held by a runtime session and prevents direct/scheduled built-in execution from bypassing the same control. The check fails closed if the storage adapter does not implement the control contract.
- The control list covers each registered resident SDK capability, including diagnostics, workspace inspection, goals, tasks, checkpoints, and tool proposals. Unknown capability names are rejected.
- Added database-backed tests for revocation of already-issued tool handles, persistence across storage restart, owner re-enablement, and invalid capability/state rejection. Updated executor unit-test storage doubles and added the new test to both default test scripts.

Boundaries:
- Revocation prevents new invocations after the durable change is committed; it does not retroactively undo a tool operation that already passed authorization and began executing.
- These controls govern the resident SDK capabilities listed above. They do not yet implement general resident pause/stop, arbitrary custom-tool approval, or per-resource capability scopes.
- The HTTP control endpoints inherit the existing owner-only authentication boundary; resident authentication is still not exposed over HTTP.
- Tests are committed but have not been executed in this environment.


## Fail-closed resident runtime deactivation — 2026-12-08

- Runtime deactivation now throws if the active SDK turn cannot be confirmed aborted. It preserves the runtime session mapping instead of logging a warning and pretending cleanup succeeded.
- House lifecycle cleanup now invokes the runtime adapter when either a resident session mapping or an active-turn mapping exists, so an active turn cannot be skipped merely because the session map is absent.
- HouseAPI coalesces concurrent stop operations and remembers a failed stop for the lifetime of the API instance. Reactivation remains blocked after the failed in-flight promise is removed; a later explicit deactivation retry can clear the failure only after runtime cleanup succeeds.
- Added regression coverage for an unabortable active turn preserving its runtime mapping, reactivation remaining blocked after a failed stop, successful cleanup retry, and cleanup when only an active-turn mapping exists.
- This failure memory is currently process-local. Durable recovery of an unresolved runtime-stop failure across a full House process crash remains an open hardening item; deactivated residents are not auto-resumed on startup.


## Web UI routing and chat latency investigation — 2026-12-08

Reviewed both browser interfaces:

- The built-in server UI (`index.html` + `src/ui/client.js`) posts to `POST /api/v1/conversations/{conversationId}/messages`. House resolves the one canonical conversation, derives its owning resident ID, and calls `generateResponse(residentId, ...)` for that resident.
- The standalone client (`Phr3d13/the_house_client/index.html`) posts to `POST /api/v1/residents/{residentId}/message`. House validates the optional conversation belongs to that resident, then delegates to the same canonical `addConversationMessage()` pipeline.
- Neither UI path contains a broadcast/fan-out loop. The backend runtime dispatch is keyed by one resident ID and one House conversation.
- The resident list's `active` value is the House lifecycle status. Schema 1.0 defaults new residents to `active`; this means enabled/not deactivated, not that every resident currently has a loaded runtime session or is receiving the current message. The built-in UI now labels this as `Lifecycle: Enabled` and explains it is not runtime health.

A real frontend routing race was found in both interfaces. When switching residents, the previous conversation ID remained globally selected while the next resident's conversations/history loaded. A fast send could therefore post to the previous conversation; slower history responses could also render into the newly selected resident's pane. Both UIs now clear the previous conversation immediately, block sends during selection loading, ignore stale asynchronous history responses, and bind each in-flight send to the resident/conversation selected when it began. Replies are rendered only if the UI is still showing that originating resident. The standalone client also labels assistant messages with the selected resident's name.

Chat timeout findings:

- Normal chat calls `runtime.generateResponse()` without a `timeout` option. The House runtime's explicit turn deadline only activates when a caller supplies that option; the regular conversation API does not.
- Neither browser UI adds an `AbortController`/fetch deadline. The standalone proxy does not set an HTTP response timeout.
- House sets Node's `server.requestTimeout` to 120 seconds, which bounds receipt of the inbound HTTP request body; it is not a model-generation response deadline.
- The installed Letta SDK's remote session turn coordinator only arms its silence timeout when `requestTimeoutMs` is supplied. House currently constructs the remote SDK client without that option. Thus the checked-in House/browser layers do not explain a deterministic early chat timeout.
- Both UIs wait for the complete JSON response. House accumulates assistant stream chunks internally and persists/returns the final message only after the SDK turn finishes. No partial tokens reach either UI, so a slow first response can look stalled even while the runtime is working.

Added server diagnostics to separate resident runtime preparation/resume latency, SDK send acceptance, first assistant content, total turn duration, and failure/timeout outcome. These logs deliberately record timing and identifiers, not prompt or response content.

Conclusion: the apparent all-residents-active state is a lifecycle-label interpretation, not evidence of message fan-out. The selection race could misroute a fast send to the previously selected resident and is now guarded in both UIs. The observed early timeout is not explained by an explicit timeout in either UI or the normal House chat path; inspect the new House runtime logs and the Letta App Server/Ollama logs during one controlled turn to identify whether the delay/failure occurs before send acceptance, before first assistant content, or after streaming begins. Browser UIs still do not stream partial output.

## Resident-authored tool proposal boundary — 2026-12-08

- Added the House-owned `house_propose_tool` resident capability. A resident can submit a bounded proposal containing a name, description, rationale, and JSON parameter schema.
- Proposal records are persisted separately under `tool-proposals/`; they are not custom tool definitions and contain no executable source.
- Proposal payloads are bounded (field lengths, at most 100 required parameter names, and a 32 KB parameter-schema limit). The proposing resident ID is derived from the trusted resident-bound SDK closure, not model-supplied arguments.
- The proposal capability is revocable through the normal House resident capability controls and is counted against an agency cycle's mutation budget.
- Added owner-authenticated routes: `GET /api/tools/proposals`, `GET /api/tools/proposals/:id`, and `POST /api/tools/proposals/:id/review`. Review decisions are limited to approve/reject and only pending proposals can be reviewed.
- Approval means “approved for a separate implementation review,” not “installed.” It does not create a tool definition, expose a new SDK tool, or execute code. The existing executable registry remains separate.
- Regression tests cover resident submission, durable reload, capability revocation, payload bounds, one-way review state, owner-only HTTP access, and the guarantee that approval does not make a proposal executable.

Still outstanding before resident-authored tools can execute: a separately reviewed implementation/artifact model, controlled execution backend, explicit resource and capability grants, revocation semantics for installed implementations, and runtime isolation/sandboxing. Do not interpret proposal approval as permission to run arbitrary JavaScript or shell commands.


### Proposal review provenance and validation hardening — 2026-12-08

- Owner review decisions persist the authenticated House owner subject alongside the decision timestamp and review note. Older proposal records remain readable with a null reviewer until reviewed.
- Per-proposal review operations are serialized so concurrent owner requests cannot race an approval and rejection into inconsistent in-memory/on-disk state.
- Proposal input and persisted records reject unknown top-level fields (including attempted source/code fields). Parameter metadata accepts only bounded JSON values (finite numbers, plain objects/arrays, bounded nesting and node count) and retains the 32 KB serialized-size limit. This is still descriptive metadata, not an executable schema or implementation.
- The HTTP review route passes the authenticated House principal into the registry; the registry refuses a review without a non-empty owner identity. Approval still does not install or enable code.


## Bounded resident workspace tools — 2026-12-09

Implemented the first practical project-inspection capability set:

- house_workspace_list: list a directory beneath the configured workspace root.
- house_workspace_read: read a bounded UTF-8 text file.
- house_workspace_search: search text within a bounded workspace scan.
- The workspace root is HOUSE_WORKSPACE_ROOT, falling back to the House repository root. It is one root per House server instance.
- These capabilities are read-only and require an explicit owner grant for each resident. New workspace grants default disabled and remain revocable through the existing durable capability controls; every call rechecks the grant at execution time.
- Paths are relative only. Absolute paths, parent traversal, hidden paths, symlinks, common dependency/build directories, likely credential/key files, and database files are excluded.
- Reads are limited to 128 KiB. Directory listings scan at most 2,000 entries. Search is limited to 500 directories, 1,500 files, 16 MiB scanned, 512 KiB per file, and 50 matches. Search skips files larger than 512 KiB.
- File contents and search results are treated as untrusted project data. No file writes, shell execution, arbitrary filesystem access, or network access are provided.

This is the read-only foundation for project understanding. It does not yet provide code modification, command execution, test execution, or autonomous task completion. Those require separate bounded capabilities and review.

Regression coverage is added in test/workspace-tools.test.js, and the new test is included in the default npm test command. Local execution has not been performed in this environment; validate on the target machine before enabling the capabilities.

## Native runtime with existing databases

The `house-text` runtime can open an existing House database. Startup does not require an empty database, does not delete or rewrite resident records, conversations, memories, goals, tasks, or legacy Letta runtime associations, and does not attempt to translate Letta identifiers into native sessions. Residents without a `house-text` association are provisioned lazily through the normal House API when their next turn is admitted. The old Letta association remains preserved as compatibility metadata; it is not used by the native runtime. Switching runtime profiles should still be done with the House server stopped and a verified database backup available.


## Current status addendum — 2026-12-11

This addendum supersedes conflicting historical readiness statements above.

### Runtime and ownership

- The supported default runtime is House-native `house-text`. House owns resident identity, canonical conversations, lifecycle state, work queues, intentions, checkpoints, authorization, and recovery.
- Inference providers are adapters. No external agent framework owns canonical resident state or conversation/work lifecycle.
- Owner and autonomous conversations remain separate. House assembles bounded, provenance-bearing continuity for autonomous work; provider-side conversation history is not the canonical source of truth.

### Work lifecycle and recovery

- Durable work items carry leases, idempotency/attempt identity, and session provenance.
- Session limits are enforced before admitting another slice: default maximum 3 consecutive slices, 30 minutes awake, and 5 minutes rest when work remains.
- Versioned checkpoints are linked to work items and attempts. They are maintained across claim/settlement, intention changes, and session rest.
- Lifecycle state is persisted before checkpoint mirroring. Reconciliation repairs missing or stale checkpoint projections without replaying work.
- Recovery covers malformed/missing lease expiry, same-attempt lease recovery, and checkpoint attachment/reconciliation failure paths.
- Desire consideration is distinct from pursuit. Residents can explicitly consider, decline, or defer desires; resident-created intentions record pursuit, completion fulfills the linked desire, and abandonment returns it to considered. Decision history records action, source, and timestamp.
- Resident-initiated rest is an open-ended durable lifecycle choice. It preserves queued work and intentions, blocks scheduler continuation and routine dreaming, survives runtime failure/restart, and is only cleared by a genuinely new external House event. The continuation emitted by the same owner turn that requested rest is treated as an echo, not a new wake.
- Work items carry deterministic type-derived classifications. Tool results remain in the durable turn/tool journal; informational activity records do not become autonomous assignments. Pending continuations coalesce while preserving contributing source-event IDs.

### Verification

- Failure-injection tests cover authoritative lifecycle writes, checkpoint creation/update/attachment, reconciliation retry, intention mirroring, and session-rest mirroring.
- A database-backed simulated lifecycle covers owner work, desire consideration and pursuit, intention update/completion, rest, database restart, lease recovery, and checkpoint continuity.
- The project owner reported 523 local tests passing on 2026-12-11 before the current decision-semantics changes. New deterministic and database-backed tests have since been added for explicit desire decisions, rest enforcement, same-turn continuation suppression, and restart persistence; the updated full suite is awaiting a local run. GitHub Actions/CI verification was not available; do not describe prior local results as CI passing.
- Live resident/model testing is not required for these deterministic lifecycle tests and should not be substituted for them.

### Remaining work

Checkpoint lifecycle hardening is complete. The current decision-semantics implementation adds explicit desire decisions, intention/desire reconciliation, durable resident-chosen rest, scheduler enforcement, and continuation provenance. It is implemented but not yet verified by a full local test run. Remaining autonomy work includes owner-facing lifecycle UI and controls, normalized usage accounting before any inference-spend budget is enforced, and a later review of whether event classifications should affect wake priority. Historical checklist items above should be interpreted in light of this addendum and the current implementation plan.


## Current status addendum — 2026-12-26

This addendum supersedes any earlier statement that House CI is unavailable or that the backend maintenance foundations below are still only planned.

### Autonomy and recovery safeguards
- The current House implementation retains durable desire/intention decisions, resident-chosen rest, bounded sessions, source-event coalescing, work leases/checkpoints, and restart reconciliation.
- Intention continuation uses evidence-aware stagnation tracking. Rewording an action or repeating near-duplicate checkpoint evidence does not manufacture progress. A genuinely new external experience may reopen a paused intention, without overriding resident pause, resident-chosen rest, or timed session rest.
- House CI now verifies the server suite and vendored Ollama tool parser. The Steward event-review/decision PR passed the full House test suite and `go test ./tools` on 2026-12-26.
- A later deleted-Space-item restore change is still under its own CI review at the time of this addendum; do not treat it as merged until the latest PR head passes.

### Steward integration boundary
- Canonical issue transitions are delivered to the active authorized Steward as durable review work. Catch-up reads the canonical event journal and recovers missed work after appointment/grant eligibility changes.
- Review completion requires the durable role-owned checkpoint. Decision completion requires a saved evidence-linked decision for the exact current issue revision. Verification comes from subsequent canonical issue events, not resident narrative.
- The separately appointed Doctor receives only an immutable, bounded operational case packet and can return one advice response. Doctor advice is not authorization.
- The Steward has one allowlisted maintenance follow-through operation for expired disposable Personal Space scratch. Broader repair and permanent-improvement work remains constrained to separately reviewed House runbooks.

### Operational backup and source-maintenance boundaries
- A complete backup pairs the SQLite database with the entire `spaces/` tree. Manual verification/restore tooling and a verified pre-migration backup gate are implemented. No restore drill should use the live House data directory; use an isolated copy.
- The resident developer capability is available only after a private GitHub token, an explicit repository allowlist, and an explicit per-resident grant are configured. It supports branch/commit/PR/CI operations only; it exposes no shell or local process execution and cannot merge PRs.

### Remaining autonomy work
The remaining items in this area are not blockers to the current backend maintenance baseline: owner-facing lifecycle/activity presentation, normalized provider usage accounting before spend budgets, and optional later wake-priority tuning. Broader Steward improvement cycles and UI reflection are separate deferred work.
