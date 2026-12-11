# Resident autonomy: first wake loop

The first autonomy loop is deliberately conservative. It gives an opted-in resident a periodic opportunity to review their own House goals and tasks, decide whether one useful planning step is warranted, and either make one bounded planning mutation or choose to wait.

It is not continuous inference, background execution of arbitrary work, or unrestricted agent access.

## Safety defaults

- Autonomy is **OFF for every resident by default**.
- The default interval is six hours. The owner may choose 60–1440 minutes.
- Each opportunity has a 60-second default timeout; the owner may choose 1–600 seconds (up to ten minutes). The timeout covers provider send/stream processing, not House queue wait or session setup. Slow local models may need a longer value; a timeout is recorded as a failed cycle and is not automatically retried before the next scheduled wake.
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

## Conversation isolation

Autonomy uses a dedicated House conversation per resident, persisted in that resident's autonomy settings and excluded from ordinary chat listings. It does not append autonomy prompts or responses to the owner's active chat.

The Letta adapter also maps that House autonomy conversation to its own Letta conversation. This second boundary matters because the provider's message history is separate from House's canonical transcript. The isolated Letta conversation belongs to the same resident agent, so the resident's identity and shared memory blocks remain available, but the autonomy prompt history is not part of the owner's ordinary chat context. The mapping is stored in the resident's Letta runtime association and survives House restarts.

Owner-triggered planning cycles use the same isolation. They are planning operations, not ordinary chat messages.

Every ordinary House owner chat also receives its own dedicated Letta conversation, not just chats where House can detect a legacy autonomy prompt. This avoids relying on the House transcript as a complete record of provider-side history: an old or otherwise unrecorded provider turn could contaminate the shared default Letta conversation without being detectable in the current House chat records. On the first dispatch for each House chat, House bootstraps a bounded excerpt of that chat's recent owner/resident messages into the new provider conversation, excluding autonomy prompts and their replies. The bootstrap is recorded only after the provider accepts the dispatch. Subsequent turns resume that chat's dedicated provider conversation. The original House transcripts and the old default Letta conversation are retained; no history is silently rewritten or deleted.

## Prompt delivery versus message history

A durable House user message is not, by itself, evidence that the resident runtime received the prompt. House now tracks the provider dispatch boundary separately on the completed/failed turn response and in the autonomy activity details:

- `not_dispatched`: the runtime failed before the provider send boundary (for example, a preflight/busy rejection).
- `dispatching`: the provider send was initiated, but acceptance has not yet been confirmed.
- `accepted`: the Letta SDK send operation resolved successfully; the prompt was accepted for processing. This does not guarantee that the resident produced a response.
- `uncertain`: send began but did not reach confirmed acceptance, so House cannot safely say whether the provider received it.
- `not_reported`: an adapter did not report dispatch lifecycle callbacks; House does not infer delivery from transcript persistence alone.

The dispatch callbacks are emitted by the Letta adapter at the actual send boundary. The House conversation record remains durable even when dispatch fails, so the owner can see what was attempted without mistaking it for a delivered prompt. A turn can be accepted and still fail later because of a timeout, provider error, or missing assistant response.

## Durable continuity and lifecycle inspection

The current lifecycle implementation extends the original periodic planning loop with a durable resident work stack. Owner messages, tool results, continuations, desires, and intentions are persisted in the resident autonomy settings record. Each claimed item receives a lease and is processed as one bounded House turn.

Autonomous turns remain in a separate internal conversation, but House assembles the work item's source context before inference. When work follows an owner-facing turn, the context package includes the original owner message and the resident's completed response, subject to resident/conversation ownership checks. Persisted image attachments from that exact owner message are also rehydrated ephemerally for relevant follow-up turns; the database remains the durable source and image bytes are not copied into the autonomy transcript.

Residents can manage durable intentions through the House-native `house_manage_intention` capability:

- `create`: establish an objective with a title, description, and next action.
- `update`: revise the objective or next action; House queues another bounded intention slice.
- `complete` / `abandon`: settle the objective and supersede its pending work.
- `list`: inspect active and historical intentions.

The owner can inspect the live lifecycle through the authenticated endpoint:

```http
GET /api/v1/residents/{resident_id}/lifecycle
```

The response includes awake/asleep mode, current phase (considering, acting, reviewing, saving_memory, dreaming, or asleep), current action, active intentions, desires, pending/recent work, session slice counts, wake timestamps, and scheduler admission state. This is an inspection endpoint; it does not change resident state.

The work stack remains authoritative for lifecycle state. The internal autonomy conversation remains separate from owner chat history. Owner interaction and persisted attachments are supplied as bounded context only when a queued work item references that interaction.

## Remaining limitations

- Each inference opportunity is still one bounded work slice. The resident must explicitly choose continuation or sleep; the continuation decision is still parsed from the final response marker and should eventually become a structured runtime result.
- Durable intentions now preserve multi-slice objectives, but there is not yet a full project-management lifecycle that automatically reconciles every task, checkpoint, and intention.
- The memory checkpoint is resident-directed guidance inside a turn. A separate automatically scheduled memory-consolidation phase is not yet implemented.
- Lifecycle state is inspectable through the owner API, but there is not yet a dedicated owner UI showing awake/asleep, current intention, action, and work queue.
- There is not yet a daily inference/action quota. The owner controls autonomy frequency and timeout, and each slice has a bounded tool-mutation allowance.
- Shutdown recovery safely retains durable work and leases, but full semantic checkpoint/resume of a partially completed objective remains an area for further work.

These boundaries keep the current implementation conservative while leaving the resident in control of which objectives are worth pursuing.
