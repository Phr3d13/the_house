import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

test('House version status is owner-only and supports a bounded manual refresh', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-version-api-'));
  const calls = [];
  const server = new HouseServer({
    dataDir: directory,
    versionStatus: {
      async getStatus(options) {
        calls.push(options);
        return {
          installed: { commit: '1111111111111111111111111111111111111111' },
          comparison: { status: 'update_available', commits_ahead: 2 },
          check_status: 'checked',
        };
      },
    },
  });
  server.port = 0;
  server.initialize = async function initializeForVersionTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };

  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const denied = await fetch(`${baseUrl}/api/v1/system/version`);
  assert.equal(denied.status, 401);

  const current = await fetch(`${baseUrl}/api/v1/system/version`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(current.status, 200);
  assert.equal(current.headers.get('cache-control'), 'no-store');
  assert.equal((await current.json()).data.comparison.commits_ahead, 2);
  assert.deepEqual(calls[0], { forceRefresh: false });

  const refreshed = await fetch(`${baseUrl}/api/v1/system/version?refresh=true`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(refreshed.status, 200);
  assert.deepEqual(calls[1], { forceRefresh: true });

  const unsupportedMethod = await fetch(`${baseUrl}/api/v1/system/version`, {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(unsupportedMethod.status, 405);
});
