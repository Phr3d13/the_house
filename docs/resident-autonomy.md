# Resident autonomy: House-native lifecycle

**Current architecture:** House-native `house-text` runtime. House owns resident identity, conversations, work state, scheduling, checkpoints, permissions, and recovery. Inference providers are replaceable; no external agent framework owns resident state.

Resident autonomy is an opt-in, bounded opportunity for a resident to consider House events and their own interests, decide what merits attention, and take permitted work in finite slices. It is not continuous inference, unrestricted background execution, or a scheduler inventing resident intent.

## Safety and scheduling

- Autonomy is off by default for every resident.
- The owner controls whether autonomy is enabled, its wake interval, and its inference timeout.
- The scheduler admits one resident work slice at a time. The autonomy scheduler decides when work may be considered; the inference scheduler separately controls access to model resources.
- A resident may wait, rest, or choose not to continue. A bounded session ending is a normal lifecycle outcome.
- Work is durable and resident-scoped. Owner messages, continuations, desires, and intentions are represented as House work rather than injected as synthetic owner messages into the resident's ordinary chat.
- Tool availability and execution remain subject to House capability grants, authorization, approval, and revocation. A model response cannot grant itself authority.

### Capability revocation boundary

- A newly constructed resident session receives only capabilities currently enabled for that resident. The native runtime likewise builds each new turn's tool definitions from the current grant state.
- Previously issued SDK tool closures and already-admitted native tool calls are not trusted as durable grants. Every invocation checks the current durable grant again at the execution boundary.
- For protected operations that wait on owner approval or a journal transition, House checks the grant again after that asynchronous wait and immediately before dispatch. If the owner revoked the capability while approval was pending, approval does not override the revocation and the operation is recorded as not executed.
- Revocation prevents later calls, including calls from an older tool definition. It does not forcibly cancel an operation that has already crossed the execution boundary; tearing down an in-progress filesystem, database, or external operation could leave partial effects. That operation is allowed to settle and its actual outcome remains journaled.
- The capability inventory distinguishes whether a capability was exposed to the current session from whether it is callable now. A previously issued definition may remain visible in historical turn context while `callable_now` becomes false.
- Disabling future autonomy prevents new scheduled opportunities. Cancellation of an in-flight turn is a separate explicit operation and must be confirmed by the runtime before the lifecycle is reported as safely stopped.

## Owner settings API

All endpoints are under the authenticated owner boundary.

Read settings:

```http
GET /api/v1/residents/{resident_id}/autonomy
```

Update settings:

```http
PATCH /api/v1/residents/{resident_id}/autonomy
Content-Type: application/json

{
  "enabled": true,
  "interval_minutes": 120,
  "timeout_ms": 1800000,
  "extended_timeout_ms": 3600000,
  "hard_timeout_ms": 7200000
}
```

Disable future scheduled opportunities:

```http
PATCH /api/v1/residents/{resident_id}/autonomy
Content-Type: application/json

{
  "enabled": false
}
```

Enabling autonomy schedules an initial opportunity immediately for an otherwise idle resident. It does not override resident-chosen rest, a bounded session rest, or an owner pause. Settings and wake metadata are persisted by House. The response exposes the enabled state, interval, all three time limits, last wake/status/error, and next wake where available.

The default autonomous-turn policy is a **30-minute soft cap**, a **60-minute extended-work checkpoint**, and a **2-hour hard ceiling**. The legacy `timeout_ms` field remains the soft-cap setting; `extended_timeout_ms` and `hard_timeout_ms` configure the later milestones. Each is resident-scoped and may be configured from 1000 ms to 12 hours, provided the values remain ordered. The soft and extended milestones are one-time instructions delivered at the next safe inference boundary. They do not abort a provider request, cancel a tool already executing, or force the resident to yield. The hard ceiling remains a House-enforced absolute wall-clock deadline that includes preparation, queue admission, provider startup, tool execution, and all inference continuations. It is not reset between segments.

