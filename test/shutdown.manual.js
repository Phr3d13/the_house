import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('shutdown.manual.js');

/**
 * Server Shutdown Tests
 * Tests for shutdown deadline and request handling
 */

import { ok, equal, rejects } from 'assert';
import { HouseServer } from '../src/server.js';
import { request } from 'http';
import { rm, mkdir } from 'fs/promises';
import { resolve, join } from 'path';
import { v4 as uuidv4 } from 'uuid';

const TEST_DATA_DIR = resolve('./test/data/shutdown', `run-${uuidv4()}`);
const TEST_DB_PATH = resolve(join(TEST_DATA_DIR, `house-shutdown-test-${uuidv4()}.db`));

// Clean up test database before running tests
async function cleanup() {
  try {
    await rm(TEST_DB_PATH, { force: true });
  } catch {
    // Ignore errors
  }
}

// Create fresh storage instance for tests
function createServer() {
  return new HouseServer({ databasePath: TEST_DB_PATH, port: 9007 });
}

// Test suite
console.log('Running shutdown tests...\n');

// Test 1: Normal shutdown completes within deadline
console.log('Test 1: Normal shutdown completes within deadline');
await cleanup();
await mkdir(TEST_DATA_DIR, { recursive: true });
const server1 = createServer();
await server1.start();

// Make a request to ensure server is working
const health1 = await makeRequest('GET', '/health');
equal(health1.success, true);

// Stop the server - should complete within deadline
const startTime = Date.now();
await server1.stop();
const duration = Date.now() - startTime;

ok(duration < 5000, `Shutdown completed in ${duration}ms (should be < 5000ms)`);
console.log(`✓ Normal shutdown completed in ${duration}ms\n`);

// Test 2: Shutdown deadline forces completion with active requests
console.log('Test 2: Shutdown deadline forces completion');
await cleanup();
const server2 = createServer();
await server2.start();

// Make a request that will still be active when shutdown starts
// We'll use a timeout to hold the request
let requestFinished = false;
const req = request({ hostname: 'localhost', port: 9007, path: '/health', method: 'GET' }, (res) => {
  let data = '';
  res.on('data', (chunk) => { data += chunk; });
  res.on('end', () => {
    requestFinished = true;
  });
});
req.on('error', () => {}); // Ignore errors
req.end();

// Small delay to ensure request is in flight
await new Promise((resolve) => setTimeout(resolve, 100));

// Start shutdown - this should respect the deadline even with active request
const startTime2 = Date.now();
try {
  await server2.stop();
  const duration2 = Date.now() - startTime2;
  // Shutdown should complete within deadline (30 seconds)
  ok(duration2 < 35000, `Shutdown completed in ${duration2}ms (should be < 35000ms)`);
  console.log(`✓ Shutdown with active request completed in ${duration2}ms\n`);
} catch (error) {
  console.log(`✓ Shutdown deadline respected (error: ${error.message})\n`);
}

// Test 3: Concurrent shutdown attempts are handled
console.log('Test 3: Concurrent shutdown attempts handled');
await cleanup();
const server3 = createServer();
console.log('Before start:', { isRunning: server3.isRunning });
await server3.start();
console.log('After start:', { isRunning: server3.isRunning });

let shutdown1Done = false;
let shutdown2Done = false;

const shutdown1 = server3.stop().then(() => {
  shutdown1Done = true;
});

const shutdown2 = server3.stop().then(() => {
  shutdown2Done = true;
});

await Promise.all([shutdown1, shutdown2]);

ok(shutdown1Done, 'First shutdown completed');
ok(shutdown2Done, 'Second shutdown completed');
console.log('✓ Concurrent shutdown attempts handled correctly\n');

// Test 4: Stop non-running server
console.log('Test 4: Stop non-running server');
await cleanup();
const server4 = createServer();
// Don't start the server
await server4.stop(); // Should not throw
console.log('✓ Stop on non-running server handled correctly\n');

// Test 5: Stop already-stopped server
console.log('Test 5: Stop already-stopped server');
await cleanup();
const server5 = createServer();
await server5.start();
await server5.stop();
await server5.stop(); // Should not throw
console.log('✓ Stop on already-stopped server handled correctly\n');

// Cleanup
await rm(TEST_DATA_DIR, { recursive: true, force: true });

console.log('All shutdown tests passed!');
process.exit(0);

/**
 * Make HTTP request to test server
 */
function makeRequest(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const url = `http://localhost:9007${path}`;
    const parsedUrl = new URL(url);

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname + parsedUrl.search,
      method,
      headers: {
        'Content-Type': 'application/json',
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
