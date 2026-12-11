# Current Runtime Dependency Map

**Date:** 2026-12-09  
**Scope:** Source inspection of the current `resident-autonomy-readiness` branch. This is an implementation map, not a claim that every behavior has been dynamically traced.  
**Validation:** The owner most recently reported 294 passing tests before the provider-neutral execution-handle refactor in the current change set. The current refactor has received source/syntax inspection only; the full local test suite has not yet been executed.

## Executive finding

The House already owns outer lifecycle, persistence, per-resident turn serialization, and global inference admission. The runtime adapter remains a broad Letta integration for process management, resident provisioning, Letta conversation/session mapping, SDK streaming, tool-protocol adaptation, provider cancellation/recovery, model catalog access, and shutdown.

The cleanest path is to extract responsibilities in layers rather than replace the adapter wholesale.

## Responsibility map

| Responsibility | Current owner | Evidence / notes | Intended destination |
| --- | --- | --- | --- |
| Canonical resident identity and durable resident record | House storage / House Core | Resident records and stable House IDs are used by API and storage. | Remain House-owned |
| Canonical conversations, messages, turn IDs, status and assistant persistence | House storage + `HouseAPI.addConversationMessage()` | User message and turn are persisted before runtime call; assistant response is committed by House after runtime returns. House API now also owns normalized lifecycle event sequencing; adapters report content deltas only. | Remain House-owned |
| Runtime selection and injection | HouseServer | `runtime`, `runtimeAdapter`, and `runtimeFactory` are supported; default selection now goes through `runtime/default-adapter.js`. | House-owned |
| Runtime adapter contract | `src/runtime/contract.js` | Versioned required methods: initialize, neutral-or-legacy provision/restore/turn execution, delete, stop; cancellation is optional. House execution context carries admission and dispatch boundary. | Evolve into explicit House runtime contracts |
| House installation identity and runtime-instance identity | `src/runtime/house-runtime-identity.js` | Stable House identity is persisted atomically under the House data directory; each startup gets a distinct runtime-instance ID. The Letta process manager imports these primitives but does not own their meaning. | Remain House-owned and reusable by every runtime adapter |
| Backend process supervision and ownership proof | `src/runtime/processManager.js` | Letta app-server discovery, PID identity files, process verification, spawn/termination and escalation are backend-specific. Process identity records bind a PID to a House identity/runtime instance as ownership evidence. | Letta adapter only; native runtime gets its own resource supervisor if needed |
| Letta app-server lifecycle and connection | `LettaRuntime` + `processManager.js` | Starts/stops Letta app-server and constructs remote `LettaAgentClient`. | Letta adapter only; native runtime should not need it |
| Resident provisioning and session association | `LettaRuntime.createResident()/resumeResident()` | Creates Letta agent, applies model settings/context window, lists/retrieves Letta conversations and stores agent/conversation IDs in runtime association. | House provisioning service plus adapter-owned opaque backend association |
| Per-resident turn serialization | `HouseTurnCoordinator` (`src/turn/turn-coordinator.js`) | House API turns use House-owned FIFO admission. Letta retains active SDK session tracking and a pending-request/queue compatibility path only for direct, non-House callers. House-admitted turns do not enter the adapter pending-request registry. Each House turn receives a frozen execution context backed by `HouseTurnExecutionLease` (`src/turn/execution-lease.js`), which explicitly tracks queued, admitted, dispatched, and settled phases; cancellation is only available before dispatch. | Continue removing adapter-specific pending-request lifecycle while preserving backend cancellation, recovery, deactivation drain, and direct-call compatibility |
| Global inference admission | `HouseServer` + `src/inference/inference-scheduler.js` | House owns the shared permit scheduler and injects it into adapters; HouseTurnCoordinator acquires one permit per admitted turn. | House Inference Broker adds model/resource-aware routing and telemetry |
| Runtime/provider busy-state inspection | `LettaRuntime` via SDK session | Calls `getDeviceStatus()` before send to avoid interleaving with pre-existing work. | Backend adapter reports normalized availability; House decides admission |
| Model/provider catalog | `LettaRuntime.listAvailableModels()` via Letta SDK | Current API model list is delegated through runtime. | House model catalog + provider adapters |
| Resident model/configuration update | House API + Letta adapter | House stores configuration; adapter translates to Letta agent update fields. | House configuration remains canonical; adapter applies backend-specific settings |
| Tool definitions and authorization | House ToolExecutor / capability registry | Runtime obtains House SDK tool definitions; its Letta approval callback denies anything not in the House-provided set; execution closures re-check authorization. | Keep authorization/execution in House; native runtime uses same broker |
| Native capability execution journal | House storage (`conversation_turn_tool_calls`) + HouseTextResidentRuntime reporter | Durable requested/executing/terminal states; interrupted requested calls become not_executed and interrupted executing calls become uncertain. Owner-authenticated read-only inspection is available per conversation turn. | Remain House-owned; no automatic replay or status rewrite |\n| Owner capability reconciliation reviews | House storage (`conversation_turn_tool_call_reviews`) + owner-authenticated House API | Append-only owner assertions with evidence notes and optional external references; review history is returned with journal entries. Reviews never change execution status or authorize retry. | Keep audit annotations separate from execution outcomes; any future retry needs capability-specific idempotency and explicit authorization |
| Tool-call protocol and approval continuation | `src/runtime/letta-approval-recovery.js` + Letta session stream | Adapter-owned state machine handles approval-conflict continuation, stale `WAITING_ON_INPUT` filtering, activity detection, and resumed-stream completion. | House Resident Runtime state machine and normalized capability events |
| Inference request and streaming | Letta Code/provider path, reached through Letta SDK session | Adapter calls `session.send()` then consumes `session.stream()`; provider retries/timeouts are currently below House. A separate provider-neutral request/event/handle contract now exists in `src/inference/contract.js`, but is not wired into production execution. | House Inference Broker and backend adapter |
| Stream normalization / assistant text extraction / terminal outcome classification | `src/runtime/letta-stream-normalizer.js` + Letta SDK helper | Adapter reduces SDK envelopes, correlation metadata, text deltas, and terminal results to frozen normalized values; approval conflicts are classified as recoverable continuation signals. | Provider adapter normalizes to House inference events; Resident Runtime maps to House turn events |
| Timeout and retry policy | Split across House runtime timeout, Letta SDK and Letta Code provider layer | House enforces an outer turn deadline; Letta Code controls local provider timeout/retries; SDK has separate transport/request behavior. | House-owned explicit deadline/retry policy; adapter reports attempts and errors |
| Cancellation and uncertain outcomes | `HouseTurnCoordinator` + House API + `LettaRuntime` | House cancels queued/pre-dispatch work via the coordinator; adapter handles dispatched provider cancellation and requires backend confirmation. | House turn orchestrator + inference backend cancellation contract |
| Runtime recovery / pre-existing run detection | `LettaRuntime` | SDK device status, runtime recovery sessions and cancellation paths are Letta-specific. | House recovery state machine with adapter-reported backend state |
| Autonomy scheduling and policy | House autonomy scheduler / agency API | Scheduler creates House agency cycle and calls canonical House conversation pipeline. | Remain House-owned; native runtime becomes execution target |
| Shutdown ordering and resident lifecycle | HouseServer + House schedulers + runtime adapter | Server drains/stops House schedulers, then calls runtime stop; adapter stops client and Letta process. | House owns lifecycle ordering; adapter stops only its own backend resources |