The scheduler reserves enough remaining awake-session time for the configured hard ceiling before admitting an ordinary autonomy turn. Owner-approved Work Runs retain their own per-slice timeout and overall run deadline and do not use these autonomy milestones.

## Separate conversations, shared continuity

Owner-facing conversation history and autonomous work transcripts remain separate House conversations. Autonomous work does not append prompts or responses to the owner's active chat.

Separation does not mean amnesia. Before an autonomous slice, House assembles bounded, resident-scoped context from the work item's provenance and relevant House records. When work follows an owner interaction, the original owner message and the resident's completed response may be included as explicitly historical source context, subject to ownership checks. Relevant persisted image attachments can be rehydrated ephemerally for that follow-up; image bytes are not copied into the autonomy transcript.

House-owned resident identity and durable state are authoritative. Provider conversation state is an inference implementation detail and is not the source of truth for resident identity, work, or continuity.

## Owner lifecycle controls

The owner can administratively pause, resume, or stop resident autonomy independently of the resident's own rest decision:

```http
POST /api/v1/residents/{resident_id}/lifecycle
Content-Type: application/json

{ "action": "pause", "reason": "maintenance" }
```

Actions:

- `pause`: closes the durable autonomous-work admission gate. A bounded slice already admitted is allowed to reach its safe boundary; no later slice, routine dream, or event-driven wake is admitted. New work is retained in the queue.
- `resume`: clears only the owner pause. It does not override a separate resident-chosen rest state. Preserved work becomes eligible again when the resident's existing lifecycle and autonomy settings allow it.
- `stop`: pauses first, drains any already-running scheduler operation (including a post-slice dream), then requests cancellation if an autonomous House turn is active. Success is reported only when House can confirm cancellation or establish that no inference operation remains active. If the drain times out or provider cancellation is uncertain, the resident remains paused and the response reports the uncertainty; House must not claim the model stopped.

Owner pause is an administrative gate on autonomous work, not resident deactivation and not a deletion/cancellation of queued assignments. Normal owner-facing chat remains available; if autonomy is enabled, its follow-up work is queued but held until resume. The durable pause flag lives in the resident lifecycle record and survives House restart. The lifecycle inspection response exposes `owner_paused`, `owner_pause_reason`, and `owner_paused_at`.

Stopping a currently executing work item does not automatically replay it. A cancellation can occur after a capability side effect or after provider execution has crossed its dispatch boundary. The resulting turn/checkpoint outcome remains available for owner review; only separately queued work is preserved for later admission.

## Work, intentions, and checkpoints

The resident work stack persists queued work, leases, attempts, session metadata, and lifecycle state. A claimed item is processed as a bounded House turn. Work leases and idempotency keys distinguish a safe recovery of the same attempt from a new retry.

These concepts are intentionally distinct:

- **Event:** something that happened.
- **Desire:** an interest the resident may want to consider.
- **Intention:** an objective the resident has explicitly chosen to pursue.
- **Work item:** a bounded unit of attention or execution.
- **Checkpoint:** a durable account of progress and what remains.

Completing a desire review records it as considered; it does not by itself mean the resident chose to pursue it. Pursuit is recorded when the resident creates an intention linked to that desire. Cancellation or interruption is never interpreted as decline.

Residents can record explicit desire decisions through `house_manage_desire`:

- `list`: inspect durable desires and their current status.
- `consider`: record that an interest was reviewed without choosing to pursue it.
- `defer`: preserve an interest for possible later reconsideration; an optional `defer_until` is recorded but does not automatically wake the resident.
- `decline`: explicitly reject the underlying interest. Declined desires are retained in history and are not silently revived by an intention.

Creating an intention from a desire marks the desire `pursued` and supersedes any still-pending desire-review item. Completing the intention marks the linked desire `fulfilled`. Abandoning the intention returns the linked desire to `considered`; abandoning a pursuit is not the same as rejecting the interest. A resident must complete or abandon an active linked intention before declining or deferring its desire.

Residents manage intentions through `house_manage_intention`:

