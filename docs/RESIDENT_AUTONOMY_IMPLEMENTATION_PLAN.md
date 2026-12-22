# Resident Autonomy: Implementation Plan

Status: active engineering plan  
Runtime authority: House-native `house-text`  
Scope: resident continuity, bounded autonomy, meaningful decisions, recovery, and owner control.

This document is the implementation contract for the autonomy hardening work. It does not authorize replacing House-owned identity, storage, scheduling, inference, or capability systems with an external agent framework.

## Goals

A resident must remain recognizably the same resident across owner conversations, autonomous work, and dreaming. House must own durable lifecycle state and enforce resource and permission boundaries. The resident participates in deciding what is worth doing; the scheduler must not manufacture endless work or misrepresent a decision.

The target lifecycle is:

`WAKE -> ORIENT -> DECIDE -> ACT -> REVIEW -> CHECKPOINT -> REST`

A resident may decline work, change their mind, or rest. A bounded session ending is a normal lifecycle outcome, not a failure.

## Existing House foundation

The current implementation already provides:

- House-owned resident records and system prompts.
- Separate owner and autonomy conversations.
- House-assembled, permission-scoped turn context.
- Durable resident intentions, desires, and work items in autonomy settings.
- A scheduler that admits one resident work slice at a time.
- Work leases, retry timestamps, idempotency keys, and expired-lease recovery (including malformed/missing lease-expiry recovery).
- Structured resident-owned work checkpoints (intent, completed steps, findings, unresolved questions, next action, status, and timestamps), exposed as bounded shared continuity.
- Experience history and explicit memory tools.
- Dreaming with stage-level diagnostics and partial-result preservation.
- Capability grants, owner approvals, revocation, and tool-call journaling.
- Model residency holds while awake and release when sleeping.

These systems are to be extended, not replaced.

## Verified gaps and constraints

1. The runtime's identity guidance previously asserted that the owner was speaking on every turn, including autonomous work turns. The runtime now distinguishes autonomous turns using `options.agencyCycle`; this is the first implementation change in this plan.
2. The scheduler tracks `session_slices`, but does not currently enforce a maximum consecutive slice count or total awake-session duration.
3. Desire review, resident pursuit, explicit decline/defer, and intention completion/abandonment now have distinct durable transitions and bounded resident decision history. Abandoning an intention returns its linked desire to considered; completing it marks that desire fulfilled.
4. The enqueue call-path audit found that owner messages and completed owner turns create durable work; pending continuations coalesce while retaining contributing source-event IDs. Tool results remain in the turn/tool journal rather than becoming one assignment per call, and ordinary activity/history records are informational. Durable work items carry type-derived classifications and explicit wake policies. External requests/signals may interrupt rest; evidence and internal work preserve rest. Ready work is ordered by priority within and across residents, with round-robin tie-breaking.
5. The current inference event contract does not yet provide a consistently persisted, normalized per-session token/cost budget. A hard inference expenditure budget must not be fabricated from elapsed time or slice count. First add reliable usage accounting; then enforce a budget using that accounting.
6. Structured work checkpoints are now versioned and linked to House work-item attempts, bounded autonomy sessions, and source-event IDs. Claim/settlement, intention changes, session rest, and scheduler recovery maintain them. The remaining reliability work is broader failure-injection coverage and verifying every lifecycle edge under simulated end-to-end operation.
7. Existing documentation includes historical descriptions that may no longer match the House-native architecture. Update it only after the new lifecycle contract is implemented and verified.

## Design invariants

### Identity and context

- Resident identity is House-owned and independent of any one conversation.
- Current speaker/initiator must be stated accurately: owner conversation, House-initiated autonomy, dreaming, or another explicit source.
- Historical owner messages embedded in autonomous work are quoted source context, not current instructions.
- Owner and autonomy conversation histories remain separate.
- Shared continuity must be concise, resident-scoped, permission-safe, and provenance-bearing.
- Do not inject the full memory archive into every prompt. Retrieve relevant memories on demand.
- Do not let an LLM silently overwrite stable identity. Identity/continuity updates need provenance, timestamps, and explicit update semantics.

