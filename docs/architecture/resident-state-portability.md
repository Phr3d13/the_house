# Resident-state snapshots and portability

**Status:** Phase 1 contract and inventory  
**Contract:** `the-house/resident-state`, format version `1`  
**Schema baseline:** House `1.44.0`, repository commit `21645e8fed57a0980fa55ab4f8d60953fb608686736cd139597751fede4bb5e8`

This document and `src/continuity/resident-state-contract.js` define the first shared contract for intelligent resident snapshots and resident import/export. They are an inventory and allowlist, not an importer, exporter, snapshot scheduler, or database migration.

## 1. Two artifacts, one identity model

Snapshots and exports share the envelope format and source-identity rules, but have different purposes and payload sizes.

| Artifact | Purpose | Payload |
|---|---|---|
| `resident_snapshot` | Resume meaningful work after interruption, rest, or restart | Compact semantic continuity state plus references to canonical House records |
| `resident_export` | Transfer a resident between House databases | Full portable resident identity, memories, history, work state, and eligible relationships |

A snapshot is not a database backup. An export is not a House backup. Neither artifact transfers destination authority.

### Envelope shape

The v1 envelope has the following conceptual structure:

```json
{
  "format": "the-house/resident-state",
  "format_version": 1,
  "artifact_kind": "resident_snapshot",
  "artifact_id": "stable-artifact-id",
  "created_at": "ISO-8601 timestamp",
  "source": {
    "house_instance_id": "source House UUID or null",
    "schema_version": "source schema version or null",
    "resident_id": "source resident ID"
  },
  "resident": {
    "source_id": "source resident ID",
    "display_name": "resident display name"
  },
  "continuity": {},
  "collections": {},
  "references": [],
  "assets": [],
  "provenance": {}
}
```

The fields are a contract shape, not a finalized JSON Schema. In v1:

- `format`, `format_version`, `artifact_kind`, `artifact_id`, `created_at`, `source`, and `resident` are required.
- Snapshots populate `continuity` and may include an empty `collections` object. They do not copy complete canonical histories.
- Exports populate typed collection sections. Each section is an array of records projected from the allowlisted source tables.
- `references` records typed source identities that need mapping; it must not silently turn source IDs into destination authorization.
- `assets` contains content-addressed binary attachment descriptors. Large binary content may be stored alongside the JSON manifest in a package.
- `provenance` records source House/schema identity, import/export lineage, and source references. It must not contain secrets or credentials.

The serialized representation is JSON-safe. It must not contain functions, runtime objects, open handles, provider sessions, or private model reasoning traces.

## 2. Snapshot contract

A snapshot is a compact statement of the resident's explicit work state, not a transcript dump and not a model's hidden reasoning.

The `continuity` section should contain:

- Current objective(s) and their owning goal/task/work-run references.
- Current phase and concise progress summary.
- Completed milestones and significant findings.
- Decisions and their recorded rationale.
- Current plan or approach.
- Unresolved questions and blockers.
- Next concrete action.
- Relevant canonical memory, conversation, turn, work-run, and work-checkpoint IDs.
- The snapshot trigger/reason and the source-event high-water mark it covers.

Only explicit conclusions, findings, decisions, and task state may be recorded. Do not capture hidden chain-of-thought or private scratch reasoning.

### Snapshot source inventory

The snapshot service reads canonical state from:

- `residents` (identity projection only).
- `memories` (relevant memory references and current facts).
- `house_goals`, `house_tasks`, and `house_projects`.
- `house_agency_activity`.
- `house_work_checkpoints` and `house_work_runs`.
- `conversations`, `conversation_messages`, and `conversation_turns` when relevant to the active objective.
- `house_runtime_events` for provenance and a source high-water mark only.

The snapshot does not copy these tables. Canonical rows remain authoritative. If a snapshot disagrees with the referenced records, House must reconcile from canonical records rather than trusting the snapshot blindly.

### Activity policy

Snapshot generation is event-driven and coalesced:

1. A meaningful event marks the resident's continuity state dirty.
2. Repeated events for that resident are coalesced.
3. A low-priority snapshot job runs at a safe boundary.
4. The result records the source event boundary it covers.
5. Newer events leave the resident dirty for a later checkpoint.

