import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseServer } from '../src/server.js';

test('server keeps database lease and runtime reference when runtime shutdown fails', async () => {
  let closeCalls = 0;
  let markShutdownCalls = 0;
  let detachCalls = 0;
  const server = new HouseServer({ dataDir: '/tmp/house-shutdown-failure-test' });
  server.storage = {
    db: {},
    async close() { closeCalls += 1; },
    markAllShutdownReady() { markShutdownCalls += 1; return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() { detachCalls += 1; },
  };
  server.runtime = { async stop() { throw new Error('backend cancellation was not confirmed'); } };
  server.api.runtime = server.runtime;
  server.isInitialized = true;

  await assert.rejects(server.stop(), /runtime ownership is unresolved/i);
  assert.equal(closeCalls, 0);
  assert.equal(markShutdownCalls, 0);
  assert.equal(detachCalls, 0);
  assert.equal(server.runtime !== null, true);
  assert.equal(server.api.runtime, server.runtime);
  assert.equal(server.isInitialized, true);
  assert.equal(server.shuttingDown, false);
});

test('server initialization failure does not release storage while runtime stop is unresolved', async () => {
  let closeCalls = 0;
  const server = new HouseServer({ dataDir: '/tmp/house-init-cleanup-failure-test' });
  server.storage = {
    async initialize() {},
    async close() { closeCalls += 1; },
    setServerInstance() {},
    getHouseSettings() { return {}; },
  };
  server.runtime = {
    contractVersion: 1,
    isInitialized: false,
    async initialize() { throw new Error('runtime initialization failed'); },
    async stop() { throw new Error('runtime cleanup could not be confirmed'); },
    createResident() {},
    resumeResident() {},
    generateResponse() {},
    deleteResident() {},
  };
  server.runtimeAdapter = server.runtime;

  await assert.rejects(server.initialize(), /runtime initialization failed/);
  assert.equal(closeCalls, 0);
  assert.equal(server.runtime, server.runtimeAdapter);
});
