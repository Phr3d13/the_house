import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { HouseServer } from '../src/server.js';
import { ModelSpaceInferenceAdapter } from '../src/model-space/inference-adapter.js';

function housePlatform() {
  return process.platform === 'win32' ? 'windows' : process.platform;
}

function houseArchitecture() {
  if (process.arch === 'x64') return 'amd64';
  if (process.arch === 'arm64') return 'arm64';
  if (process.arch === 'ia32') return '386';
  return process.arch;
}

function createRuntimeAdapter(binaryPath) {
  return {
    contractVersion: 1,
    adapterId: 'house-text-model-space-test',
    runtimeId: 'house-text-model-space-test-runtime',
    isInitialized: false,
    activeSessions: new Map(),
    inferenceDaemonSupervisor: {
      binaryPath,
      getStatus: () => ({ version: 'test-managed-runtime' }),
    },
    async initialize() { this.isInitialized = true; },
    async provisionResident(resident) {
      this.activeSessions.set(resident.id, { resident_id: resident.id });
      return { association: { resident_id: resident.id } };
    },
    async restoreResident(residentId) {
      this.activeSessions.set(residentId, { resident_id: residentId });
      return { association: { resident_id: residentId } };
    },
    async executeTurn() { return { content: 'unused model-space test response' }; },
    async deleteResident(residentId) { this.activeSessions.delete(residentId); },
    async stop() { this.isInitialized = false; this.activeSessions.clear(); },
  };
}

async function createFixture(t, { requestBodyTimeoutMs } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'house-model-space-http-'));
  const dataDir = join(root, 'data');
  const runtimeRoot = join(root, 'host-runtime');
  const hostPlatform = housePlatform();
  const hostArchitecture = houseArchitecture();
  const hostEntrypoint = hostPlatform === 'windows' ? 'ollama.exe' : 'ollama';
  const binaryPath = join(runtimeRoot, hostEntrypoint);
  await mkdir(join(runtimeRoot, 'lib', 'ollama'), { recursive: true });
  await writeFile(binaryPath, 'test House runtime executable');
  await writeFile(join(runtimeRoot, 'lib', 'ollama', 'libhouse-test.so'), 'test runtime library');

  const server = new HouseServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    // These tests intentionally exercise the plain loopback HTTP transport.
    // Do not inherit a developer machine's HOUSE_TLS_ENABLED setting.
    tlsEnabled: false,
    runtimeAdapter: createRuntimeAdapter(binaryPath),
    modelSpaceRuntimeRoot: join(root, 'staged-runtimes'),
    ...(requestBodyTimeoutMs !== undefined ? { requestBodyTimeoutMs } : {}),
  });
  await server.start();
  const address = server.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    if (server.isRunning || server.storage.db) await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { root, server, baseUrl, runtimeRoot: server.modelSpaceRuntimeRoot, hostPlatform, hostArchitecture };
}

function workerNode(platform, architecture, {
  models = [],
  gpuDevices = [],
  computeBackends = ['cpu'],
} = {}) {
  return {
    name: 'test-worker',
    worker_version: '0.3.0',
    platform,
    architecture,
    availability: 'available',
    capabilities: {
      cpu: { logical_processors: 4 },
      memory: { status: 'unknown' },
      gpu: { status: gpuDevices.length ? 'available' : 'unknown', devices: gpuDevices },
      compute: { available_backends: computeBackends },
      runtimes: {
        house: {
          status: 'available',
          engine: 'house-ollama',
          installed_models: models.map(name => ({ name, size_bytes: 1, loaded: false, capabilities: ['completion'] })),
          loaded_models: [],
        },
      },
    },
  };
}

