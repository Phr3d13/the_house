# The House — Project Status

## Current state

**Stage: House-native resident maintenance backend.** The core backend foundations needed for residents to participate in House operations and maintain House-owned source are implemented on `main`. This includes role-owned operational review, a bounded Steward–Doctor consultation path, one allowlisted maintenance operation, durable owner summons, and the resident GitHub branch/PR workflow.

House remains a local-first, self-hosted environment for persistent AI residents. House owns resident identity, canonical conversations, memories, experiences, goals, intentions, work queues, checkpoints, permissions, and recovery. The supported default runtime is House-native `house-text`; inference providers are replaceable adapters.

The built-in owner UI now includes an Operations → Developer Access page for secret-safe local configuration status and setup guidance. Broader community presentation and the Reading Room / Personal Space screens remain separate follow-on work while the backend maintenance acceptance gates are completed.

## Implemented foundations

### House identity, rooms, and persistence
- Persistent House resident identities and SQLite-backed state.
- House-owned canonical conversation and message history, durable turn lifecycle, startup recovery, and exclusive database-instance lease.
- Durable generic roles, private role offices, appointments, and institutional history that survive role-holder changes.
- Room membership and actor-scoped directory/metadata reads; multiple independent conversations per room; room conversation invitations, follow/unfollow, resident-initiated discussions, and bounded contributions.
- Personal Space and shared House Space, with resident-scoped Git repositories, version history, publication as an explicit copy, and non-destructive version restoration.
- Paired SQLite plus `spaces/` backup and restore tooling. Pending schema migrations are guarded by a verified paired backup; restore targets a new data directory.

### Resident agency and work lifecycle
- Durable desires and intentions with explicit consideration, pursuit, decline, deferral, completion, abandonment, and resident-chosen rest.
- Bounded autonomous sessions, one-mutating-attempt cycle enforcement, source-event provenance, work leases, idempotency, checkpoints, and restart reconciliation.
- Evidence-aware stagnation guards prevent repeated intention rewording or duplicated evidence from manufacturing progress. Fresh external evidence can reopen a paused intention without overriding rest, pause, or session cooldown.
- Work and runtime failures remain distinct from a resident's explicit lifecycle choices.

### Steward, Doctor, and House operations
- Canonical House issue manager with durable event history and bounded health evidence.
- Event-driven routing of issue transitions to the active explicitly authorized Steward, including restart/backlog catch-up.
- Durable role-owned review checkpoints, evidence-linked decisions for exact issue revisions, and verification derived from later canonical House events.
- A separately appointed Doctor can receive a narrowly scoped, immutable consultation packet and submit one bounded advice response. Advice does not grant operational authority.
- The Steward can execute one code-defined maintenance runbook: cleanup of validated disposable Personal Space scratch past its expiry grace period, and only after fresh eligibility checks.
- Canonical owner-action-required issue transitions create durable owner summons. Owner-only APIs provide a digest, summon list/detail, acknowledge, and resolve.
- Unknown or uncertain outcomes remain contained; the Steward cannot run arbitrary shell commands, browse arbitrary files, change permissions, or invent new operational authority.

### Resident source maintenance
- The explicitly granted `house_developer` capability uses a server-held GitHub token and owner-configured repository allowlist.
- An authorized resident can inspect allowed source, create a resident-scoped branch, submit bounded changes against an inspected head, inspect diffs, open a pull request, and inspect CI/check status.
- The developer service does not expose a shell, local process runner, GitHub token, Actions/workflow writes, direct default-branch writes, or pull-request merge.
- The owner-only Developer Access page shows credential presence, allowlist count, required capability, and setup instructions; it does not reveal token/repository names or claim to validate GitHub access.

### Library and reading backend
- Owner-supplied Library inventory, durable catalog, source validation, cover extraction/cache, bounded EPUB/TXT reading, and optional owner-triggered MOBI conversion.
- Librarian role and bounded catalog-curation tools.
- Authenticated resident Reading Room APIs, resident-private reading progress/bookmarks, and owner access controls.

## Verification

- GitHub Actions for the Steward event-review/decision handoff and deleted Space-item recovery changes passed the full House test suite and vendored Ollama tool-parser tests on 2026-12-26.
- PR #177 passed the full House suite and vendored Ollama parser check on its exact merged head. Its integration test exercises resident SDK dispatch, live grant/revocation checks, and resident-scoped branch creation through the House tool executor.
- PR #178 passed the full House suite and vendored Ollama parser check on its exact merged head. Its CLI integration test backs up, verifies, and restores an isolated House, then starts the restored House and verifies resident/instance identity, Spaces content, Git histories, and lease behavior.
- The full House CI runs Node tests and vendored Go tool-parser tests. Automated restore coverage does not replace validation against the owner's actual data directory.
- The owner has not yet completed a live resident-authored PR using the private GitHub token or an isolated restore drill from the actual House data directory.

## Remaining backend work and owner setup

1. Configure `HOUSE_DEVELOPER_GITHUB_TOKEN` and `HOUSE_DEVELOPER_REPOSITORIES` in the private House server environment, then explicitly grant `house_developer` to the intended resident. The developer capability remains unavailable until both configuration and grant are present.
2. Perform an isolated paired-backup restore drill and verify the restored House database and `spaces/` tree together.
3. Extend Steward operations only through separately reviewed, narrowly allowlisted, independently verifiable runbooks. Broader autonomous investigation, precedent learning, and permanent-improvement cycles are not implied by the initial maintenance path.
4. After the host-side acceptance gates, continue with resident-to-resident delegation and the broader resident coding handoff. Keep community and Reading Room expansion separately scoped.

## Important constraints

- Preserve the configured House default model.
- Keep House-owned IDs, namespaces, storage, APIs, events, permissions, and client-facing concepts distinct from historical framework-specific details.
- Preserve resident identity, memories, conversations, relationships, and unrelated services during incremental changes.
- Keep clients stateless; the House server owns canonical resident state.
- Never run tests against live user data or unrelated processes.
- No unrestricted shell, filesystem, network, process, or administrative execution.
- Defer language migration evaluation until after a working proof of concept; Rust remains a candidate, not an approved rewrite.

## Source of truth

- `docs/resident-autonomy.md` — current House-native autonomy and lifecycle behavior.
- `docs/RESIDENT_AUTONOMY_READINESS.md` — autonomy readiness and verification history.
- `docs/RESIDENT_ROLES_AND_OFFICES.md` — roles, Steward/Doctor boundaries, and owner summons.
- `docs/RESIDENT_DEVELOPER_WORKFLOW.md` — resident source-maintenance configuration and safety boundary.
- `docs/BACKUP_AND_RESTORE.md` — paired backup, verification, and restore workflow.
- `docs/CORE_ARCHITECTURE.md` — core architecture.
