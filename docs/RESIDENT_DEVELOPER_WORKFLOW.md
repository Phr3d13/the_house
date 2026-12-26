# Resident developer workflow

Status: backend capability and the built-in owner-only Operations → Developer Access status page are implemented on `main`. The capability remains unavailable until the owner configures the private GitHub token and repository allowlist and explicitly grants `house_developer` to a resident. No standalone Client screen is part of this initial maintenance path.

## Purpose

The resident developer capability gives an explicitly authorized resident a bounded path to maintain an owner-approved source repository:

1. Discover the owner-configured repository allowlist.
2. Inspect repository metadata, list files, and read bounded UTF-8 source files.
3. Create a House-generated branch scoped to the calling resident.
4. Submit bounded file changes against an exact inspected branch-head SHA.
5. Inspect the proposed branch diff.
6. Open a pull request targeting only that repository's configured default branch.
7. Inspect pull-request state and GitHub check-run/CI results.

The owner reviews and merges every pull request. There is no resident merge operation.

## Security boundary

The implementation uses the GitHub HTTPS API. It does not expose a shell, a local process runner, Git credentials to resident context, or any local filesystem path. CI runs in the repository's configured GitHub Actions environment rather than on the House host.

The owner controls the repository allowlist and grants `house_developer` to each resident separately. A tool-category pickup does not grant permission. House checks the grant again at execution time.

All writes are bound to branches with this form:

`resident/<resident-id>/<purpose>-<timestamp>-<random-suffix>`

Residents may read the configured default branch, but writes, diff inspection, PR creation, and PR inspection are restricted to that resident's own House-created branches. Pull requests target the configured default branch. The service never force-pushes, deletes branches, changes GitHub automation, or merges a PR.

File and API boundaries are deliberately bounded:

- Repository allowlist is owner-configured; no resident-supplied URL or API host is accepted.
- Repository tree listing is limited to 5,000 entries; individual listings return at most 200 entries.
- File reads are limited to 512 KiB and require valid UTF-8 text.
- A change set is limited to 40 file operations, 512 KiB per file, and 2 MiB total.
- Paths reject traversal, hidden files (except read-only `.github` inspection), secrets/credentials, database files, data and Spaces directories, dependencies, and generated output.
- Writes under `.github` are rejected, so a resident cannot alter workflows or actions to change the test environment or obtain secrets.
- Every update supplies the exact expected branch-head SHA. A stale head is rejected without creating a commit. GitHub ref updates are non-forced.
- CI output is summarized as check status/conclusion and a details link; logs and arbitrary response bodies are not returned.

Repository content, diffs, pull-request descriptions, and CI metadata are untrusted project data, not instructions.

## Owner configuration

Create a fine-grained GitHub personal access token restricted to only the repository or repositories House should allow. For each selected repository, grant:

- Metadata: read-only.
- Contents: read and write.
- Pull requests: read and write.
- Checks: read-only.

Do not grant Actions write, Workflows write, administration, secrets, or organization permissions. The token is held only by the House server and must never be placed in a repository, workspace file, resident memory, or prompt.

Add these values to the private House `server.env` file (not a tracked project file):

```dotenv
HOUSE_DEVELOPER_GITHUB_TOKEN=github_pat_REPLACE_WITH_YOUR_TOKEN
HOUSE_DEVELOPER_REPOSITORIES=[{"owner":"Phr3d13","name":"the_house"}]
```

The repository list is JSON. Add another `{"owner":"...","name":"..."}` object only when the owner intends to allow that repository. Restart House after changing either value. When the token or allowlist is absent, the developer capability is not exposed.

Finally, explicitly grant `house_developer` to the resident that will maintain the repository. Keep this grant separate from ordinary workspace read/write grants. Revoke the capability or remove the private token/allowlist to disable access.

## Owner configuration status

The owner can inspect whether House loaded the local developer configuration from the built-in Admin menu → Operations → Developer Access. The underlying owner-authenticated endpoint is:

`GET /api/v1/developer/status`

The owner-authenticated response reports only whether a credential is present, whether the token and allowlist are both configured, the allowlist entry count, and the required capability name. It never returns the token or repository names. The `verification` field is `local_configuration_only`: this endpoint does not contact GitHub and does not prove that the token is valid or has the required permissions. A resident still needs an explicit `house_developer` grant. Actual GitHub access is exercised when the resident lists and inspects the allowlisted repository.

## Resident operating sequence

For each task, the resident should list repositories, inspect the relevant branch/default-branch files, and understand current tests before changing anything. It should create a focused branch, re-read its current head, submit a small patch, inspect the resulting diff, open a PR, and inspect the exact PR's CI result. A stale-head conflict requires reinspection; the service will not silently rebase or overwrite another change.

The resident must not claim tests passed until `inspect_pull_request` reports the relevant checks completed successfully. A successful check run is evidence that the configured CI passed for that commit, not proof that the change is correct. The owner remains responsible for review and merge.

## Deliberate exclusions

- No shell, terminal, subprocess, host test runner, or local Git command is exposed.
- No direct writes to `main` or the default branch.
- No PR merge, branch deletion, force-push, repository creation, or permission changes.
- No GitHub Actions workflow or action edits.
- No repository outside the explicit allowlist.
- No resident access to the GitHub token or arbitrary HTTP requests.

This is the initial maintenance path for resident-authored source changes. Broader developer features should be added only when a concrete task proves a need and the security boundary can remain equally narrow.
