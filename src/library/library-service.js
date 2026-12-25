/**
 * Owner-supplied House Library source and read-only inventory scanner.
 *
 * The configured root is owner-only configuration. Residents never receive
 * the filesystem root or a generic file path; their later reader APIs will
 * resolve catalog IDs through House-owned content services.
 */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateSharedDirectoryPath } from '../tool/directory-access.js';

const FORMAT_BY_EXTENSION = Object.freeze({
  '.epub': 'epub',
  '.txt': 'txt',
  '.mobi': 'mobi',
});
const MAX_SCAN_ENTRIES = 50_000;
const MAX_SCAN_DEPTH = 32;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_RELATIVE_PATH = 1024;

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) &&
    relative !== '..' && !path.isAbsolute(relative));
}

function pathsOverlap(left, right) {
  return isWithin(left, right) || isWithin(right, left);
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function safeTitle(relativePath) {
  return path.basename(relativePath, path.extname(relativePath))
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500) || 'Untitled';
}

async function fingerprintFile(absolutePath, rootPath, expectedStat, maxFileBytes = MAX_FILE_BYTES) {
  const resolved = await fs.realpath(absolutePath);
  if (!isWithin(rootPath, resolved)) {
    throw Object.assign(new Error('A Library source file resolved outside the selected root'), {
      code: 'LIBRARY_SOURCE_CHANGED',
    });
  }

  // O_NOFOLLOW prevents a final-component symlink from being followed where
  // the platform supports it. The opened descriptor is also compared with
  // the pre-open lstat so the fallback remains race-aware on other platforms.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const handle = await fs.open(absolutePath, flags);
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || !sameFile(expectedStat, openedStat)) {
      throw Object.assign(new Error('A Library source file changed before it could be read'), {
        code: 'LIBRARY_SOURCE_CHANGED',
      });
    }

    const hash = createHash('sha256');
    let bytes = 0;
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > maxFileBytes) {
        throw Object.assign(new Error('A Library source file exceeds the scan size limit'), {
          code: 'LIBRARY_FILE_TOO_LARGE',
        });
      }
      hash.update(chunk);
    }

    const afterStat = await fs.lstat(absolutePath);
    const afterRealPath = await fs.realpath(absolutePath);
    if (afterStat.isSymbolicLink() || !sameFile(expectedStat, afterStat) ||
        afterRealPath !== resolved || bytes !== expectedStat.size) {
      throw Object.assign(new Error('A Library source file changed while it was being fingerprinted'), {
        code: 'LIBRARY_SOURCE_CHANGED',
      });
    }

    return { fingerprint: hash.digest('hex'), size_bytes: bytes };
  } finally {
    await handle.close().catch(() => {});
  }
}

