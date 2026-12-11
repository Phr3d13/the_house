import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRuntimeEventEmitter,
  HOUSE_RUNTIME_EVENT_SCHEMA_VERSION,
} from '../src/runtime/events.js';

test('House runtime events have stable House identity, ordering, timestamps, and adapter provenance', async () => {
  const received = [];
  const fixedTime = new Date('2026-12-09T15:00:00.000Z');
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-123',
    residentId: 'resident-456',
    adapterId: 'test-adapter',
    sink: event => received.push(event),
    now: () => fixedTime,
  });

  await emit('turn.started');
  await emit('assistant.content.delta', { text: 'Hello' });
  await emit('turn.completed');

  assert.equal(received.length, 3);
  assert.deepEqual(received.map(event => event.sequence), [1, 2, 3]);
  assert.deepEqual(received.map(event => event.event_id), [
    'turn-123:1',
    'turn-123:2',
    'turn-123:3',
  ]);
  for (const event of received) {
    assert.equal(event.schema_version, HOUSE_RUNTIME_EVENT_SCHEMA_VERSION);
    assert.equal(event.turn_id, 'turn-123');
    assert.equal(event.resident_id, 'resident-456');
    assert.equal(event.occurred_at, fixedTime.toISOString());
    assert.deepEqual(event.source, {
      kind: 'runtime_adapter',
      adapter_id: 'test-adapter',
    });
  }
  assert.deepEqual(received[1].data, { text: 'Hello' });
});

test('House runtime event emitter rejects provider-shaped or unknown event types', async () => {
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-123',
    residentId: 'resident-456',
    adapterId: 'test-adapter',
  });
  await assert.rejects(() => emit('stream_event', { raw: true }), /Unsupported House runtime event type/);
});

test('House runtime event emitter requires House-owned identifiers and a valid sink', () => {
  assert.throws(() => createRuntimeEventEmitter({ residentId: 'r', adapterId: 'a' }), /turn ID/);
  assert.throws(() => createRuntimeEventEmitter({ turnId: 't', adapterId: 'a' }), /resident ID/);
  assert.throws(() => createRuntimeEventEmitter({ turnId: 't', residentId: 'r', adapterId: 'a', sink: true }), /sink/);
});

test('Letta adapter executeTurn emits only normalized House lifecycle events', async () => {
  const { LettaRuntime } = await import('../src/runtime/index.js');
  const runtime = new LettaRuntime();
  runtime.generateResponse = async (_residentId, _content, _role, options) => {
    await options.onHouseEvent('assistant.content.delta', { text: 'Hi' });
    return {
      content: 'Hi',
      agentId: 'provider-agent-id',
      conversationId: 'provider-conversation-id',
      runtimeMessageIds: ['provider-message-id'],
      runtimeRunIds: ['provider-run-id'],
    };
  };
  const events = [];
  const result = await runtime.executeTurn({
    turn_id: 'house-turn',
    resident_id: 'house-resident',
    conversation_id: 'house-conversation',
    input: { role: 'user', content: 'Hello' },
    event_sink: event => events.push(event),
  });

  assert.equal(result.content, 'Hi');
  assert.equal(result.adapter_metadata.agent_id, 'provider-agent-id');
  assert.deepEqual(events.map(event => event.type), [
    'turn.started',
    'assistant.content.delta',
    'turn.completed',
  ]);
  assert.ok(events.every(event =>
    event.turn_id === 'house-turn' &&
    event.resident_id === 'house-resident' &&
    event.source.adapter_id === 'letta'
  ));
  assert.equal(events[1].data.text, 'Hi');
  assert.equal(JSON.stringify(events).includes('provider-agent-id'), false);
});


test('Letta adapter reports content only when House supplies the lifecycle event emitter', async () => {
  const { LettaRuntime } = await import('../src/runtime/index.js');
  const runtime = new LettaRuntime();
  runtime.generateResponse = async (_residentId, _content, _role, options) => {
    await options.onHouseEvent('assistant.content.delta', { text: 'Hello from adapter' });
    return { content: 'Hello from adapter' };
  };
  const events = [];
  const houseEmit = async (type, data = {}) => events.push({ type, data });
  const result = await runtime.executeTurn({
    turn_id: 'house-turn-owned',
    resident_id: 'house-resident-owned',
    input: { role: 'user', content: 'Hello' },
    event_reporter: houseEmit,
  });

  assert.equal(result.content, 'Hello from adapter');
  assert.deepEqual(events.map(event => event.type), ['assistant.content.delta']);
});


test('House event emitters identify House-owned lifecycle provenance', async () => {
  const events = [];
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-house',
    residentId: 'resident-house',
    adapterId: 'test-adapter',
    sourceKind: 'house',
    sink: event => events.push(event),
  });
  await emit('turn.started');
  assert.deepEqual(events[0].source, {
    kind: 'house',
    adapter_id: 'test-adapter',
  });
  assert.throws(() => createRuntimeEventEmitter({
    turnId: 'turn-house',
    residentId: 'resident-house',
    adapterId: 'test-adapter',
    sourceKind: 'provider',
  }), /source kind/);
});


test('House runtime event emitter accepts normalized tool lifecycle and uncertain-turn events', async () => {
  const events = [];
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-tool-events',
    residentId: 'resident-tool-events',
    adapterId: 'house-text',
    sink: event => events.push(event),
  });
  await emit('tool.call.status', {
    call_id: 'call-1',
    capability: 'house_system_resources',
    status: 'awaiting_approval',
  }, { sourceKind: 'runtime_adapter' });
  await emit('turn.uncertain', { error: 'Backend cancellation was not confirmed.' });
  assert.deepEqual(events.map(event => event.type), ['tool.call.status', 'turn.uncertain']);
  assert.equal(events[0].data.status, 'awaiting_approval');
  assert.equal(events[0].source.kind, 'runtime_adapter');
  assert.equal(events[1].data.error, 'Backend cancellation was not confirmed.');
});


test('House runtime events carry their canonical conversation identity when supplied', async () => {
  const events = [];
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-conversation',
    residentId: 'resident-conversation',
    conversationId: 'conversation-canonical',
    adapterId: 'house-text',
    sink: event => events.push(event),
  });

  await emit('turn.started');
  await emit('assistant.content.delta', { text: 'Live text' });

  assert.ok(events.every(event => event.conversation_id === 'conversation-canonical'));
  assert.equal(events[1].data.text, 'Live text');
});


test('concurrent runtime event callbacks reach the sink in sequence order', async () => {
  const received = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-ordered-sink',
    residentId: 'resident-ordered-sink',
    adapterId: 'test-adapter',
    sink: async event => {
      if (event.sequence === 2) await firstGate;
      received.push(event.sequence);
    },
  });

  await emit('turn.started');
  const first = emit('assistant.content.delta', { text: 'A' });
  const second = emit('assistant.content.delta', { text: 'B' });
  await Promise.resolve();
  assert.deepEqual(received, [1]);

  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(received, [1, 2, 3]);
});

test('House runtime event emitter accepts sanitized turn progress events', async () => {
  const events = [];
  const emit = createRuntimeEventEmitter({
    turnId: 'turn-progress',
    residentId: 'resident-progress',
    adapterId: 'house-text',
    sink: event => events.push(event),
  });
  await emit('turn.progress', {
    status: 'waiting_for_model_slot',
    phase: 'inference',
    invocation: 2,
  });
  assert.equal(events[0].type, 'turn.progress');
  assert.deepEqual(events[0].data, {
    status: 'waiting_for_model_slot',
    phase: 'inference',
    invocation: 2,
  });
});
