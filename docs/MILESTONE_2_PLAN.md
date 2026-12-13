# Milestone 2: Runtime Integration Implementation Plan

## Current State

The House is at Milestone 1: Resident Identity & Persistence. It has:
- ✅ Persistent resident IDs (UUIDv7)
- ✅ SQLite storage (residents, rooms, memories, conversations)
- ✅ REST API (Express.js)
- ✅ Super-resilient shutdown protocol
- ❌ No runtime integration
- ❌ No model inference
- ❌ No streaming
- ❌ No tool calling

## Milestone 2 Goals

Implement runtime integration so residents can think, communicate, and use tools.

### Core Requirements

1. **Provider Adapter Interface**
   - OpenAI API
   - Anthropic API
   - Ollama (local inference)
   - Letta Server (remote)

2. **Streaming**
   - WebSocket for real-time updates
   - Server-Sent Events (SSE) for model responses
   - Cancellation support

3. **State Transitions**
   - `queued` → `loading` → `ready` → `generating` → `completed`/`failed`/`cancelled`

4. **Tool Calling**
   - Function calling interface
   - Tool execution orchestration

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│              The House API Layer (Express)                      │
│  /api/v1/residents/{id}/run                                     │
│  /api/v1/residents/{id}/stream                                  │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│         Runtime Manager (New Module)                            │
│  - Provider adapter selection                                   │
│  - State machine management                                     │
│  - Request queuing                                              │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│          Provider Adapters (OpenAI, Anthropic, Ollama)         │
│  - Model inference                                              │
│  - Streaming responses                                          │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│        External Services (OpenAI API, Ollama, etc.)            │
└─────────────────────────────────────────────────────────────────┘
```

## Implementation Steps

### Phase 1: Core Infrastructure (Week 1)

#### 1.1 Add Dependencies

```bash
npm install ws node-fetch @types/ws @types/node-fetch
```

#### 1.2 Create Runtime Directory Structure

```
src/runtime/
├── index.js           # Main module
├── manager.js         # State machine, request queue
├── adapters/
│   ├── openai.js      # OpenAI provider
│   ├── anthropic.js   # Anthropic provider
│   ├── ollama.js      # Ollama provider
│   └── letta.js       # Letta Server provider
├── streaming.js       # WebSocket/SSE handling
└── tools.js           # Tool calling interface
```

### Phase 2: Provider Adapters (Week 2)

#### 2.1 OpenAI Adapter

- Model list endpoint
- Chat completion (streaming/non-streaming)
- Tool calling support
- Error handling

#### 2.2 Ollama Adapter

- Model list via `/api/tags`
- Chat completion via `/api/chat`
- Streaming with `stream: true`
- Error handling

#### 2.3 Letta Server Adapter

- Agent run endpoint
- Message history management
- Memory synchronization

### Phase 3: State Machine (Week 3)

#### 3.1 Request State Tracking

```javascript
// Database schema addition
CREATE TABLE runtime_requests (
  id TEXT PRIMARY KEY,
  resident_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued', 'loading', 'ready', 'generating', 'completed', 'failed', 'cancelled')),
  model TEXT,
  prompt TEXT,
  response TEXT,
  error TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  started_at DATETIME,
  completed_at DATETIME
);
```

#### 3.2 State Transitions

- `queued` → `loading` (when request is picked up)
- `loading` → `ready` (when model is loaded into context)
- `ready` → `generating` (when generation starts)
- `generating` → `completed` (when response received)
- `generating` → `failed` (on error)
- `generating` → `cancelled` (on user request)

### Phase 4: Streaming (Week 4)

#### 4.1 WebSocket Server

- Connection management
- Per-resident subscription
- Real-time updates

#### 4.2 SSE Endpoint

- `/api/v1/residents/{id}/stream`
- Server-Sent Events for model response
- Heartbeat for connection health

### Phase 5: Tool Calling (Week 5)

#### 5.1 Tool Interface

```javascript
{
  name: "get_weather",
  description: "Get weather for a location",
  parameters: {
    type: "object",
    properties: {
      location: { type: "string" }
    }
  }
}
```

#### 5.2 Tool Execution

- Tool registration
- Function calling
- Result return to model

## API Endpoints

### New Endpoints

```
POST   /api/v1/residents/{id}/run          # Execute inference
POST   /api/v1/residents/{id}/stream       # Start streaming
GET    /api/v1/residents/{id}/requests      # List requests
GET    /api/v1/residents/{id}/requests/{req_id}  # Request status
DELETE /api/v1/residents/{id}/requests/{req_id}  # Cancel request
GET    /api/v1/providers/models             # List available models
POST   /api/v1/runtime/config               # Configure runtime
```

### Modified Endpoints

- `PATCH /api/v1/residents/{id}` - Add `runtime_config` field
- `GET /api/v1/residents/{id}` - Include runtime state

## Database Schema Changes

Add runtime tables:

```sql
-- Runtime request tracking
CREATE TABLE runtime_requests (
  id TEXT PRIMARY KEY,
  resident_id TEXT NOT NULL,
  state TEXT NOT NULL,
  model TEXT,
  prompt TEXT,
  response TEXT,
  error TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  started_at DATETIME,
  completed_at DATETIME,
  FOREIGN KEY (resident_id) REFERENCES residents(id)
);

-- Runtime configuration per resident
ALTER TABLE residents ADD COLUMN runtime_type TEXT;
ALTER TABLE residents ADD COLUMN runtime_config TEXT;
ALTER TABLE residents ADD COLUMN runtime_state TEXT;
```

## Testing Strategy

### Unit Tests

- Provider adapters (mock API responses)
- State machine transitions
- Request queue

### Integration Tests

- End-to-end inference
- Streaming responses
- Tool calling
- Error handling

### Test Cases

1. **OpenAI**: Complete inference with streaming
2. **Ollama**: Local model inference
3. **Letta**: Remote runtime integration
4. **State transitions**: All state changes
5. **Cancellation**: Request cancellation
6. **Tool calling**: Function execution

## Success Criteria

Milestone 2 is complete when:

1. ✅ Residents can send messages to a model provider
2. ✅ Responses are streamed in real-time
3. ✅ State transitions work correctly
4. ✅ Request cancellation works
5. ✅ Tool calling interface is functional
6. ✅ Multiple provider adapters work
7. ✅ Database schema supports runtime tracking

## Priority Order

1. **OpenAI adapter** (most commonly used)
2. **State machine** (core infrastructure)
3. **Streaming** (user experience)
4. **Ollama adapter** (local inference)
5. **Letta adapter** (integration with Letta)
6. **Tool calling** (advanced features)

## Notes

- The House remains runtime-agnostic: residents can use any provider
- State is persisted in SQLite for crash recovery
- Streaming enabled via WebSocket/SSE
- No dependency on Letta Code or Letta Server
- Future: Letta Server can be one of the providers
