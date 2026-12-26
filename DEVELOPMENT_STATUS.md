# The House — Development Status

## Current development target

**The backend maintenance implementation, automated integration coverage, and initial built-in owner Developer Access status page are on `main`. Two host-side acceptance gates remain: a live resident-authored pull request using the owner's private GitHub configuration, and an isolated restore drill using the owner's actual House data directory.**

Development uses focused feature branches and pull requests. Merge a change only after the latest PR head has completed the required House CI successfully. Keep dependent work ordered and avoid long-lived branches that diverge from current `main`.

## Current implementation inventory

- House-owned identity, SQLite persistence, conversation/turn lifecycle, instance lease, and restart recovery.
- House-native runtime, inference adapter boundary, resident-bound capabilities, execution-time grant checks, owner approval gates, and guarded effect/idempotency classification.
- Durable desires, intentions, resident-chosen rest, bounded sessions, evidence-aware stagnation guards, work queues, leases, checkpoints, and reconciliation.
- Generic roles, private role offices, durable appointments, room membership, multiple room conversations, invitations, follows, resident-initiated discussions, and bounded contributions.
- Canonical issue manager, Steward event-to-review-to-decision workflow, checkpoint-backed review completion, canonical verification, bounded Doctor consultation, one allowlisted maintenance runbook, and durable owner summons.
- Personal Space and House Space with Git history, non-destructive restore, paired database/Space backup and restore, and automatic verified backup before schema migration.
- Resident GitHub developer capability: allowlisted repository inspection, resident-owned branches, bounded changes, diff review, PR creation, and CI inspection; no shell or merge capability.
- Owner Library catalog, Librarian curation tools, bounded resident reader APIs, cover handling, and optional MOBI conversion.
- No unrestricted JavaScript, shell, local process runner, filesystem browsing, or unrestricted network execution is exposed to residents.

## Verification

- PR #177 passed the full House test suite and vendored Ollama Go tool-parser tests on its exact head. It exercises the actual House SDK tool dispatch path, owner grant/revocation enforcement, and resident-scoped branch creation.
- PR #178 passed the same CI checks on its exact head. It exercises the documented backup, verify, and restore CLI commands against an isolated House server, then starts a fresh House from the restored data directory and checks resident identity, instance identity, Spaces content, Git histories, and the new database lease.
- The full House workflow uses Node 26, `npm ci`, `npm test`, and `go test ./tools` in `inference/daemon`.
- These automated tests do not validate the owner's private token, actual GitHub permissions, a live resident-authored PR, or restoration of the owner's real data directory. Those remain explicit host-side checks. Never test against the live House database.

## Next engineering work

1. Complete the owner-side resident developer acceptance: configure the token and repository allowlist only in private `server.env`, explicitly grant `house_developer`, and verify one real resident-authored PR plus its CI results.
2. Perform the isolated paired backup/restore drill against the owner's actual configured data directory, restoring only to a new path and verifying the restored House state.
3. After both host-side gates pass, treat the backend maintenance baseline as closed and move to resident-to-resident delegation and the broader resident coding handoff. Do not add speculative backend features to avoid that handoff.
4. Add a Steward runbook only when a concrete operational need justifies a narrowly scoped action with safe preconditions, durable start/finish evidence, uncertainty handling, and an independent verifier.

## Operational rules

- Preserve the configured House default model.
- Never test against live user data or unrelated processes.
- Keep House-owned namespaces separate from historical framework-specific namespaces.
- Use focused branches and PRs; do not merge a red or pending PR.
- Do not expand resident capabilities merely to make a task easier. Keep authority explicit, bounded, and revocable.
- Keep the current Developer Access page limited to configuration visibility and setup guidance; do not turn it into a credential editor or a GitHub administration surface.

See `PROJECT_STATUS.md`, `docs/resident-autonomy.md`, `docs/RESIDENT_AUTONOMY_READINESS.md`, `docs/RESIDENT_ROLES_AND_OFFICES.md`, and `docs/RESIDENT_DEVELOPER_WORKFLOW.md` for the current implementation contracts.
