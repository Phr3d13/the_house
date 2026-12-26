# Manual acceptance checklist

These checks are intentionally not part of `npm test` or GitHub Actions. They involve real browser presentation, operator-owned files, or platform setup that source-text assertions cannot meaningfully verify.

## Server WebUI presentation

- Check the outer rail leaves its main navigation area available and keeps one Administration hamburger button anchored at the bottom; on narrow layouts, check it stays at the far end of the horizontal rail.
- Check the Administration button opens and closes the unified menu, and the Workspace, House, Operations, and People & Memory category tabs remain inside it with role-appropriate visibility.
- Check the resident sidebar and workspace remain usable at desktop and narrow/mobile widths.
- Check chat history scrolls independently while the composer stays anchored to the bottom of the visible workspace, including while the textarea expands.
- Check the latest-message control stays just above the composer as its height changes.
- Check scrollbars preserve native scrolling while using the visible palette-aware treatment.
- Check keyboard skip navigation remains off-screen until focused, and check narrow layouts and reduced-motion preferences in an actual browser.

## Resident import and export

- In a disposable House instance, select an older House database and confirm scanning shows resident identity conflicts and related-resident context without importing anything.
- Select a portable `.house.zip` export and verify the preview, resident selection, relationship mapping, and duplicate-resolution choices.
- Export selected residents and verify the downloaded package can be previewed and imported into a disposable destination.
- Confirm imported residents remain deactivated and destination credentials, authority, and operational state are not transferred.
- Confirm invalid or corrupt files fail visibly without creating destination residents.

## HTTPS listener

- Configure valid TLS key and certificate paths and enable HTTPS in House settings.
- Start House and confirm the listener serves the WebUI and API over HTTPS.
- Confirm remote plain HTTP is rejected unless the operator explicitly opts into insecure remote HTTP.
- Confirm missing or invalid TLS files prevent startup rather than silently falling back to plain HTTP.



## Resident developer capability — owner setup and live acceptance

- Create a fine-grained GitHub token restricted to the intended repository. Grant only Metadata read, Contents read/write, Pull requests read/write, and Checks read. Do not grant Actions, Workflows, administration, secrets, or organization permissions.
- Add `HOUSE_DEVELOPER_GITHUB_TOKEN` and the explicit JSON `HOUSE_DEVELOPER_REPOSITORIES` allowlist to the private House `server.env`; never put the token in a repository, workspace, resident memory, prompt, or chat. Restart House after changing the values.
- As the owner, call `GET /api/v1/developer/status`. Confirm `configured` and `credential_present` are true, the repository count is correct, and the response contains neither the token nor repository names. The `verification` value should remain `local_configuration_only`; this check does not prove the remote token works.
- Explicitly grant `house_developer` to the intended resident. Confirm the resident can list and inspect only the allowlisted repository, read a bounded source file, create its own House-scoped branch, submit a focused change against the inspected head SHA, inspect the diff, and open a pull request against the configured default branch.
- Have the resident inspect the exact pull request's checks and report only completed check status/conclusion. Confirm the resident cannot merge, write to the default branch, modify `.github`, access another repository, or obtain the token. The owner reviews and merges the pull request.
- Revoke the grant and confirm a previously issued tool definition is denied on its next execution. Keep the grant only for residents the owner intends to authorize.

## Paired backup and restore — isolated host drill

- Identify the actual configured House data directory. Gracefully stop House before starting the manual backup; do not run the backup against a live database.
- From the repository root, run `node scripts/house-backup.js backup --data-dir <configured-data-dir>` and record the exact published backup directory from the command output.
- Run `node scripts/house-backup.js verify <backup-directory>`. Confirm the database, schema/foreign-key checks, Spaces files, and discovered Spaces Git repositories all verify successfully.
- Restore to a new, empty path that does not exist yet: `node scripts/house-backup.js restore <backup-directory> --target-data-dir <new-restore-directory>`. Confirm the command reports success and does not modify the original data directory.
- Verify that the restored database and `spaces/` tree contain the expected residents, House instance identity, Personal Space and House Space content, and Git history. Never point restore at the production data directory or an existing directory.
- To verify startup as well, start only the restored copy with a loopback bind and an unused port, for example: `HOUSE_HOST=127.0.0.1 node src/server.js --data-dir <new-restore-directory> --port <unused-port>`. Keep restored residents paused or otherwise isolated from external side effects before allowing any autonomous work. Confirm the copy starts and can read the restored state, then stop it.
- Remember that paired backups are not encrypted and do not include private server configuration, models, external workspaces, or logs. Protect and retain the backup according to the owner's recovery policy.
