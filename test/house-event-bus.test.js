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

test('House event bus accepts resident lifecycle events without inventing a turn ID', async () => {
  const bus = new HouseEventBus();
  const received = [];
  bus.subscribe(event => received.push(event));
  const lifecycle = {
    schema_version: 1,
    event_id: 'resident-lifecycle:resident-1:change-1',
    turn_id: null,
    resident_id: 'resident-1',
    type: 'resident.lifecycle.changed',
    occurred_at: '2026-12-11T20:00:00.000Z',
    source: { kind: 'house', adapter_id: 'resident-work-stack' },
    data: { lifecycle: { mode: 'awake', phase: 'acting' } },
  };
  await bus.publish(lifecycle);
  assert.deepEqual(received, [lifecycle]);
  await assert.rejects(() => bus.publish({ ...lifecycle, type: 'turn.started' }),
    /normalized House runtime events/);
});

test('House event bus clear removes all subscribers', () => {
  const bus = new HouseEventBus();
  bus.subscribe(() => {});
  bus.subscribe(() => {});
  bus.clear();
  assert.equal(bus.subscriberCount, 0);
});


test('durable event bus assigns a global cursor and replays events in journal order', async () => {
  const rows = [];
  const storage = {
    appendHouseRuntimeEvent(value) { rows.push(value); return rows.length; },
    getHouseRuntimeEventBounds() { return { oldest_cursor: rows.length ? 1 : null, latest_cursor: rows.length }; },
    listHouseRuntimeEventsAfter(cursor) {
      return rows.slice(cursor).map((value, index) => ({ ...value, stream_cursor: cursor + index + 1 }));
    },
  };
  const bus = new HouseEventBus({ storage });
  const live = [];
  bus.subscribe(value => live.push(value));
  await bus.publish(event);
  await bus.publish({ ...event, event_id: 'turn-2:1', turn_id: 'turn-2', sequence: 1 });
  assert.deepEqual(live.map(value => value.stream_cursor), [1, 2]);
  assert.deepEqual(bus.replayAfter(0).events.map(value => value.stream_cursor), [1, 2]);
  assert.equal(bus.replayAfter(2).events.length, 0);
});

test('House event bus coalesces concurrent publications into one durable batch', async () => {
  const batches = [];
  const storage = {
    appendHouseEventsBatch(events) {
      batches.push(events);
      const firstCursor = batches.reduce((sum, batch) => sum + batch.length, 0) - events.length + 1;
      return events.map((item, index) => ({
        persisted: true,
        stream_cursor: firstCursor + index,
      }));
    },
  };
  const bus = new HouseEventBus({ storage });
  const received = [];
  bus.subscribe(value => received.push(value));

  const publications = [
    bus.publish(event),
    bus.publish({ ...event, event_id: 'turn-1:2', sequence: 2, type: 'turn.progress' }),
    bus.publish({ ...event, event_id: 'turn-1:3', sequence: 3, type: 'turn.progress' }),
  ];
  const results = await Promise.all(publications);

  assert.equal(bus.persistsAssistantStreamDeltas, true);
  assert.equal(batches.length, 1, 'nearby publications should share one SQLite batch');
  assert.deepEqual(batches[0].map(item => item.event_id), [
    'turn-1:1', 'turn-1:2', 'turn-1:3',
  ]);
  assert.deepEqual(received.map(item => item.stream_cursor), [1, 2, 3]);
  assert.deepEqual(results.map(item => item.stream_cursor), [1, 2, 3]);
  assert.equal(await bus.flush(), true);
});

test('House event bus persists Social domain events without resident or turn identity', async () => {
  const rows = [];
  const storage = {
    appendHouseRuntimeEvent(value) { rows.push({ ...value, scope: 'runtime' }); return rows.length; },
    appendHouseSocialEvent(value) { rows.push(value); return rows.length; },
    getHouseRuntimeEventBounds() {
      return { oldest_cursor: rows.length ? 1 : null, latest_cursor: rows.length };
    },
    listHouseRuntimeEventsAfter(cursor) {
      return rows.slice(cursor).map((value, index) => ({ ...value, stream_cursor: cursor + index + 1 }));
    },
  };
  const bus = new HouseEventBus({ storage });
  const received = [];
  bus.subscribe(value => received.push(value));
  const social = {
    schema_version: 1,
    scope: 'social',
    event_id: 'social:social.message_request.created:request-1',
    turn_id: null,
    resident_id: null,
    type: 'social.message_request.created',
    occurred_at: '2026-12-17T04:00:00.000Z',
    source: { kind: 'house', adapter_id: 'house-social-service' },
    data: {
      actor: { kind: 'user', id: 'sender' },
      target: { kind: 'user', id: 'recipient' },
      request_id: 'request-1',
    },
  };
  const result = await bus.publish(social);
  assert.equal(result.stream_cursor, 1);
  assert.equal(received[0].scope, 'social');
  assert.equal(received[0].resident_id, null);
  assert.equal(received[0].turn_id, null);
  assert.deepEqual(bus.replayAfter(0).events.map(item => item.type), ['social.message_request.created']);
  await assert.rejects(() => bus.publish({ ...social, type: 'social.unknown' }),
    /normalized House Social domain events/);
});

test('durable event bus does not fan out when journal persistence fails', async () => {
  const bus = new HouseEventBus({ storage: { appendHouseRuntimeEvent() { throw new Error('disk unavailable'); } } });
  let delivered = false;
  bus.subscribe(() => { delivered = true; });
  await assert.rejects(() => bus.publish(event), /disk unavailable/);
  assert.equal(delivered, false);
});
