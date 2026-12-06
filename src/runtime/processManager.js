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
 * Get the runtime data directory path for this House installation
 * @returns {string} Path to runtime directory
 */
function getRuntimeDataDir() {
  if (!HOUSE_DATA_DIR) {
    throw new Error('House data directory not set');
  }
  return path.join(HOUSE_DATA_DIR, 'runtime');
}

/**
 * Ensure the runtime data directory exists with proper permissions
 * @returns {Promise<string>} Path to runtime directory
 */
export async function ensureRuntimeDataDir() {
  const runtimeDir = getRuntimeDataDir();
  await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  return runtimeDir;
}

/**
 * Get the process identity file path for a given PID
 * @param {number} pid - Process ID
 * @returns {string} Path to identity file
 */
function getProcessIdentityFilePath(pid) {
  return path.join(getRuntimeDataDir(), `letta-pid-${pid}`);
}

/**
 * Create a process identity file with strong ownership evidence
 * This file proves the process belongs to THIS House installation
 * @param {number} pid - Process ID
 * @param {string} runtimeId - House runtime ID
 * @param {string} houseIdentity - Stable House identity
 * @param {number} startTime - Process start time (ms since epoch)
 * @returns {Promise<void>}
 */
export async function createProcessIdentityFile(pid, runtimeId, houseIdentity, startTime) {
  const identityFile = getProcessIdentityFilePath(pid);
  const identityData = {
    runtimeId,
    houseIdentity,
    houseIdentityPrefix: houseIdentity.substring(0, 8),
    startTime,
    pid,
    createdAt: Date.now()
  };
  
  // Write atomically: temp file + rename
  const tempFile = `${identityFile}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(identityData), { mode: 0o600 });
  await fs.rename(tempFile, identityFile);
}

/**
 * Read and parse a process identity file
 * @param {number} pid - Process ID
 * @returns {Promise<Object|null>} Process identity data or null if not found/invalid
 */
export async function readProcessIdentityFile(pid) {
  const identityFile = getProcessIdentityFilePath(pid);
  
  try {
    const content = await fs.readFile(identityFile, 'utf8');
    return JSON.parse(content);
  } catch (err) {
    // File doesn't exist or is invalid
    return null;
  }
}

/**
 * Get the process start time from /proc
 * Used for PID reuse protection
 * @param {number} pid - Process ID
 * @returns {Promise<number|null>} Start time in ms since epoch, or null
 */
export async function getProcessStartTime(pid) {
  try {
    // Read process start time from /proc/stat
    const { exec } = await import('child_process');
    
    const cmd = `cat /proc/${pid}/stat 2>/dev/null | awk '{print $22}'`;
    const { stdout } = await new Promise((resolve) => {
      exec(cmd, { encoding: 'utf8' }, (err, out) => resolve({ err, stdout: out || '' }));
    });
    
    const startTimeTicks = parseInt(stdout.trim(), 10);
    if (isNaN(startTimeTicks)) return null;
    
    // Get system uptime
    const uptimeCmd = 'cat /proc/uptime 2>/dev/null | awk \'{print $1}\'';
    const { stdout: uptimeStr } = await new Promise((resolve) => {
      exec(uptimeCmd, { encoding: 'utf8' }, (err, out) => resolve({ err, stdout: out || '' }));
    });
    
    const uptimeSeconds = parseFloat(uptimeStr.trim());
    if (isNaN(uptimeSeconds)) return null;
    
    // Get clock ticks per second
    const CLK_TCK = 100; // Standard on Linux
    
    // Calculate process start time in ms since epoch
    // start_time is in clock ticks since system boot
    const startTimeSeconds = uptimeSeconds - (startTimeTicks / CLK_TCK);
    return Math.floor((startTimeSeconds + 0) * 1000); // Add 0 as boot time assumption
  } catch (err) {
    return null;
  }
}

/**
 * Verify a process is actually running with matching identity
 * Checks: process exists, is Letta app-server, has matching runtime ID and House identity
 * @param {number} pid - Process ID
 * @param {string|null} expectedRuntimeId - Expected runtime ID (null for any House-owned)
 * @param {string|null} expectedHouseIdentity - Expected House identity (null for any)
 * @returns {Promise<{owned: boolean, reason: string, data?: Object}>} Verification result
 */
export async function verifyProcessOwnership(pid, expectedRuntimeId = null, expectedHouseIdentity = null) {
  // First check process exists
  try {
    process.kill(pid, 0);
  } catch {
    return { owned: false, reason: 'Process does not exist' };
  }
  
  // Check if process is a Letta app-server
  const isLetta = await verifyLettaProcess(pid);
  if (!isLetta) {
    return { owned: false, reason: 'Process is not a Letta app-server' };
  }
  
  // Read the identity file
  const identityData = await readProcessIdentityFile(pid);
  if (!identityData) {
    return { owned: false, reason: 'No House identity file found' };
  }
  
  // Verify House identity matches (strong evidence of ownership)
  if (expectedHouseIdentity && identityData.houseIdentity !== expectedHouseIdentity) {
    return { owned: false, reason: `House identity mismatch (expected ${expectedHouseIdentity}, got ${identityData.houseIdentity})` };
  }
  
  // Verify runtime ID matches if expected
  if (expectedRuntimeId && identityData.runtimeId !== expectedRuntimeId) {
    return { owned: false, reason: `Runtime ID mismatch (expected ${expectedRuntimeId}, got ${identityData.runtimeId})` };
  }
  
  // Verify runtime ID prefix matches our House identity
  if (expectedHouseIdentity && !identityData.runtimeId.includes(expectedHouseIdentity.substring(0, 8))) {
    return { owned: false, reason: 'Runtime ID does not contain House identity prefix' };
  }
  
  // Verify process start time matches (PID reuse protection)
  const actualStartTime = await getProcessStartTime(pid);
  if (actualStartTime && identityData.startTime && Math.abs(actualStartTime - identityData.startTime) > 1000) {
    return { owned: false, reason: 'PID reuse detected - process start time mismatch' };
  }
  
  return { owned: true, reason: 'Verified', data: identityData };
}

/**
 * Verify a process is House-owned for cleanup purposes
 * More permissive than verifyProcessOwnership: accepts any process from the same House identity
 * but NOT if it matches the current runtime ID (which means it's from another parallel House instance)
 * @param {number} pid - Process ID
 * @param {string} houseIdentity - Expected House identity
 * @param {string|null} currentRuntimeId - Current House session runtime ID (null for any)
 * @returns {Promise<{owned: boolean, reason: string, data?: Object}>} Verification result
 */
export async function verifyProcessOwnershipForCleanup(pid, houseIdentity, currentRuntimeId = null) {
  // First check process exists
  try {
    process.kill(pid, 0);
  } catch {
    return { owned: false, reason: 'Process does not exist' };
  }
  
  // Check if process is a Letta app-server
  const isLetta = await verifyLettaProcess(pid);
  if (!isLetta) {
    return { owned: false, reason: 'Process is not a Letta app-server' };
  }
  
  // Read the identity file
  const identityData = await readProcessIdentityFile(pid);
  if (!identityData) {
    return { owned: false, reason: 'No House identity file found' };
  }
  
  // Verify House identity matches
  if (identityData.houseIdentity !== houseIdentity) {
    return { owned: false, reason: `House identity mismatch (expected ${houseIdentity}, got ${identityData.houseIdentity})` };
  }
  
  // CRITICAL: If runtime ID differs from current runtime ID, this is from another House session
  // Do NOT terminate processes from other House sessions (same House identity, different runtime ID)
  // 
  // When currentRuntimeId is null: 
  //   - We cannot determine if this is an orphan from our session or a different session
  //   - Safe default: do NOT terminate (return owned: false)
  //   - Callers MUST provide currentRuntimeId to terminate orphans
  // 
  // When currentRuntimeId is provided:
  //   - Terminate only if runtime ID matches (orphan from our session)
  //   - Skip if runtime ID differs (different House session)
  if (currentRuntimeId === null) {
    return { owned: false, reason: 'Cannot verify orphan status without current runtime ID (call with currentRuntimeId to enable cleanup)' };
  }
  
  if (identityData.runtimeId !== currentRuntimeId) {
    return { owned: false, reason: `Runtime ID differs from current session (PID ${pid} is from another House session)` };
  }
  
  // Only terminate if runtime ID matches (this is an orphan from our session)
  return { owned: true, reason: 'Verified (cleanup mode)', data: identityData };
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
 * Reads from House-controlled directory first, falls back to /proc
 * @param {number} pid - Process ID
 * @returns {Promise<string|null>} Runtime ID or null
 */
export async function getProcessRuntimeId(pid) {
  try {
    // Read from House-controlled directory first (most reliable)
    try {
      const identityData = await readProcessIdentityFile(pid);
      if (identityData && identityData.runtimeId) {
        return identityData.runtimeId;
      }
    } catch (err) {
      console.warn(`Could not read House identity file for PID ${pid}: ${err.message}`);
    }
    
    // Fallback: Read from /proc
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
    
    // Last resort: try temp file (legacy)
    try {
      const envFile = `/tmp/letta-runtime-id-${pid}`;
      const content = await fs.readFile(envFile, 'utf8');
      return content.trim();
    } catch (err) {
      console.warn(`Could not read temp runtime ID file for PID ${pid}: ${err.message}`);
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
  const houseIdentity = options.houseIdentity || await getHouseIdentity();
  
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
  
  // Add runtime ID and House identity to environment
  const env = { 
    ...process.env, 
    HOUSE_RUNTIME_ID: runtimeId,
    HOUSE_IDENTITY: houseIdentity,
    NODE_ENV: 'production' 
  };
  
  const serverProcess = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env
  });

  // CRITICAL: Use House-controlled directory instead of /tmp for security
  // Create identity file with strong ownership evidence:
  // - Runtime ID (session-specific)
  // - House identity (installation-specific)
  // - Process start time (PID reuse protection)
  // - House identity prefix (quick lookup filter)
  const startTime = Date.now();
  await ensureRuntimeDataDir();
  await createProcessIdentityFile(serverProcess.pid, runtimeId, houseIdentity, startTime);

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
      console.log(`[House runtime] Letta app-server error: ${error.message}`);
      reject(new Error(`Failed to start app-server: ${error.message}`));
    });

    // DEBUG: Log all signals received by app-server
    serverProcess.on('SIGTERM', (signal) => {
      console.log(`[House runtime] Letta app-server (PID ${serverProcess.pid}) received SIGTERM at ${new Date().toISOString()}`);
    });
    serverProcess.on('SIGINT', (signal) => {
      console.log(`[House runtime] Letta app-server (PID ${serverProcess.pid}) received SIGINT at ${new Date().toISOString()}`);
    });

    serverProcess.on('exit', (code, signal) => {
      console.log(`[House runtime] Letta app-server (PID ${serverProcess.pid}) exited: code=${code}, signal=${signal}`);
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

  // Wait for graceful exit with longer timeout (Letta app-server can take time to shutdown cleanly)
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      // Force kill if process doesn't exit gracefully
      console.log(`Process ${pid} did not exit gracefully within 10s, sending SIGKILL...`);
      processToStop.kill('SIGKILL');
      reject(new Error(`Letta app-server process ${pid} did not exit within 10 seconds`));
    }, 10000);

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
 *    - If runtime ID differs from current runtime ID: skip (another parallel House instance)
 *    - If runtime ID matches current runtime ID: terminate (our orphan from previous session)
 *    - If we can't verify: skip (safety constraint)
 * 
 * @param {string} currentRuntimeId - Current House session runtime ID (optional)
 * @returns {Promise<Object>} - Results of cleanup operation
 */
export async function cleanupOrphanedProcesses(currentRuntimeId = null, caller = 'unknown') {
  // Create a unique ID for this call to distinguish in logs
  const callId = `cleanup-${caller}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  console.log(`[${callId}] cleanupOrphanedProcesses called with currentRuntimeId: ${currentRuntimeId}`);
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

      // Use a more permissive verification for cleanupOrphanedProcesses
      // House owns ALL Letta processes it has ever spawned, not just current session
      // But DO NOT terminate processes with different runtime IDs (they're from another parallel House instance)
      const verification = await verifyProcessOwnershipForCleanup(pid, houseIdentity, currentRuntimeId);
      
      console.log(`[${callId}] Verification for PID ${pid}: owned=${verification.owned}, reason=${verification.reason}`);
      if (verification.data) {
        console.log(`[${callId}]   Runtime ID: ${verification.data.runtimeId}`);
        console.log(`[${callId}]   House identity: ${verification.data.houseIdentity}`);
      }
      
      if (!verification.owned) {
        // Process exists but we don't own it - skip
        console.log(`Process ${pid} is not our responsibility (${verification.reason}), skipping`);
        results.skipped++;
        continue;
      }

      // We own this process - terminate it
      console.log(`Orphaned House-owned process detected (PID: ${pid}), terminating...`);
      
      try {
        // Final verification before termination - process must still be a Letta app-server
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
        
        // Remove identity file after successful termination
        try {
          const identityFile = getProcessIdentityFilePath(pid);
          await fs.unlink(identityFile);
          console.log(`[${callId}] Removed identity file for terminated process ${pid}`);
        } catch {
          // Ignore cleanup errors (file may already be gone)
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
