import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer as createHttpServer } from 'node:http';
import { HouseServer } from '../src/server.js';
import { DatabaseStorage } from '../src/storage/index.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { createDefaultRuntimeAdapter } from '../src/runtime/default-adapter.js';

// Server tests must not inherit the developer's persisted listener/TLS settings.
// These fixtures exercise the local HTTP server contract, not deployment config.
function makeTestServer(options = {}) {
  return new HouseServer({
    host: '127.0.0.1',
    tlsEnabled: false,
    allowInsecureRemote: false,
    secureCookies: false,
    ollamaDbCatalogAutoRefresh: false,
    ...options,
  });
}

test('HouseServer initializes through an injected runtime adapter without spawning Letta', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-adapter-'));
  let factoryCalls = 0;
  let initializeCalls = 0;
  const adapter = {
    contractVersion: 1,
    isInitialized: false,
    adapterId: 'house-text-test',
    runtimeId: 'mock-house-runtime',
    activeSessions: new Map(),
    async initialize() { initializeCalls += 1; this.isInitialized = true; },
    async provisionResident(resident) { this.activeSessions.set(resident.id, { resident_id: resident.id }); return { association: {} }; },
    async restoreResident(id) { this.activeSessions.set(id, { resident_id: id }); return { association: {} }; },
    async executeTurn() { return { content: 'mock response' }; },
    async deleteResident(id) { this.activeSessions.delete(id); },
    async stop() {},
  };
  const server = makeTestServer({
    dataDir,
    maxConcurrentInference: 2,
    inferenceIdleTimeoutMs: 45_000,
    runtimeFactory(options) {
      factoryCalls += 1;
      assert.equal(options.dataDir, dataDir);
      assert.equal(options.storage, server.storage);
      assert.equal(options.toolExecutor, server.toolExecutor);
      assert.equal(options.maxConcurrentInference, 2);
      assert.equal(options.inferenceIdleTimeoutMs, 45_000);
      assert.ok(options.inferenceScheduler instanceof InferenceScheduler);
      assert.equal(options.inferenceScheduler, server.inferenceScheduler);
      assert.equal(server.turnCoordinator.inferenceScheduler, server.inferenceScheduler);
      assert.equal(server.api.turnCoordinator, server.turnCoordinator);
      return adapter;
    },
  });

  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  assert.equal(factoryCalls, 1);
  assert.equal(initializeCalls, 1);
  assert.equal(server.runtime, adapter);
  assert.equal(server.api.runtime, adapter);
  assert.equal(server.residentManager, undefined);

  await server.initialize();
  assert.equal(factoryCalls, 1);
  assert.equal(initializeCalls, 1);
});

test('HouseServer defaults runtime inference concurrency to one when no environment override is set', async (t) => {
  const priorConcurrency = process.env.HOUSE_MAX_CONCURRENT_INFERENCE;
  delete process.env.HOUSE_MAX_CONCURRENT_INFERENCE;
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-concurrency-default-'));
  let received;
  const adapter = {
    contractVersion: 1,
    isInitialized: false,
    adapterId: 'house-text-test',
    runtimeId: 'mock-default-concurrency',
    async initialize() { this.isInitialized = true; },
    async provisionResident() { return { association: {} }; },
    async restoreResident() { return { association: {} }; },
    async executeTurn() { return { content: 'unused' }; },
    async deleteResident() {},
    async stop() {},
  };
  const server = makeTestServer({
    dataDir,
    runtimeFactory(options) {
      received = options.maxConcurrentInference;
      return adapter;
    },
  });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  try {
    await server.initialize();
    assert.equal(received, 1);
  } finally {
    if (priorConcurrency === undefined) delete process.env.HOUSE_MAX_CONCURRENT_INFERENCE;
    else process.env.HOUSE_MAX_CONCURRENT_INFERENCE = priorConcurrency;
  }
});