### Autonomy and session bounds

- Every wake has a recorded reason and durable session identity.
- Every session has enforceable limits for consecutive work slices and wall-clock duration.
- Session limits are House policy, not model suggestions.
- When a limit is reached: stop admitting new slices, settle or safely cancel in-flight work, checkpoint, preserve pending work, transition to rest, and release model residency.
- A later wake resumes from durable state; it does not pretend the previous session never happened.
- Failures and uncertain side effects must not be automatically replayed as if they were safe.
- Token/inference budgets are added only after normalized usage data is available from providers and persisted against the session.

### Autonomous participation in shared conversations

**Future direction; not part of the currently verified scheduler contract.** Residents should be able to initiate contributions to conversations without a human prompt. This should be an extension of House's existing autonomy lifecycle, not a parallel per-room inference scheduler.

During a House-admitted autonomy opportunity, the resident may inspect a bounded list of conversations it is authorized to see or has been invited into. It decides whether to contribute, join, follow, continue related work, start an authorized discussion, defer, decline, or remain silent.

- Visibility is permission to discover/read, not an obligation to reply.
- An invitation is a request for attention and may affect priority, but does not compel participation.
- Conversation events and invitations create/coalesce durable candidate work; they do not launch inference fan-out to all residents.
- The existing autonomy scheduler, resource governor, and inference broker remain responsible for wake admission, fairness, serialization, budgets, and provider capacity.
- No resident runs an always-on model for each room. A resident may consider multiple eligible conversations during one bounded autonomy cycle.
- Human login, arrival, room opening, and ordinary UI presence are not fleet-wide wake signals. Existing human-attention leases may yield a conflicting autonomous turn, but owner presence must not cause an unsolicited response burst.
- Every resident turn receives its own private context plus only the conversation and room data allowed by explicit membership. Room visibility never grants another resident's private memory, personal-room history, office context, or tools.
- Resident-initiated turns record their origin, triggering events, room/conversation, membership decision, and resulting work/turn provenance. They must not impersonate a human prompt.

### Decisions and work semantics

Keep these concepts distinct:

- **Event:** something happened.
- **Desire:** something the resident is interested in.
- **Intention:** something the resident has chosen to pursue.
- **Goal:** an outcome the resident wants to reach.
- **Task/work item:** a bounded unit of execution.
- **Decision:** the resident's choice about what to do, including declining or deferring.

A desire becoming a work item is not proof that the resident chose to pursue it. A completed review records considered; a resident-created intention linked to the desire records pursued. Residents can explicitly consider, decline, or defer a desire with a timestamped decision record. Completing an intention marks its linked desire fulfilled; abandoning it returns the desire to considered. A cancelled work attempt does not record decline. Declining an intention/task does not automatically erase the underlying interest unless the resident explicitly declines the desire itself. An explicit open-ended rest choice is durable and cannot be overridden by pending work, active intentions, scheduled dreaming, or a later runtime failure; a new external House event may wake the resident.

### Recovery and checkpoints

- A checkpoint is an authoritative House record, not merely model-generated prose in conversation history.
- Checkpoints identify the goal/intention, completed steps, findings, unresolved questions, next action, source events, and timestamp.
- External side effects need idempotency or an explicit uncertain outcome.
- Recovery must preserve the existing work lease and active-attempt-key safety guarantees.
- A conversation restart that interrupts work must atomically mark its active checkpoints interrupted; checkpoints for unrelated conversations must remain unchanged.
- Missing or malformed lease-expiry data cannot be treated as a live lease; it must be recoverable without changing the active attempt idempotency key.
- Replay is diagnostic unless the action is known to be safe; do not replay arbitrary tool calls just to reproduce a conversation.

### Human interaction, cooperative yield, and model-independent continuity

