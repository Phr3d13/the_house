/**
 * Test: Verify shutdown deadline is respected
 */

import { HouseServer } from '../src/server.js';
import { request } from 'http';
import { resolve } from 'path';
import { rm } from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { setTimeout } from 'timers/promises';

const TEST_DATA_DIR = '../test/data/deadline-shutdown';

async function testDeadlineShutdown() {
  console.log('=== Testing Shutdown Deadline with Active Slow Request ===\n');
  
  const server = new HouseServer({ 
    databasePath: resolve(TEST_DATA_DIR, 'house-deadline-' + uuidv4() + '.db'),
    port: 8006
  });
  await server.start();
  
  console.log('Server started');
  
  // Make a slow request that will exceed the deadline
  console.log('\n--- Starting slow request (35 seconds, exceeds 30s deadline) ---');
  
  const req = request({
    hostname: 'localhost',
    port: 8006,
    path: '/debug/sleep',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, (r) => {
    let data = '';
    r.on('data', chunk => data += chunk);
    r.on('end', () => {
      console.log('Slow request completed:', data);
    });
  });
  req.on('error', (e) => {
    console.log('Request error:', e.code, e.message);
  });
  req.write(JSON.stringify({ ms: 35000 }));
  req.end();
  
  // Wait for request to start
  await setTimeout(100);
  console.log('Request in flight, activeRequests:', server.activeRequests);
  
  // Start shutdown immediately
  console.log('\n--- Starting shutdown (30s deadline) ---');
  const startTime = Date.now();
  
  const shutdownPromise = server.stop();
  
  // Monitor active requests
  const interval = setInterval(() => {
    console.log(`  ${Date.now() - startTime}ms: activeRequests=${server.activeRequests}`);
  }, 5000);
  
  await shutdownPromise;
  clearInterval(interval);
  
  const totalDuration = Date.now() - startTime;
  console.log(`Shutdown took ${totalDuration}ms`);
  
  // The request should have been aborted after deadline exceeded
  // closeAllConnections() should have terminated it
  
  // Cleanup
  try {
    await rm(server.storage.databasePath, { force: true });
  } catch (e) {}
  
  console.log('\n=== Test Complete ===');
}

await testDeadlineShutdown();