Meaningful triggers include a significant decision or discovery, objective/approach change, completed work phase, completed work-run slice, newly identified blocker, and interruption/yield with unsaved progress. Ordinary conversation turns and ordinary tool calls are not triggers by themselves.

Eligibility is activity-based, not resident-count-based. Actively working residents are eligible; recently used idle residents are snapshotted only when meaningful state is dirty; dormant residents are not polled or routinely snapshotted. Sidebar `Visible` is a hint only. Hidden residents with active work or pending recovery remain eligible.

## 3. Export collection inventory

The executable allowlist is `RESIDENT_STATE_EXPORT_COLLECTIONS` in `src/continuity/resident-state-contract.js`. It is intentionally divided by domain.

| Collection | Tables | Export policy |
|---|---|---|
| Identity | `residents` | Export an explicit identity projection; never copy the whole row or raw `state` / `runtime_info` blindly |
| Memories | `memories`, `memory_revisions`, `memory_tags`, `memory_tag_assignments`, `memory_links` | Preserve current memory state, revision history, tags, and typed links |
| Conversations | `conversations`, `conversation_messages`, `conversation_turns`, `conversation_message_attachments`, `house_conversation_participants` | Preserve eligible transcripts, turn metadata, attachments, and typed participant references; external participants require mapping |
| Planning | `house_goals`, `house_tasks`, `house_projects`, `house_project_members`, `house_agency_activity` | Preserve goals/tasks/projects and resident activity; project owner/member references must map |
| Work | `house_work_checkpoints`, `house_work_runs`, `house_work_run_interjections` | Preserve continuity and work history, but never resume work automatically |
| Relationships | `house_relationships`, `house_shared_conversations`, `house_shared_conversation_members`, `house_shared_messages` | Preserve resident-to-resident relationships and shared resident conversation history when participant mapping is complete |

`RESIDENT_STATE_EXPORT_TABLES` is the flattened, unique export allowlist. The contract test verifies that every listed table exists in the baseline schema migrations and that excluded/conditional tables do not leak into the allowlist.

### Identity projection

The current `residents` row contains identity fields alongside operational state:

- `id`, `name`, and `system_prompt` are source identity inputs.
- `state` is a mixed JSON field and must be projected through a reviewed allowlist. Do not serialize it wholesale.
- `status`, `status_reason`, `status_updated_at`, shutdown/heartbeat/crash fields, and `runtime_info` are destination/runtime lifecycle state, not portable identity.
- The resident's autonomy settings live separately under the `resident_autonomy:<resident-id>` House settings key. They are destination-owned and are not exported.

A preferred model may be retained as a non-binding preference only after it is extracted from a safe, provider-neutral field. The destination must validate model availability and must not import endpoints, credentials, provider sessions, or runtime associations.

### Memory dependency graph

| Table | Direct references |
|---|---|
| `memories` | `resident_id → residents.id` |
| `memory_revisions` | `memory_id → memories.id`; `resident_id → residents.id` |
| `memory_tags` | `resident_id → residents.id` |
| `memory_tag_assignments` | `resident_id → residents.id`; `memory_id → memories.id`; `tag_id → memory_tags.id` |
| `memory_links` | `resident_id → residents.id`; `source_memory_id/target_memory_id → memories.id` |

Memory IDs, revision order, tag assignments, and links must remain internally consistent after any ID remapping.

### Conversation dependency graph

| Table | Direct references |
|---|---|
| `conversations` | `resident_id → residents.id` (nullable for social-direct threads); `room_id → rooms.id` |
| `conversation_messages` | `conversation_id → conversations.id` |
| `conversation_turns` | `resident_id → residents.id`; `conversation_id → conversations.id`; user/assistant message IDs → `conversation_messages.id` |
| `conversation_message_attachments` | `message_id → conversation_messages.id` |
| `house_conversation_participants` | `conversation_id → conversations.id`; participant identity is polymorphic (`user` or `resident`) and has no actor FK |

A transcript can be retained as private resident history without recreating a source human account or granting that person access in the destination. Import previews must show unmapped participants. Only an explicit mapping to an existing destination user may recreate a human participant membership. It never creates an account or resident access grant.