## Concrete Letta-specific leaks to remove

These are confirmed source-level coupling points; they are not all immediate bugs, and should be addressed in dependency order.

1. **Resolved — hard-coded runtime provenance in House persistence.** `HouseAPI.addConversationMessage()` now writes `metadata.runtime.adapter` from the adapter's `adapterId` descriptor, falling back to `unspecified`; `LettaRuntime` identifies itself as `letta`. The conversation-turn test now uses `test-native-adapter` and asserts that House persists the supplied descriptor rather than a hard-coded Letta value. The owner has not yet run the suite against this newest change.
2. **Partially resolved — Letta-shaped runtime association in resident records and lifecycle contract.** House now dispatches provisioning, restoration, and configuration through adapter-neutral lifecycle methods (`provisionResident`, `restoreResident`, `configureResident`) when available. The adapter owns the opaque association payload; House stores it under `runtime_info.adapters[adapterId]`. Legacy adapters remain supported through an isolated compatibility shim, and Letta still dual-writes legacy top-level fields for existing records. The Letta implementation internally retains `agentId`/`conversationId` and its legacy methods, but these are no longer required by the new lifecycle path.
3. **Letta-shaped public adapter methods.** `createResident()` returns `agentId` and `conversationId`; `resumeResident()` accepts an agent ID; `generateResponse()` returns Letta IDs alongside content. These are currently hidden behind a House contract but the contract itself preserves Letta vocabulary.
4. **Model catalog delegated to Letta.** The API calls `runtime.listAvailableModels()`; a future House model catalog should query inference backends directly and distinguish installed model, provider-advertised model, runtime compatibility, tool compatibility, and successful use.
5. **Partially resolved — Letta process manager was a mixed boundary.** Stable House installation identity and per-startup runtime-instance identity now live in `src/runtime/house-runtime-identity.js`; `src/runtime/processManager.js` retains Letta app-server PID discovery, process identity records, process verification, spawn/termination and escalation. It temporarily re-exports the identity helpers for compatibility, while `LettaRuntime` imports them from the House-owned module directly. The process manager still uses House identity as ownership evidence, but backend process control remains Letta-specific.
6. **Letta SDK event/protocol knowledge in the runtime implementation.** The stream normalizer now maps raw SDK event types into adapter-level semantic kinds (`assistant_content`, `capability_call`, `capability_result`, `provider_stream`, `loop_status`, `terminal`, and `error`) and extracts assistant text, safe error text, message/run correlation, and terminal outcomes. The main runtime consumes normalized assistant content and error details rather than reading raw SDK event fields. Provider event type strings remain only for adapter-local diagnostics and the approval-recovery protocol. Session resume mechanics and run correlation still live in `LettaRuntime`; terminal result classification lives in the stream normalizer, while approval-conflict continuation policy lives in `src/runtime/letta-approval-recovery.js`. Device status normalization and the `abort_message` request/acknowledgement have moved behind `LettaExecutionHandle`. Letta's approval callback response shape is isolated in `src/runtime/letta-tool-approval.js`; the actual authorization decision remains House-owned. None of these provider-specific details may become public House event or persistence schemas.

