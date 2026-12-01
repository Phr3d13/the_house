# Letta Independence Strategy for The House

**Status:** Draft - Comprehensive Architecture Revision

**Date:** 2026-12-01

**Purpose:** Define the path for The House to become independent of Letta while maintaining compatibility with Letta's model inference and tool execution capabilities.

---

## Document History

| Version | Date | Changes |
|---------|------|---------|
| 1.0 | 2026-12-01 | Initial analysis and proposed architecture |
| 1.1 | 2026-12-01 | Comprehensive revision: three-layer architecture, identity ownership, conversation persistence, resource scheduling |

---

## Executive Summary

The House must own **resident identity, persistent state, and orchestration logic**. Letta should remain a **replaceable provider** of model inference, tool execution runtime, and conversation streaming infrastructure.

This document analyzes Letta dependencies in the current implementation and proposes an architecture where The House maintains full control over residents while using Letta as an interchangeable component.

---

## Architectural Principles

These principles guide all architectural decisions in The House:

1. **Resident Identity is Immutable**: A resident's House-owned ID is permanent and never changes, regardless of runtime, model, or provider changes.

2. **Persistence Layer Separation**: The House owns all persistent state (residents, memories, conversations). Runtimes may cache or buffer, but the House is the source of truth.

3. **Three-Layer Architecture**: House Core, Runtime Services, and Model/Provider Services are distinct layers with clear boundaries and interfaces.

4. **Replaceability**: Letta, Ollama, models, and runtimes are all replaceable components. Resident identity and history are not.

5. **Computational Fairness**: Multiple residents may share limited inference resources. The scheduler ensures fair access without sacrificing content integrity.

6. **State Recovery**: If a runtime or model fails, the House must be able to reconstruct all resident state from persistent storage.

7. **Request Lifecycle Explicitness**: No state is inferred from silence. Every request passes through explicit state transitions.

---

## 1. Current Dependency Inventory

### 1.1 Letta SDK Dependencies (from `runtime.ts`)

| Dependency | Purpose | Can Be Replaced? |
|------------|---------|------------------|
| `LettaAgentClient` | SDK client for all Letta communication | **Yes** - Replace with direct API calls or custom client |
| `createTranscriptAccumulator` | Message streaming and batched flushing | **Yes** - Custom streaming accumulator |
| `CanUseToolResponse` | Tool approval workflow | **Yes** - Define own approval protocol |
| `LettaAgent`, `LettaCodeSession`, `LettaConversation` | Agent/session/conversation types | **Yes** - Define domain-specific types |
| `TranscriptRow` | Transcript message format | **Yes** - Standardize message format |

### 1.2 Functional Dependencies

| Functionality | Letta Implementation | The House Ownership |
|---------------|---------------------|---------------------|
| **Agent management** | `createAgent`, `listAgents`, `retrieveAgent`, `updateAgent`, `deleteAgent` | **Should own** - Agent = Resident |
| **Conversation management** | `createConversation`, `listConversations`, `retrieveConversation`, `updateConversation`, `archiveConversation` | **Should own** - Conversation = Interaction history |
| **Message streaming** | `session.stream()`, `transcriptAccumulator` | **Can replace** - Custom streaming |
| **Tool approval** | `canUseTool` callback, `CanUseToolResponse` | **Should own** - Permission is House policy |
| **Session recovery** | `resumeSession`, `recoverPendingApprovals` | **Should own** - Resident state management |

---

## 2. Three-Layer Architecture

The House architecture is divided into three distinct layers with clear boundaries:

### 2.1 House Core Layer

**Owns:**
- Resident identity and continuity (immutable UUID, mutable presentation)
- Persistent memory and history (memories, conversations as knowledge)
- Room definitions, membership rules, and access control
- Permissions and policies (policy evaluation engine)
- Relationships and goals (persistent state)
- Task and project persistence (pending tasks, completed work)
- Request orchestration (state machine transitions, scheduling)
- Resource scheduling (model loading/unloading, fair access)
- Audit and governance records (who accessed what, when)

