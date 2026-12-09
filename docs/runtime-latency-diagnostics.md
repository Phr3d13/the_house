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
  | grep -E '\[GIN\].*POST.*"/(api/chat|api/generate|v1/chat/completions|v1/completions)"'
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

## 4. What to share

Share the House runtime lines for one completed turn and the matching Ollama GIN lines. The GIN lines normally contain operational metadata rather than prompt content. Review any broader service-log output before sharing it, because other log entries may contain more detail.

A single correlated turn should tell us whether the next investigation belongs primarily at the Ollama inference layer or in Letta's pre-provider orchestration.