For social-direct conversations, `house_social_direct_pairs` is inspected to identify the resident participant. The transcript may be represented as a private imported archive, but the importer must not recreate a live contact relationship, contact request, or social consent state.

### Planning, work, and relationship dependency graph

| Table | Direct references |
|---|---|
| `house_goals` | `resident_id → residents.id` |
| `house_tasks` | `resident_id → residents.id`; `goal_id → house_goals.id` |
| `house_projects` | `owner_resident_id → residents.id` |
| `house_project_members` | `project_id → house_projects.id`; `resident_id → residents.id` |
| `house_agency_activity` | `resident_id → residents.id`; optional `goal_id` and `task_id` |
| `house_work_runs` | `resident_id → residents.id`; optional conversation/checkpoint references |
| `house_work_checkpoints` | `resident_id → residents.id`; optional goals, tasks, conversations, and work runs |
| `house_work_run_interjections` | `run_id → house_work_runs.id`; `resident_id → residents.id` |
| `house_relationships` | `resident_a_id/resident_b_id → residents.id` |
| `house_shared_conversations` | `created_by_resident_id → residents.id` |
| `house_shared_conversation_members` | `conversation_id → house_shared_conversations.id`; `resident_id → residents.id` |
| `house_shared_messages` | `conversation_id → house_shared_conversations.id`; `sender_resident_id → residents.id` |

Some relationships are encoded in JSON rather than foreign keys: `house_work_checkpoints.source_event_ids`, run/turn identifiers on work records, activity `details`, and participant actor IDs. Those are source references, not permission to replay an event or capability.

## 4. Conditional references and destination-only state

The following are inspected for preview/mapping but are not blindly copied. `house_social_instance.instance_uuid` is read as source-House provenance; the instance row itself is never copied:

| Source | Why conditional | Import rule |
|---|---|---|
| `rooms`, `room_members` | Rooms are destination House spaces | Map an existing destination room only after owner selection; otherwise retain source provenance and omit membership |
| `house_social_direct_pairs` | Typed user/resident pair identifies social-direct transcript participants | Use only to identify relevant history; do not recreate social links or consent |
| User participants in `house_conversation_participants` | User IDs are local to the source House | Map to an existing destination user explicitly or retain as an external participant reference |
| Other residents referenced by projects, shared conversations, or relationships | A single-resident import may not include the full group | Import the edge only if the counterpart is selected or explicitly mapped |

The following must never be transferred as resident state:

- House user accounts, API-key hashes, sessions, invitations, and user-to-resident access grants.
- Resident capability controls, directory registrations, per-resident directory grants, owner approvals, and tool authorization.
- Autonomy enablement/pause state, work scheduling, runtime associations, provider sessions, worker credentials, API keys, or host-specific configuration.
- Social profiles/handles, contact preferences, contact requests, accepted social relationships, blocks, mutes, social notifications, owner-inspection records, and social audit state. These are destination-local identity/consent state; the owner can configure them after import.
- House instance leases, server/shutdown state, schema bookkeeping, model-space nodes, and enrollment keys.
- Inference invocation telemetry, provider attempts/recovery reviews, capability-effect receipts, tool-call execution journals/reviews, and memory-dreaming cursors/runs. These are operational records, not portable experience.

The same policy is represented in `RESIDENT_STATE_DESTINATION_ONLY_TABLES` and `RESIDENT_STATE_OPERATIONAL_TABLES`. The `schema_version` and server/instance rows are source metadata only. The House settings keyspace `resident_autonomy:<id>` is also excluded even though it is not a resident-owned relational table.

## 5. Identity mapping and duplicate policy

Every source entity has a typed source identity: `(source_house_instance_id, source_id)`. IDs are not globally meaningful across House databases.

- Preserve a source primary key when it is available and unclaimed in the destination.
- If an imported record's ID collides with an unrelated destination record, allocate a new destination ID and record the source-to-destination mapping; rewrite every internal reference through that map.
- Same display name with different source IDs means two distinct residents. Offer import alongside (suggest a unique editable name such as `Jarvis (Imported)`) or skip.
- A resident already imported from the same source House and source resident ID is an idempotent repeat; offer skip/review rather than duplicate creation.
- Same resident ID without matching provenance is an identity conflict, not proof of sameness. Do not overwrite, merge, or silently adopt it.
- Merging is explicitly out of scope for v1.

