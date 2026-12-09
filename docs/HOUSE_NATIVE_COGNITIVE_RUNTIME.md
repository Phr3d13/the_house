# House-Native Cognitive Runtime

**Status:** Architectural direction approved. The provider-neutral inference broker, local Ollama adapter, and first isolated House-native text resident runtime now exist behind testable contracts. An opt-in real-Ollama smoke harness is available at `scripts/ollama-native-smoke.js`; it has not yet been run against the user's Ollama instance. These components are not wired into production House turns; Letta remains the default runtime.  
**Date:** 2026-12-09  
**Scope:** Gradually replace Letta's resident-orchestration role and Ollama's inference-server role with House-owned services and stable adapters. This is a migration strategy, not authorization for a wholesale rewrite.

## Executive decision

The House should own the complete resident execution lifecycle. Letta and Ollama should become optional, replaceable implementations behind House-defined contracts.

This does **not** mean writing a neural-network inference engine from scratch. The House should own inference orchestration, model/resource policy, lifecycle, telemetry, and provider selection while initially reusing established inference engines (including Ollama and llama.cpp-based implementations) through adapters.

Likewise, the House should not attempt to reproduce every Letta feature. It should implement the capabilities required by The House's resident model, with House-owned semantics and persistence.

The migration is incremental. Existing residents, House IDs, conversations, memories, permissions, and histories must remain authoritative and usable throughout.

## Why this direction

Current runtime work has exposed a recurring boundary problem:

- House owns canonical resident identity, messages, permissions, turn records, and lifecycle.
- The current Letta adapter still delegates substantial cognition/execution orchestration to Letta Code: context assembly, provider request execution, retries, session/stream behavior, and parts of tool orchestration.
- Ollama owns model process lifecycle, inference scheduling internal to its server, context allocation, and provider HTTP behavior.
- House therefore has incomplete visibility and control over important stages between accepting a turn and receiving the first assistant content.

The December 9 latency investigation is a concrete example: Ollama received five-minute /v1/chat/completions requests that ended with HTTP 500, matching Letta Code's default five-minute local-provider timeout and retry behavior. The matching timeouts are strong evidence, but request-to-House-turn correlation is still needed to prove each retry sequence. The current 65,536-token context and approximately 47k–48.5k cached-token observations are workload clues, not proof of the latency cause.

The lesson is not simply "increase the timeout." The House needs an execution path whose deadlines, retries, cancellation, context work, and telemetry are explicit and owned by House.

## Non-negotiable ownership boundaries

### House Core owns

- Stable resident identities and resident lifecycle.
- Canonical conversations, messages, turn IDs, provenance, and delivery state.
- Durable memories, goals, tasks, checkpoints, and relationships.
- Permissions, tool authorization, consent, privacy, and audit history.
- Resident autonomy policy and scheduling.
- Model and resource requests, admission policy, and fairness.
- Runtime lifecycle state and recoverability.
- Public House APIs and client-facing event semantics.

### House Resident Runtime owns

- Building the context for a particular resident turn from House-authorized sources.
- Selecting and ordering relevant memories, conversation history, goals, and task state.
- Managing prompt composition and versioning.
- Running the resident turn state machine.
- Interpreting model output, including structured tool requests.
- Asking House policy to authorize every capability invocation.
- Executing authorized House capabilities through the existing capability boundary.
- Handling tool results, continuation turns, bounded planning, and checkpoints.
- Streaming normalized House events and reporting first content, progress, cancellation, failure, and completion.
- Recording enough execution metadata for recovery and diagnosis without exposing private reasoning by default.

The runtime may keep ephemeral caches and working state. It must not become the authoritative owner of resident identity, canonical history, memories, permissions, or goals.

### House Inference Broker owns

- A House-defined model/provider catalog and capability description.
- Model availability and runtime-compatibility checks.
- Model routing requests and owner policy.
- Resource-aware admission and fair scheduling across residents.
- Model load/unload requests and backend lifecycle coordination.
- Per-request deadlines, cancellation propagation, retry policy, and backpressure.
- Standardized inference telemetry: queue wait, load time, prompt-evaluation time, time to first token, generation time, tokens per second, context usage, cancellation outcome, and provider error classification.
- A stable streaming interface independent of any one backend.

### Inference engines remain replaceable implementations

Initially, the broker should delegate to existing engines such as Ollama or a llama.cpp-based server/library. The House should not build its own tensor kernels, quantization stack, GPU runtime, or model loader as part of the first migration.

A native inference backend may eventually be justified, but only by a demonstrated requirement that cannot be met economically through existing engines.

## Target architecture

Clients (web / desktop / mobile / AR / API)
  -> House API
  -> House Core & Turn Orchestrator
       -> House policy / capability broker
       -> House memory & context services
       -> House Resident Runtime
            -> context assembly
            -> turn state machine
            -> output interpretation
            -> tool loop / checkpoints
            -> House Inference Broker
                 -> model routing
                 -> resource admission
                 -> deadlines / cancellation
                 -> telemetry
                 -> Ollama adapter
                 -> llama.cpp adapter
                 -> other future backends

Letta remains an optional runtime adapter during migration. It is not a required layer in the target architecture.

## House-owned turn coordinator

`HouseTurnCoordinator` now owns per-resident FIFO admission for House API
turns and acquires the single HouseServer-owned global inference permit.
Runtime provisioning/restoration occurs before admission so the inference
permit is not held while preparing a resident session. Once admitted, House
passes a frozen execution context backed by `HouseTurnExecutionLease`
(`src/turn/execution-lease.js`). The lease records the explicit lifecycle
`queued -> admitted -> dispatched -> settled`, exposes an abort signal,
`markDispatched()`, `cancelBeforeDispatch()`, and a read-only snapshot. The
adapter receives the context, not ownership of the lease.

