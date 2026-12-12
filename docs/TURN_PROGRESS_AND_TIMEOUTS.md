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

The native inference broker defaults to a **30-minute provider-stream inactivity timeout**. The timer resets whenever the provider emits a normalized event. It measures silence between provider events, not total turn duration, and does not count time spent waiting in the inference scheduler queue.

Configure it before starting House:

```bash
HOUSE_INFERENCE_IDLE_TIMEOUT_MS=1800000
```

The value is milliseconds. Set it to `0` only to disable this safeguard. If the timeout fires after provider dispatch, House asks the adapter to cancel. The current Ollama API does not provide backend-confirmed cancellation, so House marks the turn **uncertain** rather than claiming the model definitely stopped. The original user message and any durable partial assistant output remain available; do not resend an unresolved message until its turn outcome has been checked.

## Current native execution bounds

The native runtime allows up to **100 House capability calls** and **201 inference invocations** in one turn (including vision-specialist invocations). These are runaway-loop safeguards, not time budgets. They are deliberately separate from the optional wall-clock deadline.

The runtime already persists streamed assistant deltas and journals capability calls, including uncertain outcomes. However, it does **not yet serialize the complete provider-neutral model/tool continuation context as a resumable execution checkpoint**. A process restart therefore does not transparently resume the exact in-flight cognition loop. An interrupted mutating tool call still requires reconciliation; House must never blindly replay it.

The native runtime now applies deterministic context compaction when textual message history exceeds 80,000 characters. It replaces older completed assistant/tool exchanges with bounded previews, preserves the original request and recent exchanges, and explicitly marks tool output as untrusted data. Incomplete tool exchanges are never compacted. This is a pragmatic guard, not yet semantic summarization or dynamic adaptation to each model's actual context window.

Resumable long-running work runs are still in progress. The current tool journal and partial assistant stream survive a restart, but the complete model/tool continuation state is not yet persisted and replayable. Disabling the overall deadline permits much longer owner turns; it does not yet make an in-flight cognition loop transparently restart-resumable.

## Autonomy is a separate policy

Scheduled resident autonomy continues to use bounded inference slices, a maximum awake-session duration, a slice count, and rest periods. Those limits govern resident-chosen background activity. They do not impose a wall-clock limit on an ordinary owner-initiated conversation turn when the overall deadline is disabled.

## Progress events

Native turns publish normalized `turn.progress` events for runtime preparation, resident and model slot waits, provider dispatch, model thinking activity, tool approval/execution, and continuations. Progress events are observational only; a disconnected SSE consumer must not cancel inference or tool execution.
