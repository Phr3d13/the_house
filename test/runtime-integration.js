/**
 * Runtime Integration Test
 * Tests the Letta runtime integration with House residents
 */

import { HouseServer } from '../src/server.js';
import fetch from 'node-fetch';

const PORT = 9007; // Use unique port per test file per pattern
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function testRuntimeIntegration() {
  console.log('\n=== Runtime Integration Test ===\n');
  
  // Create server with Letta runtime
  const server = new HouseServer({
    port: PORT,
    dataDir: './data/test_runtime',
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
    const residentResponse = await fetch(`${BASE_URL}/api/v1/residents`, {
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
    const attachResponse = await fetch(`${BASE_URL}/api/v1/residents/${resident.data.id}/runtime-attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    
    const attachText = await attachResponse.text();
    if (!attachResponse.ok) {
      throw new Error(`Failed to attach runtime: ${attachResponse.status} - ${attachText}`);
    }
    
    const attachResult = JSON.parse(attachText);
    console.log(`✓ Runtime attached: agentId=${attachResult.data.agentId}`);
    
    // Test runtime detachment
    console.log('\nStep 5: Detaching runtime from resident...');
    const detachResponse = await fetch(`${BASE_URL}/api/v1/residents/${resident.data.id}/runtime-detach`, {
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
    console.log('\nStep 6: Shutting down server...');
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
