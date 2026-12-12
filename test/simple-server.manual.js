import './manual-opt-in.js';

/**
 * Simple server test
 */

import { HouseServer } from '../src/server.js';

const PORT = 9008;

async function testSimpleServer() {
  console.log('\n=== Simple Server Test ===\n');
  
  const server = new HouseServer({
    port: PORT,
    dataDir: './data/test_simple',
  });

  try {
    console.log('Initializing server...');
    await server.initialize();
    console.log('✓ Server initialized');
    
    console.log('\nStarting server...');
    await server.start();
    console.log(`✓ Server started on port ${PORT}`);
    
    // Wait for server to be ready
    console.log('Waiting for server to be ready...');
    await new Promise(resolve => setTimeout(resolve, 500));
    
    // Check if server is running by checking process
    console.log('\nChecking server status...');
    const http = await import('http');
    
    // Try to connect multiple times with delay
    let healthy = false;
    for (let i = 0; i < 3; i++) {
      console.log(`Attempting connection attempt ${i + 1}...`);
      try {
        const data = await new Promise((resolve, reject) => {
          console.log(`Making HTTP request to http://127.0.0.1:${PORT}/health`);
          const req = http.get(`http://127.0.0.1:${PORT}/health`, { timeout: 2000 }, (res) => {
            console.log(`Got response: ${res.statusCode}`);
            let chunk = '';
            res.on('data', d => chunk += d);
            res.on('end', () => {
              req.destroy();
              resolve({ status: res.statusCode, data: chunk });
            });
          });
          
          req.on('error', (e) => {
            console.log(`Request error: ${e.message}`);
            req.destroy();
            reject(e);
          });
          
          req.on('timeout', () => {
            console.log('Request timeout');
            req.destroy();
            reject(new Error('Request timeout'));
          });
        });
        
        console.log(`Response: status=${data.status}, body=${data.data}`);
        if (data.status === 200) {
          healthy = true;
          break;
        }
      } catch (e) {
        console.log(`Connection failed: ${e.message}`);
        if (i < 2) await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    
    if (healthy) {
      console.log('✓ Server is healthy');
    } else {
      console.log('✗ Server is not responding');
    }
    
    console.log('\nStopping server...');
    await server.stop();
    console.log('✓ Server stopped');
    
    // Force exit to end the Node.js process (since we're not in test mode)
    console.log('\nForce exiting...');
    process.exit(healthy ? 0 : 1);
    
  } catch (error) {
    console.error('\n✗ Test Failed:', error.message);
    console.error(error.stack);
    
    try {
      await server.stop();
    } catch (shutdownError) {
      console.error('Shutdown error:', shutdownError.message);
    }
    
    process.exit(1);
  }
}

testSimpleServer();
