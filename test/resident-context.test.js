import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHouseResidentContext } from '../src/context/resident-context.js';

function makeStorage(overrides = {}) {
  const resident = {
    id: 'resident-a',
    name: 'Resident A',
    system_prompt: 'Be thoughtful.',
  };
  const conversation = {
    id: 'conversation-a',
    resident_id: 'resident-a',
    summary: 'A private conversation summary.',
  };
  const messages = [
    { id: 'm1', conversation_id: 'conversation-a', role: 'user', content: 'Earlier question' },
    { id: 'm2', conversation_id: 'conversation-a', role: 'assistant', content: 'Earlier answer' },
    { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Current user message' },
    { id: 'tool', conversation_id: 'conversation-a', role: 'tool', content: 'Tool output must not enter context' },
    { id: 'system', conversation_id: 'conversation-a', role: 'system', content: 'Internal system note' },
    { id: 'prior-message', conversation_id: 'conversation-prior', role: 'assistant', content: 'We previously decided to keep the original experience history.' },
  ];
  return {
    getResident: id => id === resident.id ? resident : null,
    getConversation: id => id === conversation.id ? conversation : null,
    listConversations: () => [
      conversation,
      { id: 'conversation-prior', resident_id: 'resident-a', summary: 'Earlier decision about preserving history.' },
    ],
    countConversationMessages: id => messages.filter(message => message.conversation_id === id).length,
    listConversationMessages: (id, options = {}) => messages
      .filter(message => message.conversation_id === id)
      .slice(options.offset || 0, (options.offset || 0) + (options.limit || 50)),
    listAgencyActivity: () => [],
    listWorkCheckpoints: () => [],
    listMemories: id => [
      { id: 'memory-a', resident_id: id, type: 'preference', content: 'Prefers direct answers.' },
      { id: 'memory-secret-other', resident_id: 'resident-b', type: 'fact', content: 'Other resident private fact.' },
      { id: 'memory-transcript', resident_id: id, type: 'conversation_entry', content: 'Duplicated transcript.' },
      { id: 'memory-note', resident_id: id, type: 'working_note', content: 'Current project note.' },
    ],
    listGoals: id => [
      { id: 'goal-a', resident_id: id, status: 'active', title: 'Learn', description: 'Study the topic', priority: 2 },
      { id: 'goal-other', resident_id: 'resident-b', status: 'active', title: 'Other private goal' },
      { id: 'goal-done', resident_id: id, status: 'completed', title: 'Finished goal' },
    ],
    listTasks: id => [
      { id: 'task-a', resident_id: id, status: 'in_progress', title: 'Build context', description: 'Implement scoped context', priority: 1 },
      { id: 'task-other', resident_id: 'resident-b', status: 'pending', title: 'Other private task' },
      { id: 'task-done', resident_id: id, status: 'completed', title: 'Completed task' },
    ],
    ...overrides,
  };
}

test('House context includes bounded prior conversation and resident-owned context only', () => {
  const context = buildHouseResidentContext({
    storage: makeStorage(),
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(context.version, 1);
  assert.equal(context.resident.system_prompt, 'Be thoughtful.');
  assert.equal(context.conversation.summary, 'A private conversation summary.');
  assert.deepEqual(context.conversation_history.map(message => [message.role, message.content]), [
    ['user', 'Earlier question'],
    ['assistant', 'Earlier answer'],
  ]);
  assert.deepEqual(context.memories.map(memory => memory.content), [
    'Prefers direct answers.',
    'Current project note.',
  ]);
  assert.deepEqual(context.goals.map(goal => goal.title), ['Learn']);
  assert.deepEqual(context.tasks.map(task => task.title), ['Build context']);
  assert.ok(context.recent_experiences.some(item => item.content.includes('original experience history')));
  assert.equal(context.recent_experiences.some(item => item.content.includes('Current user message')), false);
  assert.equal(context.included.recent_experiences, context.recent_experiences.length);
  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes('Current user message'), false);
  assert.equal(serialized.includes('Tool output'), false);
  assert.equal(serialized.includes('Internal system note'), false);
  assert.equal(serialized.includes('Other resident'), false);
  assert.equal(serialized.includes('Duplicated transcript'), false);
  assert.equal(serialized.includes('Finished goal'), false);
  assert.equal(serialized.includes('Completed task'), false);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(Object.isFrozen(context.conversation_history), true);
  assert.equal(Object.isFrozen(context.recent_experiences), true);
});

test('House context rejects a conversation belonging to another resident', () => {
  const storage = makeStorage({
    getConversation: () => ({ id: 'conversation-a', resident_id: 'resident-b' }),
  });
  assert.throws(() => buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  }), /not owned by this resident/);
});

test('House context enforces history and content-size limits', () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    id: `message-${index}`,
    conversation_id: 'conversation-a',
    role: index % 2 ? 'assistant' : 'user',
    content: 'x'.repeat(100),
  }));
  const storage = makeStorage({
    countConversationMessages: () => messages.length,
    listConversationMessages: (id, options = {}) => messages.slice(
      options.offset || 0,
      (options.offset || 0) + (options.limit || 50),
    ),
    listMemories: () => [],
    listGoals: () => [],
    listTasks: () => [],
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'message-7',
    limits: { history_messages: 3, history_message_chars: 20, history_total_chars: 60 },
  });
  assert.equal(context.conversation_history.length, 3);
  assert.equal(context.conversation_history.every(message => message.content.length <= 20), true);
  assert.ok(context.conversation_history.reduce((sum, message) => sum + message.content.length, 0) <= 60);
});

test('House context does not expose shared projects or other residents through broad storage access', () => {
  const storage = makeStorage({
    listProjects: () => [{ title: 'Shared project context', shared_context: { secret: 'not authorized here' } }],
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(Object.hasOwn(context, 'projects'), false);
  assert.equal(JSON.stringify(context).includes('Shared project context'), false);
});
