import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { DreamingCoordinator } from '../src/agency/dreaming-coordinator.js';

function makeStorage({ events, settings = { enabled: true } }) {
  const db = new sqlite.Database(':memory:');
  db.exec(`
    CREATE TABLE memory_dreaming_cursors (
      resident_id TEXT PRIMARY KEY NOT NULL,
      last_event_at TEXT,
      last_event_id TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE memory_dreaming_runs (
      id TEXT PRIMARY KEY NOT NULL,
      resident_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      source_count INTEGER NOT NULL DEFAULT 0,
      first_event_at TEXT,
      last_event_at TEXT,
      last_event_id TEXT,
      stage_results TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT
    );
  `);
  const memories = [];
  const activities = [];
  let currentSettings = { ...settings };
  return {
    db,
    memories,
    activities,
    addAgencyActivity(activity) { activities.push(activity); return activity; },
    getResident: id => ({ id, name: 'Test Resident' }),
    getResidentAutonomySettings: () => ({ ...currentSettings }),
    updateResidentAutonomySettings: (_id, value) => { currentSettings = { ...value }; },
    listConversations: () => [{
      id: 'conversation-1',
      created_at: '2026-12-10T00:00:00.000Z',
      summary: 'Test conversation',
      kind: 'chat',
    }],
    countConversationMessages: () => events.length,
    listConversationMessages: () => events.map((event, index) => ({
      id: event.id,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: event.content,
      created_at: event.occurred_at,
      metadata: {},
    })),
    listAgencyActivity: () => [],
    listWorkCheckpoints: () => [],
    createMemory: memory => { memories.push(memory); return memory; },
  };
}

function responseBroker({ desires = [] } = {}) {
  const requests = [];
  return {
    requests,
    async execute(request, { onEvent }) {
      requests.push(request);
      const payload = JSON.parse(request.messages[1].content);
      let result;
      if (payload.purpose === 'identify_desires') {
        result = desires.map(desire => ({ ...desire, source_ids: desire.source_ids || [payload.experiences[0]?.id].filter(Boolean) }));
      } else if (payload.purpose === 'reflect_batch') {
        result = [{
          type: 'lesson',
          content: 'A durable lesson supported by the recorded experience.',
          source_ids: payload.experiences.map(event => event.id),
        }];
      } else {
        result = payload.proposals;
      }
      await onEvent({
        type: 'content.delta',
        data: { text: JSON.stringify(result) },
      });
      return { status: 'completed' };
    },
  };
}

