# Core Architecture

**Status: refined for MVP; simplifies enterprise features while maintaining security and clarity.**

## Introduction

This document provides the technical foundation for implementing The House environment. It addresses the gaps, inconsistencies, and missing elements identified in the initial documentation review, then refines the architecture for an actual MVP implementation.

### Principles

- **Local-first**: Operates entirely on local hardware; no mandatory external dependencies
- **Self-hosted**: Deployable on personal hardware without cloud services
- **Small-scale**: Optimized for single-instance household operation
- **Maintainable**: Implementation within reach of small development effort

### What Changed

This document supersedes earlier versions by:

1. **Simplifying the technology stack** - Removing Kubernetes, external vaults, multiple database engines, OAuth for initial deployment
2. **Clarifying data ownership** - Distinguishing between persistent state and ephemeral conversation history
3. **Expanding model runtime architecture** - Defining explicit request lifecycle with state transitions
4. **Refining API contracts** - Clarifying semantics and providing concrete examples
5. **Revising implementation roadmap** - Milestones tied to demonstrable functionality rather than calendar estimates

## System Layers

### 1. Persistent State Layer

The core responsibility of The House is to maintain persistent state that outlives individual model sessions and interface connections.

**What is owned by the House (persistent):**

| Category | Description | Persistence | Access |
|----------|-------------|-------------|--------|
| **Resident identity** | Internal UUID, presentation name, metadata | Perpetual | Owner, admin |
| **Resident state** | Goals, preferences, current focus | Perpetual | Owner, admin |
| **Long-term memory** | Facts, preferences, goals stored for recall | Perpetual | Owner, admin |
| **Room definitions** | Room types, membership rules, permissions | Perpetual | Admin |
| **Access control** | Policies governing who accesses what | Perpetual | Admin |
| **Resource registry** | Available models, tools, integrations | Perpetual | Admin |
| **System config** | Server settings, provider configs | Perpetual | Admin |

**What is NOT owned by the House (transient/ephemeral):**

| Category | Description | Duration | Notes |
|----------|-------------|----------|-------|
| **Conversation transcripts** | Full dialogue history | Session or configurable | May be discarded; not part of core persistence |
| **Working memory** | Current context during interaction | Interaction duration | Cleared when conversation ends |
| **Raw inference results** | Model output bytes | Session | Only impact on state is persisted |
| **Client-side caches** | UI state | Client-local | Not House responsibility |

**Key distinction**: The House owns the *resident* - their identity, goals, preferences, and enduring memories. It does not necessarily own every word ever said; conversation history may be ephemeral unless explicitly stored as long-term memory.

### 2. Interface Layer

Clients connect to the House to present resident state and receive input. The House does not depend on any specific client.

**Interface capabilities:**

- Read resident state and history (with permission)
- Send user input to residents
- Subscribe to state change notifications (WebSocket)
- Query shared resources
- Authenticate (API keys or basic auth for MVP)

**Interface constraints:**

- Cannot modify House-owned state directly (must go through controlled interfaces)
- Cannot access private resident content without authorization
- Must respect rate limits and resource quotas

### 3. Model Runtime Layer

Residents interact with language models through the House's runtime layer. This is not dependent on Letta; it's a House-specific abstraction.

**House responsibilities:**

- Manage model provider connections
- Track model capabilities (context size, tool support, modalities)
- Handle authentication for model APIs
- Abstract model differences from residents
- Maintain request lifecycle with explicit state transitions
- Support streaming responses
- Handle cancellation and timeouts

**Provider requirements:**

- Must support the resident's configured capabilities
- Must provide metadata about model capabilities
- Must handle their own authentication (via House-provided credentials)

### Model Runtime Request Lifecycle

The House must not infer state from silence. Every request passes through explicit states:

```
┌──────────────┐
│  CREATED     │  Request received, initial validation passed
└──────┬───────┘
       │
       ▼
┌──────────────┐
│  QUEUEING    │  Waiting for available model/runtime resources
└──────┬───────┘
       │
       ▼
┌──────────────┐
│  LOADING     │  Model not loaded; downloading/initializing
└──────┬───────┘
       │
       ▼
┌──────────────┐
│  READY       │  Model available, inputs prepared
└──────┬───────┘
       │
       ▼
┌──────────────┐
│  GENERATING  │  Model producing tokens (streaming begins)
└──────┬───────┘
       │
       │  /cancel sent
       ▼
┌──────────────┐
│  CANCELLING  │  Graceful shutdown in progress
└──────┬───────┘
       │
       │  /cancel sent, timeout exceeded, or error
       ▼
┌──────────────┐
│  COMPLETED   │  Success with results
│  FAILED      │  Error occurred
│  CANCELLED   │  User/model cancellation
└──────────────┘
```

**Request metadata:**

```json
{
  "request_id": "uuid-v4",
  "resident_id": "uuid-v4",
  "state": "created|queueing|loading|ready|generating|completed|failed|cancelled",
  "created_at": "ISO 8601 timestamp",
  "state_changed_at": "ISO 8601 timestamp",
  "model": "model-name",
  "input_tokens": 0,
  "output_tokens": 0,
  "error": "string (optional)",
  "partial_results": ["array of partial outputs"],
  "event_log": ["array of {timestamp, event, details}"]
}
```

**Event types:**

| Event | Description |
|-------|-------------|
| `request.created` | Request received and validated |
| `request.queued` | Entered queue for model resources |
| `model.loading` | Model initialization started |
| `model.ready` | Model available for inference |
| `generation.started` | Model began producing tokens |
| `generation.partial` | Partial output received |
| `generation.stopped` | Generation halted (user/cancel/timeout) |
| `generation.completed` | All output produced |
| `request.error` | Error occurred |

## Key Architectural Decisions

### Identity Management

Each resident has:

- **Internal ID**: Immutable UUID, used for all references and permissions
- **Presentation name**: User-configurable, may change over time
- **Metadata**: Created date, last active, roles, expertise tags

The House maintains a directory of all residents, enabling:

- Identity continuity across sessions
- Name change tracking (preserving history under original ID)
- Authorization decisions (using internal ID, not name)

### Permission Model

Access control is based on:

1. **Subject**: What is being accessed (a resident's private memory, a shared room, system configuration)
2. **Actor**: Who is requesting access (a resident, an administrator, an external service)
3. **Action**: What is being attempted (read, write, delete, share)
4. **Context**: Under what conditions (time, location, device, session type)

The House enforces:

- **Resident boundaries**: Private resident content is never accessible to other residents without explicit sharing
- **Administrative access**: House operators can configure access policies but should not have automatic access to private resident content
- **Audit logging**: Access decisions should be logged for accountability

### State Change Protocol

All state modifications must go through the House's API. The protocol ensures:

- **Consistency**: All changes go through the same validation and authorization checks
- **Auditability**: Every change is logged with actor, timestamp, and intent
- **Conflict resolution**: Concurrent updates are handled through versioning and conflict detection
- **Recovery**: State changes are durable and can be replayed for recovery

## Data Model Overview

### Resident Entity

```json
{
  "id": "uuid-v4",
  "name": "string (presentation name, mutable)",
  "description": "string (resident's self-description)",
  "roles": ["array of strings"],
  "capabilities": {
    "models": ["array of model IDs"],
    "tools": ["array of tool IDs"],
    "permissions": ["array of permission strings"]
  },
  "state": {
    "goals": ["array of objects"],
    "preferences": "object",
    "memories": "array of memory entries",
    "current_focus": "string or null"
  },
  "rooms": {
    "private": "room_id or null",
    "shared": ["array of room IDs"]
  },
  "created_at": "ISO 8601 timestamp",
  "updated_at": "ISO 8601 timestamp"
}
```

### Room Entity

```json
{
  "id": "uuid-v4",
  "type": "private | shared | commons | library | workshop",
  "name": "string",
  "description": "string",
  "members": ["array of resident IDs"],
  "access_rules": {
    "read": "policy expression",
    "write": "policy expression"
  },
  "content": ["array of content entries"],
  "metadata": "object"
}
```

### Memory Entity

```json
{
  "id": "uuid-v4",
  "resident_id": "uuid-v4",
  "type": "fact | preference | goal | task | working_note | conversation_entry",
  "subtype": "string (optional, e.g., 'last_seen', 'preferred_name', 'current_task')",
  "content": "string or structured data",
  "metadata": {
    "source": "user | resident | inference | system",
    "confidence": "0.0-1.0",
    "created_at": "ISO 8601 timestamp",
    "tags": ["array of strings"],
    "context": "object (session metadata, conversation ID, etc.)",
    "expires_at": "ISO 8601 timestamp (optional, for ephemeral memories)"
  },
  "permissions": {
    "visible_to_resident": true,
    "visible_to_admin": false,
    "visible_to_other_residents": false
  }
}
```

**Memory types:**

| Type | Purpose | Example | Persistence |
|------|---------|---------|-------------|
| `fact` | Stable information | "Alice likes coffee" | Perpetual |
| `preference` | User preferences | "Preferred name: Alice" | Perpetual |
| `goal` | Ongoing objectives | "Write 500 words daily" | Perpetual until completed |
| `task` | Pending actions | "Call Mom tomorrow" | Perpetual until completed |
| `working_note` | Current context | "In middle of writing essay" | Session or configurable |
| `conversation_entry` | Conversation history | "User asked about weather" | Configurable (may be ephemeral) |

**Key distinction**: Memory is not just conversation transcripts. It is distilled, categorized, and actionable information about the resident. Conversation history may be ephemeral; memory is persistent unless explicitly configured otherwise.

## API Surface

### Core API Endpoints

**Conventions:**

- All endpoints under `/api/v1/` prefix
- Request/Response format: JSON
- Authentication: API key header (`X-API-Key`) or basic auth for MVP
- Error responses: `{"error": "code", "message": "description"}`

**Resident Management:**

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/residents` | GET | List all residents (admin) |
| `/api/v1/residents/{id}` | GET | Get resident details |
| `/api/v1/residents` | POST | Create new resident |
| `/api/v1/residents/{id}` | PATCH | Update resident |
| `/api/v1/residents/{id}` | DELETE | Deactivate resident (admin) |

**Example - Create Resident:**

```http
POST /api/v1/residents
Content-Type: application/json
X-API-Key: your-api-key

{
  "name": "Alice",
  "description": "Curious and helpful resident",
  "roles": ["primary", "helper"],
  "capabilities": {
    "models": ["gpt-4-mini"],
    "tools": ["web_search", "file_system"]
  }
}
```

**Example Response:**

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Alice",
  "description": "Curious and helpful resident",
  "roles": ["primary", "helper"],
  "capabilities": {
    "models": ["gpt-4-mini"],
    "tools": ["web_search", "file_system"]
  },
  "state": {
    "goals": [],
    "preferences": {},
    "current_focus": null
  },
  "rooms": {
    "private": "room-uuid-1",
    "shared": []
  },
  "created_at": "2026-12-01T12:00:00Z",
  "updated_at": "2026-12-01T12:00:00Z"
}
```

**Room Management:**

- `GET /api/rooms` - List rooms
- `GET /api/rooms/{id}` - Get room details
- `POST /api/rooms` - Create room
- `PATCH /api/rooms/{id}` - Update room
- `POST /api/rooms/{id}/join` - Join room
- `POST /api/rooms/{id}/leave` - Leave room

**Room Management:**

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/rooms` | GET | List rooms |
| `/api/v1/rooms/{id}` | GET | Get room details |
| `/api/v1/rooms` | POST | Create room |
| `/api/v1/rooms/{id}` | PATCH | Update room |
| `/api/v1/rooms/{id}/members` | POST | Add member |
| `/api/v1/rooms/{id}/members/{member_id}` | DELETE | Remove member |

**Communication:**

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/residents/{id}/message` | POST | Send message to resident |
| `/api/v1/rooms/{id}/message` | POST | Send message to room |
| `/api/v1/residents/{id}/messages` | GET | Get conversation history |
| `/api/v1/residents/{id}/memories` | GET | List memories |
| `/api/v1/residents/{id}/memories` | POST | Add memory |
| `/api/v1/residents/{id}/memories/{mem_id}` | DELETE | Delete memory |
| `/api/v1/residents/{id}/state` | GET | Get current state |
| `/api/v1/residents/{id}/state` | PATCH | Update state |

**Model/Provider:**

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/models` | GET | List available models |
| `/api/v1/residents/{id}/interact` | POST | Send request to resident model |
| `/api/v1/models/{model_id}/state` | GET | Check model runtime state |
| `/api/v1/residents/{id}/request/{req_id}/cancel` | POST | Cancel running request |
| `/api/v1/providers` | GET | List provider configurations |

**Admin:**

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/admin/config` | GET | Get system configuration |
| `/api/v1/admin/config` | PATCH | Update system configuration |
| `/api/v1/admin/audit` | GET | Get access audit log |
| `/api/v1/admin/backup` | POST | Create backup |
| `/api/v1/admin/backup/{id}` | GET | Get backup info |
| `/api/v1/admin/backup/{id}/restore` | POST | Restore from backup |

### Real-time Interface

For interactive applications, the House provides a WebSocket interface:

- `ws://house/api/v1/ws/residents` - Subscribe to resident updates
- `ws://house/api/v1/ws/rooms` - Subscribe to room updates
- `ws://house/api/v1/ws/messages` - Subscribe to messages
- `ws://house/api/v1/ws/requests` - Subscribe to request state changes

**WebSocket message format:**

```json
{
  "type": "state.changed|message.new|request.updated",
  "data": { "id": "uuid", "state": "updated_state", ... }
}
```

## API Contract Examples

### Creating a Resident

```http
POST /api/v1/residents
Content-Type: application/json
X-API-Key: admin-key

{
  "name": "Alice",
  "description": "Curious and helpful resident",
  "roles": ["primary", "helper"],
  "capabilities": {
    "models": ["gpt-4-mini"],
    "tools": ["web_search", "file_system"]
  }
}
```

**Response (201 Created):**

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Alice",
  "description": "Curious and helpful resident",
  "roles": ["primary", "helper"],
  "capabilities": {
    "models": ["gpt-4-mini"],
    "tools": ["web_search", "file_system"]
  },
  "state": {
    "goals": [],
    "preferences": {},
    "current_focus": null
  },
  "rooms": {
    "private": "room-uuid-1",
    "shared": []
  },
  "created_at": "2026-12-01T12:00:00Z",
  "updated_at": "2026-12-01T12:00:00Z"
}
```

### Interacting with a Resident

```http
POST /api/v1/residents/550e8400-e29b-41d4-a716-446655440000/interact
Content-Type: application/json
X-API-Key: user-key

