> **Historical planning document — not the current implementation roadmap.**
>
> This file records an early MVP-era plan and contains milestones, technology assumptions, and unchecked tasks that predate the current House-native architecture. Do not use its checklist or milestone numbering to infer current implementation status or priorities. Use [Product Roadmap](PRODUCT_ROADMAP.md) for current product direction, [Immediately Next Roadmap](IMMEDIATELY_NEXT.md) for detailed near-term acceptance criteria, and the linked subsystem design documents for current contracts.
>
> This file is retained as historical context; it is not an active work queue.

# Implementation Plan

**Status: milestone-based roadmap; MVP first, features later.**

## Overview

This implementation plan breaks down The House development into milestones, each producing something demonstrably functional. Calendar estimates are replaced with clear deliverables.

## Core Principles

- **MVP First**: Working system on local hardware before advanced features
- **Demonstrable**: Each milestone produces functional software
- **Incremental**: Build on previous milestones, don't start over
- **Simplicity**: Choose straightforward solutions over complex ones

## Milestone 0: Project Foundation

**Goal**: Set up the repository and development environment.

**Deliverables**:

- [ ] Repository structure defined
  - `/api` - REST API server
  - `/storage` - Data persistence layer
  - `/providers` - Model provider integrations
  - `/examples` - Example configurations and scripts

- [ ] Development environment configured
  - Node.js runtime (v20+)
  - SQLite for data storage
  - Environment variable management
  - Basic logging configuration

- [ ] Coding standards documented
  - Code style guide (ESLint, Prettier)
  - Commit message conventions
  - Pull request template

**Success criteria**: New contributors can clone, set up, and run the development environment.

## Milestone 1: House Server

**Goal**: A running House server that responds to API requests.

**Deliverables**:

- [ ] HTTP server on port 8000
- [ ] Basic routing (`/health`, `/api/`)
- [ ] Environment-based configuration
- [ ] Logging to file and stdout
- [ ] API key authentication (simple)
- [ ] Error responses with consistent format

**Success criteria**: Server starts, responds to requests, and logs activity.

**Test**: `curl http://localhost:8000/health` returns `{"status": "ok"}`

## Milestone 2: Persistent Storage

**Goal**: SQLite database with CRUD operations.

**Deliverables**:

- [ ] SQLite database in configured data directory
- [ ] Resident CRUD operations (create, read, update, delete)
- [ ] Room CRUD operations
- [ ] Basic access control (admin vs user permissions)
- [ ] Database migrations (simple version tracking)

**Success criteria**: Residents and rooms can be created, retrieved, updated, and deleted through the API.

**Test**: 
```bash
curl -X POST http://localhost:8000/api/residents \
  -H "X-API-Key: admin" \
  -H "Content-Type: application/json" \
  -d '{"name": "Alice"}'
```

## Milestone 3: Resident Identity & Memory

**Goal**: Persistent memory system with identity management.

**Deliverables**:

- [ ] Memory entity with type classification
  - `fact`, `preference`, `goal`, `task`, `working_note`, `conversation_entry`
- [ ] Memory CRUD operations
- [ ] Internal ID vs presentation name separation
- [ ] Memory queries with filtering and tags

**Success criteria**: Residents can have memories stored and retrieved. Name changes preserve identity continuity.

**Test**: Store a memory, retrieve it, and verify it persists across server restarts.

## Milestone 4: Private Rooms & Commons

**Goal**: Room management with access control.

**Deliverables**:

- [ ] Room types: private, shared, commons
- [ ] Room membership management
- [ ] Access control policies
- [ ] Room message endpoints

**Success criteria**: Residents can be added to rooms. Rooms have configurable access rules.

**Test**: Create a private room, add a member, verify they can access it.

## Milestone 5: Commons & Library

**Goal**: Shared knowledge spaces.

**Deliverables**:

- [ ] Commons: shared conversation space
- [ ] Library: permanent knowledge storage
- [ ] Cross-resident memory access (with permissions)
- [ ] Search across shared content

**Success criteria**: Residents can contribute to commons. Library content is accessible to all residents.

**Test**: Add content to commons, verify other residents can see it.

## Milestone 6: Model Integration (One Provider)

**Goal**: Connect at least one model provider.

**Deliverables**:

- [ ] Provider adapter interface
- [ ] Ollama integration (local models)
- [ ] Request lifecycle management
  - State transitions: created -> queueing -> loading -> ready -> generating -> completed/failed/cancelled
