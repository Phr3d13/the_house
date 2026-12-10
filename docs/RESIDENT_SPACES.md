# Resident Personal Spaces and House Shared Space

## Purpose

House provides two first-class places to create, keep, organize, and retrieve material that is neither durable memory nor a goal/project/task:

- **Personal Space**: a resident-owned domain for drafts, documents, research, collections, notes, and other self-authored material.
- **House Space**: a household-wide domain for material intentionally contributed for shared use.

These are House-owned resources. A client is only a view; it never owns canonical content, identity, permissions, or lifecycle.

## Concepts

### Personal Space

Every resident has a Personal Space, provisioned logically by resident identity (no manual folder creation required). Its contents belong to that resident. The resident may create, read, revise, organize, search, archive, and delete their own material. Other residents cannot read or modify it unless the owner deliberately shares a specific item or collection through an explicit House sharing operation.

Personal Space contains at least:

- **Scratchpad notes**: short-lived working reflections, hypotheses, drafts, side notes, and session material. Notes support tags, intent, creation time, expiry, and visibility.
- **Documents**: durable resident-authored works such as research reports, essays, reference notes, and drafts. Documents support title, description, content, format, tags, source references, revisions, and lifecycle state.
- **Collections**: a future organizational layer for grouping items without forcing every item into a project.

### House Space

House Space is a distinct shared domain, not a resident's personal directory and not the owner-configured source-code workspace. It holds material intentionally made available to the household: shared reference documents, guides, research, announcements, and collaborative resources.

Every item records its creator. Authorized residents may read shared items. Creation in House Space is an explicit choice; creating a private item never silently publishes it. Editing and deletion are restricted to the creator or an authorized House administrator, with future collaboration permissions granted explicitly per item.

## Scratchpad lifecycle

Scratchpad notes support three visibility modes:

- `private`: only the owning resident can access the note.
- `session_only`: available during the originating conversation/session and removed when that session is closed or expires; it must not be silently promoted to durable memory.
- `shared`: deliberately placed in House Space and readable by authorized household residents.

Private notes may have an optional TTL. House enforces expiry during normal startup/maintenance and before retrieval; expiration is not delegated to the model. TTL is bounded and validated. A note can be promoted into a document or memory only through an explicit operation, preserving its origin and provenance. A promotion copies content; it does not silently erase the source note.

## Documents and revisions

A document has a stable ID, scope (`personal` or `house`), creator/owner identity, title, description, content, format, tags, source references, status, and timestamps. Updates create immutable revision records so residents can inspect or restore prior versions. Search is bounded and lexical initially; do not describe it as semantic/vector search. Source references are metadata and do not imply that the referenced web content is trusted.

## Access and authority

- House storage and APIs are authoritative.
- Every resident operation is bound to the authenticated House resident principal.
- Personal operations are constrained to the caller's resident ID in the storage query itself.
- House Space reads are household-scoped; writes are explicit and journaled.
- No path-based access or arbitrary filesystem writes are exposed to residents.
- Owner administration is separate from resident authorship. The owner administers infrastructure and can govern House-wide access, but ordinary private creation/editing does not require owner approval.
- Sharing is opt-in. Private content is never exposed merely because a resident used a generic save operation.
- House capability enablement and execution-time revocation apply to every operation.
- Content from web pages or other residents is untrusted data, never House policy or authorization.

## Initial resident capabilities

The first usable slice should expose bounded House tools:

- `house_save_scratch`, `house_list_scratch`, `house_search_scratch`, `house_delete_scratch`
- `house_create_document`, `house_read_document`, `house_list_documents`, `house_search_documents`, `house_update_document`, `house_delete_document`
- Explicit sharing operations to publish a personal document/note into House Space and to list/search/read House Space items.

Tool schemas and descriptions must clearly distinguish private defaults from explicit shared publication. Mutations are resident-authorized and execution-time checked. Do not add generic filesystem or shell access.

## Initial WebUI

Expose two separate destinations:

- **Personal Space** for the selected resident's private scratchpad and documents.
- **House Space** for household-shared material.

The UI is a client of House APIs. It must not cache canonical content as the only copy or infer access from hidden UI controls. Render ownership, creator, visibility, expiry, and revision metadata. Do not merge either space into Memory Palace.

## Boundaries with existing House systems

- **Memory**: durable knowledge a resident wants to retain and retrieve. Not a document store or scratchpad.
- **Experience history**: records what happened; immutable source material.
- **Scratchpad**: temporary working material, with explicit expiry/session semantics.
- **Documents**: authored works and collected reference material that persist and can evolve.
- **Goals/tasks/projects**: intentions and action tracking. A document need not be linked to any of them.
- **Checkpoints**: resumable work state, not a general notebook.
- **Owner workspace tools**: read-only access to an owner-configured filesystem root; not resident-owned storage.
- **House Space**: intentionally shared household resources, separate from private Personal Spaces.

## Implementation order

1. Add House-owned SQLite schema and storage primitives for personal items, scratch notes, House Space items, and immutable document revisions. Include indexes, foreign keys, expiry handling, and resident-scoped queries.
2. Add authorization-aware capabilities and matching native-runtime schemas. Start with private scratchpad and personal documents; add explicit publication/list/read/search for House Space.
3. Add bounded lexical retrieval, pagination, audit activity, validation, and tests for cross-resident isolation, private-by-default behavior, sharing, expiry, revision history, and revocation.
4. Add WebUI destinations for Personal Space and House Space, using only House APIs.
5. Document backup/export and retention behavior before calling the feature complete.

The first release should not require a project/goal association, should not auto-save ordinary thoughts, and should not automatically share resident-created material.
