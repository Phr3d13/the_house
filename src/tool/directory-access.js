/**
 * House-managed shared directory registry and resident access boundary.
 *
 * A resident never supplies a filesystem path. Tool arguments select a
 * registered directory by ID and use paths relative to that directory.
 * The registry grant is checked on every operation, independently of the
 * existing per-capability grant.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWorkspaceTools } from './workspace.js';

const LEGACY_DIRECTORY_ID = 'legacy-workspace';
const READ_CAPABILITIES = Object.freeze([
  'house_workspace_list',
  'house_workspace_read',
  'house_workspace_read_image',
  'house_workspace_search',
  'house_list_recent_changes',
]);
const BLOCKED_ROOT_SEGMENTS = new Set([
  'logs', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
  '.git', '.ssh', '.gnupg', '.config', '.cache', '.letta',
  'secrets', 'secret', 'credentials', 'credential', 'keys',
  'certs', 'certificates', 'auth', '__pycache__',
]);

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) &&
    relative !== '..' && !path.isAbsolute(relative));
}

function pathsOverlap(left, right) {
  return isWithin(left, right) || isWithin(right, left);
}

function normalizedPath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function canonicalProtectedPaths(values) {
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const resolved = path.resolve(value);
    try {
      result.push(await fs.realpath(resolved));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      result.push(resolved);
    }
  }
  return [...new Set(result.map(normalizedPath))];
}

/**
 * Validate an owner-selected absolute directory and return its canonical path.
 * Protected paths beneath a broader share are returned as exclusions; a share
 * rooted inside House-private storage/configuration is always rejected.
 */
export async function validateSharedDirectoryPath(input, { protectedPaths = [] } = {}) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096) {
    throw new Error('An absolute directory path of at most 4096 characters is required');
  }
  if (!path.isAbsolute(input)) {
    throw new Error('Directory paths must be absolute paths on the House host');
  }

  const requestedPath = path.resolve(input);
  const linkStat = await fs.lstat(requestedPath);
  if (linkStat.isSymbolicLink()) {
    throw new Error('A shared directory cannot be a symbolic link');
  }
  if (!linkStat.isDirectory()) {
    throw new Error('The selected shared path must be an existing directory');
  }

  const canonicalPath = await fs.realpath(requestedPath);
  if (canonicalPath === path.parse(canonicalPath).root) {
    throw new Error('The filesystem root cannot be registered as a shared directory');
  }
  const stat = await fs.stat(canonicalPath);
  if (!stat.isDirectory()) {
    throw new Error('The selected shared path is not a directory');
  }

  const segments = canonicalPath.split(path.sep).filter(Boolean);
  if (segments.some(segment => segment.startsWith('.') ||
      BLOCKED_ROOT_SEGMENTS.has(segment.toLowerCase()))) {
    throw new Error('House-private, hidden, dependency, generated, and credential directories cannot be shared as a root');
  }

  const protectedRoots = await canonicalProtectedPaths(protectedPaths);
  const canonical = normalizedPath(canonicalPath);
  for (const protectedRoot of protectedRoots) {
    if (isWithin(protectedRoot, canonical)) {
      throw new Error('A directory inside House-private storage, configuration, or model storage cannot be shared');
    }
  }

  const excludedPaths = protectedRoots.filter(protectedRoot =>
    protectedRoot !== canonical && isWithin(canonical, protectedRoot),
  );

  return {
    canonical_path: canonicalPath,
    excluded_paths: excludedPaths,
    modified_at: stat.mtime.toISOString(),
  };
}

function validateDirectoryName(name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
    throw new Error('Directory name must contain 1 to 80 characters');
  }
  return name.trim();
}

export class DirectoryAccessManager {
  constructor({ storage, protectedPaths = [] } = {}) {
    if (!storage) throw new TypeError('DirectoryAccessManager requires House storage');
    this.storage = storage;
    this.protectedPaths = [...protectedPaths];
  }

