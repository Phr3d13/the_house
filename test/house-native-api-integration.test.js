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
import { ToolExecutor } from '../src/tool/executor.js';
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


function createDatetimeToolAdapter({ beforeToolCall = null } = {}) {
  const requests = [];
  return {
    requests,
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(request) {
      requests.push(request);
      if (request.messages.some(message => message.role === 'tool')) {
        const toolMessage = [...request.messages].reverse().find(message => message.role === 'tool');
        const outcome = JSON.parse(toolMessage.content);
        const responseText = outcome.success
          ? `The current date and time is ${outcome.data}.`
          : `I couldn't access the House date/time capability: ${outcome.error || 'execution was denied'}.`;
        return {
          events: (async function* () {
            yield {
              schema_version: 1, request_id: request.request_id, sequence: 1,
              type: 'content.delta', occurred_at: new Date().toISOString(),
              data: { text: responseText },
            };
            yield {
              schema_version: 1, request_id: request.request_id, sequence: 2,
              type: 'completed', occurred_at: new Date().toISOString(),
              data: { finish_reason: 'stop' },
            };
          })(),
          async cancel() { return false; },
          async close() { return true; },
        };
      }
      await beforeToolCall?.();
      return {
        events: (async function* () {
          yield {
            schema_version: 1, request_id: request.request_id, sequence: 1,
            type: 'tool.call', occurred_at: new Date().toISOString(),
            data: { id: 'fake-call-1', name: 'house_datetime', arguments: {} },
          };
          yield {
            schema_version: 1, request_id: request.request_id, sequence: 2,
            type: 'completed', occurred_at: new Date().toISOString(),
            data: { finish_reason: 'tool_calls' },
          };
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
}

async function createNativeToolHarness(t, { beforeToolCall } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-native-tool-'));
  const storage = new DatabaseStorage(join(dataDir, 'house.db'));
  await storage.initialize();
  const resident = storage.createResident({
    id: 'native-tool-resident',
    name: 'Native Tool Tester',
    system_prompt: 'You are a concise test resident.',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'native-tool-conversation',
    resident_id: resident.id,
  });
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const adapter = createDatetimeToolAdapter({
    beforeToolCall: beforeToolCall ? () => beforeToolCall(storage, resident.id) : null,
  });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const runtime = new HouseTextResidentRuntime({ broker, model: 'fake/test-model' });
  const toolExecutor = new ToolExecutor({ storage });
  const api = new HouseAPI(storage, {
    runtime, turnCoordinator: coordinator, toolExecutor,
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
  return { storage, resident, conversation, scheduler, adapter, runtime, api };
}

test('native resident tool call executes a read-only House capability through the canonical API', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, conversation, adapter, api } = harness;
  assert.equal(storage.isResidentCapabilityEnabled(resident.id, 'house_datetime'), true);

  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'What time is it?',
  }, { idempotency_key: 'native-datetime-authorized' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.match(result.data.assistant_message.content, /^The current date and time is \d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(adapter.requests[0].tools.map(tool => tool.function.name), ['house_datetime']);
  assert.deepEqual(adapter.requests[1].tools, []);
  assert.equal(adapter.requests[1].messages.at(-1).role, 'tool');
  const activity = storage.listAgencyActivity(resident.id);
  assert.equal(activity.some(item => item.activity_type === 'tool_invocation' && item.status === 'started'), true);
  assert.equal(activity.some(item => item.activity_type === 'tool_result' && item.status === 'succeeded'), true);
});

test('native capability execution rechecks House revocation after inference dispatch', async t => {
  const harness = await createNativeToolHarness(t, {
    beforeToolCall(storage, residentId) {
      storage.setResidentCapabilityEnabled(residentId, 'house_datetime', false);
    },
  });
  const { storage, resident, conversation, api } = harness;

  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'What time is it?',
  }, { idempotency_key: 'native-datetime-revoked' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.match(result.data.assistant_message.content, /couldn't access.*capability has been revoked/);
  const activity = storage.listAgencyActivity(resident.id);
  assert.equal(activity.some(item => item.activity_type === 'tool_result' && item.status === 'succeeded'), false);
  assert.equal(activity.some(item => item.activity_type === 'tool_result' && item.status === 'failed'), true);
});
