import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRuntimeAdapter } from '../src/runtime/default-adapter.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';

test('defaults to the House-native runtime when no profile is configured', async (t) => {
  const previous = process.env.HOUSE_RUNTIME;
  delete process.env.HOUSE_RUNTIME;
  t.after(() => {
    if (previous === undefined) delete process.env.HOUSE_RUNTIME;
    else process.env.HOUSE_RUNTIME = previous;
  });

  // HouseServer owns and injects the shared scheduler. Mirror that production
  // dependency here instead of asking the adapter to invent a second scheduler.
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const runtime = await createDefaultRuntimeAdapter({ inferenceScheduler: scheduler });
  t.after(async () => {
    await runtime.stop();
    // The adapter owns its broker, but the caller retains scheduler ownership.
    assert.equal(scheduler.closed, false);
    scheduler.close();
  });

  assert.equal(runtime.constructor.name, 'HouseTextResidentRuntime');
});
