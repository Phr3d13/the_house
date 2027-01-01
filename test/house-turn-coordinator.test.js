import test from 'node:test';
import assert from 'node:assert/strict';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('House turn coordinator serializes one resident and admits another resident fairly', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const firstGate = deferred();
  const order = [];

  const first = coordinator.runTurn({ turnId: 'a1', residentId: 'resident-a' }, async () => {
    order.push('a1:start');
    await firstGate.promise;
    order.push('a1:end');
  });
  await new Promise(resolve => setImmediate(resolve));

  const second = coordinator.runTurn({ turnId: 'a2', residentId: 'resident-a' }, async () => {
    order.push('a2:start');
    order.push('a2:end');
  });
  const otherResident = coordinator.runTurn({ turnId: 'b1', residentId: 'resident-b' }, async () => {
    order.push('b1:start');
    order.push('b1:end');
  });

  assert.deepEqual(order, ['a1:start']);
  assert.equal(coordinator.getResidentStats('resident-a').queued, 1);
  assert.equal(scheduler.getStats().active, 1);
  firstGate.resolve();
  await Promise.all([first, second, otherResident]);
  assert.deepEqual(order, ['a1:start', 'a1:end', 'b1:start', 'b1:end', 'a2:start', 'a2:end']);
  assert.deepEqual(coordinator.getStats(), { closed: false, active: 0, queued: 0, residents: 0 });
  assert.equal(scheduler.getStats().active, 0);
});

test('House turn coordinator cancels a queued resident turn without dispatch', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  let secondDispatched = false;

  const first = coordinator.runTurn({ turnId: 'resident-a-1', residentId: 'resident-a' }, () => gate.promise);
  await new Promise(resolve => setImmediate(resolve));
  const second = coordinator.runTurn({ turnId: 'resident-a-2', residentId: 'resident-a' }, () => {
    secondDispatched = true;
  });
  let thirdDispatched = false;
  const third = coordinator.runTurn({ turnId: 'resident-a-3', residentId: 'resident-a' }, () => {
    thirdDispatched = true;
  });
  assert.equal(coordinator.cancelQueuedTurn('resident-a-2'), true);
  await assert.rejects(second, error => error.houseRuntimeCancelled === true);
  assert.equal(secondDispatched, false);
  assert.equal(thirdDispatched, false, 'a later turn must not overtake the still-running predecessor');
  gate.resolve();
  await Promise.all([first, third]);
  await coordinator.waitForResidentIdle('resident-a');
  assert.equal(thirdDispatched, true);
  assert.deepEqual(coordinator.getResidentStats('resident-a'), { active: 0, queued: 0, turn_ids: [] });
});

test('House turn coordinator cancellation distinguishes queued from active turns', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  const active = coordinator.runTurn({ turnId: 'active-turn', residentId: 'resident-a' }, async context => {
    context.markDispatched();
    return gate.promise;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinator.isTurnActive('active-turn'), true);
  assert.equal(coordinator.cancelQueuedTurn('active-turn'), false);
  gate.resolve();
  await active;
  assert.equal(coordinator.isTurnActive('active-turn'), false);
});

test('House turn coordinator cancellation while waiting for a global permit releases resident FIFO', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  const first = coordinator.runTurn({ turnId: 'blocker', residentId: 'resident-b' }, () => gate.promise);
  await new Promise(resolve => setImmediate(resolve));

  let dispatched = false;
  const queued = coordinator.runTurn({ turnId: 'waiting', residentId: 'resident-a' }, () => {
    dispatched = true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinator.getResidentStats('resident-a').queued, 1);
  assert.equal(coordinator.cancelQueuedTurn('waiting'), true);
  await assert.rejects(queued, error => error.houseRuntimeCancelled === true);
  assert.equal(dispatched, false);
  gate.resolve();
  await first;
  assert.equal(scheduler.getStats().active, 0);
});

test('House turn coordinator labels late shutdown admissions as cancelled', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  coordinator.close(new Error('House server is shutting down'));

  await assert.rejects(
    coordinator.runTurn({ turnId: 'late-shutdown-turn', residentId: 'resident-a' }, async () => {
      assert.fail('a closed coordinator must never dispatch new work');
    }),
    error => error.houseRuntimeCancelled === true &&
      error.houseRuntimeCancellationReason === 'House server is shutting down',
  );
  assert.equal(scheduler.getStats().active, 0);
  assert.equal(scheduler.getStats().queued, 0);
  scheduler.close();
});

