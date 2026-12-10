import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeInferenceRequest } from '../src/inference/contract.js';
import { OllamaInferenceAdapter } from '../src/inference/ollama-adapter.js';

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
  await assert.rejects(adapter.startInference(request), /does not declare vision support/);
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
  const invocation = await adapter.startInference(request);
  const events = [];
  for await (const event of invocation.events) events.push(event);
  assert.deepEqual(postedBody.messages[0].images, ['aGVsbG8=']);
  assert.equal(events.at(-1).type, 'completed');
});
