import { appendFile, chmod, mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import os from 'node:os';
import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

const intervalMs = workerData.intervalMs;
const stallThresholdMs = workerData.stallThresholdMs;
const logPath = workerData.logPath;
const parentPid = workerData.parentPid;
let sequence = 0;
let outstanding = null;
let lastTickAt = performance.now();
let stopped = false;
let logReady = false;
let writeTail = Promise.resolve();

async function ensureLogFile() {
  if (logReady) return;
  await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
  const handle = await open(logPath, 'a', 0o600);
  try {
    if (process.platform !== 'win32') await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
  logReady = true;
}

async function readOptional(path) {
  try {
    const { readFile } = await import('node:fs/promises');
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function parsePressure(content) {
  if (typeof content !== 'string') return null;
  const result = {};
  for (const line of content.trim().split('\n')) {
    const [kind, ...parts] = line.trim().split(/\s+/);
    if (!kind) continue;
    const values = {};
    for (const part of parts) {
      const [key, value] = part.split('=');
      if (key && value !== undefined) {
        const numeric = Number(value);
        values[key] = Number.isFinite(numeric) ? numeric : value;
      }
    }
    result[kind] = values;
  }
  return result;
}

function parseMemory(content) {
  if (typeof content !== 'string') return null;
  const values = {};
  for (const key of ['MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree']) {
    const match = content.match(new RegExp('^' + key + ':\\s+(\\d+)\\s+kB$', 'm'));
    if (match) values[key.toLowerCase() + '_bytes'] = Number(match[1]) * 1024;
  }
  return values;
}

function parseProcessStatus(content) {
  if (typeof content !== 'string') return null;
  const read = name => {
    const match = content.match(new RegExp('^' + name + ':\\s+(.+)$', 'm'));
    return match ? match[1].trim() : null;
  };
  return {
    state: read('State'),
    threads: Number(read('Threads')) || null,
    vm_rss: read('VmRSS'),
    vm_size: read('VmSize'),
  };
}

async function collectHostSnapshot() {
  if (process.platform !== 'linux') {
    return {
      platform: process.platform,
      load_average: os.loadavg(),
      total_memory_bytes: os.totalmem(),
      free_memory_bytes: os.freemem(),
    };
  }

  const [cpuPressure, memoryPressure, ioPressure, memoryInfo, processStatus] = await Promise.all([
    readOptional('/proc/pressure/cpu'),
    readOptional('/proc/pressure/memory'),
    readOptional('/proc/pressure/io'),
    readOptional('/proc/meminfo'),
    readOptional('/proc/' + parentPid + '/status'),
  ]);
  return {
    platform: process.platform,
    load_average: os.loadavg(),
    total_memory_bytes: os.totalmem(),
    memory: parseMemory(memoryInfo),
    process: parseProcessStatus(processStatus),
    pressure: {
      cpu: parsePressure(cpuPressure),
      memory: parsePressure(memoryPressure),
      io: parsePressure(ioPressure),
    },
  };
}

function persistRecord(record) {
  const snapshot = collectHostSnapshot();
  writeTail = writeTail.then(async () => {
    const host = await snapshot;
    await ensureLogFile();
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      parent_pid: parentPid,
      interval_ms: intervalMs,
      stall_threshold_ms: stallThresholdMs,
      ...record,
      host,
    }) + '\n';
    await appendFile(logPath, line, { encoding: 'utf8', mode: 0o600 });
  }).catch(() => {});
}

function onTick() {
  if (stopped) return;
  const now = performance.now();
  const schedulerDelayMs = Math.max(0, now - lastTickAt - intervalMs);
  lastTickAt = now;

  if (schedulerDelayMs >= stallThresholdMs) {
    persistRecord({
      event: 'watchdog_scheduler_gap',
      watchdog_scheduler_delay_ms: Math.round(schedulerDelayMs),
    });
  }

  if (!outstanding) {
    sequence += 1;
    outstanding = {
      sequence,
      sentAt: now,
      stallDetected: false,
      maxSchedulerDelayMs: schedulerDelayMs,
    };
    parentPort.postMessage({ type: 'heartbeat', sequence });
    return;
  }

  outstanding.maxSchedulerDelayMs = Math.max(outstanding.maxSchedulerDelayMs, schedulerDelayMs);
  const elapsedMs = now - outstanding.sentAt;
  if (!outstanding.stallDetected && elapsedMs >= stallThresholdMs) {
    outstanding.stallDetected = true;
    persistRecord({
      event: 'core_event_loop_stall_detected',
      main_thread_unresponsive_ms: Math.round(elapsedMs),
      watchdog_scheduler_delay_ms: Math.round(outstanding.maxSchedulerDelayMs),
    });
  }
}

const timer = setInterval(onTick, intervalMs);
timer.unref?.();

parentPort.on('message', async message => {
  if (message?.type === 'heartbeat_ack' && outstanding?.sequence === message.sequence) {
    const elapsedMs = performance.now() - outstanding.sentAt;
    if (outstanding.stallDetected || elapsedMs >= stallThresholdMs) {
      persistRecord({
        event: 'core_event_loop_stall_recovered',
        main_thread_unresponsive_ms: Math.round(elapsedMs),
        watchdog_scheduler_delay_ms: Math.round(outstanding.maxSchedulerDelayMs),
      });
    }
    outstanding = null;
    return;
  }

  if (message?.type === 'stop') {
    stopped = true;
    clearInterval(timer);
    await writeTail;
    parentPort.postMessage({ type: 'stopped' });
    parentPort.close();
  }
});
