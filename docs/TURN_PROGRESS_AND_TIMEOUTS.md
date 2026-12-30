# House turn progress, deadlines, and long-running work

House separates whole-turn deadlines from provider transport and inference inactivity safeguards. These are independent controls.

## Whole conversation-turn deadline

The default `HOUSE_CONVERSATION_TURN_TIMEOUT_MS` is **0**, which disables the overall wall-clock deadline for ordinary owner-initiated conversation turns.

Set it to a positive number of milliseconds to impose an optional end-to-end budget (maximum 24 hours). The deadline includes resident preparation, FIFO admission, provider startup, tool execution, and every inference continuation. It is applied to new turns; changing the setting does not alter a turn already running.

The House Settings control accepts **0** for no overall deadline. An explicit per-turn `timeout` or `deadline_at` supplied by a caller remains authoritative. Scheduled autonomy cycles continue to use their own bounded timeout and session policy; disabling the ordinary conversation deadline does not disable those controls.

## Provider response-header timeout

The Ollama adapter uses a dedicated Undici agent. Its default `HOUSE_OLLAMA_HEADERS_TIMEOUT_MS` is **1,800,000 ms (30 minutes)**. This covers the wait for the first HTTP response headers, including long local prompt evaluation before Ollama starts streaming. The supported range is 1 second to 2 hours.

This is a per-provider-request transport timeout, not an overall resident-turn deadline. House does not automatically replay a failed inference continuation after a tool may have produced a side effect.

## Inference stream inactivity timeout

The native inference broker defaults to a **30-minute meaningful-progress timeout** for each provider invocation. Content deltas, tool calls, usage, and terminal events reset the timer. Private model-thinking activity does not: it is not user-visible output or a House action, so a model cannot keep an otherwise stalled turn alive indefinitely by emitting thinking tokens. The timer measures time without meaningful progress, not total turn duration, and does not count time spent waiting in the inference scheduler queue.

Configure it before starting House:

```bash
HOUSE_INFERENCE_IDLE_TIMEOUT_MS=1800000
```

The value is milliseconds (the supported Settings range is 1 second to 24 hours). If the timeout fires after provider dispatch, House asks the adapter to cancel. The current Ollama API does not provide backend-confirmed cancellation, so House marks the turn **uncertain** rather than claiming the model definitely stopped. The original user message and any durable partial assistant output remain available; do not resend an unresolved message until its turn outcome has been checked.

## Native execution bounds and context compaction

The native runtime does not impose a hidden total capability-call or inference-invocation ceiling by default; explicit per-turn limits remain available to callers. To prevent a single turn from disappearing into an unproductive read loop, House applies a separate default budget of **24 read-only capability operations per turn**. Exact repeated read-only calls with identical arguments reuse the first successful result rather than repeating the filesystem, database, or web operation. Once the read-only budget is spent, House stops exposing pure read tools for the remainder of that turn and instructs the resident to use the evidence already gathered, preserve a concrete next action when more work is needed, or conclude. This budget is configurable through the native runtime option `max_read_only_capability_calls` (1–1024). It does not cap authorized writes or other necessary non-read capabilities, and a larger objective can continue in separately checkpointed work slices.

When textual message history exceeds **80,000 characters**, House deterministically compacts older completed assistant/tool exchanges into bounded previews. It preserves the original request and the ten most recent messages. Capability results are labelled as untrusted data, and incomplete tool-call exchanges are never compacted. This is a conservative context-growth guard, not yet semantic LLM summarization or dynamic adaptation to each model's actual context window. Very large non-tool messages can still exceed the model's usable context.

## Owner requests, accepted commitments, and temporal continuity

A concrete request in a verified owner's direct message is the foreground task for that conversation turn. Casual discussion, brainstorming, and suggestions are not automatically assignments; the resident may ask a necessary clarification, negotiate scope, explain a safety/capability limitation, or explicitly decline. It must not silently substitute an unrelated self-directed activity or imply acceptance and then abandon the request.

When a resident explicitly accepts work that needs later slices, it records an intention with `commitment_kind: "owner_request"`. House validates that marker against the verified current owner speaker or the exact verified owner-message recovery item, then stores the source speaker, source-message timestamp, and acceptance timestamp. Later slices receive a distinct system-level active-commitment instruction. The source owner message remains historical—not a new instruction at each wake—while the accepted commitment remains current until completed, withdrawn, or explicitly abandoned with an explanation. Work-run slices are similarly identified as owner-authorized work rather than resident-owned interests.