async function enrollWorker(server, baseUrl, platform, architecture, options = {}) {
  const key = server.modelSpaceRegistry.createEnrollmentKey({ label: 'HTTP integration worker' });
  const response = await fetch(baseUrl + '/api/v1/model-space/enroll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollment_key: key.enrollment_key,
      node: workerNode(platform, architecture, options),
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

function createNdjsonReader(request) {
  const buffered = [];
  const waiters = [];
  let pending = '';
  let closedError = null;
  let responseSettled = false;
  let resolveResponse;
  let rejectResponse;
  const response = new Promise((resolve, reject) => {
    resolveResponse = value => {
      responseSettled = true;
      resolve(value);
    };
    rejectResponse = error => {
      responseSettled = true;
      reject(error);
    };
  });

  const deliver = message => {
    const waiter = waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      buffered.push(message);
    }
  };
  const fail = error => {
    if (closedError) return;
    closedError = error;
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };

  request.on('response', incoming => {
    resolveResponse(incoming);
    incoming.setEncoding('utf8');
    incoming.on('data', chunk => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) {
          try { deliver(JSON.parse(line)); }
          catch (error) { fail(error); }
        }
      }
    });
    incoming.on('error', fail);
    incoming.on('end', () => fail(new Error('House ended the worker stream')));
  });
  request.on('error', error => {
    fail(error);
    if (!responseSettled) rejectResponse(error);
  });

  return {
    response,
    nextMessage() {
      if (buffered.length) return Promise.resolve(buffered.shift());
      if (closedError) return Promise.reject(closedError);
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for a House worker stream message'));
        }, 5000);
        waiters.push(waiter);
      });
    },
  };
}

