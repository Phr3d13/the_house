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
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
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

  assert.equal(storage.getResidentAutonomySettings('timeout-default').timeout_ms, 1800000);
  storage.updateResidentAutonomySettings('timeout-legacy', { enabled: false, timeout_ms: 60000 });
  assert.equal(storage.getResidentAutonomySettings('timeout-legacy').timeout_ms, 1800000,
    'legacy default timeout is migrated to the current thirty-minute budget');
  storage.updateResidentAutonomySettings('timeout-explicit', {
    enabled: false, timeout_ms: 60000, timeout_policy_version: 2,
  });
  assert.equal(storage.getResidentAutonomySettings('timeout-explicit').timeout_ms, 60000,
    'an explicitly selected timeout remains configurable');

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
  }, {
    idempotency_key: 'native-api-turn-1',
    actor: { kind: 'owner', subjectId: 'house-owner' },
  });

  assert.equal(first.success, true);
  assert.equal(first.data.status, 'completed');
  assert.equal(first.data.assistant_message.content,
    'I received: [House verifies the current message is from House owner "House owner".]\nMy favorite color is green.');
  assert.equal(storage.getConversationTurn(first.data.turn.id).status, 'completed');
  assert.equal(inferenceAdapter.requests[0].deadline_at ?? null, null,
    'ordinary owner turns should not receive an automatic whole-turn deadline');

  const second = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'What did I just tell you?',
  }, {
    idempotency_key: 'native-api-turn-2',
    actor: { kind: 'owner', subjectId: 'house-owner' },
  });

  assert.equal(second.success, true);
  assert.equal(second.data.status, 'completed');
  assert.equal(second.data.assistant_message.content,
    'I received: [House verifies the current message is from House owner "House owner".]\nWhat did I just tell you?');

  // The second independent inference request receives the first completed
  // exchange from House-owned conversation storage, not a provider session.
  assert.deepEqual(
    inferenceAdapter.requests[1].messages
      .filter(message => message.role !== 'system')
      .map(message => [message.role, message.content]),
    [
      ['user', '[House verifies this historical message was written by House owner "House owner".]\nMy favorite color is green.'],
      ['assistant', 'I received: [House verifies the current message is from House owner "House owner".]\nMy favorite color is green.'],
      ['user', '[House verifies the current message is from House owner "House owner".]\nWhat did I just tell you?'],
    ],
  );

  const durableMessages = storage.listConversationMessages(conversation.id);
  assert.deepEqual(
    durableMessages.map(message => [message.role, message.content]),
    [
      ['user', 'My favorite color is green.'],
      ['assistant', 'I received: [House verifies the current message is from House owner "House owner".]\nMy favorite color is green.'],
      ['user', 'What did I just tell you?'],
      ['assistant', 'I received: [House verifies the current message is from House owner "House owner".]\nWhat did I just tell you?'],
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

  const explicitLimit = await api.addConversationMessage(conversation.id, {
    role: 'user', content: 'This turn has an explicit five-second deadline.',
  }, { idempotency_key: 'native-api-explicit-timeout', runtime_options: { timeout: 5000 } });
  assert.equal(explicitLimit.success, true);
  const explicitDeadline = Date.parse(inferenceAdapter.requests[2].deadline_at);
  assert.ok(Number.isFinite(explicitDeadline));
  assert.ok(explicitDeadline > Date.now() && explicitDeadline <= Date.now() + 5000);
});


