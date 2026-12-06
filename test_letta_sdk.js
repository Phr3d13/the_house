const { LettaAgentClient } = require("@letta-ai/letta-agent-sdk");

async function test() {
  console.log("Testing Letta Agent SDK connection to Letta Code app-server...");
  
  // Get the app-server URL from the environment
  const appServerUrl = process.env.LETTA_APP_SERVER_URL || "ws://127.0.0.1:37029";
  
  console.log(`Connecting to app-server at ${appServerUrl}...`);
  
  const client = new LettaAgentClient({
    backend: "remote",
    url: appServerUrl
  });
  
  try {
    // List agents
    console.log("\nListing agents...");
    const agents = await client.agents.list();
    console.log(`Found ${agents.length} agents`);
    
    // Create a test agent if none exist
    let agentId;
    if (agents.length > 0) {
      agentId = agents[0].id;
      console.log(`Using existing agent: ${agentId}`);
    } else {
      console.log("Creating new agent...");
      agentId = await client.createAgent({
        name: "test-agent",
        system: "You are a helpful AI assistant."
      });
      console.log(`Created agent: ${agentId}`);
    }
    
    // List conversations for the agent
    console.log("\nListing conversations...");
    const conversations = await client.conversations.list({ agentId });
    console.log(`Found ${conversations.length} conversations`);
    
    // Create a new conversation if none exist
    let conversationId;
    if (conversations.length > 0) {
      conversationId = conversations[0].id;
      console.log(`Using existing conversation: ${conversationId}`);
    } else {
      console.log("Creating new conversation...");
      const conv = await client.conversations.create({ agentId });
      conversationId = conv.id;
      console.log(`Created conversation: ${conversationId}`);
    }
    
    // Resume the session
    console.log("\nResuming session...");
    const session = await client.resumeSession(conversationId);
    
    // Send a message
    console.log("Sending message: 'Hello, how are you?'");
    await session.send("Hello, how are you?");
    
    // Wait a moment for the agent to respond
    console.log("Waiting for response...");
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    // List messages
    console.log("\nListing messages...");
    const result = await session.listMessages({ order: "desc", limit: 10 });
    console.log(`Found ${result.messages.length} messages`);
    
    // Print messages in order
    const messages = result.messages.sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const msg of messages) {
      console.log(`[${msg.role}] ${msg.created_at}: ${msg.content}`);
    }
    
    console.log("\n✅ Test completed successfully!");
    
  } catch (error) {
    console.error("\n❌ Test failed:", error);
    process.exit(1);
  } finally {
    await client.close();
  }
}

test();
