import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseAPI } from '../src/api/v1.js';

function createApi(runtime) {
  const messages = [];
  const storage = {
    getConversation(id) {
      return id === 'house-conversation-1'
        ? { id, resident_id: 'house-resident-1' }
        : null;
    },
    getResident(id) {
      return id === 'house-resident-1'
        ? { id, name: 'Jarvis', runtime_info: { agentId: 'agent-local-test' } }
        : null;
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
  return { api: new HouseAPI(storage, { runtime }), messages };
}

test('House API persists the user message and generated reply as canonical conversation rows', async () => {
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async generateResponse(residentId, content, role, options) {
      assert.equal(residentId, 'house-resident-1');
      assert.equal(content, 'Hello Jarvis');
      assert.equal(role, 'user');
      assert.equal(options.requestId, 'house-user-message-1');
      return {
        content: 'Hello. I am here.',
        agentId: 'agent-local-test',
        conversationId: 'conv-runtime-1',
        runtimeMessageIds: ['runtime-message-1'],
      };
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
  assert.equal(messages[1].metadata.runtime.adapter, 'letta');
});

test('House API keeps the canonical user message when runtime generation fails', async () => {
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async generateResponse() {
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

test('legacy generate endpoint persists the normalized runtime assistant response', async () => {
  const messages = [];
  const runtime = {
    activeSessions: new Map([['house-resident-1', { conversationId: 'conv-runtime-1' }]]),
    async generateResponse() {
      return {
        content: 'The normalized response is persisted.',
        agentId: 'agent-local-test',
        conversationId: 'conv-runtime-1',
        runtimeMessageIds: ['runtime-message-legacy'],
      };
    },
  };
  const storage = {
    getResident: (id) => id === 'house-resident-1'
      ? { id, name: 'Jarvis', runtime_info: { agentId: 'agent-local-test' } }
      : null,
    getConversation: (id) => id === 'house-conversation-1'
      ? { id, resident_id: 'house-resident-1' }
      : null,
    getServerInstance: () => ({ runtime }),
    listConversations: () => [{ id: 'house-conversation-1', resident_id: 'house-resident-1' }],
    createConversationMessage(message) {
      const saved = { ...message, id: `message-${messages.length + 1}` };
      messages.push(saved);
      return saved;
    },
  };
  const api = new HouseAPI(storage, { runtime });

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
    async generateResponse() {
      return { content: 'Canonical reply', agentId: 'agent-local-test', conversationId: 'conv-runtime-1' };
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