test('House turn coordinator exposes admitted pre-dispatch phase and aborts it on close', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  let executionSignal;
  const turn = coordinator.runTurn(
    { turnId: 'admitted-before-dispatch', residentId: 'resident-a' },
    context => new Promise((_, reject) => {
      executionSignal = context.signal;
      context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
    }),
  );
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(coordinator.getTurnExecutionPhase('admitted-before-dispatch'), 'admitted');
  coordinator.close(new Error('House server is shutting down'));
  assert.equal(executionSignal.aborted, true);
  await assert.rejects(
    turn,
    error => error.houseRuntimeCancelled === true &&
      error.houseRuntimeCancellationReason === 'House server is shutting down',
  );
  assert.equal(coordinator.getTurnExecutionPhase('admitted-before-dispatch'), null);
  scheduler.close();
});

test('House turn coordinator close rejects queued work but does not interrupt admitted work', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  const active = coordinator.runTurn({ turnId: 'active', residentId: 'resident-a' }, context => {
    context.markDispatched();
    return gate.promise;
  });
  await new Promise(resolve => setImmediate(resolve));
  const queued = coordinator.runTurn({ turnId: 'queued', residentId: 'resident-a' }, async () => {
    assert.fail('queued operation must not run after close');
  });
  coordinator.close();
  await assert.rejects(queued, error => error.houseRuntimeCancelled === true);
  assert.equal(coordinator.isTurnActive('active'), true);
  gate.resolve();
  await active;
  assert.equal(coordinator.getStats().active, 0);
});

import { HouseTurnExecutionLease } from '../src/turn/execution-lease.js';

test('House execution lease enforces the admitted-to-dispatched boundary', () => {
  const lease = new HouseTurnExecutionLease({ turnId: 'lease-1', residentId: 'resident-a' });
  assert.equal(lease.getSnapshot().phase, 'queued');
  assert.equal(lease.cancelBeforeDispatch(), true);
  assert.equal(lease.signal.aborted, true);
  assert.throws(() => lease.markAdmitted(), /Turn cancelled by House owner before runtime dispatch/);
  assert.equal(lease.signal.reason.houseRuntimeCancelled, true);
  assert.equal(lease.getSnapshot().phase, 'queued');
});

test('House execution lease refuses cancellation after dispatch', () => {
  const lease = new HouseTurnExecutionLease({ turnId: 'lease-2', residentId: 'resident-a' });
  lease.markAdmitted();
  const context = lease.context;
  assert.equal(Object.isFrozen(context), true);
  assert.equal(context.inferenceAdmitted, true);
  context.markDispatched();
  assert.equal(lease.getSnapshot().phase, 'dispatched');
  assert.equal(typeof lease.getSnapshot().dispatched_at, 'string');
  assert.equal(context.cancelBeforeDispatch(), false);
  assert.equal(lease.signal.aborted, false);
  assert.throws(() => context.markDispatched(), /Cannot dispatch.*dispatched/);
  lease.markSettled();
  assert.equal(lease.getSnapshot().phase, 'settled');
  assert.equal(context.cancelBeforeDispatch(), false);
});

test('House execution lease cancellation is idempotent before dispatch', () => {
  const lease = new HouseTurnExecutionLease({ turnId: 'lease-3', residentId: 'resident-a' });
  const reason = new Error('owner requested cancellation');
  assert.equal(lease.cancelBeforeDispatch(reason), true);
  assert.equal(lease.cancelBeforeDispatch(reason), true);
  assert.equal(lease.signal.reason, reason);
  assert.equal(lease.signal.reason.houseRuntimeCancelled, true);
});

test('coordinator transfers its single scheduler permit to the inference broker', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  let releaseFromBroker;
  await coordinator.runTurn({ turnId: 'transfer-1', residentId: 'resident-a' }, async context => {
    assert.equal(scheduler.getStats().active, 1);
    assert.equal(context.inferenceAdmitted, true);
    releaseFromBroker = context.inferenceAdmission.claim();
    assert.equal(scheduler.getStats().active, 1);
    releaseFromBroker();
    assert.equal(scheduler.getStats().active, 0);
  });
  assert.equal(scheduler.getStats().active, 0);
});