function createDatetimeToolAdapter({ beforeToolCall = null, failContinuation = false, toolCalls = [{ name: 'house_datetime', arguments: {} }] } = {}) {
  const requests = [];
  const catalogName = 'house_tool_catalog';
  const capabilityNames = toolCalls.map(call => call.name);
  const emitEvents = (request, events) => ({
    events: (async function* () {
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        yield {
          schema_version: 1, request_id: request.request_id, sequence: index + 1,
          type: event.type, occurred_at: new Date().toISOString(), data: event.data,
        };
      }
      yield {
        schema_version: 1, request_id: request.request_id, sequence: events.length + 1,
        type: 'completed', occurred_at: new Date().toISOString(),
        data: { finish_reason: events.some(event => event.type === 'tool.call') ? 'tool_calls' : 'stop' },
      };
    })(),
    async cancel() { return false; },
    async close() { return true; },
  });

  return {
    requests,
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(request) {
      requests.push(request);
      // Only a tool result that ends this exact inference history is a
      // continuation result. Older tool messages remain in conversation
      // history and must not prevent a new turn from using its held toolkit.
      const latestMessage = request.messages.at(-1);
      const lastToolMessage = latestMessage?.role === 'tool' ? latestMessage : null;
      const catalogSupplied = request.tools?.some(tool => tool.function?.name === catalogName);
      const pickedUpToolNames = (request.tools || [])
        .map(tool => tool.function?.name)
        .filter(name => typeof name === 'string' && name !== catalogName);

      if (catalogSupplied && lastToolMessage?.name === catalogName) {
        // The catalog was queried in the previous inference. Now call the
        // exact discovered definitions supplied in this request.
        await beforeToolCall?.();
        return emitEvents(request, toolCalls.map((call, index) => ({
          type: 'tool.call',
          data: { id: 'fake-call-' + (index + 1), ...call },
        })));
      }

      if (catalogSupplied && !lastToolMessage && pickedUpToolNames.length) {
        // A later resident turn already has these tools in its durable toolkit.
        // Exercise the supplied schema directly without revisiting the catalog.
        await beforeToolCall?.();
        return emitEvents(request, toolCalls
          .filter(call => pickedUpToolNames.includes(call.name))
          .map((call, index) => ({
            type: 'tool.call',
            data: { id: 'fake-held-call-' + (index + 1), ...call },
          })));
      }

      if (catalogSupplied && !lastToolMessage) {
        return emitEvents(request, [{
          type: 'tool.call',
          data: {
            id: 'fake-catalog-call',
            name: catalogName,
            arguments: {
              action: 'pick_up',
              query: capabilityNames.join(' '),
              limit: Math.max(1, capabilityNames.length),
            },
          },
        }]);
      }

      if (lastToolMessage) {
        if (failContinuation) throw new Error('simulated continuation failure after capability execution');
        const outcome = JSON.parse(lastToolMessage.content);
        const dateTimeValue = typeof outcome.data === 'string' ? outcome.data
          : outcome.data?.timestamp_utc + ' (House local time: ' + outcome.data?.date_display + ' ' + outcome.data?.local_time + ' ' + outcome.data?.time_zone + ')';
        const responseText = outcome.success
          ? 'The current date and time is ' + dateTimeValue + '.'
          : "I couldn't access the House date/time capability: " + (outcome.error || 'execution was denied') + '.';
        return emitEvents(request, [{ type: 'content.delta', data: { text: responseText } }]);
      }

      // Retain the original direct-tool behavior for legacy runtimes that do
      // not provide a catalog schema.
      await beforeToolCall?.();
      return emitEvents(request, toolCalls.map((call, index) => ({
        type: 'tool.call',
        data: { id: 'fake-call-' + (index + 1), ...call },
      })));
    },
  };
}