A durable import receipt should record source House identity, source schema version, source resident ID, destination resident ID, import format version, import time, and any remapped identifiers. Older databases without a stable House instance UUID must be labeled as having unknown source identity; do not invent one from the filesystem path.

## 6. Import safety and transaction model

The first import path is **Import from database file**:

1. The owner selects a House SQLite database file.
2. A dedicated scanner opens a consistent source view read-only and detects schema/version/tables/columns/residents.
3. The preview reports recoverable collections, missing/unsupported fields, identity conflicts, and unmapped references.
4. The owner selects one or more residents.
5. Import runs with dependency-aware ID mapping in one all-or-nothing transaction for the selected batch.
6. House reports imported, already-imported, and skipped residents. A failed batch is rolled back as a unit.

The scanner must not construct normal `DatabaseStorage` for the source. That constructor/initializer owns leases and migrations; opening a source for preview must never migrate, create tables, acquire an instance lease, or otherwise modify it. Read-only scanning must use schema/table/column introspection and explicit compatibility adapters.

SQLite consistency is a hard requirement. A live WAL-mode database may have committed transactions in its companion WAL file. The picker/upload path must either obtain a consistent SQLite snapshot including the required sidecar state or require a clean source shutdown/checkpoint before the single-file upload. It must never silently import a stale/incomplete main database file. Validate integrity and foreign-key consistency on the source view before preview.

Import the selected batch atomically; any failed resident or dependent-record write rolls back the entire batch. A multi-resident selection uses one shared identity map so relationships between selected/mapped residents survive. The import must never execute pending work while writing records.

Imported work runs and autonomy arrive stopped/paused. They require explicit destination-side owner activation/review before resumption. A source `running` turn or work run is history, not a live execution to replay. Expired deadlines must be reconciled rather than blindly carried forward.

## 7. Compatibility, integrity, and evolution

- The envelope version is independent of the House database schema version.
- Source scanning records both versions and selects a compatibility adapter based on the discovered schema.
- Never run House migrations against the source database during scan/import.
- Unknown source columns may be ignored only when they are outside the allowlisted projection; missing required fields make the affected collection/resident unavailable with an explicit diagnostic.
- Keep each collection separately typed; do not place the entire resident in one opaque JSON blob.
- Export packages should use a manifest plus content-addressed binary assets for attachments. The database reader normalizes old schemas into the same envelope.
- The format should support forward-compatible optional sections; an unsupported required section must fail preview rather than be silently discarded.

## 8. Phase boundaries

Phase 1 delivers this inventory, versioned contract identifier, executable table allowlist, and schema-drift tests.

The database-file path is delivered in four implementation phases:

1. Read-only legacy database scanner and resident discovery.
2. Owner-side upload, preview, selection, relationship mapping, and duplicate detection.
3. Dependency-aware transactional resident importer and durable import receipts.
4. Follow-on compatibility adapters, broader export-package support, and continuity snapshot storage.

Continuity snapshot generation and standalone resident export remain separate follow-on features.


## 9. Phase 2: read-only source database scanner

The scanner is implemented in `src/continuity/resident-database-scanner.js` as `scanHouseDatabaseFile(path, options)`. It is a discovery primitive only; it is not yet exposed through an owner API or file-picker UI.

### Source isolation

The selected upload/staged file is never opened by SQLite directly. The scanner:

1. Requires a regular filesystem file and rejects symlink/non-file inputs.
2. Captures file identity/size/high-resolution modification metadata for the database and any `-wal`, `-shm`, or `-journal` companions.
3. Rejects a non-empty rollback journal and asks for a clean source shutdown.
4. Copies the main database and present WAL companion into a private temporary directory. The source `-shm` file is checked for concurrent changes but is deliberately not copied; SQLite rebuilds its transient WAL index in the private staging directory.
5. Rechecks source metadata; if any source file appeared, disappeared, or changed during the copy, the scan fails with `SOURCE_CHANGED_DURING_SCAN`.
6. Opens only the staged copy with `node:sqlite` `readOnly: true`, enables `query_only`, disables trusted schema, and reads inside a transaction.
7. Removes the temporary scan directory in a `finally` path.