- `create`: establish an objective with a title, description, and next action; optionally link the source desire.
- `update`: revise the objective or next action and update/queue the next bounded slice.
- `complete` / `abandon`: settle the intention and supersede its pending work, with the corresponding source-desire reconciliation above.
- `list`: inspect active and historical intentions.

Work items carry a type-derived classification and wake policy. Owner messages, safety signals, and resident messages are external events that may interrupt bounded session rest or resident-chosen rest. Continuations, intentions, desire reviews, memory reviews, tool results, and self-directed work preserve rest; they remain queued until the resident is otherwise awake or a qualifying external event arrives. Owner pause blocks every class. Tool results remain in the durable turn/tool journal rather than creating one assignment per invocation, and ordinary activity/history records do not independently enqueue work. Within a resident, ready work is claimed by priority then FIFO. Across residents, the scheduler admits the highest-priority ready work first and preserves round-robin order for ties. Delayed retries do not influence admission priority until they become available. Continuations coalesce while pending, retain the original idempotency source, and preserve the bounded set of all contributing source event IDs.

A structured, versioned work checkpoint is linked to the work item and attempt. It carries intent, completed steps, findings, unresolved questions, next action, session/attempt provenance, source-event IDs, status, and timestamps. Checkpoints are updated as work is claimed and settled, when intentions change, and when a session rests. They are projected as bounded shared continuity into House-assembled resident context; the full memory archive is not injected into every prompt.

## Bounded sessions and rest

The scheduler enforces session limits before admitting another slice. Current defaults are at most **3 consecutive work slices**, **30 minutes awake per session**, followed by a **5-minute rest** when work remains. These are scheduler defaults, not per-resident owner settings. Each autonomous planning cycle also has a House-enforced budget of one mutating capability attempt; read-only intention/desire listing is exempt. This limit is enforced at the native capability execution boundary, not merely described in the prompt.

At a limit, House records the session boundary, preserves pending work, interrupts active checkpoints for that session, and releases model residency as part of the rest transition. A later wake resumes from durable House state. It does not replay completed work or pretend the previous session never happened.

A resident can also invoke `house_rest` to make an explicit, open-ended rest choice. House preserves queued work and active intentions, records `rest_kind: resident_choice`, releases model residency, and suppresses routine autonomy and scheduled dreaming. It does not auto-expire. A classified external House event (owner message, safety signal, or resident message) explicitly wakes the resident and clears the rest marker. Evidence-only events, internal continuations, and scheduler nudges do not. The continuation generated by the same owner turn that requested rest is recognized as an echo of that turn: House queues/preserves it but does not treat it as a new wake signal, including when it coalesces with an older pending continuation. A scheduler tick, active intention, pending work item, routine dream, or post-tool runtime failure cannot override the resident's choice.

The work stack remains authoritative for lifecycle state. The authenticated owner inspection endpoint is:

```http
GET /api/v1/residents/{resident_id}/lifecycle
```

It reports lifecycle mode/phase, current action, intentions, desires, pending/recent work, session counters and timestamps, and scheduler admission state. It is an inspection endpoint and does not mutate resident state.

## Checkpoint recovery and reconciliation

Checkpoint writes and lifecycle writes are separate persistence operations, so the implementation treats the lifecycle/work stack as authoritative and checkpoints as a durable continuity projection that must be reconciled. Ordering is deliberate:

1. Persist the authoritative work, intention, or session lifecycle transition.
2. Mirror the corresponding checkpoint state.
3. If checkpoint creation, update, or attachment fails, retain the authoritative lifecycle transition and let reconciliation repair the checkpoint.
4. Reconciliation is idempotent, repairs missing checkpoint records/links, and marks orphaned active checkpoints interrupted. It does not replay work or repeat external side effects.

Claim/retry behavior preserves active-attempt identity for lease recovery. A genuinely new attempt receives its own attempt provenance. Missing or malformed lease-expiry data is recoverable rather than treated as a permanent live lease.

## Owner interrupted-work review and continuation

