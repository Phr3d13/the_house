import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('full-shutdown.manual.js');

/**
 * Test: Full shutdown behavior with active request
 */

import { HouseServer } from '../src/server.js';
import { request } from 'http';
import { resolve } from 'path';
import { rm } from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { setTimeout } from 'timers/promises';

const TEST_DATA_DIR = '../test/data/full-shutdown';

async function testFullShutdown() {
  console.log('=== Testing Full Shutdown with Active Request ===\n');
  
  const server = new HouseServer({ 
    databasePath: resolve(TEST_DATA_DIR, 'house-full-' + uuidv4() + '.db'),
    port: 9005
  });
  await server.start();
  
  console.log('Server started');
  
  // Make a request that will be in flight during shutdown
  console.log('\n--- Starting request before shutdown ---');
  const responsePromise = new Promise((resolve, reject) => {
    const req = request({
      hostname: 'localhost',
      port: 9005,
      path: '/health',
      method: 'GET'
    }, (r) => {
      let data = '';
      r.on('data', chunk => data += chunk);
      r.on('end', () => {
        resolve({ status: r.statusCode, body: JSON.parse(data) });
      });
    });
    req.on('error', (e) => {
      reject(e);
    });
    req.end();
  });
  
  // Wait for request to start
  await setTimeout(100);
  console.log('Request in flight, activeRequests:', server.activeRequests);
  
  // Start shutdown
  console.log('\n--- Starting shutdown ---');
  const startTime = Date.now();
  
  try {
    await server.stop();
    const duration = Date.now() - startTime;
    console.log(`Shutdown completed in ${duration}ms`);
    console.log('Server stopped successfully');
    
    // Check the response from the in-flight request
    try {
      const response = await responsePromise;
      console.log('\nIn-flight request response:', response);
    } catch (e) {
      console.log('\nIn-flight request failed:', e.code, e.message);
    }
    
  } catch (error) {
    console.error('Shutdown failed:', error);
  }
  
  // Cleanup
  try {
    await rm(server.storage.databasePath, { force: true });
  } catch (e) {}
  
  console.log('\n=== Test Complete ===');
}

await testFullShutdown();
