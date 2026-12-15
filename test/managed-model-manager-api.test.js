import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-managed-model-manager-'));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
  });
  server.port = 0;
  server.initialize = async function initializeForModelManagerTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };

  await server.start();
  const port = server.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.runtime = null;
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function attachManagedDaemon(server) {
  server.runtime = {
    inferenceMode: 'managed',
    inferenceBaseUrl: 'http://127.0.0.1:43123',
    inferenceDaemonSupervisor: {
      getStatus: () => ({ managed: true, state: 'running', models_directory: '/tmp/house-models' }),
    },
    stop: async () => {},
  };
  const calls = [];
  server.managedInferenceFetch = async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    calls.push({ pathname, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (pathname === '/api/tags') {
      return jsonResponse({
        models: [
          { name: 'qwen3:0.6b', size: 600_000_000, digest: 'default-digest', modified_at: '2026-12-01T00:00:00Z', details: { family: 'qwen3', parameter_size: '0.6B', quantization_level: 'Q4_K_M' } },
          { name: 'qwen3:4b', size: 4_000_000_000, digest: 'resident-digest', modified_at: '2026-12-02T00:00:00Z', details: { family: 'qwen3', parameter_size: '4B', quantization_level: 'Q4_K_M' } },
          { name: 'qwen3:3b', size: 3_000_000_000, digest: 'unused-digest', modified_at: '2026-12-03T00:00:00Z', details: { family: 'qwen3', parameter_size: '3B', quantization_level: 'Q4_K_M' } },
        ],
      });
    }
    if (pathname === '/api/ps') {
      return jsonResponse({ models: [{ name: 'qwen3:0.6b', context_length: 65536, size_vram: 500_000_000 }] });
    }
    if (pathname === '/api/show') {
      return jsonResponse({
        capabilities: ['completion', 'tools'],
        details: { family: 'qwen3', parameter_size: '4B', quantization_level: 'Q4_K_M' },
        model_info: { 'qwen3.context_length': 32768 },
      });
    }
    if (pathname === '/api/delete') return new Response(null, { status: 200 });
    if (pathname === '/api/pull') {
      return new Response(
        '{"status":"pulling manifest"}\n{"status":"downloading","digest":"sha256:abc","total":100,"completed":50}\n{"status":"success"}\n',
        { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
      );
    }
    throw new Error('Unexpected House Ollama request: ' + pathname);
  };
  return calls;
}

test('managed model manager is owner-authenticated and unavailable in external mode', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const endpoint = baseUrl + '/api/v1/inference/managed/models';

  const unauthorized = await fetch(endpoint);
  assert.equal(unauthorized.status, 401);
  const unauthorizedPullStatus = await fetch(baseUrl + '/api/v1/inference/managed/models/pull');
  assert.equal(unauthorizedPullStatus.status, 401);
  const unauthorizedPullStart = await fetch(baseUrl + '/api/v1/inference/managed/models/pull', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3:4b' }),
  });
  assert.equal(unauthorizedPullStart.status, 401);

  const external = await fetch(endpoint, { headers: { 'X-API-Key': TEST_OWNER_API_KEY } });
  assert.equal(external.status, 409);
  assert.match((await external.json()).error, /House-managed Ollama daemon is not running/);
});

test('managed model inventory marks defaults, resident assignments, and loaded state', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const calls = attachManagedDaemon(server);
  server.storage.createResident({
    id: 'model-manager-resident',
    name: 'Model Manager Resident',
    system_prompt: 'Test resident',
    state: { configuration: { model: 'ollama/qwen3:4b' } },
  });

  const response = await fetch(baseUrl + '/api/v1/inference/managed/models', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.provider, 'house-ollama');
  assert.equal(result.data.models_directory, '/tmp/house-models');

  const models = Object.fromEntries(result.data.models.map(model => [model.name, model]));
  assert.equal(models['qwen3:0.6b'].loaded, true);
  assert.equal(models['qwen3:0.6b'].is_default, true);
  assert.equal(models['qwen3:0.6b'].removable, false);
  assert.match(models['qwen3:0.6b'].removal_blockers.join(' '), /loaded/);
  assert.equal(models['qwen3:4b'].assigned_residents[0], 'Model Manager Resident');
  assert.equal(models['qwen3:4b'].removable, false);
  assert.equal(models['qwen3:3b'].removable, true);
  assert.ok(calls.some(call => call.pathname === '/api/show'));
});