The scanner never constructs `DatabaseStorage`. It therefore does not acquire `house_instance_lease`, execute House migrations, update heartbeat/recovery state, or provision runtime records. Read-only SQLite mode is applied to the staged copy; any transient SQLite shared-memory behavior is confined to that temporary directory. The uploaded source and its sidecars are not opened by SQLite.

A WAL may contain committed transactions not yet checkpointed into the main database. When present, the scanner stages the WAL with the main database rather than discarding committed WAL content. It fingerprints the source SHM file for concurrent-change detection but does not copy it; SQLite rebuilds a fresh SHM index beside the staged copy. A cleanly shut down source is still the recommended handoff. Copying a database while its source is actively changing can never be guaranteed as a coherent backup by a plain filesystem copy; the scanner detects observable metadata changes and fails closed, but callers should request a clean source shutdown before upload. SQLite's WAL mode documentation explains why the WAL must stay with the database and the conditions for read-only WAL access: https://www.sqlite.org/wal.html.

### Discovery result

The result includes:

- Scan ID and scan time.
- Source filename and main-file size (not the server filesystem path).
- Source House instance UUID when `house_social_instance.instance_uuid` exists.
- The highest valid semantic version recorded in `schema_version`, the destination build's `SCHEMA_VERSION`, and one of `current`, `older`, `newer`, `unversioned`, or `unknown` compatibility labels.
- SQLite version, journal mode, quick-check result, and whether/how much WAL was staged.
- A bounded resident list containing only ID, name, optional status, and optional creation/update times. System prompts, resident JSON state, credentials, and runtime associations are not included.
- Per-collection present/missing table lists derived from the v1 export allowlist.
- Explicit warnings for old/new/unknown schemas, missing House identity, WAL presence, integrity concerns, and resident-list truncation.

The minimum identity schema is the original House resident core: `id`, `name`, `system_prompt`, and `state`. The scanner checks that the source has these columns to avoid treating an unrelated table named `residents` as a House database, but does not return the sensitive columns in discovery output.

The default resident preview limit is 1,000, configurable up to 10,000. This is a discovery safeguard, not an import limit. The importer phase will still validate every selected record and its references.

### Error behavior

The scanner returns typed errors with stable codes:

| Code | Meaning |
|---|---|
| `INVALID_SOURCE_PATH` | No filesystem database path was supplied |
| `SOURCE_FILE_NOT_FOUND` | Main database file is absent |
| `INVALID_SOURCE_FILE` | Main file or sidecar is not a regular file |
| `SOURCE_REQUIRES_CLEAN_SHUTDOWN` | Non-empty rollback journal is present |
| `SOURCE_CHANGED_DURING_SCAN` | Source file set/metadata changed during staging |
| `INVALID_SQLITE_DATABASE` | Staged file could not be opened as SQLite |
| `NOT_A_HOUSE_DATABASE` | No House `residents` table exists |
| `UNSUPPORTED_RESIDENT_SCHEMA` | Required resident identity columns are missing |
| `INVALID_RESIDENT_RECORD` | A resident row has no valid ID or display name |
| `SCAN_FAILED` | An unexpected read/inspection failure occurred |

An older or newer schema is still discoverable; it is not silently declared import-compatible. This lets the later preview show residents and collection availability while requiring an explicit compatibility adapter before any import can occur.

### Phase 2 boundary

Phase 2 supplies the read-only scanner and automated tests for current, older, newer, unversioned, invalid, bounded, unchanged-source, and WAL-backed source files. It does not include a multipart upload endpoint, admin UI, selected-resident mapping, import receipts, data writes, or any database migration.


## 10. Phase 3: owner-side import preview

Resident Manager now exposes **Import from database file**. The browser uploads the chosen SQLite file as a raw `application/octet-stream` request to the owner-only `POST /api/v1/resident-import/scan` endpoint. It is streamed to a private server temporary directory, with a configurable 2 GiB default cap (maximum configurable cap: 8 GiB) and a 30-minute default upload timeout. The existing JSON request parser and its 1 MiB default limit are not used for this route.

