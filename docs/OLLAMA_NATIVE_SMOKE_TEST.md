# Isolated House-Native Ollama Smoke Test

This is the first real-provider validation of the House-native text path:

`House context assembly -> HouseTextResidentRuntime -> HouseInferenceBroker -> Ollama`

It is deliberately separate from the production House server and its residents.

## Safety and scope

The smoke test:

- Uses a disposable in-memory resident/conversation/context fixture.
- Does not open or modify the House database.
- Does not start, stop, reconfigure, or connect to the House server.
- Does not access Letta, Jarvis, Dum-E, resident sessions, or autonomy.
- Sends exactly one bounded text-generation request.
- Uses the local Ollama HTTP API only.
- Checks `/api/ps` first and refuses to send a request while any Ollama model is loaded.

The `/api/ps` check is a guard, not a cross-process lock. Run only during a quiet maintenance window when no House resident turn is active. A separate process can still begin inference after the check.

For predictable bounded output on reasoning-capable models such as Qwen3, the smoke test explicitly sends Ollama's `think: false` request setting. This prevents a small output-token budget from being consumed entirely by a private reasoning phase before any user-facing answer is emitted. The general adapter leaves this setting unspecified unless its caller opts in. If Ollama completes with reasoning but no assistant content, the adapter now reports a specific `ollama_empty_response` failure instead of allowing the runtime to surface a generic empty-response error.\n\nThe smoke test does **not** attempt cancellation against a real provider. The current Ollama HTTP adapter cannot obtain an explicit backend cancellation acknowledgement, so it correctly treats cancellation after dispatch as uncertain. Cancellation semantics remain covered by deterministic fake-adapter tests.

## Run

Choose a model that is already installed in Ollama. For example:

```bash
HOUSE_SMOKE_MODEL=qwen3:4b npm run smoke:ollama-native
```

An alternate local endpoint may be supplied with `HOUSE_OLLAMA_URL`, but it must still be loopback HTTP:

```bash
HOUSE_OLLAMA_URL=http://127.0.0.1:11434 HOUSE_SMOKE_MODEL=qwen3:4b npm run smoke:ollama-native
```

The script does not pull models or change Ollama configuration. If `/api/ps` reports a loaded model, it exits before inference; wait for the model to unload naturally and retry later. Do not stop or unload a model that may belong to a live resident.

## What success demonstrates

A passing run demonstrates that one disposable House context package was accepted by the native runtime, translated into a provider-neutral inference request, streamed through the broker, and completed through the real local Ollama API. It reports first-content latency, total elapsed time, provider token usage when available, the assembled context counts, and the response.

The response is also checked visually for a marker supplied through House-owned resident context. Marker absence is reported as a prompt-following observation, not a transport failure.

## What success does not demonstrate

It does not yet prove:

- House API turn persistence or event delivery.
- Production runtime wiring or resident migration.
- Tool calls, tool authorization, multi-step execution, or autonomy.
- Backend-confirmed cancellation.
- Long-running conversation quality, memory retrieval quality, or recovery after process restart.

Those remain separate milestones. Letta stays the default production runtime.
