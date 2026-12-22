# Manual acceptance checklist

These checks are intentionally not part of `npm test` or GitHub Actions. They involve real browser presentation, operator-owned files, or platform setup that source-text assertions cannot meaningfully verify.

## Server WebUI presentation

- Check the resident-aware workspace header updates when switching residents and conversations.
- Check palettes remain readable across the ten semantic color tokens and operational status indicators.
- Check scrollbars preserve native scrolling and remain palette-aware.
- Check narrow layouts and reduced-motion preferences in an actual browser.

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

