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

## Current coverage

- **server** — process startup, construction, initialization, storage readiness,
  listening, and startup failures.
- **runtime** — resident turn start, assigned model selection, model handoff
  activation/return, and turn cleanup.
- **inference** — request acceptance, model and request identity, provider
  dispatch, terminal event, failures, event counts, elapsed time, and cleanup.
- **residency** — resident model holds and temporary lease grant/renew/release.
- **autonomy** — wake requests, scheduler ticks, resident eligibility snapshots,
  and tick duration.
- **work_stack** — durable work-item enqueue, claim, settlement, and lifecycle
  mode changes (IDs and types only; never work payloads).
- **dreaming** — manual/scheduled run requests, selected model, experience/batch
  counts, completion outcome, and failures. Each run has a `session_id`; inference
  request IDs include it, and `stage_started`, `stage_completed`, and `stage_failed`
  records report each reflection/consolidation/desire stage with duration and outcome.
  The final `run_completed` or `run_failed` record includes the compact stage summary.
  Filter by `"category":"dreaming"` and the session ID to isolate one run without
  scheduler noise.
- **memory** — memory/experience capability invocation start/end, resident,
  outcome, and duration; no memory text or search terms.
- **tools** — other resident capability and tool invocation start/end, resident,
  outcome, and duration.
- **shutdown** — phased server shutdown, runtime stop, and autonomy drain outcomes.

These events are intended to let an operator correlate a resident turn with
the model it used, the provider request lifecycle, tool activity, autonomy
wakes, model residency transitions, durable work-stack movement, and phased shutdown.

## Privacy

Debug diagnostics must not contain prompt bodies, conversation text, memory
contents, image bytes/data URLs, credentials, cookies, authorization headers,
or raw provider request/response bodies. The logger redacts fields whose names
look sensitive and truncates unusually long strings, but instrumentation must
still pass only operational metadata such as IDs, model names, counts, status,
and durations.

Debug output can contain resident IDs, model names, tool names, request IDs,
and operational error codes. Treat logs as private operational data when
sharing them. Do not publish logs without reviewing them first.

## Limits

This is an initial observability layer, not a full tracing or metrics system.
It does not yet provide persistent log files, log rotation, a live diagnostics
dashboard, or provider-specific GPU utilization telemetry. A model being
resident is not evidence that it is actively computing. Use inference dispatch
and terminal events to distinguish active requests from warm residency.
