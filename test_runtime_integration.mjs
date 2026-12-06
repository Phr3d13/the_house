/**
 * Test the Letta Runtime Integration
 * 
 * This test verifies that the runtime can:
 * 1. Start the app-server
 * 2. Create a resident
 * 3. Send a message
 * 4. Receive an assistant response
 */

import { LettaRuntime } from './src/runtime/index.js';
import { DatabaseStorage } from './src/storage/index.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('==============================================');
console.log('Testing Letta Runtime Integration');
console.log('==============================================');

// Use an in-memory database for testing
// Set the data directory for the runtime
const dataDir = path.join(__dirname, 'data');

const storage = new DatabaseStorage(':memory:');
await storage.initialize(dataDir);

// Set the house data directory for identity management
import { setHouseDataDir } from './src/runtime/processManager.js';
setHouseDataDir(dataDir);

const runtime = new LettaRuntime({
  model: 'ollama/qwen3:0.6b',
  storage
});

try {
  // Initialize the runtime
  console.log('\n1. Initializing runtime...');
  await runtime.initialize();
  console.log('   ✓ Runtime initialized');

  // Create a resident
  console.log('\n2. Creating resident...');
  const resident = {
    id: 'test-resident',
    name: 'Test Resident',
    system_prompt: 'You are a helpful test resident of The House.',
    state: {}
  };
  
  const result = await runtime.createResident(resident);
  console.log(`   ✓ Resident created: ${result.agentId}`);
  console.log(`   Conversation: ${result.conversationId}`);

  // Send a message
  console.log('\n3. Sending message...');
  const message = 'Hello, how are you?';
  const responses = await runtime.generateResponse(resident.id, message);
  console.log(`   ✓ Received ${responses.length} response(s)`);
  
  for (const response of responses) {
    console.log(`   Response: "${response.content.slice(0, 100)}..."`);
  }

  // Clean up
  console.log('\n4. Cleaning up...');
  await runtime.deleteResident(resident.id);
  console.log('   ✓ Resident deleted');

  console.log('\n==============================================');
  console.log('✓ All tests passed!');
  console.log('==============================================');

} catch (error) {
  console.error('\n✗ Test failed:', error);
  process.exit(1);
} finally {
  // Stop the runtime
  console.log('\nStopping runtime...');
  await runtime.stop();
}