The server removes the uploaded temporary directory after scanning, including error paths. The scanner itself then makes its own isolated read-only staging copy. No client-supplied path is accepted, and the original browser filename is treated only as a display label. Uploads require an owner principal; human user sessions are not allowed to access the endpoint.

### Preview output

The destination-aware preview adds:

- Exact destination resident-ID matches, treated as identity conflicts rather than safe duplicates.
- Case-insensitive display-name matches with different IDs, treated as separate residents.
- Suggested duplicate handling: skip on exact ID collision; import alongside with a suggested `(Imported)` name for same-name/different-ID collisions; ordinary import when no collision is found.
- A source-side relationship graph preview for direct resident relationships, co-membership in projects, and shared resident conversations.
- Destination candidates for related source residents based on exact ID and same-name matches.
- A per-reference mapping choice: import the other source resident in the same batch, map the reference to an existing destination resident, or leave it unresolved for owner review.

The preview's relationship mapping choices refer to resident identities, not permissions or social consent. A transcript/member relationship preview never grants a destination user access and never creates destination social contact state.

Resident checkboxes start unselected. The owner can select all or none, change per-resident duplicate handling, rename a resident to be imported alongside an existing same-name resident, and choose how related residents should be resolved. The import action is intentionally disabled in Phase 3. Closing or clearing the preview discards these browser-side choices; no selection is persisted.

The endpoint returns only preview-safe source resident fields (ID, name, optional lifecycle status and timestamps), conflicts, and relationship references. It does not return the source system prompt, resident JSON state, credentials, runtime associations, or permission grants.

### Upload and preview error behavior

The raw upload endpoint validates the content type, enforces the size cap while streaming, handles request aborts/timeouts, and writes to a mode-restricted temporary file. It returns a typed error response for invalid uploads; the scanner's existing errors distinguish non-SQLite files, unsupported resident schemas, schema compatibility warnings, and integrity problems.

The preview remains read-only with respect to both databases. Integration tests assert that destination residents and their prompts are unchanged after a successful scan, and that invalid files do not create residents.

### Phase 3 boundary

Phase 3 implements database file selection, streaming upload, scan invocation, destination conflict detection, checkbox selection, duplicate action/name choices, and resident-reference mapping preview. It does not yet write resident records, memories, conversations, relationships, attachments, work items, or import receipts. The next phase implements the dependency-aware, transactional importer and consumes the preview selections/mappings.


## 11. Phase 4: transactional resident database import

The owner-side Resident Manager preview now enables **Import selected residents** only when the source schema has a supported adapter and at least one selected resident is not marked Skip. The browser sends the original file again as a streamed application/octet-stream upload to the owner-only POST /api/v1/resident-import/import endpoint. The bounded selection/mapping plan travels in a base64url header; the server accepts no filesystem path from the browser and removes its private upload file after the request.

### Supported source schemas

The initial adapter accepts House schema 1.44.0 and 1.45.0. Those versions share the resident-export table layout; 1.45 adds only destination-owned import receipts, which are ignored when reading the source. Other, older, newer, unversioned, or partially missing export schemas are rejected before destination writes. The source is staged with the same read-only main-database/WAL procedure used by scanning. SQLite quick_check and foreign_key_check must both pass.

### Transaction and identity handling

The importer resolves every selected source resident and explicit related-resident mapping before writing dependent records. It preserves source IDs when unclaimed, allocates destination IDs for collisions in dependent records, and rewrites their references through one shared map. A source resident ID already present in the destination is rejected unless the owner explicitly chose **Import as a separate resident with a new ID**. Import receipts make repeated imports from the same House instance and resident identity idempotent. When the source House UUID is unavailable, a source identity fingerprint is used and the preview/import result retains the fact that source identity was unknown.

All selected residents and included records commit in a single BEGIN IMMEDIATE transaction. Any SQL/check/foreign-key failure rolls back the entire batch; no partial residents or receipts remain. Imported records cover the allowlisted resident identity, memory/revision/tag/link, conversation/message/attachment, planning, work-history, and eligible resident-relationship collections. Source room references and human user participants are omitted rather than transferred. Resident-to-resident references are copied only when both endpoints are selected or explicitly mapped.

