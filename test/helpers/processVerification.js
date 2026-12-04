/**
 * Process verification helpers for testing
 * Used to verify process ownership and detect orphans
 */

import { exec } from 'child_process';
import fs from 'fs/promises';
import { promisify } from 'util';

const execAsync = promisify(exec);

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
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  const runtimeId = await getProcessRuntimeId(pid);
  
  if (!runtimeId) {
    return false; // No runtime ID file, not House-owned
  }

  if (expectedRuntimeId === null) {
    return true; // Any House-owned process
  }

  return runtimeId === expectedRuntimeId;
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
