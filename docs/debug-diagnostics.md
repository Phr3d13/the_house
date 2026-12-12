# House Debug Diagnostics

House has an opt-in structured diagnostic stream for investigating lifecycle,
autonomy, inference, model routing, residency, tools, and dreaming.

## Enable

Start the server with:

```bash
npm start -- --debug
```

To limit output to selected categories, use a comma-separated list:

```bash
npm start -- --debug=context,memory,tools
```

The equivalent environment configuration is:

```bash
HOUSE_DEBUG=context,memory,tools npm start
```

Use `HOUSE_DEBUG=1` or `--debug` to enable all categories. Use `all` or `*`
in a category list to enable everything. Debug output is written to
the server's standard output/error alongside normal logs. Each diagnostic is
one JSON record prefixed with `[House debug]` and includes an ISO-8601
timestamp, severity, category, and event name.

Debug mode is off by default.

## Trace collection and export

When diagnostics are enabled, records carrying a `trace_id` are also retained
in a bounded in-memory buffer. The buffer is process-local and is never written
to the database or disk.

The logger exposes these programmatic methods:

- `houseDebug.getTrace(traceId)` — return one trace with its ordered records,
  or `null` when it is no longer retained.
- `houseDebug.getRecentTraces(limit = 20)` — return compact summaries of the
  most recently observed traces (limit is capped at 100).
- `houseDebug.exportTrace(traceId)` — return a pretty-printed JSON export,
  or `null` if the trace is unavailable.
- `houseDebug.getStatus()` — report enabled categories and current buffer use.
- `houseDebug.clearTraces(traceId?)` — clear one trace or the entire buffer.

Default retention is **2,000 records, 2 MiB, or 30 minutes**, whichever limit
is reached first. The oldest records are evicted first. A trace can therefore
be incomplete if its earliest records have aged out or the buffer filled.
Only records with a trace ID are retained; ordinary uncorrelated diagnostics
still appear in console output but do not consume trace storage. Retention can
be adjusted in-process with `houseDebug.setRetention({ maxRecords, maxBytes,
ttlMs })`.

This provides the collection/export foundation for future owner-facing trace
commands and endpoints. It is not persistent storage; restarting House clears
the buffer.

## Current coverage

- **server** — process startup, construction, initialization, storage readiness,
  listening, and startup failures.
- **runtime** — resident turn start, assigned model selection, model handoff
  activation/return, and turn cleanup.
- **vision** — image dispatch metadata, selected specialist model, image hashes
  and sizes, response character counts, delivery status, and failure codes.
  Image-derived observations and user-supplied image text are deliberately excluded.
- **inference** — request acceptance, model and request identity, provider
  dispatch, terminal event, failures, event counts, elapsed time, and cleanup.
- **residency** — resident model holds and temporary lease grant/renew/release.
- **autonomy** — wake requests, scheduler ticks, resident eligibility snapshots,
  and tick duration.
- **work_stack** — durable work-item enqueue, claim, settlement, and lifecycle
  mode changes (IDs and types only; never work payloads).
- **dreaming** — manual/scheduled run requests, selected model, experience/batch
  counts, completion outcome, and failures. Each run has a `session_id`; inference
  request IDs include it, and `stage_started`, `stage_completed`, and
  `stage_failed` records report each reflection/consolidation/desire stage with duration and outcome.
  The final `run_completed` or `run_failed` record includes the compact stage summary.
- **memory** — memory/experience capability invocation start/end, resident,
  outcome, and duration; no memory text or search terms.
- **tools** — other resident capability and tool invocation start/end, resident,
  outcome, and duration.
- **shutdown** — phased server shutdown, runtime stop, and autonomy drain outcomes.

## Privacy

Debug diagnostics must not contain prompt bodies, conversation text, memory
contents, image bytes/data URLs, image-derived observations, credentials, cookies,
authorization headers, or raw provider request/response bodies. The logger redacts fields whose names
look sensitive (including observation text) and truncates unusually long strings,
but instrumentation must still pass only operational metadata such as IDs, model names, counts, status,
and durations.

Debug output can contain resident IDs, model names, tool names, request IDs,
and operational error codes. Treat logs as private operational data when
sharing them. Do not publish logs without reviewing them first.

## Limits

Trace retention is volatile and bounded; it is intended for recent debugging,
not audit history. A trace may be partial after eviction. There is no persistent
log file, log rotation, live diagnostics dashboard, or provider-specific GPU
utilization telemetry. A model being resident is not evidence that it is actively
computing. Use inference dispatch and terminal events to distinguish active
requests from warm residency.


## Owner chat commands

The authenticated owner conversation endpoint intercepts these commands before
creating a user message or invoking a resident. The command output is returned
as an ephemeral assistant message for the UI; it is not written to conversation
history or resident memory.

- `/trace <message>` — send the remaining text as the actual resident message
  while forcing diagnostic capture for that turn, even when global debug mode
  is disabled. The returned response includes the durable turn ID as
  `debug_trace_id`; the trace itself is retained in the normal bounded buffer.
- `/trace last` — display the most recently retained trace as sanitized JSON
  (the chat display is capped at 60,000 characters).
- `/trace export` — return a download link for the complete retained trace as a
  JSON attachment. The download uses the owner-authenticated API, disables
  caching, and returns 404 if the in-memory trace has expired or been evicted.
- `/debug context` — rebuild the current conversation's bounded context and
  show counts and metadata only, never prompt or conversation contents.
- `/debug status` — show logger configuration, retention use, and recent trace
  summaries.
- `/debug help` — show command help.

All commands are owner-only because the conversation API is behind the existing
owner-authenticated API boundary. A traced turn uses its durable House turn ID
as the trace ID, so it joins the same cross-subsystem correlation used by
ordinary turn diagnostics. Scoped capture does not enable global diagnostics or
write debug records to normal console output when global diagnostics are off.