test('scheduled dreaming reflects accumulated resident experiences and records its durable outcome', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `message-${index}`,
    content: `Recorded experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
    minExperiences: 5,
    minIntervalMs: 24 * 60 * 60 * 1000,
    batchSize: 3,
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'completed');
  assert.equal(result.source_count, 7, 'the experience timeline includes the conversation summary');
  assert.equal(result.memory_count, 3);
  assert.equal(storage.memories.length, 3);
  assert.equal(storage.memories[0].metadata.source, 'house-dreaming');
  assert.ok(storage.memories[0].metadata.source_ids.length > 0);
  assert.equal(broker.requests.length, 5, 'three reflection batches, consolidation, and desire formation');
  assert.match(broker.requests[0].messages[0].content, /Test Resident, reflecting on your own experiences/);
  assert.match(broker.requests[0].messages[0].content, /Your identity, memories, interests, and desires belong to you/);
  assert.match(broker.requests[0].messages[0].content, /does not author your inner life/);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'completed');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_memory_count, 3);
  assert.equal(storage.activities[0].activity_type, 'note');
  assert.equal(storage.activities[0].details.source, 'house-dreaming');
  assert.ok(result.session_id);
  assert.ok(broker.requests.every(request => request.request_id.startsWith(`dreaming:resident-a:${result.session_id}:`)), 'each inference request is correlated to its dreaming session');
  assert.equal(storage.activities[0].details.run_id, result.session_id);
  assert.equal(storage.activities.at(-1).details.run_id, result.session_id);

  const second = await coordinator.runIfDue('resident-a');
  assert.deepEqual(second, { status: 'skipped', reason: 'minimum_interval_not_elapsed', experience_count: 0 });
});

test('resident-initiated dreaming bypasses scheduled autonomy, interval, and experience thresholds', async () => {
  const storage = makeStorage({
    events: [{
      id: 'manual-experience-1',
      content: 'A recent experience worth reflecting on',
      occurred_at: '2026-12-11T00:30:00.000Z',
    }],
    settings: {
      enabled: false,
      last_dreamed_at: '2026-12-11T00:00:00.000Z',
      last_dream_status: 'completed',
    },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:45:00.000Z'),
    minIntervalMs: 24 * 60 * 60 * 1000,
    minExperiences: 5,
  });

  const result = await coordinator.runManual('resident-a', {
    conversation_id: 'conversation-manual',
    turn_id: 'turn-manual',
    source_message_id: 'message-manual',
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.trigger, 'manual');
  assert.equal(result.source_count, 1);
  assert.equal(result.memory_count, 1);
  assert.equal(storage.memories.length, 1);
  assert.equal(storage.getResidentAutonomySettings('resident-a').enabled, false);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_trigger, 'manual');
  assert.equal(storage.activities[0].details.conversation_id, 'conversation-manual');
  assert.equal(storage.activities[0].details.turn_id, 'turn-manual');
  assert.equal(storage.activities[0].details.source_message_id, 'message-manual');
  assert.deepEqual(
    storage.activities.map(activity => [activity.status, activity.details.trigger]),
    [['started', 'manual'], ['completed', 'manual']],
  );
  assert.deepEqual(
    await coordinator.runIfDue('resident-a'),
    { status: 'skipped', reason: 'autonomy_disabled' },
    'manual dreaming must not silently enable scheduled autonomy',
  );
});

test('scheduled dreaming skips when there is not enough new experience', async () => {
  const storage = makeStorage({
    events: [{
      id: 'message-1',
      content: 'Only one experience',
      occurred_at: '2026-12-10T00:00:00.000Z',
    }],
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'not_enough_new_experience');
  assert.equal(broker.requests.length, 0);
  assert.equal(storage.memories.length, 0);
});

test('scheduled dreaming does not run for residents who have autonomy disabled', async () => {
  const storage = makeStorage({
    events: [],
    settings: { enabled: false },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.deepEqual(result, { status: 'skipped', reason: 'autonomy_disabled' });
  assert.equal(broker.requests.length, 0);
});


test('dreaming uses the resident configured model rather than the server fallback', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `configured-model-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  storage.getResident = id => ({
    id,
    state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
  });

  const result = await coordinator.runIfDue('resident-a');

  assert.equal(result.status, 'completed');
  assert.ok(broker.requests.length > 0);
  assert.ok(broker.requests.every(request =>
    request.model.model_id === 'qwen3-coder-next:latest'));
});


test('dreaming uses the canonical legacy model assignment when primary config is invalid', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `legacy-model-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  storage.getResident = id => ({
    id,
    state: { configuration: { model: { provider_id: 'ollama' } } },
    model: 'ollama/gemma3:4b',
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
  });
  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'completed');
  assert.ok(broker.requests.length > 0);
  assert.ok(broker.requests.every(request => request.model.model_id === 'gemma3:4b'));
});

test('failed scheduled dreaming backs off briefly and retries instead of waiting a full day', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `dream-retry-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  let now = new Date('2026-12-11T00:00:00.000Z');
  let fail = true;
  const successfulBroker = responseBroker();
  let provisionalWake = null;
  const broker = {
    requests: [],
    async execute(request, options) {
      this.requests.push(request);
      if (provisionalWake === null) {
        provisionalWake = storage.getResidentAutonomySettings('resident-a').last_dream_next_retry_at;
      }
      if (fail) throw new Error('temporary Ollama transport failure');
      return successfulBroker.execute(request, options);
    },
  };
  const coordinator = new DreamingCoordinator({
    storage, broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date(now),
    minExperiences: 5,
  });

  const partial = await coordinator.runIfDue('resident-a');
  assert.equal(partial.status, 'partial');
  assert.equal(provisionalWake, '2026-12-11T00:05:00.000Z');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_failure_count, 1);
  const failedAttemptRequestCount = broker.requests.length;

  now = new Date('2026-12-11T00:04:00.000Z');
  const backoff = await coordinator.runIfDue('resident-a');
  assert.equal(backoff.reason, 'dream_failure_backoff');
  assert.equal(broker.requests.length, failedAttemptRequestCount);

  now = new Date('2026-12-11T00:05:00.000Z');
  fail = false;
  const recovered = await coordinator.runIfDue('resident-a');
  assert.equal(recovered.status, 'completed');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_failure_count, 0);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_next_retry_at, null);
});