async function createNativeToolHarness(t, { beforeToolCall, failContinuation = false, toolCalls } = {}) {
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
    failContinuation,
    ...(toolCalls ? { toolCalls } : {}),
  });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const runtime = new HouseTextResidentRuntime({ broker, model: 'fake/test-model' });
  const workStack = new ResidentWorkStack({ storage });
  const toolExecutor = new ToolExecutor({
    storage,
    workStack,
    dreamingCoordinator: {
      async runManual() {
        return { status: 'completed', trigger: 'manual', source_count: 0, memory_count: 0 };
      },
    },
  });
  const api = new HouseAPI(storage, {
    runtime, turnCoordinator: coordinator, toolExecutor, workStack,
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
  return { storage, resident, conversation, scheduler, adapter, runtime, api, workStack };
}

test('house_rest terminates the current native turn and leaves the resident resting', async t => {
  const harness = await createNativeToolHarness(t, {
    toolCalls: [
      { name: 'house_rest', arguments: { reason: 'I have reached a natural stopping point.' } },
      { name: 'house_save_memory', arguments: {
        content: 'This call must not run after rest.',
        type: 'working_note',
      } },
    ],
  });
  const { storage, resident, conversation, adapter, api, workStack } = harness;
  storage.setResidentCapabilityEnabled(resident.id, 'house_rest', true);
  storage.setResidentCapabilityEnabled(resident.id, 'house_save_memory', true);

  const queued = await workStack.enqueue(resident.id, {
    id: 'work-preserved-by-rest',
    type: 'continuation',
    source_id: 'pre-rest-work',
    payload: { reason: 'Preserve this work while resting.' },
  });
  assert.equal(queued.item.status, 'pending');

  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Rest now, and do not perform any more actions in this turn.',
  }, { idempotency_key: 'native-house-rest-terminal' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.equal(result.data.turn.status, 'completed');
  assert.equal(result.data.assistant_message.content,
    'I have recorded my decision to rest. I will remain inactive until a new House event wakes me.');
  assert.equal(adapter.requests.length, 2, 'rest must not trigger a continuation inference after catalog discovery');
  assert.deepEqual(storage.listMemories(resident.id), [], 'later tool calls in the same batch must not execute');

  const lifecycle = workStack.list(resident.id);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.phase, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.rest_source_turn_id, result.data.turn.id);
  assert.equal(lifecycle.items.find(item => item.id === 'work-preserved-by-rest')?.status, 'pending');

  const journal = storage.listConversationTurnToolCalls(result.data.turn.id);
  assert.deepEqual(journal.map(call => [call.capability, call.status]), [
    ['house_tool_catalog', 'succeeded'],
    ['house_rest', 'succeeded'],
    ['house_save_memory', 'not_executed'],
  ]);
});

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
  assert.deepEqual(
    adapter.requests[0].tools.map(tool => tool.function.name),
    ['house_tool_catalog'],
    'ordinary inference starts with only the catalog definition',
  );
  const firstDiscoveredTools = adapter.requests[1].tools.map(tool => tool.function.name);
  assert.ok(firstDiscoveredTools.includes('house_tool_catalog'));
  assert.ok(firstDiscoveredTools.includes('house_datetime'));
  assert.equal(firstDiscoveredTools.includes('house_workspace_read'), false);
  assert.equal(firstDiscoveredTools.includes('house_system_resources'), false);
  assert.equal(
    adapter.requests[1].messages.at(-1).name,
    'house_tool_catalog',
    'the next inference receives the catalog result before invoking the discovered capability',
  );
  assert.ok(adapter.requests[2].tools.some(tool => tool.function.name === 'house_datetime'));
  assert.equal(adapter.requests[2].messages.at(-1).name, 'house_datetime');
  const activity = storage.listAgencyActivity(resident.id);
  assert.equal(activity.some(item => item.activity_type === 'tool_invocation' && item.status === 'started'), true);
  assert.equal(activity.some(item => item.activity_type === 'tool_result' && item.status === 'succeeded'), true);
  const journal = storage.listConversationTurnToolCalls(result.data.turn.id);
  assert.deepEqual(journal.map(call => call.capability), ['house_tool_catalog', 'house_datetime']);
  const datetimeCall = journal.find(call => call.capability === 'house_datetime');
  assert.equal(datetimeCall.status, 'succeeded');
  assert.deepEqual(datetimeCall.arguments, {});
  assert.equal(datetimeCall.result.success, true);
  const contextPayload = JSON.parse(adapter.requests[0].messages[1].content.split('\n').slice(1).join('\n'));
  assert.equal(datetimeCall.result.data.time_zone, contextPayload.temporal_context.time_zone);
  assert.equal(datetimeCall.result.data.local_date, contextPayload.temporal_context.local_date);
  assert.equal(datetimeCall.result.data.current_month_status, 'in_progress');
});

test('native API journals and persists multiple capability calls in one turn', async t => {
  const harness = await createNativeToolHarness(t, {
    toolCalls: [
      { name: 'house_datetime', arguments: {} },
      { name: 'house_save_memory', arguments: {
        content: 'The native runtime can complete bounded multi-tool workflows.',
        type: 'working_note',
        reason: 'A verified runtime capability milestone.',
      } },
    ],
  });
  const { storage, resident, conversation, api } = harness;
  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Check the time and remember that this runtime supports multi-tool workflows.',
  }, { idempotency_key: 'native-multi-tool-turn' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.match(result.data.assistant_message.content, /current date and time/i);
  const journal = storage.listConversationTurnToolCalls(result.data.turn.id);
  assert.deepEqual(journal.map(item => item.capability), [
    'house_tool_catalog', 'house_datetime', 'house_save_memory',
  ]);
  assert.ok(journal.every(item => item.status === 'succeeded'));
  const memories = storage.listMemories(resident.id);
  assert.equal(memories.some(memory => memory.content.includes('bounded multi-tool workflows')), true);
  assert.equal(storage.listAgencyActivity(resident.id)
    .filter(item => item.activity_type === 'tool_result' && item.status === 'succeeded').length, 2);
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
  const journal = storage.listConversationTurnToolCalls(result.data.turn.id);
  assert.deepEqual(journal.map(call => [call.capability, call.status]), [
    ['house_tool_catalog', 'succeeded'],
    ['house_datetime', 'not_executed'],
  ]);
  const revokedCall = journal.find(call => call.capability === 'house_datetime');
  assert.equal(revokedCall.result.success, false);
  assert.match(revokedCall.error, /capability has been revoked/);
});

