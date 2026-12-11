/**
 * House-managed resident Personal Space and shared House Space.
 *
 * Durable items are stored in isolated Git repositories: one repository per
 * resident and one repository for House Space. Disposable scratch notes live
 * outside Git and expire automatically. Git is invoked with fixed argument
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

function validateId(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function validateItem(input) {
  if (!input || typeof input !== 'object') throw new Error('Item input is required');
  if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > MAX_TITLE) {
    throw new Error(`Title is required and must be at most ${MAX_TITLE} characters`);
  }
  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > MAX_CONTENT) {
    throw new Error(`Content is required and must be at most ${MAX_CONTENT} characters`);
  }
  const tags = input.tags ?? [];
  if (!Array.isArray(tags) || tags.length > MAX_TAGS ||
      tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 80)) {
    throw new Error('Tags must be an array of at most 30 non-empty strings (80 characters each)');
  }
  return { title: input.title.trim(), content: input.content, tags: [...new Set(tags.map(tag => tag.trim()))] };
}

export class ResidentSpaces {
  constructor({ dataDir }) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('ResidentSpaces requires a House data directory');
    this.root = path.resolve(dataDir, 'spaces');
    this.gitRoot = path.join(this.root, 'git');
    this.ephemeralRoot = path.join(this.root, 'ephemeral');
    this.repoQueues = new Map();
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired().catch(error => console.warn('[House spaces] Disposable-note cleanup failed:', error.message));
    }, 30 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  #repoPath(scope, residentId) {
    if (scope === 'house') return path.join(this.gitRoot, 'house');
    if (scope !== 'personal') throw new Error('Space must be personal or house');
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

  async create({ scope = 'personal', residentId, kind = 'document', ...input }) {
    const normalized = validateItem(input);
    if (!['document', 'scratch'].includes(kind)) throw new Error('Item kind must be document or scratch');
    if (input.disposable === true && (scope !== 'personal' || kind !== 'scratch')) {
      throw new Error('Only private Personal Space scratch notes can be disposable');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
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
      item.expires_at = new Date(Date.now() + ttlHours * 3600000).toISOString();
      const directory = path.join(this.ephemeralRoot, validateId(residentId, 'resident ID'));
      await fs.mkdir(this.ephemeralRoot, { recursive: true, mode: 0o700 });
      await fs.chmod(this.ephemeralRoot, 0o700);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.chmod(directory, 0o700);
      await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify(item, null, 2), { flag: 'wx', mode: 0o600 });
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

  async cleanupExpired() {
    let residents = [];
    try {
      residents = await fs.readdir(this.ephemeralRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    let removed = 0;
    for (const entry of residents) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,100}$/.test(entry.name)) continue;
      const before = await fs.readdir(path.join(this.ephemeralRoot, entry.name)).catch(() => []);
      await this.#purgeExpired(entry.name);
      const after = await fs.readdir(path.join(this.ephemeralRoot, entry.name)).catch(() => []);
      removed += Math.max(0, before.length - after.length);
    }
    return removed;
  }

  stop() {
    clearInterval(this.cleanupTimer);
  }

  async #purgeExpired(residentId) {
    const directory = path.join(this.ephemeralRoot, validateId(residentId, 'resident ID'));
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(directory, entry.name);
      try {
        const item = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!item.expires_at || Date.parse(item.expires_at) <= now) await fs.rm(file, { force: true });
      } catch { await fs.rm(file, { force: true }); }
    }
  }

  async list({ scope = 'personal', residentId, kind, limit = 30 } = {}) {
    const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 30;
    if (scope === 'personal') await this.#purgeExpired(residentId);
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
      const directory = path.join(this.ephemeralRoot, validateId(residentId, 'resident ID'));
      try {
        for (const name of await fs.readdir(directory)) {
          if (!name.endsWith('.json')) continue;
          try {
            const item = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
            if (!kind || item.kind === kind) ephemeral.push({ ...item, git_versioned: false });
          } catch {}
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return [...durable, ...ephemeral].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, safeLimit);
  }

  async read({ scope = 'personal', residentId, item_id }) {
    const id = validateId(item_id, 'item ID');
    if (scope === 'personal') await this.#purgeExpired(residentId);
    const durable = await this.#readDurable(scope, residentId, id);
    if (durable) return { ...durable.item, git_versioned: true };
    if (scope === 'personal') {
      const file = path.join(this.ephemeralRoot, validateId(residentId, 'resident ID'), `${id}.json`);
      try { return { ...JSON.parse(await fs.readFile(file, 'utf8')), git_versioned: false }; }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }
    return null;
  }

  async update({ scope = 'personal', residentId, item_id, ...updates }) {
    const id = validateId(item_id, 'item ID');
    const existing = await this.read({ scope, residentId, item_id: id });
    if (!existing) throw new Error('Space item not found');
    if (scope === 'house' && existing.created_by_resident_id !== residentId) {
      throw new Error('Only the House Space item creator may modify this item');
    }
    const normalized = validateItem({
      title: updates.title ?? existing.title,
      content: updates.content ?? existing.content,
      tags: updates.tags ?? existing.tags,
    });
    const item = {
      ...existing, title: normalized.title, content: normalized.content, tags: normalized.tags,
      description: updates.description === undefined ? existing.description : String(updates.description).slice(0, 2000),
      updated_at: new Date().toISOString(), revision: existing.revision + 1,
    };
    if (!existing.git_versioned) {
      const file = path.join(this.ephemeralRoot, validateId(residentId, 'resident ID'), `${id}.json`);
      await fs.writeFile(file, JSON.stringify(item, null, 2), { mode: 0o600 });
      return { ...item, git_versioned: false };
    }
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
    const existing = await this.read({ scope, residentId, item_id: id });
    if (!existing) return { deleted: false };
    if (scope === 'house' && existing.created_by_resident_id !== residentId) {
      throw new Error('Only the House Space item creator may delete this item');
    }
    if (!existing.git_versioned) {
      await fs.rm(path.join(this.ephemeralRoot, validateId(residentId, 'resident ID'), `${id}.json`), { force: true });
      return { deleted: true, git_versioned: false };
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
    const id = validateId(item_id, 'item ID');
    const current = await this.read({ scope, residentId, item_id: id });
    if (!current) throw new Error('Space item not found');
    if (!current.git_versioned) {
      return { item_id: id, git_versioned: false, history: [], note: 'Disposable scratch notes are not stored in Git and have no version history.' };
    }
    const repo = this.#repoPath(scope, residentId);
    const relativePath = this.#itemPath(id);
    const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 20;
    const { stdout } = await this.#git(repo, [
      'log', `-${safeLimit}`, '--format=%H%x09%aI%x09%an%x09%s', '--', relativePath,
    ]);
    return {
      item_id: id,
      git_versioned: true,
      history: stdout.trim() ? stdout.trim().split('\n').map(line => {
        const [commit, committed_at, author, ...message] = line.split('\t');
        return { commit, committed_at, author, message: message.join('\t') };
      }) : [],
    };
  }

  async publish({ residentId, item_id }) {
    const source = await this.read({ scope: 'personal', residentId, item_id });
    if (!source) throw new Error('Personal Space item not found');
    return this.create({
      scope: 'house', residentId, kind: source.kind, title: source.title, description: source.description,
      content: source.content, tags: source.tags,
      source: { scope: 'personal', resident_id: residentId, item_id: source.id, revision: source.revision },
    });
  }
}