test('incremental dreaming treats SQLite timestamps as UTC and only reflects new experiences', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `incremental-${index}`,
    content: `Experience ${index}`,
    occurred_at: `2026-12-10 0${index}:00:00`,
  }));
  const storage = makeStorage({
    events,
    settings: {
      enabled: true,
      last_dreamed_at: '2026-12-10T03:00:00.000Z',
    },
  });
  const broker = responseBroker();
  const coordinator = new DreamingCoordinator({
    storage,
    broker,
    model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    // More than 24 hours after the previous successful dream, while the
    // two newest SQLite UTC timestamps remain newer than that checkpoint.
    now: () => new Date('2026-12-11T04:00:00.000Z'),
    minExperiences: 2,
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'completed');
  assert.equal(result.source_count, 2);
  const reflected = JSON.parse(broker.requests[0].messages[1].content);
  assert.deepEqual(
    reflected.experiences.map(event => event.id),
    ['message:incremental-4', 'message:incremental-5'],
  );
});


test('dreaming preserves valid reflection batches when another batch is malformed', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `partial-${index}`, content: `Experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = { async execute(request, { onEvent }) {
    const payload = JSON.parse(request.messages[1].content);
    const response = payload.purpose === 'reflect_batch'
      ? (payload.batch_index === 0
        ? '[{"type":"lesson","content":"Valid lesson","source_ids":["message:partial-0"]}]'
        : '[{"type":"lesson","content":')
      : JSON.stringify(payload.proposals || []);
    await onEvent({ type: 'content.delta', data: { text: response } });
    return { status: 'completed' };
  }};
  const coordinator = new DreamingCoordinator({
    storage, broker, model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'), batchSize: 3,
  });
  const result = await coordinator.runManual('resident-a');
  assert.equal(result.status, 'partial');
  assert.equal(result.memory_count, 1);
  assert.equal(result.reflection_errors.length, 2, 'the summary plus six messages span three batches');
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dreamed_at, undefined);
  assert.equal(storage.getResidentAutonomySettings('resident-a').last_dream_status, 'partial');
});

test('dreaming can create grounded desires that wake a sleeping resident', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `desire-event-${index}`,
    content: `A question or discovery from experience ${index}`,
    occurred_at: `2026-12-10T0${index}:00:00.000Z`,
  }));
  const storage = makeStorage({ events });
  const broker = responseBroker({
    desires: [{
      type: 'desire',
      content: 'Investigate the unresolved question that emerged in this conversation.',
    }],
  });
  const coordinator = new DreamingCoordinator({
    storage, broker, model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
    now: () => new Date('2026-12-11T00:00:00.000Z'), minExperiences: 5,
  });

  const result = await coordinator.runIfDue('resident-a');
  assert.equal(result.status, 'completed');
  assert.equal(result.desire_count, 1);
  assert.equal(result.desires[0].status, 'active');
  const lifecycle = storage.getResidentAutonomySettings('resident-a').lifecycle;
  assert.equal(lifecycle.mode, 'awake');
  assert.equal(lifecycle.reason, 'new_desire');
  assert.equal(lifecycle.items.at(-1).type, 'desire');
  assert.equal(lifecycle.items.at(-1).payload.content, result.desires[0].content);
});
