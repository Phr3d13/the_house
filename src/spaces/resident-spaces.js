/**
 * House-managed resident Personal Space and shared House Space.
 *
 * Durable items are stored in isolated Git repositories: one repository per
 * resident and one repository for House Space. Disposable scratch notes live
 * outside Git and become eligible for bounded cleanup after their expiry
 * grace period. Git is invoked with fixed argument
 * arrays (never through a shell); repository paths are generated internally.
 */
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const execFile = promisify(execFileCallback);
const MAX_CONTENT = 100_000;
const MAX_TITLE = 300;
const MAX_TAGS = 30;
const MAX_TTL_HOURS = 24 * 30;

function gitEnvironment(actorId = null) {
  const env = { ...process.env };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
  ]) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_ATTR_NOSYSTEM = '1';
  if (actorId) {
    env.GIT_AUTHOR_NAME = `House resident ${actorId}`;
    env.GIT_AUTHOR_EMAIL = `${actorId}@resident.house`;
    env.GIT_COMMITTER_NAME = 'The House';
    env.GIT_COMMITTER_EMAIL = 'house@localhost';
  }
  return env;
}

function markNotExecuted(error) {
  if (error && typeof error === 'object') error.not_executed = true;
  return error;
}

function validateId(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) {
    throw markNotExecuted(new Error(`Invalid ${label}`));
  }
  return value;
}

function validateItem(input) {
  if (!input || typeof input !== 'object') throw markNotExecuted(new Error('Item input is required'));
  if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > MAX_TITLE) {
    throw markNotExecuted(new Error(`Title is required and must be at most ${MAX_TITLE} characters`));
  }
  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > MAX_CONTENT) {
    throw markNotExecuted(new Error(`Content is required and must be at most ${MAX_CONTENT} characters`));
  }
  const tags = input.tags ?? [];
  if (!Array.isArray(tags) || tags.length > MAX_TAGS ||
      tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 80)) {
    throw markNotExecuted(new Error('Tags must be an array of at most 30 non-empty strings (80 characters each)'));
  }
  return { title: input.title.trim(), content: input.content, tags: [...new Set(tags.map(tag => tag.trim()))] };
}

const DEFAULT_SCRATCH_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SCRATCH_MAX_ITEMS = 50;
const DEFAULT_SCRATCH_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_SCRATCH_MAX_SCAN_BYTES = 10 * 1024 * 1024;
const DEFAULT_SCRATCH_MAX_SCAN_ENTRIES = 2000;
const MAX_SCRATCH_RECORD_BYTES = 384 * 1024;
const SCRATCH_FILE_NAME = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/i;