The owner recovery inspection endpoint is:

```http
GET /api/v1/residents/{resident_id}/work-recovery
```

It returns interrupted checkpoints with their originating work item, House turn, capability-call outcomes, latest owner reconciliation evidence, and explicit blockers. It does not mutate work or schedule retries.

Before a checkpoint can be continued:

- The resident must be owner-paused.
- No autonomous scheduler or inference turn may still be active.
- The originating work item must no longer hold a live claim.
- The checkpoint must be interrupted and its originating House turn terminal.
- Capability calls in `executing`, `uncertain`, `failed`, or unrecognized states must have an owner reconciliation decision of `confirmed_applied` or `confirmed_not_applied`. `unable_to_determine` and `deferred` remain blockers. Pending one-shot approvals must be resolved through the approval workflow.

Owner reconciliation remains append-only evidence. It does not alter the original tool journal and does not itself authorize replay. The review API accepts evidence only after the originating House turn is terminal and the capability execution boundary has settled.

To continue, the owner submits a non-empty review note:

```http
POST /api/v1/residents/{resident_id}/checkpoints/{checkpoint_id}/continue
Content-Type: application/json

{
  "owner_note": "I inspected the target state and confirmed the previous operation's outcome."
}
```

This creates one new bounded continuation work item from the checkpoint's `next_action`. It never replays the original conversation turn or reissues its capability calls. The continuation receives the original capability outcomes and owner evidence as provenance, and is explicitly instructed to treat confirmed effects as already applied and re-check current state before acting. The original pending work item, if any, is superseded in the same serialized work-stack transition. A checkpoint can be continued only once through this path.

The new continuation remains queued while the owner pause is active. The owner must explicitly resume the resident before it can be admitted. There is no automatic retry, no automatic resolution of uncertain effects, and no “retry original turn” control.

Both the server client and standalone client client expose the same interrupted-work cards, tool-call evidence review decisions, blockers, and checkpoint-continuation action. They use the same authenticated House API; the client client does not implement recovery locally.

## Verification and remaining work

The deterministic suite covers failure injection at authoritative lifecycle writes, checkpoint creation/update/ID attachment, reconciliation retry, intention mirroring, and session-rest mirroring. Database-backed simulated lifecycles cover owner work, desire consideration/pursuit/decline, intention update/completion/abandonment, explicit rest provenance, database restart, lease recovery, and checkpoint continuity. New decision/rest regression tests have been added in the current implementation pass; they still require a local full-suite run before this pass can be called verified.

The project owner subsequently reported the full suite passing in both repositories after the owner lifecycle controls/UI milestone. The interrupted-work recovery implementation and its new tests are newer and still require local execution; no CI pass is claimed.

Remaining product/design work includes broader failure-injection and end-to-end recovery coverage, and normalized provider usage accounting before any usage-based inference budget. Cloud-provider accounting remains deferred while local models are the primary target. Do not infer a token budget from elapsed time or slice count.

## Live resident activity and working state

Resident work state is House-owned and distinct from participation status, online presence, and model/runtime health.

The lifecycle API remains the canonical snapshot. It reports the resident's mode and phase, current action, rest and owner-pause state, queued work, and scheduler/inference counts. The House event stream additionally publishes `resident.lifecycle.changed` after durable work-stack writes. This event is turn-independent: House does not fabricate a conversation ID for a lifecycle transition.

Both the server WebUI and standalone client consume lifecycle events and update resident cards immediately. Runtime turn events also update every resident card—not only the currently selected conversation—with thinking, responding, tool-use, approval-wait, and inference-slot-wait states. Cards distinguish queued work, active work, resident rest, and owner pause. The live event stream is an optimization, not the source of truth; reconnects trigger a fresh lifecycle snapshot, and periodic refresh remains a fallback.

Lifecycle notifications are observational. A disconnected client or failed event subscriber cannot fail or roll back a durable resident work-stack write. The lifecycle record and durable turn ledger remain authoritative, and this pass requires no new database table or migration.
