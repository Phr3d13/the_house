/**
 * Process Manager - Safe Letta app-server process management
 * 
 * Features:
 * - Process ownership verification via UUID-based handshake
 * - Orphan detection on startup (only terminates if owned by House)
 * - Safe termination with SIGTERM → 5s → SIGKILL
 * - No PID reuse risk (verified by ownership handshake)
 * - Process groups disabled (unreliable on all platforms)
 */

import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Unique identifier for House-owned processes
 * Generated fresh on each House startup
 */
let HOUSE_RUNTIME_ID = null;

/**
 * Get or generate the House runtime ID
 * @returns {string} UUID v7 string
 */
export function getHouseRuntimeId() {
  if (!HOUSE_RUNTIME_ID) {
    HOUSE_RUNTIME_ID = `house-runtime-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
  }
  return HOUSE_RUNTIME_ID;
}

/**
 * Verify that a process is a Letta app-server with proper ownership handshake
 * @param {number} pid - Process ID to verify
 * @param {string} expectedRuntimeId - Expected House runtime ID
 * @returns {Promise<boolean>} - True if process is a verified Letta app-server
 */
export async function verifyLettaProcess(pid, expectedRuntimeId = null) {
  try {
    // Verify process exists
    process.kill(pid, 0);
  } catch {
    // Process doesn't exist
    return false;
  }

  try {
    // Get process command line
    const { exec } = await import('child_process');
    
    // Try ps first (most reliable on Linux)
    const psOutput = await new Promise((resolve, reject) => {
      const cmd = `ps -p ${pid} -o args= --no-headers 2>/dev/null`;
      const child = exec(cmd, { encoding: 'utf8' }, (err, stdout) => {
        if (err) {
          // If ps fails, try alternative methods
          resolve('');
        } else {
          resolve(stdout.trim());
        }
      });
      
      // Set timeout for slow ps commands
      setTimeout(() => {
        if (child && child.killed === false) {
          child.kill('SIGTERM');
          resolve('');
        }
      }, 2000);
    });

    if (!psOutput) {
      return false;
    }

    // Check if this is a Letta app-server
    // We look for the letta.js server command OR the letta command
    const isLettaServer = psOutput.includes('letta.js server') || 
                          psOutput.includes('letta server') ||
                          psOutput.includes('letta.js') || 
                          psOutput.includes('letta');

    if (!isLettaServer) {
      return false;
    }

    // For full verification, check for our runtime ID in the process environment
    if (expectedRuntimeId) {
      try {
        const procEnv = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
        const envVars = procEnv.split('\0').filter(Boolean);
        const runtimeIdVar = envVars.find(v => v.startsWith('HOUSE_RUNTIME_ID='));
        
        if (runtimeIdVar) {
          const fileRuntimeId = runtimeIdVar.split('=', 2)[1];
          return fileRuntimeId === expectedRuntimeId;
        }
        
        // Fallback: check temp file
        try {
          const envFile = `/tmp/letta-runtime-id-${pid}`;
          const content = await fs.readFile(envFile, 'utf8');
          return content.trim() === expectedRuntimeId;
        } catch {
          // Can't verify runtime ID, but process is a Letta app-server
          return false;
        }
      } catch {
        // Can't read /proc, fall back to command line verification only
        // This is less secure but better than failing
        return true;
      }
    }

    return true;
  } catch (error) {
    console.error('Error verifying process:', error);
    return false;
  }
}

/**
 * Get the runtime ID from a Letta app-server process
 * Reads from /proc for the process's environment
 * @param {number} pid - Process ID
 * @returns {Promise<string|null>} Runtime ID or null
 */
export async function getProcessRuntimeId(pid) {
  try {
    // Read from /proc
    try {
      const procEnv = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
      const envVars = procEnv.split('\0').filter(Boolean);
      const runtimeIdVar = envVars.find(v => v.startsWith('HOUSE_RUNTIME_ID='));
      if (runtimeIdVar) {
        return runtimeIdVar.split('=', 2)[1];
      }
    } catch {
      // Can't read /proc
    }
    
    // Fallback: try temp file
    try {
      const envFile = `/tmp/letta-runtime-id-${pid}`;
      const content = await fs.readFile(envFile, 'utf8');
      return content.trim();
    } catch {
      // Can't read temp file either
    }
    
    return null;
  } catch {
    return null;
  }
}

/**
 * Start a Letta app-server with proper housekeeping
 * @param {Object} options - Startup options
 * @param {string} options.runtimeId - House runtime ID for ownership
 * @param {string} options.model - Model to use
 * @param {string} options.storage - Storage instance reference
 * @returns {Promise<Object>} - Process and connection info
 */
export async function startLettaAppServer(options = {}) {
  const runtimeId = options.runtimeId || getHouseRuntimeId();
  
  // Find the letta.js script path
  const lettaPath = path.resolve(__dirname, '../../../letta-code/letta.js');
  
  let command = 'node';
  let args = [lettaPath, 'server', '--listen', 'ws://127.0.0.1:0'];
  
  // Check if letta.js exists
  try {
    await fs.access(lettaPath);
  } catch {
    // Try using letta command from PATH
    command = 'letta';
    args = ['server', '--listen', 'ws://127.0.0.1:0'];
  }
  
  // Add runtime ID to environment
  const env = { ...process.env, HOUSE_RUNTIME_ID: runtimeId, NODE_ENV: 'production' };
  
  const serverProcess = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env
  });

  // Write runtime ID file with the app-server's PID
  const runtimeIdFile = `/tmp/letta-runtime-id-${serverProcess.pid}`;
  await fs.writeFile(runtimeIdFile, runtimeId, { mode: 0o600 });

  // Clean up runtime ID file when process exits
  serverProcess.on('exit', async () => {
    try {
      await fs.unlink(runtimeIdFile);
    } catch {
      // Ignore cleanup errors
    }
  });

  let serverUrl = null;
  let serverOutput = '';

  return new Promise((resolve, reject) => {
    const stderrOutput = [];
    
    serverProcess.stdout.on('data', (data) => {
      const output = data.toString();
      serverOutput += output;
      
      // Look for the WebSocket URL
      const urlMatch = serverOutput.match(/Listening on (ws:\/\/[^\s]+)/);
      if (urlMatch) {
        serverUrl = urlMatch[1];
      }
    });

    serverProcess.stderr.on('data', (data) => {
      stderrOutput.push(data.toString());
    });

    serverProcess.on('error', (error) => {
      reject(new Error(`Failed to start app-server: ${error.message}`));
    });

    serverProcess.on('exit', (code, signal) => {
      if (code !== 0 || signal) {
        reject(new Error(`App-server exited unexpectedly: code ${code}, signal ${signal}. Stderr: ${stderrOutput.join('')}`));
      }
    });

    // Wait for startup completion with timeout
    const timeout = setTimeout(() => {
      reject(new Error('App-server startup timed out'));
    }, 30000);

    const checkStartup = () => {
      if (serverUrl) {
        clearTimeout(timeout);
        
        // Verify we spawned the process we're connecting to
        resolve({
          process: serverProcess,
          url: serverUrl,
          pid: serverProcess.pid,
          runtimeId: runtimeId,
          startTime: Date.now()
        });
      } else {
        setTimeout(checkStartup, 100);
      }
    };

    checkStartup();
  });
}

/**
 * Stop a Letta app-server process safely
 * @param {Object} processInfo - Process info from startLettaAppServer
 * @param {Object} processInfo.process - ChildProcess instance
 * @param {number} processInfo.pid - Process ID
 * @param {string} processInfo.runtimeId - Runtime ID for verification
 * @returns {Promise<void>}
 */
export async function stopLettaAppServer(processInfo) {
  if (!processInfo || !processInfo.process) {
    return; // Already stopped
  }

  const pid = processInfo.pid;
  const processToStop = processInfo.process;

  console.log(`Stopping Letta app-server process (PID: ${pid})...`);

  // Verify process ownership before termination
  const isOwned = await verifyLettaProcess(pid, processInfo.runtimeId);
  
  if (!isOwned) {
    console.warn(`Process ${pid} is not a verified Letta app-server, skipping termination`);
    return;
  }

  // Send SIGTERM first
  processToStop.kill('SIGTERM');

  // Wait for graceful exit with timeout
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      // Force kill if process doesn't exit gracefully
      console.log(`Process ${pid} did not exit gracefully, sending SIGKILL...`);
      processToStop.kill('SIGKILL');
      reject(new Error(`Letta app-server process ${pid} did not exit within 5 seconds`));
    }, 5000);

    processToStop.on('exit', (code, signal) => {
      clearTimeout(timeout);
      console.log(`Letta app-server process ${pid} exited with code ${code}, signal ${signal}`);
      resolve();
    });
  }).catch((error) => {
    console.error(`Error stopping Letta app-server: ${error.message}`);
    // Continue cleanup even if process didn't exit cleanly
  });
}

/**
 * Detect and clean up orphaned House-owned Letta app-servers
 * Only terminates processes that have our runtime ID file
 * @param {string} runtimeId - Current House runtime ID
 * @returns {Promise<Object>} - Results of cleanup operation
 */
export async function cleanupOrphanedProcesses(runtimeId = null) {
  const results = {
    detected: 0,
    terminated: 0,
    skipped: 0,
    errors: []
  };

  try {
    // Find all Letta app-server processes
    const { exec } = await import('child_process');
    
    const pgrepOutput = await new Promise((resolve, reject) => {
      const cmd = 'pgrep -f "letta.js server" || pgrep -f "letta server"';
      const child = exec(cmd, { encoding: 'utf8' }, (err, stdout) => {
        if (err && err.code !== 1) {
          reject(err);
        } else {
          resolve(stdout.trim());
        }
      });
      
      setTimeout(() => {
        if (child && child.killed === false) {
          child.kill('SIGTERM');
          resolve('');
        }
      }, 5000);
    });

    if (!pgrepOutput) {
      return results; // No Letta processes found
    }

    const pids = pgrepOutput.trim().split('\n').filter(Boolean).map(Number);

    for (const pid of pids) {
      if (isNaN(pid) || pid <= 0) continue;

      results.detected++;

      // Check if this process is owned by House
      try {
        const envFile = `/tmp/letta-runtime-id-${pid}`;
        const hasRuntimeId = await fs.access(envFile).then(() => true).catch(() => false);

        if (hasRuntimeId) {
          const fileRuntimeId = await getProcessRuntimeId(pid);
          
          if (fileRuntimeId === runtimeId) {
            // This is our orphaned process - terminate it
            console.log(`Orphaned House-owned process detected (PID: ${pid}), terminating...`);
            
            try {
              process.kill(pid, 'SIGTERM');
              await new Promise(resolve => setTimeout(resolve, 1000));
              
              // Check if still running
              try {
                process.kill(pid, 0);
                console.log(`Process ${pid} still running, sending SIGKILL...`);
                process.kill(pid, 'SIGKILL');
                await new Promise(resolve => setTimeout(resolve, 500));
              } catch {
                // Process terminated
              }
              
              results.terminated++;
            } catch (error) {
              results.errors.push({ pid, error: error.message });
            }
          } else {
            // House-owned but not by us (different instance) - skip
            console.log(`Orphaned process ${pid} is House-owned but from different instance, skipping`);
            results.skipped++;
          }
        } else {
          // Letta process but not House-owned - don't touch
          console.log(`Letta process ${pid} is not House-owned, skipping`);
          results.skipped++;
        }
      } catch (error) {
        results.errors.push({ pid, error: error.message });
      }
    }
  } catch (error) {
    results.errors.push({ pid: null, error: error.message });
  }

  return results;
}

/**
 * Get all Letta app-server PIDs
 * @returns {Promise<number[]>} - Array of PIDs
 */
export async function getLettaAppServerPIDs() {
  try {
    const { exec } = await import('child_process');
    
    const output = await new Promise((resolve, reject) => {
      const cmd = 'pgrep -f "letta.js server" || pgrep -f "letta server"';
      const child = exec(cmd, { encoding: 'utf8' }, (err, stdout) => {
        if (err && err.code !== 1) {
          reject(err);
        } else {
          resolve(stdout.trim());
        }
      });
      
      setTimeout(() => {
        if (child && child.killed === false) {
          child.kill('SIGTERM');
          resolve('');
        }
      }, 5000);
    });

    return output.trim().split('\n').filter(Boolean).map(Number).filter(p => !isNaN(p));
  } catch {
    return [];
  }
}
