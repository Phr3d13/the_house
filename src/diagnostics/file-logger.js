import { appendFile, chmod, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { format } from 'node:util';

const LOG_CHANNELS = Object.freeze({
  server: 'house.log',
  inference: 'inference.log',
});
const LOG_METHOD_LEVELS = Object.freeze({
  log: 'info',
  info: 'info',
  warn: 'warn',
  error: 'error',
  debug: 'debug',
});
const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\\\|[PX^_][\s\S]*?\u001b\\\\)/g;
const MAX_LOG_LINE_CHARS = 16_384;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_ROTATED_FILES = 4;
const MAX_RECENT_LOG_RECORDS = 2000;
const DEFAULT_MAX_PENDING_BYTES = 1024 * 1024;
const DEFAULT_FLUSH_DELAY_MS = 25;

function sanitizeLogText(value) {
  return String(value ?? '')
    .replace(ANSI_PATTERN, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\bhouse_(?:owner|user)_[A-Za-z0-9_-]{20,}\b/gi, '[REDACTED_HOUSE_KEY]')
    .replace(/\b(house_(?:owner|user)_session=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/\b(Authorization\s*:\s*Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(["']?(?:api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token)["']?\s*:\s*["'])[^"']*(["'])/gi, '$1[REDACTED]$2')
    .replace(/\b((?:HOUSE_(?:OWNER|USER)_API_KEY|api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token)\s*=\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

function safeFormat(args) {
  try {
    return format(...args);
  } catch {
    return args.map(value => {
      try { return String(value); } catch { return '[unprintable log value]'; }
    }).join(' ');
  }
}

/**
 * Private, rotating file logs stored beside server.env/settings.env.
 *
 * Runtime writes are queued and flushed asynchronously. Console capture must
 * never synchronously wait for the log filesystem: a slow or contended disk
 * must not freeze House's HTTP listener, terminal HUD, timers, or SIGINT path.
 */
export function shouldEnableHouseFileLogging(environment = process.env, argv = process.argv) {
  if (environment.HOUSE_FILE_LOGGING === '1') return true;
  return environment.HOUSE_TEST_RUN !== '1' &&
    environment.NODE_TEST_CONTEXT === undefined &&
    !argv.includes('--test');
}

export class HouseFileLogger {
  constructor(options = {}) {
    if (typeof options.directoryPath !== 'string' || !options.directoryPath.trim()) {
      throw new TypeError('HouseFileLogger requires the House configuration directory');
    }
    this.directoryPath = join(options.directoryPath, 'logs');
    this.maxFileBytes = Number.isSafeInteger(options.maxFileBytes) && options.maxFileBytes > 0
      ? options.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
    this.rotatedFiles = Number.isSafeInteger(options.rotatedFiles) && options.rotatedFiles >= 0
      ? Math.min(10, options.rotatedFiles) : DEFAULT_ROTATED_FILES;
    this.maxPendingBytes = Number.isSafeInteger(options.maxPendingBytes) && options.maxPendingBytes > 0
      ? options.maxPendingBytes : DEFAULT_MAX_PENDING_BYTES;
    this.flushDelayMs = Number.isSafeInteger(options.flushDelayMs) && options.flushDelayMs >= 0
      ? Math.min(1000, options.flushDelayMs) : DEFAULT_FLUSH_DELAY_MS;
    this.consoleTarget = options.consoleTarget || console;
    this.sizes = new Map();
    this.originals = new Map();
    this.wrappers = new Map();
    this.recentRecords = [];
    this.pendingRecords = { server: [], inference: [] };
    this.pendingBytes = 0;
    this.droppedRecords = 0;
    this.flushTimer = null;
    this.flushPromise = null;
    this.preparePromise = null;
    this.installed = false;
    this.failureReported = false;
    this.ready = false;
  }

  async #prepareDirectory() {
    await mkdir(this.directoryPath, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(this.directoryPath, 0o700);
    for (const channel of Object.keys(LOG_CHANNELS)) {
      const filePath = join(this.directoryPath, LOG_CHANNELS[channel]);
      const handle = await open(filePath, 'a', 0o600);
      try {
        if (process.platform !== 'win32') await handle.chmod(0o600);
      } finally {
        await handle.close();
      }
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) throw new Error('House log path is not a regular file: ' + filePath);
      this.sizes.set(channel, fileStat.size);
    }
    this.ready = true;
  }

  #ensurePrepared() {
    if (!this.preparePromise) {
      this.preparePromise = this.#prepareDirectory().catch(error => {
        this.preparePromise = null;
        throw error;
      });
    }
    return this.preparePromise;
  }

  #reportFailure(error) {
    if (this.failureReported) return;
    this.failureReported = true;
    try {
      process.stderr.write('[House logging] Persistent file logging is unavailable: ' +
        sanitizeLogText(error?.message || error) + '\n');
    } catch {}
  }

  async #pathExists(filePath) {
    try {
      await stat(filePath);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  async #rotate(channel, incomingBytes) {
    const fileName = LOG_CHANNELS[channel];
    const filePath = join(this.directoryPath, fileName);
    const currentSize = this.sizes.get(channel) ?? 0;
    if (currentSize + incomingBytes <= this.maxFileBytes) return;
    try {
      if (this.rotatedFiles === 0) {
        try { await unlink(filePath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      } else {
        const oldest = filePath + '.' + this.rotatedFiles;
        try { await unlink(oldest); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        for (let index = this.rotatedFiles - 1; index >= 1; index--) {
          const source = filePath + '.' + index;
          if (await this.#pathExists(source)) await rename(source, filePath + '.' + (index + 1));
        }
        if (await this.#pathExists(filePath)) await rename(filePath, filePath + '.1');
      }
      this.sizes.set(channel, 0);
    } catch (error) {
      this.#reportFailure(error);
    }
  }

  async #appendRecords(channel, entries) {
    const filePath = join(this.directoryPath, LOG_CHANNELS[channel]);
    let currentSize = this.sizes.get(channel) ?? 0;
    let batch = [];
    let batchBytes = 0;

    const flushBatch = async () => {
      if (batch.length === 0) return;
      await appendFile(filePath, batch.join(''), { encoding: 'utf8', mode: 0o600 });
      currentSize += batchBytes;
      this.sizes.set(channel, currentSize);
      batch = [];
      batchBytes = 0;
    };

    for (const entry of entries) {
      if (currentSize + batchBytes + entry.bytes > this.maxFileBytes) {
        await flushBatch();
        await this.#rotate(channel, entry.bytes);
        currentSize = this.sizes.get(channel) ?? 0;
      }
      batch.push(entry.text);
      batchBytes += entry.bytes;
    }
    await flushBatch();
  }

  #hasPendingRecords() {
    return this.pendingRecords.server.length > 0 || this.pendingRecords.inference.length > 0;
  }

  #scheduleFlush() {
    if (this.flushTimer || this.flushPromise || !this.#hasPendingRecords()) return;
    if (this.pendingBytes >= 64 * 1024 || this.flushDelayMs === 0) {
      void this.#flushPending();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.#flushPending();
    }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  async #flushPending() {
    if (this.flushPromise) return this.flushPromise;
    if (!this.#hasPendingRecords()) return true;

    const operation = (async () => {
      try {
        await this.#ensurePrepared();
        if (this.droppedRecords > 0) {
          const count = this.droppedRecords;
          const timestamp = new Date().toISOString();
          const text = timestamp + ' [WARN] [House logging] Dropped ' + count +
            ' log record(s) because the asynchronous disk queue reached its limit.\n';
          const entry = { text, bytes: Buffer.byteLength(text, 'utf8') };
          this.pendingRecords.server.unshift(entry);
          this.pendingBytes += entry.bytes;
          this.droppedRecords = 0;
        }

        for (const channel of Object.keys(LOG_CHANNELS)) {
          const entries = this.pendingRecords[channel].splice(0);
          if (entries.length === 0) continue;
          this.pendingBytes = Math.max(0, this.pendingBytes - entries.reduce((sum, entry) => sum + entry.bytes, 0));
          await this.#appendRecords(channel, entries);
        }
      } catch (error) {
        this.#reportFailure(error);
        this.droppedRecords += this.pendingRecords.server.length + this.pendingRecords.inference.length;
        this.pendingRecords.server = [];
        this.pendingRecords.inference = [];
        this.pendingBytes = 0;
      }
    })();

    this.flushPromise = operation;
    try {
      await operation;
      return true;
    } finally {
      if (this.flushPromise === operation) this.flushPromise = null;
      if (this.#hasPendingRecords()) this.#scheduleFlush();
    }
  }

  async flush(options = {}) {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 0
      ? options.timeoutMs : 5000;
    const drain = (async () => {
      while (this.flushPromise || this.#hasPendingRecords()) {
        if (this.flushPromise) await this.flushPromise;
        else await this.#flushPending();
      }
      return true;
    })();
    if (timeoutMs === 0) return drain;
    let timeout;
    try {
      return await Promise.race([
        drain,
        new Promise(resolve => {
          timeout = setTimeout(() => resolve(false), timeoutMs);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  write(channel, message, level = 'info') {
    if (!Object.hasOwn(LOG_CHANNELS, channel)) return false;
    try {
      const safeText = sanitizeLogText(message);
      const timestamp = new Date().toISOString();
      const safeLevel = Object.hasOwn(LOG_METHOD_LEVELS, level)
        ? LOG_METHOD_LEVELS[level]
        : String(level || 'info').toLowerCase();
      const lines = safeText.split('\n');
      const boundedLines = lines.map(line => line.length > MAX_LOG_LINE_CHARS
        ? line.slice(0, MAX_LOG_LINE_CHARS) + ' … [truncated]'
        : line);

      for (const line of boundedLines) {
        this.recentRecords.push({
          channel,
          level: safeLevel.toLowerCase(),
          message: line,
          timestamp,
        });
      }
      if (this.recentRecords.length > MAX_RECENT_LOG_RECORDS) {
        this.recentRecords.splice(0, this.recentRecords.length - MAX_RECENT_LOG_RECORDS);
      }

      const records = boundedLines.map((line, index) => {
        return timestamp + ' [' + safeLevel.toUpperCase() + '] ' +
          (index === 0 ? '' : '  ') + line + '\n';
      }).join('');
      const bytes = Buffer.byteLength(records, 'utf8');
      if (this.pendingBytes + bytes > this.maxPendingBytes) {
        this.droppedRecords += boundedLines.length;
        return false;
      }

      this.pendingRecords[channel].push({ text: records, bytes });
      this.pendingBytes += bytes;
      this.#scheduleFlush();
      return true;
    } catch (error) {
      this.#reportFailure(error);
      return false;
    }
  }

  install() {
    if (this.installed) return false;
    for (const [method, level] of Object.entries(LOG_METHOD_LEVELS)) {
      const original = this.consoleTarget?.[method];
      if (typeof original !== 'function') continue;
      const wrapper = (...args) => {
        const message = safeFormat(args);
        const channel = /^\s*\[House inference(?: daemon)?\]/i.test(message) ? 'inference' : 'server';
        this.write(channel, message, level);
        return original.apply(this.consoleTarget, args);
      };
      this.originals.set(method, original);
      this.wrappers.set(method, wrapper);
      this.consoleTarget[method] = wrapper;
    }
    this.installed = true;
    return true;
  }

  uninstall() {
    if (!this.installed) return false;
    for (const [method, original] of this.originals) {
      if (this.consoleTarget[method] === this.wrappers.get(method)) {
        this.consoleTarget[method] = original;
      }
    }
    this.originals.clear();
    this.wrappers.clear();
    this.installed = false;
    return true;
  }

  getRecentLogs(options = {}) {
    const requestedLimit = Number(options.limit ?? 300);
    const limit = Number.isSafeInteger(requestedLimit)
      ? Math.min(MAX_RECENT_LOG_RECORDS, Math.max(1, requestedLimit))
      : 300;
    const sinceValue = options.since == null ? null : new Date(options.since).getTime();
    const channel = Object.hasOwn(LOG_CHANNELS, options.channel) ? options.channel : null;
    return this.recentRecords
      .filter(record =>
        (!channel || record.channel === channel) &&
        (!Number.isFinite(sinceValue) || Date.parse(record.timestamp) >= sinceValue))
      .slice(-limit)
      .map(record => ({ ...record }));
  }

  getPaths() {
    return Object.fromEntries(Object.entries(LOG_CHANNELS).map(([channel, fileName]) => [
      channel,
      join(this.directoryPath, fileName),
    ]));
  }
}
