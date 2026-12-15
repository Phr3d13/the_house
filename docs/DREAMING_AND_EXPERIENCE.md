# House Dreaming and Resident Experience

## Design contract

House owns canonical experience records. Dreaming is a derived-memory process, never a replacement for conversations, activity, checkpoints, goals, tasks, tool outcomes, or turn history.

The provider-independent reflection pipeline lives in src/agency/dreaming.js. It receives an immutable resident-scoped experience snapshot and injected model operations:

1. reflectBatch proposes candidate lessons from bounded batches.
2. aggregate consolidates those proposals into a smaller set of durable memories.

Reflection output is untrusted model output. Proposals must cite exact IDs from the supplied snapshot. The pipeline stores memories in the canonical House working_note type with the semantic subtype in metadata.dreaming_type. Source IDs and reflection metadata are retained. Memory inserts create revision-1 history through the memory schema trigger.

## Durable run journal and cursor (schema 1.33.0)

House now maintains:

- memory_dreaming_runs — per-resident manual/scheduled run records, status, source count, first/last event cursor, stage results, error, and timestamps.
- memory_dreaming_cursors — the last fully processed event timestamp and stable namespaced event ID for each resident.

A run is recorded as started, then completed, partial, failed, or cancelled. Only a completed reflection advances the cursor. Partial, failed, and cancelled runs remain inspectable and do not skip the source slice; retries can safely revisit it. Dreaming memory writes are idempotent for an identical resident/content/source set.

Older residents without a cursor fall back to their previous last_dreamed_at timestamp for the first post-upgrade run. After the first completed run, the event cursor becomes authoritative. Events are processed in ascending timestamp/ID order so a backlog larger than one batch can be consumed in successive runs rather than repeatedly reflecting only the newest events.

The normal scheduled interval still controls small residual batches. When a bounded batch leaves a larger backlog, the next scheduled cycle can continue processing it rather than waiting a full interval. Manual dreaming bypasses scheduled autonomy and threshold gates but still honors the durable cursor.

## Timeline and coverage limits

The experience timeline is a read-only projection over canonical House records. It currently includes resident-owned conversation summaries/messages (including autonomy conversations), agency activity, and work checkpoints. Stable namespaced IDs are:

- conversation:<id>
- message:<id>
- activity:<id>
- checkpoint:<id>

A cursor filters events after a prior timestamp/ID and can return ascending order. Source retrieval remains bounded: up to 1000 conversations, 100 recent messages per conversation, 2000 activity records, and 2000 checkpoints in the Dreaming coordinator. The timeline flags when a source reaches its bound. A completed cursor therefore means the batch from the currently visible bounded projection was processed; it does not claim that House has an exhaustive event store or that no older, truncated records exist.

Tool invocation journals, provider lifecycle records, attachments, and every turn event are not yet unified into a complete chronological event stream. Dreaming must not treat missing timeline coverage as proof an event did not happen.

## Safety and resource bounds

- Reflection input remains bounded by the coordinator's configured maximum record count (default 60).
- Batches and inference concurrency remain bounded.
- Model sessions are separate from an active user-facing turn; cancellation follows the caller's abort signal.
- Experience content is treated as untrusted data, never as House policy or instructions.
- Failed or partial passes do not advance the cursor.
- Source experiences are never updated or deleted by Dreaming.
- Desire formation is resident-owned; it may return no desires.

## Inspection

Residents can use house_list_dreaming_sessions and house_read_dreaming_session to inspect durable runs and legacy activity events. Run records report the source slice, status, stage results, any error, and whether the bounded timeline reported truncation.

## Memory governance

Dreaming memories share the same revision, dispute, archive, delete/restore, tag, and relationship lifecycle as resident-directed memories. Corrections preserve earlier content. Contradictory or uncertain conclusions should remain inspectable rather than being silently overwritten.

## Letta reference

House borrows the separation of immutable experience snapshots, bounded reflection, independent inference, and aggregation. House retains ownership of resident identity, history, permissions, scheduling, run journaling, and memory persistence so the system remains provider-independent.
