import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readExecutionStatus,
  cancelExecutionConfirmed,
  interruptExecution,
  closeExecutionHandle,
} from '../src/runtime/provider-execution-handle.js';

test('House provider execution status is normalized and provider-neutral', async () => {
  const handle = {
    async getStatus() {
      return { busy: true, operationIds: ['op-1', 7, 'op-2'], raw: { provider_secret: true } };
    },
  };
  assert.deepEqual(await readExecutionStatus(handle), {
    busy: true,
    operationIds: ['op-1', 'op-2'],
  });
  assert.deepEqual(await readExecutionStatus({}), {
    busy: null,
    operationIds: [],
  });
});

test('House provider cancellation requires explicit confirmation', async () => {
  assert.equal(await cancelExecutionConfirmed({ async cancel() { return true; } }), true);
  assert.equal(await cancelExecutionConfirmed({ async cancel() { return { confirmed: true }; } }), true);
  assert.equal(await cancelExecutionConfirmed({ async cancel() { return { requested: true }; } }), false);
  assert.equal(await cancelExecutionConfirmed({ async interrupt() { return true; } }), false);
  assert.equal(await cancelExecutionConfirmed({}), false);
});

test('House provider interruption and cleanup remain separate operations', async () => {
  let interrupted = 0;
  let closed = 0;
  const handle = {
    async interrupt() { interrupted += 1; return true; },
    async close() { closed += 1; return true; },
  };
  assert.equal(await interruptExecution(handle), true);
  assert.equal(interrupted, 1);
  assert.equal(await closeExecutionHandle(handle), true);
  assert.equal(closed, 1);
  assert.equal(await closeExecutionHandle({}), false);
});
