import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseAPI } from '../src/api/v1.js';

function createApi(runtime, apiOptions = {}) {
  const messages = [];
  const turns = new Map();
  const storage = {
    getConversation(id) {
      return id === 'house-conversation-1'
        ? { id, resident_id: 'house-resident-1' }
        : null;
    },
    isConversationParticipant(conversationId, participantKind, participantId) {
      return participantKind === 'resident' &&
        this.getConversation(conversationId)?.resident_id === participantId;
    },
    getResident(id) {
      return id === 'house-resident-1'
        ? { id, name: 'Jarvis', system_prompt: 'You are Jarvis.', runtime_info: { agentId: 'agent-local-test' } }
        : null;
    },
    getConversationMessage(id) { return messages.find(message => message.id === id) || null; },
    getConversationTurn(id) { return turns.get(id) || null; },
    countConversationMessages(conversationId) { return messages.filter(message => message.conversation_id === conversationId).length; },
    listActiveConversationTurns(conversationId) { return [...turns.values()].filter(turn => turn.conversation_id === conversationId && ['pending', 'running'].includes(turn.status)); },
    listConversationPartialTurns(conversationId) {
      return [...turns.values()]
        .filter(turn => turn.conversation_id === conversationId && ['failed', 'cancelled', 'interrupted'].includes(turn.status) && !turn.assistant_message_id)
        .map(turn => ({ ...turn, stream_content: '', stream_sequence: 0 }));
    },
    listConversationMessages(conversationId, options = {}) {
      const all = messages.filter(message => message.conversation_id === conversationId);
      return all.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
    getConversationTurnByIdempotencyKey(residentId, key) { return [...turns.values()].find(turn => turn.resident_id === residentId && turn.idempotency_key === key) || null; },
    createConversationTurn(input) {
      const existing = [...turns.values()].find(turn => turn.resident_id === input.resident_id && turn.idempotency_key === input.idempotency_key);
      if (existing) {
        const original = this.getConversationMessage(existing.user_message_id);
        if (existing.conversation_id !== input.conversation_id || original.content !== input.user_message.content) throw new Error('Idempotency key was already used for a different conversation turn');
        return { created: false, turn: existing, user_message: original };
      }
      const user_message = this.createConversationMessage({ ...input.user_message, conversation_id: input.conversation_id, role: 'user' });
      const turn = { id: user_message.id, resident_id: input.resident_id, conversation_id: input.conversation_id, user_message_id: user_message.id, idempotency_key: input.idempotency_key, status: 'pending', assistant_message_id: null, error: null };
      turns.set(turn.id, turn);
      return { created: true, turn, user_message };
    },
    startConversationTurn(id) {
      const turn = turns.get(id);
      if (!turn || turn.status !== 'pending') return { started: false, turn };
      turn.status = 'running';
      return { started: true, turn };
    },
    completeConversationTurn(id, input) {
      const turn = turns.get(id);
      if (!turn || turn.status !== 'running') throw new Error('Only a running conversation turn can be completed');
      const assistant_message = this.createConversationMessage({ ...input, conversation_id: turn.conversation_id, role: 'assistant' });
      turn.status = 'completed'; turn.assistant_message_id = assistant_message.id;
      return { turn, assistant_message };
    },
    markConversationTurnUncertain(id, error) {
      const turn = turns.get(id);
      if (turn && turn.status === 'running') {
        turn.error = turn.error || String(error);
      }
      return turn;
    },
    failConversationTurn(id, error) {
      const turn = turns.get(id);
      if (turn && ['pending','running'].includes(turn.status)) { turn.status = 'failed'; turn.error = String(error); }
      return turn;
    },
    cancelConversationTurn(id, reason) {
      const turn = turns.get(id);
      if (turn && ['pending', 'running'].includes(turn.status)) {
        turn.status = 'cancelled';
        turn.error = String(reason);
      }
      return turn || null;
    },
    createConversationMessage(message) {
      const saved = {
        ...message,
        metadata: typeof message.metadata === 'string'
          ? JSON.parse(message.metadata)
          : message.metadata,
        created_at: new Date().toISOString(),
      };
      messages.push(saved);
      return saved;
    },
  };
  return { api: new HouseAPI(storage, { runtime, ...apiOptions }), messages, storage };
}

test('conversation state exposes active House turns to other connected clients', () => {
  const { api, storage } = createApi(null);
  const persisted = storage.createConversationTurn({
    resident_id: 'house-resident-1',
    conversation_id: 'house-conversation-1',
    idempotency_key: 'cross-client-turn',
    user_message: { id: 'cross-client-user-message', content: 'Is Jarvis working?' },
  });
  storage.startConversationTurn(persisted.turn.id);

  const state = api.getConversationState('house-conversation-1');
  assert.equal(state.success, true);
  assert.equal(state.data.messages.length, 1);
  assert.equal(state.data.active_turns.length, 1);
  assert.equal(state.data.active_turns[0].status, 'running');
  assert.equal(state.data.active_turns[0].user_message_id, 'cross-client-user-message');

  storage.failConversationTurn(persisted.turn.id, 'test complete');
  const completedState = api.getConversationState('house-conversation-1');
  assert.equal(completedState.data.active_turns.length, 0);

  for (let index = 0; index < 105; index++) {
    storage.createConversationMessage({
      id: `history-${index}`,
      conversation_id: 'house-conversation-1',
      role: 'assistant',
      content: `Historical response ${index}`,
    });
  }
  const latestState = api.getConversationState('house-conversation-1');
  assert.equal(latestState.data.messages.length, 100);
  assert.equal(latestState.data.messages[0].id, 'history-5');
  assert.equal(latestState.data.messages.at(-1).id, 'history-104');
});

test('House API prefers adapter-neutral turn execution and persists opaque adapter metadata', async () => {
  let received;
  const runtime = {
    adapterId: 'native-test-adapter',
    activeSessions: new Map([['house-resident-1', { conversationId: 'runtime-conversation-private' }]]),
    async executeTurn(request) {
      received = request;
      return {
        content: 'A provider-neutral response.',
        adapter_metadata: { internal_handle: 'opaque-runtime-handle' },
      };
    },
  };
  const { api, messages } = createApi(runtime);
  const result = await api.addConversationMessage('house-conversation-1', {
    id: 'house-neutral-turn-1',
    role: 'user',
    content: 'Use the neutral turn contract.',
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const {
    onRuntimeDispatchAccepted,
    onRuntimeDispatchStarted,
    ...runtimeOptions
  } = received.options;
  assert.equal(typeof onRuntimeDispatchStarted, 'function',
    'House supplies a dispatch-start callback to the adapter');
  assert.equal(typeof onRuntimeDispatchAccepted, 'function',
    'House supplies a dispatch-accepted callback to the adapter');
  const { deadline_at: deadlineAt, ...adapterNeutralOptions } = runtimeOptions;
  assert.equal(deadlineAt, null,
    'the default conversation deadline is disabled unless an owner configures one');
  assert.deepEqual({
    turn_id: received.turn_id,
    resident_id: received.resident_id,
    conversation_id: received.conversation_id,
    input: received.input,
    options: adapterNeutralOptions,
  }, {
    turn_id: result.data.turn.id,
    resident_id: 'house-resident-1',
    conversation_id: 'house-conversation-1',
    input: { role: 'user', content: 'Use the neutral turn contract.' },
    options: { houseConversationId: 'house-conversation-1', timeout_source: 'conversation_default' },
  });
  assert.equal(typeof received.event_reporter, 'function',
    'House supplies the adapter with a normalized progress reporter');
  const runtimeMetadata = messages[1].metadata.runtime;
  assert.equal(runtimeMetadata.adapter, 'native-test-adapter');
  assert.deepEqual(runtimeMetadata.adapter_metadata, { internal_handle: 'opaque-runtime-handle' });
  assert.equal(Object.hasOwn(runtimeMetadata, 'agent_id'), false);
  assert.equal(Object.hasOwn(runtimeMetadata, 'conversation_id'), false);
  assert.equal(Object.hasOwn(runtimeMetadata, 'message_ids'), false);
  assert.equal(Object.hasOwn(runtimeMetadata, 'run_ids'), false);
});

test('House API persists the user message and generated reply as canonical conversation rows', async () => {
  const runtime = {
    adapterId: 'test-native-adapter',
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn(request) {
      assert.equal(request.resident_id, 'house-resident-1');
      assert.equal(request.input.content, 'Hello Jarvis');
      assert.equal(request.input.role, 'user');
      assert.equal(request.turn_id, 'house-user-message-1');
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      return { content: 'Hello. I am here.', adapter_metadata: { test_handle: 'opaque' } };
    },
  };
  const { api, messages } = createApi(runtime);

  const result = await api.addConversationMessage('house-conversation-1', {
    id: 'house-user-message-1',
    role: 'user',
    content: 'Hello Jarvis',
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.equal(result.data.user_message.id, 'house-user-message-1');
  assert.equal(result.data.assistant_message.role, 'assistant');
  assert.equal(result.data.assistant_message.content, 'Hello. I am here.');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[1].metadata.reply_to_message_id, 'house-user-message-1');
  assert.equal(messages[1].metadata.runtime.adapter, 'test-native-adapter');
});

test('tool results stay in the canonical journal instead of multiplying autonomy work items', async () => {
  const journaled = [];
  const queued = [];
  const wakeRequests = [];
  let wakeCount = 0;
  const runtime = {
    adapterId: 'house-text',
    activeSessions: new Map([['house-resident-1', { resident_id: 'house-resident-1' }]]),
    async executeTurn(request) {
      await request.tool_step_reporter({
        turn_id: request.turn_id,
        call_id: 'tool-call-1',
        capability: 'house_web_search',
        status: 'succeeded',
        arguments: { query: 'continuity' },
        result: { success: true, data: { results: [{ title: 'A result' }] } },
      });
      return { content: 'I found a relevant result.' };
    },
  };
  const { api, storage } = createApi(runtime);
  storage.getResidentAutonomySettings = () => ({ enabled: true });
  storage.recordConversationTurnToolCall = step => {
    journaled.push(step);
    return step;
  };
  api.workStack = {
    async enqueue(_residentId, item) {
      queued.push(item);
      return { item, duplicate: false };
    },
    async settlePending() { return { success: true }; },
  };
  api.autonomyScheduler = { wakeResident(...args) { wakeCount += 1; wakeRequests.push(args); } };

  const result = await api.addConversationMessage('house-conversation-1', {
    role: 'user', content: 'Please search for continuity patterns.',
  });
  assert.equal(result.data.status, 'completed');
  assert.equal(journaled.length, 1);
  assert.equal(journaled[0].call_id, 'tool-call-1');
  assert.deepEqual(queued, [],
    'a normal owner conversation records tool results in the canonical journal without creating autonomy work items');
  assert.equal(queued.some(item => item.type === 'tool_result'), false);
  assert.equal(wakeCount, 1,
    'direct owner turn completion still reaches the scheduler without queuing follow-through work');
  assert.equal(wakeRequests[0][1].sourceTurnId, result.data.turn.id);
  assert.equal(wakeRequests[0][1].turnCompleted, true,
    'the continuation wake is also the completed-turn rest/model-release boundary');
});

test('House API keeps the canonical user message when runtime generation fails', async () => {
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn() {
      throw new Error('Ollama is unavailable');
    },
  };
  const { api, messages } = createApi(runtime);

  const result = await api.addConversationMessage('house-conversation-1', {
    role: 'user',
    content: 'Are you there?',
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'failed');
  assert.match(result.data.error, /Ollama is unavailable/);
  assert.equal(result.data.assistant_message, null);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
});

test('repeated idempotency key returns the original turn without calling runtime twice', async () => {
  let runtimeCalls = 0;
  const { api, messages } = createApi({
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn(request) {
      runtimeCalls++;
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      return { content: 'One response only' };
    },
  });
  const request = { idempotency_key: 'client-request-42', role: 'user', content: 'Please do this once.' };
  const first = await api.addConversationMessage('house-conversation-1', request);
  const retry = await api.addConversationMessage('house-conversation-1', request);
  assert.equal(first.data.status, 'completed');
  assert.equal(retry.data.status, 'completed');
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.user_message.id, first.data.user_message.id);
  assert.equal(retry.data.assistant_message.id, first.data.assistant_message.id);
  assert.equal(runtimeCalls, 1);
  assert.equal(messages.length, 2);
});
test('legacy generate endpoint persists the normalized runtime assistant response', async () => {
  const { api, messages } = createApi({
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn(request) {
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      return { content: 'The normalized response is persisted.' };
    },
  });
  api.storage.listConversations = () => [{ id: 'house-conversation-1', resident_id: 'house-resident-1' }];
  const result = await api.generateMessage('house-resident-1', { message: 'Please respond.' });
  assert.equal(result.success, true);
  assert.equal(result.data.assistant_message.content, 'The normalized response is persisted.');
  assert.equal(result.data.assistant_message.role, 'assistant');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[1].role, 'assistant');
});

test('legacy generate endpoint rejects another resident conversation before writing', async () => {
  const writes = [];
  const storage = {
    getResident: (id) => id === 'house-resident-1' ? { id, name: 'Jarvis' } : null,
    getConversationTurnByIdempotencyKey: () => null,
    getConversation: (id) => id === 'private-conversation-b'
      ? { id, resident_id: 'house-resident-2' }
      : null,
    createConversation: () => { throw new Error('Should not create a replacement conversation'); },
    createConversationMessage: (message) => { writes.push(message); return message; },
  };
  const api = new HouseAPI(storage);

  const result = await api.generateMessage(
    'house-resident-1',
    { message: 'This must not be stored elsewhere.' },
    { conversation_id: 'private-conversation-b' },
  );

  assert.equal(result.success, false);
  assert.match(result.error, /Conversation not found for this resident/);
  assert.equal(writes.length, 0);
});


test('legacy sendMessage alias uses canonical turn persistence and never queues in ResidentManager', async () => {
  const { api, messages } = createApi({
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn(request) {
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      return { content: 'Canonical reply' };
    },
  });
  const result = await api.sendMessage('house-resident-1', {
    message: 'Use the canonical path',
    conversation_id: 'house-conversation-1',
  });
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[1].role, 'assistant');
});

test('legacy clearResponses endpoint refuses destructive clearing and preserves every message', () => {
  const messages = [
    { id: 'user-1', role: 'user', content: 'Keep this' },
    { id: 'assistant-1', role: 'assistant', content: 'Keep this too' },
  ];
  const storage = {
    getResident: () => ({ id: 'house-resident-1' }),
    getServerInstance: () => ({
      residentManager: {
        clearResponses() { throw new Error('Legacy response queue must not be touched'); },
      },
    }),
    listConversations: () => [{ id: 'house-conversation-1', resident_id: 'house-resident-1' }],
    listConversationMessages: () => messages,
    deleteConversationMessage() { throw new Error('Durable history must not be deleted'); },
  };
  const api = new HouseAPI(storage);
  const result = api.clearResponses('house-resident-1');
  assert.equal(result.success, false);
  assert.match(result.error, /durable conversation history/i);
  assert.equal(messages.length, 2);
});

test('getResponses reads only House canonical history and validates requested conversation ownership', () => {
  const storage = {
    getResident: (id) => id === 'house-resident-1' ? { id } : null,
    getServerInstance: () => ({
      residentManager: {
        getResponses() { throw new Error('Legacy in-memory responses must not be read'); },
      },
    }),
    listConversations: () => [{ id: 'house-conversation-1', resident_id: 'house-resident-1' }],
    listConversationMessages: () => [
      { id: 'u1', role: 'user', content: 'Question' },
      { id: 'a1', role: 'assistant', content: 'Answer' },
    ],
  };
  const api = new HouseAPI(storage);
  const result = api.getResponses('house-resident-1', { conversation_id: 'house-conversation-1' });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.responses.map(message => message.id), ['a1']);

  const denied = api.getResponses('house-resident-1', { conversation_id: 'another-resident-thread' });
  assert.equal(denied.success, false);
  assert.match(denied.error, /Conversation not found for this resident/);
});