test('House turn coordinator reports resident and inference queue phases in order', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const phases = [];
  await coordinator.runTurn({
    turnId: 'phase-reporting-turn',
    residentId: 'resident-phase',
    inferenceLane: 'recovery',
    onPhase: phase => phases.push(phase),
  }, async context => {
    assert.equal(context.inferenceLane, 'recovery');
    return 'done';
  });
  assert.deepEqual(phases, ['resident_queue', 'inference_queue', 'active']);
  assert.equal(coordinator.getStats().active, 0);
  assert.equal(scheduler.getStats().active, 0);
});

test('House turn coordinator expires a queued turn at its absolute deadline', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  const first = coordinator.runTurn(
    { turnId: 'deadline-blocker', residentId: 'resident-a' },
    () => gate.promise,
  );
  await new Promise(resolve => setImmediate(resolve));

  let dispatched = false;
  const queued = coordinator.runTurn({
    turnId: 'deadline-queued',
    residentId: 'resident-a',
    deadline_at: new Date(Date.now() + 25).toISOString(),
  }, () => { dispatched = true; });

  await assert.rejects(queued, error =>
    error.code === 'house_turn_timeout' &&
    error.houseRuntimeDeadlineExceeded === true &&
    error.houseRuntimeCancelled !== true,
  );
  assert.equal(dispatched, false);
  gate.resolve();
  await first;
  assert.equal(coordinator.getStats().queued, 0);
  scheduler.close();
});

test('House turn coordinator rejects malformed absolute deadlines', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  await assert.rejects(
    coordinator.runTurn({
      turnId: 'bad-deadline',
      residentId: 'resident-a',
      deadline_at: 'not-a-date',
    }, async () => 'unreachable'),
    /deadline_at must be a valid date\/time string/,
  );
  scheduler.close();
});


test('House turn coordinator propagates a stable trace ID through async work and diagnostics', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const { houseDebug } = await import('../src/diagnostics/debug-logger.js');
  const originalInfo = console.info;
  const lines = [];
  try {
    console.info = line => lines.push(String(line));
    houseDebug.setEnabled(true);
    const result = await coordinator.runTurn({ turnId: 'trace-turn-1', residentId: 'resident-trace' }, async context => {
      assert.equal(context.traceId, 'trace-turn-1');
      await Promise.resolve();
      assert.deepEqual(houseDebug.context.getStore(), {
        trace_id: 'trace-turn-1', turn_id: 'trace-turn-1', resident_id: 'resident-trace',
      });
      return 'done';
    });
    assert.equal(result, 'done');
    const records = lines.filter(line => line.startsWith('[House debug] ')).map(line => JSON.parse(line.replace(/^\[House debug\] /, '')));
    assert.ok(records.length >= 3);
    assert.ok(records.every(record => record.trace_id === 'trace-turn-1' && record.turn_id === 'trace-turn-1' && record.resident_id === 'resident-trace'));
    assert.ok(records.some(record => record.event === 'execution_started'));
    assert.ok(records.some(record => record.event === 'execution_completed'));
    assert.ok(records.some(record => record.event === 'settled'));
  } finally {
    houseDebug.setEnabled(false);
    console.info = originalInfo;
    scheduler.close();
  }
});


test('cooperative yield only targets active autonomy/background turns and never aborts inference', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  let context;
  const running = coordinator.runTurn({
    turnId: 'autonomy-yield',
    residentId: 'resident-yield',
    inferenceLane: 'work_run',
    cooperativeYieldable: true,
    cooperativeYieldOnHumanInteraction: true,
  }, async executionContext => {
    context = executionContext;
    executionContext.markDispatched();
    await gate.promise;
    return 'settled';
  });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(coordinator.requestCooperativeYield('resident-yield', 'owner_message'), true);
  assert.equal(coordinator.isCooperativeYieldRequested('autonomy-yield'), true);
  assert.deepEqual(context.getYieldRequest(), { reason: 'owner_message' });
  assert.equal(context.shouldYield(), true);
  assert.equal(context.cooperativeYieldSignal.aborted, true,
    'cooperative yield must withdraw queued provider work');
  assert.equal(context.cooperativeYieldSignal.reason.houseCooperativeYield, true);
  assert.equal(context.signal.aborted, false, 'cooperative yield must not abort an in-flight provider request');

  gate.resolve();
  assert.equal(await running, 'settled');
  assert.equal(coordinator.requestCooperativeYield('resident-yield'), false);
  assert.equal(coordinator.getStats().active, 0);
  scheduler.close();
});

