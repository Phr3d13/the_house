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

