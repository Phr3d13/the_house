import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HouseEventBus } from '../src/events/house-event-bus.js';
import { attachHouseEventStream } from '../src/events/sse-stream.js';

class FakeResponse extends EventEmitter {
  constructor({ blocked = false } = {}) {
    super();
    this.headers = null;
    this.chunks = [];
    this.blocked = blocked;
    this.destroyed = false;
    this.writableEnded = false;
  }
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  flushHeaders() { this.flushed = true; }
  write(chunk) {
    this.chunks.push(chunk);
    return !this.blocked;
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }
  drain() {
    this.blocked = false;
    this.emit('drain');
  }
}

const event = {
  schema_version: 1,
  event_id: 'turn-1:1',
  turn_id: 'turn-1',
  resident_id: 'resident-1',
  sequence: 1,
  type: 'assistant.content.delta',
  occurred_at: '2026-12-09T15:00:00.000Z',
  source: { kind: 'runtime_adapter', adapter_id: 'test-adapter' },
  data: { text: 'Hello' },
};

const tick = () => new Promise(resolve => setImmediate(resolve));

test('SSE transport emits normalized House event frames and unsubscribes on close', async () => {
  const bus = new HouseEventBus();
  const req = new EventEmitter();
  const res = new FakeResponse();
  const close = attachHouseEventStream({ req, res, eventBus: bus, heartbeatMs: 60_000 });

  assert.equal(res.status, 200);
  assert.match(res.headers['Content-Type'], /^text\/event-stream/);
  assert.equal(bus.subscriberCount, 1);
  assert.ok(res.chunks.some(chunk => chunk.includes('retry: 1500')));
  await bus.publish(event);
  await tick();
  assert.ok(res.chunks.some(chunk => chunk.includes('event: assistant.content.delta')));
  assert.ok(res.chunks.some(chunk => chunk.includes('"text":"Hello"')));

  res.emit('close');
  assert.equal(bus.subscriberCount, 0);
  close();
  assert.equal(bus.subscriberCount, 0);
});

test('SSE transport disconnects a slow client when its bounded queue overflows', async () => {
  const bus = new HouseEventBus();
  const req = new EventEmitter();
  const res = new FakeResponse({ blocked: true });
  attachHouseEventStream({ req, res, eventBus: bus, heartbeatMs: 60_000, maxQueue: 1 });

  await bus.publish(event); // pump is blocked writing this event
  await bus.publish({ ...event, event_id: 'turn-1:2', sequence: 2 }); // one queued
  await bus.publish({ ...event, event_id: 'turn-1:3', sequence: 3 }); // overflow closes stream
  assert.equal(res.writableEnded, true);
  assert.equal(bus.subscriberCount, 0);
});

test('SSE transport requires a valid event bus and response', () => {
  assert.throws(() => attachHouseEventStream({}), /requires request, response, and event bus/);
});


test('SSE transport replays events after the supplied durable cursor', async () => {
  const stored = [
    { ...event, stream_cursor: 4 },
    { ...event, event_id: 'turn-1:2', sequence: 2, data: { text: ' world' }, stream_cursor: 5 },
  ];
  const storage = {
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 4, latest_cursor: 5 }),
    listHouseRuntimeEventsAfter: cursor => stored.filter(item => item.stream_cursor > cursor),
  };
  const bus = new HouseEventBus({ storage });
  const req = new EventEmitter();
  req.headers = { 'last-event-id': '4' };
  req.url = '/api/v1/events';
  const res = new FakeResponse();
  attachHouseEventStream({ req, res, eventBus: bus, heartbeatMs: 60_000 });
  await tick();
  assert.ok(res.chunks.some(chunk => chunk.includes('id: 5')));
  assert.ok(res.chunks.some(chunk => chunk.includes('"text":" world"')));
  res.emit('close');
});

test('SSE transport emits a reset marker when the requested cursor has expired', async () => {
  const storage = {
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 20, latest_cursor: 25 }),
    listHouseRuntimeEventsAfter: () => [],
  };
  const bus = new HouseEventBus({ storage });
  const req = new EventEmitter();
  req.headers = { 'last-event-id': '2' };
  req.url = '/api/v1/events';
  const res = new FakeResponse();
  attachHouseEventStream({ req, res, eventBus: bus, heartbeatMs: 60_000 });
  await tick();
  assert.ok(res.chunks.some(chunk => chunk.includes('event: house.replay.reset')));
  assert.ok(res.chunks.some(chunk => chunk.includes('id: 25')));
  res.emit('close');
});



test('SSE filters hidden events without exposing payloads or stalling the durable cursor', async () => {
  const stored = [];
  const storage = {
    nextCursor: 0,
    appendHouseRuntimeEvent(item) {
      const stream_cursor = ++this.nextCursor;
      stored.push({ ...item, stream_cursor });
      return stream_cursor;
    },
    getHouseRuntimeEventBounds() {
      return {
        oldest_cursor: stored[0]?.stream_cursor ?? null,
        latest_cursor: this.nextCursor,
      };
    },
    listHouseRuntimeEventsAfter(cursor, limit) {
      return stored.filter(item => item.stream_cursor > cursor).slice(0, limit);
    },
  };
  const bus = new HouseEventBus({ storage });
  await bus.publish({
    ...event,
    event_id: 'user-filter-allowed:1',
    turn_id: 'user-filter-allowed',
    conversation_id: 'authorized-conversation',
    data: { text: 'AUTHORIZED_DELTA' },
  });
  await bus.publish({
    ...event,
    event_id: 'user-filter-private:1',
    turn_id: 'user-filter-private',
    conversation_id: 'private-conversation',
    data: { text: 'PRIVATE_CONVERSATION_PAYLOAD' },
  });
  await bus.publish({
    ...event,
    event_id: 'user-filter-tool:1',
    turn_id: 'user-filter-tool',
    conversation_id: 'authorized-conversation',
    type: 'tool.call.status',
    data: { arguments: { path: '/SECRET/TOOL/ARG' } },
  });

  const req = new EventEmitter();
  req.headers = { 'last-event-id': '0' };
  req.url = '/api/v1/events';
  const res = new FakeResponse();
  attachHouseEventStream({
    req,
    res,
    eventBus: bus,
    filterEvent: item => item.type === 'assistant.content.delta' &&
      item.conversation_id === 'authorized-conversation',
    heartbeatMs: 60_000,
  });
  await tick();

  const output = res.chunks.join('');
  assert.match(output, /event: assistant\.content\.delta/);
  assert.match(output, /AUTHORIZED_DELTA/);
  assert.match(output, /id: 2\n\n/);
  assert.match(output, /id: 3\n\n/);
  assert.doesNotMatch(output, /PRIVATE_CONVERSATION_PAYLOAD|SECRET\/TOOL\/ARG|event: tool\.call\.status/);
  res.emit('close');
});

test('SSE transport rejects malformed replay cursors', () => {
  const req = new EventEmitter();
  req.headers = { 'last-event-id': 'not-a-cursor' };
  const res = new FakeResponse();
  attachHouseEventStream({ req, res, eventBus: new HouseEventBus() });
  assert.equal(res.status, 400);
});
