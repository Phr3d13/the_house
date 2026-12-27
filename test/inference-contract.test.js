import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INFERENCE_ADAPTER_CONTRACT_VERSION, INFERENCE_EVENT_SCHEMA_VERSION,
  normalizeInferenceRequest, normalizeInferenceEvent,
  assertInferenceAdapter, assertInferenceExecutionHandle,
  createInferenceEventValidator, cancelInferenceConfirmed,
} from '../src/inference/contract.js';

const makeRequest = (overrides = {}) => ({
  request_id: 'inference-1', turn_id: 'turn-1', resident_id: 'resident-1',
  model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
  messages: [{ role: 'system', content: 'Be useful.' }, { role: 'user', content: 'Hello.' }],
  options: { temperature: 0.4, top_p: 0.9, max_output_tokens: 128, stop: ['END'] },
  deadline_at: '2026-12-09T15:00:00.000Z', ...overrides,
});
const makeEvent = (type, sequence, data, overrides = {}) => ({
  schema_version: INFERENCE_EVENT_SCHEMA_VERSION, request_id: 'inference-1',
  sequence, type, occurred_at: '2026-12-09T14:00:00.000Z', data, ...overrides,
});

test('request is normalized and frozen without provider session or resident identity leakage', () => {
  const controller = new AbortController();
  const normalized = normalizeInferenceRequest(makeRequest({ signal: controller.signal }));
  assert.equal(normalized.contract_version, INFERENCE_ADAPTER_CONTRACT_VERSION);
  assert.equal(normalized.model.model_id, 'qwen3:4b');
  assert.equal(normalized.signal, controller.signal);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.messages[0]), true);
  assert.equal(Object.hasOwn(normalized, 'session_id'), false);
  assert.equal(Object.hasOwn(normalized, 'agent_id'), false);
});

test('inference request preserves an optional per-invocation thinking policy', () => {
  assert.equal(normalizeInferenceRequest(makeRequest({ thinking: false })).thinking, false);
  assert.equal(normalizeInferenceRequest(makeRequest({ thinking: true })).thinking, true);
  assert.equal(Object.hasOwn(normalizeInferenceRequest(makeRequest()), 'thinking'), false);
  assert.throws(() => normalizeInferenceRequest(makeRequest({ thinking: 'low' })), /thinking must be a boolean/);
});

test('inference request accepts the expanded House capability catalog but keeps a finite tool limit', () => {
  const definition = index => ({
    type: 'function',
    function: {
      name: `house_capability_${index}`,
      description: 'House capability',
      parameters: { type: 'object', properties: {} },
    },
  });
  const fullCatalog = Array.from({ length: 38 }, (_, index) => definition(index));
  assert.equal(normalizeInferenceRequest(makeRequest({ tools: fullCatalog })).tools.length, 38);
  assert.throws(
    () => normalizeInferenceRequest(makeRequest({ tools: Array.from({ length: 65 }, (_, index) => definition(index)) })),
    /at most 64 definitions/,
  );
});

test('request rejects missing identity, malformed messages, deadlines and generation options', () => {
  assert.throws(() => normalizeInferenceRequest({}), /request_id/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({ messages: [] })), /non-empty array/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({ messages: [{ role: 'developer', content: 'x' }] })), /unsupported role/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({ deadline_at: 'tomorrow' })), /valid ISO-8601/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({ options: { temperature: 3 } })), /temperature/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({ options: { max_output_tokens: 0 } })), /max_output_tokens/);
});

test('content, usage and completed events normalize while stripping provider fields', () => {
  const delta = normalizeInferenceEvent(makeEvent('content.delta', 1, { text: 'Hello', raw_provider_payload: 'hidden' }), { requestId: 'inference-1', expectedSequence: 1 });
  assert.deepEqual(delta.data, { text: 'Hello' });
  assert.equal(Object.hasOwn(delta, 'raw_provider_payload'), false);
  assert.deepEqual(normalizeInferenceEvent(makeEvent('usage', 2, {
    input_tokens: 12, output_tokens: 4, total_tokens: 16,
    cached_input_tokens: 3, cache_write_tokens: 2, reasoning_tokens: 5,
    duration_ms: 1200.5, time_to_first_content_ms: 340.25,
    provider_metadata: 'hidden',
  })).data, {
    input_tokens: 12, output_tokens: 4, total_tokens: 16,
    cached_input_tokens: 3, cache_write_tokens: 2, reasoning_tokens: 5,
    duration_ms: 1200.5, time_to_first_content_ms: 340.25,
  });
  assert.deepEqual(normalizeInferenceEvent(makeEvent('completed', 3, { finish_reason: 'stop' })).data, { finish_reason: 'stop' });
});

