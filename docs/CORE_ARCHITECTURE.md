# Core Architecture

**Status: foundation for implementation; addresses gaps identified in initial documentation.**

## Introduction

This document provides the technical foundation for implementing The House environment. It addresses the gaps, inconsistencies, and missing elements identified in the initial documentation review, including:

- Data ownership boundaries
- Identity management and persistence
- Permission architecture
- API surface definition
- Model/provider abstraction

## System Layers

### 1. Persistent State Layer

The core responsibility of The House is to maintain persistent state that outlives individual model sessions and interface connections.

**What is owned by the House:**

- **Resident identity**: Stable internal identifiers (UUID-based), chosen presentation names, identity metadata
- **Resident state**: Goals, preferences, current focus, working memory, long-term memory
- **Relationship graph**: Which residents know about which other residents, their relationship status
- **Room definitions**: Shared and private spaces, their properties, and membership rules
- **Access control policies**: Rules governing who can access what, including resident memories
- **Resource registry**: Available tools, models, integrations, and their capabilities

**What is NOT owned by the House:**

- **Conversation transcripts**: While the House knows what was said (for memory purposes), full transcripts may be ephemeral depending on privacy settings
- **Raw inference results**: Model outputs are transient; only their impact on resident state is persisted
- **Client-side caches**: Client applications may cache data for usability

### 2. Interface Layer

Clients connect to the House to present resident state and receive input. The House does not depend on any specific client.

**Interface capabilities:**

- Read resident state and history
- Send user input to residents
- Subscribe to state change notifications
- Query shared resources

**Interface constraints:**

- Cannot modify House-owned state directly (must go through controlled interfaces)
- Cannot access private resident content without authorization
- Must respect rate limits and resource quotas

### 3. Model/Provider Layer

Residents interact with language models through the House's abstraction layer.

**House responsibilities:**

- Manage model provider connections
- Track model capabilities (context size, tool support, modalities)
- Handle authentication and rate limiting
- Abstract model differences from residents

**Provider requirements:**

- Must support the resident's configured capabilities
- Must provide metadata about model capabilities
- Must handle authentication independently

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
  "type": "conversation | fact | preference | goal | task | working_note",
  "content": "string or structured data",
  "metadata": {
    "source": "user | resident | inference",
    "confidence": "0.0-1.0",
    "created_at": "ISO 8601 timestamp",
    "tags": ["array of strings"]
  },
  "permissions": {
    "visible_to_resident": true,
    "visible_to_admin": false,
    "visible_to_other_residents": false
  }
}
```

## API Surface

### Core API Endpoints

**Resident Management:**

- `GET /api/residents` - List all residents
- `GET /api/residents/{id}` - Get resident details
- `POST /api/residents` - Create new resident
- `PATCH /api/residents/{id}` - Update resident
- `DELETE /api/residents/{id}` - Deactivate resident

**Room Management:**

- `GET /api/rooms` - List rooms
- `GET /api/rooms/{id}` - Get room details
- `POST /api/rooms` - Create room
- `PATCH /api/rooms/{id}` - Update room
- `POST /api/rooms/{id}/join` - Join room
- `POST /api/rooms/{id}/leave` - Leave room

**Communication:**

- `POST /api/residents/{id}/message` - Send message to resident
- `POST /api/rooms/{id}/message` - Send message to room
- `GET /api/residents/{id}/history` - Get conversation history
- `GET /api/rooms/{id}/history` - Get room conversation history

**State and Memory:**

- `GET /api/residents/{id}/memories` - List memories
- `POST /api/residents/{id}/memories` - Add memory
- `GET /api/residents/{id}/state` - Get current state
- `PATCH /api/residents/{id}/state` - Update state

**Model/Provider:**

- `GET /api/models` - List available models
- `POST /api/residents/{id}/interact` - Interact with resident
- `GET /api/providers` - List provider configurations

**Admin:**

- `GET /api/admin/access` - Get access audit log
- `POST /api/admin/backup` - Create backup
- `GET /api/admin/backup/{id}` - Restore from backup

### Real-time Interface

For interactive applications, the House provides a WebSocket interface:

- `ws://house/api/subscribe/residents` - Subscribe to resident updates
- `ws://house/api/subscribe/rooms` - Subscribe to room updates
- `ws://house/api/subscribe/messages` - Subscribe to messages

## Security Considerations

### Authentication

The House supports multiple authentication mechanisms:

- **API keys**: For service-to-service communication
- **OAuth 2.0**: For user-facing applications
- **Mutual TLS**: For internal service communication

### Authorization

Permissions are evaluated using policy expressions:

```json
{
  "policy": "resident.id == actor.id || actor.role == 'admin'",
  "enforcement": "allow | deny | ask"
}
```

### Data Protection

- All sensitive data is encrypted at rest
- Memory access is audited and logged
- Backup data is encrypted and versioned
- Secrets are managed through secure vault integration

## Implementation Requirements

### Phase 1: Core State Management

- [ ] Resident entity CRUD operations
- [ ] Room entity CRUD operations
- [ ] Memory persistence and querying
- [ ] Basic access control enforcement
- [ ] API server with REST endpoints

### Phase 2: Model Integration

- [ ] Model provider adapter interface
- [ ] Resident model configuration
- [ ] Interaction protocol (input/output handling)
- [ ] Rate limiting and quota management

### Phase 3: Real-time Features

- [ ] WebSocket subscription support
- [ ] Real-time state synchronization
- [ ] Event-driven architecture

### Phase 4: Advanced Features

- [ ] Conflict resolution for concurrent updates
- [ ] Data migration tools
- [ ] Backup and recovery
- [ ] Advanced policy expressions

## Conclusion

This core architecture provides a foundation for implementing The House environment. It addresses the gaps in the initial documentation by defining:

- Clear ownership boundaries for persistent state
- Identity management with separation of internal ID and presentation name
- Permission architecture with policy-based access control
- API surface for client and resident interaction
- Model/provider abstraction layer

Future documents will provide detailed implementation plans and technology recommendations.