Adapters must not create a second queue or acquire a second inference permit
when this context is supplied. They perform provider-specific preflight, then
call `markDispatched()` exactly once immediately before sending provider work.
The lease rejects duplicate dispatch and refuses pre-dispatch cancellation
once dispatch has occurred. Before that
boundary House can safely cancel the request by aborting the execution signal;
after it, cancellation must use the adapter's backend-confirmed cancellation
path. The Letta adapter retains its legacy queue only for direct callers that
do not come through House API.

Deactivation first prevents new turns, cancels queued/pre-dispatch House work,
then asks the adapter to cancel any dispatched SDK session and waits for the
House coordinator to become idle. This keeps admission ownership in House
while provider-specific session and backend cancellation remain inside the
adapter. The House turn ID—not the user-message ID—is now the runtime request
and cancellation correlation ID.

## Current extraction boundary: turn admission

The global inference admission scheduler now lives in the House namespace at
`src/inference/inference-scheduler.js`. Each `HouseServer` instance owns its
scheduler, passes it to the runtime adapter, closes it only after accepted
requests and runtime shutdown have drained, and creates a fresh scheduler when
that same server instance is initialized again. The Letta adapter consumes the
injected scheduler but does not close or replace it. Directly constructed
Letta adapters retain a private fallback for compatibility with existing
adapter-level tests and callers.

This remains a transitional boundary, but House now owns per-resident FIFO
serialization, queued/pre-dispatch cancellation, and global inference permit
acquisition for House API turns. House-admitted turns no longer enter the
Letta adapter's pending-request registry. The adapter retains active SDK
session tracking, backend-confirmed active cancellation, and a pending-request
plus compatibility queue only for direct callers that bypass House API. The
next extraction should make the execution lease/cancellation boundary an
explicit provider-neutral adapter contract, then decide whether the direct-call
compatibility queue can be retired. Preserve FIFO fairness, deactivation
draining, shutdown recovery, and uncertain-outcome protection.

## Stable House contracts

The existing src/runtime/contract.js now accepts adapter-neutral lifecycle methods (provisionResident, restoreResident) and an adapter-neutral executeTurn(request) method. Legacy createResident, resumeResident, and generateResponse remain supported as compatibility fallbacks. House Core prefers the neutral turn method and persists only normalized content plus opaque adapter metadata; provider-specific identifiers are no longer top-level canonical runtime metadata. The first normalized event envelope is now defined in `src/runtime/events.js`. The House API now creates the normalized event emitter and owns canonical `turn.started`, `turn.completed`, `turn.failed`, and confirmed `turn.cancelled` events. The Letta adapter receives a House-supplied progress reporter and may report normalized assistant-content deltas only; direct adapter use retains a compatibility lifecycle-event path. Event provenance distinguishes House-owned lifecycle events from adapter-reported progress. Raw provider events and private reasoning/tool payloads are not forwarded. House now owns in-process event fan-out and an owner-authenticated SSE endpoint (`GET /api/v1/events`). The transport is transient and not yet wired into the browser client; replay, per-resident authorization, and durable delivery remain future work.

### Resident runtime contract (direction)

The House runtime boundary should ultimately express House concepts:

- initialize() / stop()
- provisionResident(residentSnapshot)
- resumeResident(residentId, runtimeAssociation)
- executeTurn(turnRequest, eventSink, abortSignal)
- cancelTurn(residentId, houseTurnId)
- Optional capability discovery and runtime health inspection.

A turn request should reference House-owned identifiers and provide a permission-filtered context package. The runtime should emit typed, versioned events such as:

- turn.accepted
- context.preparing / context.ready
- model.queued / model.loading / model.ready
- inference.started
- assistant.reasoning.delta (private and access-controlled; not automatically persisted or shown)
- assistant.content.delta
- capability.requested / capability.authorized / capability.denied
- capability.started / capability.completed / capability.failed
- checkpoint.created
- turn.completed / turn.failed / turn.cancelled

Events need stable House IDs, sequence numbers, timestamps, provenance, and schema versions. Clients consume House events, never raw Letta or provider protocol events.

### Inference contract (direction)

The inference boundary should express:

- A request with model handle, messages/context, generation settings, output constraints, and deadline.
- An async stream of normalized text/reasoning/tool-call deltas and lifecycle/usage events.
- Explicit final result and classified error.
- An abort signal whose completion semantics state whether cancellation was confirmed or outcome remains uncertain.
- Provider/model capability metadata and context limits.
- Usage and timing measurements, including time to first token.

The broker, not an individual provider adapter, owns scheduling and policy. An adapter translates the House request to the selected engine's protocol and translates responses back.

## Design principles