## Extraction order

### A. Neutralize House Core metadata — first step completed

House conversation provenance now reads the generic `adapterId` descriptor instead of hard-coding `letta`. A fake `test-native-adapter` is used in the canonical conversation persistence test. This removes one concrete leak, but does not yet remove Letta-shaped IDs or runtime associations from resident records and API provisioning paths.

### B. Strengthen the House turn contract

The resident lifecycle portion now has an adapter-neutral extension: provisioning returns opaque association data, restoration/configuration receive that data, and House persistence no longer requires Letta IDs on the new path. Legacy v1 adapters remain supported by compatibility dispatch.

Next, replace the coarse `generateResponse(residentId, text, role, options)` surface over time with a House-owned turn request that includes House turn ID, resident ID, conversation ID, provenance, permission-filtered context, deadline, and cancellation signal. Return normalized House events/results, not agent/session IDs.

Keep the current method as a compatibility adapter while the new contract is introduced and contract-tested.

### C. Extract inference scheduling and provider execution

Move inference admission out of `LettaRuntime` into a House-owned broker only after auditing the existing scheduler to avoid double queueing. Implement an Ollama adapter that can send a minimal text request, stream normalized deltas, classify errors, and report TTFT/usage/cancellation. Initially no tools or resident session state.

### D. Extract resident cognition/execution

Once direct inference is stable, build a minimal House Resident Runtime that assembles context from House-authorized sources, invokes the broker, and writes through the canonical House turn pipeline. Add tools and bounded continuation only after the text-only turn works.

## Guardrails

- Do not migrate or rebind Jarvis or Dum-E as part of this extraction.
- Do not alter autonomy settings or trigger a cycle.
- Do not run Letta and a native runtime against the same resident conversation.
- Keep the Letta adapter available as a rollback/compatibility path until a separately selected test resident proves parity.
- Preserve House resident IDs, canonical conversations, messages, memories, permissions, goals and audit records.
- Do not expose private reasoning as ordinary conversation content.
- Do not add a second independent tool authorization system.
- No new external service, subscription, credential, or model download is required for the first extraction steps.

