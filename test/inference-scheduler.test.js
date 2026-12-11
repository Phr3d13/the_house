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