1. **House semantics first.** No Letta IDs, SDK classes, message shapes, run IDs, or provider-specific errors cross public House boundaries.
2. **One canonical turn.** A House turn has one durable identity even if it contains several inference calls, tool calls, retries, or model switches.
3. **One active execution owner per resident turn.** Never run Letta and a native runtime simultaneously against the same resident conversation as a migration shortcut.
4. **No hidden retries.** Every retry is visible in House telemetry, bounded by a House policy, and safe against duplicate side effects.
5. **Cancellation is a contract.** Distinguish cancellation requested, backend cancellation confirmed, and outcome uncertain. Never mark a turn cancelled merely because a local promise stopped waiting.
6. **Streaming is first-class.** First assistant content must reach House as soon as it is available; buffering and batching must be explicit.
7. **Memory is not the context window.** House memory is durable and queryable; context is a temporary, budgeted selection for one inference request.
8. **Model-independent identity.** Changing a model, inference engine, or runtime must not recreate a resident.
9. **Capability mediation remains House-owned.** Models may request actions; they do not grant themselves permissions or execute arbitrary host operations.
10. **Resource-aware by design.** The initial target includes modest local hardware. Model size, context, KV-cache cost, CPU/GPU allocation, and concurrency are explicit admission inputs.
11. **Privacy by default.** Internal reasoning, private memory, and cross-resident data are not exposed just because a runtime can access them.
12. **Recoverable execution.** Durable turn state and checkpoints allow restart/recovery without assuming a provider session is authoritative.

## Migration strategy

### Phase 0 — Establish the baseline (now)

- Preserve the current Letta adapter as the known-good compatibility path.
- Document all current House-owned versus Letta-owned responsibilities and data flows.
- Keep improving latency and failure telemetry; correlate House turn IDs, runtime run IDs, and Ollama request intervals where available.
- Inventory hidden dependencies on Letta SDK types, sessions, app-server process management, tool protocol, and transcript events.
- Add architecture tests that prevent Letta-specific types from leaking beyond the adapter boundary.
- Do not change live resident settings or interrupt resident sessions during this phase.

**Exit criteria:** The current behavior and dependency boundary are documented well enough to identify what a replacement must implement.

### Phase 1 — Strengthen the House runtime boundary

- Refine the adapter contract around House turn requests and normalized events. (In progress: neutral lifecycle and executeTurn entry points coexist with legacy fallbacks; a versioned event envelope and Letta content-delta bridge are implemented.)
- Move turn lifecycle semantics, event sequencing, and timeout/retry policy into House-owned orchestration.
- Keep the Letta adapter translating its protocol into the House contract.
- Keep canonical persistence and capability authorization in House.
- Add contract tests that every runtime adapter must pass.

**Exit criteria:** House Core can run and observe a turn without depending on Letta-specific event types or lifecycle semantics.

### Phase 2 — House Inference Broker with existing engines

- Introduce a provider-neutral inference interface and catalog.
- Implement an Ollama adapter first, because it is the current local backend.
- Add backend health, model discovery, capability validation, resource observations, and explicit request deadlines.
- Implement House-owned queueing and fairness, initially retaining conservative concurrency.
- Normalize stream deltas, usage, errors, cancellation, and timing.
- Add a second adapter only when it proves the interface is genuinely provider-neutral.

**Exit criteria:** A House-managed inference request can be executed, streamed, cancelled, and diagnosed without Letta Code making the provider call.

An isolated manual smoke harness now exercises the assembled House context through `HouseTextResidentRuntime`, `HouseInferenceBroker`, and the real local Ollama `/api/chat` endpoint. See `docs/OLLAMA_NATIVE_SMOKE_TEST.md`. It uses only disposable in-memory data, refuses to run while `/api/ps` reports loaded models, and does not touch the House server or existing residents. A successful run is the next real-provider proof, not production migration.

### Phase 3 — Minimal House Resident Runtime

Start with a deliberately narrow, text-only resident turn:

1. Load the House resident snapshot and permission-filtered conversation context.
2. Construct a versioned prompt/context package.
3. Send one inference request through the House Inference Broker.
4. Stream assistant content into the existing House conversation pipeline.
5. Persist completion/failure and telemetry.
6. Support bounded timeout and confirmed cancellation.

No tools, autonomous multi-step planning, model switching, or resident-to-resident collaboration in the first proof. Those remain on existing House-owned services and are integrated in later increments.

**Exit criteria:** A test resident can complete a basic turn end-to-end using the House runtime and House inference broker, with no Letta process or session involved.

### Phase 4 — Capability and multi-step execution

- Add structured tool-call parsing and validation.
- Route all proposed tool calls through House authorization and the existing capability executor.
- Add explicit continuation turns, action budgets, checkpoints, and idempotency.
- Add structured planning and task updates.
- Reuse the existing House capability registry; do not create a parallel tool permission system.

**Exit criteria:** A resident can complete a bounded tool-assisted task while all side effects remain House-authorized and auditable.

### Native capability execution journal

The native text runtime records each capability request in House storage before
execution, then records the execution boundary and its terminal outcome. On
startup recovery, a request that never crossed into execution becomes
`not_executed`; a call that was marked `executing` without a durable terminal
result becomes `uncertain`. House never automatically replays either state.
This is an at-most-once attempt boundary, not an exactly-once guarantee for
external side effects.

The endpoint also supplies a read-only `reconciliation` assessment for each
record. It distinguishes a request that never crossed the execution boundary,
a recorded success, a reported failure, and an unknown outcome. In particular,
`uncertain` means execution began but the terminal result was not durably
recorded; it does not prove either success or failure. Reported failure can
also require inspection because an external operation may have partially
completed.

These assessments are guidance, not automated decisions. The response always
sets `automatic_retry: false` and `automatic_resolution: false`. The initial
owner workflow is deliberately read-only: inspect the record and, when needed,
verify the state in the affected external system. It provides no retry,
acknowledgement, or manual status-edit operation.

