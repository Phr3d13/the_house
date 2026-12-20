import { Worker } from 'node:worker_threads';

export class EventLoopWatchdog {
  constructor(options = {}) {
    if (typeof options.logPath !== 'string' || !options.logPath.trim()) {
      throw new TypeError('EventLoopWatchdog requires a diagnostic log path');
    }
    this.logPath = options.logPath;
    this.intervalMs = Number.isSafeInteger(options.intervalMs) && options.intervalMs >= 20
      ? Math.min(10_000, options.intervalMs) : 1000;
    this.stallThresholdMs = Number.isSafeInteger(options.stallThresholdMs) && options.stallThresholdMs >= 50
      ? Math.min(60_000, options.stallThresholdMs) : 3000;
    this.enabled = options.enabled !== false;
    this.worker = null;
    this.onError = typeof options.onError === 'function' ? options.onError : null;
  }

  start() {
    if (!this.enabled || this.worker) return false;
    const worker = new Worker(new URL('./event-loop-watchdog-worker.js', import.meta.url), {
      workerData: {
        logPath: this.logPath,
        intervalMs: this.intervalMs,
        stallThresholdMs: this.stallThresholdMs,
        parentPid: process.pid,
      },
    });
    this.worker = worker;
    worker.unref();
    worker.on('message', message => {
      if (message?.type === 'heartbeat') {
        try {
          worker.postMessage({ type: 'heartbeat_ack', sequence: message.sequence });
        } catch (error) {
          this.onError?.(error);
        }
      }
    });
    worker.on('error', error => this.onError?.(error));
    worker.on('exit', () => {
      if (this.worker === worker) this.worker = null;
    });
    return true;
  }

  async stop(options = {}) {
    const worker = this.worker;
    if (!worker) return false;
    const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 100
      ? Math.min(10_000, options.timeoutMs) : 2000;

    if (worker.threadId === -1) {
      if (this.worker === worker) this.worker = null;
      return true;
    }

    const exited = new Promise(resolve => worker.once('exit', resolve));
    try {
      worker.postMessage({ type: 'stop' });
    } catch {
      // The worker may already have exited.
    }

    let timeout;
    try {
      await Promise.race([
        exited,
        new Promise(resolve => {
          timeout = setTimeout(() => {
            void worker.terminate().finally(resolve);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (this.worker === worker) this.worker = null;
    }
    return true;
  }
}