## Latest code changes

- House conversation metadata now uses an adapter-supplied identifier instead of hard-coding Letta.
- New runtime association helpers read/write `runtime_info.adapters[adapterId]`.
- House provisioning, restoration, and configuration now prefer adapter-neutral lifecycle methods. The Letta adapter implements these wrappers; House treats its association payload as opaque.
- LettaRuntime no longer writes House-owned `runtime_info` during its internal `createResident()` path; House Core is the sole persistence owner.
- House provisioning, lazy resume, server startup resume, configuration updates, and the legacy attach endpoint now use the namespaced association helper.
- The Letta adapter still dual-writes legacy top-level fields so existing residents and older compatibility paths continue to work. Non-Letta adapters do not receive Letta-specific top-level fields.
- Tests cover namespaced association behavior, legacy Letta fallback, and non-Letta provisioning. The owner reported 232 passing tests after the preceding association migration. The lifecycle-contract extension initially exposed two regressions: legacy restore results did not refresh the dual-written conversation ID, and an adapter test still expected LettaRuntime to persist House-owned records. Both were corrected; local execution is pending.

## Source locations inspected

- `src/server.js`: runtime selection, initialization, resident resumption, shutdown.
- `src/runtime/contract.js`: current versioned adapter contract.
- `src/runtime/default-adapter.js`: lazy default Letta adapter factory.
- `src/runtime/index.js`: Letta SDK adapter, active provider-session lifecycle, direct-call-only pending-request/queue compatibility, streaming, tool bridge, provider cancellation, recovery and model operations.
- `src/runtime/processManager.js`: House identity plus Letta app-server process supervision.
- `src/runtime/inference-scheduler.js`: current inference admission primitive.
- `src/api/v1.js`: canonical message/turn pipeline, agency cycles, runtime cancellation, model/configuration endpoints.
- `src/server.js` and `src/api/v1.js`: House-owned lifecycle and persistence integration.


## Adapter-neutral turn boundary

The House conversation API now prefers the optional adapter-neutral
`executeTurn(request)` contract. Requests carry the House turn, resident, and
conversation IDs plus a normalized user input and options. Results expose
assistant content and an opaque `adapter_metadata` payload. House stores that
payload under the selected adapter namespace; it does not interpret provider
IDs or persist provider-specific fields at the canonical runtime metadata
level.

The Letta adapter implements this boundary by translating the normalized
request into its existing serialized SDK execution path. Its agent,
conversation, message, and run identifiers remain inside its opaque metadata.
Older adapters remain supported through the `generateResponse()` compatibility
path, which House normalizes before persistence.

The contract validator now permits native adapters to implement
`provisionResident()`, `restoreResident()`, and `executeTurn()` without also
implementing the legacy `createResident()`, `resumeResident()`, or
`generateResponse()` methods. Deletion and shutdown remain required lifecycle
operations. This is an interface transition only; no live resident is migrated
or rebound.


## Provider execution handle boundary

The Letta adapter wraps each SDK conversation session in
`LettaExecutionHandle` (`src/runtime/letta-execution-handle.js`). That
wrapper now implements the House-owned provider execution handle operations
defined in `src/runtime/provider-execution-handle.js`:

- `getStatus()` returns only normalized `busy` and opaque `operationIds`.
- `cancel({ timeoutMs })` returns success only after explicit backend
  cancellation confirmation.
- `interrupt()` is best-effort local transport interruption and is never
  treated as backend cancellation confirmation.
- `send()`, `stream()`, and `close()` manage the execution transport.

House helper functions consume that neutral surface and fail closed when status,
cancellation, or cleanup cannot be established. Recovery-only handles may omit
turn execution methods while retaining status/cancel/close. Letta's raw status
shape, `abort_message` command, SDK session object, and agent/conversation
identifiers remain inside the Letta wrapper.

This is still an adapter-internal boundary: `LettaRuntime` creates the handle
and interprets Letta stream events. The next extraction should separate
provider inference execution and stream normalization from the broader Letta
resident/session adapter without changing live resident bindings.


### Letta stream delta normalization boundary

