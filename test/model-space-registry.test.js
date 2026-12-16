import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStorage } from '../src/storage/index.js';
import { ModelSpaceRegistry } from '../src/model-space/registry.js';

async function createRegistry(t, options = {}) {
  const storage = new DatabaseStorage(':memory:');
  await storage.initialize();
  t.after(async () => storage.close());
  return { storage, registry: new ModelSpaceRegistry({ storage, ...options }) };
}

function enrollmentNode(overrides = {}) {
  return {
    name: 'worker-a', worker_version: '0.1.0', platform: 'linux',
    architecture: 'amd64', availability: 'available',
    capabilities: {
      cpu: { logical_processors: 8 },
      memory: { status: 'available', total_bytes: 16000000000, available_bytes: 8000000000 },
      gpu: { status: 'unknown', source: 'nvidia-smi', devices: [] },
      runtimes: { ollama: { status: 'unavailable', installed_models: [], loaded_models: [] } },
    },
    ...overrides,
  };
}

test('Model Space enrollment keys and node credentials are stored only as hashes', async t => {
  const { storage, registry } = await createRegistry(t);
  const key = registry.createEnrollmentKey({ label: 'office worker' });
  const storedKey = storage.getDatabase().prepare(
    'SELECT key_hash FROM model_space_enrollment_keys WHERE id = :id'
  ).get({ ':id': key.id });
  assert.notEqual(storedKey.key_hash, key.enrollment_key);

  const credentials = registry.enroll({ enrollment_key: key.enrollment_key, node: enrollmentNode() });
  const storedNode = storage.getDatabase().prepare(
    'SELECT token_hash FROM model_space_nodes WHERE id = :id'
  ).get({ ':id': credentials.node_id });
  assert.notEqual(storedNode.token_hash, credentials.node_token);
  assert.ok(credentials.node_id && credentials.node_token);
  assert.equal(registry.enroll({ enrollment_key: key.enrollment_key, node: enrollmentNode() }), null);
});

test('Model Space heartbeat updates observations and honors disable and revoke', async t => {
  const { registry } = await createRegistry(t);
  const key = registry.createEnrollmentKey();
  const credentials = registry.enroll({ enrollment_key: key.enrollment_key, node: enrollmentNode() });
  const body = { worker_version: '0.1.0', availability: 'available', active_jobs: 0, capabilities: { cpu: { logical_processors: 12 } } };
  assert.equal(registry.heartbeat(credentials.node_id, 'incorrect-token', body), null);
  assert.deepEqual(registry.heartbeat(credentials.node_id, credentials.node_token, body), {
    enabled: true, heartbeat_interval_seconds: 30,
  });
  assert.equal(registry.listNodes()[0].status, 'online');
  assert.equal(registry.listNodes()[0].capabilities.cpu.logical_processors, 12);
  assert.equal(registry.setNodeEnabled(credentials.node_id, false), true);
  assert.deepEqual(registry.heartbeat(credentials.node_id, credentials.node_token, body), {
    enabled: false, heartbeat_interval_seconds: 30,
  });
  assert.equal(registry.setNodeEnabled(credentials.node_id, true), true);
  assert.equal(registry.revokeNode(credentials.node_id), true);
  assert.equal(registry.heartbeat(credentials.node_id, credentials.node_token, body), null);
  assert.equal(registry.listNodes()[0].status, 'revoked');
});

test('Model Space closes persistent worker sessions during shutdown', async t => {
  const { registry } = await createRegistry(t);
  const key = registry.createEnrollmentKey();
  const credentials = registry.enroll({ enrollment_key: key.enrollment_key, node: enrollmentNode() });
  let closeCalls = 0;
  const session = {
    close: async reason => {
      closeCalls += 1;
      assert.match(reason.message, /shutting down/i);
    },
  };

  assert.equal(registry.attachSession(credentials.node_id, credentials.node_token, session), true);
  assert.equal(registry.getSession(credentials.node_id), session);
  assert.equal(await registry.closeSessions(new Error('House is shutting down')), 1);
  assert.equal(closeCalls, 1);
  assert.equal(registry.getSession(credentials.node_id), null);
});

test('Model Space validates metadata before consuming enrollment keys', async t => {
  const { registry } = await createRegistry(t);
  const key = registry.createEnrollmentKey();
  assert.throws(() => registry.enroll({
    enrollment_key: key.enrollment_key, node: enrollmentNode({ platform: 'plan9' }),
  }), /platform is not supported/);
  assert.throws(() => registry.enroll({
    enrollment_key: key.enrollment_key, node: enrollmentNode({ capabilities: { payload: 'x'.repeat(70 * 1024) } }),
  }), /64 KiB limit/);
  assert.ok(registry.enroll({ enrollment_key: key.enrollment_key, node: enrollmentNode() }).node_id);
});

test('Model Space enrollment keys expire and can be revoked before use', async t => {
  const fixedNow = new Date('2026-12-15T20:00:00.000Z');
  const { registry } = await createRegistry(t, { now: () => fixedNow });
  const expired = registry.createEnrollmentKey({ expiresInSeconds: 60 });
  fixedNow.setTime(fixedNow.getTime() + 61000);
  assert.equal(registry.enroll({ enrollment_key: expired.enrollment_key, node: enrollmentNode() }), null);
  const active = registry.createEnrollmentKey();
  assert.equal(registry.revokeEnrollmentKey(active.id), true);
  assert.equal(registry.enroll({ enrollment_key: active.enrollment_key, node: enrollmentNode() }), null);
});

test('Model Space caps active enrollment keys', async t => {
  const { registry } = await createRegistry(t);
  for (let i = 0; i < 10; i += 1) registry.createEnrollmentKey({ label: `worker ${i}` });
  assert.throws(() => registry.createEnrollmentKey(), error => error.code === 'MODEL_SPACE_KEY_LIMIT');
  assert.equal(registry.getSnapshot().enrollment_keys.length, 10);
});