The owner-authenticated, read-only endpoint
`GET /api/v1/conversations/{conversation_id}/turns/{turn_id}/tool-calls`
exposes the journal for inspection. It verifies that the turn belongs to the
requested conversation and returns the recorded capability, arguments, status,
result, and timestamps. It does not retry, reconcile, or mutate a call. An
`uncertain` result requires deliberate owner investigation before any manual
follow-up; the endpoint is an audit surface, not a recovery action.

### Phase 5 — Context, memory, and autonomy integration

- Add House-owned context assembly, retrieval, summarization, token budgeting, and context compaction.
- Keep durable memories separate from transient model context.
- Integrate existing autonomy scheduler with the native turn lifecycle.
- Add recovery/reconciliation for interrupted turns and checkpoints.
- Integrate resident-selectable model routing and the Capability Augmentation Framework only after their policy and service contracts are ready.

**Exit criteria:** A native-runtime resident can participate in bounded autonomy cycles and recover from interruption without relying on Letta's session state.

### Phase 6 — Gradual resident migration

- Migrate one explicitly selected test resident first; do not silently migrate all residents.
- Preserve the Letta adapter as rollback path until the native runtime has passed behavioral, persistence, cancellation, privacy, and resource tests.
- Keep each resident attached to exactly one active runtime for a given conversation/turn.
- Verify identity, conversation history, memory, goals, tool permissions, and audit continuity before changing another resident.
- Retire Letta only when no required House capability depends on it and rollback is no longer needed.

## What we should build first

The first implementation task should **not** be a custom model server or a full agent framework.

It should be a dependency map and contract-test suite around the current LettaRuntime adapter:

1. Trace each public runtime method to House and Letta responsibilities.
2. Identify every Letta-specific type/protocol crossing the adapter.
3. Define the smallest House-native inference request/event contract.
4. Add tests proving House Core only sees House-owned data types and events.
5. Keep current behavior unchanged while creating this seam.

**First seam started:** HouseServer now obtains its default runtime through a House-owned lazy adapter factory. The server module no longer imports LettaRuntime or the Letta SDK implementation directly; the SDK implementation is loaded only when the default adapter is actually selected. A source-boundary regression test was added to the test suite. The owner subsequently reported that the full local test suite passes. This is user-reported validation, not an independently executed test run. At the time of that extraction this was a dependency-isolation step; the separate isolated native text runtime is documented below.

The initial source dependency map is documented in [Current Runtime Dependency Map](RUNTIME_DEPENDENCY_MAP.md). The first cleanup is complete: House conversation metadata now uses an adapter-supplied identifier instead of hard-coding Letta. Runtime associations now have a House-owned adapter namespace, with temporary Letta dual-write compatibility for existing residents. Provisioning, restoration, and configuration also have adapter-neutral lifecycle methods that exchange opaque association data; legacy adapters use a compatibility shim. The next substantial boundary is the House turn-execution contract, which still reflects the current Letta-shaped generateResponse method. Expand contract tests beyond import boundaries to cover House-owned turn requests, normalized events, timeout/retry provenance, and cancellation outcomes.

Once this boundary is real, we can implement the Ollama adapter and a minimal direct-inference proof without destabilizing the residents.

## Explicit non-goals for the first migration

- Writing a neural-network inference engine from scratch.
- Replacing or retraining model weights.
- Rewriting the House database or public APIs.
- Migrating all residents at once.
- Replacing the capability authorization system.
- Giving residents direct shell or host access.
- Making autonomy continuously active or unbounded.
- Treating internal reasoning traces as public conversation content.
- Optimizing for multi-node clusters before single-machine lifecycle and resource behavior are reliable.

## Decision record

The House is moving from "Letta is the runtime and Ollama is the model server behind it" toward "House owns resident execution and inference orchestration; Letta and Ollama are optional backends."

This direction supersedes earlier planning documents that describe Letta as the intended long-term runtime foundation. Existing Letta integration remains supported during the migration. No immediate runtime replacement or live resident migration is implied by this decision.


### House event distribution boundary

`src/events/house-event-bus.js` provides a server-owned in-process event bus. House Server owns the bus and injects it into HouseAPI; the conversation pipeline supplies its publish function as the adapter's optional `event_sink`. The bus accepts only normalized House runtime event envelopes, fans them out to current subscribers, and isolates subscriber failures so an observer cannot fail a resident turn.

This is deliberately not yet a client transport or durable event log. Server-sent events/WebSocket delivery, authorization-scoped subscriptions, replay/resume, backpressure, and cross-process delivery remain separate work. Runtime events are transient progress signals; canonical messages and turn status remain in House storage.


### Initial client event transport

The owner-authenticated `GET /api/v1/events` endpoint now exposes normalized runtime events as Server-Sent Events. It uses the House event bus, sends event IDs and event types, and emits periodic keep-alive comments. Each connection has a bounded queue; if a client cannot keep up, House closes that stream rather than blocking resident execution or silently dropping an unbounded backlog. Clients must reconnect and refresh canonical conversation state after disconnect. Streams are closed during orderly server shutdown.

This first transport is owner-only because the current public HTTP principal model is owner-only. It does not yet provide per-resident authorization, durable event replay, `Last-Event-ID` recovery, or browser-client integration. Do not treat connection or event delivery as durable message delivery/read receipts.


### Browser event-stream integration

The House browser client now opens the owner-authenticated SSE stream and uses normalized events to update activity: `turn.started` displays the generic thinking state; `assistant.content.delta` changes it to forming a response only after actual assistant content; terminal events trigger prompt canonical conversation-state reconciliation. The client retains a 15-second read-only state refresh as a recovery fallback rather than polling every 1.5 seconds. Response activity is retained across fallback refreshes until a terminal event arrives. The browser does not render raw provider events or treat event delivery as canonical message persistence.


