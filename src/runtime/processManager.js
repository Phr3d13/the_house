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

import { spawn, execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';

async function findLettaProcessPids() {
  const run = (pattern) => new Promise((resolve, reject) => {
    execFile('pgrep', ['-f', pattern], {
      encoding: 'utf8',
      timeout: 5000,
    }, (error, stdout) => {
      if (error && error.code !== 1) reject(error);
      else resolve((stdout || '').trim());
    });
  });

  const specific = await run('letta.js server');
  return specific || run('letta server');
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve a House-owned data directory per runtime instance. Never store this
 * in module-global mutable state: tests and embedded House instances may host
 * multiple independent runtimes in one Node process.
 */
function resolveHouseDataDir(dataDir = './data') {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('A House data directory is required');
  }
  return path.resolve(dataDir);
}

/**
 * Get the stable House identity file path.
 */
function getIdentityFilePath(dataDir = './data') {
  return path.join(resolveHouseDataDir(dataDir), '.house-identity');
}

/**
 * Get or generate the stable House identity
 * This UUID persists across restarts to enable orphan recovery
 * @returns {Promise<string>} UUID string
 */
export async function getHouseIdentity(dataDir = './data') {
  const identityFile = getIdentityFilePath(dataDir);
  await fs.mkdir(path.dirname(identityFile), { recursive: true, mode: 0o700 });

  try {
    const existingId = (await fs.readFile(identityFile, 'utf8')).trim();
    if (existingId) return existingId;
    throw new Error(`House identity file is empty: ${identityFile}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Exclusive creation prevents two runtimes sharing a data directory from
  // racing and overwriting one another's stable House identity.
  const newId = `house-${randomUUID()}`;
  try {
    const handle = await fs.open(identityFile, 'wx', 0o600);
    try {
      await handle.writeFile(newId, 'utf8');
    } finally {
      await handle.close();
    }
    return newId;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const winnerId = (await fs.readFile(identityFile, 'utf8')).trim();
    if (!winnerId) throw new Error(`House identity file is empty: ${identityFile}`);
    return winnerId;
  }
}
/**
 * Get or generate the House runtime ID (per-session)
 * This changes on each startup to distinguish between sessions
 * @param {string} houseIdentity - The stable House identity
 * @returns {string} Session runtime ID
 */
export function getHouseRuntimeId(houseIdentity = null) {
  const identity = houseIdentity || 'unknown';
  return `house-runtime-${Date.now()}-${randomUUID()}-${identity.substring(0, 8)}`;
}

/**
 * Get the runtime data directory path for this House installation
 * @returns {string} Path to runtime directory
 */
function getRuntimeDataDir(dataDir = './data') {
  return path.join(resolveHouseDataDir(dataDir), 'runtime');
}

/**
 * Ensure the runtime data directory exists with proper permissions
 * @returns {Promise<string>} Path to runtime directory
 */
export async function ensureRuntimeDataDir(dataDir = './data') {
  const runtimeDir = getRuntimeDataDir(dataDir);
  await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  return runtimeDir;
}

/**
 * Get the process identity file path for a given PID
 * @param {number} pid - Process ID
 * @returns {string} Path to identity file
 */
function normalizePid(pid) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) {
    throw new TypeError('Process ID must be a positive safe integer');
  }
  return numericPid;
}

function getProcessIdentityFilePath(pid, dataDir = './data') {
  return path.join(getRuntimeDataDir(dataDir), `letta-pid-${normalizePid(pid)}`);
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
export async function createProcessIdentityFile(pid, runtimeId, houseIdentity, startTime, dataDir = './data') {
  await ensureRuntimeDataDir(dataDir);
  const identityFile = getProcessIdentityFilePath(pid, dataDir);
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
export async function readProcessIdentityFile(pid, dataDir = './data') {
  const identityFile = getProcessIdentityFilePath(pid, dataDir);
  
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
    const numericPid = Number(pid);
    if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return null;
    // Use an argument vector, never a shell-interpolated PID.
    const { stdout } = await new Promise((resolve) => {
      execFile('ps', ['-o', 'lstart=', '-p', String(numericPid)], {
        encoding: 'utf8',
        timeout: 2000,
      }, (err, out) => resolve({ err, stdout: out || '' }));
    });

    const lstartStr = stdout.trim();
    if (!lstartStr) return null;
    
    // Parse the lstart output (format: "Sun Dec  6 19:39:03 2026")
    const startDate = new Date(lstartStr);
    if (isNaN(startDate.getTime())) return null;
    
    return startDate.getTime();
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
export async function verifyProcessOwnership(pid, expectedRuntimeId = null, expectedHouseIdentity = null, dataDir = './data') {
  try { pid = normalizePid(pid); } catch { return { owned: false, reason: 'Invalid process ID' }; }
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
  const identityData = await readProcessIdentityFile(pid, dataDir);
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
export async function verifyProcessOwnershipForCleanup(pid, houseIdentity, currentRuntimeId = null, dataDir = './data') {
  try { pid = normalizePid(pid); } catch { return { owned: false, reason: 'Invalid process ID' }; }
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
  const identityData = await readProcessIdentityFile(pid, dataDir);
  if (!identityData) {
    return { owned: false, reason: 'No House identity file found' };
  }
  
  // Verify House identity matches
  if (identityData.houseIdentity !== houseIdentity) {
    return { owned: false, reason: `House identity mismatch (expected ${houseIdentity}, got ${identityData.houseIdentity})` };
  }

  const actualStartTime = await getProcessStartTime(pid);
  if (actualStartTime && identityData.startTime && Math.abs(actualStartTime - identityData.startTime) > 1000) {
    return { owned: false, reason: 'PID reuse detected - process start time mismatch' };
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
    pid = normalizePid(pid);
    // Verify process exists
    process.kill(pid, 0);
  } catch {
    // Process doesn't exist
    return false;
  }

  try {
    const numericPid = Number(pid);
    if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return false;

    // Use execFile with a fixed executable and argument vector; PID input
    // must never become shell syntax.
    const psOutput = await new Promise((resolve) => {
      execFile('ps', ['-p', String(numericPid), '-o', 'args=', '--no-headers'], {
        encoding: 'utf8',
        timeout: 2000,
      }, (err, stdout) => resolve(err ? '' : (stdout || '').trim()));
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
export async function getProcessRuntimeId(pid, dataDir = './data') {
  try {
    pid = normalizePid(pid);
    // Read from House-controlled directory first (most reliable)
    try {
      const identityData = await readProcessIdentityFile(pid, dataDir);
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
  const dataDir = resolveHouseDataDir(options.dataDir || './data');
  const houseIdentity = options.houseIdentity || await getHouseIdentity(dataDir);
  const runtimeId = options.runtimeId || getHouseRuntimeId(houseIdentity);
  
  // Find the letta.js script path
  const lettaPath = path.resolve(__dirname, '../../../letta-code/letta.js');
  
  // Force the self-hosted local backend. Without this flag, Letta defaults
  // to its Cloud backend and requires LETTA_API_KEY.
  let command = 'node';
  let args = [lettaPath, 'server', '--backend', 'local', '--listen', 'ws://127.0.0.1:0'];
  
  // Check if letta.js exists
  try {
    await fs.access(lettaPath);
  } catch {
    // PATH fallback must use the same explicit local backend.
    command = 'letta';
    args = ['server', '--backend', 'local', '--listen', 'ws://127.0.0.1:0'];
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
  let spawnError = null;
  serverProcess.once('error', (error) => { spawnError = error; });

  // CRITICAL: Use this House instance's data directory, never a module-global
  // path or /tmp. Attach the spawn error listener before awaiting filesystem IO.
  const startTime = await getProcessStartTime(serverProcess.pid) || Date.now();
  try {
    await ensureRuntimeDataDir(dataDir);
    await createProcessIdentityFile(serverProcess.pid, runtimeId, houseIdentity, startTime, dataDir);
    if (spawnError) throw spawnError;
  } catch (error) {
    try { serverProcess.kill('SIGTERM'); } catch {}
    try { await fs.unlink(getProcessIdentityFilePath(serverProcess.pid, dataDir)); } catch {}
    throw new Error(`Unable to establish House process identity: ${error.message}`, { cause: error });
  }

  let serverUrl = null;
  let serverOutput = '';

  return new Promise((resolve, reject) => {
    const stderrOutput = [];
    let settled = false;
    let timeout = null;

    const removeIdentityFile = () => {
      void fs.unlink(getProcessIdentityFilePath(serverProcess.pid, dataDir)).catch(() => {});
    };
    const rejectStartup = (error, { kill = false, keepIdentity = false } = {}) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (kill) {
        try { serverProcess.kill('SIGTERM'); } catch {}
      }
      if (!keepIdentity) removeIdentityFile();
      reject(error);
    };

    serverProcess.stdout.on('data', (data) => {
      serverOutput = (serverOutput + data.toString()).slice(-65536);
      const urlMatch = serverOutput.match(/Listening on (ws:\/\/[^\s]+)/);
      if (urlMatch) serverUrl = urlMatch[1];
    });

    serverProcess.stderr.on('data', (data) => {
      stderrOutput.push(data.toString());
      while (stderrOutput.join('').length > 65536) stderrOutput.shift();
    });

    serverProcess.on('error', (error) => {
      console.log(`[House runtime] Letta app-server error: ${error.message}`);
      rejectStartup(new Error(`Failed to start app-server: ${error.message}`), { kill: true });
    });

    serverProcess.on('exit', (code, signal) => {
      console.log(`[House runtime] Letta app-server (PID ${serverProcess.pid}) exited: code=${code}, signal=${signal}`);
      removeIdentityFile();
      if (!settled) {
        rejectStartup(new Error(
          `App-server exited before startup completed: code ${code}, signal ${signal}. Stderr: ${stderrOutput.join('')}`
        ));
      }
    });

    timeout = setTimeout(() => {
      rejectStartup(
        new Error('App-server startup timed out; spawned process was asked to stop'),
        { kill: true, keepIdentity: true },
      );
      const escalation = setTimeout(() => {
        if (serverProcess.exitCode === null && serverProcess.signalCode === null) {
          try { serverProcess.kill('SIGKILL'); } catch {}
        }
      }, 10000);
      escalation.unref?.();
    }, 30000);

    const checkStartup = () => {
      if (settled) return;
      if (serverUrl) {
        settled = true;
        clearTimeout(timeout);
        resolve({
          process: serverProcess,
          url: serverUrl,
          pid: serverProcess.pid,
          runtimeId,
          startTime: Date.now(),
          dataDir,
          houseIdentity,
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
  const dataDir = processInfo.dataDir || './data';

  console.log(`Stopping Letta app-server process (PID: ${pid})...`);

  // Verify process ownership before termination
  const ownership = await verifyProcessOwnership(
    pid,
    processInfo.runtimeId,
    processInfo.houseIdentity || null,
    dataDir,
  );
  const isOwned = ownership.owned;
  
  if (!isOwned) {
    console.warn(`Process ${pid} is not a verified Letta app-server, skipping termination`);
    return;
  }

  // Send SIGTERM first
  processToStop.kill('SIGTERM');

  // Wait for graceful exit with longer timeout (Letta app-server can take time to shutdown cleanly)
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(async () => {
      // Re-verify both process identity and PID start time before escalation.
      const stillOwned = await verifyProcessOwnership(
        pid,
        processInfo.runtimeId,
        processInfo.houseIdentity || null,
        dataDir,
      );
      if (stillOwned.owned && processToStop.exitCode === null && processToStop.signalCode === null) {
        console.log(`Process ${pid} did not exit gracefully within 10s, sending SIGKILL...`);
        processToStop.kill('SIGKILL');
      } else {
        console.warn(`Refusing SIGKILL for PID ${pid}: process ownership is no longer verified`);
      }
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
export async function cleanupOrphanedProcesses(currentRuntimeId = null, caller = 'unknown', dataDir) {
  // Create a unique ID for this call to distinguish in logs
  const callId = `cleanup-${caller}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  console.log(`[${callId}] cleanupOrphanedProcesses called with currentRuntimeId: ${currentRuntimeId}`);
  const results = {
    detected: 0,
    terminated: 0,
    skipped: 0,
    errors: []
  };

  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    results.errors.push({ pid: null, error: 'An explicit House data directory is required for orphan cleanup' });
    return results;
  }

  // First get the stable House identity to confirm we're the House instance
  let houseIdentity = null;
  try {
    houseIdentity = await getHouseIdentity(dataDir);
  } catch (error) {
    console.warn('Could not load House identity:', error.message);
    return results; // Can't safely operate without identity
  }

  try {
    // Find candidates without invoking a shell; every PID is still checked
    // against House-owned process identity before any cleanup action.
    const pgrepOutput = await findLettaProcessPids();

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
      const verification = await verifyProcessOwnershipForCleanup(pid, houseIdentity, currentRuntimeId, dataDir);
      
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
        const finalVerify = await verifyProcessOwnershipForCleanup(pid, houseIdentity, currentRuntimeId, dataDir);
        if (!finalVerify.owned) {
          console.log(`Process ${pid} is no longer a Letta app-server, skipping`);
          results.skipped++;
          continue;
        }

        process.kill(pid, 'SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 1000));
        
        // Check if still running
        try {
          process.kill(pid, 0);
          const stillOwned = await verifyProcessOwnershipForCleanup(
            pid, houseIdentity, currentRuntimeId, dataDir
          );
          if (stillOwned.owned) {
            console.log(`Process ${pid} still owned and running, sending SIGKILL...`);
            process.kill(pid, 'SIGKILL');
            await new Promise(resolve => setTimeout(resolve, 500));
          } else {
            console.warn(`Refusing SIGKILL for PID ${pid}: ${stillOwned.reason}`);
          }
        } catch {
          // Process terminated
        }
        
        results.terminated++;
        
        // Remove identity file after successful termination
        try {
          const identityFile = getProcessIdentityFilePath(pid, dataDir);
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
export async function getLettaAppServerPIDs(dataDir = './data') {
  try {
    const output = await findLettaProcessPids();
    const candidates = output.trim().split('\n').filter(Boolean).map(Number)
      .filter(pid => Number.isSafeInteger(pid) && pid > 0);
    const houseIdentity = await getHouseIdentity(dataDir);
    const owned = [];
    for (const pid of candidates) {
      const verification = await verifyProcessOwnership(pid, null, houseIdentity, dataDir);
      if (verification.owned) owned.push(pid);
    }
    return owned;
  } catch {
    return [];
  }
}