test('House keeps its turn unresolved while preserving an unconfirmed provider outcome', async () => {
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn() {
      const error = new Error('stream connection lost; cancellation not confirmed');
      error.houseRuntimeOutcomeUncertain = true;
      error.runtimeCancellationConfirmed = false;
      throw error;
    },
  };
  const { api, messages, storage } = createApi(runtime);
  const result = await api.addConversationMessage('house-conversation-1', {
    idempotency_key: 'uncertain-turn-key',
    role: 'user',
    content: 'Do not duplicate this while the runtime may still be working.',
  });
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'running');
  assert.equal(result.data.outcome_uncertain, true);
  assert.match(result.data.error, /cancellation not confirmed/);
  assert.equal(messages.length, 1);
  assert.equal(storage.listActiveConversationTurns('house-conversation-1').length, 1);
  const sharedState = api.getConversationState('house-conversation-1');
  assert.equal(sharedState.data.active_turns.length, 1);
  assert.equal(sharedState.data.active_turns[0].outcome_uncertain, true);
  assert.match(sharedState.data.active_turns[0].error, /cancellation not confirmed/);
  const retry = await api.addConversationMessage('house-conversation-1', {
    idempotency_key: 'uncertain-turn-key', role: 'user',
    content: 'Do not duplicate this while the runtime may still be working.',
  });
  assert.equal(retry.data.status, 'running');
  assert.equal(retry.data.outcome_uncertain, true);
  assert.equal(retry.data.duplicate, true);
});