The browser now also renders `assistant.content.delta` events as a transient assistant message using `textContent` (never HTML interpretation). Deltas are grouped by House turn ID and sequence-deduplicated. When the matching canonical assistant message appears in a House conversation snapshot, the transient bubble is removed; completed turns receive a bounded reconciliation window because the adapter's terminal event precedes canonical message persistence. Failed or cancelled turns discard uncommitted partial bubbles. The transient UI is never treated as stored conversation history.


### House status boundaries and reconciliation

The browser keeps distinct status domains separate:

- **Resident lifecycle** (`active` / `deactivated`) determines whether the resident may receive new turns. It is not online presence, live activity, autonomy, or runtime health. The sidebar labels this as lifecycle/participation state and refreshes it independently.
- **Conversation turn lifecycle** (`pending`, `running`, `completed`, `failed`, `cancelled`, `interrupted`) is House-owned and canonical. Pending and running turns both appear as active work; pending turns can be cancelled safely before runtime dispatch.
- **Resident activity** (thinking / forming a response) is presentation derived from normalized runtime events and reconciled against canonical House turn snapshots. Lost SSE terminal events cannot leave a stale activity indicator indefinitely.
- **Runtime recovery** (`busy`, `unknown`, `cancelling`, or none) describes a pre-existing backend operation that is not represented by a normal active House turn. A cancellation already in progress is shown as such and cannot be triggered a second time.
- **Autonomy configuration and cycle outcomes** remain separate from both lifecycle and activity.
- **Presence and availability** (Available, Busy, Do Not Disturb, Invisible) are a separate planned system and are not yet represented by the current lifecycle/activity indicators.

SSE reconnects do not replay the in-memory event stream. The browser therefore discards incomplete transient text on reconnect and reconciles activity and turn controls from House snapshots rather than appending potentially incomplete deltas.

The owner UI distinguishes an unresolved running turn (runtime outcome/cancellation not confirmed) from a normally cancellable active turn; it does not present an unsafe Stop action for an unresolved turn. The resident composer is disabled for deactivated residents, while their existing conversations remain viewable. The lifecycle sidebar label is refreshed independently of live activity.


### Provider execution handle extraction

The Letta adapter wraps each SDK session in `LettaExecutionHandle`, which
implements the House-owned provider execution handle contract in
`src/runtime/provider-execution-handle.js`. Its neutral operations are:

- `getStatus()`: normalized `busy` state and opaque operation identifiers.
- `cancel({ timeoutMs })`: true only when the backend explicitly confirms
  cancellation.
- `interrupt()`: best-effort local transport interruption, never proof that
  backend work stopped.
- `send()` / `stream()`: turn execution.
- `close()`: awaited transport cleanup.

House runtime lifecycle code consumes these neutral operations rather than
Letta's `getDeviceStatus()`, `abort_message`, or raw SDK session shape.
Provider status payloads are not returned through the House boundary.
Recovery-only handles are valid and may omit `send()` and `stream()` while
still supporting status inspection, confirmed cancellation, and cleanup.

The Letta-specific wrapper still owns translation to/from the SDK protocol,
including session identifiers and run IDs. This is not yet a standalone
provider adapter: `LettaRuntime` still owns app-server/session creation and
interprets Letta stream events. The next step is to separate inference request
execution and stream normalization behind a backend adapter, leaving resident
provisioning/session management as a replaceable integration layer.


### Letta stream delta normalization boundary

Raw Letta SDK content-block deltas and stream envelopes are normalized through `src/runtime/letta-stream-normalizer.js`. The adapter exposes frozen classification metadata, opaque run/message correlation, normalized text deltas, and a provider-neutral terminal outcome (`completed`, `failed`, or `approval_recovery`). Provider result fields and raw event payloads no longer need to be interpreted by the main runtime for terminal handling. Approval-conflict continuation policy now lives in `src/runtime/letta-approval-recovery.js` as a small adapter-owned state machine. It preserves the existing stale-idle filtering, activity-based completion, and resumed-stream-end behavior. The main runtime still drives stream iteration and House turn lifecycle; deeper extraction should wait until this seam is locally validated. No raw provider event is promoted to a House event or persistence schema. Focused normalizer tests are included in the local `npm test` script.


The Letta SDK approval callback protocol is now isolated in `src/runtime/letta-tool-approval.js`. This module only maps House authorization decisions to Letta's allow/deny response shape. Capability discovery, owner-grant checks, and execution-time revocation checks remain House-owned; the native runtime must use those same House services without reproducing the Letta callback protocol.


### Normalized Letta event semantics

The Letta stream normalizer now translates provider envelopes into adapter-level
semantic kinds and extracts assistant content and safe error details. The
runtime turn loop consumes those normalized fields instead of reading raw SDK
assistant content, message UUIDs, or error payload fields. Provider event names
remain confined to adapter-local diagnostics and the Letta approval-recovery
protocol. House event publication remains governed by the separate versioned
House event contract; provider event names are never exposed as House events.


### Session lifecycle is not inference lifecycle

