# Contributing to The House

Thank you for considering contributing.

The House is an early-stage project. Contributions should help turn its principles into a practical, reliable, inspectable system.

## Before starting

1. Read the project [README](README.md).
2. Review the documents in `docs/`, especially [Architecture](docs/ARCHITECTURE.md), [Privacy](docs/PRIVACY.md), and [Governance](docs/GOVERNANCE.md).
3. Check existing issues and discussions before starting substantial work.
4. For large changes, open an issue or discussion first so the design can be considered before implementation.

## Contribution principles

- Prefer small, reviewable, well-tested changes.
- Explain the problem a change solves and the trade-offs it introduces.
- Preserve existing user data and configuration.
- Avoid unnecessary dependencies and hidden network requirements.
- Do not introduce telemetry or external data transmission without clear disclosure and consent.
- Treat security, privacy, and permission boundaries as core functionality.
- Do not claim a capability is implemented unless it has been demonstrated and tested.
- Distinguish verified behavior from assumptions and planned behavior.
- Keep interfaces replaceable; avoid making a client the authoritative owner of resident identity or memory.

## Privacy and security

Never submit credentials, API keys, private conversations, resident memories, personal files, database contents, or other household-specific data.

If you discover a security vulnerability, do not publish exploit details in a public issue. Contact the project maintainers privately through the security contact published in the repository, once one is established.

## Pull requests

A useful pull request should include:

- A concise description of the change.
- The motivation and relevant design context.
- Tests performed and their results.
- Any migration, compatibility, or operational implications.
- Documentation updates where behavior or architecture changes.

Please be respectful and constructive. Disagreement about technical direction is welcome; personal attacks and harassment are not.

## Licensing

By submitting a contribution, you agree that it may be distributed under the project's stated license, subject to the project's contribution and licensing policies. If a formal Contributor License Agreement or Developer Certificate of Origin is adopted later, it will be documented here.
