import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('restart-integration.manual.js');

/**
 * Restart Integration Test
 * Tests that residents can resume after server restart
 */

import { HouseServer, houseFetch } from './helpers/server.js';
import { exec } from 'child_process';
import { promisify } from 'util';
import { rm } from 'fs/promises';
import { resolve } from 'path';

const PORT = 9008; // Unique port for restart tests
const BASE_URL = `http://127.0.0.1:${PORT}`;
const execAsync = promisify(exec);

const TEST_DATA_DIR = resolve('./test/data/restart-integration');
const TEST_DB_PATH = resolve(TEST_DATA_DIR, 'house.db'); // Standard database path

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getResidentRuntimeInfo(dbPath, residentId) {
  const { stdout } = await execAsync(`sqlite3 ${dbPath} "SELECT runtime_info FROM residents WHERE id = '${residentId}';"`);
  return stdout.trim();
}

async function cleanup() {
  try {
    // Don't delete the database - we want to verify it persists
    // Just remove any log files or temporary data
    const { execSync } = require('child_process');
    execSync('rm -f test/data/restart-integration/*.log 2>/dev/null || true', { stdio: 'ignore' });
  } catch {
    // Ignore errors
  }
}

async function testRestartIntegration() {
  console.log('\n=== Restart Integration Test ===\n');
  
  // Phase 1: Create resident, attach runtime, send message
  console.log('Phase 1: Initial setup with runtime');
  
  const server1 = new HouseServer({
    port: PORT,
    dataDir: TEST_DATA_DIR,
    runtime: {
      model: 'ollama/qwen3:0.6b',
    },
  });

  try {
    await server1.initialize();
    console.log('✓ Server initialized');
    
    await server1.start();
    console.log(`✓ Server started on port ${PORT}`);
    
    await sleep(500);
    
    // Create resident
    const residentResponse = await houseFetch(`${BASE_URL}/api/v1/residents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Restart Test Resident',
        system_prompt: 'You are a helpful assistant.',
        state: {},
      }),
    });
    
    const resident = await residentResponse.json();
    const residentId = resident.data.id;
    console.log(`✓ Resident created: ${residentId}`);
    
    // Attach runtime
    const attachResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${residentId}/runtime-attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    
    const attachResult = await attachResponse.json();
    const agentId = attachResult.data?.agentId;
    console.log(`✓ Runtime attached: ${agentId}`);
    
    // Verify runtime_info is persisted
    const runtimeInfo = await getResidentRuntimeInfo(TEST_DB_PATH, residentId);
    console.log(`✓ runtime_info persisted: ${runtimeInfo ? 'yes' : 'no'}`);
    
    // Send message
    const messageResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${residentId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Hello, this is the first message',
        stream: false,
      }),
    });
    
    const messageResult = await messageResponse.json();
    console.log(`✓ First message sent and response received`);
    
    // Shutdown server
    console.log('\nPhase 2: Shutting down server');
    await server1.stop();
    console.log('✓ Server stopped');
    
    // Phase 3: Restart server and verify resume
    console.log('\nPhase 3: Restarting server and resuming resident');
    const server2 = new HouseServer({
      port: PORT,
      dataDir: TEST_DATA_DIR,
      runtime: {
        model: 'ollama/qwen3:0.6b',
      },
    });

    await server2.initialize();
    console.log('✓ Server re-initialized');
    
    await server2.start();
    console.log(`✓ Server restarted on port ${PORT}`);
    
    await sleep(500);
    
    // Verify runtime_info is still there
    const runtimeInfoAfterRestart = await getResidentRuntimeInfo(TEST_DB_PATH, residentId);
    console.log(`✓ runtime_info still present after restart: ${runtimeInfoAfterRestart ? 'yes' : 'no'}`);
    
    // Try to attach runtime again (should reject duplicate)
    console.log('\nPhase 4: Verifying duplicate attachment is rejected');
    const resumeResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${residentId}/runtime-attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    
    const resumeResult = await resumeResponse.json();
    
    // API always returns HTTP 200, check success field
    if (!resumeResult.success) {
      console.log(`✓ Duplicate attach rejected (expected): ${resumeResult.error || 'No error message'}`);
    } else {
      console.log(`✗ Attach succeeded when it should reject: ${JSON.stringify(resumeResult)}`);
      process.exit(1);
    }
    
    // Verify messages persisted across restart
    const listMessagesResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${residentId}/conversations`);
    const listMessages = await listMessagesResponse.json();
    const conversationId = listMessages.data?.[0]?.id;
    
    if (conversationId) {
      const messagesResponse = await houseFetch(`${BASE_URL}/api/v1/conversations/${conversationId}/messages`);
      const messages = await messagesResponse.json();
      console.log(`✓ Messages retrieved after restart: ${messages.data?.length || 0} messages`);
      
      if (messages.data?.length > 0) {
        const firstMessage = messages.data[0];
        console.log(`  First message: ${firstMessage.content.substring(0, 50)}...`);
      }
    } else {
      console.log('⚠ No conversation found (may be empty after restart)');
    }
    
    // Phase 5: Send another message through the resumed session (CRITICAL TEST)
    console.log('\nPhase 5: Sending message through resumed session');
    const secondMessageResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${residentId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Hello again after restart',
        stream: false,
      }),
    });
    
    const secondMessageResult = await secondMessageResponse.json();
    
    if (secondMessageResponse.ok) {
      console.log(`✓ Second message sent successfully through resumed session`);
      console.log(`  Response: ${secondMessageResult.data?.message || 'N/A'}`);
    } else {
      console.log(`✗ Second message failed: ${JSON.stringify(secondMessageResult)}`);
      process.exit(1);
    }
    
    // Verify the new message was persisted
    const newMessagesResponse = await houseFetch(`${BASE_URL}/api/v1/conversations/${conversationId}/messages`);
    const newMessages = await newMessagesResponse.json();
    console.log(`✓ Messages after second send: ${newMessages.data?.length || 0} messages`);
    
    if (newMessages.data?.length >= 2) {
      const preRestartMessage = newMessages.data.find(m => m.content.includes('Hello, this is the first'));
      const postRestartMessage = newMessages.data.find(m => m.content.includes('Hello again after restart'));
      
      if (preRestartMessage && postRestartMessage) {
        console.log(`✓ Both pre-restart and post-restart messages present`);
        console.log(`  Conversation continuity verified`);
      } else {
        console.log(`✗ Missing messages: pre=${!!preRestartMessage}, post=${!!postRestartMessage}`);
        process.exit(1);
      }
    } else {
      console.log(`✗ Expected at least 2 messages, got ${newMessages.data?.length || 0}`);
      process.exit(1);
    }
    
    // Shutdown
    console.log('\nPhase 5: Final shutdown');
    await server2.stop();
    console.log('✓ Server stopped');
    
    // Don't cleanup - we want to verify the database persists
    console.log(`\nDatabase path: ${TEST_DB_PATH}`);
    console.log(`Note: Database is preserved for inspection`);
    
    console.log('\n=== All Restart Tests Passed ===');
    
  } catch (error) {
    console.error('✗ Test failed:', error.message);
    process.exit(1);
  }
  
  process.exit(0);
}

testRestartIntegration();