export class ResidentSpaces {
  constructor({ dataDir, now = () => Date.now() }) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('ResidentSpaces requires a House data directory');
    this.root = path.resolve(dataDir, 'spaces');
    this.gitRoot = path.join(this.root, 'git');
    this.ephemeralRoot = path.join(this.root, 'ephemeral');
    this.repoQueues = new Map();
    this.ephemeralQueues = new Map();
    this.now = now;
  }

  #repoPath(scope, residentId) {
    if (scope === 'house') return path.join(this.gitRoot, 'house');
    if (scope !== 'personal') throw markNotExecuted(new Error('Space must be personal or house'));
    return path.join(this.gitRoot, 'personal', validateId(residentId, 'resident ID'));
  }

  async #withRepoLock(repo, work) {
    const key = repo;
    const previous = this.repoQueues.get(key) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const queued = previous.then(() => current);
    this.repoQueues.set(key, queued);
    await previous;
    try { return await work(); }
    finally {
      release();
      if (this.repoQueues.get(key) === queued) this.repoQueues.delete(key);
    }
  }

  async #withEphemeralLock(residentId, work) {
    const key = validateId(residentId, 'resident ID');
    const previous = this.ephemeralQueues.get(key) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const queued = previous.then(() => current);
    this.ephemeralQueues.set(key, queued);
    await previous;
    try { return await work(); }
    finally {
      release();
      if (this.ephemeralQueues.get(key) === queued) this.ephemeralQueues.delete(key);
    }
  }

  #nowMs() {
    const value = this.now();
    const timestamp = value instanceof Date ? value.getTime() : Number(value);
    if (!Number.isFinite(timestamp)) throw markNotExecuted(new TypeError('ResidentSpaces clock returned an invalid time'));
    return timestamp;
  }

  #readEphemeralItem(raw, residentId, itemId) {
    try {
      const item = JSON.parse(raw);
      if (typeof item?.expires_at !== 'string') return null;
      const expiresAtMs = Date.parse(item.expires_at);
      if (!Number.isFinite(expiresAtMs) ||
          new Date(expiresAtMs).toISOString() !== item.expires_at ||
          item.id !== itemId || item.scope !== 'personal' ||
          item.resident_id !== residentId || item.created_by_resident_id !== residentId ||
          item.kind !== 'scratch' || item.disposable !== true) return null;
      return { item, expiresAtMs };
    } catch {
      return null;
    }
  }

  async #git(repo, args) {
    return execFile('git', args, {
      cwd: repo, timeout: 15000, maxBuffer: 1024 * 1024,
      env: gitEnvironment(),
    });
  }

  async #ensureRepo(repo) {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fs.chmod(this.root, 0o700);
    await fs.mkdir(path.dirname(repo), { recursive: true, mode: 0o700 });
    await fs.chmod(path.dirname(repo), 0o700);
    await fs.mkdir(repo, { recursive: true, mode: 0o700 });
    await fs.chmod(repo, 0o700);
    try { await fs.access(path.join(repo, '.git')); }
    catch {
      await this.#git(repo, ['init', '--quiet', '--initial-branch=main']);
      await this.#git(repo, ['config', 'user.name', 'The House']);
      await this.#git(repo, ['config', 'user.email', 'house@localhost']);
      await this.#git(repo, ['config', 'core.hooksPath', '/dev/null']);
    }
  }

  #itemPath(id) {
    return path.join('items', `${validateId(id, 'item ID')}.json`);
  }

  async #commit(repo, relativePath, message, actorId) {
    await this.#git(repo, ['add', '--', relativePath]);
    try {
      await execFile('git', ['commit', '--quiet', '--only', '-m', message, '--', relativePath], {
        cwd: repo, timeout: 15000, maxBuffer: 1024 * 1024,
        env: gitEnvironment(actorId),
      });
    } catch (error) {
      // Git returns exit 1 when there is nothing new to commit.
      if (!String(error.stderr || '').includes('nothing to commit')) throw error;
    }
    const { stdout } = await this.#git(repo, ['rev-parse', 'HEAD']);
    return stdout.trim();
  }

  async #readDurable(scope, residentId, id) {
    const repo = this.#repoPath(scope, residentId);
    const relativePath = this.#itemPath(id);
    try {
      const raw = await fs.readFile(path.join(repo, relativePath), 'utf8');
      return { repo, relativePath, item: JSON.parse(raw) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }


  async #latestHistoricalItem(scope, residentId, id, repo, relativePath) {
    try { await fs.access(path.join(repo, '.git')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const { stdout } = await this.#git(repo, [
      'log', '-1', '--diff-filter=AM', '--format=%H', '--', relativePath,
    ]);
    const commit = stdout.trim();
    if (!/^[a-f0-9]{40}$/i.test(commit)) return null;
    const { stdout: raw } = await this.#git(repo, ['show', commit + ':' + relativePath]);
    let item;
    try { item = JSON.parse(raw); }
    catch { throw new Error('The latest stored Space version is not valid JSON'); }
    if (!item || item.id !== id || item.scope !== scope ||
        !['document', 'scratch'].includes(item.kind) ||
        !Number.isSafeInteger(item.revision) || item.revision < 1 ||
        typeof item.created_by_resident_id !== 'string' ||
        (scope === 'personal' &&
          (item.resident_id !== residentId || item.created_by_resident_id !== residentId))) {
      throw new Error('The latest stored Space version does not match its repository identity');
    }
    return { item, commit };
  }

  async create({ scope = 'personal', residentId, kind = 'document', ...input }) {
    const normalized = validateItem(input);
    if (!['document', 'scratch'].includes(kind)) throw markNotExecuted(new Error('Item kind must be document or scratch'));
    if (input.disposable === true && (scope !== 'personal' || kind !== 'scratch')) {
      throw markNotExecuted(new Error('Only private Personal Space scratch notes can be disposable'));
    }
    const id = randomUUID();
    const now = new Date(this.#nowMs()).toISOString();
    const item = {
      id, scope, created_by_resident_id: validateId(residentId, 'resident ID'),
      ...(scope === 'personal' ? { resident_id: residentId } : {}),
      kind, title: normalized.title, description: String(input.description || '').slice(0, 2000),
      content: normalized.content, tags: normalized.tags,
      created_at: now, updated_at: now, revision: 1,
      ...(input.source ? { source: input.source } : {}),
    };

    if (kind === 'scratch' && input.disposable === true) {
      const ttlHours = Number.isFinite(input.ttl_hours)
        ? Math.max(1, Math.min(MAX_TTL_HOURS, Math.floor(input.ttl_hours))) : 24;
      item.disposable = true;
      item.expires_at = new Date(this.#nowMs() + ttlHours * 3600000).toISOString();
      const safeResidentId = validateId(residentId, 'resident ID');
      const directory = path.join(this.ephemeralRoot, safeResidentId);
      await this.#withEphemeralLock(safeResidentId, async () => {
        await fs.mkdir(this.ephemeralRoot, { recursive: true, mode: 0o700 });
        await fs.chmod(this.ephemeralRoot, 0o700);
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.chmod(directory, 0o700);
        await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify(item, null, 2), { flag: 'wx', mode: 0o600 });
      });
      return { ...item, git_versioned: false };
    }

    const repo = this.#repoPath(scope, residentId);
    const relativePath = this.#itemPath(id);
    return this.#withRepoLock(repo, async () => {
      await this.#ensureRepo(repo);
      const absolutePath = path.join(repo, relativePath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, JSON.stringify(item, null, 2), { flag: 'wx', mode: 0o600 });
      const commit = await this.#commit(repo, relativePath, `Create ${kind}: ${normalized.title} [item:${id}] [resident:${residentId}]`, residentId);
      return { ...item, git_versioned: true, git_commit: commit };
    });
  }

  async #scanDisposableScratch(options = {}) {
    const nowMs = options.nowMs === undefined ? this.#nowMs() : Number(options.nowMs);
    const graceMs = options.graceMs ?? DEFAULT_SCRATCH_GRACE_MS;
    const maxItems = options.maxItems ?? DEFAULT_SCRATCH_MAX_ITEMS;
    const maxBytes = options.maxBytes ?? DEFAULT_SCRATCH_MAX_BYTES;
    const maxScanBytes = options.maxScanBytes ?? DEFAULT_SCRATCH_MAX_SCAN_BYTES;
    const maxScanEntries = options.maxScanEntries ?? DEFAULT_SCRATCH_MAX_SCAN_ENTRIES;
    if (!Number.isFinite(nowMs) || !Number.isSafeInteger(graceMs) || graceMs < 0 ||
        !Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 100 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 10 * 1024 * 1024 ||
        !Number.isSafeInteger(maxScanBytes) || maxScanBytes < 1 || maxScanBytes > 50 * 1024 * 1024 ||
        !Number.isSafeInteger(maxScanEntries) || maxScanEntries < 1 || maxScanEntries > 5000) {
      throw new TypeError('Disposable scratch maintenance limits are invalid or exceed House safety bounds');
    }

    const policy = {
      now_ms: nowMs,
      grace_ms: graceMs,
      max_items: maxItems,
      max_bytes: maxBytes,
      max_scan_bytes: maxScanBytes,
      max_scan_entries: maxScanEntries,
    };
    const capturedAt = new Date(nowMs).toISOString();
    let rootStat;
    try {
      rootStat = await fs.lstat(this.ephemeralRoot);
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          status: 'ready', captured_at: capturedAt, policy,
          entries_scanned: 0, bytes_scanned: 0, eligible_count: 0, review_required_count: 0,
          bounded: false, candidates: [],
        };
      }
      throw error;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        status: 'unknown', reason: 'ephemeral_scratch_root_is_not_a_real_directory',
        captured_at: capturedAt, policy, entries_scanned: 0, bytes_scanned: 0,
        eligible_count: 0, review_required_count: 0, bounded: false, candidates: [],
      };
    }

    let entriesScanned = 0;
    let bytesScanned = 0;
    let eligibleCount = 0;
    let reviewRequiredCount = 0;
    let selectedBytes = 0;
    let bounded = false;
    const candidates = [];
    const cutoff = nowMs - graceMs;
    const residents = await fs.opendir(this.ephemeralRoot);

    for await (const residentEntry of residents) {
      entriesScanned += 1;
      if (entriesScanned > maxScanEntries) {
        entriesScanned = maxScanEntries;
        bounded = true;
        break;
      }
      if (!residentEntry.isDirectory() || !/^[a-zA-Z0-9_-]{1,100}$/.test(residentEntry.name)) continue;

      const residentId = residentEntry.name;
      let directoryStat;
      try {
        directoryStat = await fs.lstat(path.join(this.ephemeralRoot, residentId));
      } catch {
        reviewRequiredCount += 1;
        continue;
      }
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
        reviewRequiredCount += 1;
        continue;
      }

      await this.#withEphemeralLock(residentId, async () => {
        const directory = path.join(this.ephemeralRoot, residentId);
        let currentDirectoryStat;
        try { currentDirectoryStat = await fs.lstat(directory); }
        catch { reviewRequiredCount += 1; return; }
        if (currentDirectoryStat.isSymbolicLink() || !currentDirectoryStat.isDirectory()) {
          reviewRequiredCount += 1;
          return;
        }
        const entries = await fs.opendir(directory);
        for await (const entry of entries) {
          entriesScanned += 1;
          if (entriesScanned > maxScanEntries) {
            entriesScanned = maxScanEntries;
            bounded = true;
            break;
          }
          if (!entry.name.endsWith('.json')) continue;
          if (!entry.isFile() || !SCRATCH_FILE_NAME.test(entry.name)) {
            reviewRequiredCount += 1;
            continue;
          }

          const itemId = entry.name.slice(0, -5);
          const target = path.join(directory, entry.name);
          let info;
          let raw;
          try {
            info = await fs.lstat(target);
            if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SCRATCH_RECORD_BYTES) {
              reviewRequiredCount += 1;
              continue;
            }
            if (bytesScanned + info.size > maxScanBytes) {
              bounded = true;
              continue;
            }
            const rawBuffer = await fs.readFile(target);
            if (rawBuffer.length !== info.size || rawBuffer.length > MAX_SCRATCH_RECORD_BYTES) {
              reviewRequiredCount += 1;
              continue;
            }
            if (bytesScanned + rawBuffer.length > maxScanBytes) {
              bounded = true;
              continue;
            }
            bytesScanned += rawBuffer.length;
            const afterReadInfo = await fs.lstat(target);
            if (afterReadInfo.isSymbolicLink() || !afterReadInfo.isFile() ||
                afterReadInfo.size !== info.size ||
                afterReadInfo.mtimeMs !== info.mtimeMs ||
                afterReadInfo.dev !== info.dev || afterReadInfo.ino !== info.ino) {
              reviewRequiredCount += 1;
              continue;
            }
            raw = new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer);
          } catch {
            reviewRequiredCount += 1;
            continue;
          }
          const parsed = this.#readEphemeralItem(raw, residentId, itemId);
          if (!parsed) {
            // Malformed or unmarked files are evidence for review, never cleanup candidates.
            reviewRequiredCount += 1;
            continue;
          }
          if (parsed.expiresAtMs > cutoff) continue;

          eligibleCount += 1;
          if (candidates.length >= maxItems || selectedBytes + info.size > maxBytes) {
            bounded = true;
            continue;
          }
          selectedBytes += info.size;
          candidates.push({
            resident_id: residentId,
            item_id: itemId,
            expires_at: parsed.item.expires_at,
            size_bytes: info.size,
            mtime_ms: info.mtimeMs,
            device: info.dev,
            inode: info.ino,
            raw,
          });
        }
      });
      if (bounded && entriesScanned >= maxScanEntries) break;
    }

    return {
      status: bounded ? 'bounded' : reviewRequiredCount > 0 ? 'review_required' : 'ready',
      captured_at: capturedAt,
      policy,
      entries_scanned: entriesScanned,
      bytes_scanned: bytesScanned,
      eligible_count: eligibleCount,
      review_required_count: reviewRequiredCount,
      bounded,
      candidates,
    };
  }

  async inspectDisposableScratch(options = {}) {
    const scan = await this.#scanDisposableScratch(options);
    return {
      status: scan.status,
      reason: scan.reason || null,
      captured_at: scan.captured_at,
      policy: scan.policy,
      entries_scanned: scan.entries_scanned,
      bytes_scanned: scan.bytes_scanned,
      eligible_count: scan.eligible_count,
      selected_count: scan.candidates.length,
      review_required_count: scan.review_required_count,
      bounded: scan.bounded,
      candidates: scan.candidates.map(({ resident_id, item_id, expires_at, size_bytes }) => ({
        resident_id, item_id, expires_at, size_bytes,
      })),
    };
  }

  async cleanupDisposableScratch(options = {}) {
    const scan = await this.#scanDisposableScratch(options);
    let deletedCount = 0;
    let bytesReclaimed = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const deletedItems = [];
    const skippedItems = [];
    const failedItems = [];

    for (const candidate of scan.candidates) {
      const file = path.join(this.ephemeralRoot, candidate.resident_id, `${candidate.item_id}.json`);
      try {
        const outcome = await this.#withEphemeralLock(candidate.resident_id, async () => {
          let info;
          let raw;
          const residentDirectory = path.join(this.ephemeralRoot, candidate.resident_id);
          try {
            const rootInfo = await fs.lstat(this.ephemeralRoot);
            const directoryInfo = await fs.lstat(residentDirectory);
            if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory() ||
                directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) return 'changed';
            info = await fs.lstat(file);
            if (info.isSymbolicLink() || !info.isFile() ||
                info.size !== candidate.size_bytes ||
                info.mtimeMs !== candidate.mtime_ms ||
                info.dev !== candidate.device || info.ino !== candidate.inode) return 'changed';
            raw = await fs.readFile(file, 'utf8');
          } catch (error) {
            if (error.code === 'ENOENT') return 'changed';
            throw error;
          }
          if (raw !== candidate.raw) return 'changed';
          const parsed = this.#readEphemeralItem(raw, candidate.resident_id, candidate.item_id);
          if (!parsed || parsed.item.expires_at !== candidate.expires_at ||
              parsed.expiresAtMs > scan.policy.now_ms - scan.policy.grace_ms) return 'changed';
          const finalRootInfo = await fs.lstat(this.ephemeralRoot);
          const finalDirectoryInfo = await fs.lstat(residentDirectory);
          const finalInfo = await fs.lstat(file);
          if (finalRootInfo.isSymbolicLink() || !finalRootInfo.isDirectory() ||
              finalDirectoryInfo.isSymbolicLink() || !finalDirectoryInfo.isDirectory() ||
              finalInfo.isSymbolicLink() || !finalInfo.isFile() ||
              finalInfo.size !== candidate.size_bytes ||
              finalInfo.mtimeMs !== candidate.mtime_ms ||
              finalInfo.dev !== candidate.device || finalInfo.ino !== candidate.inode) return 'changed';
          await fs.unlink(file);
          return 'deleted';
        });
        if (outcome === 'deleted') {
          deletedCount += 1;
          bytesReclaimed += candidate.size_bytes;
          deletedItems.push({
            resident_id: candidate.resident_id,
            item_id: candidate.item_id,
            expires_at: candidate.expires_at,
            size_bytes: candidate.size_bytes,
          });
        } else {
          skippedCount += 1;
          skippedItems.push({
            resident_id: candidate.resident_id,
            item_id: candidate.item_id,
            reason: 'changed_since_inspection',
          });
        }
      } catch (error) {
        failedCount += 1;
        failedItems.push({
          resident_id: candidate.resident_id,
          item_id: candidate.item_id,
          error: String(error?.message || error).slice(0, 200),
        });
      }
    }

    return {
      status: failedCount > 0 || skippedCount > 0 ? 'partial' : scan.status,
      reason: scan.reason || null,
      captured_at: scan.captured_at,
      policy: scan.policy,
      entries_scanned: scan.entries_scanned,
      bytes_scanned: scan.bytes_scanned,
      eligible_count: scan.eligible_count,
      selected_count: scan.candidates.length,
      deleted_count: deletedCount,
      bytes_reclaimed: bytesReclaimed,
      skipped_count: skippedCount,
      failed_count: failedCount,
      review_required_count: scan.review_required_count,
      bounded: scan.bounded,
      deleted_items: deletedItems,
      skipped_items: skippedItems,
      failed_items: failedItems,
    };
  }

  // Kept as a compatibility no-op: disposable cleanup is owned by MaintenanceRunbooks.
  stop() {
    return true;
  }

  async cleanupExpired(options = {}) {
    const result = await this.cleanupDisposableScratch(options);
    return result.deleted_count;
  }

  async list({ scope = 'personal', residentId, kind, limit = 30 } = {}) {
    const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 30;
    const repo = this.#repoPath(scope, residentId);
    const durable = [];
    try {
      const directory = path.join(repo, 'items');
      for (const name of await fs.readdir(directory)) {
        if (!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
        try {
          const item = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
          if (!kind || item.kind === kind) durable.push({ ...item, git_versioned: true });
        } catch {}
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const ephemeral = [];
    if (scope === 'personal' && (!kind || kind === 'scratch')) {
      const safeResidentId = validateId(residentId, 'resident ID');
      const directory = path.join(this.ephemeralRoot, safeResidentId);
      await this.#withEphemeralLock(safeResidentId, async () => {
        try {
          const entries = await fs.readdir(directory, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isFile() || !SCRATCH_FILE_NAME.test(entry.name)) continue;
            const itemId = entry.name.slice(0, -5);
            try {
              const raw = await fs.readFile(path.join(directory, entry.name), 'utf8');
              const parsed = this.#readEphemeralItem(raw, safeResidentId, itemId);
              if (parsed && parsed.expiresAtMs > this.#nowMs() && (!kind || parsed.item.kind === kind)) {
                ephemeral.push({ ...parsed.item, git_versioned: false });
              }
            } catch {}
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      });
    }
    return [...durable, ...ephemeral].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, safeLimit);
  }

  async read({ scope = 'personal', residentId, item_id }) {
    const id = validateId(item_id, 'item ID');
    const durable = await this.#readDurable(scope, residentId, id);
    if (durable) return { ...durable.item, git_versioned: true };
    if (scope === 'personal') {
      const safeResidentId = validateId(residentId, 'resident ID');
      const file = path.join(this.ephemeralRoot, safeResidentId, `${id}.json`);
      return this.#withEphemeralLock(safeResidentId, async () => {
        try {
          const raw = await fs.readFile(file, 'utf8');
          const parsed = this.#readEphemeralItem(raw, safeResidentId, id);
          if (!parsed || parsed.expiresAtMs <= this.#nowMs()) return null;
          return { ...parsed.item, git_versioned: false };
        } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      });
    }
    return null;
  }

  async update({ scope = 'personal', residentId, item_id, ...updates }) {
    const id = validateId(item_id, 'item ID');
    let existing;
    try { existing = await this.read({ scope, residentId, item_id: id }); }
    catch (error) { throw markNotExecuted(error); }
    if (!existing) throw markNotExecuted(new Error('Space item not found'));
    if (scope === 'house' && existing.created_by_resident_id !== residentId) {
      throw markNotExecuted(new Error('Only the House Space item creator may modify this item'));
    }
    if (!existing.git_versioned) {
      const safeResidentId = validateId(residentId, 'resident ID');
      return this.#withEphemeralLock(safeResidentId, async () => {
        const file = path.join(this.ephemeralRoot, safeResidentId, `${id}.json`);
        let raw;
        try { raw = await fs.readFile(file, 'utf8'); }
        catch (error) { throw markNotExecuted(error); }
        let parsed;
        try { parsed = this.#readEphemeralItem(raw, safeResidentId, id); }
        catch (error) { throw markNotExecuted(error); }
        let now;
        try { now = this.#nowMs(); } catch (error) { throw markNotExecuted(error); }
        if (!parsed || parsed.expiresAtMs <= now) throw markNotExecuted(new Error('Space item not found'));
        let normalized;
        try { normalized = validateItem({
          title: updates.title ?? parsed.item.title,
          content: updates.content ?? parsed.item.content,
          tags: updates.tags ?? parsed.item.tags,
        }); } catch (error) { throw markNotExecuted(error); }
        const item = {
          ...parsed.item, title: normalized.title, content: normalized.content, tags: normalized.tags,
          description: updates.description === undefined ? parsed.item.description : String(updates.description).slice(0, 2000),
          updated_at: new Date().toISOString(), revision: parsed.item.revision + 1,
        };
        await fs.writeFile(file, JSON.stringify(item, null, 2), { mode: 0o600 });
        return { ...item, git_versioned: false };
      });
    }
    let normalized;
    try { normalized = validateItem({
      title: updates.title ?? existing.title,
      content: updates.content ?? existing.content,
      tags: updates.tags ?? existing.tags,
    }); } catch (error) { throw markNotExecuted(error); }
    const item = {
      ...existing, title: normalized.title, content: normalized.content, tags: normalized.tags,
      description: updates.description === undefined ? existing.description : String(updates.description).slice(0, 2000),
      updated_at: new Date().toISOString(), revision: existing.revision + 1,
    };
    const repo = this.#repoPath(scope, residentId);
    const relativePath = this.#itemPath(id);
    return this.#withRepoLock(repo, async () => {
      await this.#ensureRepo(repo);
      item.updated_by_resident_id = validateId(residentId, 'resident ID');
      await fs.writeFile(path.join(repo, relativePath), JSON.stringify(item, null, 2), { mode: 0o600 });
      const commit = await this.#commit(repo, relativePath, `Update ${item.kind}: ${item.title} [item:${id}] [resident:${residentId}]`, residentId);
      return { ...item, git_versioned: true, git_commit: commit };
    });
  }

  async delete({ scope = 'personal', residentId, item_id }) {
    const id = validateId(item_id, 'item ID');
    let existing;
    try { existing = await this.read({ scope, residentId, item_id: id }); }
    catch (error) { throw markNotExecuted(error); }
    if (!existing) return { deleted: false };
    if (scope === 'house' && existing.created_by_resident_id !== residentId) {
      throw markNotExecuted(new Error('Only the House Space item creator may delete this item'));
    }
    if (!existing.git_versioned) {
      const safeResidentId = validateId(residentId, 'resident ID');
      return this.#withEphemeralLock(safeResidentId, async () => {
        const file = path.join(this.ephemeralRoot, safeResidentId, `${id}.json`);
        let info;
        try { info = await fs.lstat(file); }
        catch (error) { if (error.code === 'ENOENT') return { deleted: false }; throw markNotExecuted(error); }
        if (info.isSymbolicLink() || !info.isFile()) throw markNotExecuted(new Error('Disposable scratch path is not a regular file'));
        let raw;
        try { raw = await fs.readFile(file, 'utf8'); } catch (error) { throw markNotExecuted(error); }
        let parsed;
        try { parsed = this.#readEphemeralItem(raw, safeResidentId, id); }
        catch (error) { throw markNotExecuted(error); }
        if (!parsed) return { deleted: false };
        await fs.unlink(file);
        return { deleted: true, git_versioned: false };
      });
    }
    const repo = this.#repoPath(scope, residentId);
    const relativePath = this.#itemPath(id);
    return this.#withRepoLock(repo, async () => {
      await this.#git(repo, ['rm', '--quiet', '--', relativePath]);
      await execFile('git', ['commit', '--quiet', '--only', '-m', `Delete ${existing.kind}: ${existing.title} [item:${id}] [resident:${residentId}]`, '--', relativePath], {
        cwd: repo, timeout: 15000, maxBuffer: 1024 * 1024,
        env: gitEnvironment(residentId),
      });
      const head = await this.#git(repo, ['rev-parse', 'HEAD']);
      return { deleted: true, git_versioned: true, git_commit: head.stdout.trim() };
    });
  }

  async search({ scope = 'personal', residentId, query, limit = 20 } = {}) {
    if (typeof query !== 'string' || query.trim().length < 2 || query.length > 200) {
      throw new Error('Space search query must be 2 to 200 characters');
    }
    const terms = query.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const items = await this.list({ scope, residentId, limit: 100 });
    return items.map(item => {
      const text = `${item.title} ${item.description} ${item.tags.join(' ')} ${item.content}`.toLocaleLowerCase();
      const matched = terms.filter(term => text.includes(term));
      return { ...item, relevance: { matched_terms: matched, score: matched.length, coverage: matched.length / terms.length } };
    }).filter(item => item.relevance.score > 0)
      .sort((a, b) => b.relevance.score - a.relevance.score || b.updated_at.localeCompare(a.updated_at))
      .slice(0, Number.isInteger(limit) ? Math.max(1, Math.min(50, limit)) : 20);
  }

  async history({ scope = 'personal', residentId, item_id, limit = 20 }) {
    if (!['personal', 'house'].includes(scope)) throw new Error('Space must be personal or house');
    const id = validateId(item_id, 'item ID');
    const safeResidentId = validateId(residentId, 'resident ID');
    const repo = this.#repoPath(scope, safeResidentId);
    const relativePath = this.#itemPath(id);
    return this.#withRepoLock(repo, async () => {
      const current = await this.read({ scope, residentId: safeResidentId, item_id: id });
      if (current && !current.git_versioned) {
        return {
          item_id: id, git_versioned: false, deleted: false, history: [],
          note: 'Disposable scratch notes are not stored in Git and have no version history.',
        };
      }
      const latest = current
        ? { item: current }
        : await this.#latestHistoricalItem(scope, safeResidentId, id, repo, relativePath);
      if (!latest) throw new Error('Space item not found');
      if (scope === 'house' && latest.item.created_by_resident_id !== safeResidentId) {
        throw new Error('House Space history is available only to the item creator');
      }
      const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 20;
      const { stdout } = await this.#git(repo, [
        'log', `-${safeLimit}`, '--format=%H%x09%aI%x09%an%x09%s', '--', relativePath,
      ]);
      return {
        item_id: id,
        git_versioned: true,
        deleted: !current,
        latest_revision: latest.item.revision,
        history: stdout.trim() ? stdout.trim().split('\\n').map(line => {
          const [commit, committed_at, author, ...message] = line.split('\\t');
          return { commit, committed_at, author, message: message.join('\\t') };
        }) : [],
      };
    });
  }


  async restoreVersion({ scope = 'personal', residentId, item_id, commit_sha }) {
    if (!['personal', 'house'].includes(scope)) {
      throw markNotExecuted(new Error('scope must be personal or house'));
    }
    const id = validateId(item_id, 'item ID');
    if (typeof commit_sha !== 'string' || !/^[a-f0-9]{40}$/i.test(commit_sha)) {
      throw markNotExecuted(new Error('A 40-character historical Git commit SHA is required'));
    }
    const requestedCommit = commit_sha.toLowerCase();
    const safeResidentId = validateId(residentId, 'resident ID');
    const repo = this.#repoPath(scope, safeResidentId);
    const relativePath = this.#itemPath(id);

    return this.#withRepoLock(repo, async () => {
      const current = await this.#readDurable(scope, safeResidentId, id);
      const latest = current
        ? { item: current.item }
        : await this.#latestHistoricalItem(scope, safeResidentId, id, repo, relativePath);
      if (!latest) {
        throw markNotExecuted(new Error('Only a durable Space item with retained Git history can be restored; disposable scratch has no version history'));
      }
      const item = latest.item;
      if (item.id !== id || item.scope !== scope ||
          (scope === 'personal' &&
            (item.resident_id !== safeResidentId || item.created_by_resident_id !== safeResidentId))) {
        throw markNotExecuted(new Error('Space item identity does not match its repository scope'));
      }
      if (scope === 'house' && item.created_by_resident_id !== safeResidentId) {
        throw markNotExecuted(new Error('Only the House Space item creator may restore its versions'));
      }
      if (!Number.isSafeInteger(item.revision) || item.revision < 1) {
        throw markNotExecuted(new Error('Stored Space item revision metadata is invalid'));
      }

      const { stdout: historyOutput } = await this.#git(repo, [
        'log', '-100', '--format=%H', '--', relativePath,
      ]);
      const itemCommits = historyOutput.trim().split('\\n').filter(Boolean);
      if (!itemCommits.includes(requestedCommit)) {
        throw markNotExecuted(new Error('The selected commit is not part of this item’s recent version history'));
      }

      let historicalRaw;
      try {
        ({ stdout: historicalRaw } = await this.#git(repo, [
          'show', requestedCommit + ':' + relativePath,
        ]));
      } catch {
        throw markNotExecuted(new Error('The selected commit does not contain item content; choose a version before deletion'));
      }
      let historical;
      try { historical = JSON.parse(historicalRaw); }
      catch { throw markNotExecuted(new Error('The selected historical Space version is not valid JSON')); }
      if (!historical || historical.id !== id || historical.scope !== scope ||
          historical.created_by_resident_id !== item.created_by_resident_id ||
          (scope === 'personal' && historical.resident_id !== safeResidentId) ||
          historical.kind !== item.kind) {
        throw markNotExecuted(new Error('The selected historical version does not match this Space item’s identity'));
      }
      const normalized = validateItem({
        title: historical.title,
        content: historical.content,
        tags: historical.tags,
      });
      const now = new Date(this.#nowMs()).toISOString();
      const restored = {
        ...item,
        title: normalized.title,
        content: normalized.content,
        description: String(historical.description ?? item.description ?? '').slice(0, 2000),
        tags: normalized.tags,
        updated_at: now,
        revision: item.revision + 1,
        updated_by_resident_id: safeResidentId,
      };
      await fs.mkdir(path.dirname(path.join(repo, relativePath)), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(repo, relativePath), JSON.stringify(restored, null, 2), {
        mode: 0o600,
        flag: current ? 'w' : 'wx',
      });
      const commit = await this.#commit(
        repo,
        relativePath,
        `Restore ${restored.kind}: ${restored.title} [item:${id}] [resident:${safeResidentId}] [from:${requestedCommit}]`,
        safeResidentId,
      );
      return {
        ...restored,
        git_versioned: true,
        git_commit: commit,
        restored_from_commit: requestedCommit,
        restored_after_delete: !current,
      };
    });
  }


  async publish({ residentId, item_id }) {
    let source;
    try { source = await this.read({ scope: 'personal', residentId, item_id }); }
    catch (error) { throw markNotExecuted(error); }
    if (!source) throw markNotExecuted(new Error('Personal Space item not found'));
    return this.create({
      scope: 'house', residentId, kind: source.kind, title: source.title, description: source.description,
      content: source.content, tags: source.tags,
      source: { scope: 'personal', resident_id: residentId, item_id: source.id, revision: source.revision },
    });
  }
}
