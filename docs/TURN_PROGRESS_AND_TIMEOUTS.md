# House turn progress and inference stall protection

House turns publish a normalized `turn.progress` event in addition to the
canonical start, tool, content, and terminal events. Progress events contain
only lifecycle metadata; they never contain model reasoning, prompts, tool
arguments, or tool results.

## Progress states

The native request path reports:

- `preparing_resident_runtime`: House is restoring or provisioning the resident runtime.
- `preparing_context`: House is assembling the bounded resident context.
- `waiting_for_resident_slot`: an earlier turn for this resident is ahead in the FIFO.
- `waiting_for_model_slot`: the global inference scheduler has not admitted this invocation yet.
- `model_slot_acquired`: inference capacity has been reserved.
- `model_processing`: House crossed the provider-dispatch boundary and the model request is underway.
- `model_thinking`: the provider is actively emitting private reasoning; House reports activity without forwarding reasoning text.

Tool lifecycle events then distinguish `requested`, `awaiting_approval`,
`executing`, and the resulting success, failure, non-execution, or uncertain
outcome. A continuation reports another model-slot wait after a tool finishes.
Assistant content deltas switch the UI to writing/responding.

The browser's existing canonical-state polling and durable stream checkpoints
remain in place. SSE progress is supplementary; it does not change turn
ownership, authorization, execution, or persistence.

## Inference inactivity timeout

The native House inference broker defaults to a **10-minute provider-stream
inactivity timeout**. The timer is reset whenever the provider emits a
normalized event. It therefore measures silence between provider events, not
total turn duration, and does not count time spent waiting in the scheduler
queue.

Configure it before starting House:

```bash
HOUSE_INFERENCE_IDLE_TIMEOUT_MS=600000
```

The value is milliseconds. Set it to `0` only to disable this safeguard.
The default is deliberately generous for local models with large contexts.

If the timeout fires after provider dispatch, House asks the adapter to cancel.
The current Ollama API does not provide backend-confirmed cancellation, so
House marks the turn **uncertain** rather than claiming the model definitely
stopped. The original user message and any durable partial assistant output
remain available; do not resend an unresolved message until its turn outcome
has been checked.

This timeout does not impose a maximum total turn duration. Tool approval
deadlines, resident FIFO admission, inference admission, and provider stream
inactivity remain distinct parts of the lifecycle.