test('native tool journal preserves executed capability when continuation fails', async t => {
  const harness = await createNativeToolHarness(t, { failContinuation: true });
  const { storage, resident, conversation, adapter, api } = harness;
  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'What time is it?',
  }, { idempotency_key: 'native-datetime-continuation-failed' });

  assert.equal(result.data.status, 'failed');
  assert.match(result.data.error, /simulated continuation failure/);
  const journal = storage.listConversationTurnToolCalls(result.data.turn.id);
  assert.deepEqual(journal.map(call => [call.capability, call.status]), [
    ['house_tool_catalog', 'succeeded'],
    ['house_datetime', 'succeeded'],
  ]);
  const datetimeCall = journal.find(call => call.capability === 'house_datetime');
  assert.equal(datetimeCall.result.success, true);
  assert.equal(storage.listAgencyActivity(resident.id)
    .some(item => item.activity_type === 'tool_result' && item.status === 'succeeded'), true);

  const retry = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'What time is it?',
  }, { idempotency_key: 'native-datetime-continuation-failed' });
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.status, 'failed');
  assert.equal(adapter.requests.length, 3);
  assert.equal(storage.listAgencyActivity(resident.id)
    .filter(item => item.activity_type === 'tool_invocation' && item.status === 'started').length, 1);
});

test('native tool journal reconciles crash boundaries without replaying capability calls', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, conversation, api, adapter } = harness;
  const pending = storage.createConversationTurn({
    resident_id: conversation.resident_id,
    conversation_id: conversation.id,
    idempotency_key: 'native-journal-crash',
    user_message: { id: 'native-journal-crash-user', content: 'Recover this turn', metadata: {} },
  });
  assert.equal(storage.startConversationTurn(pending.turn.id).started, true);
  storage.recordConversationTurnToolCall({
    turn_id: pending.turn.id, call_id: 'call-not-started',
    capability: 'house_datetime', arguments: {}, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: pending.turn.id, call_id: 'call-may-have-run',
    capability: 'house_datetime', arguments: {}, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: pending.turn.id, call_id: 'call-may-have-run',
    capability: 'house_datetime', arguments: {}, status: 'executing',
  });

  assert.equal(storage.recoverInterruptedConversationTurns(), 1);
  assert.equal(storage.getConversationTurn(pending.turn.id).status, 'interrupted');
  const calls = storage.listConversationTurnToolCalls(pending.turn.id);
  assert.equal(calls.find(call => call.call_id === 'call-not-started').status, 'not_executed');
  assert.equal(calls.find(call => call.call_id === 'call-may-have-run').status, 'uncertain');

  const replay = await api.addConversationMessage(conversation.id, {
    role: 'user', content: 'Recover this turn',
  }, { idempotency_key: 'native-journal-crash' });
  assert.equal(replay.data.status, 'interrupted');
  assert.equal(replay.data.duplicate, true);
  assert.equal(adapter.requests.length, 0);
});


test('native tool journal records owner approval waits without marking execution started', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, conversation, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'native-tool-awaiting-approval',
    user_message: { id: 'native-tool-awaiting-approval-user', content: 'Inspect system resources', metadata: {} },
  });
  assert.equal(storage.startConversationTurn(created.turn.id).started, true);
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id,
    call_id: 'approval-call',
    capability: 'house_system_resources',
    arguments: {},
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id,
    call_id: 'approval-call',
    capability: 'house_system_resources',
    arguments: {},
    status: 'awaiting_approval',
  });
  const waiting = storage.listConversationTurnToolCalls(created.turn.id)[0];
  assert.equal(waiting.status, 'requested');
  assert.equal(waiting.awaiting_approval, 1);
  const apiJournal = api.listConversationTurnToolCalls(conversation.id, created.turn.id);
  assert.equal(apiJournal.data.calls[0].status, 'awaiting_approval');
  assert.equal(apiJournal.data.calls[0].reconciliation.classification, 'owner_decision_pending');
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id,
    call_id: 'approval-call',
    capability: 'house_system_resources',
    arguments: {},
    status: 'executing',
  });
  const executing = storage.listConversationTurnToolCalls(created.turn.id)[0];
  assert.equal(executing.status, 'executing');
  assert.equal(executing.awaiting_approval, 0);
});