test('failed and cancelled events have explicit semantics', () => {
  assert.deepEqual(normalizeInferenceEvent(makeEvent('failed', 1, { code: 'unavailable', message: 'Backend unavailable', retryable: true, raw: 'hidden' })).data, { code: 'unavailable', message: 'Backend unavailable', retryable: true });
  assert.deepEqual(normalizeInferenceEvent(makeEvent('cancelled', 1, { confirmed: false, reason: 'transport interrupted', provider_state: 'hidden' })).data, { confirmed: false, reason: 'transport interrupted' });
});

test('event validation rejects mismatched correlation, sequence and malformed payloads', () => {
  assert.throws(() => normalizeInferenceEvent(makeEvent('content.delta', 1, { text: 'x' }), { requestId: 'other' }), /does not match/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('content.delta', 2, { text: 'x' }), { expectedSequence: 1 }), /sequence must be 1/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('content.delta', 1, { text: '' })), /non-empty text/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('usage', 1, { output_tokens: -1 })), /non-negative/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('usage', 1, { duration_ms: -1 })), /non-negative finite number/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('usage', 1, { time_to_first_content_ms: Infinity })), /non-negative finite number/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('usage', 1, { provider_duration_ns: 123 })), /at least one metric/);
  assert.throws(() => normalizeInferenceEvent(makeEvent('raw-provider-event', 1, {})), /Unsupported inference event type/);
});