  async #validatePath(input) {
    return validateSharedDirectoryPath(input, { protectedPaths: this.protectedPaths });
  }

  #assertNoActiveOverlap(canonicalPath, ignoreId = null) {
    const candidate = normalizedPath(canonicalPath);
    const overlap = this.storage.listSharedDirectories().find(directory =>
      directory.id !== ignoreId &&
      directory.active === true &&
      pathsOverlap(candidate, normalizedPath(directory.canonical_path)),
    );
    if (overlap) {
      throw new Error(
        `This path overlaps the active “${overlap.name}” share. Disable that broader or nested share before registering overlapping roots.`,
      );
    }
  }

  /**
   * Import the old single workspace root once. Existing resident capability
   * settings are copied as the initial directory grants; no new grants are
   * enabled for residents who previously lacked workspace access.
   */
  async initializeLegacyWorkspace(rootDir) {
    try {
      const validated = await this.#validatePath(rootDir);
      const database = this.storage.getDatabase?.();
      let transactionStarted = false;
      try {
        if (database?.exec) {
          database.exec('BEGIN IMMEDIATE');
          transactionStarted = true;
        }
        // Recheck inside the transaction. The legacy record and its imported
        // capability-derived grants are committed atomically, so a crash
        // cannot leave a half-migrated root that future startups skip.
        if (this.storage.getSharedDirectory(LEGACY_DIRECTORY_ID)) {
          if (transactionStarted) database.exec('COMMIT');
          return { created: false, directory_id: LEGACY_DIRECTORY_ID };
        }
        const directory = this.storage.createSharedDirectory({
          id: LEGACY_DIRECTORY_ID,
          name: 'Existing workspace',
          canonical_path: validated.canonical_path,
          source: 'legacy_workspace',
        });
        const residents = this.storage.listResidents({ page: 1, perPage: 5000 }).data || [];
        let grantsCreated = 0;
        for (const resident of residents) {
          const canRead = READ_CAPABILITIES.some(capability =>
            this.storage.isResidentCapabilityEnabled(resident.id, capability),
          );
          const canWrite = ['house_workspace_write', 'house_workspace_write_markdown'].some(capability =>
            this.storage.isResidentCapabilityEnabled(resident.id, capability),
          );
          if (!canRead && !canWrite) continue;
          this.storage.setSharedDirectoryGrant(
            directory.id,
            resident.id,
            canWrite ? 'read_write' : 'read',
          );
          grantsCreated += 1;
        }
        if (transactionStarted) database.exec('COMMIT');
        return { created: true, directory_id: directory.id, grants_created: grantsCreated };
      } catch (error) {
        if (transactionStarted) {
          try { database.exec('ROLLBACK'); } catch {}
        }
        throw error;
      }
    } catch (error) {
      // A missing or newly protected legacy root must not prevent House startup.
      return { created: false, error: error.message };
    }
  }

  listOwnerView() {
    const residents = this.storage.listResidents({ page: 1, perPage: 5000 }).data || [];
    return {
      directories: this.storage.listSharedDirectories(),
      residents: residents.map(resident => ({
        id: resident.id,
        name: resident.name,
        status: resident.status,
      })),
    };
  }

  async createDirectory({ name, path: requestedPath } = {}) {
    const safeName = validateDirectoryName(name);
    const validated = await this.#validatePath(requestedPath);
    this.#assertNoActiveOverlap(validated.canonical_path);
    return this.storage.createSharedDirectory({
      name: safeName,
      canonical_path: validated.canonical_path,
      source: 'owner',
    });
  }

  updateDirectory(id, updates = {}) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('A directory ID is required');
    const current = this.storage.getSharedDirectory(id);
    if (!current) return null;
    const next = {};
    if (updates.name !== undefined) next.name = validateDirectoryName(updates.name);
    if (updates.active !== undefined) {
      if (typeof updates.active !== 'boolean') throw new Error('active must be a boolean');
      if (updates.active) this.#assertNoActiveOverlap(current.canonical_path, id);
      next.active = updates.active;
    }
    if (Object.keys(next).length === 0) throw new Error('Provide a directory name or active state to update');
    return this.storage.updateSharedDirectory(id, next);
  }

  deleteDirectory(id) {
    const current = this.storage.getSharedDirectory(id);
    if (!current) return false;
    if (current.source === 'legacy_workspace') {
      throw new Error('The existing workspace share is retained for migration history; disable it instead of deleting it');
    }
    return this.storage.deleteSharedDirectory(id);
  }

  setResidentGrant(directoryId, residentId, permission) {
    if (permission !== 'none' && permission !== 'read' && permission !== 'read_write') {
      throw new Error('permission must be none, read, or read_write');
    }
    return this.storage.setSharedDirectoryGrant(
      directoryId,
      residentId,
      permission === 'none' ? null : permission,
    );
  }

  async resolveResidentAccess(residentId, directoryId, { write = false } = {}) {
    const available = this.storage.listResidentSharedDirectories(residentId);
    let selectedId = directoryId;
    if (selectedId === undefined || selectedId === null || selectedId === '') {
      if (available.length === 0) {
        throw new Error('No shared directories have been granted to this resident');
      }
      if (available.length > 1) {
        const choices = available.map(item =>
          `${item.name} (directory_id: ${item.id}, access: ${item.permission})`,
        ).join('; ');
        return {
          selectionRequired: true,
          message: `Choose a shared directory by supplying directory_id. Available directories: ${choices}`,
        };
      }
      selectedId = available[0].id;
    }
    if (typeof selectedId !== 'string' || selectedId.length > 128) {
      throw new Error('directory_id must be the ID of a registered shared directory');
    }

    const directory = this.storage.getResidentSharedDirectory(selectedId, residentId);
    if (!directory) {
      throw new Error('This shared directory is unavailable or has not been granted to this resident');
    }
    if (write && directory.permission !== 'read_write') {
      throw new Error('This resident has read-only access to the selected directory');
    }

    const validated = await this.#validatePath(directory.canonical_path);
    if (normalizedPath(validated.canonical_path) !== normalizedPath(directory.canonical_path)) {
      throw new Error('The registered directory now resolves to a different path; an owner must review and register it again');
    }

    // The filesystem validation above is asynchronous. Read the grant again
    // afterwards so revocation or downgrade during that work is effective
    // before the operation is admitted.
    const confirmedGrant = this.storage.getResidentSharedDirectory(selectedId, residentId);
    if (!confirmedGrant) {
      throw new Error('This shared directory was revoked or disabled before the operation could begin');
    }
    if (write && confirmedGrant.permission !== 'read_write') {
      throw new Error('This resident has read-only access to the selected directory');
    }

    return {
      selectionRequired: false,
      directory: {
        id: confirmedGrant.id,
        name: confirmedGrant.name,
        permission: confirmedGrant.permission,
        canonical_path: confirmedGrant.canonical_path,
      },
      tools: createWorkspaceTools({
        rootDir: directory.canonical_path,
        expectedRoot: directory.canonical_path,
        excludedPaths: validated.excluded_paths,
      }),
    };
  }
}
