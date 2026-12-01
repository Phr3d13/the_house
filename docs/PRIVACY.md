# Privacy and Household Sovereignty

## Open software, private households

The House is intended to be open-source software. That does not make household data open.

A public repository may contain source code, documentation, schemas, examples, and tests. It must not contain real household credentials, private conversations, resident memories, personal files, or production databases.

## Household control

Each operator should be able to run and administer their own House. Household data should remain under the control of that household, subject to the operator's infrastructure and applicable law.

The project should avoid unnecessary centralized dependencies and should clearly disclose any external services or data transfers.

## Resident boundaries

The architecture should support explicit access rules for:

- Private resident rooms and memories.
- Shared spaces and shared documents.
- Household administration.
- Tools, integrations, and external services.
- Logs, backups, and exports.

Administrative control of infrastructure and access to private resident content are related but distinct concerns. The system should make the distinction visible and support accountable access policies.

## Data minimization

Collect and retain only what is needed for stated functionality. Logs should avoid secrets and unnecessary personal content. Telemetry, if ever introduced, should be clearly documented and subject to meaningful user control.

## Security expectations

Security is a core requirement, not a later add-on. Design and implementation should consider authentication, authorization, secure secret storage, network exposure, backups, updates, dependency risk, and recovery.

No security guarantee should be claimed without an appropriate design and testing basis.

## Repository hygiene

Never commit:

- API keys, passwords, tokens, or private keys.
- Personal or household-specific memory files.
- Conversation transcripts.
- Production databases or backups.
- Private documents or logs containing sensitive information.

Use clearly synthetic sample data in documentation and tests.