test('House refuses resident deletion while durable turns remain unresolved', async () => {
  let deleteCalls = 0;
  const storage = {
    getResident: id => id === 'resident-with-uncertain-turn' ? { id, status: 'active' } : null,
    deactivateResident: id => ({ id, status: 'deactivated' }),
    listActiveConversationTurnsForResident: id => id === 'resident-with-uncertain-turn'
      ? [{ id: 'unresolved-turn-1', status: 'running', error: 'backend cancellation unconfirmed' }]
      : [],
    deleteResident() { deleteCalls += 1; return true; },
  };
  const api = new HouseAPI(storage);
  const result = await api.deleteResident('resident-with-uncertain-turn');
  assert.equal(result.success, false);
  assert.match(result.error, /unresolved House conversation turn.*unresolved-turn-1/);
  assert.equal(deleteCalls, 0, 'resident deletion must not cascade away unresolved turn history');
});


test('House API assembles resident-scoped context before invoking a context-aware runtime', async () => {
  let received;
  const runtime = {
    adapterId: 'house-text',
    requiresHouseContext: true,
    activeSessions: new Map([['house-resident-1', { resident_id: 'house-resident-1' }]]),
    async executeTurn(request) {
      received = request;
      return { content: 'Context-aware response.', adapter_metadata: { runtime: 'house-text' } };
    },
  };
  const { api, storage } = createApi(runtime);
  storage.createConversationMessage({
    id: 'prior-user',
    conversation_id: 'house-conversation-1',
    role: 'user',
    content: 'Remember this earlier question.',
  });
  storage.createConversationMessage({
    id: 'prior-assistant',
    conversation_id: 'house-conversation-1',
    role: 'assistant',
    content: 'I remember the earlier question.',
  });
  const result = await api.addConversationMessage('house-conversation-1', {
    id: 'current-user',
    role: 'user',
    content: 'What did I ask before?',
  });
  assert.equal(result.success, true);
  assert.ok(received, result.data?.error || JSON.stringify(result));
  assert.equal(received.house_context.version, 1);
  assert.equal(received.house_context.resident.id, 'house-resident-1');
  assert.equal(received.house_context.conversation.id, 'house-conversation-1');
  assert.deepEqual(received.house_context.conversation_history.map(message => message.content), [
    'Remember this earlier question.',
    'I remember the earlier question.',
  ]);
  assert.equal(received.house_context.conversation_history.some(message => message.content === 'What did I ask before?'), false);
  assert.equal(result.data.assistant_message.content, 'Context-aware response.');
});


