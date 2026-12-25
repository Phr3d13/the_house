/**
 * Optional, bounded Calibre MOBI-to-EPUB conversion for the owner-supplied
 * Library. Source bytes are staged into a private House cache directory;
 * the converter never receives a path inside the owner's source collection.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { extractEpubPublication } from './epub-reader.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 8_192;
const STATUS_CACHE_MS = 30_000;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function validFingerprint(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function appendBounded(current, chunk) {
  if (current.length >= MAX_CAPTURE_BYTES) return current;
  return (current + chunk.toString('utf8')).slice(0, MAX_CAPTURE_BYTES);
}

export class MobiConverter {
  constructor({
    cacheDirectory,
    executable = process.env.HOUSE_LIBRARY_EBOOK_CONVERT ||
      (process.platform === 'win32' ? 'ebook-convert.exe' : 'ebook-convert'),
    spawn = spawnProcess,
    now = () => Date.now(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    if (typeof cacheDirectory !== 'string' || !cacheDirectory.trim()) {
      throw new TypeError('MobiConverter requires a private cache directory');
    }
    if (typeof executable !== 'string' || !executable.trim() ||
        executable.includes('\0') || executable.length > 4096) {
      throw new TypeError('The ebook-convert executable setting is invalid');
    }
    if (typeof spawn !== 'function') throw new TypeError('MobiConverter spawn must be a function');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 180_000) {
      throw new TypeError('Mobi conversion timeout must be between one and 180 seconds');
    }
    this.cacheDirectory = path.resolve(cacheDirectory);
    this.executable = executable;
    this.spawn = spawn;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.statusCache = null;
    this.statusPromise = null;
    this.activeConversions = new Map();
  }

  async #run(args, timeoutMs) {
    return new Promise(resolve => {
      let child;
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let timeout = null;
      let killTimeout = null;

      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(killTimeout);
        resolve({ ...result, stdout, stderr, timedOut });
      };

      try {
        child = this.spawn(this.executable, args, {
          shell: false,
          windowsHide: true,
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        finish({ code: null, signal: null, spawnError: true });
        return;
      }

      child.stdout?.on('data', chunk => { stdout = appendBounded(stdout, chunk); });
      child.stderr?.on('data', chunk => { stderr = appendBounded(stderr, chunk); });
      child.once('error', () => finish({ code: null, signal: null, spawnError: true }));
      child.once('close', (code, signal) => finish({ code, signal, spawnError: false }));

      timeout = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch {}
        killTimeout = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          finish({ code: null, signal: 'SIGKILL', spawnError: false });
        }, 2_000);
      }, timeoutMs);
      timeout.unref?.();
    });
  }

  async getStatus({ refresh = false } = {}) {
    if (!refresh && this.statusCache &&
        this.now() - Date.parse(this.statusCache.checked_at) < STATUS_CACHE_MS) {
      return { ...this.statusCache };
    }
    if (this.statusPromise) return this.statusPromise;

    this.statusPromise = (async () => {
      const result = await this.#run(['--version'], PROBE_TIMEOUT_MS);
      const version = (result.stdout + '\n' + result.stderr)
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean)?.slice(0, 200) || '';
      const status = {
        available: result.code === 0 && !result.timedOut && !result.spawnError && Boolean(version),
        version: result.code === 0 && !result.timedOut && !result.spawnError
          ? (version || 'unknown').slice(0, 200)
          : null,
        checked_at: new Date(this.now()).toISOString(),
      };
      this.statusCache = status;
      return { ...status };
    })().finally(() => {
      this.statusPromise = null;
    });
    return this.statusPromise;
  }

  #cacheKey(sourceFingerprint, toolVersion) {
    return sha256(sourceFingerprint + '\0' + toolVersion);
  }

  async #readCached(sourceFingerprint, toolVersion = null) {
    const indexPath = path.join(this.cacheDirectory, sourceFingerprint + '.json');
    let metadata;
    try {
      metadata = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    } catch {
      return null;
    }
    if (metadata?.source_fingerprint !== sourceFingerprint ||
        typeof metadata.tool_version !== 'string' ||
        (toolVersion !== null && metadata.tool_version !== toolVersion) ||
        !validFingerprint(metadata.cache_key) ||
        metadata.cache_key !== this.#cacheKey(sourceFingerprint, metadata.tool_version) ||
        !validFingerprint(metadata.output_fingerprint)) {
      return null;
    }

    const outputPath = path.join(this.cacheDirectory, metadata.cache_key + '.epub');
    try {
      const stat = await fs.lstat(outputPath);
      if (stat.isSymbolicLink() || !stat.isFile() ||
          stat.size < 1 || stat.size > MAX_OUTPUT_BYTES) return null;
      const bytes = await fs.readFile(outputPath);
      if (sha256(bytes) !== metadata.output_fingerprint) return null;
      extractEpubPublication(bytes);
      return { bytes, metadata };
    } catch {
      return null;
    }
  }

  async convert({ sourceBytes, sourceFingerprint } = {}) {
    if (!Buffer.isBuffer(sourceBytes) || sourceBytes.length < 1 ||
        sourceBytes.length > MAX_INPUT_BYTES || !validFingerprint(sourceFingerprint)) {
      throw Object.assign(new Error('The MOBI source is outside the supported conversion bounds'), {
        code: 'LIBRARY_CONVERSION_INPUT_INVALID',
      });
    }
    if (this.activeConversions.has(sourceFingerprint)) {
      return this.activeConversions.get(sourceFingerprint);
    }
    const pending = this.#convert({ sourceBytes, sourceFingerprint });
    this.activeConversions.set(sourceFingerprint, pending);
    try {
      return await pending;
    } finally {
      if (this.activeConversions.get(sourceFingerprint) === pending) {
        this.activeConversions.delete(sourceFingerprint);
      }
    }
  }

  async #convert({ sourceBytes, sourceFingerprint }) {
    const status = await this.getStatus({ refresh: true });
    if (!status.available) {
      throw Object.assign(new Error('Calibre ebook-convert is not available on the House host'), {
        code: 'LIBRARY_CONVERTER_UNAVAILABLE',
      });
    }

    const cached = await this.#readCached(sourceFingerprint, status.version);
    if (cached) {
      return {
        cache_key: cached.metadata.cache_key,
        tool_version: cached.metadata.tool_version,
        output_fingerprint: cached.metadata.output_fingerprint,
        cached: true,
      };
    }

    await fs.mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
    await fs.chmod(this.cacheDirectory, 0o700);
    const temporaryDirectory = await fs.mkdtemp(path.join(this.cacheDirectory, '.convert-'));
    await fs.chmod(temporaryDirectory, 0o700);
    const inputPath = path.join(temporaryDirectory, 'source.mobi');
    const outputPath = path.join(temporaryDirectory, 'converted.epub');
    try {
      await fs.writeFile(inputPath, sourceBytes, { flag: 'wx', mode: 0o600 });
      const result = await this.#run([inputPath, outputPath], this.timeoutMs);
      if (result.timedOut) {
        throw Object.assign(new Error('Calibre conversion exceeded its time limit'), {
          code: 'LIBRARY_CONVERSION_TIMEOUT',
        });
      }
      if (result.spawnError || result.code !== 0) {
        throw Object.assign(new Error('Calibre could not convert this MOBI file'), {
          code: 'LIBRARY_CONVERSION_FAILED',
        });
      }

      const outputStat = await fs.lstat(outputPath);
      if (outputStat.isSymbolicLink() || !outputStat.isFile() ||
          outputStat.size < 1 || outputStat.size > MAX_OUTPUT_BYTES) {
        throw Object.assign(new Error('Calibre produced an EPUB outside the supported output bounds'), {
          code: 'LIBRARY_CONVERSION_OUTPUT_INVALID',
        });
      }
      const outputBytes = await fs.readFile(outputPath);
      // Validate the generated EPUB with the same bounded, text-only parser
      // used by the Reading Room; never trust a converter's output blindly.
      extractEpubPublication(outputBytes);

      const cacheKey = this.#cacheKey(sourceFingerprint, status.version);
      const outputFingerprint = sha256(outputBytes);
      const finalOutputPath = path.join(this.cacheDirectory, cacheKey + '.epub');
      const indexPath = path.join(this.cacheDirectory, sourceFingerprint + '.json');
      const temporaryIndexPath = path.join(temporaryDirectory, 'index.json');
      try {
        // POSIX rename replaces atomically; Windows may require removing the
        // previous cache entry first.
        await fs.rename(outputPath, finalOutputPath);
      } catch (error) {
        if (!['EEXIST', 'EPERM'].includes(error?.code)) throw error;
        await fs.rm(finalOutputPath, { force: true });
        await fs.rename(outputPath, finalOutputPath);
      }
      await fs.writeFile(temporaryIndexPath, JSON.stringify({
        source_fingerprint: sourceFingerprint,
        tool_version: status.version,
        cache_key: cacheKey,
        output_fingerprint: outputFingerprint,
      }), { flag: 'wx', mode: 0o600 });
      await fs.rm(indexPath, { force: true });
      await fs.rename(temporaryIndexPath, indexPath);

      return {
        cache_key: cacheKey,
        tool_version: status.version,
        output_fingerprint: outputFingerprint,
        cached: false,
      };
    } finally {
      await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }

  async read(sourceFingerprint) {
    if (!validFingerprint(sourceFingerprint)) {
      throw new TypeError('A valid Library source fingerprint is required');
    }
    const cached = await this.#readCached(sourceFingerprint);
    if (!cached) {
      throw Object.assign(new Error('The converted Library EPUB cache is unavailable or invalid'), {
        code: 'LIBRARY_CONVERSION_CACHE_MISSING',
      });
    }
    return cached.bytes;
  }
}