test('cooperative yield withdraws a Dreaming turn waiting for a global inference permit', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const blocker = await scheduler.acquire({ lane: 'interactive' });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  let operationStarted = false;
  const queued = coordinator.runTurn({
    turnId: 'dreaming-global-queue',
    residentId: 'resident-global-queue',
    inferenceLane: 'dreaming',
    cooperativeYieldable: true,
    cooperativeYieldOnHumanInteraction: true,
  }, async () => {
    operationStarted = true;
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduler.getStats().queued, 1);
  assert.equal(coordinator.requestCooperativeYield('resident-global-queue', 'owner_message'), true);
  await assert.rejects(queued, error => error.houseCooperativeYield === true);
  assert.equal(operationStarted, false,
    'a Dreaming turn that has not acquired its House admission permit must not start');
  blocker();
  assert.deepEqual(scheduler.getStats(), {
    maxConcurrent: 1, active: 0, queued: 0, closed: false,
  });
  scheduler.close();
});

test('cooperative yield does not mask uncertain cancellation from an active operation', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const uncertain = new Error('backend cancellation could not be confirmed');
  uncertain.code = 'inference_cancellation_unconfirmed';
  uncertain.cancellationConfirmed = false;

  const active = coordinator.runTurn({
    turnId: 'dreaming-active-uncertain',
    residentId: 'resident-active-uncertain',
    inferenceLane: 'dreaming',
    cooperativeYieldable: true,
    cooperativeYieldOnHumanInteraction: true,
  }, async () => {
    assert.equal(coordinator.requestCooperativeYield('resident-active-uncertain', 'owner_message'), true);
    throw uncertain;
  });

  await assert.rejects(active, error => error === uncertain,
    'an active provider uncertainty must not be rewritten as a successful cooperative yield');
  assert.equal(coordinator.getStats().active, 0);
  scheduler.close();
});

test('cooperative yield does not interrupt interactive turns', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  let context;
  const running = coordinator.runTurn({
    turnId: 'interactive-not-yielded',
    residentId: 'resident-interactive',
    inferenceLane: 'interactive',
    cooperativeYieldable: false,
  }, async executionContext => {
    context = executionContext;
    await gate.promise;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinator.requestCooperativeYield('resident-interactive'), false);
  assert.equal(context.shouldYield(), false);
  gate.resolve();
  await running;
  scheduler.close();
});


test('cooperative yield withdraws an autonomous turn waiting in the resident FIFO', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const activeGate = deferred();
  let queuedDispatched = false;
  const active = coordinator.runTurn({
    turnId: 'human-turn-active',
    residentId: 'resident-queued-yield',
    inferenceLane: 'interactive',
  }, async () => activeGate.promise);
  await new Promise(resolve => setImmediate(resolve));

  const queued = coordinator.runTurn({
    turnId: 'work-run-waiting',
    residentId: 'resident-queued-yield',
    inferenceLane: 'work_run',
    cooperativeYieldable: true,
    cooperativeYieldOnHumanInteraction: true,
  }, async () => {
    queuedDispatched = true;
    return 'observed';
  });

  assert.equal(coordinator.requestCooperativeYield('resident-queued-yield', 'owner_message'), true);
  activeGate.resolve();
  await active;
  await assert.rejects(queued, error => error.houseCooperativeYield === true);
  assert.equal(queuedDispatched, false, 'a queued autonomous turn must yield before runtime/provider dispatch');
  assert.equal(coordinator.getStats().active, 0);
  scheduler.close();
});