The first human-interaction yield implementation adds a separate attention state without overloading resident rest or owner pause:

- Each focused chat tab holds its own authenticated, expiring lease for one resident/conversation. House aggregates leases across tabs and devices; switching conversations, hiding or blurring the page, and explicit release end a tab's lease. Expiry handles disconnected or crashed clients.
- Human attention and `owner_paused` are different controls. Attention temporarily defers new autonomy admission; owner pause remains an administrative gate, and resident-chosen rest remains authoritative.
- A human message requests cooperative yield for active and already-queued agency-cycle turns. It does not abort an in-flight provider call. The runtime yields after the current inference and its emitted capability batch settle, before another inference is admitted.
- A yielded work item stays pending under a fresh attempt key. Its `yielded` checkpoint status is distinct from `interrupted`: no provider outcome is uncertain and no owner recovery attestation is implied. The same durable work item resumes after the final attention lease is released or expires.
- A yield records House-owned progress, completed capability identifiers, the next action, and visible assistant progress in the internal autonomy conversation. It never serializes private reasoning or capability arguments. External side effects are not replayed simply to recreate the prior model turn.
- Resumption is a new bounded model invocation rebuilt from House-owned history and checkpoints. It is **not** restoration of an exact live decoder/KV-cache state. Full model fluidity still requires a model-independent working-state contract, while resident identity, authority, relationships, and durable commitments remain owned by House rather than any one model.

Provider cancellation is a separate safety path. Ollama's local transport-drain wait is bounded so House can settle its local turn and release admission even when the stream reader fails to unwind. A drained socket is not proof that backend generation stopped: the provider attempt remains uncertain and the resident stays paused until owner review.

### Permissions and privacy

- Capability availability, owner grant, task-level authorization, and environment-level enforcement are separate checks.
- Newly issued sessions expose only currently enabled capabilities; stale issued tool closures are re-authorized at invocation.
- Re-check grants after asynchronous approval/journal transitions and immediately before operation dispatch. Revocation blocks work that has not crossed that boundary; already-running operations settle without unsafe forced interruption.
- House remains the authorization authority.
- Historical context does not grant permission.
- Cross-resident data remains excluded unless explicit visibility rules authorize it.
- Read-only and mutating capabilities retain different approval policies.

## Implementation sequence

### Milestone 1 — Identity and continuity

1. Correct speaker/initiator grounding for owner, autonomous, and dreaming contexts.
2. Trace every context assembly path and verify that historical owner interaction is labeled as historical.
3. Define a compact resident continuity record using existing House storage where possible; do not introduce a new database or framework without evidence it is needed.
4. Define provenance, freshness, conflict, and update rules before adding automatic continuity writes.
5. Add tests proving owner messages, autonomous work, and dreams receive the correct role grounding and do not leak private conversation history.

Acceptance criteria:
- No autonomous turn claims a human is currently speaking.
- Owner conversation turns still correctly identify the owner as speaker.
- Historical owner text is clearly historical in autonomous context.
- Resident identity remains stable across conversation types.
- Continuity is resident-scoped and does not expose other residents' private data.

### Milestone 2 — Bounded wake/work/rest

