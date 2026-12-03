# Runtime Integration Strategy: Leveraging Letta Agent SDK

## Executive Summary

**Decision**: Use Letta Agent SDK (`@letta-ai/letta-agent-sdk`) as the foundation for runtime integration in The House.

**Rationale**: Letta Code already implements the full state machine, streaming, tool calling, and provider management that The House needs. The SDK provides a clean programmatic interface.

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│         The House API Layer (Express)                           │
│  /api/v1/residents/{id}/generate                                │
│  /api/v1/residents/{id}/stream                                  │
│  /api/v1/residents/{id}/config                                  │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│      Letta Agent SDK Client (Wrapper Layer)                     │
│  - Manages LettaAgentClient                                     │
│  - Handles agent lifecycle                                      │
│  - Provides provider abstraction                                │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│        Letta Agent SDK Runtime                                  │
│  - Session management                                           │
│  - Streaming (WebSocket/SSE)                                    │
│  - Tool calling                                                 │
│  - State machine (queued→loading→ready→generating→completed)   │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│         Letta Code App Server                                   │
│  - Local or remote runtime                                      │
│  - Provider adapters (OpenAI, Ollama, etc.)                     │
└─────────────────────────────────────────────────────────────────┘
```

---

## SDK Capabilities Analysis

### What Letta Agent SDK Provides

1. **Agent Management**
   - Create agents once, resume from anywhere
   - System prompt configuration
   - Memory filesystem (memfs) support
   - Tags and metadata

2. **Session Management**
   - Create new conversations
   - Resume existing conversations
   - Message history persistence
   - Conversation forking

3. **Streaming**
   - WebSocket-based streaming
   - Real-time token streaming
   - Message type filtering (assistant, tool_call, tool_result, reasoning)

4. **Tool Calling**
   - Function calling interface
   - Tool approval workflow
   - External tool registration
   - MCP (Model Context Protocol) integration

5. **Provider Support**
   - OpenAI (via API key)
   - Anthropic (via API key)
   - Local inference (via Letta Code app server)
   - Remote app servers

6. **State Machine**
   - Queued → Loading → Ready → Generating → Completed/Failed/Cancelled
   - Built into the protocol

### What The House Needs to Add

1. **Resident-to-Agent Mapping**
   - Map resident UUID to agent ID
   - Persist agent ID in database
   - Handle agent creation on first run

2. **Runtime Configuration**
   - Provider selection (OpenAI, Ollama, etc.)
   - Model selection per resident
   - System prompt customization per resident
   - Memory persistence

3. **API Endpoints**
   - `/api/v1/residents/{id}/generate` - Single inference
   - `/api/v1/residents/{id}/stream` - Streaming inference
   - `/api/v1/residents/{id}/config` - Runtime configuration
   - `/api/v1/residents/{id}/history` - Conversation history

4. **Database Schema**
   - Store agent ID with resident
   - Store runtime configuration
   - Store conversation history (optional - SDK handles this)

---

## Implementation Plan

### Phase 1: Core Wrapper (Week 1)

#### 1.1 Create Runtime Wrapper Module

```javascript
// src/runtime/index.js
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";

export class RuntimeClient {
  constructor(options = {}) {
    this.client = new LettaAgentClient({
      backend: options.backend || "local",
      appServer: options.appServer || {}
    });
    this.agents = new Map(); // residentId -> agentId mapping
  }

  async createAgent(residentId, options) {
    const agentId = await this.client.createAgent({
      systemPrompt: options.systemPrompt,
      memfs: true, // Use memory filesystem
      model: options.model,
      tags: [`resident:${residentId}`]
    });
    this.agents.set(residentId, agentId);
    return agentId;
  }

  async getAgent(residentId) {
    if (!this.agents.has(residentId)) {
      // Try to find existing agent by tag
      // Or create new if not found
    }
    return this.agents.get(residentId);
  }

  async sendMessage(residentId, message, options = {}) {
    const agentId = await this.getAgent(residentId);
    const session = this.client.resumeSession(agentId);
    
    try {
      await session.send(message);
      
      const results = [];
      for await (const msg of session.stream()) {
        if (msg.type === "assistant") {
          results.push(msg);
        }
      }
      return results;
    } finally {
      session.close();
    }
  }

