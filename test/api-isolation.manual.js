import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('api-isolation.manual.js');

/**
 * API Test Isolation Tests
 * Tests for UUID-specific database paths and isolation between test runs
 */

import { ok, equal, deepEqual } from 'assert';
import { request } from 'http';
import { resolve, join } from 'path';
import { rm, mkdir } from 'fs/promises';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { v4 as uuidv4 } from 'uuid';
import { setTimeout } from 'timers/promises';

const TEST_DATA_DIR = resolve('./test/data/api-isolation');

// Generate unique database paths for multiple concurrent tests
const TEST_DB_PATH_1 = resolve(join(TEST_DATA_DIR, `house-api-isolation-1-${uuidv4()}.db`));
const TEST_DB_PATH_2 = resolve(join(TEST_DATA_DIR, `house-api-isolation-2-${uuidv4()}.db`));

// Clean up test databases before running tests
async function cleanup() {
  try {
    await rm(TEST_DB_PATH_1, { force: true });
    await rm(TEST_DB_PATH_2, { force: true });
  } catch {
    // Ignore errors
  }
}

// Test suite
console.log('Running API isolation tests...\n');

// Start two servers with different database paths
const server1 = new HouseServer({ databasePath: TEST_DB_PATH_1, port: 9002 });
const server2 = new HouseServer({ databasePath: TEST_DB_PATH_2, port: 9003 });

await server1.start();
await server2.start();

// Wait for servers to start
await setTimeout(100);

// Test 1: Server 1 creates resident, Server 2 should not see it
console.log('Test 1: Server isolation - Server 1 resident not visible to Server 2');
const resident1 = {
  id: '01a2341e-71da-742a-a8b6-4bd40c15761b',
  name: 'Server 1 Resident',
  system_prompt: 'Resident on server 1',
  state: { goals: ['server1'], preferences: {} },
};

const createResident1 = await makeRequest(9002, 'POST', '/api/v1/residents', resident1);
equal(createResident1.success, true);
equal(createResident1.data.id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
console.log('✓ Server 1 resident created successfully');

// Server 2 should not see this resident
const listServer2 = await makeRequest(9003, 'GET', '/api/v1/residents');
equal(listServer2.success, true);
equal(listServer2.data.data.length, 0, 'Server 2 should have no residents');
console.log('✓ Server 2 does not see Server 1 resident\n');

// Test 2: Server 2 creates resident, Server 1 should not see it
console.log('Test 2: Server isolation - Server 2 resident not visible to Server 1');
const resident2 = {
  id: '02b3452f-82eb-753b-b9c7-5ce51d26872c',
  name: 'Server 2 Resident',
  system_prompt: 'Resident on server 2',
  state: { goals: ['server2'], preferences: {} },
};

const createResident2 = await makeRequest(9003, 'POST', '/api/v1/residents', resident2);
equal(createResident2.success, true);
equal(createResident2.data.id, '02b3452f-82eb-753b-b9c7-5ce51d26872c');
console.log('✓ Server 2 resident created successfully');

// Server 1 should not see this resident
const listServer1 = await makeRequest(9002, 'GET', '/api/v1/residents');
equal(listServer1.success, true);
equal(listServer1.data.data.length, 1, 'Server 1 should only have 1 resident');
equal(listServer1.data.data[0].id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
console.log('✓ Server 1 does not see Server 2 resident\n');

// Test 3: Server 1 can retrieve its own resident
console.log('Test 3: Server 1 retrieves its own resident');
const getResident1 = await makeRequest(9002, 'GET', '/api/v1/residents/01a2341e-71da-742a-a8b6-4bd40c15761b');
equal(getResident1.success, true);
equal(getResident1.data.id, '01a2341e-71da-742a-a8b6-4bd40c15761b');
console.log('✓ Server 1 can retrieve its own resident\n');

// Test 4: Server 2 can retrieve its own resident
console.log('Test 4: Server 2 retrieves its own resident');
const getResident2 = await makeRequest(9003, 'GET', '/api/v1/residents/02b3452f-82eb-753b-b9c7-5ce51d26872c');
equal(getResident2.success, true);
equal(getResident2.data.id, '02b3452f-82eb-753b-b9c7-5ce51d26872c');
console.log('✓ Server 2 can retrieve its own resident\n');

// Test 5: Server 1 cannot retrieve Server 2 resident
console.log('Test 5: Server 1 cannot retrieve Server 2 resident');
const getResident2FromServer1 = await makeRequest(9002, 'GET', '/api/v1/residents/02b3452f-82eb-753b-b9c7-5ce51d26872c');
equal(getResident2FromServer1.success, false);
equal(getResident2FromServer1.error, 'Resident not found');
console.log('✓ Server 1 cannot retrieve Server 2 resident\n');

// Cleanup - use try/finally to ensure cleanup occurs even on failure
try {
  console.log('API isolation test cleanup: stopping servers...');
  await server1.stop();
  console.log('API isolation test cleanup: server1 stopped');
  await server2.stop();
  console.log('API isolation test cleanup: server2 stopped');
  await setTimeout(1000); // Wait for processes to fully terminate (increased from 500ms)
  console.log('API isolation test cleanup: waiting for processes...');
  await rm(TEST_DB_PATH_1, { force: true });
  await rm(TEST_DB_PATH_2, { force: true });
  console.log('API isolation test cleanup: databases removed');
} catch (cleanupError) {
  console.error('Cleanup error:', cleanupError);
}

console.log('All API isolation tests passed!');

/**
 * Make HTTP request to test server
 */
function makeRequest(port, method, path, body = null) {
  return new Promise((resolve, reject) => {
    const url = `http://localhost:${port}${path}`;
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