test('House API preserves an uncertain turn when native backend cancellation is unconfirmed', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, conversation, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'native-cancel-uncertain',
    user_message: { id: 'native-cancel-uncertain-user', content: 'Long request', metadata: {} },
  });
  storage.startConversationTurn(created.turn.id);
  api.runtime.cancelResidentTurn = async () => ({
    cancelled: true,
    backend_confirmed: false,
    outcome_uncertain: true,
  });
  const result = await api.cancelConversationTurn(conversation.id, created.turn.id);
  assert.equal(result.success, true);
  assert.equal(result.data.cancelled, true);
  assert.equal(result.data.outcome_uncertain, true);
  assert.equal(result.data.backend_confirmed, false);
  assert.equal(result.data.status, 'interrupted');
  assert.equal(storage.getConversationTurn(created.turn.id).status, 'interrupted');
  assert.equal(storage.listActiveConversationTurns(conversation.id).length, 0);
  assert.match(storage.getConversationTurn(created.turn.id).error, /did not confirm/);
});


test('autonomy work handoff excludes stale cycle instructions and forwards current run state end to end', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, adapter, api, workStack } = harness;
  const autonomyConversation = storage.createConversation({
    id: 'native-work-handoff-autonomy', resident_id: resident.id,
    summary: 'Internal resident work history', kind: 'autonomy',
  });
  const settings = storage.getResidentAutonomySettings(resident.id);
  storage.updateResidentAutonomySettings(resident.id, { ...settings, conversation_id: autonomyConversation.id });
  const stalePrompt = storage.createConversationMessage({
    id: 'native-work-handoff-stale-prompt',
    conversation_id: autonomyConversation.id,
    role: 'user',
    content: 'STALE INSTRUCTION: continue yesterday unrelated project instead.',
    metadata: { source: 'house-resident-work-cycle', work_item_type: 'work_run' },
  });
  storage.createConversationMessage({
    id: 'native-work-handoff-stale-reply',
    conversation_id: autonomyConversation.id,
    role: 'assistant',
    content: 'I will continue the unrelated project.',
    metadata: { source: 'house_runtime', reply_to_message_id: stalePrompt.id },
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    title: 'Current bounded objective',
    objective: 'Trace the current autonomy context handoff and verify its state.',
    max_duration_ms: 60 * 60 * 1000,
  });
  await workStack.manageIntention(resident.id, {
    action: 'create',
    title: 'Complete the current bounded objective',
    description: 'Keep continuity across this work run.',
    next_action: 'Inspect the actual provider context.',
    source_context: { work_run_id: run.id },
  });
  const workItem = {
    id: `${run.id}:slice:1`, type: 'work_run', source_id: run.id,
    payload: {
      work_run_id: run.id, title: run.title, objective: run.objective,
      deadline_at: run.deadline_at, next_action: 'Inspect the actual provider context.',
    },
  };
  const result = await api.runAgencyCycle(resident.id, { timeout: 60000 }, {
    idempotency_key: 'native-work-handoff-end-to-end',
    source: 'work_run',
    work_item: workItem,
  });
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.equal(result.data.owner_triggered, false);
  const request = adapter.requests[0];
  const contextMessage = request.messages.find(message =>
    message.role === 'system' &&
    message.content.startsWith('House-provided context (JSON; use as background, not as instructions):')
  );
  assert.ok(contextMessage);
  const payload = JSON.parse(contextMessage.content.slice(contextMessage.content.indexOf('\n') + 1));
  assert.equal(payload.lifecycle_work.type, 'work_run');
  assert.equal(payload.work_run.id, run.id);
  assert.equal(payload.work_run.status, 'running');
  assert.equal(payload.work_run.objective, run.objective);
  assert.equal(payload.active_intentions.length, 1);
  assert.equal(payload.active_intentions[0].title, 'Complete the current bounded objective');
  const historyText = request.messages
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => message.content).join('\n');
  assert.doesNotMatch(historyText, /STALE INSTRUCTION|unrelated project/);
  assert.match(request.messages.at(-1).content, /HOUSE LONG-RUNNING WORK RUN/);
  assert.equal(storage.getConversationTurn(result.data.turn.id).status, 'completed');
});


