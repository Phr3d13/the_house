# Diagnosing long local-model time-to-first-content

Use this procedure when a House turn is accepted immediately but the first assistant content arrives minutes later.

The goal is to distinguish time spent inside an Ollama HTTP generation request from time spent in Letta orchestration before that request reaches Ollama. Do not trigger an autonomy cycle for this investigation; use one ordinary owner-initiated message.

## 1. Capture the House timestamps

The runtime logs now include absolute ISO timestamps for turn start, `session.send()` start, send accepted, first stream event, first assistant content, and diagnostics capture / turn completion.

The turn ID remains in each House runtime line. These timestamps contain no message, reasoning, tool-argument, or tool-result content.

## 2. Read Ollama's ordinary service request log

After the test turn completes, run:

```bash
journalctl -u ollama --since "30 minutes ago" --no-pager -o short-iso \
  | grep -E '\\[GIN\\].*POST.*"/(api/chat|api/generate|v1/chat/completions|v1/completions)"'
```

If your journal permissions do not allow reading the service log, prefix the command with `sudo`.

Ollama's standard Gin access lines report the HTTP status, total request duration, client address, method, and endpoint. They do not include the request body. The timestamp is when the request finished; subtract the reported duration to estimate when it began.

If no matching line appears, inspect the service's recent logs without changing its configuration:

```bash
journalctl -u ollama --since "30 minutes ago" --no-pager -o short-iso
```

## 3. Interpret the correlation

Compare the Ollama request interval with the House timestamps:

- **A long Ollama POST spanning most of the send-accepted-to-first-content interval** is strong evidence that the delay is inside the Ollama generation request.
- **A short Ollama POST, or no Ollama request during the wait**, points toward time spent before the request reaches Ollama, a different provider endpoint, or another Letta-side stage. It does not by itself identify which stage.
- **Several Ollama POSTs** may mean Letta made multiple provider calls for one House turn. Compare all their start/end intervals; do not assume one House turn equals one provider request.
- A GIN duration is the total HTTP request duration, not a first-token measurement. It cannot by itself separate model loading, prompt evaluation, and token generation.

Do not enable verbose request-body logging or trace-level model-output logging for this check. Do not restart Ollama, Letta, or The House just to collect these records.

## 4. Confirmed Letta Code timeout behavior (installed version 0.34.89)

Inspection of the matching Letta Code source establishes:

- The default timeout for a local provider HTTP request is **300,000 ms (five minutes)**.
- The timeout is applied to provider fetch requests through an abort signal.
- The Ollama provider uses the local-provider connection timeout resolver. Unless a saved provider record supplies its own timeout, the resolver checks provider-specific environment variables and then the global override before falling back to five minutes.
- The global override is `LETTA_CODE_LOCAL_PROVIDER_TIMEOUT_MS`.
- For the Ollama provider ID, the provider-specific names are `LETTA_CODE_OLLAMA_TIMEOUT_MS` and `OLLAMA_TIMEOUT_MS`.
- A retryable local-provider transport failure before any model output can be retried by Letta Code's stream adapter (up to three retries). This means multiple long Ollama requests may belong to one Letta turn; they must be correlated by time rather than counted as separate House turns.

The precedence is: saved local-provider record timeout → provider-specific environment override → global environment override → five-minute default. The timeout parser accepts milliseconds or durations such as `600s` / `10m`; `false` disables this provider timeout.

The House process manager passes its environment to the spawned Letta App Server, so an override exported before starting House is inherited by that child. This is a Letta Code setting, not a House autonomy setting.

The Agent SDK's `requestTimeoutMs` is a separate WebSocket inactivity timeout. House currently does not set it on its remote SDK client, so it is not the source of the observed five-minute Ollama HTTP cutoff. House's own autonomy-cycle timeout is a third, separate deadline.

## 5. Current evidence (December 9, 2026)

The observed Ollama journal included two `POST /v1/chat/completions` requests that each ended with HTTP 500 after exactly `5m0s`. Each was followed shortly by another completion request that succeeded after approximately 80–90 seconds. This is a strong match for the five-minute Letta Code local-provider timeout followed by a retry, but the journal alone does not prove those requests belonged to the same House turn.

The subsequent `ollama ps` snapshot showed Jarvis's `qwen3-coder-next:latest` using a 65,536-token context, 7.1 GB total model size, and 17% CPU / 83% GPU. Earlier Ollama context-cache messages reported roughly 46.9k–48.5k cached tokens. These are useful workload clues, not proof that context prefill alone caused the latency.

**Do not change the provider timeout or Jarvis's autonomy timeout as part of diagnosis.** The provider timeout controls an individual Letta→Ollama HTTP request; the House autonomy timeout controls the overall scheduled House turn. Increasing one without considering the other does not solve the mismatch. Any timeout adjustment should be a deliberate owner-approved experiment after correlating one ordinary House turn with the provider requests.

## 6. What to share

Share the House runtime lines for one completed turn and the matching Ollama GIN lines. The GIN lines normally contain operational metadata rather than prompt content. Review any broader service-log output before sharing it, because other log entries may contain more detail.

A single correlated turn should tell us whether the next investigation belongs primarily at the Ollama inference layer or in Letta's pre-provider orchestration.