test('House-native autonomy enforces its mutation budget at the capability execution boundary', async () => {
  const executed = [];
  let budgetError = null;
  const runtime = {
    adapterId: 'house-text',
    supportsHouseCapabilities: true,
    activeSessions: new Map([['house-resident-1', { resident_id: 'house-resident-1' }]]),
    async executeTurn(request) {
      const first = await request.capability_executor('house_manage_desire', {
        action: 'defer', desire_id: 'desire-1',
      }, request.options.signal, {});
      executed.push({ capability: 'house_manage_desire', action: 'defer', result: first });

      const blocked = await request.capability_executor('house_rest', {}, request.options.signal, {});
      budgetError = blocked.error;

      const readOnly = await request.capability_executor('house_manage_desire', {
        action: 'list',
      }, request.options.signal, {});
      executed.push({ capability: 'house_manage_desire', action: 'list', result: readOnly });
      return { content: 'Mutation budget verified.' };
    },
  };
  const { api, storage } = createApi(runtime);
  storage.isResidentCapabilityEnabled = () => true;
  api.toolExecutor = {
    dreamingCoordinator: { runManual: async () => ({ status: 'completed' }) },
    getNativeToolDefinitions: (_residentId, capabilities) => capabilities.map(name => ({
      type: 'function', function: { name, parameters: { type: 'object' } },
    })),
    async executeResidentCapability(_residentId, capability, args) {
      return { success: true, data: { capability, action: args.action || null } };
    },
  };

  const result = await api.addConversationMessage('house-conversation-1', {
    role: 'user', content: 'Check the autonomy action budget.',
  }, {
    runtime_options: { agencyCycle: true, maxToolMutations: 1 },
  });

  assert.equal(result.data.status, 'completed');
  assert.equal(executed.length, 2);
  assert.equal(executed[0].result.success, true);
  assert.match(budgetError, /permitted action limit/);
  assert.equal(executed[1].result.success, true,
    'read-only listing remains available after the mutation budget is consumed');
});

