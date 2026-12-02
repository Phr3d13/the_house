/**
 * Test: Verify graceful shutdown with active slow request
 */

import { HouseServer } from '../src/server.js';
import { request } from 'http';
import { resolve } from 'path';
import { rm } from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { setTimeout } from 'timers/promises';

const TEST_DATA_DIR = '../test/data/graceful-shutdown';

async function testGracefulShutdown() {
  console.log('=== Testing Graceful Shutdown with Active Slow Request ===\n');
  
  const server = new HouseServer({ 
    databasePath: resolve(TEST_DATA_DIR, 'house-graceful-' + uuidv4() + '.db'),
    port: 8005
  });
  await server.start();
  
  console.log('Server started');
  
  // Make a slow request that will be in flight during shutdown
  console.log('\n--- Starting slow request (5 seconds) ---');
  
  const req = request({
    hostname: 'localhost',
    port: 8005,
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
  req.write(JSON.stringify({ ms: 5000 }));
  req.end();
  
  // Wait for request to start
  await setTimeout(100);
  console.log('Request in flight, activeRequests:', server.activeRequests);
  
  // Start shutdown immediately
  console.log('\n--- Starting shutdown (30s deadline) ---');
  const startTime = Date.now();
  
  const shutdownPromise = server.stop();
  const duration = Date.now() - startTime;
  console.log(`Shutdown took ${duration}ms`);
  
  // Wait for shutdown to complete
  await shutdownPromise;
  
  const totalDuration = Date.now() - startTime;
  console.log(`Total time: ${totalDuration}ms`);
  
  // The slow request should have completed (5 seconds) or been aborted (after deadline)
  // With 30s deadline, it should complete naturally
  
  // Cleanup
  try {
    await rm(server.storage.databasePath, { force: true });
  } catch (e) {}
  
  console.log('\n=== Test Complete ===');
}

await testGracefulShutdown();
