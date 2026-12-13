> **Historical comparison (archived):** This document predates the House-native runtime migration. It describes an earlier complementary-runtime design and is not a statement of current dependencies or architecture. The current runtime is documented in [House-Native Cognitive Runtime](HOUSE_NATIVE_COGNITIVE_RUNTIME.md) and [Runtime Dependency Map](RUNTIME_DEPENDENCY_MAP.md).

# The House vs Letta Server: Feature Comparison

## Executive Summary

**The House** is a *data layer and identity framework* for AI residents.  
**Letta Server** is a *full AI runtime orchestration platform*.

The House provides persistent identity, rooms, and memories. Letta provides AI model inference, message streaming, agent execution, and tool calling. They are complementary, not competitors.

---

## Architecture Comparison

### Letta Server Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                      Letta Client / UI                          │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│               API Layer (FastAPI/Python)                        │
│  /api/agents, /api/conversations, /api/messages, /api/runs     │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│              Runtime / Agent Executor                           │
│  - Model inference (OpenAI, Anthropic, Ollama)                 │
│  - Message history management                                   │
│  - Tool calling orchestration                                   │
│  - State transitions (queueing → loading → generating)         │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│             Storage Layer (SQLAlchemy/PostgreSQL)              │
│  - Agents, Conversations, Messages, Runs                       │
└─────────────────────────────────────────────────────────────────┘
```

### The House Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                      API Clients                                 │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│           API Layer (Express/Node.js)                           │
│  /api/v1/residents, /api/v1/rooms, /api/v1/memories            │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│         Storage Layer (SQLite/Node.js)                          │
│  - Residents (with House-owned IDs)                            │
│  - Rooms & Memberships                                         │
│  - Memories (facts, preferences, goals)                        │
│  - Conversations & Messages                                    │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│        Runtime Layer (External - Not Implemented Yet)          │
│  - Letta, Ollama, OpenAI, Claude (future)                      │
└─────────────────────────────────────────────────────────────────┘
```

---

## Feature Parity Matrix

### ✅ Milestone 1: Resident Identity & Persistence (COMPLETE)

| Feature | Letta Server | The House | Notes |
|---------|--------------|-----------|-------|
| Resident/Agent CRUD | ✅ | ✅ | House IDs are runtime-agnostic |
| Persistent storage | ✅ (PostgreSQL) | ✅ (SQLite) | House: Local-first |
| Status tracking | ✅ | ✅ | House: active/deactivated |
| Shutdown protocol | Basic | ✅ Super-resilient | House: 5-phase with lock |

**House Advantage**: The House implements a super-resilient shutdown protocol with:
- `shutdown_lock` / `shutdown_ready` flags
- Atomic state transitions
- Full WAL checkpoint before close

---

### ❌ Milestone 2: Runtime Integration (NOT IMPLEMENTED)

| Feature | Letta Server | The House | Status |
|---------|--------------|-----------|--------|
| LLM provider adapters | ✅ (OpenAI, Anthropic, Ollama) | ❌ | **Major Gap** |
| Request/response streaming | ✅ (WebSocket) | ❌ | **Major Gap** |
| State transitions (queueing → loading → generating) | ✅ | ❌ | **Major Gap** |
| Generation cancellation | ✅ | ❌ | **Major Gap** |
| Timeout handling | ✅ | ❌ | **Major Gap** |
| Tool calling orchestration | ✅ | ❌ | **Major Gap** |

