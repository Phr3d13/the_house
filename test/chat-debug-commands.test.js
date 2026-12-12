import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOwnerChatDebugCommand, OWNER_CHAT_DEBUG_HELP } from '../src/diagnostics/chat-commands.js';

test('owner chat debug commands are parsed without consuming ordinary messages', () => {
  assert.deepEqual(parseOwnerChatDebugCommand('/trace Explain the repeated work-run reference'), { type: 'trace', message: 'Explain the repeated work-run reference' });
  assert.deepEqual(parseOwnerChatDebugCommand('/trace last'), { type: 'trace_last' });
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
  assert.match(OWNER_CHAT_DEBUG_HELP, /owner-only/);
});
