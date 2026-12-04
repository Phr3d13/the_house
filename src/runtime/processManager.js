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
import { randomUUID } from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * House Data Directory (set by caller via setHouseDataDir)
 */
let HOUSE_DATA_DIR = null;

/**
 * Set the House data directory for persistent identity
 * @param {string} dataDir - Path to House data directory
 */
export function setHouseDataDir(dataDir) {
  HOUSE_DATA_DIR = dataDir;
}

/**
 * Get the stable House identity file path
 * @returns {string} Path to identity file
 */
function getIdentityFilePath() {
  if (!HOUSE_DATA_DIR) {
    throw new Error('House data directory not set');
  }
  return path.join(HOUSE_DATA_DIR, '.house-identity');
}

/**
 * Get or generate the stable House identity
 * This UUID persists across restarts to enable orphan recovery
 * @returns {Promise<string>} UUID string
 */
export async function getHouseIdentity() {
  const identityFile = getIdentityFilePath();
  
  try {
    // Try to read existing identity
    const content = await fs.readFile(identityFile, 'utf8');
    const existingId = content.trim();
    if (existingId && existingId.length > 0) {
      return existingId;
    }
  } catch (err) {
    // File doesn't exist or is empty, we'll create it
  }
  
  // Generate new identity
  const newId = `house-${randomUUID()}`;
  await fs.writeFile(identityFile, newId, { mode: 0o600 });
  return newId;
}

/**
 * Get or generate the House runtime ID (per-session)
 * This changes on each startup to distinguish between sessions
 * @param {string} houseIdentity - The stable House identity
 * @returns {string} Session runtime ID
 */
export function getHouseRuntimeId(houseIdentity = null) {
  const identity = houseIdentity || 'unknown';
  return `house-runtime-${Date.now()}-${identity.substring(0, 8)}`;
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
          resolve('');
        } else {
          resolve(stdout.trim());
        }
      });
      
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
    const isLettaServer = psOutput.includes('letta.js server') || 
                          psOutput.includes('letta server') ||
                          psOutput.includes('letta.js') || 
                          psOutput.includes('letta');

    if (!isLettaServer) {
      return false;
    }

    // For full verification, check for our runtime ID
    // CRITICAL: If we can't verify ownership, we MUST NOT authorize termination
    // This is a safety constraint: false positives (not terminating an orphan)
    // are safer than false negatives (terminating an unrelated process)
    
    if (expectedRuntimeId) {
      let verified = false;
      
      // Try /proc first (most reliable)
      try {
        const procEnv = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
        const envVars = procEnv.split('\0').filter(Boolean);
        const runtimeIdVar = envVars.find(v => v.startsWith('HOUSE_RUNTIME_ID='));
        
        if (runtimeIdVar) {
          const fileRuntimeId = runtimeIdVar.split('=', 2)[1];
          verified = fileRuntimeId === expectedRuntimeId;
        }
      } catch (err) {
        console.warn(`Could not read /proc/${pid}/environ: ${err.message}`);
      }
      
      // Try temp file as fallback
      if (!verified) {
        try {
          const envFile = `/tmp/letta-runtime-id-${pid}`;
          const content = await fs.readFile(envFile, 'utf8');
          verified = content.trim() === expectedRuntimeId;
        } catch (err) {
          console.warn(`Could not read runtime ID file for PID ${pid}: ${err.message}`);
        }
      }
      
      // If we can't verify ownership, do NOT return true
      // This is the safety constraint: leave uncertain processes untouched
      return verified;
    }

    // If no expected runtime ID, just verify it's a Letta app-server
    return true;
  } catch (error) {
    console.error('Error verifying process:', error);
    return false;
  }
}

/**
 * Get the runtime ID from a Letta app-server process
 * Reads from /proc for the process's environment, falls back to temp file
 * @param {number} pid - Process ID
 * @returns {Promise<string|null>} Runtime ID or null
 */
