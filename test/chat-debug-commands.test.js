import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOwnerChatDebugCommand, OWNER_CHAT_DEBUG_HELP } from '../src/diagnostics/chat-commands.js';

test('owner chat debug commands are parsed without consuming ordinary messages', () => {
  assert.deepEqual(parseOwnerChatDebugCommand('/trace Explain the repeated work-run reference'), { type: 'trace', message: 'Explain the repeated work-run reference' });
  assert.deepEqual(parseOwnerChatDebugCommand('/trace last'), { type: 'trace_last' });
  assert.deepEqual(parseOwnerChatDebugCommand('/trace export'), { type: 'trace_export' });
  assert.deepEqual(parseOwnerChatDebugCommand('/DEBUG CONTEXT'), { type: 'context' });
  assert.deepEqual(parseOwnerChatDebugCommand('/debug status'), { type: 'status' });
  assert.deepEqual(parseOwnerChatDebugCommand('/debug'), { type: 'help' });
  assert.deepEqual(parseOwnerChatDebugCommand('/trace'), { type: 'help' });
  assert.equal(parseOwnerChatDebugCommand('Please trace this'), null);
  assert.equal(parseOwnerChatDebugCommand('/tracing this'), null);
  assert.equal(parseOwnerChatDebugCommand(null), null);
});

test('debug command help explains interception and privacy boundary', () => {
  assert.match(OWNER_CHAT_DEBUG_HELP, /not added to resident conversation history or memory/);
  assert.match(OWNER_CHAT_DEBUG_HELP, /\/trace export/);
  assert.match(OWNER_CHAT_DEBUG_HELP, /owner-only/);
});


test('owner chat debug commands are intercepted before conversation persistence', async () => {
  const { HouseAPI } = await import('../src/api/v1.js');
  let persisted = false;
  const storage = {
    getConversation(id) {
      return id === 'conversation-a' ? { id, resident_id: 'resident-a' } : null;
    },
    getResident(id) {
      return id === 'resident-a' ? { id, name: 'Test Resident', status: 'active' } : null;
    },
    isConversationParticipant(conversationId, participantKind, participantId) {
      return conversationId === 'conversation-a' &&
        participantKind === 'resident' && participantId === 'resident-a';
    },
    createConversationTurn() {
      persisted = true;
      throw new Error('debug commands must not create a conversation turn');
    },
  };
  const api = new HouseAPI(storage);
  const result = await api.addConversationMessage('conversation-a', {
    role: 'user', content: '/debug help',
  });
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'debug');
  assert.equal(result.data.debug_command, 'help');
  assert.equal(result.data.assistant_message.metadata.ephemeral, true);
  assert.match(result.data.assistant_message.content, /\/trace <message>/);
  assert.equal(persisted, false);
});
