# House Memory and Memory Palace

## Core contract

House is the authority for resident memory, experience history, and durable state. User interfaces are clients: they may present, search, and eventually help residents organize memory, but they do not own canonical memory content or resident identity.

Keep three layers distinct:

1. **Experience history** — immutable records of conversations, turns, work, decisions, tool outcomes, checkpoints, and significant events.
2. **Derived memory** — resident-scoped knowledge, preferences, goals, lessons, reflections, and other durable abstractions with provenance back to source experiences.
3. **Memory Palace presentation** — a resident-facing spatial organization and navigation layer over House memory. Palace layout must eventually be persisted by House, not browser-local state.

A derived memory must never replace or silently rewrite its source experience. Residents need both semantic recall (what did I learn?) and episodic recall (what actually happened?).

## First implementation slice

- The existing resident memory API supports bounded literal search over memory content and metadata.
- Search remains resident-scoped in the SQL predicate.
- The web client has a read-only Memory Palace view grouped into shelves by canonical memory type.
- A bounded, read-only resident experience timeline projects original conversation messages, conversation summaries, agency activity, and work checkpoints through `GET /api/v1/residents/{id}/experiences`.
- Both native House-text and Letta-backed turns now opt into House-owned context assembly. House injects bounded derived memories, active goals/tasks, a conversation summary, and recent prior experiences into the model request. The active House conversation history is not replayed into Letta because Letta already maintains that provider conversation; the canonical House user message remains unchanged. The Letta adapter labels the JSON context as background information and appends it to the same provider message as the owner's input.
- Timeline entries retain stable source IDs and source-kind metadata; the endpoint enforces resident scope and bounded pagination.
- Dreaming-derived memories use the canonical `working_note` type and carry their semantic subtype in `metadata.dreaming_type`.
- Dreaming provenance remains in `metadata.source_ids`.

## Explicitly not implemented yet

- A new unified append-only experience store or automatic capture of every possible event; the timeline is currently a projection over existing canonical records.
- Resident-facing episodic retrieval across original conversations, turns, activity, checkpoints, and tool results.
- Background Dreaming scheduling, durable cursors, idempotency, retries, or review workflow.
- Editable resident-controlled spatial arrangements or persistent Palace rooms/locations.
- Relevance-ranked episodic search across the full original history; the current context slice is recent-event recall, not semantic retrieval.
- Automatic injection of retrieved derived memories into every runtime turn; this first context integration applies to runtimes that explicitly request House context.

## Design requirements

- Preserve source records and stable IDs.
- Every derived memory should carry provenance and uncertainty where applicable.
- Retrieval must enforce resident ownership before ranking or returning results.
- Memory writes and Palace layout changes must be House API operations, not browser-only state.
- Search and retrieval should be bounded, paginated, and resource-aware.
- Reflection failures must never delete or hide source experiences.
- Shared-memory visibility is governed by House permissions.
- Client changes must not interrupt live runtime sessions or autonomy.

## Planned progression

1. Expand timeline coverage to durable conversation turns, tool outcomes, and other significant event sources, with explicit lifecycle distinctions.
2. Expand recent episodic context into relevance-ranked resident recall, then add hybrid memory retrieval.
3. Add durable Dreaming runs, cursors, retry safety, and manual owner-controlled triggering.
4. Add House-owned Palace layout records and resident-authorized organization operations.
5. Expand the Palace from 2D shelves to richer spatial clients while preserving the same APIs.
