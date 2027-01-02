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
import { TextDecoder } from 'node:util';
import { validateSharedDirectoryPath } from '../tool/directory-access.js';
import { extractEpubCover, extractEpubMetadata, extractEpubPublication, extractEpubText, sliceEpubText } from './epub-reader.js';
import { MobiConverter } from './mobi-converter.js';
import { MAX_LIBRARY_SCAN_ENTRIES, MAX_LIBRARY_SCAN_ITEMS } from './limits.js';
import { readCalibreCatalog } from './calibre-catalog.js';

const FORMAT_BY_EXTENSION = Object.freeze({
  '.epub': 'epub',
  '.txt': 'txt',
  '.mobi': 'mobi',
});
const MAX_SCAN_DEPTH = 32;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_EMBEDDED_EPUB_METADATA_BYTES = 64 * 1024 * 1024;
const MAX_MOBI_CONVERSION_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_RELATIVE_PATH = 1024;

const MAX_READER_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_READER_EPUB_BYTES = 64 * 1024 * 1024;
const MAX_READER_CHUNK_CHARACTERS = 16_000;
const MAX_COVER_CACHE_IMAGE_BYTES = 8 * 1024 * 1024;
const COVER_CACHE_KEY_PATTERN = /^([a-f0-9]{64})\.([a-f0-9]{64})\.(jpg|png)$/;
const MAX_LIBRARY_CATALOG_PREVIEW_CHARS = 400;