test('terminal HUD distinguishes idle House default, assigned resident model, and active specialist model', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-terminal-hud-model-'));
  const adapter = makeLifecycleAdapter();
  adapter.activeTurns = new Map();
  adapter.broker = { getResidencyStatus: () => ({ active: [] }) };
  const server = makeTestServer({ dataDir, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.storage.db) await server.stop().catch(() => server.storage.close());
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  const resident = server.storage.createResident({
    id: 'terminal-hud-model-resident',
    name: 'Jarvis',
    system_prompt: 'Test resident.',
    state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
  });

  const idleStatus = server.terminalHud.getStatus();
  assert.equal(idleStatus.resident, 'idle');
  assert.equal(idleStatus.model, 'idle · House default: ollama/qwen3:0.6b');

  // Simulate the interval after runtime.executeTurn() has returned but before
  // House commits the terminal turn event. The adapter's active map is empty,
  // while House still owns a running conversation turn.
  const conversation = server.storage.createConversation({
    id: 'terminal-hud-model-conversation',
    resident_id: resident.id,
  });
  const createdTurn = server.storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'terminal-hud-model-active-turn',
    user_message: { id: 'terminal-hud-model-user', content: 'Finalizing turn' },
  });
  server.storage.startConversationTurn(createdTurn.turn.id);
  assert.equal(adapter.activeTurns.size, 0);
  const assignedStatus = server.terminalHud.getStatus();
  assert.equal(assignedStatus.resident, 'Jarvis');
  assert.equal(assignedStatus.model, 'assigned: ollama/qwen3-coder-next:latest');

  adapter.broker.getResidencyStatus = () => ({ active: [
    { model: 'ollama/gemma3:4b' },
  ] });
  const specialistStatus = server.terminalHud.getStatus();
  assert.equal(specialistStatus.model, 'active: ollama/gemma3:4b',
    'during a vision handoff the HUD should show the model actually running inference');
});

test('HouseServer rejects an invalid injected runtime adapter', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-invalid-runtime-'));
  const server = makeTestServer({
    dataDir,
    runtimeFactory: () => ({ contractVersion: 1, runtimeId: 'not-an-adapter' }),
  });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(server.initialize(), /must implement initialize/);
  assert.equal(server.storage.db, null, 'failed initialization must close its database connection');
});


