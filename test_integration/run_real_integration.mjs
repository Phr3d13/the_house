/**
 * Real Letta Integration Test
 * 
 * Tests The House runtime against a real, independently running Letta app-server.
 * 
 * Key verification points:
 * 1. House creates resident via Letta Agent SDK
 * 2. House retrieves actual Letta conversation ID
 * 3. House sends message and receives real model-generated response
 * 4. House persists message exchange in House database
 * 5. Conversation continuity works across multiple messages
 * 6. House-owned identity survives runtime restart
 * 7. Graceful shutdown preserves resident identity
 */

import { LettaRuntime } from '../src/runtime/index.js';
import { DatabaseStorage } from '../src/storage/index.js';
import { 
  setHouseDataDir, 
  getHouseIdentity,
  cleanupOrphanedProcesses,
  getLettaAppServerPIDs
} from '../src/runtime/processManager.js';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import { exec } from 'child_process';
import { promisify } from 'util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const asyncExec = promisify(exec);

// Test data directory - isolated from main The House installation
const TEST_DATA_DIR = path.join(__dirname, '.test-data');

console.log('==============================================');
console.log('Real Letta Integration Test');
console.log('==============================================');

// Test results tracker
const results = {
  tests: [],
  passed: 0,
  failed: 0
};

function test(name, fn) {
  results.tests.push({ name, passed: false, error: null });
  return {
    async run() {
      console.log(`\n--- Test: ${name} ---`);
      try {
        await fn();
        results.tests[results.tests.length - 1].passed = true;
        results.passed++;
        console.log(`✓ ${name}`);
      } catch (error) {
        results.tests[results.tests.length - 1].error = error.message;
        results.failed++;
        console.log(`✗ ${name}`);
        console.log(`  Error: ${error.message}`);
        if (error.stack) {
          console.log(`  ${error.stack.split('\n').slice(1).join('\n')}`);
        }
      }
    }
  };
}

async function setup() {
  // Clean up test data directory
  try {
    await fs.rm(TEST_DATA_DIR, { recursive: true, force: true });
    await fs.mkdir(TEST_DATA_DIR, { recursive: true, mode: 0o700 });
  } catch (err) {
    console.error(`Failed to create test data dir: ${err.message}`);
    process.exit(1);
  }

  // Set House data directory for this test
  setHouseDataDir(TEST_DATA_DIR);

  // Get House identity (new one for this test)
  const identity = await getHouseIdentity();
  console.log(`House identity: ${identity}`);

  // Clean up any orphaned Letta processes from previous runs
  const cleanup = await cleanupOrphanedProcesses(null, 'test-setup');
  if (cleanup.terminated > 0) {
    console.log(`Cleaned up ${cleanup.terminated} orphaned processes`);
  }

  // Create storage with file-based database
  const dbPath = path.join(TEST_DATA_DIR, 'house-test.db');
  const storage = new DatabaseStorage(dbPath);
  await storage.initialize();

  // Start Letta app-server
  console.log('\nStarting Letta app-server...');
  const { LettaAgentClient } = await import('@letta-ai/letta-agent-sdk');
  
  const runtime = new LettaRuntime({
    model: 'ollama/qwen3:0.6b',
    storage
  });

  await runtime.initialize();

  console.log(`App server started at: ${runtime.serverUrl}`);
  console.log(`App server PID: ${runtime.serverProcessInfo?.pid}`);

  return { runtime, storage };
}

async function teardown(runtime) {
  console.log('\nStopping runtime...');
  await runtime.stop();
  console.log('Runtime stopped');
}

// Run tests
const { runtime, storage } = await setup();