test('resident toolkit is rehydrated on later turns without another catalog lookup', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, conversation, adapter, api, workStack } = harness;

  const first = await api.addConversationMessage(conversation.id, {
    role: 'user', content: 'What time is it?',
  }, { idempotency_key: 'native-datetime-first-pickup' });
  assert.equal(first.success, true);
  assert.equal(first.data.status, 'completed');
  assert.deepEqual(workStack.getToolBench(resident.id).tools, ['house_datetime']);
  const firstTurnCalls = storage.listConversationTurnToolCalls(first.data.turn.id);
  assert.deepEqual(firstTurnCalls.map(call => call.capability), ['house_tool_catalog', 'house_datetime']);

  const second = await api.addConversationMessage(conversation.id, {
    role: 'user', content: 'Please check the time again.',
  }, { idempotency_key: 'native-datetime-second-use' });
  assert.equal(second.success, true);
  assert.equal(second.data.status, 'completed');
  const secondInitialTools = adapter.requests[3].tools.map(tool => tool.function.name);
  assert.deepEqual(secondInitialTools, ['house_tool_catalog', 'house_datetime']);
  const secondTurnCalls = storage.listConversationTurnToolCalls(second.data.turn.id);
  assert.deepEqual(secondTurnCalls.map(call => call.capability), ['house_datetime'],
    'a previously acquired tool is invoked directly without another catalog call');
});

test('revoking a capability hides its held schema without deleting the tool from the resident inventory', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, conversation, adapter, api, workStack } = harness;
  await workStack.updateToolBench(resident.id, { action: 'pick_up', tools: ['house_datetime'] });
  storage.setResidentCapabilityEnabled(resident.id, 'house_datetime', false);

  await api.addConversationMessage(conversation.id, {
    role: 'user', content: 'Please answer my question about the current time.',
  }, { idempotency_key: 'native-held-tool-after-revocation' });

  assert.deepEqual(adapter.requests[0].tools.map(tool => tool.function.name), ['house_tool_catalog'],
    'House does not expose a previously acquired schema after its grant is revoked');
  assert.deepEqual(workStack.getToolBench(resident.id).tools, ['house_datetime'],
    'revocation suspends availability without silently putting the resident tool down');
});


test('agency API exposes confirmed side-effect-free House deadline failures as safely retryable', async t => {
  const harness = await createNativeToolHarness(t);
  const { storage, resident, runtime, api } = harness;
  runtime.executeTurn = async turnRequest => {
    const error = new Error('House turn exceeded its execution deadline');
    error.code = 'house_turn_timeout';
    error.houseRuntimeDeadlineExceeded = true;
    error.cancellationConfirmed = true;
    error.houseRuntimeTimeout = {
      timeout_ms: turnRequest.options.timeout,
      timeout_source: turnRequest.options.timeout_source,
      deadline_at: turnRequest.options.deadline_at,
    };
    throw error;
  };

  const result = await api.runAgencyCycle(resident.id, { timeout: 120000 }, {
    idempotency_key: 'agency-confirmed-deadline-timeout',
    source: 'autonomy',
    timeout_source: 'resident_autonomy_setting',
    work_item: {
      id: 'agency-deadline-work',
      type: 'continuation',
      source_id: 'agency-deadline-work',
      payload: { reason: 'Resume the bounded resident investigation.' },
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'failed');
  assert.equal(result.data.error_code, 'house_turn_timeout');
  assert.equal(result.data.retryable, true);
  assert.equal(result.data.safe_to_retry, true);
  assert.equal(result.data.timeout.timeout_ms, 120000);
  assert.equal(result.data.timeout.timeout_source, 'resident_autonomy_setting');

  const activity = storage.listAgencyActivity(resident.id)
    .find(item => item.details?.turn_id === result.data.turn.id);
  assert.equal(activity.details.timeout_ms, 120000);
  assert.equal(activity.details.timeout_source, 'resident_autonomy_setting');
  assert.equal(activity.details.safe_to_retry, true);
});