function boundedCatalogText(value, limit = MAX_LIBRARY_CATALOG_PREVIEW_CHARS) {
  if (typeof value !== 'string') return value ?? null;
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

function readerItemProjection(item) {
  const folderShelf = item.source_relative_path.split('/').slice(0, -1).join('/') || 'Unfiled';
  return {
    id: item.id,
    title: boundedCatalogText(item.title, 300),
    creator: boundedCatalogText(item.creator, 200),
    language: boundedCatalogText(item.language, 64),
    series: boundedCatalogText(item.series, 200),
    // Discovery results stay small; inspect retrieves full metadata for one exact item.
    description: boundedCatalogText(item.description, MAX_LIBRARY_CATALOG_PREVIEW_CHARS),
    format: item.format,
    size_bytes: item.size_bytes,
    availability: item.availability,
    shelf: boundedCatalogText(item.curated_shelf || folderShelf, 240),
    source_modified_at: item.source_modified_at,
    readable_format: item.format === 'mobi' && item.conversion_status === 'ready'
      ? 'epub' : item.format,
    conversion_status: item.conversion_status,
    cover_available: Boolean(item.cover_cache_key),
  };
}

function countCodePoints(value) {
  let count = 0;
  for (let index = 0; index < value.length; count += 1) {
    index += value.codePointAt(index) > 0xffff ? 2 : 1;
  }
  return count;
}

function sliceCodePoints(value, offset, limit) {
  let index = 0;
  let position = 0;
  while (index < value.length && position < offset) {
    index += value.codePointAt(index) > 0xffff ? 2 : 1;
    position += 1;
  }
  const start = index;
  let count = 0;
  while (index < value.length && count < limit) {
    index += value.codePointAt(index) > 0xffff ? 2 : 1;
    count += 1;
  }
  return { text: value.slice(start, index), next_offset: position + count };
}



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

async function fingerprintFile(
  absolutePath,
  rootPath,
  expectedStat,
  maxFileBytes = MAX_FILE_BYTES,
  captureBytesLimit = 0,
) {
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
    const capturedChunks = captureBytesLimit > 0 && expectedStat.size <= captureBytesLimit
      ? []
      : null;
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
      if (capturedChunks) capturedChunks.push(Buffer.from(chunk));
    }

    const afterStat = await fs.lstat(absolutePath);
    const afterRealPath = await fs.realpath(absolutePath);
    if (afterStat.isSymbolicLink() || !sameFile(expectedStat, afterStat) ||
        afterRealPath !== resolved || bytes !== expectedStat.size) {
      throw Object.assign(new Error('A Library source file changed while it was being fingerprinted'), {
        code: 'LIBRARY_SOURCE_CHANGED',
      });
    }

    return {
      fingerprint: hash.digest('hex'),
      size_bytes: bytes,
      captured_bytes: capturedChunks ? Buffer.concat(capturedChunks) : null,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

export class LibraryService {
  constructor({
    storage,
    protectedPaths = [],
    maxEntries = MAX_LIBRARY_SCAN_ENTRIES,
    maxDepth = MAX_SCAN_DEPTH,
    maxFileBytes = MAX_FILE_BYTES,
    now = () => Date.now(),
    dataDir = './data',
    ebookConvertPath,
    converter = null,
  } = {}) {
    if (!storage) throw new TypeError('LibraryService requires House storage');
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_LIBRARY_SCAN_ENTRIES) {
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
    this.coverCacheDirectory = path.resolve(dataDir, 'library-cache', 'covers');
    this.converter = converter || new MobiConverter({
      cacheDirectory: path.resolve(dataDir, 'library-cache', 'converted'),
      executable: ebookConvertPath || undefined,
      now,
    });
    if (!this.converter || typeof this.converter.getStatus !== 'function' ||
        typeof this.converter.convert !== 'function' || typeof this.converter.read !== 'function') {
      throw new TypeError('Library converter must provide status, convert, and read operations');
    }
    this.activeScan = null;
    this.activeConversions = new Map();
    this.activeCoverReads = 0;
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
      items: this.storage.listLibraryItems(source.root_path, { limit, offset })
        .map(({ cover_cache_key, ...item }) => ({
          ...item,
          cover_available: Boolean(cover_cache_key),
        })),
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

  getLibrarianOverview({ shelfLimit = 50, shelfOffset = 0 } = {}) {
    const source = this.#configuredSource();
    const summary = this.storage.getLibrarySummary(source.root_path);
    const shelfPage = this.storage.listLibraryShelves(source.root_path, {
      limit: shelfLimit, offset: shelfOffset,
    });
    const duplicates = this.storage.listLibraryDuplicateGroups(source.root_path, { limit: 100 });
    return {
      configured: true,
      summary,
      shelves: shelfPage.shelves,
      shelf_total: shelfPage.total,
      shelf_limit: shelfPage.limit,
      shelf_offset: shelfPage.offset,
      shelf_has_more: shelfPage.has_more,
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
    const result = this.storage.searchLibraryItems(source.root_path, { query, limit, offset });
    return {
      ...result,
      items: result.items.map(({
        cover_cache_key, identifiers, metadata_provenance: _metadataProvenance, ...item
      }) => ({
        ...item,
        source_relative_path: boundedCatalogText(item.source_relative_path, 400),
        title: boundedCatalogText(item.title, 300),
        creator: boundedCatalogText(item.creator, 200),
        language: boundedCatalogText(item.language, 64),
        series: boundedCatalogText(item.series, 200),
        description: boundedCatalogText(item.description, MAX_LIBRARY_CATALOG_PREVIEW_CHARS),
        identifiers: Array.isArray(identifiers)
          ? identifiers.slice(0, 10).map(value => boundedCatalogText(value, 120))
          : [],
        // Full provenance and identifier metadata remains available on exact-item inspect.
        cover_available: Boolean(cover_cache_key),
      })),
    };
  }

  getConversionToolStatus({ refresh = false } = {}) {
    return this.converter.getStatus({ refresh });
  }

  async convertMobiItem(itemId) {
    if (typeof itemId !== 'string' || !itemId.trim() || itemId.length > 100) {
      throw new TypeError('A Library item ID is required for MOBI conversion');
    }
    if (this.activeScan) {
      throw Object.assign(new Error('Wait for the active Library scan to finish before converting a book'), {
        code: 'LIBRARY_SCAN_IN_PROGRESS',
      });
    }
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    if (!item || item.availability !== 'present') {
      throw Object.assign(new Error('The requested Library item is not currently available'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    if (item.format !== 'mobi') {
      throw Object.assign(new Error('Only inventoried MOBI books can be converted by this operation'), {
        code: 'LIBRARY_FORMAT_NOT_SUPPORTED',
      });
    }
    if (item.size_bytes > MAX_MOBI_CONVERSION_INPUT_BYTES) {
      throw Object.assign(new Error('This MOBI exceeds the bounded 128 MiB conversion input limit'), {
        code: 'LIBRARY_CONVERSION_INPUT_INVALID',
      });
    }
    if (this.activeConversions.has(itemId)) return this.activeConversions.get(itemId);

    const pending = (async () => {
      try {
        const sourceBytes = await this.#readVerifiedSourceBytes(
          source, item, MAX_MOBI_CONVERSION_INPUT_BYTES,
        );
        const result = await this.converter.convert({
          sourceBytes,
          sourceFingerprint: item.source_fingerprint,
        });
        // Recheck the original after conversion. A replacement during the
        // subprocess run must never publish a derivative for a stale catalog row.
        await this.#readVerifiedSourceBytes(source, item, MAX_MOBI_CONVERSION_INPUT_BYTES);
        const current = this.storage.getLibraryItem(source.root_path, itemId);
        if (!current || current.availability !== 'present' ||
            current.source_fingerprint !== item.source_fingerprint) {
          throw Object.assign(new Error('The MOBI source changed during conversion; scan the Library again'), {
            code: 'LIBRARY_SOURCE_CHANGED',
          });
        }
        const updated = this.storage.setLibraryConversionStatus({
          source_root: source.root_path,
          item_id: itemId,
          source_fingerprint: item.source_fingerprint,
          status: 'ready',
        });
        return {
          item: readerItemProjection(updated),
          conversion: { status: 'ready', tool_version: result.tool_version, cached: result.cached },
        };
      } catch (error) {
        if (!['LIBRARY_CONVERTER_UNAVAILABLE', 'LIBRARY_SOURCE_CHANGED', 'LIBRARY_ITEM_UNAVAILABLE'].includes(error?.code)) {
          this.storage.setLibraryConversionStatus({
            source_root: source.root_path,
            item_id: itemId,
            source_fingerprint: item.source_fingerprint,
            status: 'failed',
          });
        }
        throw error;
      }
    })();
    this.activeConversions.set(itemId, pending);
    try {
      return await pending;
    } finally {
      if (this.activeConversions.get(itemId) === pending) this.activeConversions.delete(itemId);
    }
  }


  getReaderOverview({
    limit = 50, offset = 0, shelfLimit = 50, shelfOffset = 0,
  } = {}) {
    const source = this.#configuredSource();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library reader pagination is invalid');
    }
    const summary = this.storage.getLibrarySummary(source.root_path);
    const shelfPage = this.storage.listLibraryShelves(source.root_path, {
      limit: shelfLimit, offset: shelfOffset,
    });
    const items = this.storage.listLibraryReaderItems(source.root_path, { limit, offset })
      .map(readerItemProjection);
    return {
      configured: true,
      summary: { present: Number(summary.present || 0) },
      shelves: shelfPage.shelves,
      shelf_total: shelfPage.total,
      shelf_limit: shelfPage.limit,
      shelf_offset: shelfPage.offset,
      shelf_has_more: shelfPage.has_more,
      items,
      limit,
      offset,
      has_more: offset + items.length < Number(summary.present || 0),
    };
  }

  searchReaderCatalog({ query, limit = 25, offset = 0 } = {}) {
    const result = this.searchCatalog({ query, limit, offset });
    return {
      ...result,
      items: result.items
        .filter(item => item.availability === 'present')
        .map(readerItemProjection),
    };
  }

  async #readVerifiedSourceBytes(source, item, maxBytes) {
    let handle = null;
    try {
      const canonicalRoot = await this.#validateRoot(source.root_path);
      if (canonicalRoot !== source.root_path) {
        throw Object.assign(new Error('The configured Library root changed'), { code: 'LIBRARY_SOURCE_CHANGED' });
      }
      this.#assertNoWorkspaceShareOverlap(canonicalRoot);
      const rootRealPath = await fs.realpath(canonicalRoot);
      const segments = item.source_relative_path.split('/');
      if (!segments.length || segments.some(segment =>
        !segment || segment === '.' || segment === '..' || segment.includes('\\') ||
        segment.startsWith('.'))) {
        throw Object.assign(new Error('The catalog source path is invalid'), { code: 'LIBRARY_SOURCE_CHANGED' });
      }
      let absolutePath = canonicalRoot;
      let expectedStat = null;
      let resolvedPath = null;
      for (let index = 0; index < segments.length; index += 1) {
        absolutePath = path.join(absolutePath, segments[index]);
        const stat = await fs.lstat(absolutePath);
        if (stat.isSymbolicLink() ||
            (index < segments.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
          throw Object.assign(new Error('The catalog source is no longer a regular file'), { code: 'LIBRARY_SOURCE_CHANGED' });
        }
        const realPath = await fs.realpath(absolutePath);
        if (!isWithin(rootRealPath, realPath)) throw Object.assign(new Error('The catalog source escaped its selected root'), { code: 'LIBRARY_SOURCE_CHANGED' });
        if (index === segments.length - 1) {
          expectedStat = stat;
          resolvedPath = realPath;
        }
      }
      if (!expectedStat || expectedStat.size !== item.size_bytes ||
          expectedStat.size > maxBytes) {
        throw Object.assign(new Error('The catalog source changed after the last scan'), { code: 'LIBRARY_SOURCE_CHANGED' });
      }
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
      handle = await fs.open(absolutePath, flags);
      const openedStat = await handle.stat();
      if (!openedStat.isFile() || !sameFile(expectedStat, openedStat)) {
        throw Object.assign(new Error('The catalog source changed while opening'), { code: 'LIBRARY_SOURCE_CHANGED' });
      }
      const boundedBuffer = Buffer.alloc(expectedStat.size + 1);
      let bytesRead = 0;
      while (bytesRead < boundedBuffer.length) {
        const result = await handle.read(
          boundedBuffer, bytesRead, boundedBuffer.length - bytesRead, bytesRead,
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead !== expectedStat.size) {
        throw Object.assign(new Error('The catalog source size changed while reading'), { code: 'LIBRARY_SOURCE_CHANGED' });
      }
      const bytes = boundedBuffer.subarray(0, bytesRead);
      const afterStat = await fs.lstat(absolutePath);
      const afterRealPath = await fs.realpath(absolutePath);
      if (afterStat.isSymbolicLink() || !sameFile(expectedStat, afterStat) ||
          afterRealPath !== resolvedPath || bytes.length !== item.size_bytes ||
          createHash('sha256').update(bytes).digest('hex') !== item.source_fingerprint) {
        throw Object.assign(new Error('The catalog source changed while reading'), { code: 'LIBRARY_SOURCE_CHANGED' });
      }
      return bytes;
    } finally {
      await handle?.close().catch(() => {});
    }
  }


  async #ensureCoverCacheDirectory() {
    const parent = path.dirname(this.coverCacheDirectory);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const parentStat = await fs.lstat(parent);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw Object.assign(new Error('The private Library cache directory is unsafe'), {
        code: 'LIBRARY_COVER_CACHE_UNAVAILABLE',
      });
    }
    await fs.chmod(parent, 0o700);
    await fs.mkdir(this.coverCacheDirectory, { recursive: true, mode: 0o700 });
    const cacheStat = await fs.lstat(this.coverCacheDirectory);
    if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) {
      throw Object.assign(new Error('The private Library cover cache is unsafe'), {
        code: 'LIBRARY_COVER_CACHE_UNAVAILABLE',
      });
    }
    await fs.chmod(this.coverCacheDirectory, 0o700);
  }

  async #readCoverCache(cacheKey, expectedDigest) {
    if (typeof cacheKey !== 'string' || !COVER_CACHE_KEY_PATTERN.test(cacheKey) ||
        typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
      return null;
    }
    const filePath = path.join(this.coverCacheDirectory, cacheKey);
    let before;
    try {
      before = await fs.lstat(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (before.isSymbolicLink() || !before.isFile()) {
      throw Object.assign(new Error('A Library cover cache entry is not a regular file'), {
        code: 'LIBRARY_COVER_CACHE_UNAVAILABLE',
      });
    }
    if (before.size < 1 || before.size > MAX_COVER_CACHE_IMAGE_BYTES) return null;

    let handle;
    try {
      handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
      const opened = await handle.stat();
      if (!opened.isFile() || !sameFile(before, opened)) return null;
      const buffer = Buffer.alloc(before.size + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await handle.read(
          buffer, bytesRead, buffer.length - bytesRead, bytesRead,
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      const after = await fs.lstat(filePath);
      if (after.isSymbolicLink() || !sameFile(before, after) ||
          bytesRead !== before.size) return null;
      const bytes = buffer.subarray(0, bytesRead);
      if (createHash('sha256').update(bytes).digest('hex') !== expectedDigest) return null;
      return bytes;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async #writeCoverCache(cacheKey, bytes, digest) {
    await this.#ensureCoverCacheDirectory();
    const filePath = path.join(this.coverCacheDirectory, cacheKey);
    const existing = await this.#readCoverCache(cacheKey, digest);
    if (existing) return;

    try {
      const stat = await fs.lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw Object.assign(new Error('A Library cover cache target is not a regular file'), {
          code: 'LIBRARY_COVER_CACHE_UNAVAILABLE',
        });
      }
      await fs.unlink(filePath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    const temporaryPath = path.join(this.coverCacheDirectory, '.' + randomUUID() + '.tmp');
    let handle;
    try {
      handle = await fs.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temporaryPath, filePath);
      await fs.chmod(filePath, 0o600);
    } catch (error) {
      await handle?.close().catch(() => {});
      await fs.unlink(temporaryPath).catch(() => {});
      throw Object.assign(new Error('House could not write the private Library cover cache'), {
        code: 'LIBRARY_COVER_CACHE_UNAVAILABLE',
        cause: error,
      });
    }
  }

  async #pruneCoverCache() {
    await this.#ensureCoverCacheDirectory();
    const source = this.#configuredSource();
    const referenced = new Set(this.storage.listLibraryCoverCacheKeys(source.root_path));
    const entries = await fs.readdir(this.coverCacheDirectory);
    for (const name of entries) {
      const isCacheEntry = COVER_CACHE_KEY_PATTERN.test(name);
      const isAbandonedTemporary = /^\.[0-9a-f-]{36}\.tmp$/.test(name);
      if ((!isCacheEntry || referenced.has(name)) && !isAbandonedTemporary) continue;
      const filePath = path.join(this.coverCacheDirectory, name);
      try {
        const stat = await fs.lstat(filePath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        // Do not race an in-flight extraction. Temporary files older than a
        // day are abandoned remnants from a process that did not finish.
        if (isAbandonedTemporary && stat.mtimeMs > this.now() - 24 * 60 * 60 * 1000) continue;
        await fs.unlink(filePath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }

  async readCoverItem(options = {}) {
    if (this.activeScan) {
      throw Object.assign(new Error('Wait for the active Library scan to finish before reading a cover'), {
        code: 'LIBRARY_SCAN_IN_PROGRESS',
      });
    }
    this.activeCoverReads += 1;
    try {
      return await this.#readCoverItem(options);
    } finally {
      this.activeCoverReads -= 1;
    }
  }

  async #readCoverItem({ itemId } = {}) {
    if (typeof itemId !== 'string' || !itemId.trim() || itemId.length > 100) {
      throw new TypeError('A Library item ID is required to read its cover');
    }
    if (this.activeScan) {
      throw Object.assign(new Error('Wait for the active Library scan to finish before reading a cover'), {
        code: 'LIBRARY_SCAN_IN_PROGRESS',
      });
    }

    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    const convertedMobi = item?.format === 'mobi' && item.conversion_status === 'ready';
    if (!item || item.availability !== 'present' ||
        (item.format !== 'epub' && !convertedMobi)) {
      throw Object.assign(new Error('The requested Library cover is not currently available'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    if (!convertedMobi && item.size_bytes > MAX_READER_EPUB_BYTES) {
      throw Object.assign(new Error('This EPUB exceeds the bounded 64 MiB archive size limit'), {
        code: 'LIBRARY_EPUB_TOO_LARGE',
      });
    }

    try {
      let archiveBytes;
      if (convertedMobi) {
        await this.#readVerifiedSourceBytes(source, item, MAX_MOBI_CONVERSION_INPUT_BYTES);
        archiveBytes = await this.converter.read(item.source_fingerprint);
      } else {
        archiveBytes = await this.#readVerifiedSourceBytes(source, item, MAX_READER_EPUB_BYTES);
      }
      const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex');
      const inputKey = createHash('sha256')
        .update(item.source_fingerprint).update('\\0').update(archiveDigest).digest('hex');

      const cachedMatch = COVER_CACHE_KEY_PATTERN.exec(item.cover_cache_key || '');
      if (cachedMatch && cachedMatch[1] === inputKey) {
        await this.#ensureCoverCacheDirectory();
        const cached = await this.#readCoverCache(item.cover_cache_key, cachedMatch[2]);
        if (cached) {
          if (convertedMobi) {
            await this.#readVerifiedSourceBytes(source, item, MAX_MOBI_CONVERSION_INPUT_BYTES);
          } else {
            await this.#readVerifiedSourceBytes(source, item, MAX_READER_EPUB_BYTES);
          }
          const configuredSource = this.storage.getLibrarySource();
          const current = this.storage.getLibraryItem(source.root_path, itemId);
          if (!configuredSource || configuredSource.root_path !== source.root_path ||
              !current || current.availability !== 'present' ||
              current.source_fingerprint !== item.source_fingerprint) {
            throw Object.assign(new Error('The Library source changed while retrieving its cached cover'), {
              code: 'LIBRARY_SOURCE_CHANGED',
            });
          }
          return {
            bytes: cached,
            mime_type: cachedMatch[3] === 'jpg' ? 'image/jpeg' : 'image/png',
            etag: '"' + cachedMatch[2] + '"',
          };
        }
      }

      const cover = extractEpubCover(archiveBytes);
      if (!cover) {
        throw Object.assign(new Error('This EPUB does not contain a supported JPEG or PNG cover image'), {
          code: 'LIBRARY_COVER_NOT_FOUND',
        });
      }
      const coverDigest = createHash('sha256').update(cover.bytes).digest('hex');
      const cacheKey = inputKey + '.' + coverDigest + '.' + cover.extension;
      await this.#writeCoverCache(cacheKey, cover.bytes, coverDigest);

      // A scan or source replacement during extraction must not publish a
      // cache pointer for an obsolete catalogue fingerprint.
      if (convertedMobi) {
        await this.#readVerifiedSourceBytes(source, item, MAX_MOBI_CONVERSION_INPUT_BYTES);
      } else {
        await this.#readVerifiedSourceBytes(source, item, MAX_READER_EPUB_BYTES);
      }
      const configuredSource = this.storage.getLibrarySource();
      if (!configuredSource || configuredSource.root_path !== source.root_path) {
        throw Object.assign(new Error('The configured Library source changed while extracting its cover'), {
          code: 'LIBRARY_SOURCE_CHANGED',
        });
      }
      const current = this.storage.getLibraryItem(source.root_path, itemId);
      if (!current || current.availability !== 'present' ||
          current.source_fingerprint !== item.source_fingerprint) {
        throw Object.assign(new Error('The Library source changed while extracting its cover'), {
          code: 'LIBRARY_SOURCE_CHANGED',
        });
      }
      this.storage.setLibraryCoverCacheKey({
        source_root: source.root_path,
        item_id: itemId,
        source_fingerprint: item.source_fingerprint,
        cover_cache_key: cacheKey,
      });
      return {
        bytes: cover.bytes,
        mime_type: cover.mime_type,
        etag: '"' + coverDigest + '"',
      };
    } catch (error) {
      if (error?.code && String(error.code).startsWith('LIBRARY_')) throw error;
      const code = error?.code === 'ENOENT' ? 'LIBRARY_ITEM_NOT_FOUND' : 'LIBRARY_ITEM_UNAVAILABLE';
      throw Object.assign(new Error(
        code === 'LIBRARY_ITEM_NOT_FOUND'
          ? 'The requested Library cover source is no longer available'
          : 'House could not safely verify and extract this Library cover',
      ), { code });
    }
  }

  async readTextItem({ itemId, residentId = null, onProgressPersist = null, offset = 0, limit = 12_000 } = {}) {
    if (typeof itemId !== 'string' || !itemId.trim() ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000_000 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READER_CHUNK_CHARACTERS) {
      throw new TypeError('Library text reading parameters are invalid');
    }
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    if (!item || item.availability !== 'present') {
      throw Object.assign(new Error('The requested Library item is not currently available'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    if (item.format === 'epub' ||
        (item.format === 'mobi' && item.conversion_status === 'ready')) {
      const result = await this.readEpubItem({ itemId, offset, limit });
      return this.#recordResidentReaderProgress(residentId, item, result, onProgressPersist);
    }
    if (item.format !== 'txt') {
      throw Object.assign(new Error('This reader slice supports TXT and EPUB text; MOBI content is not supported'), {
        code: 'LIBRARY_FORMAT_NOT_SUPPORTED',
      });
    }
    if (item.size_bytes > MAX_READER_TEXT_BYTES) {
      throw Object.assign(new Error('This text item exceeds the bounded direct-reading size limit'), {
        code: 'LIBRARY_TEXT_TOO_LARGE',
      });
    }

    try {
      const bytes = await this.#readVerifiedSourceBytes(source, item, MAX_READER_TEXT_BYTES);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
      if (text.includes('\0')) throw new Error('The catalog item is not plain UTF-8 text');
      const totalCharacters = countCodePoints(text);
      if (offset > totalCharacters) {
        throw new RangeError('The requested text offset is beyond the end of this item');
      }
      const chunk = sliceCodePoints(text, offset, limit);
      return this.#recordResidentReaderProgress(residentId, item, {
        item: readerItemProjection(item),
        text: chunk.text,
        offset,
        next_offset: chunk.next_offset,
        total_characters: totalCharacters,
        done: chunk.next_offset >= totalCharacters,
        content_trust: 'untrusted_library_text',
      }, onProgressPersist);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw error;
      const code = error?.code === 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH'
        ? error.code
        : ['LIBRARY_SOURCE_CHANGED', 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY'].includes(error?.code)
          ? error.code
          : error?.code === 'ENOENT' ? 'LIBRARY_ITEM_NOT_FOUND' : 'LIBRARY_ITEM_UNAVAILABLE';
      const message = code === 'LIBRARY_ITEM_NOT_FOUND'
        ? 'The requested Library item is no longer available'
        : code === 'LIBRARY_SOURCE_CHANGED'
          ? 'The Library source changed after its last scan. Scan the Library again before reading this item.'
          : code === 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY'
            ? 'The Library root overlaps a registered shared directory and cannot be safely read.'
            : code === 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH'
              ? 'The Library source is inside protected House storage and cannot be read.'
              : 'House could not safely verify the Library source file. Check that it is available and readable.';
      throw Object.assign(new Error(message), { code });
    }
  }

  async listEpubChapters({ itemId } = {}) {
    if (typeof itemId !== 'string' || !itemId.trim()) {
      throw new TypeError('A Library item ID is required to list EPUB chapters');
    }
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    const convertedMobi = item?.format === 'mobi' && item.conversion_status === 'ready';
    if (!item || item.availability !== 'present' || (item.format !== 'epub' && !convertedMobi)) {
      throw Object.assign(new Error('The requested EPUB item is not currently available'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    if (!convertedMobi && item.size_bytes > MAX_READER_EPUB_BYTES) {
      throw Object.assign(new Error('This EPUB exceeds the bounded 64 MiB archive size limit'), {
        code: 'LIBRARY_EPUB_TOO_LARGE',
      });
    }

    try {
      if (convertedMobi) {
        // Cached derivatives remain usable only while the read-only source
        // still matches the fingerprint from the completed Library scan.
        await this.#readVerifiedSourceBytes(source, item, MAX_MOBI_CONVERSION_INPUT_BYTES);
      }
      const bytes = convertedMobi
        ? await this.converter.read(item.source_fingerprint)
        : await this.#readVerifiedSourceBytes(source, item, MAX_READER_EPUB_BYTES);
      const publication = extractEpubPublication(bytes);
      return {
        item: readerItemProjection(item),
        chapters: publication.chapters,
        total_characters: publication.total_characters,
        content_trust: 'untrusted_library_text',
      };
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError ||
          error?.code === 'LIBRARY_EPUB_INVALID') throw error;
      const code = error?.code === 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH'
        ? error.code
        : ['LIBRARY_SOURCE_CHANGED', 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY'].includes(error?.code)
          ? error.code
          : error?.code === 'ENOENT' ? 'LIBRARY_ITEM_NOT_FOUND' : 'LIBRARY_ITEM_UNAVAILABLE';
      const message = code === 'LIBRARY_ITEM_NOT_FOUND'
        ? 'The requested Library EPUB is no longer available'
        : code === 'LIBRARY_SOURCE_CHANGED'
          ? 'The Library source changed after its last scan. Scan the Library again before reading this EPUB.'
          : code === 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY'
            ? 'The Library root overlaps a registered shared directory and cannot be safely read.'
            : code === 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH'
              ? 'The Library source is inside protected House storage and cannot be read.'
              : 'House could not safely verify the Library source file. Check that it is available and readable.';
      throw Object.assign(new Error(message), { code });
    }
  }

  async readEpubItem({ itemId, offset = 0, limit = 12_000 } = {}) {
    if (typeof itemId !== 'string' || !itemId.trim() ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000_000 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READER_CHUNK_CHARACTERS) {
      throw new TypeError('Library EPUB reading parameters are invalid');
    }
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    const convertedMobi = item?.format === 'mobi' && item.conversion_status === 'ready';
    if (!item || item.availability !== 'present' || (item.format !== 'epub' && !convertedMobi)) {
      throw Object.assign(new Error('The requested EPUB item is not currently available'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    if (!convertedMobi && item.size_bytes > MAX_READER_EPUB_BYTES) {
      throw Object.assign(new Error('This EPUB exceeds the bounded 64 MiB archive size limit'), {
        code: 'LIBRARY_EPUB_TOO_LARGE',
      });
    }

    try {
      if (convertedMobi) {
        await this.#readVerifiedSourceBytes(source, item, MAX_MOBI_CONVERSION_INPUT_BYTES);
      }
      const bytes = convertedMobi
        ? await this.converter.read(item.source_fingerprint)
        : await this.#readVerifiedSourceBytes(source, item, MAX_READER_EPUB_BYTES);
      const text = extractEpubText(bytes);
      const chunk = sliceEpubText(text, offset, limit);
      return {
        item: readerItemProjection(item),
        text: chunk.text,
        offset,
        next_offset: chunk.next_offset,
        total_characters: chunk.total_characters,
        done: chunk.next_offset >= chunk.total_characters,
        content_trust: 'untrusted_library_text',
      };
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError ||
          error?.code === 'LIBRARY_EPUB_INVALID') throw error;
      const code = error?.code === 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH'
        ? error.code
        : ['LIBRARY_SOURCE_CHANGED', 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY'].includes(error?.code)
          ? error.code
          : error?.code === 'ENOENT' ? 'LIBRARY_ITEM_NOT_FOUND' : 'LIBRARY_ITEM_UNAVAILABLE';
      const message = code === 'LIBRARY_ITEM_NOT_FOUND'
        ? 'The requested Library EPUB is no longer available'
        : code === 'LIBRARY_SOURCE_CHANGED'
          ? 'The Library source changed after its last scan. Scan the Library again before reading this EPUB.'
          : code === 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY'
            ? 'The Library root overlaps a registered shared directory and cannot be safely read.'
            : code === 'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH'
              ? 'The Library source is inside protected House storage and cannot be read.'
              : 'House could not safely verify the Library source file. Check that it is available and readable.';
      throw Object.assign(new Error(message), { code });
    }
  }

  #recordResidentReaderProgress(residentId, item, result, onProgressPersist = null) {
    if (residentId === null || residentId === undefined) return result;
    if (typeof residentId !== 'string' || !residentId.trim()) {
      throw new TypeError('A valid resident ID is required to persist reading progress');
    }
    const previous = this.getReaderProgress(residentId, item.id);
    const sameSource = Boolean(previous && previous.source_changed !== true);
    const position = sameSource
      ? Math.max(previous.position, result.next_offset)
      : result.next_offset;
    const reachedEnd = result.done === true ||
      (sameSource && previous.status === 'reached_end' &&
        position >= result.total_characters);
    const status = sameSource && previous.status === 'completed'
      ? 'completed'
      : reachedEnd ? 'reached_end' : 'in_progress';
    if (typeof onProgressPersist === 'function') onProgressPersist();
    const progress = this.storage.setLibraryReadingProgress({
      resident_id: residentId,
      item_id: item.id,
      source_root: this.#configuredSource().root_path,
      source_fingerprint: item.source_fingerprint,
      position,
      status,
      reached_end: result.done === true,
    });
    return {
      ...result,
      reading_progress: {
        position: progress.position,
        status: progress.status,
        updated_at: progress.updated_at,
      },
    };
  }

  getReaderProgress(residentId, itemId) {
    const source = this.#configuredSource();
    return this.storage.getLibraryReadingProgress(residentId, itemId, source.root_path);
  }

  saveReaderProgress(residentId, itemId, position) {
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    return this.storage.setLibraryReadingProgress({
      resident_id: residentId,
      item_id: itemId,
      source_root: source.root_path,
      source_fingerprint: item?.source_fingerprint ?? null,
      position,
      status: 'in_progress',
    });
  }

  markReaderCompleted(residentId, itemId) {
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    if (!item || item.availability !== 'present') {
      throw Object.assign(new Error('The requested Library item is not currently available'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    const previous = this.getReaderProgress(residentId, itemId);
    return this.storage.setLibraryReadingProgress({
      resident_id: residentId,
      item_id: itemId,
      source_root: source.root_path,
      source_fingerprint: item.source_fingerprint,
      position: previous && previous.source_changed !== true ? previous.position : 0,
      status: 'completed',
    });
  }

  listReaderProgress(residentId, { limit = 50, offset = 0 } = {}) {
    return this.storage.listLibraryReadingProgress(residentId, {
      source_root: this.#configuredSource().root_path, limit, offset,
    });
  }

  listReaderBookmarks(residentId, { itemId = null, limit = 50, offset = 0 } = {}) {
    return this.storage.listLibraryBookmarks(residentId, {
      source_root: this.#configuredSource().root_path, item_id: itemId, limit, offset,
    });
  }

  saveReaderBookmark(residentId, itemId, position, label = '') {
    return this.storage.saveLibraryBookmark({
      resident_id: residentId, item_id: itemId, source_root: this.#configuredSource().root_path, position, label,
    });
  }

  deleteReaderBookmark(residentId, bookmarkId) {
    return this.storage.deleteLibraryBookmark(
      residentId, bookmarkId, this.#configuredSource().root_path,
    );
  }

  
  getUserReaderProgress(userId, itemId) {
    return this.storage.getUserLibraryReadingProgress(
      userId, itemId, this.#configuredSource().root_path,
    );
  }

  saveUserReaderProgress(userId, itemId, position) {
    return this.storage.setUserLibraryReadingProgress({
      user_id: userId, item_id: itemId,
      source_root: this.#configuredSource().root_path, position,
    });
  }

  listUserReaderProgress(userId, { limit = 50, offset = 0 } = {}) {
    return this.storage.listUserLibraryReadingProgress(userId, {
      source_root: this.#configuredSource().root_path, limit, offset,
    });
  }

  listUserReaderBookmarks(userId, { itemId = null, limit = 50, offset = 0 } = {}) {
    return this.storage.listUserLibraryBookmarks(userId, {
      source_root: this.#configuredSource().root_path, item_id: itemId, limit, offset,
    });
  }

  saveUserReaderBookmark(userId, itemId, position, label = '') {
    return this.storage.saveUserLibraryBookmark({
      user_id: userId, item_id: itemId,
      source_root: this.#configuredSource().root_path, position, label,
    });
  }

  deleteUserReaderBookmark(userId, bookmarkId) {
    return this.storage.deleteUserLibraryBookmark(
      userId, bookmarkId, this.#configuredSource().root_path,
    );
  }

  inspectCatalogItem(itemId) {
    const source = this.#configuredSource();
    const item = this.storage.getLibraryItem(source.root_path, itemId);
    if (!item) {
      throw Object.assign(new Error('The requested Library catalog item was not found'), {
        code: 'LIBRARY_ITEM_NOT_FOUND',
      });
    }
    const { cover_cache_key, ...catalogItem } = item;
    return {
      item: { ...catalogItem, cover_available: Boolean(cover_cache_key) },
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
    if (this.activeConversions.size > 0) {
      throw Object.assign(new Error('Wait for active MOBI conversions to finish before changing the Library source folder'), {
        code: 'LIBRARY_CONVERSION_IN_PROGRESS',
      });
    }
    if (this.activeCoverReads > 0) {
      throw Object.assign(new Error('Wait for active Library cover reads to finish before changing the Library source folder'), {
        code: 'LIBRARY_COVER_READ_IN_PROGRESS',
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
    if (this.activeCoverReads > 0) {
      throw Object.assign(new Error('Wait for active Library cover reads to finish before scanning the Library'), {
        code: 'LIBRARY_COVER_READ_IN_PROGRESS',
      });
    }
    if (this.activeConversions.size > 0) {
      throw Object.assign(new Error('Wait for active MOBI conversions to finish before scanning the Library'), {
        code: 'LIBRARY_CONVERSION_IN_PROGRESS',
      });
    }
    if (this.activeScan) return this.activeScan;
    const pending = this.#scanNow();
    this.activeScan = pending;
    try {
      const result = await pending;
      await this.#pruneCoverCache().catch(() => {});
      return result;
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
    const calibreCatalog = await readCalibreCatalog(rootPath);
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
      epub_metadata_unavailable: 0,
      ...(calibreCatalog ? {
        calibre_catalog: {
          books: calibreCatalog.book_count,
          format_records: calibreCatalog.format_count,
          matched_files: 0,
        },
      } : {}),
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
          const fingerprint = await fingerprintFile(
            absolutePath,
            rootRealPath,
            stat,
            this.maxFileBytes,
            format === 'epub' ? MAX_EMBEDDED_EPUB_METADATA_BYTES : 0,
          );
          const catalogMetadata = {
            title: safeTitle(relativePath),
            creator: null,
            language: null,
            series: null,
            description: null,
            identifiers: [],
            metadata_origin: 'filename',
            metadata_provenance: { source: 'filename' },
          };
          if (format === 'epub') {
            if (fingerprint.captured_bytes) {
              try {
                const embedded = extractEpubMetadata(fingerprint.captured_bytes);
                const extractedFields = Object.keys(embedded)
                  .filter(key => key !== 'package_path');
                if (extractedFields.length > 0) {
                  for (const field of extractedFields) catalogMetadata[field] = embedded[field];
                  catalogMetadata.metadata_origin = 'embedded';
                  catalogMetadata.metadata_provenance = {
                    source: 'epub_opf',
                    package_path: embedded.package_path,
                    extracted_fields: extractedFields,
                  };
                } else {
                  summary.epub_metadata_unavailable += 1;
                }
              } catch {
                // A broken/unsupported package must remain catalogued by its
                // filename; metadata extraction never makes a scan fail.
                summary.epub_metadata_unavailable += 1;
              }
            } else {
              summary.epub_metadata_unavailable += 1;
            }
          }

          // Calibre's database is authoritative for book-level metadata and
          // identity. House still fingerprints the actual file and resolves
          // it through the same safe reader path as every other Library item.
          const calibreRecord = calibreCatalog?.files.get(relativePath) || null;
          if (calibreRecord) {
            if (calibreRecord.title) catalogMetadata.title = calibreRecord.title;
            if (calibreRecord.creator) catalogMetadata.creator = calibreRecord.creator;
            if (calibreRecord.series) catalogMetadata.series = calibreRecord.series;
            catalogMetadata.identifiers = [...new Set([
              ...(catalogMetadata.identifiers || []),
              ...calibreRecord.identifiers,
            ])].slice(0, 20);
            const embeddedProvenance = catalogMetadata.metadata_provenance;
            catalogMetadata.metadata_provenance = {
              source: 'calibre_database',
              calibre: calibreRecord.identity,
              ...(embeddedProvenance?.source === 'epub_opf'
                ? { embedded: embeddedProvenance }
                : {}),
            };
            summary.calibre_catalog.matched_files += 1;
          }

          if (items.length >= MAX_LIBRARY_SCAN_ITEMS) {
            throw Object.assign(new Error(
              'The Library folder exceeds the maximum catalog item count',
            ), { code: 'LIBRARY_SCAN_LIMIT_REACHED' });
          }
          items.push({
            source_relative_path: relativePath,
            source_fingerprint: fingerprint.fingerprint,
            format,
            size_bytes: fingerprint.size_bytes,
            modified_at: new Date(stat.mtimeMs).toISOString(),
            ...catalogMetadata,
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