test('HouseServer releases the database lease and stops a partially initialized runtime on startup failure', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-start-failure-'));
  let stopCalls = 0;
  const adapter = {
    contractVersion: 1,
    isInitialized: false,
    adapterId: 'house-text-test',
    runtimeId: 'mock-failing-runtime',
    async initialize() { throw new Error('mock runtime startup failure'); },
    async provisionResident() { return { association: {} }; },
    async restoreResident() { return { association: {} }; },
    async executeTurn() { return { content: 'unused' }; },
    async deleteResident() {},
    async stop() { stopCalls += 1; this.isInitialized = false; },
  };
  const server = makeTestServer({ dataDir, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(server.initialize(), /mock runtime startup failure/);
  assert.equal(stopCalls, 1);
  assert.equal(server.storage.db, null);
  assert.equal(server.isInitialized, false);

  const successor = new DatabaseStorage(join(dataDir, 'house.db'));
  await successor.initialize();
  assert.ok(successor.getInstanceLease());
  await successor.close();
});


test('HouseServer serves the shared browser model catalog module', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-ui-module-'));
  const server = makeTestServer({ dataDir, port: 0, runtimeAdapter: makeLifecycleAdapter() });
  t.after(async () => {
    if (server.isRunning || server.storage.db) await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.start();
  const address = server.server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/src/ui/model-catalog.js`);
  const script = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/javascript/);
  assert.match(script, /export function mergeModelCatalogs/);
});

function makeLifecycleAdapter({ stopError = null } = {}) {
  return {
    contractVersion: 1,
    isInitialized: false,
    adapterId: 'house-text-test',
    runtimeId: 'mock-lifecycle-runtime',
    async initialize() { this.isInitialized = true; },
    async provisionResident(resident) { return { association: { resident_id: resident.id } }; },
    async restoreResident(id) { return { association: { resident_id: id } }; },
    async executeTurn() { return { content: 'response' }; },
    async deleteResident() {},
    async stop() {
      this.isInitialized = false;
      if (stopError) throw stopError;
    },
  };
}

test('HouseServer shutdown closes storage and resets lifecycle state', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-stop-'));
  const adapter = makeLifecycleAdapter();
  const server = makeTestServer({ dataDir, port: 0, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.start();
  assert.equal(server.isRunning, true);
  assert.equal(server.server.listening, true);

  await server.stop();
  assert.equal(server.isRunning, false);
  assert.equal(server.isInitialized, false);
  assert.equal(server.server, null);
  assert.equal(server.storage.db, null);
  assert.equal(adapter.isInitialized, false);
  const firstScheduler = server.inferenceScheduler;
  assert.equal(firstScheduler.closed, true, 'House closes its inference scheduler after runtime shutdown');

  // A stopped server instance can reacquire its own database lease and
  // initialize the injected adapter again without retaining stale state.
  await server.start();
  assert.equal(server.isRunning, true);
  assert.notEqual(server.inferenceScheduler, firstScheduler, 'reinitialization receives a fresh House scheduler');
  assert.equal(server.inferenceScheduler.closed, false);
  assert.equal(server.turnCoordinator.inferenceScheduler, server.inferenceScheduler, 'turn coordinator is rebound to the fresh scheduler');
  assert.equal(adapter.isInitialized, true);
  await server.stop();
  assert.equal(server.storage.db, null);
  assert.equal(adapter.isInitialized, false);
});

test('HouseServer retains runtime ownership and database lease when runtime shutdown fails, then retries', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-stop-failure-'));
  const adapter = makeLifecycleAdapter({ stopError: new Error('mock runtime stop failure') });
  const server = makeTestServer({ dataDir, port: 0, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.server?.listening) {
      await new Promise(resolve => server.server.close(resolve));
    }
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.start();
  const listener = server.server;
  await assert.rejects(server.stop(), /runtime ownership is unresolved/);
  assert.equal(listener.listening, false);
  assert.equal(server.server, null);
  assert.ok(server.storage.db, 'database connection and lease must remain owned');
  assert.equal(server.runtime, adapter, 'runtime reference must remain available for retry');
  assert.equal(server.isRunning, false);
  assert.equal(server.isInitialized, true);
  assert.equal(server.shuttingDown, false);

  // Once the adapter can confirm shutdown, the same server instance can
  // safely retry and release its storage lease.
  adapter.stop = async () => { adapter.isInitialized = false; };
  await server.stop();
  assert.equal(server.storage.db, null);
  assert.equal(server.runtime, null);
  assert.equal(server.isInitialized, false);
  assert.equal(server.shuttingDown, false);
});


async function createInterruptedTurnDatabase(dataDir) {
  const storage = new DatabaseStorage(join(dataDir, 'house.db'));
  await storage.initialize();
  storage.createResident({ id: 'runtime-recovery-resident', name: 'Recovery Resident', system_prompt: 'Test', state: {} });
  storage.createConversation({ id: 'runtime-recovery-conversation', resident_id: 'runtime-recovery-resident' });
  const turn = storage.createConversationTurn({
    resident_id: 'runtime-recovery-resident',
    conversation_id: 'runtime-recovery-conversation',
    idempotency_key: 'runtime-recovery-turn',
    user_message: { id: 'runtime-recovery-message', content: 'A turn from the previous process' },
  });
  storage.startConversationTurn(turn.turn.id);
  await storage.close();
  return turn.turn.id;
}

test('HouseServer does not interrupt durable turns when runtime startup cannot establish backend ownership', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-recovery-failure-'));
  const turnId = await createInterruptedTurnDatabase(dataDir);
  const adapter = makeLifecycleAdapter();
  adapter.initialize = async () => { throw new Error('prior House-owned Letta process is still present'); };
  const server = makeTestServer({ dataDir, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(server.initialize(), /prior House-owned Letta process is still present/);
  const inspection = new DatabaseStorage(join(dataDir, 'house.db'));
  await inspection.initialize();
  assert.equal(inspection.getConversationTurn(turnId).status, 'running');
  await inspection.close();
});

test('HouseServer reconciles unfinished turns only after runtime initialization succeeds', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-recovery-success-'));
  const turnId = await createInterruptedTurnDatabase(dataDir);
  const adapter = makeLifecycleAdapter();
  const server = makeTestServer({ dataDir, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  assert.equal(server.storage.getConversationTurn(turnId).status, 'interrupted');
  await server.stop();
});


test('resident provisioning persists a namespaced adapter association without provider-specific fields', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-association-'));
  const adapter = {
    contractVersion: 1,
    adapterId: 'house-native-test',
    isInitialized: false,
    runtimeId: 'runtime-house-native-test',
    activeSessions: new Map(),
    async initialize() { this.isInitialized = true; },
    async provisionResident(resident) {
      this.activeSessions.set(resident.id, { resident_id: resident.id });
      return { association: { session_ref: 'opaque-runtime-ref' } };
    },
    async restoreResident(id) { this.activeSessions.set(id, { resident_id: id }); return { association: {} }; },
    async executeTurn() { return { content: 'ok' }; },
    async deleteResident(id) { this.activeSessions.delete(id); },
    async stop() {},
  };
  const server = makeTestServer({ dataDir, runtimeAdapter: adapter });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  const created = await server.api.createResident({ name: 'Association Test', system_prompt: 'Test resident' });
  assert.equal(created.success, true);
  const resident = server.storage.getResident(created.data.id);
  assert.equal(resident.runtime_info.adapters['house-native-test'].runtime_id, 'runtime-house-native-test');
  assert.deepEqual(resident.runtime_info.adapters['house-native-test'].data, {
    session_ref: 'opaque-runtime-ref',
  });
  assert.equal(resident.runtime_info.agentId, undefined, 'House-native adapters must not write provider-specific legacy fields');
  assert.equal(resident.runtime_info.conversationId, undefined);
});


test('explicit House-native profile initializes the native runtime and provisions a resident without Letta', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-native-profile-'));
  const server = makeTestServer({
    dataDir,
    runtimeProfile: 'house-text',
    nativeModel: 'ollama/qwen3:4b-instruct',
  });
  t.after(async () => {
    if (server.storage.db) await server.stop().catch(() => server.storage.close());
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  assert.equal(server.runtime.adapterId, 'house-text');
  assert.equal(server.runtime.model.provider_id, 'ollama');
  assert.equal(server.runtime.model.model_id, 'qwen3:4b-instruct');
  const created = await server.api.createResident({
    name: 'Native Test Resident',
    system_prompt: 'You are a test resident.',
    state: {},
  });
  assert.equal(created.success, true);
  assert.ok(created.data.runtime_info.adapters['house-text']);
  assert.deepEqual(created.data.runtime_info.adapters['house-text'].data, {});
  await server.stop();
});

test('HouseServer defaults to the House-native runtime profile', () => {
  const server = makeTestServer({ runtimeFactory: () => { throw new Error('factory should not run'); } });
  assert.equal(server.runtimeProfile, 'house-text');
  assert.equal(server.nativeModel, null);
  assert.equal(server.runtimeModel, 'ollama/qwen3:0.6b');
  assert.equal(server.runtimeFactory instanceof Function, true);
});


test('native profile handles a resident conversation through the normal House API pipeline', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-native-conversation-'));
  const ollama = createHttpServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/chat') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(request.model, 'qwen3:4b-instruct');
    assert.equal(request.stream, true);
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.end([
      JSON.stringify({ message: { role: 'assistant', content: 'Native runtime reply' }, done: false }),
      JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 12, eval_count: 4 }),
      '',
    ].join('\n'));
  });
  await new Promise(resolve => ollama.listen(0, '127.0.0.1', resolve));
  const priorOllamaHost = process.env.HOUSE_OLLAMA_BASE_URL;
  process.env.HOUSE_OLLAMA_BASE_URL = `http://127.0.0.1:${ollama.address().port}`;
  const server = makeTestServer({
    dataDir,
    runtimeProfile: 'house-text',
    nativeModel: 'ollama/qwen3:4b-instruct',
  });
  t.after(async () => {
    if (server.storage.db) await server.stop().catch(() => server.storage.close());
    await new Promise(resolve => ollama.close(resolve));
    if (priorOllamaHost === undefined) delete process.env.HOUSE_OLLAMA_BASE_URL;
    else process.env.HOUSE_OLLAMA_BASE_URL = priorOllamaHost;
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  const resident = await server.api.createResident({
    name: 'Native Conversation Resident',
    system_prompt: 'Reply concisely.',
    state: {},
  });
  assert.equal(resident.success, true);
  const conversation = server.storage.createConversation({
    id: 'native-profile-conversation',
    resident_id: resident.data.id,
  });
  const response = await server.api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Say hello.',
    idempotency_key: 'native-profile-first-turn',
  });
  assert.equal(response.success, true);
  assert.equal(response.data.status, 'completed');
  assert.equal(response.data.assistant_message.content, 'Native runtime reply');
  assert.equal(server.storage.listConversationMessages(conversation.id).length, 2);
  assert.equal(server.runtime.adapterId, 'house-text');
  await server.stop();
});


test('House native runtime accepts an existing House database without rewriting Letta associations or resident history', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-native-existing-db-'));
  const databasePath = join(dataDir, 'house.db');
  const priorStorage = new DatabaseStorage(databasePath);
  await priorStorage.initialize();
  const resident = priorStorage.createResident({
    id: 'existing-native-resident',
    name: 'Existing Resident',
    system_prompt: 'Preserve this resident.',
    state: { configuration: { model: 'ollama/qwen3:4b-instruct' } },
  });
  const conversation = priorStorage.createConversation({
    id: 'existing-native-conversation',
    resident_id: resident.id,
    summary: 'Existing conversation must remain available.',
  });
  priorStorage.createConversationMessage({
    id: 'existing-native-message',
    conversation_id: conversation.id,
    role: 'user',
    content: 'Keep this original message.',
    metadata: JSON.stringify({ source: 'migration-test' }),
  });
  const legacyRuntimeInfo = {
    adapters: {
      letta: {
        runtime_id: 'legacy-letta-runtime',
        data: { agent_id: 'legacy-agent', conversation_id: 'legacy-conversation' },
      },
    },
    startedAt: '2026-12-01T00:00:00.000Z',
  };
  priorStorage.updateResident(resident.id, { runtime_info: legacyRuntimeInfo });
  await priorStorage.close();

  const nativeAdapter = {
    contractVersion: 1,
    adapterId: 'house-text',
    runtimeId: 'test-house-native-runtime',
    isInitialized: false,
    activeSessions: new Map(),
    async initialize() { this.isInitialized = true; },
    async provisionResident(snapshot) {
      this.activeSessions.set(snapshot.id, { resident_id: snapshot.id });
      return { association: {} };
    },
    async restoreResident(id) {
      this.activeSessions.set(id, { resident_id: id });
      return { association: {} };
    },
    async executeTurn() { return { content: 'Native runtime is ready.' }; },
    async deleteResident(id) { this.activeSessions.delete(id); },
    async stop() { this.isInitialized = false; },
  };
  const server = makeTestServer({
    dataDir,
    runtimeProfile: 'house-text',
    runtimeFactory: async options => {
      assert.equal(options.runtimeProfile, 'house-text');
      return nativeAdapter;
    },
  });

  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  assert.equal(server.runtime, nativeAdapter);
  assert.equal(server.storage.getResident(resident.id).name, 'Existing Resident');
  assert.deepEqual(server.storage.getResident(resident.id).runtime_info, legacyRuntimeInfo);
  assert.deepEqual(
    server.storage.listConversationMessages(conversation.id).map(message => message.content),
    ['Keep this original message.'],
  );
  assert.equal(server.storage.getConversation(conversation.id).summary, 'Existing conversation must remain available.');
  assert.equal(nativeAdapter.activeSessions.has(resident.id), false,
    'legacy Letta associations are not misinterpreted as native sessions; native provisioning remains lazy');

  const response = await server.api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Continue from the existing House history.',
    idempotency_key: 'existing-native-first-turn',
  });
  assert.equal(response.success, true);
  assert.equal(response.data.status, 'completed');
  assert.equal(response.data.assistant_message.content, 'Native runtime is ready.');
  assert.equal(nativeAdapter.activeSessions.has(resident.id), true,
    'the existing resident is provisioned lazily on its first native turn');

  const migratedRuntimeInfo = server.storage.getResident(resident.id).runtime_info;
  assert.deepEqual(migratedRuntimeInfo.adapters.letta, legacyRuntimeInfo.adapters.letta,
    'the legacy Letta association remains preserved and untouched');
  assert.deepEqual(migratedRuntimeInfo.adapters['house-text'].data, {},
    'House records a separate native association without reusing Letta identifiers');
  assert.deepEqual(
    server.storage.listConversationMessages(conversation.id).map(message => message.content),
    [
      'Keep this original message.',
      'Continue from the existing House history.',
      'Native runtime is ready.',
    ],
    'the native runtime continues the original canonical House conversation');
});