House keeps separate timestamps for the source request, the resident's acceptance, work-item creation/updates, and the current House clock. The age of a historical source message alone does not determine whether its associated commitment is still active; the latest canonical work status and next action do.

## House Long-Running Work Runs

For substantial objectives, a resident can request `house_start_work_run`. Creating the run requires one-shot owner approval. Scheduled autonomy does **not** need to be enabled.

- Default total budget: **5 hours**; configurable from 1 to 24 hours when the resident requests the run.
- Each execution slice is a separate House turn with a maximum **30-minute** timeout.
- At each slice boundary, House persists the work item, attempt checkpoint, completed-slice count, last turn, and next action. A resident's durable intention carries its continuation across slices.
- House permits only **one unfinished work run per resident**. Queued, running, paused, and outcome-uncertain runs reserve that slot.
- The House owner UI lists active/recent runs and supports pause, resume, and cancel. Pause lets the current bounded slice finish. Cancel asks House to stop the active slice.
- A provider/tool outcome that cannot be confirmed moves the run to **blocked_uncertain**. House will not automatically start another slice or replay the old tool call.

After a server restart, House may queue a *new* bounded slice from the durable objective and checkpoint only when the prior slice is terminal and its tool/provider outcome is safe. If the database still records a running turn without an active House execution, or a prior tool side effect is uncertain, the run is blocked for owner reconciliation. House does not serialize or resurrect the model's exact in-flight KV cache or request.

The run budget and inference-slice timeout are independent of scheduled autonomy's session-slice/rest policy. A work run is a durable series of separate bounded turns, not one five-hour Ollama HTTP request.

## Autonomy is a separate policy

Ordinary scheduled-autonomy work uses three resident-scoped wall-clock milestones:

- **Soft cap: 30 minutes by default.** At the next safe inference boundary, House adds a one-time instruction asking the resident to finish a near-complete operation or reassess whether continuing is worthwhile. It is not a cancellation.
- **Extended-work check-in: 60 minutes by default.** At the next safe inference boundary, House asks the resident to reassess progress and whether the next step remains justified. The resident may continue when useful.
- **Hard ceiling: 2 hours by default.** House aborts the turn at this absolute deadline and applies the existing provider-cancellation confirmation, side-effect journal, uncertainty, and recovery rules.

The existing `timeout_ms` autonomy setting remains the soft cap for API compatibility. `extended_timeout_ms` and `hard_timeout_ms` configure the later milestones. All three values are stored per resident, validated in ascending order, and currently accept values up to 12 hours. Their wall-clock clock starts before resident preparation and FIFO admission, so queue time is included. The soft and extended instructions are delivered only after the current provider invocation and any emitted tool batch have settled; there is no countdown, forced yield, or special capability call. Completed tool calls remain in the authoritative House journal.

The hard ceiling remains distinct from provider transport and inactivity safeguards. The Ollama response-header timeout and per-invocation inference inactivity timeout still apply independently; a provider that makes no meaningful progress can still be cancelled before the autonomy soft or extended milestone. The existing cancellation-confirmation and outcome-uncertainty protections are unchanged.

Owner-approved Work Runs are deliberately excluded. They keep their own per-slice timeout and total run deadline, with durable checkpoints between separate House turns.

Scheduled resident autonomy also retains the separate awake-session duration, slice-count, and rest policy. Those limits govern resident-chosen background activity. They do not impose a wall-clock limit on ordinary owner-initiated conversation turns when the overall deadline is disabled.

## Progress events

Native turns publish normalized `turn.progress` events for meaningful phase changes: runtime preparation, resident and model slot waits, provider dispatch, model thinking activity, tool approval/execution, and continuations. House does not emit a durable one-second timer heartbeat. The client interpolates elapsed time locally from House's latest timing projection, while terminal events and conversation-state reads remain authoritative for the recorded duration. Progress events are observational only; a disconnected SSE consumer must not cancel inference or tool execution.

Partial assistant output remains crash-recoverable at every accepted content delta. House stores each delta as an ordered append-only chunk and reconstructs the same stream_content projection for active and partial-turn APIs. Completion moves final text into the canonical assistant message before temporary chunks are removed.