test('targeted conversation interjection requests yield only for the exact resident turn', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 2 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const gate = deferred();
  let activeSawYield = false;
  let queuedSawYield = null;

  const active = coordinator.runTurn({
    turnId: 'interjection-target',
    residentId: 'resident-a',
    cooperativeYieldable: true,
  }, async context => {
    context.markDispatched();
    await gate.promise;
    activeSawYield = context.shouldYield();
    assert.equal(context.getYieldRequest()?.reason, 'human_interjection');
  });
  await new Promise(resolve => setImmediate(resolve));

  const autonomy = coordinator.runTurn({
    turnId: 'autonomy-cycle',
    residentId: 'resident-a',
    cooperativeYieldable: true,
    cooperativeYieldOnHumanInteraction: true,
  }, async context => {
    await Promise.resolve();
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinator.requestCooperativeYield('resident-a', 'human_interaction'), true);
  assert.equal(coordinator.isCooperativeYieldRequested('autonomy-cycle'), true);
  // Explicit user interjections use the exact-turn API instead of this broad
  // autonomy-only wake-up path.
  const queued = coordinator.runTurn({
    turnId: 'unrelated-queued-turn',
    residentId: 'resident-a',
    cooperativeYieldable: true,
  }, async context => {
    queuedSawYield = context.shouldYield();
  });

  assert.equal(coordinator.requestCooperativeYieldForTurn(
    'interjection-target', 'resident-a', 'human_interjection',
  ), true);
  assert.equal(coordinator.requestCooperativeYieldForTurn(
    'interjection-target', 'resident-b', 'human_interjection',
  ), false);
  assert.equal(coordinator.requestCooperativeYieldForTurn(
    'unrelated-queued-turn', 'resident-b', 'human_interjection',
  ), false);

  gate.resolve();
  await Promise.all([active, queued]);
  await assert.rejects(autonomy, error => error.houseCooperativeYield === true);
  assert.equal(activeSawYield, true);
  assert.equal(queuedSawYield, false,
    'an interjection for one turn must not mark later FIFO turns for yielding');
  scheduler.close();
});


test('targeted interjection yield survives the turn-registration race', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  assert.equal(coordinator.requestCooperativeYieldForTurn(
    'turn-not-registered-yet', 'resident-race', 'human_interjection',
  ), true);

  let executed = false;
  await assert.rejects(coordinator.runTurn({
    turnId: 'turn-not-registered-yet',
    residentId: 'resident-race',
    cooperativeYieldable: true,
  }, async () => {
    executed = true;
  }), error => error.houseCooperativeYield === true);
  assert.equal(executed, false, 'a targeted interjection arriving before admission must prevent provider work from starting');
  assert.equal(coordinator.pendingCooperativeYields.size, 0);
  scheduler.close();
});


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


test('turn settlement waiters can subscribe before exact-turn admission', async () => {
  const coordinator = new HouseTurnCoordinator({
    inferenceScheduler: new InferenceScheduler({ maxConcurrent: 1 }),
  });
  const settled = coordinator.waitForTurn('late-registration', { timeoutMs: 5_000 });
  const turn = coordinator.runTurn({ turnId: 'late-registration', residentId: 'resident-late-registration' }, async () => 'settled');
  assert.equal(await settled, true);
  assert.equal(await turn, 'settled');
  assert.equal(await coordinator.waitForTurn('late-registration'), true);
});


test('House turn coordinator logs owner-requested cancellation as informational', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const { houseDebug } = await import('../src/diagnostics/debug-logger.js');
  const infoLines = [];
  const errorLines = [];
  const originalInfo = console.info;
  const originalError = console.error;

  try {
    console.info = line => infoLines.push(String(line));
    console.error = line => errorLines.push(String(line));
    houseDebug.setEnabled(true);

    const cancellation = new Error('Cancelled by House owner');
    cancellation.houseRuntimeCancelled = true;
    await assert.rejects(
      coordinator.runTurn(
        { turnId: 'owner-cancelled-debug-turn', residentId: 'resident-owner-cancelled' },
        async () => { throw cancellation; },
      ),
      error => error === cancellation,
    );

    const records = infoLines
      .filter(line => line.startsWith('[House debug] '))
      .map(line => JSON.parse(line.slice('[House debug] '.length)));
    assert.ok(records.some(record =>
      record.category === 'turn' &&
      record.event === 'execution_cancelled' &&
      record.level === 'info',
    ));
    assert.equal(records.some(record => record.event === 'execution_failed'), false);
    assert.equal(errorLines.some(line => line.startsWith('[House debug] ')), false);
  } finally {
    houseDebug.setEnabled(false);
    console.info = originalInfo;
    console.error = originalError;
    scheduler.close();
  }
});
