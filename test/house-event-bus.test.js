import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseEventBus } from '../src/events/house-event-bus.js';

const event = {
  schema_version: 1,
  event_id: 'turn-1:1',
  turn_id: 'turn-1',
  resident_id: 'resident-1',
  sequence: 1,
  type: 'turn.started',
  occurred_at: '2026-12-09T15:00:00.000Z',
  source: { kind: 'runtime_adapter', adapter_id: 'test-adapter' },
  data: {},
};

test('House event bus distributes normalized events to current subscribers', async () => {
  const bus = new HouseEventBus();
  const receivedA = [];
  const receivedB = [];
  const unsubscribeA = bus.subscribe(value => receivedA.push(value));
  bus.subscribe(value => receivedB.push(value));

  const result = await bus.publish(event);
  assert.deepEqual(result, { delivered: 2, failed: 0, subscriber_count: 2 });
  assert.deepEqual(receivedA, [event]);
  assert.deepEqual(receivedB, [event]);
  assert.equal(bus.subscriberCount, 2);

  unsubscribeA();
  assert.equal(bus.subscriberCount, 1);
  await bus.publish({ ...event, event_id: 'turn-1:2', sequence: 2 });
  assert.equal(receivedA.length, 1);
  assert.equal(receivedB.length, 2);
});

test('House event bus isolates subscriber failures from other subscribers', async () => {
  const bus = new HouseEventBus();
  const received = [];
  bus.subscribe(() => { throw new Error('observer failure'); });
  bus.subscribe(value => received.push(value));

  const result = await bus.publish(event);
  assert.deepEqual(result, { delivered: 1, failed: 1, subscriber_count: 2 });
  assert.deepEqual(received, [event]);
});

test('House event bus rejects provider-shaped and malformed events', async () => {
  const bus = new HouseEventBus();
  await assert.rejects(() => bus.publish({ type: 'stream_event', raw: {} }), /normalized House runtime events/);
  assert.throws(() => bus.subscribe(null), /subscriber/);
});

test('House event bus clear removes all subscribers', () => {
  const bus = new HouseEventBus();
  bus.subscribe(() => {});
  bus.subscribe(() => {});
  bus.clear();
  assert.equal(bus.subscriberCount, 0);
});