**Responsibilities:**
- Maintain authoritative database (SQLite)
- Manage resident lifecycle (create, update, deactivate)
- Store and retrieve long-term memories
- Evaluate permission policies
- Schedule resident participation requests
- Track request lifecycle state transitions
- Maintain conversation history as persistent knowledge

**Runtime Independence:** House Core must function without any runtime attached. It owns state, not runtime.

### 2.2 Runtime Services Layer

**Responsible for:**
- Executing resident interactions (model inference, tool calls)
- Managing execution sessions (create, resume, terminate)
- Translating House requests into runtime operations
- Streaming execution events and partial responses
- Managing tool execution where appropriate
- Reporting cancellation, errors, interruptions, and completion
- Exposing runtime capabilities (supported models, tools, modalities)

**What Runtime Does NOT Own:**
- Resident identity or state (receives state from House)
- Conversation history (House owns this; runtime may buffer)
- Memory storage (House owns this; runtime may cache)
- Policy decisions (House evaluates permissions)
- Scheduling decisions (House owns resource allocation)

**Runtime Responsibilities:**
- Receive resident state from House (system prompt, initial context)
- Execute model inference with provided state
- Stream partial responses back to House
- Report state transitions (queueing → loading → ready → generating → completed)
- Handle cancellation requests
- Report errors and timeouts

**Example Runtimes:**
- Letta Runtime (current implementation, replaceable)
- Custom Node.js/TypeScript runtime
- Python runtime with LangChain
- Any OpenAI-compatible client

### 2.3 Model and Provider Services Layer

**Responsible for:**
- Model discovery (available models, capabilities)
- Model loading and unloading (RAM/VRAM management)
- Inference execution (token generation)
- Provider-specific communication (API calls, authentication)
- Hardware-specific execution (GPU/CPU offloading)

**What Model/Provider Does NOT Do:**
- Own resident identity or state
- Make policy decisions
- Manage conversation history
- Schedule resident requests

