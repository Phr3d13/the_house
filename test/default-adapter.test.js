import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRuntimeAdapter } from '../src/runtime/default-adapter.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';

test('native runtime factory passes House storage to the inference broker for durable telemetry', async t => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const storage = { recordInferenceInvocation() {} };
  const runtime = await createDefaultRuntimeAdapter({ inferenceScheduler: scheduler, storage });
  t.after(async () => {
    await runtime.stop();
    scheduler.close();
  });
  assert.equal(runtime.broker.storage, storage);
});

test('native runtime awaits inference adapter cleanup before stopping', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const runtime = await createDefaultRuntimeAdapter({ inferenceScheduler: scheduler });
  const adapter = runtime.broker.adapters.get('ollama');
  let closeCalls = 0;
  adapter.close = async () => { closeCalls += 1; return true; };

  await runtime.stop();

  assert.equal(closeCalls, 1);
  assert.equal(runtime.broker.closed, true);
  assert.equal(runtime.broker.getStats().registered_providers, 0);
  scheduler.close();
});

test('defaults to the House-native runtime when no profile is configured', async (t) => {
  const previousRuntime = process.env.HOUSE_RUNTIME;
  const previousNativeModel = process.env.HOUSE_NATIVE_MODEL;
  delete process.env.HOUSE_RUNTIME;
  delete process.env.HOUSE_NATIVE_MODEL;
  t.after(() => {
    if (previousRuntime === undefined) delete process.env.HOUSE_RUNTIME;
    else process.env.HOUSE_RUNTIME = previousRuntime;
    if (previousNativeModel === undefined) delete process.env.HOUSE_NATIVE_MODEL;
    else process.env.HOUSE_NATIVE_MODEL = previousNativeModel;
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
  assert.equal(runtime.model.provider_id, 'ollama');
  assert.equal(runtime.model.model_id, 'qwen3:0.6b');
});


test('native adapter honors the House-selected model when no native override is configured', async (t) => {
  const previousRuntime = process.env.HOUSE_RUNTIME;
  const previousNativeModel = process.env.HOUSE_NATIVE_MODEL;
  delete process.env.HOUSE_RUNTIME;
  delete process.env.HOUSE_NATIVE_MODEL;
  t.after(() => {
    if (previousRuntime === undefined) delete process.env.HOUSE_RUNTIME;
    else process.env.HOUSE_RUNTIME = previousRuntime;
    if (previousNativeModel === undefined) delete process.env.HOUSE_NATIVE_MODEL;
    else process.env.HOUSE_NATIVE_MODEL = previousNativeModel;
  });

  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const runtime = await createDefaultRuntimeAdapter({
    inferenceScheduler: scheduler,
    model: 'ollama/qwen3:4b-instruct',
  });
  t.after(async () => {
    await runtime.stop();
    scheduler.close();
  });

  assert.equal(runtime.model.provider_id, 'ollama');
  assert.equal(runtime.model.model_id, 'qwen3:4b-instruct');
});