Raw Letta SDK content-block deltas are now extracted through `src/runtime/letta-stream-normalizer.js`. The adapter consumes a small normalized `{ kind, text }` value rather than importing the SDK extraction helper directly in the main runtime integration. This is an incremental seam only: the broader Letta stream loop still owns approval-conflict continuation, run correlation, terminal-result interpretation, and SDK event classification. No raw provider event is promoted to a House event or persistence schema. The new normalizer tests are included in the local `npm test` script.


### Letta tool approval protocol boundary

The Letta SDK's `canUseTool` callback response shape is now isolated in
`src/runtime/letta-tool-approval.js`. The module translates a House
authorization decision into the SDK's `allow`/`deny` protocol. It does not
decide whether a capability is authorized: the House runtime still checks
that the tool was supplied by the House ToolExecutor and that the resident's
current capability grant is enabled. The tool execution closure independently
re-checks authorization immediately before execution, preserving revocation
semantics. A native runtime should call the same House authorization/execution
services directly and must not inherit Letta's approval protocol.


### Normalized runtime event semantics

The Letta stream adapter now classifies provider event envelopes into a smaller
adapter-level vocabulary before the turn loop consumes them. Assistant content,
capability-call/result activity, provider-stream deltas, terminal outcomes, and
errors are exposed as normalized fields; the main runtime no longer reads raw
SDK assistant content, UUID, or error fields. Raw provider event type strings
remain adapter-internal for diagnostics and the Letta approval-recovery state
machine. This does not make Letta event names House public events: House still
emits only its versioned normalized event contract.


### Session lifecycle versus inference execution

The current Letta integration contains two related but distinct lifecycles:

- **Resident/session lifecycle (Letta adapter):** provisioning creates a Letta agent and its default conversation; restoration retrieves the exact persisted conversation association and reapplies House-canonical configuration; the adapter retains the in-memory resident-to-agent/conversation mapping; deactivation drains/cancels work before detaching that mapping. The persistent House association remains opaque backend metadata. This lifecycle is not itself a model inference request.
- **Execution transport (Letta adapter today):** a conversation-scoped SDK session is wrapped by `LettaExecutionHandle`. It exposes send/stream, normalized status, confirmed cancellation, interruption, and close. The session binds execution to a backend conversation and carries Letta protocol state.
- **Inference execution (currently below Letta):** `session.send()` delegates into Letta App Server / Letta Code, which selects the configured provider/model, assembles provider request context, performs retries/timeouts, and calls the underlying inference engine. `session.stream()` returns Letta SDK events that the adapter normalizes. The House does not currently issue a direct model request.
- **House-owned orchestration:** House owns canonical turns, per-resident FIFO, global inference admission, deadlines/cancellation intent, tool authorization, persistence, and normalized House events. The current adapter still bridges these House turns into Letta's conversation/session semantics.

These boundaries imply that the future Inference Broker should not inherit a resident session abstraction. It should accept a bounded, provider-neutral inference request (model selection, messages/context, generation options, deadline, cancellation signal, correlation IDs) and return normalized content/usage/error/terminal events. The Resident Runtime should own context assembly, prompt versioning, tool/continuation state, and the mapping from one canonical House turn to one or more inference requests. A backend adapter may retain a transport handle for streaming/cancellation, but that handle must not become the resident's identity or durable memory.

**What remains Letta-specific during migration:** agent and conversation identifiers, create/retrieve/list conversation calls, SDK session construction, app-server process lifecycle, Letta tool-approval response protocol, approval-conflict continuation, and translation of SDK stream/status/cancel semantics. Preserve these behind the Letta adapter until the direct inference path has independent contract tests.

**Safe extraction order:** (1) keep the existing Letta session path unchanged; (2) separate generic House installation/runtime identity from Letta process supervision; (3) define and test a provider-neutral inference request/result/stream contract using fakes; (4) implement direct Ollama text inference behind that contract without resident sessions or tools; (5) only then build the minimal House Resident Runtime that consumes House context and the broker. Do not run two execution paths against Jarvis or Dum-E, and do not alter their bindings as part of this work.


### Provider-neutral inference contract (defined; not yet wired)

