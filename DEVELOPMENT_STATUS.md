# The House — Development Status

## Current development target

**The backend maintenance baseline is implemented on `main`; current follow-up work is limited to closing recovery edges, reconciling status documentation, and validating the owner-side setup path. UI work is intentionally deferred.**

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

- The latest merged Steward handoff PR passed the full House test suite and vendored Ollama Go tool-parser tests in GitHub Actions on 2026-12-26.
- Keep the latest PR head, not an earlier run or superseded commit, as the source of truth for CI state.
- The full House workflow uses Node 26, `npm ci`, `npm test`, and `go test ./tools` in `inference/daemon`.
- Deployment-specific backup restoration still requires an isolated drill; do not test against the live House database.

## Next engineering work

1. Complete the deleted durable Space-item recovery slice and merge only after its current head is green.
2. Reconcile stale status/roadmap documents so completed backend work is not presented as still unimplemented.
3. Verify owner-side resident developer configuration: private GitHub token, explicit repository allowlist, and explicit resident capability grant.
4. Validate the paired backup/restore process against an isolated data directory.
5. Consider further Steward runbooks only when a narrowly scoped action has safe preconditions, durable start/finish evidence, uncertainty handling, and an independent verifier.

## Operational rules

- Preserve the configured House default model.
- Never test against live user data or unrelated processes.
- Keep House-owned namespaces separate from historical framework-specific namespaces.
- Use focused branches and PRs; do not merge a red or pending PR.
- Do not expand resident capabilities merely to make a task easier. Keep authority explicit, bounded, and revocable.
- Do not start UI work while the backend maintenance baseline remains open.

See `PROJECT_STATUS.md`, `docs/resident-autonomy.md`, `docs/RESIDENT_AUTONOMY_READINESS.md`, `docs/RESIDENT_ROLES_AND_OFFICES.md`, and `docs/RESIDENT_DEVELOPER_WORKFLOW.md` for the current implementation contracts.