test('Model Space serves host and staged House runtimes using Go platform names', async t => {
  const fixture = await createFixture(t);
  const { server, baseUrl, root, hostPlatform, hostArchitecture, runtimeRoot } = fixture;

  const host = await enrollWorker(server, baseUrl, hostPlatform, hostArchitecture);
  const hostManifestResponse = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(host.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + host.node_token } },
  );
  assert.equal(hostManifestResponse.status, 200);
  const hostManifest = await hostManifestResponse.json();
  assert.equal(hostManifest.platform, hostPlatform);
  assert.equal(hostManifest.architecture, hostArchitecture);
  assert.ok(hostManifest.files.some(file => file.path === (hostPlatform === 'windows' ? 'ollama.exe' : 'ollama')));
  assert.equal(hostManifest.environment.num_parallel, '1');

  const targets = [
    ['linux', 'amd64'], ['linux', 'arm64'],
    ['windows', 'amd64'], ['windows', 'arm64'],
    ['darwin', 'amd64'], ['darwin', 'arm64'],
  ];
  const stagedTargets = targets.filter(([platform, architecture]) =>
    platform !== hostPlatform || architecture !== hostArchitecture);
  for (const [targetPlatform, targetArchitecture] of stagedTargets) {
    const stagedDir = join(runtimeRoot, targetPlatform + '-' + targetArchitecture);
    const stagedEntrypoint = targetPlatform === 'windows' ? 'ollama.exe' : 'ollama';
    const stagedBinary = Buffer.from('staged ' + targetPlatform + '/' + targetArchitecture + ' runtime');
    await mkdir(join(stagedDir, 'build', 'lib', 'ollama'), { recursive: true });
    await writeFile(join(stagedDir, stagedEntrypoint), stagedBinary);
    await writeFile(join(stagedDir, 'build', 'lib', 'ollama', 'libstaged-test.so'), 'staged library');
    const stagedHelperPath = join(stagedDir, 'build', 'lib', 'ollama', 'llama-server');
    await writeFile(stagedHelperPath, 'staged runtime helper');
    if (process.platform !== 'win32' && targetPlatform !== 'windows') {
      await chmod(stagedHelperPath, 0o755);
    }

    const staged = await enrollWorker(server, baseUrl, targetPlatform, targetArchitecture);
    const stagedPath = baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(staged.node_id)}/runtime`;
    const manifestResponse = await fetch(stagedPath, {
      headers: { Authorization: 'Bearer ' + staged.node_token },
    });
    assert.equal(manifestResponse.status, 200);
    const manifest = await manifestResponse.json();
    assert.equal(manifest.platform, targetPlatform);
    assert.equal(manifest.architecture, targetArchitecture);
    assert.equal(manifest.entrypoint, stagedEntrypoint);
    assert.match(manifest.runtime_id, new RegExp(targetPlatform + '-' + targetArchitecture));
    assert.ok(manifest.files.some(file => file.path === 'build/lib/ollama/libstaged-test.so'));
    const helperRecord = manifest.files.find(file => file.path === 'build/lib/ollama/llama-server');
    assert.ok(helperRecord, 'runtime manifest must include its helper executable');
    assert.equal(
      helperRecord.executable,
      process.platform !== 'win32' && targetPlatform !== 'windows',
    );

    const binaryRecord = manifest.files.find(file => file.path === stagedEntrypoint);
    assert.ok(binaryRecord, 'runtime manifest must include its entrypoint');
    assert.equal(binaryRecord.executable, targetPlatform !== 'windows');
    assert.equal(binaryRecord.sha256, createHash('sha256').update(stagedBinary).digest('hex'));
    const downloadResponse = await fetch(
      stagedPath + '/file?path=' + encodeURIComponent(binaryRecord.path),
      { headers: { Authorization: 'Bearer ' + staged.node_token } },
    );
    assert.equal(downloadResponse.status, 200);
    assert.deepEqual(Buffer.from(await downloadResponse.arrayBuffer()), stagedBinary);
  }

  const unsupported = await enrollWorker(server, baseUrl, hostPlatform, '386');
  const unsupportedResponse = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(unsupported.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + unsupported.node_token } },
  );
  assert.equal(unsupportedResponse.status, 409);
  assert.equal((await unsupportedResponse.json()).error, 'runtime_not_available');
});

test('Model Space materializes in-bundle runtime library symlinks safely', { skip: process.platform === 'win32' }, async t => {
  const fixture = await createFixture(t);
  const { server, baseUrl, root } = fixture;
  const libraryDir = join(root, 'host-runtime', 'lib', 'ollama');
  const targetBytes = Buffer.from('versioned llama common library');
  const targetName = 'libllama-common.so.1.0.0';
  const aliasName = 'libllama-common.so.1';
  await writeFile(join(libraryDir, targetName), targetBytes);
  await symlink(targetName, join(libraryDir, aliasName));

  const outsidePath = join(root, 'outside-runtime-library.so');
  await writeFile(outsidePath, 'must not be included');
  await symlink(outsidePath, join(libraryDir, 'liboutside.so'));

  const enrolled = await enrollWorker(server, baseUrl, fixture.hostPlatform, fixture.hostArchitecture);
  const manifestUrl = baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(enrolled.node_id)}/runtime`;
  const manifestResponse = await fetch(manifestUrl, {
    headers: { Authorization: 'Bearer ' + enrolled.node_token },
  });
  assert.equal(manifestResponse.status, 200, await manifestResponse.clone().text());
  const manifest = await manifestResponse.json();

  const aliasPath = 'lib/ollama/' + aliasName;
  const aliasRecord = manifest.files.find(file => file.path === aliasPath);
  assert.ok(aliasRecord, 'manifest must include the SONAME alias as a materialized file');
  assert.equal(aliasRecord.size_bytes, targetBytes.length);
  assert.equal(aliasRecord.sha256, createHash('sha256').update(targetBytes).digest('hex'));
  assert.equal(manifest.files.some(file => file.path === 'lib/ollama/liboutside.so'), false,
    'manifest must exclude symlinks that escape the runtime bundle');

  const fileResponse = await fetch(manifestUrl + '/file?path=' + encodeURIComponent(aliasPath), {
    headers: { Authorization: 'Bearer ' + enrolled.node_token },
  });
  assert.equal(fileResponse.status, 200, await fileResponse.clone().text());
  assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), targetBytes);
});

