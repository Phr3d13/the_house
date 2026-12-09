import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('shutdown-slow.manual.js');

/**
 * Test: Verify graceful shutdown with slow endpoint
 */

import { HouseServer } from '../src/server.js';
import { request } from 'http';
import { resolve } from 'path';
import { rm } from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { ok, equal } from 'assert';
import http from 'http';

const TEST_DATA_DIR = '../test/data/shutdown-slow';

async function testSlowShutdown() {
  console.log('=== Testing Graceful Shutdown with Slow Endpoint ===\n');
  
  // Create a custom server to test with a slow endpoint
  const testServer = http.createServer(async (req, res) => {
    // Set response headers
    res.setHeader('Content-Type', 'application/json');
    
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    
    // Parse request
    const { parse } = await import('url');
    const url = parse(req.url, true);
    const pathname = url.pathname;
    const method = req.method;
    
    if (pathname === '/slow' && method === 'GET') {
      // Simulate a slow operation that takes 3 seconds
      await new Promise(resolve => setTimeout(resolve, 3000));
      res.writeHead(200);
      res.end(JSON.stringify({ status: 'done' }));
      return;
    }
    
    // Default: 404
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  
  let activeRequests = 0;
  const originalClose = testServer.close;
  testServer.close = function() {
    console.log('testServer.close() called');
    originalClose.call(this);
  };
  
  testServer.on('request', (req, res) => {
    activeRequests++;
    console.log(`Request received, activeRequests: ${activeRequests}`);
  });
  
  testServer.listen(8003, async () => {
    console.log('Test server listening on 8003');
    
    // Start a slow request
    const req = request({
      hostname: 'localhost',
      port: 9006,
      path: '/slow',
      method: 'GET'
    }, (r) => {
      let data = '';
      r.on('data', chunk => data += chunk);
      r.on('end', () => {
        console.log('Slow request completed with data:', data);
      });
    });
    req.on('error', (e) => {
      console.log('Request error:', e.code, e.message);
    });
    req.end();
    
    // Wait 500ms, then start shutdown
    await new Promise(resolve => setTimeout(resolve, 500));
    
    console.log('\nStarting shutdown...');
    console.log(`Active requests at shutdown start: ${activeRequests}`);
    
    const startTime = Date.now();
    
    // Close the test server (this should wait for active requests)
    await new Promise((resolve, reject) => {
      testServer.close(() => {
        resolve();
      });
    });
    
    const duration = Date.now() - startTime;
    console.log(`Shutdown completed in ${duration}ms`);
    console.log(`Active requests after shutdown: ${activeRequests}`);
    
    // The slow request should have completed (3000ms elapsed since start, 2500ms remaining after shutdown started)
    // Or it should have been aborted
    console.log('\n=== Test Complete ===');
    process.exit(0);
  });
}

await testSlowShutdown();