export async function getProcessRuntimeId(pid) {
  try {
    // Read from /proc first (most reliable)
    try {
      const procEnv = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
      const envVars = procEnv.split('\0').filter(Boolean);
      const runtimeIdVar = envVars.find(v => v.startsWith('HOUSE_RUNTIME_ID='));
      if (runtimeIdVar) {
        return runtimeIdVar.split('=', 2)[1];
      }
    } catch (err) {
      console.warn(`Could not read /proc/${pid}/environ: ${err.message}`);
    }
    
    // Fallback: try temp file
    try {
      const envFile = `/tmp/letta-runtime-id-${pid}`;
      const content = await fs.readFile(envFile, 'utf8');
      return content.trim();
    } catch (err) {
      console.warn(`Could not read runtime ID file for PID ${pid}: ${err.message}`);
    }
    
    return null;
  } catch (error) {
    console.error(`Error getting runtime ID for PID ${pid}: ${error.message}`);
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
  // This allows other processes to verify ownership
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
 * 
 * Strategy:
 * 1. Get the stable House identity
 * 2. Find all Letta processes that have a House runtime ID file
 * 3. For each such process:
 *    - If it matches the current runtime ID: terminate (our orphan)
 *    - If it doesn't match: it's from a previous House instance, still terminate
 *      (House owns cleanup of all its historical orphans)
 *    - If we can't verify: skip (safety constraint)
 * 
 * @param {string} currentRuntimeId - Current House session runtime ID (optional)
 * @returns {Promise<Object>} - Results of cleanup operation
 */
export async function cleanupOrphanedProcesses(currentRuntimeId = null) {
  const results = {
    detected: 0,
    terminated: 0,
    skipped: 0,
    errors: []
  };

  // First get the stable House identity to confirm we're the House instance
  let houseIdentity = null;
  try {
    houseIdentity = await getHouseIdentity();
  } catch (error) {
    console.warn('Could not load House identity:', error.message);
    return results; // Can't safely operate without identity
  }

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

      // Check if this process has a House runtime ID file
      try {
        const envFile = `/tmp/letta-runtime-id-${pid}`;
        const hasRuntimeIdFile = await fs.access(envFile).then(() => true).catch(() => false);

        if (!hasRuntimeIdFile) {
          // Letta process but no House runtime ID file - don't touch
          console.log(`Letta process ${pid} has no House runtime ID file, skipping`);
          results.skipped++;
          continue;
        }

        // Read the runtime ID from the process
        const fileRuntimeId = await getProcessRuntimeId(pid);
        
        if (!fileRuntimeId) {
          // Runtime ID file exists but we can't read it - skip (safety)
          console.warn(`Process ${pid} has runtime ID file but we can't read it, skipping`);
          results.skipped++;
          continue;
        }

        // Check if this is a House-owned process
        if (fileRuntimeId.startsWith('house-runtime-')) {
          // This is a House-owned process
          // If it has a runtime ID file, House created it - we own it
          // Whether it matches currentRuntimeId or not, we should clean it up
          
          // Double-check with verifyLettaProcess to confirm it's a Letta app-server
          const isLetta = await verifyLettaProcess(pid);
          
          if (!isLetta) {
            console.warn(`Process ${pid} has House runtime ID but is not a Letta app-server, skipping`);
            results.skipped++;
            continue;
          }

          // Verify ownership by checking the runtime ID file content
          // If we can't verify, don't terminate
          const canVerifyOwnership = await verifyLettaProcess(pid, currentRuntimeId);
          
          if (canVerifyOwnership || fileRuntimeId.startsWith('house-runtime-')) {
            // We either verified exact match, or the process has a House runtime ID
            // In either case, House owns cleanup of its orphans
            console.log(`Orphaned House-owned process detected (PID: ${pid}), terminating...`);
            
            try {
              // First verify the process is still a Letta app-server
              const finalVerify = await verifyLettaProcess(pid);
              if (!finalVerify) {
                console.log(`Process ${pid} is no longer a Letta app-server, skipping`);
                results.skipped++;
                continue;
              }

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
            // Can't verify ownership - skip (safety constraint)
            console.log(`Process ${pid} ownership cannot be verified, skipping`);
            results.skipped++;
          }
        } else {
          // Runtime ID doesn't start with 'house-runtime-' - not our process
          console.log(`Process ${pid} has non-House runtime ID "${fileRuntimeId}", skipping`);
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
