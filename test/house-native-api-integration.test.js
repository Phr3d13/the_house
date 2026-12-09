import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { HouseTextResidentRuntime } from '../src/runtime/house-text-runtime.js';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';
import { INFERENCE_ADAPTER_CONTRACT_VERSION } from '../src/inference/contract.js';

function createFakeInferenceAdapter() {
  const requests = [];
  return {
    requests,
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(request) {
      requests.push(request);
      const latestUserMessage = [...request.messages].reverse().find(message => message.role === 'user');
      const responseText = `I received: ${latestUserMessage.content}`;
      return {
        events: (async function* () {
          yield {
            schema_version: 1,
            request_id: request.request_id,
            sequence: 1,
            type: 'content.delta',
            occurred_at: new Date().toISOString(),
            data: { text: responseText },
          };
          yield {
            schema_version: 1,
            request_id: request.request_id,
            sequence: 2,
            type: 'completed',
            occurred_at: new Date().toISOString(),
            data: { finish_reason: 'stop' },
          };
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
}

test('House API persists multi-turn conversations through the native runtime and inference broker', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-native-api-'));
  const storage = new DatabaseStorage(join(dataDir, 'house.db'));
  await storage.initialize();

  const resident = storage.createResident({
    id: 'native-api-resident',
    name: 'Native API Tester',
    system_prompt: 'You are a concise test resident.',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'native-api-conversation',
    resident_id: resident.id,
  });

  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const inferenceAdapter = createFakeInferenceAdapter();
  const broker = new HouseInferenceBroker({ scheduler, adapters: [inferenceAdapter] });
  const runtime = new HouseTextResidentRuntime({
    broker,
    model: 'fake/test-model',
  });
  const events = [];
  const api = new HouseAPI(storage, {
    runtime,
    turnCoordinator: coordinator,
    eventBus: { async publish(event) { events.push(event); } },
  });

  await runtime.initialize();
  await runtime.provisionResident(resident);

  t.after(async () => {
    coordinator.close();
    broker.close();
    scheduler.close();
    await runtime.stop();
    await storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const first = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'My favorite color is green.',
  }, { idempotency_key: 'native-api-turn-1' });

  assert.equal(first.success, true);
  assert.equal(first.data.status, 'completed');
  assert.equal(first.data.assistant_message.content, 'I received: My favorite color is green.');
  assert.equal(storage.getConversationTurn(first.data.turn.id).status, 'completed');

  const second = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'What did I just tell you?',
  }, { idempotency_key: 'native-api-turn-2' });

  assert.equal(second.success, true);
  assert.equal(second.data.status, 'completed');
  assert.equal(second.data.assistant_message.content, 'I received: What did I just tell you?');

  // The second independent inference request receives the first completed
  // exchange from House-owned conversation storage, not a provider session.
  assert.deepEqual(
    inferenceAdapter.requests[1].messages
      .filter(message => message.role !== 'system')
      .map(message => [message.role, message.content]),
    [
      ['user', 'My favorite color is green.'],
      ['assistant', 'I received: My favorite color is green.'],
      ['user', 'What did I just tell you?'],
    ],
  );

  const durableMessages = storage.listConversationMessages(conversation.id);
  assert.deepEqual(
    durableMessages.map(message => [message.role, message.content]),
    [
      ['user', 'My favorite color is green.'],
      ['assistant', 'I received: My favorite color is green.'],
      ['user', 'What did I just tell you?'],
      ['assistant', 'I received: What did I just tell you?'],
    ],
  );

  assert.deepEqual(
    events.filter(event => event.type === 'turn.started' || event.type === 'turn.completed')
      .map(event => [event.type, event.turn_id]),
    [
      ['turn.started', first.data.turn.id],
      ['turn.completed', first.data.turn.id],
      ['turn.started', second.data.turn.id],
      ['turn.completed', second.data.turn.id],
    ],
  );
  assert.equal(scheduler.getStats().active, 0);
  assert.deepEqual(coordinator.getStats(), {
    closed: false,
    active: 0,
    queued: 0,
    residents: 0,
  });
});
