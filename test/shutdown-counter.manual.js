import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('shutdown-counter.manual.js');

/**
 * Test: Verify activeRequests counter behavior during shutdown
 */

import { HouseServer } from '../src/server.js';
import { request } from 'http';
import { resolve } from 'path';
import { rm } from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { ok, equal, strictEqual } from 'assert';

const TEST_DATA_DIR = '../test/data/shutdown-counter';

// Use port 9000 instead of 8000 to avoid conflicts
const TEST_PORT = 9000;

// Create a test that verifies the counter decrements correctly
async function testCounterBehavior() {
  console.log('=== Testing activeRequests Counter Behavior ===\n');
  
  const server = new HouseServer({ 
    databasePath: resolve(TEST_DATA_DIR, 'house-counter-' + uuidv4() + '.db'),
    port: TEST_PORT
  });
  await server.start();
  
  console.log('Server started');
  
  // Test 1: Normal request completes, counter decrements
  console.log('\n--- Test 1: Normal request ---');
  const initialCount = server.activeRequests;
  console.log(`Initial activeRequests: ${initialCount}`);
  
  const res1 = await new Promise((resolve) => {
    const req = request({
      hostname: 'localhost',
      port: TEST_PORT,
      path: '/health',
      method: 'GET'
    }, (r) => {
      let data = '';
      r.on('data', chunk => data += chunk);
      r.on('end', () => {
        // Wait a bit for the counter to decrement
        setTimeout(() => {
          resolve({ status: r.statusCode, count: server.activeRequests });
        }, 100);
      });
    });
    req.on('error', () => {});
    req.end();
  });
  
  console.log(`Response status: ${res1.status}`);
  console.log(`Counter after completion: ${res1.count}`);
  ok(res1.status === 200, 'Request completed successfully');
  ok(res1.count === 0, 'Counter decremented to 0');
  
  // Test 2: Request that blocks during shutdown
  console.log('\n--- Test 2: Request blocks during shutdown (simulated) ---');
  
  // Create a new server for this test with different port
  const server2 = new HouseServer({ 
    databasePath: resolve(TEST_DATA_DIR, 'house-counter-2-' + uuidv4() + '.db'),
    port: 9001
  });
  await server2.start();
  
  // Start a request that will be in flight during shutdown
  // We'll use a timeout to simulate the request being "busy"
  let requestCompleted = false;
  let responseReceived = false;
  
  const req = request({
    hostname: 'localhost',
    port: 9001,
    path: '/health',
    method: 'GET'
  }, (r) => {
    responseReceived = true;
    let data = '';
    r.on('data', chunk => data += chunk);
    r.on('end', () => {
      requestCompleted = true;
      req.destroy(); // Destroy the request to free up resources
    });
  });
  req.on('error', (e) => {
    console.log('Request error:', e.code);
    requestCompleted = true;
    req.destroy();
  });
  req.end();
  
  // Wait for request to start
  await new Promise(resolve => setTimeout(resolve, 100));
  
  console.log(`Request response received: ${responseReceived}`);
  console.log(`Counter: ${server2.activeRequests}`);
  
  // Start shutdown
  server2.shutdownDeadline = Date.now() + 5000;
  await server2.stop();
  
  console.log('Shutdown completed');
  console.log(`Request completed after shutdown: ${requestCompleted}`);
  
  // Cleanup
  await rm(server2.storage.databasePath, { force: true });
  
  console.log('\n=== Test Complete ===');
  
  // Force exit to avoid event loop hanging
  process.exit(0);
}

// Run test
await testCounterBehavior();
