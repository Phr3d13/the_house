/**
 * Process verification helpers for testing
 * Used to verify process ownership and detect orphans
 * 
 * IMPORTANT: These helpers use the processManager.js ownership verification
 * to ensure safe process termination. NEVER kill processes without verification.
 */

import { exec } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { setHouseDataDir, readProcessIdentityFile, verifyProcessOwnershipForCleanup, getHouseIdentity, getHouseRuntimeId, getProcessStartTime } from '../../src/runtime/processManager.js';

const execAsync = promisify(exec);

// Set House data directory for process verification to work
setHouseDataDir('./data');

/**
 * Check if a process is a Letta app-server
 * @param {number} pid - Process ID
 * @returns {Promise<boolean>}
 */
export async function isLettaAppServer(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false; // Process doesn't exist
  }

  try {
    const { stdout } = await execAsync(`ps -p ${pid} -o args= --no-headers 2>/dev/null`, {
      timeout: 2000
    });
    
    const cmd = stdout.trim();
    return cmd.includes('letta.js') || cmd.includes('letta server');
  } catch {
    return false;
  }
}

/**
 * Get all Letta app-server PIDs
 * @returns {Promise<number[]>}
 */
export async function getLettaAppServerPIDs() {
  try {
    const { stdout } = await execAsync('pgrep -f "letta.js server" || pgrep -f "letta server" 2>/dev/null', {
      timeout: 5000
    });
    
    return stdout.trim().split('\n').filter(Boolean).map(Number).filter(p => !isNaN(p));
  } catch {
    return [];
  }
}

/**
 * Get runtime ID for a process
 * @param {number} pid - Process ID
 * @returns {Promise<string|null>}
 */
export async function getProcessRuntimeId(pid, dataDir = './data') {
  try {
    // First try House identity file (most reliable)
    try {
      const identityData = await readProcessIdentityFile(pid, dataDir);
      if (identityData && identityData.runtimeId) {
        return identityData.runtimeId;
      }
    } catch (err) {
      // Fall through to temp file
    }
    
    // Fallback to temp file
    const envFile = `/tmp/letta-runtime-id-${pid}`;
    const content = await fs.readFile(envFile, 'utf8');
    return content.trim();
  } catch {
    return null;
  }
}

/**
 * Check if a process is owned by the House runtime
 * @param {number} pid - Process ID
 * @param {string|null} expectedRuntimeId - Expected runtime ID (null to check any House-owned)
 * @returns {Promise<boolean>}
 */
export async function isHouseOwnedProcess(pid, expectedRuntimeId = null, dataDir = './data') {
  console.log(`isHouseOwnedProcess(${pid}): checking...`);
  try {
    process.kill(pid, 0);
  } catch {
    console.log(`isHouseOwnedProcess(${pid}): Process does not exist`);
    return false;
  }

  if (!(await isLettaAppServer(pid))) {
    console.log(`isHouseOwnedProcess(${pid}): not a Letta app-server`);
    return false;
  }

  const identityData = await readProcessIdentityFile(pid, dataDir);
  if (!identityData?.runtimeId || !identityData?.houseIdentity || !identityData?.startTime) {
    console.log(`isHouseOwnedProcess(${pid}): incomplete House process identity`);
    return false;
  }

  let expectedHouseIdentity;
  try {
    expectedHouseIdentity = (await fs.readFile(path.join(dataDir, '.house-identity'), 'utf8')).trim();
  } catch {
    console.log(`isHouseOwnedProcess(${pid}): House identity file is unavailable`);
    return false;
  }
  if (!expectedHouseIdentity || identityData.houseIdentity !== expectedHouseIdentity) {
    console.log(`isHouseOwnedProcess(${pid}): House identity mismatch`);
    return false;
  }

  const actualStartTime = await getProcessStartTime(pid);
  if (!actualStartTime || Math.abs(actualStartTime - identityData.startTime) > 1000) {
    console.log(`isHouseOwnedProcess(${pid}): process start-time mismatch`);
    return false;
  }

  if (expectedRuntimeId !== null && identityData.runtimeId !== expectedRuntimeId) {
    console.log(`isHouseOwnedProcess(${pid}): runtime identity mismatch`);
    return false;
  }

  console.log(`isHouseOwnedProcess(${pid}): verified House-owned Letta process`);
  return true;
}

