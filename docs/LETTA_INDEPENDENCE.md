# Letta Independence Strategy for The House

**Status:** Draft - Analysis and Proposed Architecture

**Date:** 2026-12-01

**Purpose:** Define the path for The House to become independent of Letta while maintaining compatibility with Letta's model inference and tool execution capabilities.

---

## Executive Summary

The House must own **resident identity, persistent state, and orchestration logic**. Letta should remain a **replaceable provider** of model inference, tool execution runtime, and conversation streaming infrastructure.

This document analyzes Letta dependencies in the current implementation and proposes an architecture where The House maintains full control over residents while using Letta as an interchangeable component.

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

## 2. Ownership Boundaries

### 2.1 What The House MUST Own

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

## 6. Migration Stages

### Stage 1: Database Foundation (Weeks 1-2)

**Goal:** Establish House-owned persistent state

- [ ] Implement SQLite database schema (residents, memories, conversations, policies)
- [ ] Implement CRUD operations for residents
- [ ] Implement memory storage and querying
- [ ] Implement conversation metadata storage
- [ ] Add migration tools for data upgrades

**Milestone:** Can create and persist residents without runtime

### Stage 2: Runtime Abstraction (Weeks 3-4)

**Goal:** Define clear interface between House and runtime

- [ ] Design `HouseRuntime` interface (abstract)
- [ ] Implement `LettaAdapter` as first runtime implementation
- [ ] Extract approval workflow from Letta to House policy engine
- [ ] Implement request lifecycle state machine
- [ ] Add WebSocket event streaming

**Milestone:** Runtime is replaceable - can swap Letta for another provider

### Stage 3: Conversation Migration (Weeks 5-6)

**Goal:** House owns conversation state

- [ ] Implement conversation storage and retrieval
- [ ] Decouple transcript streaming from House state
- [ ] Implement transcript accumulation in House
- [ ] Add conversation history API
- [ ] Implement conversation archival (delete from runtime, keep in House)

**Milestone:** Conversations survive runtime restarts

### Stage 4: Permission System (Weeks 7-8)

**Goal:** House owns all authorization

- [ ] Implement policy engine
- [ ] Migrate approval workflow to House
- [ ] Implement actor/resource/action permission model
- [ ] Add audit logging
- [ ] Test permission combinations

**Milestone:** No approval delegated to runtime

### Stage 5: Full Independence (Weeks 9-10)

**Goal:** Letta is optional

- [ ] Implement fallback runtime (e.g., local LLM)
- [ ] Add runtime health monitoring
- [ ] Implement runtime auto-recovery
- [ ] Deprecate Letta-specific types
- [ ] Update documentation

**Milestone:** House works with or without Letta

---

## 7. MVP Requirements

### 7.1 Must-Have for MVP

| Feature | Owner | Notes |
|---------|-------|-------|
| Resident CRUD | House | Persistent identity |
| Memory storage | House | Long-term recall |
| Conversation storage | House | Interaction history |
| Policy-based permissions | House | Access control |
| Request lifecycle | House + Runtime | State machine |
| Model selection | House | Provider configuration |
| API server | House | REST + WebSocket |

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
| **Runtime state leakage** | House must NOT trust runtime to persist state - verify on recovery |
| **Session ID fragmentation** | Store session ID with conversation, use fallback if invalid |
| **Approval race conditions** | House-owned queue with explicit state transitions |
| **Transcript consistency** | House accumulates transcript, runtime streams to it |

### 8.2 Open Questions

1. **Should Letta be a default runtime or optional?**
   - *Decision:* Default for MVP (familiar), replaceable for future

2. **How to handle runtime-specific features (tool usage, etc.)?**
   - *Decision:* House defines capability interface; runtime adapts

3. **Should conversations be stored in House or runtime?**
   - *Decision:* House stores metadata only; runtime stores transcript (but House can request it)

4. **What happens to active sessions on House restart?**
   - *Decision:* House stores session IDs, attempts recovery; cleans up stale sessions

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

---

## 10. References

- [CORE_ARCHITECTURE.md](CORE_ARCHITECTURE.md) - The House technical foundation
- [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) - Implementation roadmap
- [TECHNOLOGY_DECISIONS.md](TECHNOLOGY_DECISIONS.md) - Technology stack decisions
- [`runtime.ts`](../../letta-oss-ui/src/electron/libs/runtime.ts) - Current Letta dependencies

---

**Next Steps:**

1. Review this document with the team
2. Prioritize migration stages based on risk and impact
3. Begin Stage 1 (Database Foundation) implementation
4. Create separate design documents for each major component
