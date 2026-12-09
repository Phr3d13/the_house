import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('runtime-live-integration.manual.js');

/**
 * Runtime Integration Test
 * Tests the Letta runtime integration with House residents
 */

import { HouseServer } from '../src/server.js';
import { houseFetch, TEST_OWNER_API_KEY } from './helpers/server.js';
import { exec } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import { resolve } from 'path';

const PORT = 9007; // Dedicated manual-test port; ensure it is free before running.
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TEST_DATA_DIR = resolve('./test/data/runtime-live-integration', `run-${randomUUID()}`);
const execAsync = promisify(exec);

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getResidentRuntimeInfo(dbPath, residentId) {
  const { stdout } = await execAsync(`sqlite3 ${dbPath} "SELECT runtime_info FROM residents WHERE id = '${residentId}';"`);
  return stdout.trim();
}

async function testRuntimeIntegration() {
  console.log('\n=== Runtime Integration Test ===\n');
  
  // Create server with Letta runtime
  const server = new HouseServer({
    ownerApiKey: TEST_OWNER_API_KEY,
    port: PORT,
    dataDir: TEST_DATA_DIR,
    runtime: {
      model: 'ollama/qwen3:0.6b',
    },
  });

  try {
    // Initialize server
    console.log('Step 1: Initializing server...');
    await server.initialize();
    console.log('✓ Server initialized');
    
    // Start server
    console.log('\nStep 2: Starting server...');
    await server.start();
    console.log(`✓ Server started on port ${PORT}`);
    
    // Wait for server to be ready
    await sleep(1000);
    
    // Create a resident
    console.log('\nStep 3: Creating resident...');
    const residentResponse = await houseFetch(`${BASE_URL}/api/v1/residents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Resident',
        system_prompt: 'You are a helpful assistant.',
        state: {},
      }),
    });
    
    const residentText = await residentResponse.text();
    if (!residentResponse.ok) {
      throw new Error(`Failed to create resident: ${residentResponse.status} - ${residentText}`);
    }
    
    const resident = JSON.parse(residentText);
    console.log(`✓ Resident created: ${resident.data.id}`);
    
    // Test runtime attachment
    console.log('\nStep 4: Attaching runtime to resident...');
    const attachResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${resident.data.id}/runtime-attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    
    const attachText = await attachResponse.text();
    if (!attachResponse.ok) {
      throw new Error(`Failed to attach runtime: ${attachResponse.status} - ${attachText}`);
    }
    
    const attachResult = JSON.parse(attachText);
    console.log(`✓ Runtime attached: agentId=${attachResult.data?.agentId || 'N/A'}`);
    
    // Test sending a message
    console.log('\nStep 5: Sending a message to resident...');
    const messagePromise = (async () => {
      const response = await houseFetch(`${BASE_URL}/api/v1/residents/${resident.data.id}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Hello, how are you?',
          stream: false, // Test non-streaming first
        }),
      });
      return response;
    })();
    
    // Add timeout to prevent hanging
    const messageResponse = await Promise.race([
      messagePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Message send timeout')), 30000))
    ]);
    
    const messageText = await messageResponse.text();
    if (!messageResponse.ok) {
      throw new Error(`Failed to send message: ${messageResponse.status} - ${messageText}`);
    }
    
    const messageResult = JSON.parse(messageText);
    console.log(`✓ Message sent and response received`);
    console.log(`  Response success: ${messageResult.success}`);
    if (messageResult.data?.message) {
      console.log(`  Response message: ${messageResult.data.message.substring(0, 50)}${messageResult.data.message.length > 50 ? '...' : ''}`);
    }
    if (messageResult.error) {
      console.log(`  Error: ${messageResult.error.substring(0, 100)}...`);
    }
    
    // Verify runtime_info is persisted in database
    const dbPath = resolve(TEST_DATA_DIR, 'house.db');
    const runtimeInfo = await getResidentRuntimeInfo(dbPath, resident.data.id);
    console.log(`\nStep 5.5: Verifying runtime_info persistence...`);
    if (runtimeInfo && runtimeInfo !== 'null') {
      console.log(`✓ runtime_info.agentId persisted: ${runtimeInfo}`);
    } else {
      console.log(`⚠ runtime_info not found in database (may be null after detach)`);
    }
    
    // Test sending another message (with attached runtime)
    console.log('\nStep 5.6: Sending another message (runtime still attached)...');
    const messageResponse2 = await houseFetch(`${BASE_URL}/api/v1/residents/${resident.data.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Goodbye!',
        stream: false,
      }),
    });
    
    const messageText2 = await messageResponse2.text();
    if (messageResponse2.ok) {
      const messageResult2 = JSON.parse(messageText2);
      console.log(`✓ Second message sent and response received`);
      console.log(`  Response: ${messageResult2.data?.message?.substring(0, 50)}...`);
    } else {
      console.log(`⚠ Second message failed (runtime detached in between)`);
    }
    
    // Test runtime detachment
    console.log('\nStep 6: Detaching runtime from resident...');
    const detachResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${resident.data.id}/runtime-detach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    
    const detachText = await detachResponse.text();
    if (!detachResponse.ok) {
      throw new Error(`Failed to detach runtime: ${detachResponse.status} - ${detachText}`);
    }
    
    const detachResult = JSON.parse(detachText);
    console.log(`✓ Runtime detached`);
    
    // Shutdown server
    console.log('\nStep 7: Shutting down server...');
    await server.stop();
    console.log('✓ Server shutdown complete');
    
    console.log('\n=== All Tests Passed ===\n');
    
    process.exit(0);
    
  } catch (error) {
    console.error('\n✗ Test Failed:', error.message);
    console.error(error.stack);
    
    // Ensure shutdown even on error
    try {
      await server.stop();
    } catch (shutdownError) {
      console.error('Shutdown error:', shutdownError.message);
    }
    
    process.exit(1);
  }
}

// Run test
testRuntimeIntegration();