/**
 * Terminate a process safely
 * @param {number} pid - Process ID
 * @param {number} timeout - Timeout in ms before SIGKILL
 * @returns {Promise<boolean>} - True if process was terminated
 */
/**
 * PID-only termination is intentionally disabled in test helpers.
 * Tests must signal only a ChildProcess handle they created and retained.
 */
export async function terminateProcess(pid) {
  console.warn(`Refusing PID-only termination for ${pid}; use the retained ChildProcess handle owned by the test.`);
  return false;
}
/**
 * Get process info
 * @param {number} pid - Process ID
 * @returns {Promise<Object>}
 */
export async function getProcessInfo(pid) {
  try {
    const { stdout } = await execAsync(`ps -p ${pid} -o pid,ppid,user,etime,stat,args --no-headers 2>/dev/null`, {
      timeout: 2000
    });
    
    const parts = stdout.trim().split(/\s+/);
    
    // Extract command line (everything after the 6th field)
    const cmdIndex = 6;
    const cmdParts = stdout.trim().split(/\s+/);
    const cmd = cmdParts.slice(cmdIndex).join(' ');
    
    return {
      pid: parseInt(parts[0], 10),
      ppid: parseInt(parts[1], 10),
      user: parts[2],
      elapsed: parts[3],
      state: parts[4],
      command: cmd
    };
  } catch {
    return null;
  }
}

/**
 * Cleanup stale processes from previous test runs
 * 
 * SAFE VERSION: Only terminates processes that:
 * 1. Are House-owned (have valid House identity file)
 * 2. Match current House runtime ID (orphan from our session)
 * 3. Pass 3-level ownership verification
 * 
 * Does NOT terminate:
 * - Processes from parallel House instances (different runtime ID)
 * - Processes without House identity verification
 * - Non-House processes
 * 
 * @param {string|null} currentRuntimeId - Current runtime ID to preserve (null = try to get from House data dir)
 * @returns {Promise<number>} Number of processes terminated
 */
/**
 * Legacy diagnostic helper. It deliberately does not terminate processes.
 * Process discovery and identity checks are diagnostic only; only a runtime's
 * retained ChildProcess handle may be used for lifecycle operations.
 *
 * @returns {Promise<number>} Always 0: no process was terminated.
 */
export async function cleanupStaleProcesses(currentRuntimeId = null) {
  let houseIdentity;
  try {
    houseIdentity = await getHouseIdentity();
  } catch (error) {
    console.log(`cleanupStaleProcesses: cannot inspect House identity: ${error.message}`);
    return 0;
  }

  const pids = await getLettaAppServerPIDs();
  console.log(`cleanupStaleProcesses: diagnostic-only scan found ${pids.length} Letta candidate(s); no processes will be signaled.`);

  for (const pid of pids) {
    const verification = await verifyProcessOwnershipForCleanup(
      pid,
      houseIdentity,
      currentRuntimeId,
    );
    console.log(`cleanupStaleProcesses: PID ${pid}: ${verification.reason}`);
  }

  return 0;
}
/**
 * Check if a port is free (safe alternative to killProcessOnPort)
 * @param {number} port - Port number
 * @returns {Promise<boolean>} True if port is free
 */
export async function isPortFree(port) {
  try {
    const { exec } = await import('child_process');
    const stdout = await new Promise((resolve, reject) => {
      exec(`lsof -ti:${port} 2>/dev/null`, (err, stdout) => {
        resolve(stdout || ''); // Return empty string if no output
      });
    });
    return !stdout.trim();
  } catch (e) {
    return true; // Assume free on error
  }
}

/**
 * Wait for a port to be free
 * @param {number} port - Port number
 * @param {number} timeout - Timeout in ms
 * @returns {Promise<boolean>} True if port became free, false if timeout
 */
export async function waitForPortFree(port, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await isPortFree(port)) {
      return true;
    }
    await new Promise(resolve => setTimeoutSync(100));
  }
  return false;
}
