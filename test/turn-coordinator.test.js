import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';

test('turn coordinator reports an expired pre-runtime deadline as a confirmed retryable timeout', async () => {
  const coordinator = new HouseTurnCoordinator({
    inferenceScheduler: { acquire: async () => () => {} },
  });
  let operationStarted = false;

  await assert.rejects(coordinator.runTurn({
    turnId: 'turn-expired-before-runtime',
    residentId: 'resident-expired-before-runtime',
    deadline_at: new Date(Date.now() - 1).toISOString(),
    timeout_ms: 1800000,
    timeout_source: 'work_run_slice',
  }, async () => {
    operationStarted = true;
    return { content: 'This must never run.' };
  }), error => {
    assert.equal(error.code, 'house_turn_timeout');
    assert.equal(error.houseRuntimeDeadlineExceeded, true);
    assert.equal(error.cancellationConfirmed, true);
    assert.equal(error.retryable, true);
    assert.equal(error.houseRuntimeSideEffects, false);
    assert.deepEqual(error.houseRuntimeTimeout, {
      timeout_ms: 1800000,
      timeout_source: 'work_run_slice',
      deadline_at: error.houseRuntimeTimeout.deadline_at,
      phase: 'before_runtime_dispatch',
    });
    return true;
  });

  assert.equal(operationStarted, false);
});