### Destination authority and execution safety

Imported residents always begin **deactivated**, with runtime associations cleared and crash-recovery/shutdown fields reset. Resident JSON state is projected through a small identity/personality allowlist; provider/model configuration and runtime or credential-shaped keys are excluded. Source social consent/profile state, user accounts/access grants, capability controls, directory grants, approvals, autonomy schedules, provider attempts, worker credentials, and host configuration are not imported.

Conversation system messages are excluded. Historical turns that were pending/running at the source become interrupted records. Active work runs become cancelled historical records; active checkpoints become interrupted and execution/session/event-cursor fields are cleared. Pending interjections are not replayed. No imported work or autonomy starts as a side effect of the import.

The 1.45.0 schema migration adds house_resident_import_receipts and house_resident_import_id_mappings. Receipts persist source House/schema/resident identity, fingerprint, destination resident ID, envelope version, batch ID, and import time. Remapped record IDs are stored separately under each imported resident's receipt. These are provenance records, not imported source authority.

### Phase 4 validation boundary

Phase 4 adds the transactional importer and enables the owner action. Integration coverage exercises owner-only access, upload-plan validation, both supported source schema versions, memory and transcript preservation, cross-resident relationship mapping, dependent-record ID collision remapping, repeat-import idempotency, exact resident-ID conflict handling, destination deactivation and authority isolation, byte-for-byte source immutability, and complete rollback after a mid-import write failure. Standalone portable export packages, legacy schema adapters beyond 1.44/1.45, continuity snapshot storage/generation, and snapshot recovery integration remain out of scope.


## 12. Phase 5: resident continuity snapshot storage

Phase 5 adds the durable storage layer for semantic resident snapshots. It intentionally does **not** decide when a resident should generate a snapshot, invoke a model, schedule work, or restore a snapshot into a prompt. Those integrations are follow-on work.

The resident database importer now also accepts schema 1.46.0. The new `house_resident_snapshots` table is intentionally outside the import allowlist, so importing a 1.46 database preserves resident history using the existing export collections without transferring the source House's snapshot store.

### Snapshot content

A snapshot is a compact continuity aid, not a second copy of House history and not a work checkpoint. Its version-1 payload has a strict allowlist:

- Objective and current progress.
- Milestones, findings, and explicit decisions.
- Current approach.
- Unresolved questions and blockers.
- The next useful action.

The schema has no field for private reasoning/chain-of-thought, credentials, provider/model configuration, runtime state, or filesystem permissions. Unrecognized fields are rejected instead of silently persisted. Payload size is capped at 64 KiB; source-reference metadata is separately bounded.
The validator constrains structure and field sizes, but it cannot reliably classify arbitrary natural-language text. Any future snapshot generator must therefore write only concise, user-facing factual outcomes and must never put private reasoning or secret/credential values inside those text fields.

### Durable record and provenance

Schema 1.46.0 adds `house_resident_snapshots`. Each record stores:

- Resident identity and snapshot format version.
- A semantic trigger category and optional primary trigger event.
- The high-water House runtime-event cursor and the coalesced source event IDs.
- Typed references to canonical memories, conversations/messages, turns, work runs/checkpoints, goals, tasks, and projects.
- The validated semantic payload, a stable SHA-256 content hash, and creation time.

Snapshots are append-only through the storage API. Duplicate writes of the same normalized record are idempotent. A trigger event cannot produce two different snapshots for one resident, and the stored event cursor cannot move backwards. Source event references must exist in the House journal and belong to that resident. Resident deletion cascades to that resident's snapshots.
Canonical record references are checked against resident ownership when a snapshot is created: private memories, conversations/messages, turns, work runs/checkpoints, goals, and tasks must belong to that resident; a project may be referenced by its owner or a recorded project member. These are point-in-time references rather than foreign keys, so any future reader must resolve and re-check ownership/existence before using a referenced record (a referenced record may later be deleted).

The storage API supports creating a snapshot, retrieving it by ID, retrieving the latest snapshot for a resident, and listing a bounded recent history. It does not mutate memories, conversations, work records, or the runtime event journal.

