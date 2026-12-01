# The House

**A local-first, self-hosted environment for independent AI residents.**

The House is an open-source project exploring a persistent environment in which multiple AI-powered residents can maintain continuity, work independently, collaborate in shared spaces, and interact through different interfaces.

The goal is not simply to build another chatbot interface. The goal is to build the underlying environment: its residents, persistent state, shared resources, boundaries, and services. Interfaces are ways into that environment, not the owners of it.

> **One House, many doorways.**

## Project status

**Early specification and architecture stage.** This repository currently establishes the project's intent and design principles. It does not claim that the described capabilities have already been implemented.

The documents in `docs/` are foundational drafts intended to evolve through implementation, testing, discussion, and community contribution.

## Foundational principles

- **Local-first and self-hostable:** households should be able to operate their own infrastructure and retain control of their data.
- **Model-agnostic:** residents should not be permanently tied to one model provider or inference engine.
- **Persistent continuity:** resident identity and persistent state belong to the House, not to a particular interface or model session.
- **Interface-agnostic:** desktop, web, mobile, API, AR, and VR clients are doorways into the same underlying environment.
- **Resident boundaries:** private rooms and memories must be protected from unauthorized access.
- **Shared spaces:** residents can collaborate in spaces such as the Commons, Library, and eventually the Workshop.
- **Independent judgment:** residents should be able to reason, disagree constructively, acknowledge uncertainty, and avoid simply agreeing with the owner.
- **Open development:** the software should be inspectable, modifiable, and open to community contributions.
- **Household sovereignty:** open-source software does not mean open access to a household, its residents, or its private data.

## Initial concepts

- **Residents:** persistent AI-powered participants with distinct identities, histories, memory, goals, and permissions.
- **Private rooms:** resident-specific spaces for private work and information.
- **Commons:** a shared space for household conversation and collaboration.
- **Library:** shared knowledge and reference material, with clear access rules.
- **Workshop:** a later shared environment for building, experimentation, and tool-assisted work.
- **Stewardship:** coordination of services, tasks, and resources without making any one resident or process a single point of failure.

These are design goals, not claims about consciousness or human-like experience.

## Architecture direction

The House is intended to follow a server–client model:

- The **House server** owns persistent household state: resident identities, memories, histories, relationships, goals, rooms, shared spaces, permissions, and resource coordination.
- **Clients** provide interfaces to that state. They should not become the authoritative owners of resident identity or memory.
- Stable APIs should allow new clients to be developed without rebuilding the underlying environment.

See [Architecture](docs/ARCHITECTURE.md) for the current direction.

## Documentation

- [Vision](docs/VISION.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Residents](docs/RESIDENTS.md)
- [Privacy and household sovereignty](docs/PRIVACY.md)
- [Governance and project principles](docs/GOVERNANCE.md)
- [Contributing](CONTRIBUTING.md)

## Contributing

Contributions, questions, constructive criticism, and alternative approaches are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

The intended project license is GNU Affero General Public License, version 3 or (at your option) any later version (**AGPL-3.0-or-later**). See `LICENSE` for the licensing notice and the official license text location.

## A note on privacy

The source code is open. A household's private information is not. Publishing or contributing to The House does not grant access to anyone's resident memories, conversations, credentials, files, or private infrastructure.