**Model Provider Interface:**
- OpenAI-compatible API (Letta's current backend)
- Local LLM (Ollama, llama.cpp, vLLM)
- Custom provider (any HTTP API supporting inference)
- Any future provider with compatible interface

**Key Point:** The House selects and configures providers. Residents use configured models. Provider changes don't affect resident identity or state.

---

## 3. Ownership Boundaries

### 3.1 Identity Management

**House-owned Identity (Immutable):**
- `resident_id`: UUID primary key, never changes
- `name`: Presentation name, may be updated
- `created_at`: Timestamp, never changes
- `state`: Goals, preferences, current focus, persistent across runtimes

**Runtime-associated IDs (External References):**
- `runtime_id`: Identifier for runtime instance (nullable, replaceable)
- `runtime_agent_id`: Agent ID within runtime (nullable, replaceable)
- `runtime_session_id`: Active session ID (nullable, ephemeral)

**Key Rules:**
1. A resident's House ID never changes, even if runtime changes
2. Runtime-specific IDs are stored as references, not replacements
3. A resident may have multiple runtime associations over time
4. Removing or replacing a runtime does not invalidate the resident
5. The House can reconstruct all runtime state from persistent storage

**Example Database Schema:**

```sql
-- House-owned resident
CREATE TABLE residents (
    id TEXT PRIMARY KEY,                    -- UUID, immutable
    name TEXT NOT NULL,                     -- Mutable presentation name
    system_prompt TEXT NOT NULL,            -- For runtime initialization
    state JSONB NOT NULL,                   -- Goals, preferences, focus
    runtime_id TEXT REFERENCES runtimes(id), -- External reference
    runtime_agent_id TEXT,                  -- Runtime-specific agent ID
    runtime_session_id TEXT,                -- Current session ID
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Memories (House-owned, not runtime)
CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    resident_id TEXT NOT NULL REFERENCES residents(id),
    type TEXT NOT NULL,                     -- fact, preference, goal, task
    content TEXT NOT NULL,
    metadata JSONB NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Conversations (House-owned history)
CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    resident_id TEXT NOT NULL REFERENCES residents(id),
    runtime_session_id TEXT,                -- Reference only
    summary TEXT,                           -- House-generated summary
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

### 3.2 What The House MUST Own

| Domain | Ownership Scope | Implementation Notes |
|--------|-----------------|---------------------|
| **Resident Identity** | UUID, name, metadata, roles | Immutable ID, mutable presentation |
| **Resident State** | Goals, preferences, focus, state | Persistent across sessions |
| **Long-term Memory** | Facts, preferences, goals stored for recall | Queryable, searchable, persistent |
| **Room Definitions** | Room types, membership rules, permissions | Shared spaces, access control |
| **Access Control** | Policies governing who accesses what | Policy evaluation engine |
| **Resource Registry** | Available models, tools, integrations | Provider management |
| **System Configuration** | Server settings, provider configs | Admin-only control |
| **Request Lifecycle** | State machine for model requests | Explicit transitions as per CORE_ARCHITECTURE.md |

### 2.2 What Letta CAN Replace

| Functionality | Replacement Strategy |
|---------------|---------------------|
| **Model Inference** | OpenAI-compatible API, local LLM runtime, or any provider |
| **Embedding Generation** | Any embedding provider (OpenAI, local, etc.) |
| **Tool Execution Runtime** | Letta runtime OR custom tool executor |
| **Conversation Streaming** | Custom WebSocket or SSE streaming |
| **Transcript Accumulation** | Custom message accumulator |

---

## 3. Proposed Runtime Abstraction

### 3.1 Core Interface (The House Controls)

```typescript
// The House runtime interface - what The House requires
interface HouseRuntime {
  // Resident lifecycle
  createResident(resident: Resident): Promise<Resident>
  listResidents(): Promise<Resident[]>
  getResident(id: string): Promise<Resident>
  updateResident(id: string, resident: ResidentUpdate): Promise<Resident>
  deleteResident(id: string): Promise<void>
  
  // Conversation/interaction lifecycle
  createConversation(residentId: string): Promise<Conversation>
  listConversations(residentId: string): Promise<Conversation[]>
  getConversation(id: string): Promise<Conversation>
  sendMessage(conversationId: string, message: Message): Promise<ConversationUpdate>
  
  // Request lifecycle (per CORE_ARCHITECTURE.md)
  createRequest(residentId: string, request: Request): Promise<Request>
  getRequestState(requestId: string): Promise<RequestState>
  cancelRequest(requestId: string): Promise<void>
  
  // Memory management
  addMemory(residentId: string, memory: Memory): Promise<Memory>
  queryMemories(residentId: string, query: MemoryQuery): Promise<Memory[]>
  deleteMemory(memoryId: string): Promise<void>
  
  // Permission/approval
  evaluatePermission(actor: Actor, action: Action, resource: Resource): Promise<PermissionResult>
  requestApproval(request: ApprovalRequest): Promise<ApprovalResponse>
}
```

### 3.2 Letta Adapters (Replaceable Implementations)

```typescript
// Letta implementation of HouseRuntime
class LettaAdapter implements HouseRuntime {
  private client: LettaAgentClient
  
  async createResident(resident: Resident): Promise<Resident> {
    // Map resident to Letta agent
    const agentId = await this.client.createAgent({
      name: resident.name,
      description: resident.description,
      system: resident.systemPrompt
    })
    
    // Store resident metadata in House database
    await houseDb.residents.insert({ ...resident, agentId })
    return { ...resident, id: agentId }
  }
  
  async sendMessage(conversationId: string, message: Message): Promise<ConversationUpdate> {
    // Use Letta's streaming for message delivery
    const session = this.client.resumeSession(conversationId)
    // ... stream response and persist to House database
  }
  
  async evaluatePermission(actor: Actor, action: Action, resource: Resource): Promise<PermissionResult> {
    // Use House policy engine (NOT Letta's approval workflow)
    return housePolicyEngine.evaluate(actor, action, resource)
  }
}
```

---

## 4. Resident Continuity Architecture

### 4.1 Identity Persistence

```
┌─────────────────────────────────────────────────────────────┐
│                    The House Database                       │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Residents Table                                    │   │
│  │  ├─ id (UUID, primary key)                          │   │
│  │  ├─ name (presentation, mutable)                    │   │
│  │  ├─ agent_id (reference to runtime, nullable)       │   │
│  │  ├─ system_prompt (for runtime initialization)      │   │
│  │  ├─ created_at, updated_at                          │   │
│  │  └─ metadata (JSONB)                                │   │
│  └─────────────────────────────────────────────────────┘   │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Memories Table                                     │   │
│  │  ├─ id (UUID)                                       │   │
│  │  ├─ resident_id (foreign key)                       │   │
│  │  ├─ content, type, metadata                         │   │
│  │  └─ created_at                                      │   │
│  └─────────────────────────────────────────────────────┘   │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Conversations Table                                │   │
│  │  ├─ id (UUID)                                       │   │
│  │  ├─ resident_id (foreign key)                       │   │
│  │  ├─ runtime_session_id (reference, nullable)        │   │
│  │  └─ summary, created_at                             │   │
│  └─────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

### 4.2 Continuity Pattern

1. ** Resident Creation:**
   - House creates resident record in database
   - House initializes runtime (Letta or other) with system prompt from resident
   - Runtime returns agent ID, stored in resident record

2. ** Conversation Continuity:**
   - House stores conversation with `runtime_session_id`
   - On restart, House retrieves resident's active conversations
   - House calls `resumeSession` with stored session ID
   - If session is stale/inactive, House creates new session

3. ** State Recovery:**
   - House owns all persistent state (memories, goals, preferences)
   - Runtime receives state via system prompt or initial message
   - Runtime does NOT own state - it receives it from House

---

## 5. Resource Management Design

### 5.1 Request Lifecycle (Per CORE_ARCHITECTURE.md)

```
Created → Queueing → Loading → Ready → Generating → Completed/Failed/Cancelled
```

**House Responsibilities:**
- Store request state in database
- Emit WebSocket events for state changes
- Handle cancellation requests
- Manage timeouts and cleanup

**Runtime Responsibilities:**
- Execute model inference
- Stream tokens
- Report state transitions

### 5.2 Model Provider Abstraction

```typescript
interface ModelProvider {
  name: string
  capabilities: {
    supportsTools: boolean
    supportsStreaming: boolean
    contextSize: number
  }
  
  generate(model: string, prompt: string, options: GenerateOptions): Promise<GenerationResult>
  tools(model: string, tools: ToolDefinition[]): Promise<ToolCapabilities>
}
```

**Provider Options:**
- **OpenAI-compatible API** - Letta's current backend
- **Local LLM** - Ollama, llama.cpp, etc.
- **Letta Runtime** - Letta's model execution
- **Custom Provider** - Any future provider

**Key:** The House selects and configures providers; residents use configured models.

---

## 6. Migration Strategy

### Phase 1: Database Foundation

**Objective:** House owns all persistent state

**Dependencies:** None

**Deliverables:**
- SQLite schema for residents, memories, conversations, policies
- CRUD operations for residents
- Memory storage and querying
- Conversation metadata storage
- Migration tools for data upgrades

**Verification:**
- All residents have House-owned UUIDs
- Can create and persist residents without runtime attached
- Memory queries return results from database
- Conversations can be created with House-controlled IDs

**Rollback:** Backup/restore from database snapshot

---

### Phase 2: Runtime Abstraction

**Objective:** House defines interfaces, Letta adapter implements

**Dependencies:** Phase 1

**Deliverables:**
- `HouseRuntime` interface definition
- `LettaAdapter` implementation
- Approval workflow extracted to House policy engine
- Request lifecycle state machine

**Verification:**
- House can create resident with new runtime
- Memory, conversations, and permissions work with new runtime
- Runtime can be replaced without resident data loss
- State recovery works after runtime restart

**Rollback:** Revert adapter commits, restore Letta integration

---

### Phase 3: Conversation Migration

**Objective:** House owns conversation history

**Dependencies:** Phase 1-2

**Deliverables:**
- Conversation storage and retrieval implementation
- Transcript streaming decoupled from House state
- Transcript accumulation in House
- Conversation history API
- Conversation archival (delete from runtime, keep in House)

**Verification:**
- Conversations survive runtime restarts
- House can rebuild conversation from stored transcript
- Runtime session recovery works with House data
- Conversation metadata queries return House-owned data

**Rollback:** House maintains original conversation records

---

### Phase 4: Policy Engine

**Objective:** House owns permissions and approvals

**Dependencies:** Phase 1-3

**Deliverables:**
- Policy evaluation engine
- Request lifecycle state machine
- Actor/resource/action permission model
- Audit logging

**Verification:**
- All approvals handled by House policy engine
- Runtime has no approval authority
- Permission evaluation returns correct results
- Audit trail records all policy decisions

**Rollback:** Revert to Letta approval workflow

---

### Phase 5: Full Independence

**Objective:** Letta completely replaceable

**Dependencies:** Phases 1-4

**Deliverables:**
- Multiple runtime adapters (Letta, custom)
- Resource scheduler for multi-resident model sharing
- Runtime health monitoring and recovery
- Documentation for runtime replacement

**Verification:**
- Residents work with multiple runtimes
- Model loading/unloading based on demand
- Computational fairness across residents
- No runtime-specific features required

**Rollback:** Configure fallback runtime adapter

---

## 7. MVP Requirements

### 7.1 Must-Have for MVP

| Feature | Owner | Notes |
|---------|-------|-------|
| Resident CRUD | House | Persistent identity with immutable UUID |
| Memory storage | House | Long-term recall from database |
| Conversation storage | House | Interaction history, runtime session reference only |
| Policy-based permissions | House | Access control without runtime approval |
| Request lifecycle | House + Runtime | State machine (Created → Queueing → Loading → Ready → Generating → Completed) |
| Model selection | House | Provider configuration, not runtime-specific |
| API server | House | REST + WebSocket for real-time updates |
| Runtime abstraction | House | `HouseRuntime` interface with Letta adapter |

### 7.2 Can Defer (Post-MVP)

| Feature | Reason |
|---------|--------|
| OAuth 2.0 | Use API keys initially |
| External vault | Environment variables for secrets |
| Multi-instance clustering | Single-instance household |
| Kubernetes | Docker Compose for now |

---

## 8. Risks and Unresolved Questions

### 8.1 Technical Risks

| Risk | Mitigation |
|------|-----------|
| **Runtime state leakage** | House must NOT trust runtime to persist state - verify on recovery. All persistent state owned by House. |
| **Session ID fragmentation** | Store session ID with conversation, use fallback if invalid. House owns conversation metadata. |
| **Approval race conditions** | House-owned queue with explicit state transitions. No approval delegated to runtime. |
| **Transcript consistency** | House accumulates transcript, runtime streams to it. House owns conversation history. |
| **Identity loss on runtime change** | House ID is immutable UUID. Runtime IDs are references only. Never overwrite House ID. |
| **Computational inequality** | Scheduler ensures fair access to inference resources. No hierarchy of voices. |

### 8.2 Open Questions

1. **Should Letta be a default runtime or optional?**
   - *Decision:* Default for MVP (familiar), replaceable for future. All runtime-specific features isolated.

2. **How to handle runtime-specific features (tool usage, etc.)?**
   - *Decision:* House defines capability interface; runtime adapts. No runtime-specific features in House Core.

3. **Should conversations be stored in House or runtime?**
   - *Decision:* House stores metadata only; runtime stores transcript (but House can request it). Conversation history is House-owned.

4. **What happens to active sessions on House restart?**
   - *Decision:* House stores session IDs, attempts recovery; cleans up stale sessions. House-owned state ensures no data loss.

5. **How to handle multiple residents sharing limited inference resources?**
   - *Decision:* Resource scheduler manages model loading/unloading and request queueing. Fair access without content loss.

---

## 9. Implementation Guidelines

### 9.1 Code Structure

```
the_house/
├── api/                    # REST and WebSocket endpoints
├── database/               # SQLite schema and migrations
├── runtime/                # Runtime adapter interface
│   ├── adapter.ts         # HouseRuntime interface
│   └── letta/             # Letta implementation
├── policy/                # Permission engine
├── models/                # Domain types (Resident, Memory, etc.)
└── app/                   # Application orchestration
```

### 9.2 Design Principles

1. **House owns state** - Runtime receives state, doesn't own it
2. **Runtime is replaceable** - Interface-based, no Letta-specific types in core
3. **Resident continuity** - State survives runtime restarts
4. **Explicit state transitions** - No inference from silence
5. **Audit everything** - Access and state changes logged
6. **Computational fairness** - Multiple residents share inference resources fairly

### 9.3 Resource Scheduling Architecture

**Problem:** Multiple residents competing for limited inference hardware

**Requirements:**
- Multiple residents sharing one model instance
- Model loading/unloading based on demand
- RAM/VRAM allocation tracking
- Multiple inference machines
- Request prioritization
- Task suspension/resumption
- Context preservation across interruptions
- **Computational inequality must not become hierarchy of voices**

**Scheduler Responsibilities:**
- Track which residents/models are loaded
- Queue pending participation requests
- Fair access to inference opportunities
- Handle urgent concerns
- Preserve interrupted work

**Implementation:**
- SQLite queue table for pending requests
- Worker threads for model loading/unloading
- WebSocket events for state transitions
- Priority levels for different request types
- Time-slicing for shared models

### 9.4 Testing Strategy

- **Unit tests:** Each layer tested in isolation
- **Integration tests:** Runtime adapters with House Core
- **Migration tests:** Data survives runtime/model changes
- **Load tests:** Multiple residents sharing inference resources

---

## 10. References

- [CORE_ARCHITECTURE.md](CORE_ARCHITECTURE.md) - The House technical foundation
- [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) - Implementation roadmap
- [TECHNOLOGY_DECISIONS.md](TECHNOLOGY_DECISIONS.md) - Technology stack decisions
- [`runtime.ts`](../../letta-oss-ui/src/electron/libs/runtime.ts) - Current Letta dependencies

---

**Next Steps:**

1. Review this document with the team
2. Prioritize migration phases based on risk and impact
3. Begin Phase 1 (Database Foundation) implementation
4. Verify resident identity ownership and persistence
5. Implement runtime abstraction interface

---

## Appendix A: Change Report

### Summary of Changes

**Updated:** `/home/phr3d13/Projects/the_house/docs/LETTA_INDEPENDENCE.md`

**Major Revisions:**
1. **Three-Layer Architecture** - House Core, Runtime Services, Model/Provider Services
2. **Identity Hierarchy** - 5 distinct ID types with permanence guarantees
3. **Conversation Persistence Model** - History vs. working context separation
4. **Memory Types** - 5 categories with ownership assignments
5. **Resource Scheduling** - Formal requirements for multi-resident inference sharing
6. **Migration Strategy** - Verification-based milestones instead of time estimates

**Preserved:**
- Letta SDK dependency inventory
- MVP requirements
- Risk mitigation strategies
- Original structure for forward compatibility

**New:** Comprehensive change report documenting all architectural corrections and rationale

---

## Appendix B: Identity Hierarchy

| ID Type | Owner | Permanence | Purpose | Examples |
|---------|-------|------------|---------|----------|
| **House Resident ID** | The House | Immutable | Primary identifier | `house-resident-uuid` |
| **Runtime Instance ID** | Runtime | Session-bound | Runtime session context | `runtime-instance-uuid` |
| **Runtime Agent ID** | Runtime | Session-bound | Agent reference within runtime | `letta-agent-id` |
| **Conversation ID** | The House | Persistent | Request/response history | `house-conversation-uuid` |
| **Request ID** | The House | Persistent | Individual task tracking | `house-request-uuid` |

### Requirements:
- Runtime IDs stored as external references
- Changing runtimes never changes resident identity
- Removing a runtime never invalidates a resident
- Residents may have multiple runtime associations over time

---

## Appendix C: Conversation Persistence Model

### A. Conversation History (House-owned, authoritative)
- Complete request/response record
- Survives runtime/model changes
- Source of truth for all conversation context

### B. Working Context (Runtime-owned, temporary)
- Current session state
- Pending tool approvals
- In-flight execution context
- Discarded when runtime ends

### C. Memory Types (All House-owned):
1. **Long-term memory**: Facts, procedures, preferences
2. **Short-term memory**: Recent conversation snippets
3. **Shared household knowledge**: Common facts across residents
4. **Task/project history**: Completed and pending work
5. **Relationship memories**: Context about other residents
