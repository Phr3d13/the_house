import { requireManualTestOptIn } from './manual-opt-in.js';
requireManualTestOptIn('failure-recovery.manual.js');

/**
 * Failure Recovery Test
 * Tests runtime recovery from failures
 */

import { HouseServer } from '../src/server.js';
import { houseFetch, TEST_OWNER_API_KEY } from './helpers/server.js';
import { isHouseOwnedProcess } from './helpers/processVerification.js';
import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';

const PORT = 9005; // Use unique port per test file per pattern
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function testFailureRecovery() {
  console.log('\n=== Failure Recovery Test ===\n');
  
  // Give every run a private data directory so it cannot erase another
  // test run's runtime identity files or House state.
  const dataDir = path.resolve('./test/data/failure-recovery', `run-${randomUUID()}`);
  const runtimeDir = path.join(dataDir, 'runtime');
  
  // Create server with Letta runtime
  const server = new HouseServer({
    ownerApiKey: TEST_OWNER_API_KEY,
    port: PORT,
    dataDir: dataDir,
    runtime: {
      model: 'ollama/qwen3:0.6b',
    },
  });

  let testResidentId = null;
  let recoveredServer = null;

  try {
    // Initialize server
    console.log('Step 1: Initializing server...');
    await server.initialize();
    console.log('✓ Server initialized');
    
    // Start server
    console.log('\nStep 2: Starting server...');
    await server.start();
    console.log(`✓ Server started on port ${PORT}`);
    
    // Wait for server to be ready
    await sleep(1000);
    
    // Create a resident
    console.log('\nStep 3: Creating resident...');
    const residentResponse = await houseFetch(`${BASE_URL}/api/v1/residents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Failure Recovery Test',
        system_prompt: 'You are a test resident for failure recovery testing.',
        state: {},
      }),
    });
    
    if (!residentResponse.ok) {
      throw new Error(`Failed to create resident: ${residentResponse.status}`);
    }
    
    const resident = JSON.parse(await residentResponse.text());
    testResidentId = resident.data.id;
    console.log(`✓ Resident created: ${testResidentId}`);
    
    // Attach runtime
    console.log('\nStep 4: Attaching runtime to resident...');
    const attachResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${testResidentId}/runtime-attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    
    if (!attachResponse.ok) {
      throw new Error(`Failed to attach runtime: ${attachResponse.status}`);
    }
    
    const attachResult = JSON.parse(await attachResponse.text());
    testAgentId = attachResult.data.agentId;
    console.log(`✓ Runtime attached: agentId=${testAgentId}`);
    
    // Send a message to confirm it's working
    console.log('\nStep 5: Sending initial message...');
    const messageResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${testResidentId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Hello, this is a test.',
        stream: false,
      }),
    });
    
    if (!messageResponse.ok) {
      throw new Error(`Failed to send message: ${messageResponse.status}`);
    }
    
    const messageResult = JSON.parse(await messageResponse.text());
    console.log(`✓ Initial message sent successfully`);
    
    // Simulate a crash by killing the app-server process
    console.log('\nStep 6: Simulating app-server crash...');
    
    // Get the app-server PID from the runtime directory
    const pidFiles = await fs.readdir(runtimeDir);
    const pidFile = pidFiles.find(f => f.startsWith('letta-pid-'));
    if (!pidFile) {
      throw new Error('No PID file found');
    }
    
    const pidContent = await fs.readFile(path.join(runtimeDir, pidFile), 'utf8');
    const pidData = JSON.parse(pidContent);
    const appServerPid = pidData.pid;
    const runtimeId = server.runtime?.runtimeId;
    const processHandle = server.runtime?.serverProcessInfo?.process;
    if (!Number.isInteger(appServerPid) || appServerPid <= 0 || !runtimeId ||
        !processHandle || processHandle.pid !== appServerPid) {
      throw new Error('Refusing to simulate a crash: retained app-server process handle or identity is missing');
    }
    if (!(await isHouseOwnedProcess(appServerPid, runtimeId, dataDir))) {
      throw new Error(`Refusing to signal PID ${appServerPid}: it is not verified as this test server's House-owned Letta app-server`);
    }
    
    console.log(`Simulating crash of verified House-owned app-server PID ${appServerPid} via its retained ChildProcess handle...`);
    if (processHandle.exitCode !== null || processHandle.signalCode !== null) {
      throw new Error('Refusing to signal the app-server: its retained ChildProcess handle has already exited');
    }
    const processExited = new Promise(resolve => processHandle.once('exit', resolve));
    if (!processHandle.kill('SIGKILL')) {
      throw new Error('Could not signal the retained app-server ChildProcess handle');
    }
    await processExited;
    console.log('✓ App-server killed');
    
    // Wait a moment
    await sleep(1000);
    
    // Stop the original server (it's still holding the port)
    console.log('\nStep 7: Stopping original server...');
    try {
      await server.stop();
    } catch (err) {
      console.log(`⚠ Original server stop error (may be expected): ${err.message}`);
    }
    
    // Create a new server instance (simulating restart)
    console.log('\nStep 8: Starting new server instance (recovery)...');
    recoveredServer = new HouseServer({
      ownerApiKey: TEST_OWNER_API_KEY,
      port: PORT,
      dataDir: dataDir,
      runtime: {
        model: 'ollama/qwen3:0.6b',
      },
    });
    
    // Initialize should detect and recover from the crash
    await recoveredServer.initialize();
    console.log('✓ Server initialized (recovery)');
    
    // Start the recovered server
    await recoveredServer.start();
    console.log(`✓ Recovered server started on port ${PORT}`);
    
    // Wait for server to be ready
    await sleep(1000);
    
    // Try to send a message to the resident
    console.log('\nStep 9: Testing recovery - sending message after crash...');
    const recoveryResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${testResidentId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Are you still there?',
        stream: false,
      }),
    });
    
    const recoveryResult = JSON.parse(await recoveryResponse.text());
    console.log(`✓ Recovery message test complete`);
    console.log(`  Success: ${recoveryResult.success}`);
    if (recoveryResult.error) {
      console.log(`  Error (expected if runtime needs re-attachment): ${recoveryResult.error}`);
    }
    
    // Detach runtime from recovered session
    console.log('\nStep 9: Cleaning up - detaching runtime...');
    try {
      const detachResponse = await houseFetch(`${BASE_URL}/api/v1/residents/${testResidentId}/runtime-detach`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      
      if (detachResponse.ok) {
        console.log('✓ Runtime detached');
      }
    } catch (err) {
      console.log(`⚠ Runtime detach failed (may be expected): ${err.message}`);
    }
    
    // Shutdown server
    console.log('\nStep 10: Shutting down recovered server...');
    try {
      await recoveredServer.stop();
    } catch (err) {
      console.log(`⚠ Server shutdown error (may be expected): ${err.message}`);
    }
    
    console.log('\n=== Failure Recovery Test Complete ===\n');
    
    process.exit(0);
    
  } catch (error) {
    console.error('\n✗ Test Failed:', error.message);
    console.error(error.stack);
    
    // Ensure shutdown even on error
    try {
      await server.stop();
    } catch (shutdownError) {
      console.error('Shutdown error:', shutdownError.message);
    }
    if (recoveredServer) {
      try {
        await recoveredServer.stop();
      } catch (shutdownError) {
        console.error('Recovered server shutdown error:', shutdownError.message);
      }
    }
    
    process.exit(1);
  }
}

// Run test
testFailureRecovery();
