import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHouseEnvironment } from '../src/config/environment.js';

test('loads House environment values without overriding explicit process values', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'server.env');
  await writeFile(file, 'HOUSE_OWNER_API_KEY=file-secret\nHOUSE_HOST=127.0.0.1\n');
  await chmod(file, 0o600);

  const env = { HOUSE_OWNER_API_KEY: 'explicit-secret' };
  const result = loadHouseEnvironment({ env, configPath: file });

  assert.equal(result.loaded, true);
  assert.equal(result.loadedVariables, 1);
  assert.equal(env.HOUSE_OWNER_API_KEY, 'explicit-secret');
  assert.equal(env.HOUSE_HOST, '127.0.0.1');
});

test('supports export syntax, quoted values, and comments', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'server.env');
  await writeFile(file, 'export HOUSE_HOST="127.0.0.1"\nHOUSE_LABEL=My House # comment\n');
  await chmod(file, 0o600);

  const env = {};
  loadHouseEnvironment({ env, configPath: file });
  assert.equal(env.HOUSE_HOST, '127.0.0.1');
  assert.equal(env.HOUSE_LABEL, 'My House');
});

test('missing optional config file is not fatal', () => {
  const result = loadHouseEnvironment({ env: {}, configPath: '/tmp/house-config-does-not-exist/server.env' });
  assert.equal(result.loaded, false);
  assert.equal(result.reason, 'not-found');
});

test('repairs permissive House environment file permissions before loading secrets', async t => {
  if (process.platform === 'win32') {
    t.skip('Windows uses inherited filesystem ACLs rather than POSIX mode bits');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'house-config-permissions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'server.env');
  await writeFile(file, 'HOUSE_OWNER_API_KEY=private-secret\n');
  await chmod(file, 0o644);

  const env = {};
  const result = loadHouseEnvironment({ env, configPath: file });
  const fileStat = await (await import('node:fs/promises')).stat(file);
  assert.equal(result.loaded, true);
  assert.equal(env.HOUSE_OWNER_API_KEY, 'private-secret');
  assert.equal(fileStat.mode & 0o777, 0o600);
});
