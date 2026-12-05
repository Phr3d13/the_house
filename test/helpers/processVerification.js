/**
 * Process verification helpers for testing
 * Used to verify process ownership and detect orphans
 */

import { exec } from 'child_process';
import fs from 'fs/promises';
import { promisify } from 'util';
import { setHouseDataDir, readProcessIdentityFile } from '../../src/runtime/processManager.js';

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
export async function getProcessRuntimeId(pid) {
  try {
    // First try House identity file (most reliable)
    try {
      const identityData = await readProcessIdentityFile(pid);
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
export async function isHouseOwnedProcess(pid, expectedRuntimeId = null) {
  console.log(`isHouseOwnedProcess(${pid}): checking...`);
  try {
    process.kill(pid, 0);
  } catch {
    console.log(`isHouseOwnedProcess(${pid}): Process does not exist`);
    return false;
  }

  const runtimeId = await getProcessRuntimeId(pid);
  
  if (!runtimeId) {
    console.log(`isHouseOwnedProcess(${pid}): No runtime ID file, not House-owned`);
    return false; // No runtime ID file, not House-owned
  }

  console.log(`isHouseOwnedProcess(${pid}): runtimeId=${runtimeId}, expected=${expectedRuntimeId}`);

  if (expectedRuntimeId === null) {
    console.log(`isHouseOwnedProcess(${pid}): returning true (any House-owned)`);
    return true; // Any House-owned process
  }

  const match = runtimeId === expectedRuntimeId;
  console.log(`isHouseOwnedProcess(${pid}): runtimeId=${runtimeId}, expected=${expectedRuntimeId}, match=${match}`);
  return match;
}

/**
 * Terminate a process safely
 * @param {number} pid - Process ID
 * @param {number} timeout - Timeout in ms before SIGKILL
 * @returns {Promise<boolean>} - True if process was terminated
 */
export async function terminateProcess(pid, timeout = 5000) {
  try {
    process.kill(pid, 'SIGTERM');
    
    // Wait for process to exit
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise(resolve => setTimeout(resolve, 100));
      } catch {
        return true; // Process exited
      }
    }
    
    // Force kill
    process.kill(pid, 'SIGKILL');
    await new Promise(resolve => setTimeout(resolve, 500));
    
    try {
      process.kill(pid, 0);
      return false; // Process still running
    } catch {
      return true; // Process terminated
    }
  } catch {
    return false;
  }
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
 * Kills any Letta app-server processes
 * @param {string|null} currentRuntimeId - Current runtime ID to preserve (null to terminate all)
 * @returns {Promise<number>} Number of processes terminated
 */
export async function cleanupStaleProcesses(currentRuntimeId = null) {
  const pids = await getLettaAppServerPIDs();
  let terminated = 0;
  
  for (const pid of pids) {
    try {
      const runtimeId = await getProcessRuntimeId(pid);
      // Terminate if no runtime ID or if it's different from current
      if (!runtimeId || !currentRuntimeId || runtimeId !== currentRuntimeId) {
        console.log(`Terminating stale Letta process ${pid} (runtimeId: ${runtimeId || 'none'})`);
        const success = await terminateProcess(pid, 2000);
        if (success) terminated++;
      }
    } catch (e) {
      console.log(`Error checking process ${pid}:`, e.message);
    }
  }
  
  // Also check for any process on common test ports and kill it
  const testPorts = [9002, 9003, 9004, 9005, 9006, 9007];
  for (const port of testPorts) {
    try {
      const { exec } = await import('child_process');
      const { stdout } = await new Promise((resolve, reject) => {
        exec(`lsof -ti:${port} 2>/dev/null`, (err, stdout) => {
          resolve(stdout || ''); // Return empty string if no output
        });
      });
      
      if (stdout.trim()) {
        const portPids = stdout.trim().split('\n').filter(Boolean);
        for (const p of portPids) {
          console.log(`Killing process ${p} on test port ${port}`);
          try {
            process.kill(parseInt(p, 10), 'SIGKILL');
            terminated++;
          } catch (e) {
            // Process might have already exited
          }
        }
      }
    } catch (e) {
      // Ignore errors for port cleanup
    }
  }
  
  if (terminated > 0) {
    console.log(`Terminated ${terminated} stale Letta process(es)`);
  }
  
  return terminated;
}

/**
 * Kill any process on a given port
 * @param {number} port - Port number
 * @returns {Promise<void>}
 */
export async function killProcessOnPort(port) {
  try {
    const { exec } = await import('child_process');
    const { stdout } = await new Promise((resolve, reject) => {
      exec(`lsof -ti:${port} 2>/dev/null`, (err, stdout) => {
        resolve(stdout || ''); // Return empty string if no output
      });
    });
    
    if (stdout.trim()) {
      const pids = stdout.trim().split('\n').filter(Boolean);
      for (const pid of pids) {
        try {
          process.kill(parseInt(pid, 10), 'SIGKILL');
        } catch (e) {
          // Process might have already exited
        }
      }
    }
  } catch (e) {
    // Ignore errors
  }
}

/**
 * Check if a port is free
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
