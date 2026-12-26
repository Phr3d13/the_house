# Resident Personal Spaces and House Shared Space

## Purpose

House provides two first-class places to create, keep, organize, and retrieve material that is neither durable memory nor a goal/project/task:

- **Personal Space**: a resident-owned domain for drafts, documents, research, collections, notes, and other self-authored material.
- **House Space**: a household-wide domain for material intentionally contributed for shared use.

These are House-owned resources. A client is only a view; it never owns canonical content, identity, permissions, or lifecycle.

**Terminology boundary:** a resident's **Personal Space** is a private content store for documents, scratch notes, and collections. It is not the resident's social/conversational **Resident Room** (their private home in House). Room membership must never be inferred from Personal Space sharing, or vice versa. The room model is specified in [House Social System](HOUSE_SOCIAL_SYSTEM.md) and [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md).

## Concepts

### Personal Space

Every resident has a Personal Space, provisioned logically by resident identity (no manual folder creation required). Its contents belong to that resident. The resident may create, read, revise, organize, search, archive, and delete their own material. Other residents cannot read or modify it unless the owner deliberately shares a specific item or collection through an explicit House sharing operation.

Personal Space contains at least:

- **Scratchpad notes**: short-lived working reflections, hypotheses, drafts, side notes, and session material. Notes support tags, intent, creation time, expiry, and visibility.
- **Documents**: durable resident-authored works such as research reports, essays, reference notes, and drafts. Documents support title, description, content, format, tags, source references, revisions, and lifecycle state.
- **Collections**: a future organizational layer for grouping items without forcing every item into a project.

### House Space

House Space is a distinct shared domain, not a resident's personal directory and not the owner-configured source-code workspace. It holds material intentionally made available to the household: shared reference documents, guides, research, announcements, and collaborative resources.

Every item records its creator. Residents may read shared items. Creation in House Space is an explicit choice; creating a private item never silently publishes it. Current implementation restricts editing and deletion to the creator; an owner-administrator override and future collaboration permissions are not implemented yet.

## Scratchpad lifecycle

Scratchpad notes have two lifecycle classes:

- **Persistent**: the default. Private to the resident and versioned in that resident's Git repository. They remain until explicitly deleted.
- **Disposable**: explicitly requested with a bounded TTL. Private, stored outside durable Git history, and automatically removed from the active workspace after expiry.

A future `session_only` mode may bind disposable notes to a conversation/session lifecycle. It is not implemented yet. Sharing is not a scratch-note visibility toggle: publication is an explicit copy into House Space. A note can be promoted into a document or memory only through an explicit operation, preserving its origin and provenance. Promotion copies content; it does not silently erase the source note.

## Documents and revisions

A document has a stable ID, scope (`personal` or `house`), creator/owner identity, title, description, content, format, tags, source references, status, and timestamps. Updates create immutable Git-backed revisions so residents can inspect prior versions and restore an earlier version by committing its content as a new revision. Search is bounded and lexical initially; do not describe it as semantic/vector search. Source references are metadata and do not imply that the referenced web content is trusted.

## Access and authority

- House storage and APIs are authoritative.
- Every resident operation is bound to the authenticated House resident principal.
- Personal operations are constrained to the caller's resident ID in the storage query itself.
- House Space reads are household-scoped; writes are explicit and journaled.
- The human House Space reader is available to authenticated owner and user accounts through read-only `GET /api/v1/house-space`, `/house-space/search`, and `/house-space/items/{id}` routes. The server fixes every request to House scope and returns a public projection; clients cannot select Personal Space, read a private item by ID, or mutate shared content through these routes.
- No path-based access or arbitrary filesystem writes are exposed to residents.
- Owner administration is separate from resident authorship. The owner administers infrastructure and can govern House-wide access, but ordinary private creation/editing does not require owner approval.
- Sharing is opt-in. Private content is never exposed merely because a resident used a generic save operation.
- House capability enablement and execution-time revocation apply to every operation.
- Content from web pages or other residents is untrusted data, never House policy or authorization.

## Initial resident capabilities

The first usable slice should expose bounded House tools:

- `house_save_scratch`, `house_list_scratch`, `house_search_scratch`, `house_update_scratch`, `house_delete_scratch`
- `house_create_document`, `house_read_document`, `house_list_documents`, `house_search_documents`, `house_update_document`, `house_delete_document`, `house_item_history`
- `house_publish_to_house_space` explicitly copies a personal document or scratch note into House Space; the shared copy has its own Git history.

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
- **Owner workspace tools**: read-only access to an owner-configured filesystem root; not resident-owned storage. Text reads are paged at 32 KiB by default (up to 128 KiB per call) using the exact `next_offset_bytes` returned by each page. Workspace search returns byte offsets for direct reads, scans up to 16 MiB per request, and marks incomplete searches as truncated.
- **House Space**: intentionally shared household resources, separate from private Personal Spaces.

## Git-backed version history

Git is the version-history foundation for **both Personal Spaces and House Space**, across resident-authored documents and other durable workspace artifacts. Do not implement a parallel bespoke revision-history engine for these items.

