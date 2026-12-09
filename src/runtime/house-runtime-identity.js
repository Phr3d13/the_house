/**
 * House-owned installation and runtime-instance identity.
 *
 * These identifiers belong to House, not to a particular runtime adapter or
 * inference provider. Backend process supervisors may use them as ownership
 * evidence, but do not define or persist their meaning.
 */
import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';

function resolveHouseDataDir(dataDir = './data') {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('A House data directory is required');
  }
  return path.resolve(dataDir);
}

function getIdentityFilePath(dataDir = './data') {
  return path.join(resolveHouseDataDir(dataDir), '.house-identity');
}

/**
 * Get or atomically create the stable identity for one House installation.
 * @returns {Promise<string>}
 */
export async function getHouseIdentity(dataDir = './data') {
  const identityFile = getIdentityFilePath(dataDir);
  await fs.mkdir(path.dirname(identityFile), { recursive: true, mode: 0o700 });

  try {
    const existingId = (await fs.readFile(identityFile, 'utf8')).trim();
    if (existingId) return existingId;
    throw new Error(`House identity file is empty: ${identityFile}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Publish only a fully-written file. A concurrent caller that loses the
  // hard-link race reads the winner's complete identity, never an empty file.
  const newId = `house-${randomUUID()}`;
  const tempFile = `${identityFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempFile, newId, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      await fs.link(tempFile, identityFile);
      return newId;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const winnerId = (await fs.readFile(identityFile, 'utf8')).trim();
      if (!winnerId) throw new Error(`House identity file is empty: ${identityFile}`);
      return winnerId;
    }
  } finally {
    await fs.unlink(tempFile).catch(() => {});
  }
}

/**
 * Create a unique runtime-instance identifier for one House startup.
 * @param {string|null} houseIdentity - Stable House installation identity.
 */
export function getHouseRuntimeId(houseIdentity = null) {
  const identity = houseIdentity || 'unknown';
  return `house-runtime-${Date.now()}-${randomUUID()}-${identity.substring(0, 8)}`;
}