test('ordinary owner conversation receives a configurable House absolute deadline', async () => {
  let received;
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'runtime-conversation-1' }]]),
    async executeTurn(request) {
      received = request;
      return { content: 'Deadline configured.' };
    },
  };
  const timeoutMs = 45_000;
  const before = Date.now();
  const { api } = createApi(runtime, { conversationTurnTimeoutMs: timeoutMs });
  const result = await api.addConversationMessage('house-conversation-1', {
    role: 'user', content: 'Check the owner-turn deadline.',
  });
  assert.equal(result.data.status, 'completed');
  assert.ok(received?.options?.deadline_at);
  const deadline = Date.parse(received.options.deadline_at);
  assert.ok(deadline >= before + timeoutMs - 1000);
  assert.ok(deadline <= before + timeoutMs + 1000);
});

test('House accepts a two-hour configured conversation deadline', async () => {
  let received;
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'runtime-conversation-1' }]]),
    async executeTurn(request) {
      received = request;
      return { content: 'Extended deadline accepted.' };
    },
  };
  const timeoutMs = 2 * 60 * 60 * 1000;
  const before = Date.now();
  const { api } = createApi(runtime, { conversationTurnTimeoutMs: timeoutMs });
  const result = await api.addConversationMessage('house-conversation-1', {
    role: 'user', content: 'Use an extended deadline.',
  });
  assert.equal(result.data.status, 'completed');
  const deadline = Date.parse(received.options.deadline_at);
  assert.ok(deadline >= before + timeoutMs - 1000);
  assert.ok(deadline <= before + timeoutMs + 1000);
});