A resident's durable identity and House conversation are not equivalent to a provider conversation/session. In the current adapter, Letta agent/conversation provisioning and restoration are backend session lifecycle operations; `LettaExecutionHandle` is a conversation-scoped transport for send/stream/status/cancel/close; actual model inference is delegated farther down through Letta App Server and Letta Code. The future House Inference Broker must remain session-agnostic: it executes bounded inference requests and reports normalized stream/results. The House Resident Runtime owns context assembly and maps a canonical House turn to inference requests and capability continuations. Letta agent IDs, conversation IDs, session construction, app-server process control, approval protocol, and approval-conflict continuation remain adapter-specific until a separately tested replacement exists.

The House installation identity and per-startup runtime-instance identity have now been separated into `src/runtime/house-runtime-identity.js`; `src/runtime/processManager.js` retains Letta-specific process supervision and re-exports the identity helpers temporarily for compatibility. This is a small infrastructure boundary cleanup, not a change to resident sessions or inference behavior.


### Provider-neutral inference contract

The first standalone inference seam is defined in `src/inference/contract.js`. One request represents one bounded model invocation and carries House correlation IDs, explicit provider/model selection, normalized role/content messages, optional bounded function definitions and linked assistant/tool-result history, generation options, an absolute deadline, and an in-process cancellation signal. It does not carry a resident session, provider session ID, provider-native tool protocol, or durable memory.

Backend adapters implement `startInference(request)` and return an execution handle with an asynchronous normalized event stream plus `cancel()` and `close()`. The stream vocabulary is limited to `content.delta`, `usage`, `completed`, `failed`, and `cancelled`; sequence and request correlation are validated. Provider payloads are discarded at the boundary. Cancellation events distinguish interruption from confirmed backend cancellation.

This contract is now consumed by the House Inference Broker and the direct local Ollama adapter. Neither is wired into production turns.


### House Inference Broker (fake-backed first implementation)

`src/inference/inference-broker.js` adds a provider-neutral broker that selects a registered adapter, obtains a permit from the existing `InferenceScheduler`, passes a broker-owned cancellation signal to the adapter, enforces the request's absolute deadline, validates contiguous normalized events and terminal outcomes, forwards events to the caller, and closes the execution handle/releases the permit in `finally`. It does not assemble resident context, own sessions, or authorize tools.

The broker remains isolated from production turns. Its tests exercise scheduler admission/serialization, pre-dispatch cancellation and expired deadlines, normalized event forwarding, terminal/failure handling, and cleanup. Dispatched cancellation is accepted only after explicit adapter confirmation; an unconfirmed cancellation is surfaced as uncertain rather than reported as stopped.


**Admission integration:** HouseTurnCoordinator remains the sole scheduler admission authority for canonical House turns and transfers a one-shot House-owned admission lease to the runtime operation. The broker claims/releases that permit instead of acquiring a second one. Standalone broker calls still acquire the scheduler themselves. Tests cover lease ownership, one-shot claims, and idempotent coordinator fallback release.


### Coordinator-to-broker admission lease handoff

`HouseTurnCoordinator` remains the sole scheduler admission authority for canonical House turns. It now passes a House-owned, one-shot `inferenceAdmission` lease to the runtime operation. `HouseInferenceBroker.execute()` may claim that lease and release the already-held scheduler permit; the coordinator retains an idempotent fallback release for legacy adapters or paths that do not invoke the broker. Standalone broker calls still acquire the scheduler normally. This prevents nested acquisition/deadlock while preserving resident FIFO and a single global inference limit. The lease is single-use; subsequent inference calls in the same turn must acquire their own permit rather than reuse the transferred one.


### Direct local Ollama inference adapter (text and tool-call normalization)

`src/inference/ollama-adapter.js` implements the provider-neutral adapter contract over Ollama's local `POST /api/chat` streaming NDJSON endpoint. It maps House generation options, bounded function definitions, and normalized assistant/tool-result continuation messages to Ollama; converts content chunks, function calls, and token counts into normalized events; and turns HTTP/transport errors into normalized failures. It rejects remote endpoints. Function-call output is data only; House Core performs all capability authorization and execution. It creates no Ollama/Letta resident sessions and is not wired into production turns. The isolated House-native text runtime can call this adapter through the broker in a test or explicitly constructed runtime, but the default HouseServer path remains Letta.

Cancellation is deliberately conservative: aborting the HTTP stream interrupts the client transport, but Ollama's response protocol provides no explicit backend cancellation acknowledgement. The adapter therefore returns `false` from `cancel()`; the broker reports cancellation as unconfirmed rather than claiming the model stopped. A future backend-specific confirmation mechanism would need independent evidence and tests before changing this behavior.


## First isolated House-native text runtime

`src/runtime/house-text-runtime.js` is the first deliberately small implementation of the House runtime contract. It accepts one House turn containing one user text input, reads a bounded House-assembled resident context package, and sends the prompt/history through `HouseInferenceBroker`. It emits normalized assistant text deltas through the House event reporter and returns the assembled text for House Core to persist.

At its initial implementation this runtime had no tools or House context. Those gaps have since been addressed in bounded steps: House now assembles resident-scoped conversation/memory/goal/task context, and the first read-only capability (`house_datetime`) is mediated by House Core with one bounded model continuation after execution. This remains an isolated implementation, not a production runtime selection. It is not wired into `HouseServer`'s default factory, and it does not alter Jarvis or Dum-E. It still has no provider session, Letta dependency, general multi-tool loop, or autonomous work lifecycle.

The runtime's provisioning/restoration methods create only an ephemeral resident-ready marker; its persisted adapter association is empty because there is no backend session identifier to persist. House remains the source of resident identity and system prompt. Unconfirmed post-dispatch cancellation is translated into the House uncertain-outcome signal rather than being marked as a confirmed cancellation.

