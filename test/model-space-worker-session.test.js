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
    worker_version: '0.2.0',
    capabilities: {
      runtimes: { house: { installed_models: [{ name: 'model-a', capabilities: ['completion'] }] } },
    },
  });
  assert.equal(session.ready, true);
  assert.equal(session.supportsModel('model-a'), true);

  await session.receive({
    type: 'heartbeat',
    worker_version: '0.2.1',
    capabilities: {
      runtimes: { house: { installed_models: [{ name: 'model-b', capabilities: ['completion', 'vision'] }] } },
    },
  });

  assert.equal(session.workerVersion, '0.2.1');
  assert.equal(session.supportsModel('model-a'), false);
  assert.equal(session.supportsModel('model-b'), true);
  assert.equal(writes[0].type, 'hello_ack');
});
