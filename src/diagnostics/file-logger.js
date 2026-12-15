import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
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
const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\\\)|[PX^_][\s\S]*?\u001b\\\\)/g;
const MAX_LOG_LINE_CHARS = 16_384;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_ROTATED_FILES = 4;
const MAX_RECENT_LOG_RECORDS = 2000;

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
 * Console output remains visible normally; the terminal HUD can write the
 * same records directly while it temporarily owns the console methods.
 */
/**
 * Persistent server logs are for normal House operation, not automated test
 * output. The npm test runner sets HOUSE_TEST_RUN in its child process; direct
 * node --test runs are also detected. Set HOUSE_FILE_LOGGING=1 to deliberately
 * retain logs while debugging a test run.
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
    this.consoleTarget = options.consoleTarget || console;
    this.sizes = new Map();
    this.originals = new Map();
    this.wrappers = new Map();
    this.recentRecords = [];
    this.installed = false;
    this.failureReported = false;
    this.ready = false;
  }

  #prepareDirectory() {
    mkdirSync(this.directoryPath, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(this.directoryPath, 0o700);
    for (const channel of Object.keys(LOG_CHANNELS)) {
      const filePath = join(this.directoryPath, LOG_CHANNELS[channel]);
      let descriptor;
      try {
        descriptor = openSync(filePath, 'a', 0o600);
        if (process.platform !== 'win32') fchmodSync(descriptor, 0o600);
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
      }
      const fileStat = statSync(filePath);
      if (!fileStat.isFile()) throw new Error('House log path is not a regular file: ' + filePath);
      this.sizes.set(channel, fileStat.size);
    }
    this.ready = true;
  }

  #reportFailure(error) {
    if (this.failureReported) return;
    this.failureReported = true;
    try {
      process.stderr.write('[House logging] Persistent file logging is unavailable: ' +
        sanitizeLogText(error?.message || error) + '\n');
    } catch {}
  }

  #rotate(channel, incomingBytes) {
    const fileName = LOG_CHANNELS[channel];
    const filePath = join(this.directoryPath, fileName);
    let currentSize = this.sizes.get(channel) ?? 0;
    if (currentSize + incomingBytes <= this.maxFileBytes) return;
    try {
      if (this.rotatedFiles === 0) {
        unlinkSync(filePath);
      } else {
        const oldest = filePath + '.' + this.rotatedFiles;
        try { unlinkSync(oldest); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        for (let index = this.rotatedFiles - 1; index >= 1; index--) {
          const source = filePath + '.' + index;
          if (existsSync(source)) renameSync(source, filePath + '.' + (index + 1));
        }
        if (existsSync(filePath)) renameSync(filePath, filePath + '.1');
      }
      this.sizes.set(channel, 0);
    } catch (error) {
      this.#reportFailure(error);
    }
  }

  write(channel, message, level = 'info') {
    if (!Object.hasOwn(LOG_CHANNELS, channel)) return false;
    try {
      if (!this.ready) this.#prepareDirectory();
      const safeText = sanitizeLogText(message);
      const timestamp = new Date().toISOString();
      const safeLevel = Object.hasOwn(LOG_METHOD_LEVELS, level) ? LOG_METHOD_LEVELS[level] : String(level || 'info').toLowerCase();
      const lines = safeText.split('\n');
      const boundedLines = lines.map(line => line.length > MAX_LOG_LINE_CHARS
        ? line.slice(0, MAX_LOG_LINE_CHARS) + ' … [truncated]'
        : line);
      this.recentRecords.push(...boundedLines.map(message => ({
        channel,
        level: safeLevel.toLowerCase(),
        message,
        timestamp,
      })));
      if (this.recentRecords.length > MAX_RECENT_LOG_RECORDS) {
        this.recentRecords.splice(0, this.recentRecords.length - MAX_RECENT_LOG_RECORDS);
      }
      const records = boundedLines.map((line, index) => {
        return timestamp + ' [' + safeLevel.toUpperCase() + '] ' +
          (index === 0 ? '' : '  ') + line + '\n';
      }).join('');
      const filePath = join(this.directoryPath, LOG_CHANNELS[channel]);
      const bytes = Buffer.byteLength(records, 'utf8');
      this.#rotate(channel, bytes);
      appendFileSync(filePath, records, { encoding: 'utf8', mode: 0o600 });
      this.sizes.set(channel, (this.sizes.get(channel) ?? 0) + bytes);
      if (process.platform !== 'win32') chmodSync(filePath, 0o600);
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