test('fake adapter returns a validated async event stream and explicit cancellation result', async () => {
  const adapter = {
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(req) {
      assert.equal(req.request_id, 'inference-1');
      return {
        events: (async function* () {
          yield makeEvent('content.delta', 1, { text: 'Hello' });
          yield makeEvent('completed', 2, { finish_reason: 'stop' });
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
  assert.equal(assertInferenceAdapter(adapter), adapter);
  const handle = assertInferenceExecutionHandle(await adapter.startInference(normalizeInferenceRequest(makeRequest())));
  const received = [];
  for await (const raw of handle.events) received.push(normalizeInferenceEvent(raw, { requestId: 'inference-1', expectedSequence: received.length + 1 }));
  assert.deepEqual(received.map(item => item.type), ['content.delta', 'completed']);
  assert.equal(await handle.cancel(), false);
  assert.equal(await handle.close(), true);
});

test('adapter and execution handle validators fail closed', () => {
  assert.throws(() => assertInferenceAdapter({ contractVersion: 1 }), /startInference/);
  assert.throws(() => assertInferenceAdapter({ contractVersion: 2, startInference() {} }), /contractVersion/);
  assert.throws(() => assertInferenceExecutionHandle({ events: [] }), /AsyncIterable/);
  assert.throws(() => assertInferenceExecutionHandle({ events: (async function* () {})(), close() {} }), /cancel/);
});


test('per-request stream validator enforces contiguous sequence and one terminal event', () => {
  const validate = createInferenceEventValidator('inference-1');
  assert.equal(validate(makeEvent('content.delta', 1, { text: 'a' })).sequence, 1);
  assert.equal(validate(makeEvent('tool.call', 2, {
    id: 'call-1', name: 'house_datetime', arguments: {},
  })).type, 'tool.call');
  assert.equal(validate(makeEvent('completed', 3, { finish_reason: 'stop' })).type, 'completed');
  assert.throws(() => validate(makeEvent('content.delta', 3, { text: 'late' })), /after its terminal event/);

  const gap = createInferenceEventValidator('inference-1');
  assert.throws(() => gap(makeEvent('usage', 2, { output_tokens: 2 })), /sequence must be 1/);
});

test('cancellation helper accepts only explicit true confirmation', async () => {
  const base = { events: (async function* () {})(), close: async () => true };
  assert.equal(await cancelInferenceConfirmed({ ...base, cancel: async () => true }), true);
  assert.equal(await cancelInferenceConfirmed({ ...base, cancel: async () => false }), false);
  assert.equal(await cancelInferenceConfirmed({ ...base, cancel: async () => undefined }), false);
  assert.equal(await cancelInferenceConfirmed({ ...base, cancel: async () => { throw new Error('transport lost'); } }), false);
});


test('inference contract bounds tool definitions and normalizes House-neutral tool calls', () => {
  const tool = {
    type: 'function',
    function: {
      name: 'house_datetime',
      description: 'Read the House clock.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  };
  const normalized = normalizeInferenceRequest(makeRequest({ tools: [tool] }));
  assert.deepEqual(normalized.tools, [tool]);
  assert.equal(Object.isFrozen(normalized.tools), true);
  assert.deepEqual(normalizeInferenceEvent(makeEvent('tool.call', 1, {
    id: 'call-1', name: 'house_datetime', arguments: {},
    provider_payload: 'must not escape',
  })).data, { id: 'call-1', name: 'house_datetime', arguments: {} });
  assert.throws(() => normalizeInferenceEvent(makeEvent('tool.call', 1, {
    id: 'call-1', name: 'house_datetime', arguments: 'not-an-object',
  })), /arguments must be an object/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({
    tools: [{ type: 'shell', function: { name: 'run' } }],
  })), /function definition/);
});


test('inference contract preserves bounded assistant tool calls and linked tool results', () => {
  const normalized = normalizeInferenceRequest(makeRequest({
    messages: [
      { role: 'assistant', content: 'Checking the clock.', tool_calls: [
        { id: 'call-1', name: 'house_datetime', arguments: {} },
      ] },
      { role: 'tool', tool_call_id: 'call-1', name: 'house_datetime', content: '{"success":true}' },
    ],
  }));
  assert.deepEqual(normalized.messages[0], {
    role: 'assistant',
    content: 'Checking the clock.',
    tool_calls: [{ id: 'call-1', name: 'house_datetime', arguments: {} }],
  });
  assert.deepEqual(normalized.messages[1], {
    role: 'tool',
    content: '{"success":true}',
    tool_call_id: 'call-1',
    name: 'house_datetime',
  });
  assert.throws(() => normalizeInferenceRequest(makeRequest({
    messages: [{ role: 'tool', content: 'orphan result' }],
  })), /tool_call_id/);
  const emptyToolCalls = normalizeInferenceRequest(makeRequest({
    messages: [{ role: 'assistant', content: 'No action was requested.', tool_calls: [] }],
  }));
  assert.deepEqual(emptyToolCalls.messages[0], {
    role: 'assistant',
    content: 'No action was requested.',
  }, 'an empty tool-call list normalizes to an ordinary assistant message');
  assert.equal(Object.hasOwn(emptyToolCalls.messages[0], 'tool_calls'), false);
  assert.throws(() => normalizeInferenceRequest(makeRequest({
    messages: [{ role: 'assistant', content: '', tool_calls: null }],
  })), /must be an array/);
  assert.throws(() => normalizeInferenceRequest(makeRequest({
    messages: [{ role: 'assistant', content: '', tool_calls: Array.from({ length: 17 }, (_, index) => ({
      id: `call-${index}`, name: 'house_datetime', arguments: {},
    })) }],
  })), /at most 16 calls/);
});


test('inference contract accepts bounded Ollama keep-alive duration hints', () => {
  assert.equal(normalizeInferenceRequest(makeRequest({
    options: { keep_alive: '30m' },
  })).options.keep_alive, '30m');
  assert.equal(normalizeInferenceRequest(makeRequest({
    options: { keep_alive: 0 },
  })).options.keep_alive, 0);
  assert.equal(normalizeInferenceRequest(makeRequest({ options: { keep_alive: -1 } })).options.keep_alive, -1);
  for (const keep_alive of ['forever', '-1m', '10x', Infinity, {}]) {
    assert.throws(() => normalizeInferenceRequest(makeRequest({
      options: { keep_alive },
    })), /keep_alive/);
  }
});
