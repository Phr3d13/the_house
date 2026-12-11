# Architecture Direction

**Status: foundational direction; implementation details remain to be designed and validated.**

## Core separation

The House should separate its persistent environment from the interfaces used to access it.

### House server

The server is the authoritative owner of persistent household state, including:

- Resident identities and stable identifiers.
- Resident memories and histories.
- Goals, preferences, and relationships.
- Rooms and shared spaces.
- Permissions and access-control decisions.
- Shared files, knowledge, and resources.
- Task and service state needed for continuity and recovery.

The exact storage and service boundaries are open engineering questions.

### Clients

Clients are interfaces into the House. Possible clients include desktop, web, mobile, command-line, API, and future AR/VR experiences.

A client may cache data for usability, but it should not become the authoritative owner of resident identity or persistent memory. Replacing a client should not require recreating the household.

## Stable APIs

The server should expose documented, versioned interfaces. This allows clients and integrations to evolve independently and helps prevent interface-specific assumptions from becoming foundational architecture.

## Model and provider independence

The House should not require one particular language model, inference engine, or provider. Models are resources residents may use. The House's identity, persistence, permissions, and history should remain independent of a specific model session.

Provider adapters should make capabilities and limitations explicit. The system should not pretend that all models support the same context sizes, tool formats, streaming behavior, or modalities.

## Reliability and observability

The architecture should make state visible rather than relying on silence and guesswork. Long-running work should have identifiable lifecycle states, meaningful errors, and recoverable checkpoints where practical.

Services should be replaceable where possible. No single resident, model, client, or orchestration process should become an unnecessary single point of failure.

## Initial scope

A sensible first milestone is deliberately small:

1. A persistent House server.
2. Two residents with distinct persistent identities.
3. Private resident spaces.
4. A shared Commons.
5. A shared Library with explicit permissions.
6. One client that can interact with the server through its API.

The Workshop, additional clients, and AR/VR integrations can follow as the underlying system matures.

## Open questions

- Which state belongs in the core server versus replaceable services?
- What is the minimum stable API for residents, rooms, messages, memory, and permissions?
- How should resident memory be structured, versioned, exported, and recovered?
- How should model/provider capabilities be negotiated?
- How should background tasks, interruptions, and resumption be represented?
- How should private and shared data be separated at the storage and API layers?

These questions should be answered through documented design decisions and working prototypes, not assumed prematurely.


## House-native cognitive runtime

The House owns resident identity, history, memory, orchestration, tool authorization, autonomy, inference admission, and turn lifecycle. Its current native text runtime executes through the House inference broker and the Ollama provider adapter. No external agent framework is required or selectable.

See [House-Native Cognitive Runtime](HOUSE_NATIVE_COGNITIVE_RUNTIME.md) for the ownership boundaries, target architecture, migration phases, and first implementation step.