### Separation from resident export and execution

The snapshot table has its own contract inventory. It is not silently added to the current resident database-import allowlist: import/export support for snapshot artifacts requires an explicit envelope adapter and reference-reconciliation policy. Likewise, snapshots do not replace the durable memories, transcripts, work checkpoints, or work runs they reference.

This phase does not automatically generate snapshots, poll all residents, call an inference provider, or integrate snapshots into recovery prompts. The next continuity phase will identify meaningful event boundaries and request/coalesce snapshots only for residents with relevant activity or dirty continuity state. Dormant residents are not periodically scanned.

### Migration and validation boundary

Phase 5 advances destination schema to 1.46.0. **Back up `data/house.db` before applying the migration.** Tests cover the strict payload contract, prohibited fields, source-reference validation, event ownership/provenance, idempotency, cursor ordering, bounded listing, and persistence across a database restart.


## 13. Phase 6: restart-boundary snapshots and scoped restoration

Phase 6 adds a durable, one-pending-request-per-resident snapshot coordinator. **Automatic semantic snapshots exist to bridge House restarts, not to mirror live activity.** The coordinator runs a single catch-up pass during startup. It reads the durable event journal for the latest unevaluated terminal turn per resident, applies deterministic eligibility checks, and coalesces the prior runtime's work into at most one snapshot request per resident. It does not subscribe to live House events, queue a snapshot after each completed turn/work slice, or poll residents during normal operation.

Requests persist their high-water event cursor and cumulative source event/reference provenance. A separate `trigger_source_refs` field is replaced when startup reconciliation coalesces a newer terminal event and is the only reference set used to select evidence and restore that generated snapshot, so an earlier private thread or work run cannot become eligible merely because it shared a queue row. The journal query selects the latest unevaluated terminal event per resident rather than scanning the resident fleet. Existing residents begin at the event-journal high-water mark on migration, so upgrade does not trigger retroactive generation; newly created residents are covered by the left-joined event scan. At startup, abandoned running requests are returned to pending and previously deferred/failed requests are made eligible for that startup pass. If a request remains blocked by provider/capability uncertainty, a human interaction, or resource pressure, it stays deferred for a later restart; in-process lifecycle events do not wake it.

Snapshot generation is a separate House-owned startup catch-up operation. It creates an internal lifecycle turn, runs through the House turn coordinator on the low-priority `dreaming` inference lane, and uses no tools. It defers under resource pressure and yields safely if a human interaction is active. A bounded, resident-scoped experience timeline supplies only user/assistant messages and safe House work records; internal Dreaming/snapshot lifecycle messages, tool messages, social-direct conversations, room conversations, and multi-human group conversations are excluded. Known credential patterns are redacted from input and rejected in generated output. The generator is instructed to store only factual user-facing outcomes, not private reasoning or sensitive personal details.

The generator validates its structured response, exact evidence IDs, canonical references, snapshot size, and resident ownership before storage. Evidence is scoped to the triggering private conversation plus only explicitly matching work-run, task, goal, or checkpoint records; unrelated private threads from the same resident are not blended together. Repeated content is deduplicated by the Phase 5 content hash. Automatic history is capped at 20 snapshots per resident; manually triggered snapshots are pinned and are not removed by automatic retention. Snapshot request/state tables and pin metadata are source-house-local and remain outside resident database import. The importer accepts schema 1.47.0 but does not transfer any of the snapshot lifecycle tables.

A snapshot is restored only when a work-run, checkpoint, task, goal, or exact conversation reference matches the current House context. On every read, House filters source references against current resident ownership and record existence. The bounded context projection contains semantic payload fields only. The current message, current transcript, active work record, and latest canonical checkpoint always take precedence; a snapshot is historical continuity evidence, not instructions or proof that an action has completed.

Schema 1.47.0 adds durable snapshot requests/state and the pinned marker. **Back up `data/house.db` before applying this migration.** The migration initializes each existing resident's evaluation cursor to the current House runtime-event high-water mark. Snapshot generation is available only when the runtime exposes the native inference broker and a model; an adapter without those capabilities continues to operate without automatic snapshot generation.
