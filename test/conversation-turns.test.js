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