- [ ] Streaming response support
- [ ] Cancellation and timeout handling

**Success criteria**: Residents can interact with a model. Interactions update resident state and memory.

**Test**: Send a message to a resident, verify model response and state update.

## Milestone 7: Real-time Communication

**Goal**: WebSocket-based real-time updates.

**Deliverables**:

- [ ] WebSocket server
- [ ] Connection management
- [ ] Subscription system
- [ ] Real-time updates for residents, rooms, messages

**Success criteria**: Clients can subscribe to updates and receive them immediately.

**Test**: Subscribe to resident updates, trigger an update, verify WebSocket receives event.

## Milestone 8: Client Interface

**Goal**: Basic web interface for interaction.

**Deliverables**:

- [ ] Web interface served from `/public` or `/static`
- [ ] Resident list and detail views
- [ ] Room list and detail views
- [ ] Message interface
- [ ] Settings panel (basic auth/API key management)

**Success criteria**: Users can interact with The House through a web interface.

**Test**: Open interface in browser, create a resident, send a message.

## Milestone 9: User Interface (You + Residents)

**Goal**: Interface for both the human user and AI residents to interact with The House.

**Deliverables**:

- [ ] Human user interface
  - [ ] Web interface served from `/public` or `/static`
  - [ ] User login/authentication
  - [ ] Resident list and management views
  - [ ] Room list and participation views
  - [ ] Message interface for user-to-resident communication
  - [ ] Settings panel (API key management)

- [ ] Resident-facing API
  - [ ] Residents can read their own memories
  - [ ] Residents can access room conversations
  - [ ] Residents can receive notifications about room activity
  - [ ] Residents can maintain their own state and goals

- [ ] Dual-user architecture
  - [ ] Human user interacts via web interface
  - [ ] AI residents interact via API/subscription system
  - [ ] Shared data layer accessible to both

**Success criteria**: Both you (the human user) and residents can interact with The House. You can see and manage residents, residents can respond, and both can participate in shared spaces.

**Test**: You open the web interface, see the list of residents, and send a message to a resident. The resident receives the message and responds.

## Post-MVP Milestones

### Milestone 11: Advanced Security

- Encryption at rest (SQLCipher)
- OAuth 2.0 support
- Mutual TLS for service communication
- Advanced audit logging

### Milestone 12: Advanced Features

- Conflict resolution (version vectors)
- Backup and recovery
- Advanced policies
- Observability (metrics, health checks)

### Milestone 13: Multi-User

- User account management
- Multi-resident support
- Collaboration features

## Technical Debt and Future Work

### Deferred (Post-MVP)

- **Advanced collaboration**: Group tasks, shared whiteboards, file collaboration
- **Learning system**: Auto-update memories based on new information
- **Automation**: Scheduled tasks, triggers, and workflows
- **Plugin system**: Extensible tool ecosystem
- **Multi-language support**: Localization and internationalization
- **Kubernetes deployment**: Multi-instance scaling

### Known Limitations (MVP)

- Single-instance only (no clustering)
- SQLite database (no multi-write scaling)
- WebSockets for real-time (not WebRTC for P2P)
- No built-in mobile apps (clients can be built separately)

## Risk Mitigation

### Technical Risks

- **Model provider instability**: Build provider adapters with fallback strategies
- **State consistency**: Use version vectors and conflict resolution from day one
- **Performance at scale**: Profile early, optimize later

### Development Risks

- **Scope creep**: Stick to the milestone approach, defer advanced features
- **Time estimates**: Build in buffer for each milestone
- **Contributor onboarding**: Prioritize documentation and examples

## MVP Checklist

Before declaring MVP complete, verify:

- [ ] House server runs on local hardware
- [ ] Residents can be registered and managed
- [ ] Private rooms work with access control
- [ ] Commons is accessible to all residents
- [ ] One model provider integration working
- [ ] Real-time communication functional
- [ ] Web interface basic interaction works
- [ ] Both human user and AI residents can interact with The House
- [ ] User can see and manage residents
- [ ] Residents can receive and respond to messages

## Conclusion

This implementation plan provides a clear path from initial setup to a working House on local hardware. Each milestone builds on the previous one, with clear success criteria and testable deliverables.

The goal is not to complete all milestones before use, but to have a working House as soon as possible, then incrementally add features.
