# House paired backup and restore

House's recoverable application data is a pair:

- **house.db** — the SQLite database containing residents, conversations, House state, roles, permissions, operational records, and migration history.
- **spaces/** — the complete Personal Space, House Space, Git history, and ephemeral scratch tree.

A database-only copy is not a complete House backup. The backup tool always captures both members of the pair.

## Manual backup

Stop House gracefully first. The standalone utility opens the database through House's normal storage layer and holds the same exclusive instance lease for the entire operation. It refuses to proceed while another House process owns the database. If a prior crash left a provably stale same-machine lease, normal startup ownership recovery can reclaim it; unverifiable remote ownership remains fail-closed.

From the repository root:

    node scripts/house-backup.js backup

The default data directory is **./data**. Supply **--data-dir /path/to/data** when House uses a different directory. The command creates a timestamped directory under **data/backups/** and prints the exact backup path.

A backup is published only after both data members have been copied, the manifest has been written, and verification has passed. Temporary partial directories are removed when creation fails.

## Verify a backup

    node scripts/house-backup.js verify ./data/backups/<backup-directory>

Verification checks the database checksum, SQLite integrity, foreign-key integrity, schema-version manifest, every file and directory in Spaces, and the integrity of each discovered Spaces Git repository. Symlinks and special filesystem entries are rejected rather than followed.

## Restore to a new data directory

    node scripts/house-backup.js restore ./data/backups/<backup-directory> --target-data-dir ./data-restored

Restore verifies the source first, creates the new directory on the target filesystem, copies both members, removes any House lease from the restored database, verifies the result, and atomically publishes the new directory. It refuses to overwrite an existing target.

To replace the configured data directory, stop House, move the existing data directory aside as a rollback copy, then move the verified restored directory into the configured location before starting House. Do not remove the old directory until the restored House has been checked.

## Automatic migration safety

When an existing database has pending schema migrations, House creates a verified pre-migration paired backup before applying the first migration. This happens after the startup process has acquired its exclusive SQLite lease but before House admits resident or runtime work. The backup uses Node's SQLite online-backup API from that owned connection, copies the Spaces tree, and removes the startup lease from the backup copy.

Migration is fail-closed: if the paired backup cannot be created and verified, startup stops before applying schema changes. A brand-new installation with no existing residents table does not create a pointless pre-migration backup.

## Safety and scope

- Manual backup is offline-only. The utility itself acquires the exclusive database lease, so a live House server cannot start a concurrent backup or mutate the Spaces tree during the copy. A stale same-machine lease is reclaimed only when the normal House process-identity check can prove its owner is gone.
- Restore is deliberately non-destructive. It always targets a new directory; it does not replace a live or existing data directory.
- POSIX backup directories and files are private (0700 directories and 0600 files). The backup is **not encrypted**; protect it like the House database itself.
- Backups include only house.db and spaces/. They do not include private server environment files, model stores, external workspace folders, logs, or the host operating system. Back up those separately as appropriate.
- Backups are not automatically pruned. Choose and manage retention based on available disk space and the recovery window you need.
- Git history may retain content after a document is deleted. A backup faithfully preserves that history; it is not a secure-erasure mechanism.

Node 26.11 or newer is required by House and provides the built-in SQLite online-backup API used by this workflow.