**What The House Needs:**
1. **Provider adapter interface** (interface for OpenAI, Anthropic, Ollama)
2. **Streaming endpoint** (WebSocket or Server-Sent Events)
3. **State machine** for generations (queued → loading → ready → generating → completed/failed)
4. **Tool calling interface** (Letta's `tool_rules`, `tools`, function calling)

---

### ❌ Milestone 3: Real-time Communication (NOT IMPLEMENTED)

| Feature | Letta Server | The House | Status |
|---------|--------------|-----------|--------|
| WebSocket streaming | ✅ | ❌ | **Major Gap** |
| Message streaming | ✅ | ❌ | **Major Gap** |
| Real-time updates | ✅ | ❌ | **Major Gap** |

**What The House Needs:**
- WebSocket server for streaming model responses
- Real-time conversation updates
- Event publishing/subscriptions for resident state changes

---

### ❌ Milestone 4: Agent API (NOT IMPLEMENTED)

| Feature | Letta Server | The House | Status |
|---------|--------------|-----------|--------|
| Agent execution (run inference) | ✅ | ❌ | **Core Missing** |
| Message history management | ✅ | Partial | House: Storage only |
| Memory manipulation | ✅ | Partial | House: Storage only |
| Tool calling | ✅ | ❌ | **Core Missing** |
| State transitions | ✅ | ❌ | **Core Missing** |

**What The House Needs:**
- `/api/v1/residents/{id}/run` endpoint to execute inference
- Integration with external runtime (Letta, Ollama, etc.)
- State transition events (queued → loading → generating → completed)

---

### ✅ Milestone 5: Data Persistence (COMPLETE)

| Feature | Letta Server | The House | Notes |
|---------|--------------|-----------|-------|
| SQLite/PostgreSQL | ✅ (PostgreSQL) | ✅ (SQLite) | Both complete |
| Migrations | ✅ | ✅ | Both have migration systems |
| Crash recovery | ✅ | ✅ | House has enhanced recovery |

**Note**: Letta uses PostgreSQL; House uses SQLite (local-first).

---

### ❌ Milestone 6: Authentication & Authorization (NOT IMPLEMENTED)

| Feature | Letta Server | The House | Status |
|---------|--------------|-----------|--------|
| API keys | ✅ | ❌ | **Gap** |
| OAuth2 | ✅ (Cloud) | ❌ | **Gap** |
| RBAC | ✅ | ❌ | **Gap** |

**What The House Needs:**
- API key authentication (header: `X-API-Key`)
- Optional OAuth2 for web interface
- Resident-level permissions

---

### ❌ Milestone 7: User Interface (NOT IMPLEMENTED)

| Feature | Letta Server | The House | Status |
|---------|--------------|-----------|--------|
| Web UI | ✅ (letta-oss-ui) | ❌ | **Gap** |
| Resident interaction | ✅ | ❌ | **Gap** |

**What The House Needs:**
- Web interface for residents to interact with humans
- UI for managing rooms, memories, conversations
- Resident identity panels

---

## Key Differences

### 1. Identity Model

**Letta Server**:
- Agent IDs are *runtime-generated*
- Agent state stored alongside runtime state
- Tight coupling between data and runtime

**The House**:
- Resident IDs are *House-owned* (UUIDv7)
- Identity exists independently of runtime
- Runtime is an *attachment* to the resident

### 2. Data Layer

**Letta Server**:
- PostgreSQL (cloud or self-hosted)
- Full ORM with SQLAlchemy
- Complex joins and queries

**The House**:
- SQLite (local-first)
- Simple CRUD with direct SQL
- Optimized for single-server deployment

### 3. Runtime Integration

**Letta Server**:
- Built-in model inference
- Provider adapters (OpenAI, Anthropic, Ollama)
- Streaming responses

**The House**:
- No runtime integration (Milestone 2)
- Runtime is a *plugin* (not built-in)
- Data layer only

---

## Integration Strategy

### How The House Can Leverage Letta

**Option 1: Letta as Runtime Backend**
```
┌─────────────────────────────────────────┐
│       The House API Layer               │
│  /api/v1/residents/{id}/run             │
└─────────────────────────────────────────┘
              ↓ (calls Letta client)
┌─────────────────────────────────────────┐
│       Letta Client / Runtime            │
│  - Model inference                      │
│  - Message streaming                    │
└─────────────────────────────────────────┘
```

**Option 2: Shared Data Schema**
- The House stores resident identity and memories
- Letta stores runtime state (conversations, messages, runs)
- Sync protocol for state reconciliation

### Implementation Roadmap

**Phase 1: Runtime Attachment (Milestone 2)**
1. Add `runtime_url`, `runtime_type`, `runtime_state` columns to residents
2. Implement provider adapter interface
3. Add `/api/v1/residents/{id}/run` endpoint

**Phase 2: Streaming (Milestone 3)**
1. WebSocket server for real-time updates
2. SSE endpoint for model response streaming
3. Event bus for resident state changes

**Phase 3: Agent Execution (Milestone 4)**
1. `/api/v1/residents/{id}/run` with state transitions
2. Tool calling interface
3. Message history management

**Phase 4: UI (Milestone 6)**
1. Web interface for resident management
2. Human-resident interaction
3. Room-based collaboration

---

## Migration Path from Letta to The House

If migrating from Letta Server:

1. **Export Letta data** (agents, conversations, messages)
2. **Import into The House** (residents, memories, conversations)
3. **Map agent IDs → resident IDs**
4. **Use Letta client as runtime** (external to House)

**Example Migration:**
```javascript
// Letta agent → House resident
{
  "agent_id": "letta-123",
  "name": "Alice",
  "system_prompt": "...",
  "state": { ... }
}

// → House resident
{
  "id": "house-uuid-v7",  // New House-owned ID
  "name": "Alice",
  "system_prompt": "...",
  "state": {
    "runtime_id": "letta-123",  // Reference to Letta agent
    "runtime_type": "letta",
    "memory": { ... }  // Letta memories
  }
}
```

---

## Conclusion

| Aspect | Letta Server | The House |
|--------|--------------|-----------|
| **Purpose** | AI runtime orchestration | Resident identity framework |
| **Runtime** | Built-in (OpenAI, Ollama, etc.) | External (plugin) |
| **Data** | PostgreSQL | SQLite |
| **State** | Runtime-coupled | Runtime-agnostic |
| **Maturity** | ✅ Production-ready | ✅ Milestone 1 complete |
| **Gap** | ❌ No identity layer | ❌ No runtime integration |

**Bottom Line**: The House and Letta Server solve different problems. The House provides the *identity layer*; Letta provides the *runtime*. They are best used together.

**Recommended Stack**:
- **Data & Identity**: The House
- **AI Inference**: Letta Server (or Ollama, OpenAI, etc.)
- **Connection**: House API calls Letta client for runtime execution
