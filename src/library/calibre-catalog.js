/**
 * Read-only adapter for Calibre's metadata.db catalogue.
 *
 * Calibre owns the folder layout. House uses the library UUID + book UUID
 * (and format) as a stable identity while continuing to verify and read the
 * actual format files through LibraryService.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_LIBRARY_SCAN_ITEMS } from './limits.js';

const SUPPORTED_FORMATS = new Set(['epub', 'txt', 'mobi']);
const MAX_CALIBRE_METADATA_TEXT = 500;

function calibreError(message, code = 'LIBRARY_CALIBRE_DATABASE_INVALID', cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

function hasColumns(database, tableName, requiredColumns) {
  const columns = new Set(database.prepare('PRAGMA table_info(' + tableName + ')')
    .all().map(column => column.name));
  return requiredColumns.every(column => columns.has(column));
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 900 ||
      value.startsWith('/') || value.includes('\\') || path.posix.isAbsolute(value)) {
    return false;
  }
  const segments = value.split('/');
  return segments.every(segment =>
    segment && segment !== '.' && segment !== '..' && !segment.includes('\0'));
}

function boundedText(value, limit = MAX_CALIBRE_METADATA_TEXT) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, limit) : null;
}

/**
 * Return null when the selected root is not a Calibre library. A present but
 * unreadable/unsupported metadata.db is an error: silently falling back to a
 * path-only scan could mark previously catalogued books missing.
 */
export async function readCalibreCatalog(rootPath) {
  const databasePath = path.join(rootPath, 'metadata.db');
  let stat;
  try {
    stat = await fs.lstat(databasePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw calibreError('House could not inspect the Calibre metadata database safely', undefined, error);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw calibreError('The Calibre metadata.db must be a regular file, not a symbolic link');
  }

  let database;
  let transactionOpen = false;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    database.exec('BEGIN');
    transactionOpen = true;

    const tables = new Set(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all().map(row => row.name));
    const requiredTables = ['library_id', 'books', 'data'];
    if (requiredTables.some(name => !tables.has(name)) ||
        !hasColumns(database, 'library_id', ['uuid']) ||
        !hasColumns(database, 'books', ['id', 'uuid', 'title', 'path']) ||
        !hasColumns(database, 'data', ['book', 'format', 'name'])) {
      throw calibreError('The metadata.db schema is not a supported Calibre library database');
    }

    const libraryRow = database.prepare(
      'SELECT uuid FROM library_id ORDER BY id LIMIT 1',
    ).get();
    const libraryUuid = boundedText(libraryRow?.uuid, 128);
    if (!libraryUuid) {
      throw calibreError('The Calibre database does not contain a valid library UUID');
    }

    const hasAuthors = tables.has('authors') && tables.has('books_authors_link') &&
      hasColumns(database, 'authors', ['id', 'name']) &&
      hasColumns(database, 'books_authors_link', ['book', 'author']);
    const hasSeries = tables.has('series') && tables.has('books_series_link') &&
      hasColumns(database, 'series', ['id', 'name']) &&
      hasColumns(database, 'books_series_link', ['book', 'series']);
    const hasIdentifiers = tables.has('identifiers') &&
      hasColumns(database, 'identifiers', ['book', 'type', 'val']);

    const creatorExpression = hasAuthors
      ? '(SELECT group_concat(a.name, \'; \') FROM books_authors_link AS bal ' +
        'JOIN authors AS a ON a.id = bal.author WHERE bal.book = b.id)'
      : 'NULL';
    const seriesExpression = hasSeries
      ? '(SELECT s.name FROM books_series_link AS bsl ' +
        'JOIN series AS s ON s.id = bsl.series WHERE bsl.book = b.id ' +
        'ORDER BY bsl.id LIMIT 1)'
      : 'NULL';

    const rows = database.prepare(
      'SELECT b.id AS book_id, b.uuid AS book_uuid, b.title AS title, ' +
      'b.path AS book_path, d.format AS format, d.name AS format_name, ' +
      creatorExpression + ' AS creator, ' + seriesExpression + ' AS series ' +
      'FROM books AS b JOIN data AS d ON d.book = b.id ' +
      'ORDER BY b.id, d.format LIMIT :limit',
    ).all({ ':limit': MAX_LIBRARY_SCAN_ITEMS + 1 });

    if (rows.length > MAX_LIBRARY_SCAN_ITEMS) {
      throw calibreError('The Calibre database exceeds House’s bounded Library catalog capacity',
        'LIBRARY_SCAN_LIMIT_REACHED');
    }

    const identifierQuery = hasIdentifiers
      ? database.prepare(
        'SELECT type, val FROM identifiers WHERE book = :book ORDER BY type LIMIT 20',
      )
      : null;
    const files = new Map();
    const bookIds = new Set();

    for (const row of rows) {
      const format = String(row.format || '').toLowerCase();
      if (!SUPPORTED_FORMATS.has(format)) continue;

      const bookPath = String(row.book_path || '');
      const formatName = String(row.format_name || '');
      if (!safeRelativePath(bookPath) ||
          !formatName || formatName === '.' || formatName === '..' ||
          formatName.includes('/') || formatName.includes('\\') ||
          formatName.startsWith('.')) {
        throw calibreError('The Calibre database contains an unsafe book or format path');
      }

      const relativePath = path.posix.join(bookPath, formatName + '.' + format);
      if (!safeRelativePath(relativePath) || relativePath.length > 1024) {
        throw calibreError('A Calibre book format path exceeds House’s supported path limits');
      }
      if (files.has(relativePath)) {
        throw calibreError('The Calibre database maps more than one format record to the same file');
      }

      const bookUuid = boundedText(row.book_uuid, 128);
      const bookId = Number(row.book_id);
      if (!Number.isSafeInteger(bookId) || bookId < 1) {
        throw calibreError('The Calibre database contains an invalid book ID');
      }

      const identifiers = identifierQuery
        ? identifierQuery.all({ ':book': bookId })
          .map(identifier => {
            const type = boundedText(identifier.type, 40);
            const value = boundedText(identifier.val, 240);
            return type && value ? type + ':' + value : null;
          })
          .filter(Boolean)
        : [];

      files.set(relativePath, {
        title: boundedText(row.title),
        creator: boundedText(row.creator),
        series: boundedText(row.series),
        identifiers: identifiers.slice(0, 20),
        identity: {
          library_uuid: libraryUuid,
          book_uuid: bookUuid,
          book_id: bookId,
          format,
        },
      });
      bookIds.add(bookId);
    }

    database.exec('COMMIT');
    transactionOpen = false;
    return {
      library_uuid: libraryUuid,
      book_count: bookIds.size,
      format_count: files.size,
      files,
    };
  } catch (error) {
    if (error?.code?.startsWith('LIBRARY_')) throw error;
    throw calibreError('House could not read the Calibre metadata database safely', undefined, error);
  } finally {
    if (database) {
      if (transactionOpen) {
        try { database.exec('ROLLBACK'); } catch {}
      }
      database.close();
    }
  }
}