Current scheduler defaults: at most **3 consecutive work slices**, **30 minutes awake per session**, followed by a **5-minute rest** when work remains. These are constructor-configurable defaults; per-resident owner tuning is intentionally deferred until runtime behavior and UI are validated. Each admitted inference timeout is capped by the remaining session duration (with a 1-second safety margin for the API's minimum timeout).

1. Add durable session start/end metadata to lifecycle state.
2. Enforce configurable, bounded defaults for maximum consecutive slices and awake duration.
3. Ensure a session limit is checked before admitting the next slice, not after unbounded work has already begun.
4. Preserve pending work and write a checkpoint before resting.
5. Release model residency only after in-flight work has settled or cancellation is confirmed.
6. Resume pending work on a later explicit/scheduled wake without resetting the previous session record.

Acceptance criteria:
- A resident cannot exceed the configured slice or duration limit.
- Hitting a limit is a normal, inspectable rest reason.
- Pending work survives the transition to rest and process restart.
- Model residency is released after a confirmed rest transition.
- A failed or unconfirmed cancellation does not falsely mark the resident asleep.

### Milestone 3 — Meaningful decisions and work classification

1. Audit all enqueue sites for owner messages, continuations, tool results, desires, memory reviews, and intentions.
2. Assign deterministic work classifications to durable items; keep tool results in the parent turn/tool journal and ordinary activity/history records informational.
3. Avoid creating separate work for every routine tool result when the parent task already owns that result.
4. Make desire decisions explicit: considered, pursued, declined, deferred, or fulfilled, with timestamped resident decision history and clear transition rules.
5. Keep intention lifecycle resident-directed and auditable; abandoning a pursuit must not imply declining its underlying desire.
6. Preserve continuation coalescing while retaining all bounded contributing source-event IDs.
7. Prevent automatic intention continuation, routine dreaming, or runtime failure recovery from overriding an explicit rest decision.

Acceptance criteria:
- A multi-tool owner turn does not create redundant autonomous assignments.
- A desire is not marked pursued merely because an automatically created work item completed.
- A resident can consider, pursue, decline, or defer a desire without corrupting intention history; completing and abandoning intentions reconcile their linked desires correctly.
- Explicit rest survives queued work, active intentions, restart, scheduler ticks, and runtime failure; a new external event wakes the resident.
- Coalesced continuations preserve contributing source-event IDs; tool results and informational activity do not create redundant assignments.
- Resident decision transitions retain a bounded action/source/timestamp history.

### Milestone 4 — Checkpoint and recovery reliability

1. Define a structured checkpoint record and version it.
2. Connect work completion, intention updates, and session rest to checkpoint creation.
3. Audit restart recovery, retry policy, lease expiry, idempotency, cancellation, and shutdown.
5. Add failure-injection tests around every persistence boundary.
6. Add structured lifecycle traces that correlate wake/session/work/turn/checkpoint IDs.

Acceptance criteria:
- Restart at each tested boundary produces one coherent recoverable state.
- No completed side effect is blindly repeated.
- Uncertain operations remain visibly uncertain.
- Checkpoints explain what remains to be done without requiring the original model context.

### Milestone 5 — Policy and lifecycle verification

1. Verify capability checks at the tool boundary and execution boundary.
2. Verify approvals are durable, scoped, revocable, and independent of model claims.
3. Add full simulated lifecycle tests covering owner interaction, conflicting events, decline, limits, cancellation, restart, recovery, and rest.
4. Update `docs/resident-autonomy.md` and `docs/RESIDENT_AUTONOMY_READINESS.md` to match the final implementation.
5. Keep Jarvis and other live residents out of validation until all deterministic tests pass.

Acceptance criteria:
- End-to-end simulated lifecycles pass without a live model.
- All relevant existing tests pass.
- No Letta runtime or external agent orchestration dependency is introduced.
- Documentation and diagnostics describe actual behavior.

## Future milestone — autonomous participation in House rooms

**Status: planned; not implemented.** This milestone extends the current bounded autonomy engine into shared social/work spaces.

1. Define House-owned room discovery and membership projections for the Common Room, Resident Rooms, role offices, and invite-only group/project rooms.
2. Supply the resident with bounded candidates from conversations it may see or has been invited into when it receives a normal autonomy opportunity.
3. Let the resident select whether to contribute, follow, join, continue associated work, initiate a new allowed discussion, or remain silent.
4. Persist resident-initiated turns as first-class House turns with honest origin and event provenance.
5. Add room-aware scheduling, coalescing, cooldowns, and concurrency arbitration without a new inference scheduler or event-to-model fan-out.
6. Ensure the resident can continue productive work when the owner is absent and that an owner's arrival does not wake the fleet.
7. Expose the room, conversation, invitation, participation, and work state consistently in both clients.

Acceptance criteria:
- An authorized resident can initiate a conversation contribution without a human message.
- Residents can see only conversations allowed by their room/conversation membership.
- Residents may ignore visible conversations and decline/defer invitations.
- One room event cannot trigger an unbounded pile-on or model-to-model loop.
- Resident-initiated work survives rest, restart, model changes, and provider interruptions through existing House checkpoints.
- Normal autonomy scheduling and inference budgets govern these turns.
- Owner arrival/login does not create unsolicited resident turns.
- Both clients display human- and resident-initiated conversation activity with correct attribution.

This milestone depends on the room and conversation contracts in [House Social System](HOUSE_SOCIAL_SYSTEM.md) and the identity/office model in [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md).

## Research inspirations

Use ideas, not frameworks:

- Chandra: separation of identity, episodic/semantic memory, and intent.
- OMA: durable execution, checkpoints, leases, and approvals.
- Intendant: persistent agenda, memory provenance, and layered autonomy policy.
- AGNT: goal lifecycle, evaluation, and replanning.
- OpenMuse: external policy enforcement and auditable approvals.
- OpenWOP: durable interruption and replay semantics, treated as design inspiration rather than a production dependency.
- OpenShell: security enforcement outside model reasoning.
- OpenWorld: explicit shared-conversation membership and identity boundaries.
- Letta: on-demand archival retrieval and background consolidation only; no runtime dependency.

## Current implementation status

- [x] Research comparison and House architecture review.
- [x] Correct autonomous-turn speaker grounding in the native runtime.
- [x] Add regression coverage for autonomous speaker grounding.
- [x] Add bounded shared work-checkpoint continuity to the resident context package and autonomy guidance.
- [x] Add durable, bounded autonomy session limits with a resumable rest window.
- [x] Expose bounded, resident-scoped work checkpoints as shared continuity in every House-assembled turn context; preserve separate transcripts and exclude raw owner conversation history.
- [x] Add regression coverage for checkpoint scoping, provenance fields, and bounded projection.
- [ ] Define whether a separate editable continuity summary is needed after evaluating checkpoint continuity in practice.
- [x] Persist session start/end metadata, consecutive slice counts, and a rest-until timestamp in the existing resident lifecycle record.
- [x] Enforce scheduler-level maximum consecutive slices and awake duration before admitting another slice; preserve pending work during a durable rest window and release model residency.
- [ ] Add owner-visible per-resident tuning for session limits after defaults and UX are validated.
- [x] Separate desire consideration from pursuit: completing a review marks it considered; a resident-created intention linked by source_desire_id records explicit pursuit.
- [x] Ensure House cancellation/shutdown does not mark a desire declined; cancelled attempts remain active and recoverable.
- [x] Add explicit resident desire decisions (consider, decline, defer), pursuit/fulfillment reconciliation, and bounded timestamped decision history.
- [x] Enforce the one-mutation autonomy-cycle budget at the native capability execution boundary; read-only intention/desire listing does not consume it.
- [x] Add a durable resident-initiated open-ended rest choice; enforce it in scheduler admission, continuation, dreaming, and failure recovery while preserving queued work.
- [x] Audit enqueue paths and classify durable work items; keep tool results in turn/tool history and informational activity out of the work queue.
- [x] Preserve source-event provenance across continuation coalescing and deduplicate replayed merged sources.
- [x] Define type-derived event classifications and rest-interruption policy; evidence/internal work preserves rest while external requests/signals may wake.
- [x] Audit existing checkpoint schema, storage, resident tool access, context projection, and conversation/work recovery paths; do not introduce a duplicate checkpoint model.
- [x] Atomically mark active checkpoints interrupted when restart recovery interrupts a turn in their conversation; preserve unrelated checkpoints.
- [x] Recover claimed work whose lease expiry is missing or malformed while preserving its active attempt idempotency key.
- [x] Version structured checkpoints and persist work-item ID, active attempt key, session ID, attempt number, and bounded source-event provenance.
- [x] Create/reuse checkpoints at work claim, update them at settlement, and preserve one checkpoint per idempotent attempt across crash recovery.
- [x] Keep intention edits/completion/abandonment reflected in their associated active checkpoints.
- [x] Mark active session checkpoints interrupted at rest and reconcile checkpoint writes after lifecycle persistence failures without replaying work.
- [x] Add failure-injection coverage for authoritative lifecycle writes, checkpoint creation/update/ID attachment, reconciliation retry, intention mirroring, and session-rest mirroring. Local test suite reported passing by project owner on 2026-12-11 (523 tests).
- [x] Add a database-backed simulated lifecycle covering owner work, desire consideration and pursuit, intention update/completion, rest, restart, lease recovery, and checkpoint continuity. Local test suite reported passing by project owner on 2026-12-11 (523 tests).
- [x] Reconcile older autonomy documentation with the House-native runtime and completed checkpoint lifecycle (2026-12-11).
- [x] Add deterministic tests for desire decision transitions, resident rest enforcement, continuation provenance, and same-turn owner continuation suppression.
- [x] Add a database-backed restart test for resident decision history and explicit rest provenance.
- [x] Run the full local test suite after the current decision-semantics changes; the project owner confirmed the latest full suite passes (2026-12-11).


## Owner lifecycle-control implementation update — 2026-12-11

- [x] Persist an owner pause gate in the existing resident lifecycle record; no schema migration is required.
- [x] Prevent queued work claims, event-driven wakes, routine dreams, and subsequent autonomous slices while owner-paused.
- [x] Preserve pending work and resident mode/rest state across pause and resume.
- [x] Add authenticated owner API controls: `POST /api/v1/residents/{resident_id}/lifecycle` with `pause`, `resume`, and `stop`.
- [x] Make `stop` pause first, drain scheduler-only inference such as post-slice dreaming, then request cancellation of an active autonomy turn. Report uncertainty rather than claiming a safe stop.
- [x] Add deterministic work-stack and scheduler tests for pause admission and queue preservation.
- [x] Run the full local test suite after these changes; the project owner confirmed both repositories' suites pass (2026-12-11).
- [x] Add owner-visible lifecycle controls and interrupted-work review UI to both the server client and standalone client client; the recovery implementation is awaiting local test verification.
- [x] Add explicit owner review/retry semantics for interrupted work, constrained by checkpoint provenance and possible external side effects.


## Owner interrupted-work recovery implementation update — 2026-12-11

### Recovery crash-boundary hardening — 2026-12-12

- [x] Make checkpoint-to-turn reconciliation exact: an autonomy work attempt's active_attempt_key is the turn's idempotency key, so restart recovery can find the exact turn even if the process exits before appending its turn ID to the checkpoint.
- [x] Remove chronology-based turn guessing for checkpoints with attempt provenance. A later turn in the same long-lived autonomy conversation must never be mistaken for the interrupted attempt.
- [x] Preserve already attached checkpoint source-event IDs during subsequent work-stack/checkpoint reconciliation.
- [x] Add failure-injection tests for all four requested persistence boundaries and a completed-turn idempotency test. The tests are committed but have not yet been run locally.


The first complete recovery pass reuses House's existing work stack, structured checkpoints, durable turn ledger, capability-call journal, and append-only owner reconciliation records. It adds no parallel retry queue and no duplicate tool-call journal.

- [x] Link every claimed autonomy work checkpoint to the internal autonomy conversation before the House turn is created; attach the durable turn ID after turn creation.
- [x] Recover the originating turn from the checkpoint's conversation when a process exits before scheduler settlement has attached the turn ID.
- [x] Prevent scheduler checkpoint reconciliation from reactivating an interrupted checkpoint while its stale work lease remains claimed and the originating House turn is terminal.
- [x] Add an owner-only recovery read model that combines interrupted checkpoints, work item state, originating turn state, capability-call outcomes, and owner reconciliation evidence.
- [x] Block continuation unless the resident is owner-paused, scheduler/inference work is idle, the original claim is settled, the checkpoint is interrupted, the originating turn is terminal, and all uncertain/failed tool calls have explicit owner reconciliation.
- [x] Require evidence notes for owner reconciliation decisions. `unable_to_determine` and `deferred` remain blockers; journal states are never rewritten by the review.
- [x] Add a serialized, idempotent work-stack operation that supersedes a pending original item and queues one new continuation from the checkpoint without coalescing it into unrelated continuation work.
- [x] Preserve an owner-recovery checkpoint ID ledger so the same checkpoint cannot be continued twice through the owner recovery API.
- [x] Ground the new continuation as a fresh bounded action, explicitly prohibiting replay of the original turn or already-applied capability effects.
- [x] Expose interrupted-work cards, tool-call reconciliation decisions, blockers, and the guarded continuation action in both the server client and standalone client client.
- [x] Add the resident-scoped `house_manage_interrupted_work` capability. It lists interrupted checkpoints and queues one fresh continuation only when safe; owner pause, provider uncertainty, unresolved tool side effects, missing/active origin turns, and long-running work-run ownership remain hard blockers. Original turns are never replayed.
- [ ] Verify resident interrupted-work recovery locally, including restart/idempotency and unsafe-outcome blockers.

- [x] Add deterministic API and UI contract tests for review gates, owner evidence, one-time continuation, pending-item supersession, and restart reconciliation.
- [x] Run both local test suites after this recovery implementation and resolve every failure before live-resident testing.
- [x] Add failure-injection coverage for recovery crash boundaries: checkpoint linked before turn creation with no false association to later turns; turn created before checkpoint turn-ID persistence and exact attempt-key reconciliation; completed turn reused without repeating inference when work settlement was interrupted; lifecycle settlement committed before checkpoint mirroring; and owner continuation committed before its response was lost. Reconciliation now uses the checkpoint's exact active-attempt idempotency key rather than guessing from conversation chronology. Local verification pending.
- [x] Review capability revocation for work already queued or admitted; newly constructed sessions receive only current grants, stale tool definitions are rechecked at invocation, and pending approvals cannot override revocation.
- [x] Verify capability revocation safeguards with the full server test suite; project owner confirmed the latest suite passes (2026-12-11).

Recovery is deliberately a **new continuation from a checkpoint**, not a retry of the old model turn. Successful tool calls remain confirmed historical effects; failed or uncertain calls require owner evidence. The continuation remains queued while owner-paused and is admitted only after an explicit owner resume.

## Resident activity and working-state visibility — 2026-12-11

The first live-state pass reuses the durable lifecycle record and House event stream. It does not create a second activity-state database or infer online presence from autonomy mode.

- [x] Publish a normalized `resident.lifecycle.changed` House event after durable work-stack lifecycle writes; lifecycle notifications are observational and cannot fail the underlying write.
- [x] Keep lifecycle events turn-independent instead of inventing a conversation/turn ID.
- [x] Include a bounded lifecycle snapshot with phase, current action, rest/owner-pause state, session identity, and pending-work count.
- [x] Update both server WebUI and standalone client resident cards from lifecycle events and canonical lifecycle refreshes after SSE reconnect.
- [x] Surface active resident turns across resident cards, including thinking, responding, tool use, approval wait, and inference-slot wait.
- [x] Distinguish queued work, active work, rest, owner pause, and waiting states without presenting lifecycle state as online presence.
- [ ] Run the full local test suites in both repositories and resolve any regressions.

The House lifecycle record and durable turn ledger remain authoritative. SSE is only a notification transport; reconnects reconcile from the canonical lifecycle API. No new schema migration is required for this pass.
