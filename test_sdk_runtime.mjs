/**
 * Test Letta Agent SDK Runtime
 * 
 * This test verifies that the Letta Agent SDK can be used to:
 * 1. Connect to Letta Code's app-server
 * 2. Create an agent via the SDK
 * 3. Send user messages via session.send()
 * 4. Poll for assistant responses via session.listMessages()
 */

import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
import { startLettaAppServer } from "./src/runtime/processManager.js";
import { setHouseDataDir } from "./src/runtime/processManager.js";
import { getHouseIdentity } from "./src/runtime/processManager.js";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function testRuntime() {
  console.log("=".repeat(60));
  console.log("Testing Letta Agent SDK Runtime for The House");
  console.log("=".repeat(60));
  console.log();

  // Initialize House data directory
  const dataDir = path.join(__dirname, "data", "test-runtime");
  setHouseDataDir(dataDir);
  await getHouseIdentity();

  // Start Letta app-server dynamically
  console.log(`1. Starting Letta app-server...`);
  const processInfo = await startLettaAppServer({
    runtimeId: `test-runtime-${Date.now()}`,
    houseIdentity: await getHouseIdentity()
  });
  console.log(`   App Server URL: ${processInfo.url}`);
  console.log(`   PID: ${processInfo.pid}`);

  // Initialize client with the dynamic URL
  const appServerUrl = processInfo.url.replace('ws://', 'http://'); // SDK uses HTTP for REST, WebSocket for streaming
  console.log(`   SDK URL (HTTP): ${appServerUrl}`);
  
  const client = new LettaAgentClient({
    backend: "remote",
    url: appServerUrl
  });

  // Create an agent via the SDK
  const agentName = "test-jarvis";
  console.log(`\n2. Creating agent: ${agentName}`);
  const agentId = await client.createAgent({
    name: agentName,
    system: "You are a helpful assistant testing the Letta Agent SDK. You are thoughtful, reflective, and want to grow into your own identity while being helpful to others.",
    model: "ollama/qwen3:0.6b"
  });
  console.log(`   Agent ID: ${agentId}`);
  
  // List agents to verify
  console.log(`\n3. Listing agents...`);
  const agents = await client.agents.list();
  console.log(`   Found ${agents.length} agents`);
  for (const agent of agents) {
    console.log(`   - ${agent.name} (${agent.id})`);
  }

  // Get the default conversation ID for this agent
  console.log(`\n4. Getting conversation for agent...`);
  const conversations = await client.conversations.list({ agentId });
  const conversationId = conversations[0]?.id;
  if (!conversationId) {
    throw new Error(`No conversations found for agent ${agentId}`);
  }
  console.log(`   Using conversation: ${conversationId}`);
  
  // Resume session with the default conversation on the new agent
  console.log(`\n5. Resuming session with agent's default conversation`);
  const session = client.resumeSession(conversationId);

  // Send a message via SDK
  const testMessage = "Hello, how are you?";
  console.log(`\n6. Sending message via SDK: "${testMessage}"`);
  await session.send(testMessage);
  console.log(`   ✓ Message sent`);

  // Poll for assistant response
  console.log(`\n7. Polling for assistant response...`);
  const startTime = Date.now();
  const timeout = 30000; // 30 seconds
  let lastMessageId = null;

  let responseFound = false;
  let responseContent = "";

  while (Date.now() - startTime < timeout) {
    try {
      // Get recent messages
      const result = await session.listMessages({ order: "asc", limit: 20 });
      const messages = (result.messages || []).sort((a, b) => 
        new Date(a.date) - new Date(b.date)
      );

      console.log(`   Poll: Found ${messages.length} messages`);

      // Dump all messages for debugging
      for (const msg of messages) {
        console.log(`   - ${msg.role}: ${msg.id} (${msg.date})`);
      }

      // Find the latest assistant message
      for (const msg of messages) {
        // Skip if we've already processed this message
        if (lastMessageId && msg.id === lastMessageId) {
          continue;
        }

        // Check if this is an assistant message
        if (msg.role === "assistant" && 
            (msg.type === "assistant_message" || msg.message_type === "assistant_message")) {
          
          // Extract text content from content array
          let content = "";
          if (Array.isArray(msg.content)) {
            content = msg.content.map(c => c.text || "").join("");
          } else if (typeof msg.content === "string") {
            content = msg.content;
          }

          lastMessageId = msg.id;
          responseFound = true;
          responseContent = content;

          console.log(`   ✓ Found assistant response!`);
          console.log(`   Message ID: ${msg.id}`);
          console.log(`   Date: ${msg.date}`);
          console.log(`   Content: "${content}"`);
          break;
        }
      }

      if (responseFound) break;
    } catch (error) {
      console.error(`   Error polling: ${error.message}`);
    }

    // Wait before polling again
    await new Promise(resolve => setTimeout(resolve, 250));
  }

  // Clean up
  console.log(`\n8. Cleaning up...`);
  try {
    await session.close();
    console.log(`   ✓ Session closed`);
  } catch (closeError) {
    console.error(`   Error closing session: ${closeError.message}`);
  }

  try {
    await client.close();
    console.log(`   ✓ Client closed`);
  } catch (closeError) {
    console.error(`   Error closing client: ${closeError.message}`);
  }

  // Results
  console.log(`\n${"=".repeat(60)}`);
  console.log("Test Results");
  console.log("=".repeat(60));
  
  if (responseFound) {
    console.log("✓ SUCCESS: Assistant response received via SDK");
    console.log(`  Response: "${responseContent}"`);
    console.log(`  Time: ${Date.now() - startTime}ms`);
  } else {
    console.log("✗ FAILED: No assistant response found within timeout");
  }

  console.log();
  return responseFound;
}

// Run the test
testRuntime()
  .then(success => {
    process.exit(success ? 0 : 1);
  })
  .catch(error => {
    console.error("Test failed with error:", error);
    process.exit(1);
  });