test('explicit conversation timeout remains authoritative over the default deadline', async () => {
  let received;
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'runtime-conversation-1' }]]),
    async executeTurn(request) {
      received = request;
      return { content: 'Explicit timeout preserved.' };
    },
  };
  const { api } = createApi(runtime, { conversationTurnTimeoutMs: 45_000 });
  const result = await api.addConversationMessage('house-conversation-1', {
    role: 'user', content: 'Keep my explicit timeout.',
  }, { runtime_options: { timeout: 12_000 } });
  assert.equal(result.data.status, 'completed');
  assert.equal(received.options.timeout, 12_000);
  const deadline = Date.parse(received.options.deadline_at);
  assert.ok(Number.isFinite(deadline));
  assert.ok(deadline >= Date.now() + 10_000 && deadline <= Date.now() + 12_000);
});

test('House permits a disabled conversation deadline and rejects an invalid configured budget', () => {
  assert.equal(createApi(null, { conversationTurnTimeoutMs: 0 }).api.conversationTurnTimeoutMs, 0);
  assert.throws(
    () => createApi(null, { conversationTurnTimeoutMs: 24 * 60 * 60 * 1000 + 1 }),
    /0 \(disabled\) or an integer between 1000 and 86400000 milliseconds/,
  );
});


test('owner-requested conversation cancellation is logged as informational, not an error', async () => {
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async executeTurn() {
      const error = new Error('Cancelled by House owner');
      error.houseRuntimeCancelled = true;
      error.houseRuntimeCancellationReason = error.message;
      throw error;
    },
  };
  const { api, storage } = createApi(runtime);
  const infoLines = [];
  const errorLines = [];
  const originalInfo = console.info;
  const originalError = console.error;

  try {
    console.info = (...args) => infoLines.push(args);
    console.error = (...args) => errorLines.push(args);

    const result = await api.addConversationMessage('house-conversation-1', {
      idempotency_key: 'owner-cancelled-turn-log-level',
      role: 'user',
      content: 'This response will be stopped.',
    });

    assert.equal(result.success, true);
    assert.equal(result.data.status, 'cancelled');
    assert.equal(storage.listActiveConversationTurns('house-conversation-1').length, 0);
    assert.ok(infoLines.some(args =>
      args[0] === '[House conversation] Resident turn cancelled:' &&
      args[1]?.houseRuntimeCancelled === true,
    ));
    assert.equal(errorLines.some(args =>
      String(args[0]).includes('[House conversation] Resident turn failed:'),
    ), false);
  } finally {
    console.info = originalInfo;
    console.error = originalError;
  }
});
