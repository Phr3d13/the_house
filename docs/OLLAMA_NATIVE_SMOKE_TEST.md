# Isolated House-Native Ollama Smoke Tests

These tests validate the House-native text path without involving the production House server:

`House context assembly -> HouseTextResidentRuntime -> HouseInferenceBroker -> Ollama`

## Safety and scope

All three scripts:

- Use disposable in-memory House-shaped fixtures.
- Do not open or modify the production House database.
- Do not start, stop, reconfigure, or connect to the House server.
- Do not access Letta sessions, Jarvis, Dum-E, or autonomy.
- Use the local Ollama HTTP API only.
- Check `/api/ps` before inference and refuse to start if any model is already loaded.

The `/api/ps` check is a guard, not a cross-process lock. Run only during a quiet maintenance window when no House resident turn is active. A separate process could start inference after the check. Never stop or unload a model that may belong to a live resident.

All three smoke scripts explicitly send Ollama's `think: false` setting for predictable bounded output on reasoning-capable models such as Qwen3. The general adapter leaves this setting unspecified unless its caller opts in. The adapter treats Ollama's structured `message.thinking` field as provider-internal metadata and never forwards it as assistant content; only `message.content` becomes a House content event. This cannot identify or strip analysis-like prose if a model emits it in `message.content` itself. The multi-turn fixture asks for concise, direct conversational answers, and output quality must still be reviewed rather than automatically classified.

The real Ollama adapter cannot obtain an explicit backend cancellation acknowledgement. Cancellation after dispatch is therefore treated as uncertain; these smoke tests do not attempt real-provider cancellation.

## Single-turn smoke test

Run with a model already installed locally:

```bash
HOUSE_SMOKE_MODEL=qwen3:4b npm run smoke:ollama-native
```

This sends one bounded request with a synthetic context fixture. It reports first-content latency, total elapsed time, token usage when available, context counts, and the response.

## Multi-turn Tester continuity test

Run:

```bash
HOUSE_SMOKE_MODEL=qwen3:4b npm run smoke:ollama-native-conversation
```

This seeds a disposable in-memory conversation with the eight messages from the Tester transcript supplied by the owner. The seed preserves the original assistant messages, including the historical Letta agent/conversation identifiers and memory-path disclosure; it does not rewrite or sanitize the transcript.

The script then performs two separate native inference requests:

1. Ask Tester to recall its name and red-balloon preference.
2. Ask Tester to recall the earlier sky discussion and its reaction.

After each response, the script appends the assistant message to the fixture. The next turn's context is rebuilt from that updated storage, so the second request receives the first native response as part of the conversation history.

This is a manually seeded transcript based on the conversation pasted by the owner, not an export of the live Tester database record. The script does not access or modify the actual Tester resident. Review the generated answers for semantic continuity; the script reports observations but does not pretend to make an automated quality judgment.

## What these tests do not demonstrate

These smoke tests do not prove:

- Production House API turn persistence or event delivery.
- Runtime migration or production runtime wiring.
- General multi-tool workflows, mutating capability execution, or autonomy.
- Backend-confirmed cancellation.
- Recovery after process restart.
- That the actual live Tester resident has been migrated.

Letta remains the default production runtime. Jarvis and Dum-E remain untouched.


## Model identity and tuning metadata

House Ollama discovery also records selected, descriptive fields from
`/api/show` model metadata:

- `model_metadata.basename`, `finetune`, `version`, and `license`.
- `declared_tuning`, normalized only when Ollama's declared
  `general.finetune` value is exactly `Thinking` or `Instruct`.
- Advertised `capabilities` and the separate raw `thinking` control metadata,
  when the provider returns it.
- A normalized `thinking_control` descriptor: whether thinking is advertised,
  which boolean values Ollama declares, whether the setting is configurable,
  whether it can be disabled/enabled, and its declared default. Unknown values
  remain `null`; absence of metadata is not treated as proof that a control
  is unavailable.

These dimensions must remain separate. A model declared as `Instruct` may
still advertise the `thinking` capability; the normalized control descriptor
separately reports whether Ollama says the mode can be disabled. For example,
a model with `values: [false, true]` and `default: true` is declared as
thinking-enabled by default but also exposes an explicit off setting. A
`Thinking` declaration is provider metadata, not a House guarantee about the
text a model will emit. House does not infer a tuning variant from a model tag/name,
and unknown finetune labels are preserved without classification.

Runtime availability remains a separate compatibility signal. Provider
metadata does not prove that a runtime can load the model, that its controls
are honored, or that it performs well for a particular task. The real
multi-turn smoke test remains the evidence for the specific local
`qwen3:4b-instruct` configuration: it recalled Tester’s name/preference and
the earlier blue-sky exchange across two separate inference requests. That
result is an observed test, not a permanent model guarantee.

### Real Ollama native capability smoke test

After pulling the native capability implementation, an optional isolated test
can check whether an installed local model actually requests and completes the
House date/time capability:

```bash
HOUSE_SMOKE_MODEL=qwen3:4b-instruct npm run smoke:ollama-native-capability
```

Use an installed model that supports function calling. The script checks
`/api/tags` and `/api/ps` first and refuses to send inference if any Ollama
model is already loaded. Retry during a quiet House window if it refuses.

The test uses one disposable in-memory House-shaped resident, the real
`OllamaInferenceAdapter`, `HouseInferenceBroker`, native runtime, and
`ToolExecutor`. It requires the model to call `house_datetime` and requires
House to record successful execution. It does not open the House database,
start Letta, or touch Jarvis, Dum-E, or any other live resident.

This validates one real provider function call, House-authorized read-only
execution, and one bounded continuation request. The smoke test requires the
second model invocation to receive the assistant tool-call record and House
tool-result message, with no further tools offered, and to produce the final
resident response. It does not test repeated/multiple tool calls, mutating
capabilities, production runtime selection, or migration.