export class LibraryService {
  constructor({
    storage,
    protectedPaths = [],
    maxEntries = MAX_SCAN_ENTRIES,
    maxDepth = MAX_SCAN_DEPTH,
    maxFileBytes = MAX_FILE_BYTES,
    now = () => Date.now(),
  } = {}) {
    if (!storage) throw new TypeError('LibraryService requires House storage');
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_SCAN_ENTRIES) {
      throw new TypeError('Library maxEntries is invalid');
    }
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_SCAN_DEPTH) {
      throw new TypeError('Library maxDepth is invalid');
    }
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > MAX_FILE_BYTES) {
      throw new TypeError('Library maxFileBytes is invalid');
    }
    this.storage = storage;
    this.protectedPaths = [...protectedPaths];
    this.maxEntries = maxEntries;
    this.maxDepth = maxDepth;
    this.maxFileBytes = maxFileBytes;
    this.now = now;
    this.activeScan = null;
  }

  async #validateRoot(input) {
    let validated;
    try {
      validated = await validateSharedDirectoryPath(input, {
        protectedPaths: this.protectedPaths,
      });
    } catch (error) {
      if (/inside House-private storage, configuration, or model storage/i.test(error?.message || '')) {
        throw Object.assign(new Error(
          'The Library root cannot be inside House-private, configuration, model, or workspace storage',
        ), { code: 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH' });
      }
      throw error;
    }
    if (validated.excluded_paths.length > 0) {
      throw Object.assign(new Error(
        'The Library root cannot contain House-private, configuration, model, or workspace directories',
      ), { code: 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH' });
    }
    return validated.canonical_path;
  }

  #assertNoWorkspaceShareOverlap(canonicalRoot) {
    const overlap = (this.storage.listSharedDirectories?.() || []).find(directory =>
      typeof directory.canonical_path === 'string' &&
      pathsOverlap(canonicalRoot, path.resolve(directory.canonical_path)),
    );
    if (overlap) {
      throw Object.assign(new Error(
        'The Library root overlaps a registered shared directory. Keep the source separate so workspace tools cannot modify Library originals.',
      ), { code: 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY' });
    }
  }

  getOverview({ limit = 50, offset = 0 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library catalog pagination is invalid');
    }
    const source = this.storage.getLibrarySource();
    if (!source) {
      return {
        configured: false,
        source: null,
        summary: null,
        items: [],
        scans: [],
      };
    }
    return {
      configured: true,
      source,
      summary: this.storage.getLibrarySummary(source.root_path),
      items: this.storage.listLibraryItems(source.root_path, { limit, offset }),
      scans: this.storage.listLibraryScans(source.root_path, { limit: 10 }),
    };
  }


  #configuredSource() {
    const source = this.storage.getLibrarySource();
    if (!source) {
      throw Object.assign(new Error('The owner has not configured the House Library folder'), {
        code: 'LIBRARY_NOT_CONFIGURED',
      });
    }
    return source;
  }

  getLibrarianOverview() {
    const source = this.#configuredSource();
    const summary = this.storage.getLibrarySummary(source.root_path);
    const duplicates = this.storage.listLibraryDuplicateGroups(source.root_path, { limit: 100 });
    return {
      configured: true,
      summary,
      shelves: this.storage.listLibraryShelves(source.root_path),
      recent_scans: this.storage.listLibraryScans(source.root_path, { limit: 5 })
        .map(scan => ({
          id: scan.id,
          status: scan.status,
          started_at: scan.started_at,
          completed_at: scan.completed_at,
          item_count: scan.item_count,
          summary: scan.summary,
        })),
      duplicate_group_count: duplicates.length,
      duplicate_groups_truncated: duplicates.length === 100,
    };
  }

  searchCatalog({ query, limit = 25, offset = 0 } = {}) {
    const source = this.#configuredSource();
    return this.storage.searchLibraryItems(source.root_path, { query, limit, offset });
  }

  inspectCatalogItem(itemId) {
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    if (!item) {
      throw Object.assign(new Error('The requested Library catalog item was not found'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    return {
      item,
      metadata_history: this.storage.listLibraryMetadataEvents(source.root_path, itemId, { limit: 25 }),
    };
  }

  findDuplicates({ limit = 50 } = {}) {
    const source = this.#configuredSource();
    return this.storage.listLibraryDuplicateGroups(source.root_path, { limit });
  }

  updateMetadata({ itemId, updates, actorId } = {}) {
    const source = this.#configuredSource();
    return this.storage.updateLibraryItemMetadata({
      source_root: source.root_path,
      item_id: itemId,
      updates,
      actor_kind: 'resident',
      actor_id: actorId,
    });
  }

  curateShelf({ itemId, shelf, actorId } = {}) {
    const source = this.#configuredSource();
    return this.storage.curateLibraryItemShelf({
      source_root: source.root_path,
      item_id: itemId,
      curated_shelf: shelf,
      actor_kind: 'resident',
      actor_id: actorId,
    });
  }

  async configureSource({ path: requestedPath, actorId = 'house-owner' } = {}) {
    if (this.activeScan) {
      throw Object.assign(new Error('Wait for the active Library scan to finish before changing its source folder'), {
        code: 'LIBRARY_SCAN_IN_PROGRESS',
      });
    }
    const canonicalRoot = await this.#validateRoot(requestedPath);
    this.#assertNoWorkspaceShareOverlap(canonicalRoot);
    return this.storage.setLibrarySource({
      root_path: canonicalRoot,
      configured_by_id: actorId,
    });
  }

  async scan() {
    if (this.activeScan) return this.activeScan;
    const pending = this.#scanNow();
    this.activeScan = pending;
    try {
      return await pending;
    } finally {
      if (this.activeScan === pending) this.activeScan = null;
    }
  }

  async #scanNow() {
    const source = this.storage.getLibrarySource();
    if (!source) {
      throw Object.assign(new Error('Configure the owner-supplied Library folder before scanning'), {
        code: 'LIBRARY_NOT_CONFIGURED',
      });
    }

    const scanId = randomUUID();
    const startedAt = new Date(this.now()).toISOString();
    const rootPath = source.root_path;
    try {
      const canonicalRoot = await this.#validateRoot(rootPath);
      if (canonicalRoot !== rootPath) {
        throw Object.assign(new Error(
          'The configured Library folder now resolves to a different path. Re-select it in Admin before scanning.',
        ), { code: 'LIBRARY_ROOT_CHANGED' });
      }
      this.#assertNoWorkspaceShareOverlap(canonicalRoot);
      const { items, summary } = await this.#scanFiles(canonicalRoot);
      const completedAt = new Date(this.now()).toISOString();
      const scan = this.storage.recordLibraryScan({
        id: scanId,
        source_root: rootPath,
        status: 'completed',
        started_at: startedAt,
        completed_at: completedAt,
        items,
        summary,
        error: null,
      });
      return { source: this.storage.getLibrarySource(), scan, summary };
    } catch (error) {
      const normalizedError = ['ENOENT', 'ENOTDIR'].includes(error?.code)
        ? Object.assign(new Error(
            'The configured Library folder is no longer available. Re-select the folder in Admin before scanning.',
          ), { code: 'LIBRARY_ROOT_INVALID' })
        : error;
      const completedAt = new Date(this.now()).toISOString();
      this.storage.recordLibraryScan({
        id: scanId,
        source_root: rootPath,
        status: 'failed',
        started_at: startedAt,
        completed_at: completedAt,
        items: [],
        summary: {},
        error: String(normalizedError?.message || normalizedError).slice(0, 1000),
      });
      throw normalizedError;
    }
  }

  async #scanFiles(rootPath) {
    const rootStat = await fs.lstat(rootPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw Object.assign(new Error('The configured Library root is no longer a real directory'), {
        code: 'LIBRARY_ROOT_INVALID',
      });
    }
    const rootRealPath = await fs.realpath(rootPath);
    const items = [];
    const summary = {
      visited_entries: 0,
      epub: 0,
      txt: 0,
      mobi: 0,
      skipped_hidden: 0,
      skipped_symlinks: 0,
      skipped_unsupported: 0,
      skipped_too_large: 0,
      skipped_changed: 0,
    };

    const visit = async (absoluteDirectory, relativeDirectory, depth) => {
      if (depth > this.maxDepth) {
        throw Object.assign(new Error('The Library folder exceeds the maximum scan depth'), {
          code: 'LIBRARY_SCAN_LIMIT_REACHED',
        });
      }
      const beforeDirectory = await fs.lstat(absoluteDirectory);
      if (beforeDirectory.isSymbolicLink() || !beforeDirectory.isDirectory()) {
        summary.skipped_symlinks += 1;
        return;
      }
      const realDirectory = await fs.realpath(absoluteDirectory);
      if (!isWithin(rootRealPath, realDirectory)) {
        summary.skipped_symlinks += 1;
        return;
      }
      const entries = await fs.readdir(absoluteDirectory, { withFileTypes: true });
      const afterDirectory = await fs.lstat(absoluteDirectory);
      if (!sameFile(beforeDirectory, afterDirectory)) {
        throw Object.assign(new Error('A Library directory changed during scanning'), {
          code: 'LIBRARY_SOURCE_CHANGED',
        });
      }

      entries.sort((left, right) => left.name.localeCompare(right.name, undefined, {
        sensitivity: 'base',
      }));
      for (const entry of entries) {
        summary.visited_entries += 1;
        if (summary.visited_entries > this.maxEntries) {
          throw Object.assign(new Error('The Library folder exceeds the maximum scan entry count'), {
            code: 'LIBRARY_SCAN_LIMIT_REACHED',
          });
        }
        if (entry.name.startsWith('.')) {
          summary.skipped_hidden += 1;
          continue;
        }

        const absolutePath = path.join(absoluteDirectory, entry.name);
        const relativePath = path.posix.join(
          relativeDirectory.split(path.sep).filter(Boolean).join('/'),
          entry.name,
        );
        const stat = await fs.lstat(absolutePath);
        if (stat.isSymbolicLink()) {
          summary.skipped_symlinks += 1;
          continue;
        }
        if (stat.isDirectory()) {
          await visit(absolutePath, relativePath, depth + 1);
          continue;
        }
        if (!stat.isFile()) continue;

        const extension = path.extname(entry.name).toLowerCase();
        const format = FORMAT_BY_EXTENSION[extension];
        if (!format) {
          summary.skipped_unsupported += 1;
          continue;
        }
        if (relativePath.length > MAX_RELATIVE_PATH) {
          throw Object.assign(new Error('A Library relative path exceeds the supported length'), {
            code: 'LIBRARY_PATH_TOO_LONG',
          });
        }
        if (stat.size > this.maxFileBytes) {
          summary.skipped_too_large += 1;
          continue;
        }

        try {
          const fingerprint = await fingerprintFile(absolutePath, rootRealPath, stat, this.maxFileBytes);
          items.push({
            source_relative_path: relativePath,
            source_fingerprint: fingerprint.fingerprint,
            format,
            size_bytes: fingerprint.size_bytes,
            modified_at: new Date(stat.mtimeMs).toISOString(),
            title: safeTitle(relativePath),
            conversion_status: format === 'mobi' ? 'pending' : 'not_required',
          });
          summary[format] += 1;
        } catch (error) {
          if (error?.code === 'LIBRARY_FILE_TOO_LARGE') {
            summary.skipped_too_large += 1;
            continue;
          }
          if (['ELOOP', 'ENOENT', 'ENOTDIR', 'LIBRARY_SOURCE_CHANGED'].includes(error?.code)) {
            summary.skipped_changed += 1;
            continue;
          }
          throw error;
        }
      }
    };

    await visit(rootPath, '', 0);
    return { items, summary };
  }
}
