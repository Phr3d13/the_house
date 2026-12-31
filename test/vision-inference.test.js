import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeInferenceRequest } from '../src/inference/contract.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { OllamaInferenceAdapter } from '../src/inference/ollama-adapter.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { ModelResidencyManager } from '../src/inference/model-residency-manager.js';
import { ModelSpaceInferenceAdapter } from '../src/model-space/inference-adapter.js';

const image = 'data:image/png;base64,aGVsbG8=';

function inferenceRequest(overrides = {}) {
  return {
    request_id: 'vision-request',
    turn_id: 'vision-turn',
    resident_id: 'resident-1',
    model: { provider_id: 'ollama', model_id: 'vision-model' },
    messages: [{ role: 'user', content: 'What is in this picture?', images: [image] }],
    ...overrides,
  };
}

test('inference contract accepts bounded image data on user messages', () => {
  const normalized = normalizeInferenceRequest(inferenceRequest());
  assert.deepEqual(normalized.messages[0].images, [image]);
});

test('inference contract rejects image data on non-user messages', () => {
  assert.throws(() => normalizeInferenceRequest(inferenceRequest({
    messages: [{ role: 'assistant', content: 'Look', images: [image] }],
  })), /images must contain 1 to 4 images on a user message/);
});

test('inference contract rejects images larger than 6 MiB decoded', () => {
  const oversized = `data:image/png;base64,${'A'.repeat(8 * 1024 * 1024 + 4)}`;
  assert.throws(() => normalizeInferenceRequest(inferenceRequest({
    messages: [{ role: 'user', content: 'Look', images: [oversized] }],
  })), /6 MiB decoded image limit/);
});

test('inference contract rejects unsupported image data URLs', () => {
  assert.throws(() => normalizeInferenceRequest(inferenceRequest({
    messages: [{ role: 'user', content: 'Look', images: ['data:image/svg+xml;base64,PHN2Zz4='] }],
  })), /JPEG, PNG, or WebP/);
});

test('Ollama adapter refuses image input for models without declared vision capability', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async () => new Response('{"capabilities":["completion","tools"]}', {
      status: 200, headers: { 'content-type': 'application/json' },
    }),
  });
  const request = normalizeInferenceRequest(inferenceRequest());
  await assert.rejects(adapter.prepareInference(request), /does not declare vision support/);
});

