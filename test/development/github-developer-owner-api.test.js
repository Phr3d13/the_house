import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from '../helpers/server.js';

async function startIsolatedServer(t, developerOptions = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-developer-status-'));
  const server = new HouseServer({
    dataDir,
    ownerApiKey: TEST_OWNER_API_KEY,
    developerGithubToken: '',
    developerRepositories: [],
    ...developerOptions,
  });
  server.port = 0;
  server.initialize = async function initializeForDeveloperStatusTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };

  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

test('owner can inspect only the local resident developer configuration state', async t => {
  const secret = 'private-test-token-must-never-leave-the-server';
  const repoOwner = 'private-allowlist-owner';
  const repoName = 'private-allowlist-repository';
  const { baseUrl } = await startIsolatedServer(t, {
    developerGithubToken: secret,
    developerRepositories: [{ owner: repoOwner, name: repoName }],
  });

  const response = await fetch(`${baseUrl}/api/v1/developer/status`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(response.status, 200);
  const result = await response.json();

  assert.equal(result.success, true);
  assert.deepEqual(result.data, {
    configured: true,
    repository_count: 1,
    credential_present: true,
    capability: 'house_developer',
    verification: 'local_configuration_only',
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(repoOwner), false);
  assert.equal(serialized.includes(repoName), false);
});

test('developer configuration status is unavailable without owner authentication', async t => {
  const { baseUrl } = await startIsolatedServer(t, {
    developerGithubToken: 'private-test-token',
    developerRepositories: [{ owner: 'private-owner', name: 'private-repo' }],
  });

  const response = await fetch(`${baseUrl}/api/v1/developer/status`);
  assert.equal(response.status, 403);
});

test('owner status distinguishes an absent credential and repository allowlist', async t => {
  const { baseUrl } = await startIsolatedServer(t);

  const response = await fetch(`${baseUrl}/api/v1/developer/status`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(response.status, 200);
  const result = await response.json();

  assert.deepEqual(result.data, {
    configured: false,
    repository_count: 0,
    credential_present: false,
    capability: 'house_developer',
    verification: 'local_configuration_only',
  });
});

test('developer configuration status is read-only', async t => {
  const { baseUrl } = await startIsolatedServer(t);

  const response = await fetch(`${baseUrl}/api/v1/developer/status`, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
});