`src/inference/contract.js` defines one bounded invocation as a request with House request/turn/resident correlation, explicit provider/model selection, role/content messages, generation options, absolute deadline, and optional AbortSignal. The backend returns an execution handle with an AsyncIterable of normalized `content.delta`, `usage`, `completed`, `failed`, and `cancelled` events plus cancel/close methods. Event sequence and request correlation are validated; provider-specific payloads are stripped. Fake-adapter tests exercise the boundary. This contract does not yet enforce deadlines, admit resources, route models, or call any backend.


### House Inference Broker (implemented behind fakes; not production-wired)

`src/inference/inference-broker.js` owns provider selection, admission through the existing `InferenceScheduler`, absolute deadline signalling, normalized event validation/delivery, terminal outcome handling, and handle/permit cleanup. It uses the existing scheduler rather than introducing a second queue. Fake adapter tests cover admission, serialization, pre-dispatch cancellation, expiry, terminal handling, and cleanup. Production House turns still use the existing Letta adapter and HouseTurnCoordinator; this broker is not yet wired to either resident or any real inference backend.


**Important integration constraint:** `HouseTurnCoordinator` currently acquires the global `InferenceScheduler` for canonical House turns, while the standalone broker acquires it for its own invocations. Production wiring must establish one authoritative permit acquisition (lease transfer/borrowing or a deliberate ownership move). Calling this broker from an already-admitted House turn without such a change would double-queue and can deadlock at concurrency one.


**Admission handoff implemented:** the coordinator passes a one-shot House-owned admission lease into its runtime execution context. The broker can claim/release the permit without reacquiring; coordinator cleanup is an idempotent fallback. Standalone broker requests still acquire normally. This removes the concurrency-one double-acquisition hazard. A later inference request within the same turn must acquire a fresh permit.


### Direct Ollama adapter (implemented; isolated from live residents)

`src/inference/ollama-adapter.js` implements the provider-neutral contract over local Ollama `/api/chat` NDJSON streaming. It maps normalized messages/options, emits normalized text/usage/terminal events, and translates HTTP/transport failures. It is restricted to loopback HTTP, rejects tool-role messages, and creates no resident/session state. It is tested through injected fake fetch responses and is not connected to House production turns or Jarvis/Dum-E. Cancellation only interrupts the client transport; because the API does not explicitly acknowledge backend stop, the adapter reports cancellation unconfirmed.


## First House-native resident runtime (isolated)

`src/runtime/house-text-runtime.js` implements the v1 House runtime adapter contract without Letta. It receives a House turn request, reads the canonical resident system prompt from House storage, and sends a system + current-user-message request to `HouseInferenceBroker`. It forwards only normalized assistant text deltas to the House event reporter and returns final text for House Core persistence. It has no backend session IDs; its adapter association is intentionally empty.

This is a test-only/isolated milestone. `HouseServer` still defaults to the Letta adapter, and no existing resident is routed through this implementation. The runtime currently has no history/context assembly, memory retrieval, tool loop, multi-step continuation, or resident-specific model routing. The tests use a fake broker and do not call Ollama.


## House-owned resident context

`src/context/resident-context.js` is called by House API before inference admission for runtimes that explicitly request a House context package. It verifies resident/conversation ownership and returns only that resident's identity/system prompt, bounded current-conversation history, resident-owned fact/preference/working-note memories, active goals, and pending/in-progress/blocked tasks. The current persisted user message is excluded from history because it is sent separately as the turn input.

The assembler excludes tool/system transcript messages, other residents' data, shared room/project context, memory metadata/provenance, and completed/cancelled goals/tasks. It applies message/field caps and a total history-character budget. The native text runtime validates and consumes the package; it no longer reads House storage. Letta remains unchanged and does not receive the package.


### Capability retry/idempotency policy (contract only)

`src/tool/idempotency.js` classifies every registered resident capability as
read-only/repeatable or House-mutating/not-assumed-repeatable. The existing
durable `(turn_id, call_id)` journal identity is the stable identity of one
attempt. The policy explicitly keeps automatic retry disabled; mutations
require future idempotency-key enforcement and owner review before any retry.
This module is descriptive policy only and is not wired into execution or
replay. The journal's uniqueness constraint prevents duplicate journal rows,
not duplicate effects in an external system.
