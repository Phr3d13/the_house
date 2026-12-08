import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';

test('runtime stop releases a partially initialized SDK client', async () => {
  let closeCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = {
    async close() { closeCalls += 1; },
  };
  runtime.activeTurnSessions.set('resident-a', {});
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