The initial implementation's direct-runtime, real-Ollama, context, and canonical-API integration tests are now part of the local test suite. Current native capability coverage is documented in the section below. owner execution of the local test suite. The tests use a fake broker; they do not contact Ollama or exercise a live resident.


## House-owned resident context assembly

`src/context/resident-context.js` builds a versioned, bounded context package in House Core before inference admission. The API supplies the resident ID, conversation ID, and current persisted user-message ID. The assembler verifies that the conversation belongs to that resident and then includes:

- The resident's canonical name and system prompt.
- The current conversation's summary and a bounded window of up to 24 prior user/assistant messages (the current turn's user message is supplied separately).
- Up to 12 resident-owned fact, preference, and working-note memories.
- Up to 8 active resident-owned goals.
- Up to 12 resident-owned pending, in-progress, or blocked tasks.

The package uses character limits per message/field and a total history-character budget. It excludes tool/system transcript messages, completed/cancelled goals and tasks, conversation-entry memories, memory metadata/provenance, other residents' records, and shared project/room context. Shared visibility is intentionally not guessed while the broader resident privacy model remains unsettled.

Only runtimes explicitly declaring `requiresHouseContext = true` receive this package. The native text runtime consumes it and no longer queries House storage directly. Letta's current request path is unchanged and does not receive this context envelope. The native runtime turns the structured resident-owned context into a clearly labeled background system message, then appends prior conversation messages and the current user message in order.

The context builder and API handoff have focused tests. Validation is pending the owner's local test run; no live Ollama request or resident turn has been made.

### Native runtime through the canonical House conversation API

`test/house-native-api-integration.test.js` exercises the first native runtime
through the same House API path used by a normal conversation turn. It uses a
disposable SQLite database and a deterministic fake inference adapter; it does
not contact Ollama, start Letta, or attach to a live resident.

The test provisions a disposable House resident, sends two separate user turns
through `HouseAPI`, `HouseTurnCoordinator`, `HouseTextResidentRuntime`, and
`HouseInferenceBroker`, and verifies:

- House persists both user and assistant messages and records each turn as
  completed.
- The second inference request receives the first exchange from House-owned
  conversation history, demonstrating continuity across separate inference
  invocations without a provider conversation/session.
- Canonical House lifecycle events are emitted for both turns.
- The House inference permit and per-resident turn admission are released after
  completion.

This closes an important test gap between the earlier direct-runtime smoke
tests and the canonical conversation pipeline. It remains a fake-provider
integration test: the separate Ollama smoke tests establish real local model
inference, while this test establishes API orchestration and persistence.
Neither test selects the native runtime for production or migrates Jarvis or
Dum-E. The next migration step still requires explicit runtime selection for a
disposable test resident and a rollback path before any existing resident is
considered.

### First House-native capability execution

The native inference contract now includes a provider-neutral `tool.call` event
and bounded function definitions. The Ollama adapter translates Ollama function
calls into that event; it does not execute them.

The first native capability slice is deliberately narrow:

- The native runtime offers only `house_datetime`, and only when House reports
  that capability enabled for the resident.
- House API mediates the call through the existing `ToolExecutor` and creates
  the trusted resident principal from the canonical House resident ID.
- `ToolExecutor.executeResidentCapability()` performs the existing resident
  authorization and rechecks the persisted capability control immediately
  before execution. Revocation after inference dispatch therefore denies the
  call.
- The capability is read-only and takes no arguments. The runtime permits at
  most one capability call per turn and rejects unknown names, arguments, and
  multiple calls before executing any of them.
- The runtime appends the assistant function-call record and a linked
  House tool-result message to the in-memory inference history, then makes one
  second inference request so the model can formulate its final response.
- The continuation receives no tool definitions. Any additional tool-call
  event is rejected; the current per-turn limit remains one capability call
  and two inference invocations.
- Both inference invocations use the House broker and scheduler. The first
  consumes the coordinator's one-shot admission lease; the continuation
  obtains a fresh scheduler permit after the first invocation releases its.
- The absolute turn deadline and cancellation signal are carried into the
  continuation. The capability itself remains read-only, takes no arguments,
  and is authorized/revocation-checked by House at execution time.
- This is a bounded single-capability continuation, not a general multi-tool
  loop. Mutating capabilities, repeated calls, autonomous work, production
  runtime selection, and resident migration remain out of scope.

Tests cover provider-neutral event validation, Ollama function-call
normalization, native runtime bounds, canonical API execution, durable activity
records, and execution-time revocation. Existing Letta tool exposure remains
unchanged. The native runtime is still not the production default, and no
existing resident has been migrated.



#### Native capability continuation failure-path coverage

The bounded continuation now has focused regression coverage for the principal
failure boundaries:

- A denied or revoked capability result is serialized as a House tool result
  and returned to the model; denial is not silently converted into success.
- Cancellation observed after inference but before capability execution
  prevents the capability executor from being called.
- The original absolute deadline and cancellation signal are propagated to
  the continuation request rather than reset for a fresh time budget.
- A provider failure during continuation releases the runtime's per-resident
  active-turn guard, allowing a later independent turn to proceed.
- Existing tests continue to reject unavailable, unknown, argument-bearing,
  multiple, or continuation-stage capability calls.

These tests exercise the native runtime boundary with deterministic fake
brokers. They do not claim to prove backend cancellation acknowledgement or
provider timeout behavior; those remain the responsibility of the inference
broker and adapter contracts. The real Ollama smoke test remains a separate
happy-path check of one function call and one continuation. The native runtime
is still not selected by the production server and no existing resident has
been migrated.


