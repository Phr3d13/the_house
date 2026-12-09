import './manual-opt-in.js';

/**
 * Test: Verify server.close() behavior in Node.js
 */

import http from 'http';
import { request } from 'http';
import { setTimeout } from 'timers/promises';

async function testServerClose() {
  console.log('=== Testing server.close() Behavior ===\n');
  
  const server = http.createServer((req, res) => {
    console.log('Request received');
    
    if (req.url === '/slow') {
      // Slow response - 2 seconds
      setTimeout(2000).then(() => {
        res.writeHead(200);
        res.end('Slow response');
        console.log('Slow response sent');
      });
    } else {
      res.writeHead(200);
      res.end('Fast response');
      console.log('Fast response sent');
    }
  });
  
  server.listen(9099, async () => {
    console.log('Server listening on 9099');
    
    // Make a slow request
    console.log('\n--- Making slow request ---');
    const req = request({
      hostname: 'localhost',
      port: 9099,
      path: '/slow',
      method: 'GET'
    }, (r) => {
      let data = '';
      r.on('data', chunk => data += chunk);
      r.on('end', () => {
        console.log('Response received:', data);
      });
    });
    req.on('error', (e) => {
      console.log('Request error:', e.code, e.message);
    });
    req.end();
    
    // Wait 500ms, then call server.close()
    await setTimeout(500);
    console.log('\n--- Calling server.close() ---');
    
    const startTime = Date.now();
    
    server.close(() => {
      const duration = Date.now() - startTime;
      console.log(`server.close() callback fired after ${duration}ms`);
    });
    
    // Wait for the slow request to complete
    await setTimeout(2500);
    console.log('\n--- Shutdown test complete ---');
  });
}

await testServerClose();
