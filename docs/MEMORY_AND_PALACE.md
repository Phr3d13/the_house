# House Memory and Memory Palace

## Core contract

House is the authority for resident memory, experience history, and durable state. User interfaces are clients: they may present, search, and eventually help residents organize memory, but they do not own canonical memory content or resident identity.

Keep three layers distinct:

1. **Experience history** — immutable records of conversations, turns, work, decisions, tool outcomes, checkpoints, and significant events.
2. **Derived memory** — resident-scoped knowledge, preferences, goals, lessons, reflections, and other durable abstractions with provenance back to source experiences.
3. **Memory Palace presentation** — a resident-facing spatial organization and navigation layer over House memory. Palace layout must eventually be persisted by House, not browser-local state.

A derived memory must never replace or silently rewrite its source experience. Residents need both semantic recall (what did I learn?) and episodic recall (what actually happened?).

## Current retrieval implementation

- Memory writes from resident-directed saves and Dreaming persist to the same resident-scoped `memories` table. Dreaming provenance is retained in `metadata.source_ids` and `metadata.dreaming_type`.
- Memory search uses bounded lexical token matching and relevance ranking. Query terms need not be adjacent; exact phrase matches receive a ranking bonus. This is not vector or semantic search.
- `house_search_memories` searches up to the 1000 most recent records for that resident and returns relevance details plus complete stored provenance metadata.
- `house_list_memories` provides resident-scoped offset pagination, stable ordering, IDs, timestamps, types, content, and provenance. It is the browse path when a resident has no distinctive search phrase.
- `house_search_experiences` applies the same lexical ranking to a broader bounded projection of original chat messages, autonomy conversations, summaries, agency activity, and work checkpoints. Current search bounds are 500 conversations, 100 recent messages per conversation, 1000 activity records, and 1000 checkpoints. The result reports whether any source reached its bound.
- The owner-facing memory API already supports offset pagination; the Memory Palace remains a read-only presentation layer.
- Memory and experience retrieval are on-demand tools. Saved memories are deliberately not injected into every ordinary conversation prompt, so memory policy does not continually steer conversational style.
- All resident-facing retrieval is bound to the authenticated resident and uses read-only capability authorization.

## Remaining retrieval limitations

- Lexical retrieval is not semantic/vector retrieval; synonyms and conceptual associations without shared terms may not match.
- Memory search examines at most the 1000 most recent records. A truncated result is explicitly marked.
- Experience history is a bounded projection over existing canonical records, not a complete append-only event store. Older messages within a conversation are omitted beyond the per-conversation message bound.
- Tool execution journal records are not yet a dedicated searchable experience source.
- Palace spatial organization and resident-controlled layout are not implemented.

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