## Native capability-call durability and recovery

The bounded native runtime journals each House capability interaction against its
canonical House conversation turn. The journal is separate from provider
transcripts and records the model-requested capability, arguments, execution
boundary, outcome, and returned result.

A call moves through these states:

- `requested`: the model requested the call; House has not begun execution.
- `executing`: House durably crossed the execution boundary immediately before
  invoking the authorized capability.
- `succeeded` / `failed`: the executor returned a known result, which House
  persisted before starting model continuation.
- `not_executed`: the request was rejected or cancelled before execution.
- `uncertain`: execution may have occurred, but House could not establish a
  durable result.

On restart, a still-`requested` call becomes `not_executed`; a still-`executing`
call becomes `uncertain`. Neither state is automatically replayed. A capability
that returned successfully remains recorded as succeeded even if the subsequent
model continuation fails. A retry using the same conversation idempotency key
returns the existing interrupted/failed turn instead of invoking its capability
again.

This is an audit/recovery boundary, not a general resumable tool workflow. The
native runtime still permits only the single read-only `house_datetime`
capability and one continuation. It does not make external side effects
transactional, and an `uncertain` outcome requires explicit reconciliation.
The native runtime remains opt-in/test-only and is not selected for existing
residents.


### Owner reconciliation review records

The owner-authenticated native tool-call journal supports append-only review
records for an individual call. A review captures one of four explicit owner
assertions: `confirmed_applied`, `confirmed_not_applied`,
`unable_to_determine`, or `deferred`. Each record requires a non-empty
evidence note and may include an external reference (for example, a ticket or
target-system record).

Reviews are separate from the execution journal. They do not rewrite
`succeeded`, `failed`, or `uncertain`; they do not establish external truth
independently of the owner's evidence; and they never authorize or trigger a
retry. Multiple reviews are retained in creation order so later investigation
does not erase an earlier assessment. The owner-authenticated
`POST /api/v1/conversations/{conversation_id}/turns/{turn_id}/tool-calls/{call_id}/reviews`
endpoint appends a review, while the existing read-only journal endpoint
returns the review history alongside each call.

This is an audit annotation only. There is no retry endpoint, no journal-state
resolution transition, no automatic reconciliation, and no external-system
verification integration. Any future retry workflow requires a separate
design for capability-specific idempotency, duplicate-effect prevention,
explicit authorization, and evidence requirements.


### Capability-specific retry and idempotency policy (contract only)

`src/tool/idempotency.js` assigns every currently registered resident
capability an explicit conservative effect class:

- Read-only observations (`house_datetime`, system information, and list
  capabilities) are classified as safe to repeat because they do not mutate
  House state.
- House mutations (goal/task/checkpoint create or update, and tool proposals)
  are not assumed repeatable. Any future retry design must provide a stable
  idempotency key and require explicit owner review.
- Automatic retry remains disabled for every class. A read-only classification
  is not permission for the runtime to replay a journaled call, and an unknown
  capability has no retry policy.

The canonical identity for one attempt is the existing durable
`(turn_id, call_id)` pair. Reusing that identity refers to the same attempt;
it does not prove an uncertain operation had no effect and does not authorize
a second execution. The journal's unique turn/call constraint prevents
duplicate records, not duplicate external effects.

This slice is policy metadata and a tested identity helper only. It does not
change capability execution, journal transitions, owner review records, or
retry behavior. There is still no retry endpoint or replay path. Before
introducing any mutating capability retry, House must define atomic
idempotency-key reservation and result reuse at the execution boundary,
including crash behavior and capability-specific semantics.


## Opt-in native runtime profile (first application integration)

The normal House server remains Letta-backed by default. A separate, explicitly
selected native profile is available for an isolated first resident:

```bash
mkdir -p "$HOME/.local/share/the-house-native-test"
HOUSE_RUNTIME=house-text \
HOUSE_NATIVE_MODEL=ollama/qwen3:4b-instruct \
npm start -- --data-dir "$HOME/.local/share/the-house-native-test"
```

The profile constructs the House text runtime, House inference broker, and
local Ollama adapter using the server's House-owned inference scheduler.
`HOUSE_NATIVE_MODEL` accepts a provider/model handle; the first adapter in
this profile is local Ollama. Ollama must already be running and the selected
model must already be installed. No model is downloaded automatically. If Ollama
uses a non-default local endpoint, set `HOUSE_OLLAMA_BASE_URL` to its full
loopback URL (for example, `http://127.0.0.1:11434`). The adapter rejects
non-loopback or non-HTTP endpoints.

**Isolation guard:** native mode refuses to start if any application data
table in the selected database is populated. Use a new, separate data
directory. This prevents the initial native profile from attaching to an
existing Letta installation or its residents. Schema and instance-lease
infrastructure tables are excluded from this emptiness check. The guard does
not delete, migrate, or modify existing resident records.

The profile is opt-in; omitting `HOUSE_RUNTIME` continues to select Letta.
The native profile is currently a first text runtime: it supports the existing
House conversation API, House-assembled resident context, and the bounded
read-only `house_datetime` capability. It does not yet provide feature parity
with Letta, native runtime switching inside one populated House installation,
full memory-management workflows, or autonomous multi-step work.

To try it, create a fresh native data directory, start House with the profile,
create a test resident through the normal House UI/API, and send a conversation
message. This validates the application path, not just the isolated smoke
script. Do not point this profile at the existing Jarvis/Dum-E data directory.
