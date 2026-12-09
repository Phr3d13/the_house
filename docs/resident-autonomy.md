# Resident autonomy: first wake loop

The first autonomy loop is deliberately conservative. It gives an opted-in resident a periodic opportunity to review their own House goals and tasks, decide whether one useful planning step is warranted, and either make one bounded planning mutation or choose to wait.

It is not continuous inference, background execution of arbitrary work, or unrestricted agent access.

## Safety defaults

- Autonomy is **OFF for every resident by default**.
- The default interval is six hours. The owner may choose 60–1440 minutes.
- Each opportunity has a 60-second default timeout; the owner may choose 1–600 seconds (up to ten minutes).
- Each cycle gets at most one mutating House-tool attempt. A failed mutation attempt consumes the budget.
- The resident may choose to do nothing.
- Cycles use the canonical House conversation pipeline and the existing inference admission scheduler.
- Residents are considered one at a time by the autonomy scheduler.
- No shell, filesystem, arbitrary network, or custom-code capability is added.
- Disabling autonomy prevents future scheduled opportunities. It does not forcibly interrupt a cycle that is already running; use the existing agency-cycle cancellation endpoint for that.

The scheduler is separate from the inference scheduler: the autonomy scheduler decides *when* to offer a wake opportunity; inference scheduling decides *when an accepted model turn may use inference resources*.

## Owner API

All endpoints below are under the existing authenticated `/api/v1` owner boundary.

Read settings:

```http
GET /api/v1/residents/{resident_id}/autonomy
```

Enable autonomy and set a two-hour interval:

```http
PATCH /api/v1/residents/{resident_id}/autonomy
Content-Type: application/json

{
  "enabled": true,
  "interval_minutes": 120,
  "timeout_ms": 60000
}
```

Disable future scheduled opportunities:

```http
PATCH /api/v1/residents/{resident_id}/autonomy
Content-Type: application/json

{
  "enabled": false
}
```

The first wake is scheduled *after* the configured interval; enabling autonomy does not immediately start a model turn. Settings and the next wake time are persisted in House storage.

The response includes:

- `enabled`
- `interval_minutes`
- `timeout_ms`
- `last_wake_at`
- `next_wake_at`
- `last_status`
- `last_error`

## Current limitations

This is the first scheduling milestone, not the complete Resident Autonomy Loop.

- Wake opportunities are periodic only; meaningful House events do not trigger an immediate wake yet.
- A cycle is a bounded planning conversation, not an open-ended work session. Residents can inspect their House goals/tasks and make one planning mutation, but they cannot yet carry out a multi-step project independently.
- A cycle interrupted by shutdown remains represented in House's durable conversation-turn history, but automatic checkpoint-based resumption is not implemented yet.
- There is not yet a dedicated owner UI for autonomy settings; use the authenticated API.
- There is not yet a daily cycle quota. The owner controls frequency with the minimum one-hour interval and must explicitly opt each resident in.

The next autonomy milestone should add durable decision/run records, checkpoint-aware continuation, event-triggered wake opportunities, and stronger per-day resource budgets before expanding what a resident can do.
