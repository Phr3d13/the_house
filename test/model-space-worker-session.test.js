import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelSpaceWorkerSession } from '../src/model-space/worker-session.js';

test('Model Space worker heartbeats refresh the connected model inventory', async () => {
  const writes = [];
  const registry = {
    heartbeat: () => ({ enabled: true, heartbeat_interval_seconds: 30 }),
  };
  const session = new ModelSpaceWorkerSession({
    nodeId: 'worker-node',
    nodeToken: 'x'.repeat(32),
    registry,
    write: async line => writes.push(JSON.parse(line)),
  });

  await session.receive({
    type: 'hello',
    protocol_version: 2,
    worker_version: '0.2.0',
    capabilities: {
      runtimes: { house: { installed_models: [{ name: 'model-a', capabilities: ['completion'] }] } },
    },
  });
  assert.equal(session.ready, true);
  assert.equal(session.supportsModel('model-a'), true);

  await session.receive({
    type: 'heartbeat',
    protocol_version: 2,
    worker_version: '0.2.1',
    capabilities: {
      runtimes: { house: { installed_models: [{ name: 'model-b', capabilities: ['completion', 'vision'] }] } },
    },
  });

  assert.equal(session.workerVersion, '0.2.1');
  assert.equal(session.supportsModel('model-a'), false);
  assert.equal(session.supportsModel('model-b'), true);

  // A terminal event does not make the node dispatchable until the worker
  // confirms that its local active-job slot has been cleared.
  session.activeJob = {
    requestId: 'request-123',
    queue: { push: () => true },
    cancelResolve: null,
  };
  await session.receive({
    type: 'event',
    event: {
      schema_version: 1,
      request_id: 'request-123',
      sequence: 1,
      type: 'completed',
      occurred_at: new Date().toISOString(),
      data: { finish_reason: 'stop' },
    },
  });
  assert.equal(session.activeJobs, 1);
  assert.equal(session.supportsModel('model-b'), false);

  await session.receive({
    type: 'heartbeat',
    protocol_version: 2,
    worker_version: '0.2.2',
    active_jobs: 0,
    capabilities: {
      runtimes: { house: { installed_models: [{ name: 'model-b', capabilities: ['completion', 'vision'] }] } },
    },
  });
  assert.equal(session.activeJobs, 0);
  assert.equal(session.supportsModel('model-b'), true);
  assert.equal(writes[0].type, 'hello_ack');
});


test('Model Space persistent worker sessions reject unsupported protocol versions', async () => {
  const registry = { heartbeat: () => ({ enabled: true, heartbeat_interval_seconds: 30 }) };
  const session = new ModelSpaceWorkerSession({
    nodeId: 'worker-node',
    nodeToken: 'x'.repeat(32),
    registry,
    write: async () => {},
  });
  await assert.rejects(
    session.receive({
      type: 'hello',
      protocol_version: 1,
      worker_version: '0.2.0',
      availability: 'available',
      active_jobs: 0,
      capabilities: {},
    }),
    /protocol version must be 2/,
  );
  assert.equal(session.ready, false);
});
