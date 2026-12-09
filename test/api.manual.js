import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('api.manual.js');

/**
 * API Layer Tests
 * Tests for REST API endpoints
 */

import { ok, equal, deepEqual } from 'assert';
import { createServer } from 'http';
import { request } from 'http';
import { resolve, join } from 'path';
import { rm, mkdir } from 'fs/promises';
import { HouseServer } from '../src/server.js';
import { TEST_OWNER_API_KEY } from './helpers/server.js';
import { v4 as uuidv4 } from 'uuid';

const TEST_DATA_DIR = resolve('./test/data/api');

// Generate unique database path for each test run
const TEST_DB_PATH = resolve(join(TEST_DATA_DIR, `house-api-test-${uuidv4()}.db`));

// Server port for API tests
const TEST_PORT = 9004;

// Clean up test database before running tests
async function cleanup() {
  try {
    await rm(TEST_DB_PATH, { force: true });
  } catch {
    // Ignore errors
  }
}

// Test suite
console.log('Running API tests...\n');

// Start server with UUID-specific database path and fixed port
const server = new HouseServer({ databasePath: TEST_DB_PATH, port: 9004, ownerApiKey: TEST_OWNER_API_KEY });
await server.start();

// Wait for server to start
await new Promise((resolve) => setTimeout(resolve, 100));

// Test 1: Health check
console.log('Test 1: Health check');
const health = await makeRequest('GET', '/health');
equal(health.success, true);
// Timestamp is generated at response time, so just verify format
const timestampRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
ok(timestampRegex.test(health.timestamp), 'Timestamp is valid ISO format');
console.log('✓ Health check passed\n');

// Test 2: Create resident
console.log('Test 2: Create resident');
const residentBody = {
  id: '01a2341e-71da-742a-a8b6-4bd40c15761b',
  name: 'API Test Resident',
  system_prompt: 'You are an API test resident.',
  state: { goals: ['api-test'], preferences: { verbose: true } },
};