{
  "message": "Hello, Alice! How are you?",
  "stream": true
}
```

**Response (200 OK, with stream):**

```
event: request.created
data: {"request_id": "req-123", "state": "created"}

event: request.queued
data: {"request_id": "req-123", "state": "queueing"}

event: request.ready
data: {"request_id": "req-123", "state": "ready"}

event: generation.started
data: {"request_id": "req-123", "partial_response": ""}

event: generation.partial
data: {"request_id": "req-123", "partial_response": "Hello"}

event: generation.partial
data: {"request_id": "req-123", "partial_response": " Hello!"}

event: generation.completed
data: {"request_id": "req-123", "response": "Hello! I'm doing well, thank you."}

event: state.updated
data: {"resident_id": "550e8400-e29b-41d4-a716-446655440000", "state": {...}}
```

### Cancelling a Request

```http
POST /api/v1/residents/550e8400-e29b-41d4-a716-446655440000/request/req-123/cancel
X-API-Key: user-key
```

**Response (202 Accepted):**

```json
{
  "request_id": "req-123",
  "previous_state": "generating",
  "new_state": "cancelling"
}
```

### Listing Memories

```http
GET /api/v1/residents/550e8400-e29b-41d4-a716-446655440000/memories?tag=preference
X-API-Key: user-key
```

**Response (200 OK):**

```json
{
  "memories": [
    {
      "id": "mem-123",
      "resident_id": "550e8400-e29b-41d4-a716-446655440000",
      "type": "preference",
      "subtype": "preferred_name",
      "content": "Alice",
      "metadata": {
        "source": "user",
        "confidence": 1.0,
        "created_at": "2026-12-01T12:00:00Z",
        "tags": ["identity", "name"]
      },
      "permissions": {
        "visible_to_resident": true,
        "visible_to_admin": true,
        "visible_to_other_residents": false
      }
    }
  ]
}
```

## Security Considerations

### Authentication (MVP)

The House supports:

- **API keys**: For service-to-service and client communication
  - Generated per client/service
  - Scoped permissions (read, write, admin)
  - Revocable and rotatable via API

- **Basic auth** (MVP only): For simple local deployment
  - Username `admin`, password from environment variable
  - Meant for localhost-only scenarios
  - Deprecate in favor of API keys for production

### Authorization

Permissions are evaluated using simple policy expressions:

```json
{
  "policy": "resident.id == actor.resident_id || actor.is_admin",
  "enforcement": "allow | deny"
}
```

**Simplified policy language (MVP):**

| Operator | Description |
|----------|-------------|
| `==` | Equality comparison |
| `||` | Logical OR |
| `&&` | Logical AND |
| `!` | Logical NOT |
| `actor.is_admin` | Built-in admin check |
| `actor.resident_id` | Resident making request |

### Data Protection

- **Transport**: TLS 1.3 (optional for local, recommended for network)
- **At rest**: SQLite database file (filesystem permissions control)
- **Secrets**: Environment variables (no external vault for MVP)
- **Audit logging**: Access decisions logged to file
- **Memory encryption**: Optional (enabled by default for production use)

**Security layers for MVP:**

1. **Transport security**: TLS 1.3 when deployed on network
2. **Authentication**: API key or basic auth
3. **Authorization**: Policy-based access control
4. **Audit logging**: All access decisions logged
5. **File permissions**: Database file protected by filesystem

## Implementation Requirements

### Phase 1: Core State Management (MVP Foundation)

- [ ] Resident entity CRUD operations
- [ ] Room entity CRUD operations  
- [ ] Memory persistence and querying
- [ ] Basic access control enforcement
- [ ] API server with REST endpoints
- [ ] SQLite storage backend

### Phase 2: Model Integration

- [ ] Model provider adapter interface
- [ ] Request lifecycle management (state machine)
- [ ] Resident model configuration
- [ ] Interaction protocol (input/output handling)
- [ ] Streaming response support
- [ ] Cancellation and timeout handling

### Phase 3: Real-time Features

- [ ] WebSocket subscription support
- [ ] Real-time state synchronization
- [ ] Request state change notifications
- [ ] Event-driven architecture

### Phase 4: Advanced Features (Post-MVP)

- [ ] Conflict resolution for concurrent updates
- [ ] Data migration tools
- [ ] Backup and recovery
- [ ] Advanced policy expressions
- [ ] Encrypted storage with external vault

## Conclusion

This core architecture provides a foundation for implementing The House environment. It addresses the gaps in the initial documentation by defining:

- Clear ownership boundaries for persistent state
- Identity management with separation of internal ID and presentation name
- Permission architecture with policy-based access control
- API surface for client and resident interaction
- Model/provider abstraction layer with explicit request lifecycle
- Simplified security model suitable for MVP deployment

**Key MVP refinements:**

1. **Simplified auth**: API keys or basic auth (no OAuth for MVP)
2. **No external vaults**: Environment variables for secrets
3. **No Kubernetes**: Single-service deployment
4. **SQLite first**: One database engine for now
5. **Explicit state transitions**: No inference from silence

The goal is a working House on local hardware, not an enterprise platform. Advanced features can be added incrementally.

## Flexible vs. Foundational Decisions

### Foundational (Must Keep)

These decisions define the core architecture and should not be changed without significant justification:

| Decision | Reason | Impact of Change |
|----------|--------|------------------|
| **Resident as first-class entity** | Core concept; everything revolves around residents | Rewrite major systems |
| **State persistence separate from conversation** | Enables memory across sessions | Change data model fundamentally |
| **Policy-based access control** | Security cornerstone | Rewrite auth system |
| **Request lifecycle with explicit states** | Ensures reliable model operations | Rewrite runtime |
| **Local-first operation** | Core principle of The House | Rewrite deployment model |

### Flexible (Can Change)

These decisions are implementation details that can evolve:

| Decision | Current Choice | Alternative | When to Change |
|----------|---------------|-------------|----------------|
| **Database** | SQLite for MVP | PostgreSQL later | Multi-instance deployment needed |
| **Authentication** | API keys + basic auth | OAuth 2.0 | External identity providers needed |
| **Encryption** | Optional (env key) | External vault (AWS KMS, etc.) | Compliance requirements |
| **Model Providers** | OpenAI-compatible APIs | Custom adapters | New provider with incompatible API |
| **Real-time** | WebSockets | SSE, Server-Sent Events | Browser-only client with CORS issues |
| **Language** | TypeScript | Python, Go | Team expertise, performance needs |
| **Deployment** | Docker Compose | Podman, manual | Alternative container tools |

### Deferred (Future)

These features are not part of MVP but can be added:

| Feature | Status | Priority |
|---------|--------|----------|
| OAuth 2.0 | Post-MVP | Medium |
| Kubernetes | Post-MVP | Low (unless multi-instance) |
| External vault integration | Post-MVP | Medium (for security) |
| Multi-instance clustering | Post-MVP | Low |
| Plugin system | Post-MVP | High (for extensibility) |

### Decision Tracking

When making changes, consider:

1. **Foundational**: Would this break existing residents or require data migration? If yes, discuss with team.
2. **Flexible**: Can be changed if it serves a clear need and doesn't add complexity.
3. **Deferred**: Write a design document before implementing; don't let these block MVP.

The architecture is intentionally flexible where change is likely, and rigid where consistency is critical.

## Dual-User Architecture

The House supports two types of users: human operators and AI residents. Both interact with the same persistent data layer but through different interfaces and with different permissions.

### Human User Interface

The human user interacts with The House through a web interface that provides:

- **Resident management**: Create, configure, and monitor AI residents
- **Room oversight**: View room membership, manage access policies
- **Communication**: Send messages to residents, view conversation history
- **System configuration**: Manage providers, models, and system settings
- **Audit and monitoring**: View access logs and system status

The human user has administrative privileges but should not have automatic access to private resident content without explicit permission.

### AI Resident Interface

AI residents interact with The House through:

- **Persistent identity**: Immutable UUID for all references and permissions
- **Memory access**: Read and write long-term memory (facts, preferences, goals)
- **Room participation**: Join rooms, receive notifications, contribute to shared spaces
- **State management**: Update personal state, goals, and preferences
- **Runtime integration**: Connect to model providers (Letta, Ollama, etc.)

Residents have access to their own data and shared spaces according to room membership and access policies.

### Shared Data Layer

Both users share the same data layer but with different access patterns:

| Data Type | Human Access | Resident Access | Notes |
|-----------|--------------|-----------------|-------|
| Resident identity | Read/write (admin) | Read-only | UUID, name, metadata |
| Resident state | Read/write (admin) | Read/write (own) | Goals, preferences |
| Long-term memory | Read/write (admin) | Read/write (own) | Facts, preferences, goals |
| Room definitions | Read/write (admin) | Read (participation) | Room types, membership rules |
| Room content | Read (admin) | Read/write (member) | Messages, shared notes |
| System config | Read/write (admin) | Read-only | Providers, models, settings |

### Security Model

The architecture enforces:

1. **Resident boundaries**: Private resident content never accessible to other residents
2. **Administrative access**: Operators can configure policies but not automatic access to private content
3. **Audit logging**: All access decisions logged for accountability
4. **Separation of concerns**: Human interface (web) vs resident interface (API/WS)

### Implementation Notes

- Human interface: Web application served from `/public` or `/static`
- Resident interface: API endpoints with authentication, WebSocket for real-time updates
- Both use the same storage layer but with different authorization checks
- Human interface should never expose private resident data without explicit permission