test('House records an image capability rejection as not_dispatched', async () => {
  const attempts = [];
  const invocations = [];
  let chatRequests = 0;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async url => {
      if (url.endsWith('/api/show')) {
        return Response.json({ capabilities: ['completion', 'tools'] });
      }
      if (url.endsWith('/api/chat')) {
        chatRequests += 1;
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected Ollama request: ${url}`);
    },
  });
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage: {
      beginProviderAttempt(row) { attempts.push(row); },
      recordInferenceInvocation(row) { invocations.push(row); },
    },
  });

  await assert.rejects(broker.execute(inferenceRequest()), /does not declare vision support/);
  assert.equal(attempts.length, 0, 'preflight rejection must precede the durable provider-attempt record');
  assert.equal(chatRequests, 0, 'preflight rejection must not submit /api/chat');
  assert.equal(invocations[0]?.status, 'not_dispatched');
});

test('Ollama adapter forwards image bytes using the native chat images field', async () => {
  let postedBody;
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/show')) {
        return new Response('{"capabilities":["completion","vision"]}', {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      postedBody = JSON.parse(options.body);
      return new Response('{"message":{"content":"A picture."},"done":true}\n', {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      });
    },
  });
  const request = normalizeInferenceRequest(inferenceRequest());
  await adapter.prepareInference(request);
  const invocation = await adapter.startInference(request);
  const events = [];
  for await (const event of invocation.events) events.push(event);
  assert.deepEqual(postedBody.messages[0].images, ['aGVsbG8=']);
  assert.equal(events.at(-1).type, 'completed');
});


test('Ollama discovers vision models and prefers an already-loaded candidate', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [
        { name: 'gemma3:4b', size: 4000 },
        { name: 'llava:7b', size: 7000 },
        { name: 'qwen3-coder-next:latest', size: 51000 },
      ] }), { status: 200 });
      if (url.endsWith('/api/ps')) return new Response(JSON.stringify({ models: [
        { name: 'llava:7b' },
        { name: 'qwen3-coder-next:latest' },
      ] }), { status: 200 });
      const model = JSON.parse(options.body).model;
      const capabilities = model === 'qwen3-coder-next:latest'
        ? ['completion', 'tools']
        : model === 'llava:7b'
          ? ['completion', 'vision', 'tools']
          : ['completion', 'vision'];
      return new Response(JSON.stringify({ capabilities }), { status: 200 });
    },
  });
  const candidates = await adapter.listModelsWithCapabilities();
  assert.deepEqual(candidates.map(model => model.model_id), ['llava:7b', 'gemma3:4b']);
  assert.equal(candidates[0].loaded, true);
  assert.equal(candidates[0].capabilities.includes('tools'), true);
});


test('Ollama vision discovery checks the assigned model first and stops at the first capable candidate', async () => {
  const inspected = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/tags')) return Response.json({ models: [
        { name: 'small-text:latest', size: 1000, digest: 'digest-small' },
        { name: 'loaded-vision:latest', size: 7000, digest: 'digest-loaded' },
        { name: 'assigned-text:latest', size: 5000, digest: 'digest-assigned' },
        { name: 'later-vision:latest', size: 9000, digest: 'digest-later' },
      ] });
      if (url.endsWith('/api/ps')) return Response.json({ models: [
        { name: 'loaded-vision:latest' },
      ] });
      if (url.endsWith('/api/show')) {
        const model = JSON.parse(options.body).model;
        inspected.push(model);
        return Response.json({
          capabilities: model === 'loaded-vision:latest'
            ? ['completion', 'vision'] : ['completion', 'tools'],
        });
      }
      throw new Error(`Unexpected Ollama request: ${url}`);
    },
  });

  const selected = await adapter.findModelWithCapability('vision', {
    preferredModelId: 'assigned-text:latest',
  });
  assert.equal(selected.model_id, 'loaded-vision:latest');
  assert.equal(selected.loaded, true);
  assert.deepEqual(inspected, ['assigned-text:latest', 'loaded-vision:latest']);
});

test('Ollama model capabilities remain cached by unchanged digest and refresh after a model pull', async t => {
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  let digest = 'digest-before-pull';
  const inspected = [];
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });

  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/tags')) return Response.json({ models: [
        { name: 'vision-model:latest', size: 4000, digest },
      ] });
      if (url.endsWith('/api/ps')) return Response.json({ models: [] });
      if (url.endsWith('/api/show')) {
        inspected.push(JSON.parse(options.body).model);
        return Response.json({ capabilities: ['completion', 'vision'] });
      }
      throw new Error(`Unexpected Ollama request: ${url}`);
    },
  });

  assert.equal((await adapter.findModelWithCapability('vision')).model_id, 'vision-model:latest');
  now += 10 * 60 * 1000;
  assert.equal((await adapter.findModelWithCapability('vision')).model_id, 'vision-model:latest');
  assert.deepEqual(inspected, ['vision-model:latest']);

  digest = 'digest-after-pull';
  assert.equal((await adapter.findModelWithCapability('vision')).model_id, 'vision-model:latest');
  assert.deepEqual(inspected, ['vision-model:latest', 'vision-model:latest']);
});

test('Ollama vision discovery inspects no more than 32 models per handoff', async () => {
  const inspected = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/tags')) return Response.json({ models: Array.from({ length: 40 }, (_, index) => ({
        name: `text-model-${index}:latest`,
        size: (index + 1) * 1000,
        digest: `digest-${index}`,
      })) });
      if (url.endsWith('/api/ps')) return Response.json({ models: [] });
      if (url.endsWith('/api/show')) {
        inspected.push(JSON.parse(options.body).model);
        return Response.json({ capabilities: ['completion', 'tools'] });
      }
      throw new Error(`Unexpected Ollama request: ${url}`);
    },
  });

  assert.equal(await adapter.findModelWithCapability('vision'), null);
  assert.equal(inspected.length, 32);
});

test('House broker leases the assigned model and selects a vision model for a temporary handoff', async () => {
  const calls = [];
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      calls.push(url);
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [
        { name: 'qwen3-coder-next:latest', size: 51000 },
        { name: 'gemma3:4b', size: 3400 },
      ] }), { status: 200 });
      if (url.endsWith('/api/ps')) return new Response(JSON.stringify({ models: [
        { name: 'qwen3-coder-next:latest' },
      ] }), { status: 200 });
      if (url.endsWith('/api/show')) {
        const model = JSON.parse(options.body).model;
        return new Response(JSON.stringify({ capabilities: model === 'gemma3:4b'
          ? ['completion', 'vision'] : ['completion', 'tools'] }), { status: 200 });
      }
      if (url.endsWith('/api/generate')) return new Response('{}', { status: 200 });
      throw new Error(`Unexpected Ollama request: ${url}`);
    },
  });
  const residencyManager = new ModelResidencyManager();
  const broker = new HouseInferenceBroker({
    scheduler: { acquire: async () => () => {} },
    adapters: [adapter],
    residencyManager,
  });
  const handoff = await broker.prepareVisionHandoff({
    residentId: 'resident-1',
    model: { provider_id: 'ollama', model_id: 'qwen3-coder-next:latest' },
    requiresTools: true,
  });
  assert.equal(handoff.switched, true);
  assert.equal(handoff.selected_model.model_id, 'gemma3:4b');
  assert.ok(handoff.lease?.id);
  assert.equal(residencyManager.getLeases().length, 1);
  assert.equal(calls.some(url => url.endsWith('/api/generate')), true);
  assert.equal(broker.releaseResidencyLease(handoff.lease.id, 'resident-1'), true);
  assert.equal(residencyManager.getLeases().length, 0);
});

test('House broker refuses a vision handoff when warm residency capacity is exhausted', async () => {
  const adapter = new OllamaInferenceAdapter({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [
        { name: 'qwen3-coder-next:latest', size: 51000 },
        { name: 'gemma3:4b', size: 3400 },
      ] }), { status: 200 });
      if (url.endsWith('/api/ps')) return new Response(JSON.stringify({ models: [
        { name: 'qwen3-coder-next:latest' },
      ] }), { status: 200 });
      if (url.endsWith('/api/show')) {
        const model = JSON.parse(options.body).model;
        return new Response(JSON.stringify({ capabilities: model === 'gemma3:4b'
          ? ['completion', 'vision'] : ['completion', 'tools'] }), { status: 200 });
      }
      throw new Error(`Unexpected Ollama request: ${url}`);
    },
  });
  const residencyManager = new ModelResidencyManager({ maxWarmLeases: 0 });
  const broker = new HouseInferenceBroker({
    scheduler: { acquire: async () => () => {} },
    adapters: [adapter],
    residencyManager,
  });
  await assert.rejects(broker.prepareVisionHandoff({
    residentId: 'resident-1',
    model: { provider_id: 'ollama', model_id: 'qwen3-coder-next:latest' },
    requiresTools: true,
  }), /denied by House residency policy: warm_lease_capacity_reached/);
});


test('Model Space vision discovery includes only models that declare vision', async () => {
  const registry = {
    findSessionForModel: () => null,
    listAvailableRemoteModels: async () => [
      { provider_id: 'model-space', model_id: 'text-model', capabilities: ['completion', 'tools'] },
      { provider_id: 'model-space', model_id: 'vision-model', capabilities: ['completion', 'vision'] },
      { provider_id: 'model-space', model_id: 'unknown-model', capabilities: [] },
    ],
  };
  const adapter = new ModelSpaceInferenceAdapter({ registry });
  assert.deepEqual(
    (await adapter.listModelsWithCapabilities()).map(model => model.model_id),
    ['vision-model'],
  );
});