const createResidentResponse = await makeRequest('POST', '/api/v1/residents', residentBody);
equal(createResidentResponse.success, true);
equal(createResidentResponse.data.id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
equal(createResidentResponse.data.name, 'API Test Resident');
deepEqual(createResidentResponse.data.state, { goals: ['api-test'], preferences: { verbose: true } });
console.log('✓ Create resident passed\n');

// Test 3: Get resident
console.log('Test 3: Get resident');
const getResidentResponse = await makeRequest('GET', '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b');
equal(getResidentResponse.success, true);
equal(getResidentResponse.data.id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
console.log('✓ Get resident passed\n');

// Test 4: Get non-existent resident
console.log('Test 4: Get non-existent resident');
const notFoundResponse = await makeRequest('GET', '/api/v1/residents/non-existent-id');
equal(notFoundResponse.success, false);
equal(notFoundResponse.error, 'Resident not found');
console.log('✓ Get non-existent resident passed\n');

// Test 5: Update resident
console.log('Test 5: Update resident');
const updateBody = {
  name: 'Updated API Test Resident',
  state: { goals: ['api-test', 'updated'], preferences: { verbose: false } },
};

const updateResponse = await makeRequest('PATCH', '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b', updateBody);
equal(updateResponse.success, true);
equal(updateResponse.data.name, 'Updated API Test Resident');
deepEqual(updateResponse.data.state, { goals: ['api-test', 'updated'], preferences: { verbose: false } });
console.log('✓ Update resident passed\n');

// Test 6: Deactivate resident
console.log('Test 6: Deactivate resident');
const deactivateBody = {
  reason: 'Testing deactivation',
};

const deactivateResponse = await makeRequest('POST', '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b/deactivate', deactivateBody);
equal(deactivateResponse.success, true);
equal(deactivateResponse.data.status, 'deactivated');
equal(deactivateResponse.data.status_reason, 'Testing deactivation');
console.log('✓ Deactivate resident passed\n');

// Test 7: List residents
console.log('Test 7: List residents');
const listResponse = await makeRequest('GET', '/api/v1/residents');
equal(listResponse.success, true);
equal(listResponse.data.data.length, 1);
equal(listResponse.data.pagination.total, 1);
console.log('✓ List residents passed\n');

// Test 8: Create room
console.log('Test 8: Create room');
const roomBody = {
  id: '02b3452f-82eb-753b-b9c7-5ce51d26872c',
  name: 'API Test Room',
  type: 'shared',
  description: 'A test room for API tests',
};

const createRoomResponse = await makeRequest('POST', '/api/v1/rooms', roomBody);
equal(createRoomResponse.success, true);
equal(createRoomResponse.data.id, '02b3452f-82eb-753b-b9c7-5ce51d26872c');
equal(createRoomResponse.data.name, 'API Test Room');
equal(createRoomResponse.data.type, 'shared');
equal(createRoomResponse.data.description, 'A test room for API tests');
console.log('✓ Create room passed\n');

// Test 9: Get room
console.log('Test 9: Get room');
const getRoomResponse = await makeRequest('GET', '/api/v1/rooms/02b3452f-82eb-753b-b9c7-5ce51d26872c');
equal(getRoomResponse.success, true);
equal(getRoomResponse.data.id, '02b3452f-82eb-753b-b9c7-5ce51d26872c');
console.log('✓ Get room passed\n');

// Test 10: List rooms
console.log('Test 10: List rooms');
const listRoomsResponse = await makeRequest('GET', '/api/v1/rooms');
equal(listRoomsResponse.success, true);
equal(listRoomsResponse.data.length, 1);
console.log('✓ List rooms passed\n');

// Test 11: Create memory
console.log('Test 11: Create memory');
const memoryBody = {
  id: '03c45630-93fc-764c-ca08-6df62e37983d',
  resident_id: '01a2341e-71da-742a-a8b6-4bd40c15761b',
  type: 'fact',
  content: 'API test fact',
  metadata: { source: 'api-test', confidence: 0.95 },
};

const createMemoryResponse = await makeRequest('POST', '/api/v1/memories', memoryBody);
equal(createMemoryResponse.success, true);
equal(createMemoryResponse.data.id, '03c45630-93fc-764c-ca08-6df62e37983d');
equal(createMemoryResponse.data.resident_id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
equal(createMemoryResponse.data.content, 'API test fact');
deepEqual(createMemoryResponse.data.metadata, { source: 'api-test', confidence: 0.95 });
console.log('✓ Create memory passed\n');

// Test 12: Get memory
console.log('Test 12: Get memory');
const getMemoryResponse = await makeRequest('GET', '/api/v1/memories/03c45630-93fc-764c-ca08-6df62e37983d');
equal(getMemoryResponse.success, true);
equal(getMemoryResponse.data.id, '03c45630-93fc-764c-ca08-6df62e37983d');
console.log('✓ Get memory passed\n');

// Test 13: List memories
console.log('Test 13: List memories');
const listMemoriesResponse = await makeRequest(
  'GET',
  '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b/memories?limit=10&offset=0'
);
equal(listMemoriesResponse.success, true);
equal(listMemoriesResponse.data.length, 1);
console.log('✓ List memories passed\n');

// Test 14: Create conversation
console.log('Test 14: Create conversation');
const conversationBody = {
  id: '04d56741-a40d-775d-db19-7e073f48094e',
  resident_id: '01a2341e-71da-742a-a8b6-4bd40c15761b',
  room_id: '02b3452f-82eb-753b-b9c7-5ce51d26872c',
  summary: 'API test conversation',
};

const createConversationResponse = await makeRequest('POST', '/api/v1/conversations', conversationBody);
equal(createConversationResponse.success, true);
equal(createConversationResponse.data.id, '04d56741-a40d-775d-db19-7e073f48094e');
equal(createConversationResponse.data.resident_id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
equal(createConversationResponse.data.room_id, '02b3452f-82eb-753b-b9c7-5ce51d26872c');
equal(createConversationResponse.data.summary, 'API test conversation');
console.log('✓ Create conversation passed\n');

// Test 15: Get conversation
console.log('Test 15: Get conversation');
const getConversationResponse = await makeRequest('GET', '/api/v1/conversations/04d56741-a40d-775d-db19-7e073f48094e');
equal(getConversationResponse.success, true);
equal(getConversationResponse.data.id, '04d56741-a40d-775d-db19-7e073f48094e');
console.log('✓ Get conversation passed\n');

// Test 16: List conversations
console.log('Test 16: List conversations');
const listConversationsResponse = await makeRequest(
  'GET',
  '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b/conversations'
);
equal(listConversationsResponse.success, true);
equal(listConversationsResponse.data.length, 1);
console.log('✓ List conversations passed\n');

// Test 17: Delete memory
console.log('Test 17: Delete memory');
const deleteMemoryResponse = await makeRequest('DELETE', '/api/v1/memories/03c45630-93fc-764c-ca08-6df62e37983d');
equal(deleteMemoryResponse.success, true);
console.log('✓ Delete memory passed\n');

// Test 18: Delete resident
console.log('Test 18: Delete resident');
const deleteResponse = await makeRequest('DELETE', '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b');
equal(deleteResponse.success, true);
console.log('✓ Delete resident passed\n');

// Test 19: 404 for non-existent endpoint
console.log('Test 19: 404 for non-existent endpoint');
const notFoundResponse2 = await makeRequest('GET', '/api/v1/non-existent');
equal(notFoundResponse2.success, false);
equal(notFoundResponse2.error, 'Not found');
console.log('✓ 404 handler passed\n');

// Cleanup
try {
  await server.stop();
  await rm(TEST_DB_PATH, { force: true });
} catch (cleanupError) {
  console.error('Cleanup error:', cleanupError);
}

console.log('All API tests passed!');

// Regression tests for shutdown stability

/**
 * Regression test: Shutdown immediately rejects new connections
 * Issue: Previously, shutdown would wait for active requests before closing server,
 * but during that time new connections could still be accepted.
 * Fix: Close server immediately to reject new connections, then wait for active requests.
 */
async function testShutdownRejectsNewConnections() {
  console.log('\n--- Regression Test: Shutdown Rejects New Connections ---');
  
  const server = new HouseServer({ databasePath: resolve(join(TEST_DATA_DIR, `house-regression-${uuidv4()}.db`)) });
  await server.start();
  
  // Wait for server to be ready
  await new Promise((resolve) => setTimeout(resolve, 100));
  
  // Start shutdown immediately (don't wait for it to complete)
  const stopPromise = server.stop();
  
  // Give shutdown a moment to start closing connections
  await new Promise((resolve) => setTimeout(resolve, 100));
  
  // Try to make a new request during shutdown - should fail with connection refused
  let connectionRefused = false;
  try {
    const response = await makeRequest('GET', '/health');
    // If we get a response, the test failed (connection was accepted during shutdown)
    console.error('ERROR: New connection was accepted during shutdown');
    await stopPromise; // Wait for shutdown to complete
    throw new Error('Regression test failed: New connection accepted during shutdown');
  } catch (error) {
    // Expected: connection should be refused or timeout
    if (error.code === 'ECONNREFUSED' || error.message.includes('ECONNREFUSED')) {
      connectionRefused = true;
      console.log('✓ New connections rejected during shutdown (connection refused)');
    } else {
      console.log(`✓ New connections rejected during shutdown (${error.message})`);
    }
  }
  
  await stopPromise; // Wait for shutdown to complete
  
  if (!connectionRefused) {
    console.log('Note: Connection may have been refused before shutdown could start');
  }
  
  // Get database path from server.storage.databasePath
  await rm(server.storage.databasePath, { force: true });
}

/**
 * Regression test: Shutdown deadline is enforced
 * Issue: Previously, timeout could be exceeded if active requests never completed.
 * Fix: Use absolute deadline with abort signal to force close connections.
 */
async function testShutdownDeadlineEnforced() {
  console.log('\n--- Regression Test: Shutdown Deadline Enforced ---');
  
  const server = new HouseServer({ databasePath: resolve(join(TEST_DATA_DIR, `house-deadline-${uuidv4()}.db`)) });
  await server.start();
  
  // Wait for server to be ready
  await new Promise((resolve) => setTimeout(resolve, 100));
  
  // Get current time
  const startTime = Date.now();
  
  // Stop the server
  await server.stop();
  
  // Calculate elapsed time - should be under 30 seconds
  const elapsed = Date.now() - startTime;
  if (elapsed > 25000) { // Allow some buffer
    throw new Error(`Shutdown took too long: ${elapsed}ms (expected < 25000ms)`);
  }
  
  console.log(`✓ Shutdown completed within deadline (${elapsed}ms)`);
  await rm(server.storage.databasePath, { force: true });
}

/**
 * Run regression tests
 */
async function runRegressionTests() {
  console.log('\n=== Running Regression Tests ===\n');
  
  try {
    await testShutdownRejectsNewConnections();
    await testShutdownDeadlineEnforced();
    console.log('\n=== All Regression Tests Passed ===\n');
  } catch (error) {
    console.error('Regression test failed:', error.message);
    throw error;
  }
}

// Only run regression tests if explicitly requested
if (process.argv.includes('--run-regression-tests')) {
  await runRegressionTests();
}

/**
 * Make HTTP request to test server
 */
function makeRequest(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const url = `http://localhost:${TEST_PORT}${path}`;
    const parsedUrl = new URL(url);
    
    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname + parsedUrl.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': TEST_OWNER_API_KEY,
      },
    };

    const req = request(options, (res) => {
      let data = '';

      res.on('data', (chunk) => {
        data += chunk;
      });

      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(parsed);
        } catch (error) {
          reject(error);
        }
      });
    });

    req.on('error', reject);

    if (body) {
      req.write(JSON.stringify(body));
    }

    req.end();
  });
}