test('Model Space serves authenticated model manifests and resumable blob ranges', async t => {
  const fixture = await createFixture(t);
  const { server, baseUrl, root, hostPlatform, hostArchitecture } = fixture;
  const modelsDirectory = join(root, 'house-models');
  const config = Buffer.from('model config');
  const weights = Buffer.from('verified model weight bytes');
  const configDigest = 'sha256:' + createHash('sha256').update(config).digest('hex');
  const weightsDigest = 'sha256:' + createHash('sha256').update(weights).digest('hex');
  const blobDirectory = join(modelsDirectory, 'blobs');
  const manifestDirectory = join(modelsDirectory, 'manifests-v2', 'ollama.com', 'library', 'test-model');
  await mkdir(blobDirectory, { recursive: true });
  await mkdir(manifestDirectory, { recursive: true });
  await writeFile(join(blobDirectory, 'sha256-' + configDigest.slice(7)), config);
  await writeFile(join(blobDirectory, 'sha256-' + weightsDigest.slice(7)), weights);
  await writeFile(join(manifestDirectory, 'latest'), JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: { digest: configDigest, size: config.length },
    layers: [{ digest: weightsDigest, size: weights.length }],
  }));

  // Expose a deterministic managed model-store path without starting a second daemon.
  server.runtime.inferenceMode = 'managed';
  server.runtime.inferenceBaseUrl = 'http://127.0.0.1:11434';
  server.runtime.inferenceDaemonSupervisor.getStatus = () => ({
    state: 'running',
    version: '0.40.22',
    models_directory: modelsDirectory,
  });

  const enrolled = await enrollWorker(server, baseUrl, hostPlatform, hostArchitecture);
  const headers = { Authorization: 'Bearer ' + enrolled.node_token };
  const prefix = baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(enrolled.node_id)}/models/transfer`;
  server.managedInferenceFetch = async rawUrl => {
    const pathname = new URL(rawUrl).pathname;
    const payload = pathname.endsWith('/api/tags')
      ? { models: [{ name: 'test-model', size: config.length + weights.length, digest: weightsDigest }] }
      : pathname.endsWith('/api/ps')
        ? { models: [] }
        : { capabilities: ['completion'] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const catalogResponse = await fetch(prefix + '/catalog', { headers });
  assert.equal(catalogResponse.status, 200, await catalogResponse.clone().text());
  const catalog = await catalogResponse.json();
  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].name, 'test-model');
  assert.equal(catalog.models[0].size_bytes, config.length + weights.length);

  const manifestResponse = await fetch(prefix + '/manifest?model=test-model', { headers });
  assert.equal(manifestResponse.status, 200, await manifestResponse.clone().text());
  const plan = await manifestResponse.json();
  assert.equal(plan.model, 'test-model');
  assert.match(plan.transfer_id, /^[0-9a-f-]{36}$/i);
  assert.equal(plan.manifest_path, 'manifests-v2/ollama.com/library/test-model/latest');
  assert.equal(plan.blobs.length, 2);
  assert.equal(plan.total_bytes, config.length + weights.length);

  const blobResponse = await fetch(prefix + '/blob?digest=' + encodeURIComponent(weightsDigest) +
    '&transfer_id=' + encodeURIComponent(plan.transfer_id), {
      headers: { ...headers, Range: 'bytes=8-' },
    });
  assert.equal(blobResponse.status, 206);
  assert.equal(blobResponse.headers.get('content-range'), `bytes 8-${weights.length - 1}/${weights.length}`);
  assert.deepEqual(
    Buffer.from(await blobResponse.arrayBuffer()),
    weights.subarray(8),
  );

  const rejected = await fetch(prefix + '/manifest?model=test-model', {
    headers: { Authorization: 'Bearer invalid-worker-credential' },
  });
  assert.equal(rejected.status, 404);

  const ungrantedBlob = await fetch(prefix + '/blob?digest=' + encodeURIComponent(weightsDigest) +
    '&transfer_id=123e4567-e89b-42d3-a456-426614174000', { headers });
  assert.equal(ungrantedBlob.status, 404);
});

test('Model Space falls back to a staged CPU runtime when the preferred GPU package is unavailable', async t => {
  const { server, baseUrl, hostPlatform, hostArchitecture } = await createFixture(t);
  const enrolled = await enrollWorker(server, baseUrl, hostPlatform, hostArchitecture, {
    gpuDevices: [{ vendor: 'nvidia', backends: ['cuda', 'vulkan'] }],
    computeBackends: ['cpu', 'cuda', 'vulkan'],
  });
  const response = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(enrolled.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + enrolled.node_token } },
  );
  assert.equal(response.status, 200, await response.clone().text());
  const manifest = await response.json();
  assert.equal(manifest.backend, 'cpu');
  assert.match(manifest.selection_reason, /falling back to CPU/i);
});

test('Model Space selects a staged accelerated package when it is available', async t => {
  const { server, baseUrl, hostPlatform, hostArchitecture, runtimeRoot } = await createFixture(t);
  const platformRoot = join(runtimeRoot, hostPlatform + '-' + hostArchitecture);
  const cudaRoot = join(platformRoot, 'cuda');
  const entrypoint = hostPlatform === 'windows' ? 'ollama.exe' : 'ollama';
  await mkdir(join(cudaRoot, 'build', 'lib', 'ollama', 'cuda_v13'), { recursive: true });
  await writeFile(join(cudaRoot, entrypoint), 'staged CUDA runtime');
  await writeFile(join(cudaRoot, 'build', 'lib', 'ollama', 'cuda_v13', 'libggml-cuda.so'), 'CUDA backend');

  const enrolled = await enrollWorker(server, baseUrl, hostPlatform, hostArchitecture, {
    gpuDevices: [{ vendor: 'nvidia', backends: ['cuda', 'vulkan'] }],
    computeBackends: ['cpu', 'cuda', 'vulkan'],
  });
  const response = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(enrolled.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + enrolled.node_token } },
  );
  assert.equal(response.status, 200, await response.clone().text());
  const manifest = await response.json();
  assert.equal(manifest.backend, 'cuda');
  assert.equal(manifest.runtime_id.includes('-cuda-'), true);
  assert.ok(manifest.files.some(file => file.path === 'build/lib/ollama/cuda_v13/libggml-cuda.so'));
});

test('Model Space detects CPU and CUDA in a combined flat Windows runtime bundle', async t => {
  const { server, baseUrl, runtimeRoot } = await createFixture(t);
  const platformRoot = join(runtimeRoot, 'windows-amd64');
  const helperRoot = join(platformRoot, 'lib', 'ollama');
  const cudaRoot = join(helperRoot, 'cuda_v13');
  await mkdir(cudaRoot, { recursive: true });
  await writeFile(join(platformRoot, 'ollama.exe'), 'combined Windows runtime');
  await writeFile(join(helperRoot, 'llama-server.exe'), 'CPU llama-server');
  await writeFile(join(cudaRoot, 'llama-server.exe'), 'CUDA llama-server');

  const cpuWorker = await enrollWorker(server, baseUrl, 'windows', 'amd64', {
    computeBackends: ['cpu'],
  });
  const cpuResponse = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(cpuWorker.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + cpuWorker.node_token } },
  );
  assert.equal(cpuResponse.status, 200, await cpuResponse.clone().text());
  const cpuManifest = await cpuResponse.json();
  assert.equal(cpuManifest.backend, 'cpu');
  assert.ok(cpuManifest.files.some(file => file.path === 'lib/ollama/llama-server.exe'));

  const cudaWorker = await enrollWorker(server, baseUrl, 'windows', 'amd64', {
    gpuDevices: [{ vendor: 'nvidia', backends: ['cuda'] }],
    computeBackends: ['cpu', 'cuda'],
  });
  const cudaResponse = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(cudaWorker.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + cudaWorker.node_token } },
  );
  assert.equal(cudaResponse.status, 200, await cudaResponse.clone().text());
  const cudaManifest = await cudaResponse.json();
  assert.equal(cudaManifest.backend, 'cuda');
  assert.ok(cudaManifest.files.some(file => file.path === 'lib/ollama/cuda_v13/llama-server.exe'));
});

test('House retains a bounded total timeout for ordinary JSON request bodies', async t => {
  const { server, baseUrl } = await createFixture(t, { requestBodyTimeoutMs: 50 });
  assert.equal(server.server.requestTimeout, 0);

  const address = new URL(baseUrl);
  const responsePromise = new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: address.hostname,
      port: Number(address.port),
      method: 'POST',
      path: '/api/auth/user/login',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '100',
      },
    }, resolve);
    request.on('error', reject);
    request.write('{"api_key":');
  });
  const response = await responsePromise;
  assert.equal(response.statusCode, 408);
  assert.equal(response.headers.connection, 'close');
  const body = await new Promise((resolve, reject) => {
    let text = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => resolve(text));
    response.on('error', reject);
  });
  assert.match(body, /Request body was not completed within 50ms/);
});

test('Model Space HTTP connection accepts v2 workers and streams inference events back to House', async t => {
  // Use a short ordinary-body deadline to prove the persistent worker stream
  // is not subject to that deadline.
  const { server, baseUrl, hostPlatform, hostArchitecture } = await createFixture(t, { requestBodyTimeoutMs: 50 });
  const enrolled = await enrollWorker(server, baseUrl, hostPlatform, hostArchitecture, {
    models: ['test-model:latest'],
  });
  const address = new URL(baseUrl);
  const workerRequest = httpRequest({
    hostname: address.hostname,
    port: Number(address.port),
    method: 'POST',
    path: `/api/v1/model-space/nodes/${encodeURIComponent(enrolled.node_id)}/connect`,
    headers: {
      Authorization: 'Bearer ' + enrolled.node_token,
      'Content-Type': 'application/x-ndjson',
      Accept: 'application/x-ndjson',
    },
  });
  const reader = createNdjsonReader(workerRequest);
  workerRequest.flushHeaders();

  const response = await reader.response;
  assert.equal(response.statusCode, 200);
  assert.equal((await reader.nextMessage()).type, 'connected');
  const capabilities = workerNode(hostPlatform, hostArchitecture, {
    models: ['test-model:latest'],
  }).capabilities;
  workerRequest.write(JSON.stringify({
    type: 'hello',
    protocol_version: 2,
    worker_version: '0.3.0',
    availability: 'available',
    active_jobs: 0,
    capabilities,
  }) + '\n');
  const hello = await reader.nextMessage();
  assert.equal(hello.type, 'hello_ack');
  assert.equal(hello.protocol_version, 2);

  assert.equal(server.server.requestTimeout, 0, 'Node whole-request timeout must not terminate a persistent Worker POST');
  const session = server.modelSpaceRegistry.getSession(enrolled.node_id);
  assert.ok(session?.ready);
  await delay(100);
  assert.equal(server.modelSpaceRegistry.getSession(enrolled.node_id), session);
  assert.ok(session.ready, 'Worker connection must survive beyond the ordinary request-body timeout');
  assert.equal(session.supportsModel('test-model:latest'), true);

  const adapter = new ModelSpaceInferenceAdapter({ registry: server.modelSpaceRegistry });
  assert.deepEqual((await adapter.listModels()).map(model => model.model_id), ['test-model:latest']);
  let dispatched;
  const handle = await adapter.startInference({
    request_id: 'http-worker-request',
    turn_id: 'http-worker-turn',
    resident_id: 'http-worker-resident',
    model: { provider_id: 'model-space', model_id: 'test-model:latest' },
    messages: [{ role: 'user', content: 'Say hello.' }],
    tools: [],
    options: {},
    deadline_at: null,
  }, { onLifecycle: (event, details) => { dispatched = { event, details }; } });
  assert.equal(dispatched.event, 'job_dispatched');
  assert.equal(dispatched.details.node_id, enrolled.node_id);
  const command = await reader.nextMessage();
  assert.equal(command.type, 'job');
  assert.equal(command.request.request_id, 'http-worker-request');

  const firstEvent = handle.events.next();
  workerRequest.write(JSON.stringify({
    type: 'event',
    event: {
      schema_version: 1,
      request_id: 'http-worker-request',
      sequence: 1,
      type: 'content.delta',
      occurred_at: new Date().toISOString(),
      data: { text: 'Hello from worker.' },
    },
  }) + '\n');
  const delta = await firstEvent;
  assert.equal(delta.value.type, 'content.delta');
  assert.equal(delta.value.data.text, 'Hello from worker.');

  const terminalEvent = handle.events.next();
  workerRequest.write(JSON.stringify({
    type: 'event',
    event: {
      schema_version: 1,
      request_id: 'http-worker-request',
      sequence: 2,
      type: 'completed',
      occurred_at: new Date().toISOString(),
      data: { finish_reason: 'stop' },
    },
  }) + '\n');
  const completed = await terminalEvent;
  assert.equal(completed.value.type, 'completed');
  assert.equal(session.activeJobs, 1, 'terminal event must wait for the worker idle heartbeat');

  workerRequest.write(JSON.stringify({
    type: 'heartbeat',
    protocol_version: 2,
    worker_version: '0.3.0',
    availability: 'available',
    active_jobs: 0,
    capabilities,
  }) + '\n');
  for (let attempt = 0; attempt < 30 && session.activeJobs !== 0; attempt += 1) {
    await delay(10);
  }
  assert.equal(session.activeJobs, 0);
  assert.equal(session.supportsModel('test-model:latest'), true);

  workerRequest.end();
  await delay(20);
});


test('Model Space rejects a staged GPU runtime when its catalog driver minimum is not met', async t => {
  const { server, baseUrl, hostPlatform, hostArchitecture, runtimeRoot } = await createFixture(t);
  const platformRoot = join(runtimeRoot, hostPlatform + '-' + hostArchitecture);
  const entrypoint = hostPlatform === 'windows' ? 'ollama.exe' : 'ollama';
  const cudaRoot = join(platformRoot, 'cuda');
  const cpuRoot = join(platformRoot, 'cpu');
  await mkdir(join(cudaRoot, 'build', 'lib', 'ollama', 'cuda_v13'), { recursive: true });
  await mkdir(cpuRoot, { recursive: true });
  await writeFile(join(cudaRoot, entrypoint), 'staged CUDA runtime');
  await writeFile(join(cudaRoot, 'build', 'lib', 'ollama', 'cuda_v13', 'libggml-cuda.so'), 'CUDA backend');
  await writeFile(join(cudaRoot, 'house-runtime-catalog.json'), JSON.stringify({
    schema_version: 1,
    platform: hostPlatform,
    architecture: hostArchitecture,
    backends: ['cuda'],
    minimum_driver_versions: { cuda: '550.54.14' },
  }));
  await writeFile(join(cpuRoot, entrypoint), 'staged CPU runtime');

  const enrolled = await enrollWorker(server, baseUrl, hostPlatform, hostArchitecture, {
    gpuDevices: [{
      vendor: 'nvidia', backends: ['cuda'], driver_version: '535.10.01',
    }],
    computeBackends: ['cpu', 'cuda'],
  });
  const response = await fetch(
    baseUrl + `/api/v1/model-space/nodes/${encodeURIComponent(enrolled.node_id)}/runtime`,
    { headers: { Authorization: 'Bearer ' + enrolled.node_token } },
  );
  assert.equal(response.status, 200, await response.clone().text());
  const manifest = await response.json();
  assert.equal(manifest.backend, 'cpu');
  assert.match(manifest.selection_reason, /falling back to CPU/i);
});
