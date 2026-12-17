# House inference backend contract

House owns the lifecycle of a resident turn. An inference backend is a replaceable execution provider, not an owner of resident identity, conversation history, memory, or agency.

## Invocation contract

The provider-neutral request and event schemas live in `src/inference/contract.js`. Every invocation has a unique `request_id`, its parent `turn_id`, `resident_id`, a selected `provider_id/model_id`, bounded messages/tools/options, an optional absolute `deadline_at`, and an abort signal.

Adapters implement `startInference(request, { onLifecycle })` and return an execution handle with:

- `events`: an async iterable of normalized inference events;
- `cancel()`: returns exactly `true` only when the backend confirms that execution stopped; `false` or rejection means cancellation is unconfirmed;
- `close()`: closes local resources and transport.

The second `startInference` argument is optional. Existing adapters that ignore it remain compatible. An adapter should use the observer for operational lifecycle phases, not model output.

A request may carry an optional boolean `thinking` hint. When omitted, the provider/model default applies. House uses `thinking: false` only for a targeted response-recovery continuation after a bounded segment exhausts its output budget without visible assistant content or a House tool call. The initial inference request retains the model's default reasoning behavior. After a real House tool call or a return from a temporary model handoff, the override is cleared so subsequent work can use the model's normal reasoning behavior. Providers that do not support a thinking control may ignore the hint.

## Lifecycle telemetry

The broker emits provider-neutral lifecycle records through its optional `onLifecycle` observer and the opt-in `HOUSE_DEBUG=1` logger. Records carry request/turn/resident/provider/model IDs, a wall-clock timestamp, and elapsed milliseconds.

The Ollama adapter currently reports:
- request start, including the effective `keep_alive` hint sent to Ollama;
- response headers (status and content type);
- each received stream chunk (index, byte count, gap since the prior chunk);
- first assistant content;
- successful terminal generation metrics when Ollama supplies valid values: `prompt_eval_count`, `eval_count`, `total_duration_ns`, `load_duration_ns`, `prompt_eval_duration_ns`, `eval_duration_ns`, and derived `generation_tps`;
- transport failure (error and cause names/codes, never response content);
- local transport closure.

Ollama duration fields are nanoseconds. `generation_tps` is `eval_count / (eval_duration / 1e9)`. Missing or invalid provider metrics do not fail inference. Raw Ollama phase metrics remain diagnostic-only and are never added to resident-visible events.

The provider-neutral `usage` event accepts token counts (`input_tokens`, `output_tokens`, `total_tokens`), optional cache/reasoning counts (`cached_input_tokens`, `cache_write_tokens`, `reasoning_tokens`), and optional wall-clock timing (`duration_ms`, `time_to_first_content_ms`). Counts must be non-negative safe integers; timings must be finite non-negative numbers. Adapters map their provider's semantics into these common fields and omit metrics they cannot reliably measure. Provider-specific fields are stripped by event normalization. The Ollama adapter currently maps prompt/completion counts and total request duration into this event, and measures time to first assistant content from House's dispatch boundary.

The broker adds admission waiting/acquisition, provider dispatch, execution-handle readiness, provider terminal state, request failure, handle closure, and admission release.

## Persistent inference statistics

When House storage is supplied to the native inference broker, each normalized invocation is recorded in the House-owned `inference_invocations` table. Records are keyed by `request_id` and associated with `turn_id`, `resident_id`, `provider_id`, and `model_id`. They retain lifecycle outcome, finish/error code, available token counts, provider duration, House-observed wall duration, time to first content, and timestamps for acceptance, dispatch, first content, and completion.

This ledger is deliberately content-free: it does not store prompts, generated text, conversation messages, tool arguments/results, images, or raw provider payloads. Storage writes are best-effort and cannot change the outcome of an inference request. The storage layer exposes bounded invocation queries and aggregate usage summaries for later diagnostics and UI work. Resident deletion cascades to that resident's telemetry records.

Lifecycle telemetry is separate from resident-visible inference events. It must never include prompts, model output, reasoning, tool arguments/results, image data, credentials, or raw HTTP bodies. Enable it with `HOUSE_DEBUG=1`; disable it by unsetting that variable.

## Deadlines

Ordinary House conversation turns receive an absolute deadline from `HOUSE_CONVERSATION_TURN_TIMEOUT_MS`, which defaults to `0` (disabled). An owner may configure a positive value from 1 second to 24 hours; for example, `HOUSE_CONVERSATION_TURN_TIMEOUT_MS=7200000` sets a two-hour turn deadline. The deadline begins when House accepts the turn and is carried through per-resident FIFO admission and runtime execution. Explicit per-turn `timeout` or `deadline_at` values remain authoritative. Autonomy continues to supply its own bounded timeout.

The broker's `HOUSE_INFERENCE_IDLE_TIMEOUT_MS` is a separate inactivity guard (default 1800000 ms / 30 minutes). It measures silence between inference stream events, not total turn duration. The default 30-minute inactivity window is independent of the overall turn deadline. It can be configured separately when needed, for example `HOUSE_INFERENCE_IDLE_TIMEOUT_MS=7200000` for a two-hour inactivity window. Increasing it also means a genuinely stalled stream can take longer to be detected.

## Provider cancellation and ownership

Closing an HTTP connection is not proof that a provider stopped executing. The current Ollama adapter waits for local transport closure and returns `false` from `cancel()`, because the Ollama API used here does not provide a backend cancellation acknowledgement. House must preserve that uncertainty and must not release or retry work on the assumption that the provider definitely stopped.

When cancellation is unconfirmed, House durably quarantines the affected provider/model lane across residents and restarts. New inference requests and model load/retain/unload operations for that lane are not dispatched until the latest owner review for every unresolved request confirms that exact provider request is idle. House also preserves the model's active-residency marker while the outcome is unknown, so rest and resource-pressure reconciliation cannot unload a model that may still be executing. Resident deletion is blocked while provider attempts or legacy provider uncertainty remain unresolved, preventing a cascade from erasing the durable quarantine evidence. Other provider/model lanes remain eligible. This is deliberately narrower than a global provider shutdown, but it does not claim that the underlying backend has stopped.

A future House-controlled inference backend should implement this same contract while adding execution inspection and explicit backend acknowledgements: queued/loading/generating/terminal state, provider-side request identity, cancellation confirmation, and resource-release confirmation. That lets House replace Ollama without changing turn coordination, persistence, or resident identity.

## Current limitation

Lifecycle instrumentation makes the HTTP request/response/stream timeline observable, but it does not override Node's built-in fetch/Undici transport timeout policy. In particular, a headers timeout can still fail an Ollama request before the House absolute deadline. Treat the resulting provider failure as a transport-layer failure; use the lifecycle timeline to determine whether headers arrived and whether any stream bytes were received. Transport timeout configuration belongs at the adapter boundary and should be made explicit when the chosen transport implementation is changed or pinned.


## House context measurement

House measures context at two boundaries without retaining source content:

- `buildHouseResidentContext()` reports character counts for the resident system prompt, conversation summary/history, goals, tasks, lifecycle work, work-run state, intentions, and checkpoints.
- Immediately before each provider-neutral inference dispatch, the native runtime reports message counts and character counts for system messages, conversational messages, tool exchanges, and tool schemas. It also reports decoded image bytes separately.
- These are exact House-side size measurements, not provider tokenizer counts or claims about the provider's effective context-window occupancy. Token counts remain provider-reported usage metrics.
- The `context` diagnostics category emits metadata only. It never records prompt text, tool arguments/results, image bytes, or generated content. The owner `/debug context` command reports the assembled House context component counts without displaying their contents.
