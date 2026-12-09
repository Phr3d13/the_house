import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';

test('runtime stop releases a partially initialized SDK client after confirmed turn cancellation', async () => {
  let closeCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = {
    async close() { closeCalls += 1; },
  };
  runtime.activeTurnSessions.set('resident-a', { async abort() {} });
  runtime.activeTurnRequestIds.set('resident-a', 'turn-a');
  runtime.cancelledTurns.set('resident-a', 'turn-a');
  runtime.turnQueues.set('resident-a', Promise.resolve());

  assert.equal(runtime.isInitialized, false);
  await runtime.stop();

  assert.equal(closeCalls, 1);
  assert.equal(runtime.client, null);
  assert.equal(runtime.isInitialized, false);
  assert.equal(runtime.activeTurnSessions.size, 0);
  assert.equal(runtime.activeTurnRequestIds.size, 0);
  assert.equal(runtime.cancelledTurns.size, 0);
  assert.equal(runtime.turnQueues.size, 0);
});


test('runtime stop preserves live resources when a resident turn cannot be cancelled', async () => {
  let closeCalls = 0;
  let processStopCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = { async close() { closeCalls += 1; } };
  runtime.serverProcessInfo = { process: {}, pid: 1234 };
  runtime.activeSessions.set('resident-a', { agentId: 'agent-a' });
  runtime.activeTurnSessions.set('resident-a', {
    async send() {},
    async close() {},
  });
  runtime.activeTurnRequestIds.set('resident-a', 'turn-a');
  runtime.cancelledTurns.set('resident-a', 'turn-a');
  runtime.turnQueues.set('resident-a', Promise.resolve());
  runtime.isInitialized = true;

  await assert.rejects(runtime.stop(), /did not confirm backend cancellation/i);
  assert.equal(closeCalls, 0);
  assert.notEqual(runtime.client, null);
  assert.notEqual(runtime.serverProcessInfo, null);
  assert.equal(runtime.activeTurnSessions.has('resident-a'), true);
  assert.equal(runtime.activeSessions.has('resident-a'), true);
  assert.equal(runtime.turnQueues.has('resident-a'), true);
  assert.equal(runtime.shutdownInProgress, true);
  assert.equal(processStopCalls, 0);
});

test('concurrent runtime stop calls share the same shutdown attempt', async () => {
  let closeCalls = 0;
  let releaseClose;
  const closeGate = new Promise(resolve => { releaseClose = resolve; });
  const runtime = new LettaRuntime();
  runtime.client = {
    async close() {
      closeCalls += 1;
      await closeGate;
    },
  };

  const first = runtime.stop();
  const second = runtime.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeCalls, 1);
  releaseClose();
  await Promise.all([first, second]);
  assert.equal(closeCalls, 1);
  assert.equal(runtime.client, null);
});
