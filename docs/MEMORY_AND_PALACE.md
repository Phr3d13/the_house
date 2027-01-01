# House Memory and Memory Palace

## Authority and invariants

House is the authority for resident identity, experience history, derived memory, memory relationships, and resident-specific organization. Clients present and manage House-owned records; they do not own canonical memory state.

Keep three layers distinct:

1. **Experience history** — original conversations/messages, agency activity, work checkpoints, turns, tool outcomes, and other significant events. Existing source records remain authoritative.
2. **Derived memory** — resident-scoped knowledge, preferences, goals, lessons, reflections, and other abstractions. A memory may be corrected or reclassified, but every revision remains inspectable.
3. **Memory Palace presentation** — shelves and detail views over memory records. Palace is a user interface, not a second source of truth.

A derived memory must never replace or silently rewrite its source experience. Residents need both semantic recall (what did I learn?) and episodic recall (what actually happened?). Memory history and relationships preserve uncertainty and disagreement rather than forcing a single answer.

## Memory lifecycle (schema 1.33.0)

The migration is additive. Existing memory IDs, content, resident ownership, metadata, and creation timestamps are preserved. Existing records receive a revision-1 baseline snapshot; they are not reinterpreted or automatically deleted.

The memories row is the current projection. memory_revisions is the append-only history. A correction writes a new revision and updates the projection in one SQLite transaction. Lifecycle transitions also create revisions.

Supported statuses:

- **active** — eligible for ordinary memory search.
- **disputed** — accuracy or interpretation is contested; preserved but excluded from ordinary active recall.
- **archived** — intentionally removed from ordinary recall, but retained and restorable.
- **deleted** — resident-requested reversible soft deletion; content and history remain in House storage.
- **superseded** — another memory explicitly supersedes this record; its history remains available.

A supersedes relationship sets the target memory to superseded. It cannot be silently restored while that relationship remains in place. Physical erasure is deliberately not provided by the resident delete tool. A future owner-level purge policy must be explicit and separate from ordinary correction/deletion.

Every revision records its number, content, type, metadata, status, reason, actor (resident, owner, or house), and evidence IDs. New memory inserts receive a baseline revision through a database trigger. Legacy revision 1 is a migration snapshot, not a claim that House independently verified the original memory.

## Resident capabilities

House exposes resident-scoped operations:

- house_update_memory — revise content/type and optionally replace source evidence; a non-empty reason is required.
- house_dispute_memory, house_archive_memory, house_delete_memory, house_restore_memory — record reversible lifecycle changes.
- house_read_memory_history — inspect prior revisions, actors, reasons, statuses, and evidence IDs.
- house_manage_memory_tags — add, remove, or list structured tags.
- house_link_memories, house_list_memory_links, house_retract_memory_link — create, inspect, and retract typed relationships.
- house_save_memory, house_list_memories, house_search_memories — save, browse, and recall memory.

All operations execute with the authenticated resident identity and enforce ownership at the storage boundary. A resident cannot revise, tag, link, or inspect another resident's private memories.

## Evidence and provenance

source_experience_ids are no longer accepted merely because they are strings. The save and update paths verify every supplied namespaced ID against a canonical House record owned by that resident (or a conversation in which that resident is an accepted participant).

Currently recognized timeline sources are:

- conversation:<id>
- message:<id>
- activity:<id>
- checkpoint:<id>

Fabricated, unknown, malformed, and cross-resident references are rejected. Omission of evidence is still allowed when the supporting event cannot be identified; House must not invent provenance.

Typed memory relationships are resident-owned edges:

supports, contradicts, derived_from, refines, supersedes, related_to, part_of, caused_by, corroborates, expands.

Both endpoint memories must belong to the same resident. Evidence IDs are verified when supplied. Evidential predicates (supports, contradicts, derived_from, refines, supersedes, caused_by, and corroborates) require at least one verified experience ID. Contextual associations (related_to, part_of, and expands) may be recorded without one. Links are idempotent by resident/endpoints/predicate. A superseding link and its target status transition commit together. Retracting the last active superseding link restores its target to active with a new status revision; an older memory cannot be revived while another active superseding link still targets it.

Tags are structured resident-scoped names, not arbitrary freeform metadata prefixes. They are stored separately and included in lexical memory retrieval. They can support resident-defined groupings such as house-tools, people-lore, resident-identity, and evaluation.

## Retrieval

House now provides a small resident-scoped memory bridge in ordinary conversational context; it does not inject every saved memory or replace explicit retrieval.

The context builder loads at most the 1000 most recent active memories for the current resident. A memory tagged `resident-identity` may appear in a small ambient continuity capsule (up to two records). Topic recall ranks the current persisted user message; terse follow-ups borrow only the immediately preceding visible exchange and, when present, the exact active work-run objective/next action. Up to four direct matches and three one-hop related memories can be included. Each item is compact and retains its exact memory ID, revision, timestamps, tags, and source-experience provenance. No memory from another resident, no disputed/inactive record, and no later queued message is eligible.

The shared `searchResidentMemories` path powers both automatic context and `house_search_memories`. Explicit search keeps its broader limits: up to eight lexical seeds and 20 related memories, with relationship context returned separately. Automatic context uses smaller limits. Direct matches and graph neighbors remain distinct; relationship evidence IDs are retained.

Retrieval failures or empty results simply omit the optional memory context and do not prevent an ordinary resident turn. The automatic bridge does not write memories, run a model extraction pass, or change Dreaming. This is lexical plus relationship-assisted retrieval, not embedding/vector semantic search. Synonyms and conceptual matches without shared terms or a recorded edge can still be missed. Local embeddings, temporal fact validity, normalized entity nodes, and deeper graph traversal remain later extensions, not current capabilities.

house_search_experiences remains a separate episodic recall path. Its timeline is a read-only projection of conversation summaries/messages, agency activity, and work checkpoints. Current Dreaming timeline bounds are up to 1000 conversations, 100 recent messages per conversation, 2000 activities, and 2000 checkpoints. It reports source truncation; a no-match result is not proof an event never happened. Tool journals and all turn lifecycle events are not yet a complete, unified append-only experience log.

## Memory Palace

The core server and standalone client Memory Palace surfaces present status, revision, evidence metadata, and tags; allow the owner to revise, dispute, archive, soft-delete, restore, tag, and link records; and provide revision-history and relationship inspection. Owners can also retract erroneous relationships. Residents can browse lifecycle states through house_list_memories using its status filter, including archived, deleted, and superseded records. Both interfaces are clients over the same House API and do not keep independent canonical memory copies. The status filter can show active/disputed, archived, deleted, superseded, or all records.

The Palace currently remains a shelf-and-detail interface. It is not yet a spatial graph canvas, does not provide drag-and-drop relationship editing, and does not yet store custom resident-controlled Palace room layouts. Those are presentation/organization extensions that should build on the same House APIs.

## Migration and safety

- Migration 1.33.0 is additive and keeps existing memory IDs and contents.
- A baseline revision is created for each pre-existing memory; historical provenance is copied as recorded, not independently authenticated.
- Existing save paths and Dreaming writes automatically receive a revision-1 snapshot.
- Resident soft deletion does not physically erase data or evidence. Owner-only API operations provide the current management surface; residents use their capability tools.
- Back up data/house.db before upgrading to a build containing this migration.
- Retrieval is resident-scoped before ranking and graph expansion; no cross-resident edges are allowed by lifecycle operations.