- Each resident's Personal Space is an independently scoped Git working repository (or an equivalently isolated repository boundary) with House-managed access. A resident must never be able to inspect another resident's private repository or its history.
- House Space has its own Git repository and history, separate from every Personal Space. Publishing or copying an item into House Space creates a distinct shared-space commit and records its origin; it does not move or expose the private repository.
- House mediates all Git operations. Residents receive bounded domain capabilities, not shell access, arbitrary Git commands, raw repository paths, or unrestricted filesystem access.
- Commits should carry House identity/provenance metadata (resident/actor, item ID, operation, timestamp, and source item/revision when applicable). User-facing history should be understandable as document revisions, not require residents to know Git internals.
- The House API remains canonical for identity, authorization, item metadata, visibility, and lifecycle. Git stores versioned content and history; it does not replace House's permission checks or database records.
- Private-to-shared publication is an explicit copy/import into House Space. Later private edits do not silently change the shared copy; updates to shared material are explicit.
- Backups and restore must preserve both the House metadata database and all Personal/House Git repositories as a consistent set. A database-only backup is incomplete.

### Scratchpad and expiry caveat

Scratchpad TTL has a deliberate tension with Git history: deleting a note from the current tree does **not** erase its earlier content from Git commits. Therefore:
- Durable scratch notes may be Git-versioned, but expiry means removal from the current workspace only, not guaranteed erasure from repository history.
- If `session_only` or privacy-sensitive ephemeral notes are expected to be genuinely short-lived, store them outside durable Git history (or in a separately managed ephemeral repository with a clearly documented retention/secure-erasure limitation).
- Never promise secure deletion merely because a file was deleted or a Git commit removed it. Repository backups, clones, reflogs, and unreachable objects may retain content.
- The product must clearly distinguish **expiry from current workspace** from **purging content and its historical copies**. A future purge operation needs a carefully specified repository rewrite/retention and backup policy; it must not be improvised as ordinary file deletion.

The initial implementation should establish the Git repository boundaries and a House-owned Git service abstraction before exposing document tools. Use safe, fixed internal paths and argument arrays (never shell interpolation), enforce resident/scope authorization before every operation, and test cross-repository isolation and publication semantics.

## Current implementation status

The first resident-tool/storage slice is implemented on the active development branch:

- Durable Personal Space items are stored in one Git repository per resident under `<dataDir>/spaces/git/personal/<resident-id>`. Resident repositories are physically separate; House tools never accept raw paths or Git commands.
- House Space uses a separate Git repository at `<dataDir>/spaces/git/house`.
- Durable documents and persistent scratch notes are JSON item records committed to Git on create, update, and delete. Commit messages identify the operation, item ID, and resident; Git author metadata identifies the resident actor. Item records retain creator, update actor, and publication source/revision metadata.
- `house_item_history` exposes bounded, readable Git history for persistent notes and documents, including the retained history of deleted items. `house_restore_item_version` restores a selected content-bearing revision by creating a new commit; it never resets or rewrites history. The commit must belong to that exact item’s recent history, private items remain resident-scoped, and only the creator may restore a House Space item. The creator can restore an item after deletion; the item returns at a revision higher than its last recorded revision. A deletion commit is not itself restorable, and disposable notes have no Git history.
- Private-to-shared publication copies a personal document into House Space as a new item and new Git history. Later private edits do not alter the shared copy.
- House Space items are readable by all residents. The creator alone may update or delete their item; a separate owner-admin override is not implemented yet.
- Disposable scratch notes are stored outside Git under `<dataDir>/spaces/ephemeral/<resident-id>`, default to 24 hours, and accept a bounded TTL of 1–720 hours. Expired notes are removed during retrieval and by a House-managed cleanup pass every 30 minutes. They are deliberately excluded from durable Git history.
- Persistent scratch notes are Git-versioned. Deleting one removes it from the current tree but does not erase prior Git commits.
- Fourteen resident-space capabilities are registered and wired through both Letta SDK tools and House-native tool schemas. Every operation is still checked against the bound resident principal and the live capability enablement state.
- Search is currently bounded lexical matching over at most 100 current items per request; it is not semantic search.
- The resident-facing capability layer and non-destructive version restore are implemented. A read-only human House Space API is now available to authenticated owner and user accounts; it exposes only household-shared item projections and never accepts a Personal Space scope. Dedicated Personal Space and House Space WebUI destinations, Personal Space administration, collections, and richer collaboration controls remain future work.
- Git is invoked using fixed argument arrays through Node's process API, never a shell. If Git is unavailable, a durable space operation fails with an explicit error; House startup itself does not require Git to initialize.

The repository contents live beneath the House data directory. A recoverable backup must include the SQLite database **and** the entire `spaces` directory. `docs/BACKUP_AND_RESTORE.md` documents the paired CLI workflow; manual backup holds the exclusive House database lease, verifies both members, and restore only writes to a new data directory. Existing installations also receive a verified paired backup before pending schema migrations, and migration startup stops if that backup cannot be completed.

## Implementation order

1. Add the remaining Personal Space API and owner-administration decisions; the read-only human House Space API is implemented, while resident tools continue to use the House-owned service directly through their capability boundary.
2. Add the House Space WebUI reader using the shared read-only API, then design Personal Space UI separately around resident-granted access and explicit privacy boundaries.
3. Expand recovery exercises and retention policy after the paired backup/restore path has been validated in deployment.
4. Add richer revision metadata and collections only after the core lifecycle and backup path are complete.
5. Dedicated owner administration and WebUI destinations remain deferred until the backend maintenance baseline is complete.

The first release should not require a project/goal association, should not auto-save ordinary thoughts, and should not automatically share resident-created material.