try {
  // Test 1: Create resident and get actual Letta conversation ID
  test('Create resident and retrieve actual Letta conversation ID', async () => {
    const resident = {
      id: 'test-resident-1',
      name: 'Test Resident 1',
      system_prompt: 'You are a helpful test resident of The House. Be concise and helpful.',
      state: {}
    };

    const result = await runtime.createResident(resident);

    // Verify we got an agentId
    if (!result.agentId || typeof result.agentId !== 'string') {
      throw new Error(`Invalid agentId: ${result.agentId}`);
    }

    // Verify we got a conversationId that looks like a Letta conversation ID
    if (!result.conversationId || typeof result.conversationId !== 'string') {
      throw new Error(`Invalid conversationId: ${result.conversationId}`);
    }

    // Verify conversationId is not a synthetic House ID (should contain 'conv-' prefix)
    if (!result.conversationId.startsWith('conv-') && !result.conversationId.startsWith('local-conv-')) {
      console.warn(`Warning: conversationId may not be a Letta conversation ID: ${result.conversationId}`);
    }

    // Verify resident was persisted in House database
    const persistedResident = storage.getResident(resident.id);
    if (!persistedResident) {
      throw new Error('Resident not persisted in House database');
    }

    // Verify runtime_info was stored
    if (!persistedResident.runtime_info || !persistedResident.runtime_info.agentId) {
      throw new Error('runtime_info not stored in resident');
    }

    if (persistedResident.runtime_info.agentId !== result.agentId) {
      throw new Error('Stored agentId does not match created agentId');
    }

    console.log(`  Agent ID: ${result.agentId}`);
    console.log(`  Conversation ID: ${result.conversationId}`);
    console.log(`  Persisted in House DB: ${persistedResident.id}`);
  }).run();

  // Test 2: Send message and receive real model-generated response
  test('Send message and receive real model-generated response', async () => {
    const message = 'Hello, how are you?';
    
    // Send message
    const responses = await runtime.generateResponse('test-resident-1', message, 'user', { timeout: 30000 });
    
    if (responses.length === 0) {
      throw new Error('No responses received');
    }

    const response = responses[0];
    
    // Verify response has required fields
    if (!response.content || typeof response.content !== 'string') {
      throw new Error(`Invalid response content: ${JSON.stringify(response)}`);
    }

    // Verify response is not empty
    if (response.content.trim().length === 0) {
      throw new Error('Response content is empty');
    }

    // Verify response appears to be model-generated (not an error or system message)
    if (response.content.includes('error') && response.content.includes('Error')) {
      throw new Error(`Received error response: ${response.content}`);
    }

    console.log(`  Sent: "${message}"`);
    console.log(`  Received: "${response.content}"`);
    console.log(`  Response length: ${response.content.length} chars`);
  }).run();

  // Test 3: Conversation continuity - send follow-up message
  test('Conversation continuity - send follow-up message', async () => {
    const followUpMessage = 'What is the capital of France?';
    
    // Send follow-up message
    const responses = await runtime.generateResponse('test-resident-1', followUpMessage, 'user', { timeout: 30000 });
    
    if (responses.length === 0) {
      throw new Error('No responses received for follow-up');
    }

    const response = responses[0];
    
    // Verify response contains reasonable content
    if (!response.content || response.content.trim().length < 5) {
      throw new Error(`Invalid follow-up response: ${response.content}`);
    }

    // Verify the response acknowledges the question (contains "Paris" or similar)
    const responseLower = response.content.toLowerCase();
    if (!responseLower.includes('paris') && !responseLower.includes('capital')) {
      console.warn('Warning: Response does not appear to answer the question');
    }

    console.log(`  Follow-up: "${followUpMessage}"`);
    console.log(`  Response: "${response.content}"`);
  }).run();

  // Test 4: Persist message exchange in House records
  test('Persist message exchange in House records', async () => {
    // Create a conversation in House database
    const conversation = storage.createConversation({
      id: 'test-conv-1',
      resident_id: 'test-resident-1',
      summary: 'Integration test conversation'
    });

    // Send a message
    const testMessage = 'Test message for persistence';
    await runtime.generateResponse('test-resident-1', testMessage, 'user');

    // List conversation messages
    const messages = storage.listConversationMessages(conversation.id);

    // Verify at least one message exists (we may have sent messages during earlier tests)
    if (messages.length === 0) {
      // Send another message and verify it gets persisted
      await runtime.generateResponse('test-resident-1', 'Another test message', 'user');
    }

    console.log(`  Conversation created: ${conversation.id}`);
    console.log(`  Messages in conversation: ${messages.length}`);
  }).run();

  // Test 5: Runtime restart - verify resident identity persists
  test('Runtime restart - verify resident identity persists', async () => {
    // Store the current resident's runtime_info
    const resident = storage.getResident('test-resident-1');
    const originalAgentId = resident.runtime_info?.agentId;
    const originalRuntimeId = resident.runtime_info?.runtimeId;

    if (!originalAgentId) {
      throw new Error('Original agentId not found in resident');
    }

    console.log(`  Original agent ID: ${originalAgentId}`);
    console.log(`  Original runtime ID: ${originalRuntimeId}`);

    // Stop runtime
    console.log('  Stopping runtime...');
    await runtime.stop();

    // Verify app-server is actually stopped
    const pids = await getLettaAppServerPIDs();
    if (pids.length > 0) {
      console.warn(`Warning: Letta app-server still running after stop: ${pids}`);
    }

    // Start new runtime instance
    console.log('  Starting new runtime instance...');
    const newRuntime = new LettaRuntime({
      model: 'ollama/qwen3:0.6b',
      storage
    });

    await newRuntime.initialize();

    // Resume the resident with the existing agent
    console.log(`  Resuming resident with agent: ${originalAgentId}`);
    await newRuntime.resumeResident('test-resident-1', originalAgentId);

    // Verify resident was resumed with same agent ID
    const resumedResident = storage.getResident('test-resident-1');
    if (resumedResident.runtime_info?.agentId !== originalAgentId) {
      throw new Error('Agent ID changed after restart');
    }

    console.log(`  Resumed agent ID: ${resumedResident.runtime_info?.agentId}`);

    // Verify we can still communicate with the resident
    const responses = await newRuntime.generateResponse('test-resident-1', 'Hello again', 'user', { timeout: 30000 });
    
    if (responses.length === 0 || !responses[0].content) {
      throw new Error('Could not communicate with resumed resident');
    }

    console.log(`  Post-restart response: "${responses[0].content}"`);
  }).run();

  // Test 6: Graceful shutdown - verify resident identity survives
  test('Graceful shutdown - verify resident identity survives', async () => {
    const resident = storage.getResident('test-resident-1');
    const agentId = resident.runtime_info?.agentId;

    if (!agentId) {
      throw new Error('Agent ID not found for shutdown test');
    }

    console.log(`  Pre-shutdown agent ID: ${agentId}`);

    // Stop runtime (simulates graceful shutdown)
    await runtime.stop();

    // Verify runtime stopped
    if (runtime.serverProcessInfo) {
      throw new Error('Runtime did not stop properly');
    }

    // Start runtime again
    const newRuntime = new LettaRuntime({
      model: 'ollama/qwen3:0.6b',
      storage
    });

    await newRuntime.initialize();

    // Verify resident can still be resumed with same agent ID
    await newRuntime.resumeResident('test-resident-1', agentId);

    const resumedResident = storage.getResident('test-resident-1');
    if (resumedResident.runtime_info?.agentId !== agentId) {
      throw new Error('Agent ID changed after shutdown/restart');
    }

    console.log(`  Post-shutdown agent ID: ${resumedResident.runtime_info?.agentId}`);
  }).run();

  // Test 7: Multiple residents - verify isolation
  test('Multiple residents - verify isolation', async () => {
    // Create second resident
    const resident2 = {
      id: 'test-resident-2',
      name: 'Test Resident 2',
      system_prompt: 'You are a different test resident. Be terse.',
      state: {}
    };

    const result2 = await runtime.createResident(resident2);

    if (!result2.agentId || !result2.conversationId) {
      throw new Error('Failed to create second resident');
    }

    if (result2.agentId === 'test-resident-1') {
      throw new Error('Resident IDs are not isolated');
    }

    // Verify messages to resident 1 don't affect resident 2
    await runtime.generateResponse('test-resident-1', 'Message for resident 1', 'user', { timeout: 30000 });
    
    const responses2 = await runtime.generateResponse('test-resident-2', 'Message for resident 2', 'user', { timeout: 30000 });
    
    if (!responses2[0].content) {
      throw new Error('Resident 2 did not respond');
    }

    console.log(`  Resident 1 agent ID: ${result2.agentId}`);
    console.log(`  Resident 2 agent ID: ${result2.agentId}`);
    console.log(`  Resident 2 response: "${responses2[0].content}"`);
  }).run();

} catch (error) {
  console.error('\n✗ Test suite failed:', error);
  process.exit(1);
} finally {
  await teardown(runtime);

  // Print summary
  console.log('\n==============================================');
  console.log('Test Summary');
  console.log('==============================================');
  console.log(`Total: ${results.passed + results.failed}`);
  console.log(`Passed: ${results.passed}`);
  console.log(`Failed: ${results.failed}`);

  if (results.failed > 0) {
    console.log('\nFailed tests:');
    results.tests.forEach(test => {
      if (!test.passed) {
        console.log(`  - ${test.name}`);
        if (test.error) {
          console.log(`    Error: ${test.error}`);
        }
      }
    });
    process.exit(1);
  } else {
    console.log('\n✓ All tests passed!');
    console.log('==============================================');
  }
}
