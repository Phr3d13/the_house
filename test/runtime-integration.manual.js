import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('runtime-integration.manual.js');

/**
 * Runtime Integration Tests
 * Tests for Letta Agent SDK integration with House residents
 */

import { ok, equal, deepEqual } from 'assert';
import { HouseServer, houseFetch } from './helpers/server.js';
import { rm, mkdir } from 'fs/promises';
import { resolve, join } from 'path';
import { v4 as uuidv4 } from 'uuid';

const TEST_DATA_DIR = resolve('./test/data/runtime-integration');

// Generate unique database path for each test run
const TEST_DB_PATH = resolve(join(TEST_DATA_DIR, `house-runtime-${uuidv4()}.db`));

// Clean up test database before running tests
async function cleanup() {
  try {
    await rm(TEST_DB_PATH, { force: true });
    // Only clean up storage-specific files
  } catch {
    // Ignore errors
  }
}

// Test suite
console.log('Running runtime integration tests...\n');

// Test 1: Initialize runtime
console.log('Test 1: Initialize runtime');
await cleanup();
await mkdir(TEST_DATA_DIR, { recursive: true });

const server = new HouseServer({ 
  databasePath: TEST_DB_PATH,
  runtime: { model: 'ollama/qwen3:0.6b' }
});

try {
  await server.initialize();
  await server.start();
  console.log('✓ Runtime initialized successfully\n');
} catch (error) {
  console.error('✗ Failed to initialize runtime:', error.message);
  process.exit(1);
}

// Test 2: Create resident with runtime
console.log('Test 2: Create resident with runtime integration');
const resident = {
  name: 'Test Resident',
  system_prompt: 'You are a helpful test assistant.',
  state: { goals: ['test'], preferences: { verbose: true } },
};

try {
  const response = await houseFetch(`http://127.0.0.1:${server.port}/api/v1/residents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(resident)
  });
  
  const data = await response.json();
  
  if (data.success) {
    console.log('✓ Resident created with runtime integration');
    console.log('  Resident ID:', data.data.id);
    console.log('  Runtime agent ID:', data.data.runtime?.agentId);
    
    // Test attachRuntime to create agent via WebSocket
    console.log('\nTest 2b: Attach runtime to resident (WebSocket agent creation)');
    const attachResponse = await houseFetch(`http://127.0.0.1:${server.port}/api/v1/residents/${data.data.id}/runtime-attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    
    const attachData = await attachResponse.json();
    
    if (attachData.success) {
      console.log('✓ Runtime attached successfully');
      console.log('  Runtime agent ID:', attachData.data.agentId);
    } else {
      console.error('✗ Failed to attach runtime:', attachData.error);
    }
  } else {
    console.error('✗ Failed to create resident:', data.error);
    // This is expected if Letta is not configured - that's okay for this test
    console.log('  (This is expected if Letta runtime is not configured)');
  }
} catch (error) {
  console.error('✗ Error creating resident:', error.message);
}

// Test 3: Send message to resident
console.log('\nTest 3: Send message to resident');
if (server.runtime?.activeSessions?.size > 0) {
  try {
    const residentId = server.runtime.activeSessions.keys().next().value;
    const response = await houseFetch(`http://127.0.0.1:${server.port}/api/v1/residents/${residentId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hello, how are you?' })
    });
    
    const data = await response.json();
    
    if (data.success) {
      console.log('✓ Message sent successfully (queued)');
      console.log('  Response:', data.data);
      if (data.data.queued) {
        console.log('  Note: Message was queued for processing (fire-and-forget model)');
      }
    } else {
      console.error('✗ Failed to send message:', data.error);
    }
  } catch (error) {
    console.error('✗ Error sending message:', error.message);
  }
} else {
  console.log('⊘ Skipping - no active runtime sessions');
}

// Test 4: Shutdown runtime
console.log('\nTest 4: Shutdown runtime');
try {
  await server.stop();
  console.log('✓ Runtime shutdown successfully');
} catch (error) {
  console.error('✗ Failed to shutdown runtime:', error.message);
}

// Cleanup
await cleanup();

console.log('\n=== Runtime Integration Tests Complete ===');

// Exit explicitly to prevent event loop from hanging
process.exit(0);
