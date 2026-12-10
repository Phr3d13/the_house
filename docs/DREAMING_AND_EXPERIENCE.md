# House Dreaming and Resident Experience

## Design contract

House owns the canonical experience record. Dreaming is a derived-memory process, never a replacement for conversation history, agency activity, checkpoints, goals, tasks, or turn outcomes.

The initial provider-independent pipeline lives in `src/agency/dreaming.js`. It accepts an immutable, resident-scoped experience snapshot and two injected model-facing operations:

1. `reflectBatch` proposes candidate lessons from bounded batches.
2. `aggregate` consolidates those candidates into a smaller set of durable memories.

Only after every batch and aggregation succeeds does the pipeline append memories to House storage. Every persisted memory uses the `dreaming:<type>` namespace and records source event IDs, reflection time, and schema version in metadata. Proposals without valid source IDs are discarded. The pipeline does not update or delete source experiences.

## Current implementation boundary

This is the first isolated pipeline slice, not yet an automatically scheduled resident feature. It deliberately does not create background model sessions, invoke Letta subagents, select models, alter autonomy settings, or run against live residents. The caller must provide resident-scoped source records and explicit reflection/aggregation callbacks. Runtime integration, durable cursoring, retry/resume, owner-visible review, and resident retrieval tools remain follow-up work.

## Safety and resource bounds

- Default maximum input: 200 experience records.
- Default batch size: 20 records.
- Default reflection concurrency: 2 workers.
- Batch size is capped at 50; concurrency at 4; input count at 1,000.
- Memory content is bounded to 12,000 characters by default.
- Source IDs must be unique and every saved memory must cite at least one ID from the supplied snapshot.
- Source records are cloned and frozen before being passed to reflection workers.
- A failed reflection or aggregation pass persists no memories.
- Reflection output is treated as untrusted model output and is validated before persistence.

## Next integration steps

1. Build a resident-scoped experience snapshot from House activity, autonomy cycle/turn outcomes, checkpoints, and relevant conversation records. Preserve explicit distinctions between scheduled, admitted, dispatched, completed, failed, cancelled, and interrupted.
2. Add durable per-resident reflection cursors and run records so retries do not duplicate lessons or skip unprocessed events.
3. Run reflection in a separate bounded runtime session only when the resident is idle; never share or interrupt an active user-facing or autonomy turn.
4. Add owner-configurable/manual triggers first; only enable automatic dreaming after explicit validation and resource budgeting.
5. Add resident-facing experience retrieval so summaries never become the only path to history.
6. Add review, supersession, and deletion semantics for derived memories while keeping original experience records intact.

## Letta reference

The design borrows the separation of immutable transcript snapshots, bounded reflection batches, independent workers, and a final aggregation pass from Letta's Dreaming architecture. House intentionally retains ownership of resident identity, source history, permissions, scheduling, and memory persistence so the feature remains provider-independent.
