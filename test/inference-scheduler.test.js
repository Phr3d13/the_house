import test from 'node:test';
import assert from 'node:assert/strict';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('inference scheduler admits no more than its configured concurrency', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 2 });
  const first = await scheduler.acquire();
  const second = await scheduler.acquire();
  let thirdAdmitted = false;
  const thirdPromise = scheduler.acquire().then(release => {
    thirdAdmitted = true;
    return release;
  });

  await Promise.resolve();
  assert.equal(thirdAdmitted, false);
  assert.deepEqual(scheduler.getStats(), {
    maxConcurrent: 2, active: 2, queued: 1, closed: false,
  });

  first();
  const third = await thirdPromise;
  assert.equal(thirdAdmitted, true);
  assert.equal(scheduler.getStats().active, 2);
  second();
  third();
  assert.equal(scheduler.getStats().active, 0);
});

test('inference scheduler admits queued requests in FIFO order', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const first = await scheduler.acquire();
  const order = [];
  const second = scheduler.acquire().then(release => {
    order.push('second');
    return release;
  });
  const third = scheduler.acquire().then(release => {
    order.push('third');
    return release;
  });

  first();
  const releaseSecond = await second;
  assert.deepEqual(order, ['second']);
  releaseSecond();
  const releaseThird = await third;
  assert.deepEqual(order, ['second', 'third']);
  releaseThird();
});

test('an aborted queued inference request is removed without consuming a slot', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const activeRelease = await scheduler.acquire();
  const controller = new AbortController();
  const queued = scheduler.acquire({ signal: controller.signal });
  controller.abort(new Error('owner cancelled queued turn'));

  await assert.rejects(queued, /owner cancelled queued turn/);
  assert.deepEqual(scheduler.getStats(), {
    maxConcurrent: 1, active: 1, queued: 0, closed: false,
  });
  activeRelease();
  assert.equal(scheduler.getStats().active, 0);
});

test('inference scheduler run releases its slot after success and failure', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  assert.equal(await scheduler.run(async () => 'complete'), 'complete');
  assert.equal(scheduler.getStats().active, 0);

  await assert.rejects(
    scheduler.run(async () => { throw new Error('inference failed'); }),
    /inference failed/,
  );
  assert.equal(scheduler.getStats().active, 0);
});

test('closing the inference scheduler rejects queued work but leaves active work owned by its caller', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const activeRelease = await scheduler.acquire();
  const queued = scheduler.acquire();
  scheduler.close(new Error('runtime shutting down'));

  await assert.rejects(queued, /runtime shutting down/);
  assert.deepEqual(scheduler.getStats(), {
    maxConcurrent: 1, active: 1, queued: 0, closed: true,
  });
  activeRelease();
  assert.equal(scheduler.getStats().active, 0);
  await assert.rejects(scheduler.acquire(), /Inference scheduler is closed/);
});

test('inference scheduler validates its concurrency limit', () => {
  assert.throws(() => new InferenceScheduler({ maxConcurrent: 0 }), /positive safe integer/);
  assert.throws(() => new InferenceScheduler({ maxConcurrent: 1.5 }), /positive safe integer/);
});

test('pre-aborted requests never enter the queue', async () => {
  const scheduler = new InferenceScheduler();
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));

  await assert.rejects(scheduler.acquire({ signal: controller.signal }), /already cancelled/);
  assert.deepEqual(scheduler.getStats(), {
    maxConcurrent: 1, active: 0, queued: 0, closed: false,
  });
});


test('inference scheduler prioritizes urgent lanes and preserves FIFO ties', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1, now: () => 0 });
  const blocker = await scheduler.acquire();
  const order = [];
  const enqueue = (name, lane) => scheduler.acquire({ lane }).then(release => {
    order.push(name);
    return release;
  });

  const dreaming = enqueue('dreaming', 'dreaming');
  const autonomy = enqueue('autonomy', 'autonomy');
  const workRun = enqueue('work-run', 'work_run');
  const evidence = enqueue('evidence', 'evidence');
  const recovery = enqueue('recovery', 'recovery');
  const interactiveA = enqueue('interactive-a', 'interactive');
  const interactiveB = enqueue('interactive-b', 'interactive');
  const safety = enqueue('safety', 'safety');

  blocker();
  const releaseSafety = await safety;
  releaseSafety();
  const releaseInteractiveA = await interactiveA;
  releaseInteractiveA();
  const releaseInteractiveB = await interactiveB;
  releaseInteractiveB();
  const releaseRecovery = await recovery;
  releaseRecovery();
  const releaseWorkRun = await workRun;
  releaseWorkRun();
  const releaseEvidence = await evidence;
  releaseEvidence();
  const releaseAutonomy = await autonomy;
  releaseAutonomy();
  const releaseDreaming = await dreaming;
  releaseDreaming();
  assert.deepEqual(order, [
    'safety', 'interactive-a', 'interactive-b', 'recovery',
    'work-run', 'evidence', 'autonomy', 'dreaming',
  ]);
  assert.equal(scheduler.getStats().active, 0);
});

test('inference lane aging eventually admits long-waiting background work', async () => {
  let clock = 0;
  const scheduler = new InferenceScheduler({
    maxConcurrent: 1,
    now: () => clock,
    agingIntervalMs: 5000,
  });
  const blocker = await scheduler.acquire();
  const order = [];
  const dreaming = scheduler.acquire({ lane: 'dreaming' }).then(release => {
    order.push('dreaming');
    return release;
  });

  clock = 45_000;
  const interactive = scheduler.acquire({ lane: 'interactive' }).then(release => {
    order.push('interactive');
    return release;
  });
  const safety = scheduler.acquire({ lane: 'safety' }).then(release => {
    order.push('safety');
    return release;
  });

  blocker();
  const releaseSafety = await safety;
  assert.deepEqual(order, ['safety'], 'the safety lane remains reserved above all aged routine work');
  releaseSafety();
  const releaseDreaming = await dreaming;
  assert.deepEqual(order, ['safety', 'dreaming'],
    'aging raises old dreaming work above newer non-safety interactive work');
  releaseDreaming();
  const releaseInteractive = await interactive;
  assert.deepEqual(order, ['safety', 'dreaming', 'interactive']);
  releaseInteractive();
});

test('invalid and cancelled inference lanes cannot occupy scheduler capacity', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  assert.throws(() => scheduler.acquire({ lane: 'unrecognized' }), /Inference lane must be one of/);
  const blocker = await scheduler.acquire();
  const controller = new AbortController();
  const urgent = scheduler.acquire({ lane: 'safety', signal: controller.signal });
  const routine = scheduler.acquire({ lane: 'autonomy' });
  controller.abort(new Error('safety request withdrawn'));
  await assert.rejects(urgent, /safety request withdrawn/);

  blocker();
  const releaseRoutine = await routine;
  assert.equal(scheduler.getStats().active, 1);
  releaseRoutine();
  assert.equal(scheduler.getStats().active, 0);
});
