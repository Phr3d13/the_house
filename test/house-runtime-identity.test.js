import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { getHouseIdentity, getHouseRuntimeId } from '../src/runtime/house-runtime-identity.js';

test('House identity is stable for a data directory and isolated across directories', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'house-identity-'));
  try {
    const first = await getHouseIdentity(root);
    const second = await getHouseIdentity(root);
    const other = await getHouseIdentity(path.join(root, 'other'));
    assert.match(first, /^house-[0-9a-f-]{36}$/i);
    assert.equal(second, first);
    assert.notEqual(other, first);
    const stat = await fs.stat(path.join(root, '.house-identity'));
    assert.equal(stat.isFile(), true);
    assert.equal(stat.mode & 0o777, 0o600);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runtime-instance identity changes while retaining the House identity prefix', () => {
  const houseIdentity = 'house-12345678-1234-1234-1234-123456789abc';
  const first = getHouseRuntimeId(houseIdentity);
  const second = getHouseRuntimeId(houseIdentity);
  assert.notEqual(first, second);
  assert.match(first, /^house-runtime-\d+-[0-9a-f-]{36}-house-12345678$/i);
});

test('House identity rejects an invalid data directory', async () => {
  await assert.rejects(() => getHouseIdentity('  '), /House data directory is required/);
});