  async close() {
    await this.client.close();
  }
}
```

#### 1.2 Database Schema Updates

```sql
-- Add runtime columns to residents table
ALTER TABLE residents ADD COLUMN agent_id TEXT;
ALTER TABLE residents ADD COLUMN runtime_provider TEXT;
ALTER TABLE residents ADD COLUMN runtime_model TEXT;
ALTER TABLE residents ADD COLUMN runtime_config TEXT;

-- Create runtime sessions table for tracking
CREATE TABLE runtime_sessions (
  id TEXT PRIMARY KEY,
  resident_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  conversation_id TEXT,
  state TEXT CHECK(state IN ('active', 'paused', 'closed')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME,
  FOREIGN KEY (resident_id) REFERENCES residents(id)
);
```

---

### Phase 2: Provider Configuration (Week 2)

#### 2.1 Provider Options

```javascript
// src/runtime/providers.js
export const PROVIDERS = {
  openai: {
    name: "OpenAI",
    backend: "remote",
    configFields: ["apiKey", "model"],
    defaults: {
      model: "gpt-4o"
    }
  },
  anthropic: {
    name: "Anthropic",
    backend: "remote",
    configFields: ["apiKey", "model"],
    defaults: {
      model: "claude-3-5-sonnet"
    }
  },
  ollama: {
    name: "Ollama",
    backend: "local",
    configFields: ["baseUrl", "model"],
    defaults: {
      baseUrl: "http://localhost:11434",
      model: "llama2"
    }
  },
  letta: {
    name: "Letta Server",
    backend: "remote",
    configFields: ["baseUrl", "apiKey"],
    defaults: {
      baseUrl: "http://localhost:8080"
    }
  }
};
```

#### 2.2 Runtime Configuration API

```javascript
// src/runtime/config.js
export function validateProviderConfig(provider, config) {
  const providerDef = PROVIDERS[provider];
  if (!providerDef) {
    throw new Error(`Unknown provider: ${provider}`);
  }
  
  const missing = providerDef.configFields.filter(
    field => !config[field] && !providerDef.defaults?.[field]
  );
  
  if (missing.length > 0) {
    throw new Error(`Missing required fields: ${missing.join(", ")}`);
  }
  
  return true;
}

export async function configureRuntime(residentId, provider, config) {
  // Validate config
  validateProviderConfig(provider, config);
  
  // Update database
  await db.run(
    `UPDATE residents SET runtime_provider = ?, runtime_config = ? WHERE id = ?`,
    [provider, JSON.stringify(config), residentId]
  );
  
  // Store agent ID if not exists
  if (!config.agentId) {
    const agentId = await runtimeClient.createAgent(residentId, {
      systemPrompt: config.systemPrompt,
      model: config.model
    });
    
    await db.run(
      `UPDATE residents SET agent_id = ? WHERE id = ?`,
      [agentId, residentId]
    );
  }
}
```

---

### Phase 3: API Endpoints (Week 3)

#### 3.1 Generate Endpoint

```javascript
// src/api/v1.js
import express from "express";
import { RuntimeClient } from "../runtime/index.js";
import { configureRuntime, validateProviderConfig } from "../runtime/config.js";

const router = express.Router();
const runtimeClient = new RuntimeClient();

// POST /api/v1/residents/{id}/generate
router.post("/residents/:id/generate", async (req, res) => {
  const { id } = req.params;
  const { message, provider, config } = req.body;
  
  try {
    // Configure runtime if provider specified
    if (provider) {
      await configureRuntime(id, provider, config || {});
    }
    
    // Get agent and send message
    const results = await runtimeClient.sendMessage(id, message);
    
    res.json({
      success: true,
      responses: results
    });
  } catch (error) {
    console.error("Generation error:", error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// POST /api/v1/residents/{id}/stream
router.post("/residents/:id/stream", async (req, res) => {
  const { id } = req.params;
  const { message } = req.body;
  
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  
  try {
    const agentId = await runtimeClient.getAgent(id);
    const session = runtimeClient.client.resumeSession(agentId);
    
    await session.send(message);
    
    for await (const msg of session.stream()) {
      if (msg.type === "assistant") {
        res.write(`data: ${JSON.stringify(msg)}\n\n`);
      }
    }
    
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (error) {
    res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
    res.end();
  }
});

// GET /api/v1/residents/{id}/history
router.get("/residents/:id/history", async (req, res) => {
  const { id } = req.params;
  
  try {
    const agentId = await runtimeClient.getAgent(id);
    const session = runtimeClient.client.resumeSession(agentId);
    
    const { messages } = await session.listMessages({
      limit: 50,
      order: "desc"
    });
    
    res.json({
      success: true,
      messages
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

export default router;
```

---

### Phase 4: State Persistence (Week 4)

#### 4.1 Agent ID Lookup

```javascript
// src/runtime/mapping.js
export async function getAgentId(residentId) {
  // First check in-memory cache
  if (runtimeClient.agents.has(residentId)) {
    return runtimeClient.agents.get(residentId);
  }
  
  // Check database
  const resident = await db.get(
    `SELECT agent_id FROM residents WHERE id = ?`,
    [residentId]
  );
  
  if (resident?.agent_id) {
    runtimeClient.agents.set(residentId, resident.agent_id);
    return resident.agent_id;
  }
  
  // Create new agent if not found
  const config = JSON.parse(resident?.runtime_config || "{}");
  const agentId = await runtimeClient.createAgent(residentId, {
    systemPrompt: config.systemPrompt || DEFAULT_SYSTEM_PROMPT,
    model: config.model || "gpt-4o"
  });
  
  // Update database
  await db.run(
    `UPDATE residents SET agent_id = ? WHERE id = ?`,
    [agentId, residentId]
  );
  
  runtimeClient.agents.set(residentId, agentId);
  return agentId;
}
```

#### 4.2 Session Management

```javascript
// src/runtime/session.js
export class SessionManager {
  constructor(runtimeClient) {
    this.runtimeClient = runtimeClient;
    this.sessions = new Map(); // residentId -> session
  }
  
  async getSession(residentId) {
    if (!this.sessions.has(residentId)) {
      const agentId = await getAgentId(residentId);
      const session = this.runtimeClient.client.resumeSession(agentId);
      this.sessions.set(residentId, session);
    }
    
    return this.sessions.get(residentId);
  }
  
  async closeSession(residentId) {
    const session = this.sessions.get(residentId);
    if (session) {
      session.close();
      this.sessions.delete(residentId);
    }
  }
  
  async closeAll() {
    for (const [residentId, session] of this.sessions) {
      session.close();
    }
    this.sessions.clear();
  }
}
```

---

## Configuration Examples

### OpenAI Configuration

```javascript
{
  "provider": "openai",
  "config": {
    "apiKey": "$OPENAI_API_KEY",
    "model": "gpt-4o"
  }
}
```

### Ollama Configuration

```javascript
{
  "provider": "ollama",
  "config": {
    "baseUrl": "http://localhost:11434",
    "model": "llama2"
  }
}
```

### Anthropic Configuration

```javascript
{
  "provider": "anthropic",
  "config": {
    "apiKey": "$ANTHROPIC_API_KEY",
    "model": "claude-3-5-sonnet"
  }
}
```

---

## Testing Strategy

### Unit Tests

1. **Runtime Client**
   - Agent creation
   - Message sending
   - Error handling

2. **Provider Configuration**
   - Validation
   - Default values
   - Environment variable substitution

3. **Session Management**
   - Session reuse
   - Cleanup

### Integration Tests

1. **End-to-End Generation**
   - OpenAI provider
   - Ollama provider
   - Streamed responses

2. **State Persistence**
   - Agent ID lookup
   - Configuration reload

3. **Error Handling**
   - Invalid provider
   - Missing API keys
   - Network errors

---

## Next Steps

1. ✅ Analyze Letta Agent SDK capabilities
2. ✅ Design wrapper layer architecture
3. Implement Phase 1: Core Wrapper
4. Implement Phase 2: Provider Configuration
5. Implement Phase 3: API Endpoints
6. Implement Phase 4: State Persistence
7. Write tests
8. Update MILESTONE_2_PLAN.md to reflect SDK-based approach

---

## References

- Letta Agent SDK: `@letta-ai/letta-agent-sdk`
- Letta Code App Server: `@letta-ai/letta-code/app-server-client`
- Letta Code Protocol: `@letta-ai/letta-code/app-server-protocol`
- Current The House API: `/home/phr3d13/Projects/the_house/src/api/v1.js`