test('HouseServer runs an initial read-only health assessment before autonomy and exposes it to the owner', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-host-health-startup-'));
  const server = makeTestServer({
    dataDir,
    port: 0,
    ownerApiKey: 'host-health-test-owner-key-0123456789',
    runtimeAdapter: makeLifecycleAdapter(),
    hostHealthIntervalMs: 60_000,
  });
  t.after(async () => {
    if (server.isRunning || server.storage.db) await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal(server.hostHealthMonitor.getLatest(), null);
  const startAutonomy = server.autonomyScheduler.start.bind(server.autonomyScheduler);
  server.autonomyScheduler.start = () => {
    assert.ok(server.hostHealthMonitor.getLatest(), 'initial assessment must exist before autonomy starts');
    assert.equal(server.hostHealthMonitor.getLatest().reason, 'startup');
    assert.equal(server.hostHealthMonitor.isRunning, true);
    return startAutonomy();
  };
  await server.start();

  const startupReport = server.hostHealthMonitor.getLatest();
  assert.ok(startupReport);
  assert.equal(startupReport.reason, 'startup');
  assert.equal(server.hostHealthMonitor.isRunning, true);
  assert.equal(server.autonomyScheduler.isRunning, true);

  const address = server.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1/health`;
  const unauthorized = await fetch(baseUrl);
  assert.equal(unauthorized.status, 401, 'health report must remain behind the owner authentication boundary');

  const response = await fetch(baseUrl, {
    headers: { 'x-api-key': 'host-health-test-owner-key-0123456789' },
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.success, true);
  assert.equal(payload.data.reason, 'startup');
  assert.equal(payload.data.schema_version, 1);
  assert.equal(payload.resource_governor.schema_version, 1);
  assert.ok(['normal', 'constrained', 'critical', 'unknown'].includes(payload.resource_governor.mode));
  assert.equal(server.autonomyScheduler.resourceGovernor, server.resourceGovernor);

  await server.stop();
  assert.equal(server.hostHealthMonitor.isRunning, false);
});


test('HouseServer starts and stops the managed inference daemon with its own lifecycle', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-managed-inference-lifecycle-'));
  const calls = { start: 0, stop: 0 };
  const daemonSupervisor = {
    async start() {
      calls.start += 1;
      return {
        state: 'running',
        managed: true,
        pid: 4242,
        version: '0.40.22',
        base_url: 'http://127.0.0.1:41241',
        models_directory: join(dataDir, 'inference', 'models'),
      };
    },
    async stop() {
      calls.stop += 1;
      return { state: 'stopped', managed: true };
    },
  };
  const server = makeTestServer({
    dataDir,
    runtimeFactory: options => createDefaultRuntimeAdapter({
      ...options,
      env: { HOUSE_INFERENCE_MODE: 'managed' },
      inferenceDaemonSupervisor: daemonSupervisor,
    }),
  });
  t.after(async () => {
    if (server.isRunning || server.storage.db) await server.stop().catch(() => server.storage.close());
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  assert.equal(calls.start, 1, 'runtime initialization starts the managed daemon exactly once');
  assert.equal(server.runtime.inferenceMode, 'managed');
  assert.equal(server.runtime.inferenceBaseUrl, 'http://127.0.0.1:41241');

  await server.stop();
  assert.equal(calls.stop, 1, 'House shutdown stops the same managed daemon after runtime shutdown');
  assert.equal(server.storage.db, null);
});