test('managed model removal refuses loaded or assigned models and deletes an unused model', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const calls = attachManagedDaemon(server);
  server.storage.createResident({
    id: 'model-manager-assigned',
    name: 'Assigned Resident',
    system_prompt: 'Test resident',
    state: { configuration: { model: 'ollama/qwen3:4b' } },
  });
  const endpoint = baseUrl + '/api/v1/inference/managed/models/delete';
  const headers = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };

  const loaded = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ model: 'qwen3:0.6b' }),
  });
  assert.equal(loaded.status, 409);
  assert.match((await loaded.json()).error, /Currently loaded/);

  const assigned = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ model: 'qwen3:4b' }),
  });
  assert.equal(assigned.status, 409);
  assert.match((await assigned.json()).error, /Assigned to/);

  const removed = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ model: 'qwen3:3b' }),
  });
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json()).data, { model: 'qwen3:3b', removed: true });
  assert.ok(calls.some(call => call.pathname === '/api/delete' && call.body?.model === 'qwen3:3b'));
});

async function waitForManagedPull(baseUrl, id, headers) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const response = await fetch(baseUrl + '/api/v1/inference/managed/models/pull/' + encodeURIComponent(id), { headers });
    const result = await response.json();
    if (!response.ok || result.success !== true) throw new Error(result.error || 'Could not read model pull job');
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(result.data.job.status)) {
      return result.data.job;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for House model pull to finish');
}

test('managed model pull cancellation is an explicit owner API action', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const normalFetch = attachManagedDaemon(server);
  const originalFetch = server.managedInferenceFetch;
  let requestStarted;
  const requestStartedPromise = new Promise(resolve => { requestStarted = resolve; });
  server.managedInferenceFetch = async (url, options = {}) => {
    if (new URL(url).pathname === '/api/pull') {
      requestStarted();
      const stream = new ReadableStream({
        start(controller) {
          options.signal.addEventListener('abort', () => {
            controller.error(new DOMException('The operation was aborted', 'AbortError'));
          }, { once: true });
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return originalFetch(url, options);
  };
  assert.ok(normalFetch);

  const headers = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const started = await fetch(baseUrl + '/api/v1/inference/managed/models/pull', {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'qwen3:32b' }),
  });
  assert.equal(started.status, 202);
  const startResult = await started.json();
  const jobId = startResult.data.job.id;
  await requestStartedPromise;

  const statusBeforeCancel = await fetch(
    baseUrl + '/api/v1/inference/managed/models/pull/' + encodeURIComponent(jobId),
    { headers },
  );
  assert.ok(['starting', 'pulling'].includes((await statusBeforeCancel.json()).data.job.status));

  const cancelled = await fetch(
    baseUrl + '/api/v1/inference/managed/models/pull/' + encodeURIComponent(jobId) + '/cancel',
    { method: 'POST', headers },
  );
  assert.equal(cancelled.status, 200);
  assert.ok(['cancelling', 'cancelled'].includes((await cancelled.json()).data.job.status));

  const terminal = await waitForManagedPull(baseUrl, jobId, headers);
  assert.equal(terminal.status, 'cancelled');
});

test('managed model pull starts a persistent House-owned job and exposes Ollama progress', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const calls = attachManagedDaemon(server);
  const headers = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const response = await fetch(baseUrl + '/api/v1/inference/managed/models/pull', {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'qwen3.5:4b' }),
  });
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.job.model, 'qwen3.5:4b');
  assert.ok(result.data.job.id);

  const completed = await waitForManagedPull(baseUrl, result.data.job.id, headers);
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.progress.status, 'success');
  assert.equal(completed.progress.digest, 'sha256:abc');
  assert.ok(calls.some(call => call.pathname === '/api/pull' && call.body?.model === 'qwen3.5:4b'));

  const statusResponse = await fetch(baseUrl + '/api/v1/inference/managed/models/pull', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  const status = await statusResponse.json();
  assert.equal(status.success, true);
  assert.equal(status.data.active_job, null);
  assert.equal(status.data.latest_job.status, 'succeeded');
  assert.equal(server.managedModelPullManager.hasActivePull(), false);
});
