# The House Runtime Design - Letta Code Integration

## Architecture

The House uses Letta Code as its underlying AI runtime, but implements its own protocol for real-time conversation.

### Key Insight

Letta Code's app-server WebSocket protocol is **TUI-only** - it doesn't send assistant `output` messages to WebSocket clients. However, Letta Code provides a **management API** via the Letta Agent SDK that can query conversation history.

### Communication Flow

```
┌─────────────────────┐
│   The House Core    │
│   (WebSocket:8000)  │
└──────────┬──────────┘
           │
           │ 1. Send user message
           │
           ▼
┌─────────────────────┐
│   The House Runtime │
│  (Node.js process)  │
└──────────┬──────────┘
           │
           │ 2. Use SDK to send message
           │    via Letta Code app-server
           │
           ▼
┌─────────────────────┐
│   Letta Code        │
│   app-server        │
│   (WebSocket:37029) │
└──────────┬──────────┘
           │
           │ 3. Store message in DB
           │
           ▼
┌─────────────────────┐
│   The House Runtime │
│  (Node.js process)  │
└──────────┬──────────┘
           │
           │ 4. Poll for response via SDK
           │    listMessages() over WebSocket
           │
           ▼
┌─────────────────────┐
│   Letta Code        │
│   app-server        │
│   (WebSocket:37029) │
└──────────┬──────────┘
           │
           │ 5. Return message history
           │
           ▼
┌─────────────────────┐
│   The House Runtime │
│  (Node.js process)  │
└──────────┬──────────┘
           │
           │ 6. Extract assistant response
           │    and send to House Core
           │
           ▼
┌─────────────────────┐
│   The House Core    │
│   (WebSocket:8000)  │
└─────────────────────┘
```

## Protocol Design

### Sending Messages

1. Use Letta Code's app-server WebSocket (via Letta Agent SDK) to send user messages
2. Letta Code processes the message through the agent
3. Letta Code stores the conversation in its database

### Receiving Responses

1. After sending a message, use Letta Agent SDK's `session.listMessages()` to query the conversation history
2. Extract the assistant's response from the returned messages by:
   - Sorting messages by `date` (oldest first)
   - Finding the last message with `role === "assistant"`

### Real-Time Monitoring

1. Poll `session.listMessages()` periodically to get new messages
2. Or use a background thread to continuously monitor for new messages

## Implementation

```typescript
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";

class HouseRuntime {
  private client: LettaAgentClient;
  private agentId: string;
  private conversationId: string;
  private lastMessageId: string | null = null;

  constructor(appServerUrl: string = "ws://127.0.0.1:37029") {
    this.client = new LettaAgentClient({ 
      backend: "remote", 
      url: appServerUrl 
    });
  }

  async initialize() {
    // Create or retrieve agent
    const agents = await this.client.agents.list({ name: "jarvis" });
    if (agents.length > 0) {
      this.agentId = agents[0].id;
    } else {
      this.agentId = await this.client.createAgent({ name: "jarvis" });
    }

    // Use default conversation
    this.conversationId = "default";
  }

  async sendMessage(text: string): Promise<string> {
    // Resume session and send message
    const session = this.client.resumeSession(this.conversationId);
    await session.send(text);
    
    // Wait for and extract assistant response
    const response = await this.waitForAssistantResponse(session);
    
    // Close session
    session.close();
    
    return response;
  }

  private async waitForAssistantResponse(
    session: LettaCodeSession, 
    timeoutMs: number = 30000
  ): Promise<string> {
    const start = Date.now();
    
    while (Date.now() - start < timeoutMs) {
      try {
        const result = await session.listMessages({ 
          order: "asc", 
          limit: 20 
        });
        
        // Find the latest assistant message after our last seen message
        for (const msg of result.messages) {
          // Skip if we've already seen this message
          if (this.lastMessageId === msg.id) {
            continue;
          }
          
          // Check if this is an assistant message
          if (msg.role === "assistant" && msg.message_type === "assistant_message") {
            // Extract text content from content array
            const content = Array.isArray(msg.content) 
              ? msg.content.map(c => c.text || "").join("")
              : msg.content;
            
            this.lastMessageId = msg.id;
            return content;
          }
          
          // Update last seen message ID
          this.lastMessageId = msg.id;
        }
      } catch (error) {
        console.error("Error polling for response:", error);
      }
      
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    
    throw new Error("Timeout waiting for assistant response");
  }
  
  async close() {
    await this.client.close();
  }
}

// Usage
const runtime = new HouseRuntime("ws://127.0.0.1:37029");
await runtime.initialize();
const response = await runtime.sendMessage("Hello, how are you?");
console.log("Assistant response:", response);
await runtime.close();
```

## Benefits

1. **Uses Letta Code as the AI runtime** - no need to reimplement agent logic
2. **Letta Code handles all the hard parts** - model integration, memory, tools, etc.
3. **The House controls the protocol** - can implement real-time monitoring, custom message formats, etc.
4. **Scalable** - can run multiple agents, multiple conversations
5. **Uses standard Letta Code infrastructure** - all existing Letta Code features work out of the box

## Testing

Test script at `/home/phr3d13/Projects/the_house/test_letta_sdk.mjs` confirms:
- SDK can connect to Letta Code app-server
- `listMessages()` returns proper message structure with `date`, `role`, `content` (array)
- Assistant messages have `message_type: "assistant_message"` and proper text content

## Next Steps

1. ✅ Test the Letta Agent SDK connection to Letta Code app-server
2. ✅ Implement message polling logic to retrieve assistant responses
3. Implement real-time monitoring via polling or WebSocket event handling
4. Implement The House's message protocol on top of Letta Code
5. Create The House Runtime (`src/runtime/index.js`) with WebSocket input and Letta SDK output
