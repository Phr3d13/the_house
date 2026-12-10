# House Dreaming and Resident Experience

## Design contract

House owns the canonical experience record. Dreaming is a derived-memory process, never a replacement for conversation history, agency activity, checkpoints, goals, tasks, or turn outcomes.

The initial provider-independent pipeline lives in `src/agency/dreaming.js`. It accepts an immutable, resident-scoped experience snapshot and two injected model-facing operations:

1. `reflectBatch` proposes candidate lessons from bounded batches.
2. `aggregate` consolidates those candidates into a smaller set of durable memories.

Only after every batch and aggregation succeeds does the pipeline append memories to House storage. Dreaming-derived memories use the canonical House `working_note` type (the database enforces a fixed top-level type vocabulary) and retain their semantic subtype in `metadata.dreaming_type`. They also record source event IDs, reflection time, and schema version in metadata. Proposals without valid source IDs are discarded. The pipeline does not update or delete source experiences.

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

## Resident experience timeline first slice

House exposes a bounded read-only projection at `GET /api/v1/residents/{resident_id}/experiences`. It combines resident-owned conversation summaries and messages (including internal autonomy conversations), agency activity, and work checkpoints. Results carry stable namespaced IDs, source record IDs, source kinds, timestamps, and source metadata. Pagination and source fetches are bounded; resident ownership is applied at every source query.

This is a projection over existing canonical House records, not a second mutable transcript store. It does not yet include every durable turn/tool lifecycle event or guarantee that every significant runtime event has a source record. Dreaming must not treat missing timeline coverage as proof that an event did not happen.

## Memory Palace first slice

The web client includes a resident-scoped Memory Palace view over actual House memory records. It groups saved memories into shelves, supports literal text search through content and metadata, and displays Dreaming provenance when present. It is deliberately read-only: memory content remains House data, not UI-owned state. This first view is a functional window, not yet a resident-editable spatial environment.

The resident memory list API accepts an optional `search` query. Search is constrained by resident ID in SQL and matches memory content or JSON metadata.

House context assembly now includes up to eight recent prior episodic records for runtimes that explicitly request House context. It excludes the active conversation (already present as turn history), limits each record's content, and omits non-user/assistant transcript messages. Both the native House text runtime and the Letta adapter opt into this House-owned context package. The Letta adapter sends a bounded JSON envelope of derived memories, goals, tasks, conversation summary, and recent experiences alongside the owner's current message; it does not replay House conversation history because the active Letta conversation already carries its own transcript. The provider-side context envelope is not written into House's canonical user-message record. This is recent-event continuity, not yet relevance-ranked recall across the full history.

## Next integration steps

1. Expand the resident-scoped timeline to include durable turn and tool lifecycle records, preserving explicit distinctions between scheduled, admitted, dispatched, completed, failed, cancelled, and interrupted.
2. Add durable per-resident reflection cursors and run records so retries do not duplicate lessons or skip unprocessed events.
3. Run reflection in a separate bounded runtime session only when the resident is idle; never share or interrupt an active user-facing or autonomy turn.
4. Add owner-configurable/manual triggers first; only enable automatic dreaming after explicit validation and resource budgeting.
5. Add relevance-ranked resident-facing experience retrieval so summaries and recent-event context never become the only path to history.
6. Add review, supersession, and deletion semantics for derived memories while keeping original experience records intact.

## Letta reference

The design borrows the separation of immutable transcript snapshots, bounded reflection batches, independent workers, and a final aggregation pass from Letta's Dreaming architecture. House intentionally retains ownership of resident identity, source history, permissions, scheduling, and memory persistence so the feature remains provider-independent.
