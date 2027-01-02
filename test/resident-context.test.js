import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHouseResidentContext } from '../src/context/resident-context.js';
import { createHouseTemporalContext } from '../src/context/temporal-context.js';

function makeStorage(overrides = {}) {
  const resident = {
    id: 'resident-a',
    name: 'Resident A',
    system_prompt: 'Be thoughtful.',
    state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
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
    getConversationMessage: id => messages.find(message => message.id === id) || null,
    listConversations: () => [
      conversation,
      { id: 'conversation-prior', resident_id: 'resident-a', summary: 'Earlier decision about preserving history.' },
    ],
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
    listAgencyActivity: () => [],
    listWorkCheckpoints: () => [],
    listResidentMemoryTags: (id, memoryId) => {
      const records = overrides.listMemories ? overrides.listMemories(id, { limit: 1000, offset: 0 }) : [];
      return records.find(memory => memory?.id === memoryId)?.tags || [];
    },
    listResidentMemoryLinks: (id, memoryId) => overrides.listResidentMemoryLinks?.(id, memoryId) || [],
    getMemoryForResident: (memoryId, id) => {
      const records = overrides.listMemories ? overrides.listMemories(id, { limit: 1000, offset: 0 }) : [];
      return records.find(memory => memory?.id === memoryId && memory.resident_id === id) || null;
    },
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

test('House context includes conversation and resident-owned work context without injecting memories', () => {
  const context = buildHouseResidentContext({
    storage: makeStorage(),
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(context.version, 1);
  assert.match(context.social_confidentiality_policy, /Doctor-patient disclosures.*confidential/);
  assert.match(context.social_confidentiality_policy, /not legal doctor-patient privilege/);
  assert.equal(context.resident.system_prompt, 'Be thoughtful.');
  assert.equal(context.resident.model, 'ollama/qwen3-coder-next:latest');
  assert.equal(context.resident.model_source, 'state.configuration.model');
  assert.equal(context.conversation.summary, 'A private conversation summary.');
  assert.deepEqual(context.conversation_history.map(message => [message.role, message.content]), [
    ['user', 'Earlier question'],
    ['assistant', 'Earlier answer'],
  ]);
  assert.deepEqual(context.goals.map(goal => goal.title), ['Learn']);
  assert.deepEqual(context.tasks.map(task => task.title), ['Build context']);
  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes('Current user message'), false);
  assert.equal(serialized.includes('Tool output'), false);
  assert.equal(serialized.includes('Internal system note'), false);
  assert.equal(serialized.includes('Other resident'), false);
  assert.equal(serialized.includes('Duplicated transcript'), false);
  assert.equal(serialized.includes('Prefers direct answers'), false);
  assert.equal(serialized.includes('Current project note'), false);
  assert.deepEqual(context.memories.ambient, []);
  assert.deepEqual(context.memories.relevant, []);
  assert.equal(Object.hasOwn(context, 'recent_experiences'), false);
  assert.equal(serialized.includes('Finished goal'), false);
  assert.equal(serialized.includes('Completed task'), false);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(Object.isFrozen(context.conversation_history), true);
});

test('resident context keeps House now separate from thread start and normalizes UTC timestamps', () => {
  const storage = makeStorage({
    getConversation: () => ({ id: 'conversation-a', resident_id: 'resident-a', summary: 'Thread began December 8.', created_at: '2026-12-08 02:41:08' }),
    listConversationMessages: () => [
      { id: 'm1', conversation_id: 'conversation-a', role: 'user', content: 'Christmas is coming.', created_at: '2026-12-20 04:04:00' },
    ],
  });
  const temporalContext = createHouseTemporalContext({ now: new Date('2026-12-20T21:00:00.000Z'), timeZone: 'America/New_York' });
  const context = buildHouseResidentContext({ storage, residentId: 'resident-a', conversationId: 'conversation-a', currentMessageId: 'current', temporalContext });
  assert.equal(context.temporal_context.local_date, '2026-12-20');
  assert.equal(context.temporal_context.current_month_status, 'in_progress');
  assert.equal(context.conversation.started_at, '2026-12-08T02:41:08Z');
  assert.equal(context.conversation_history[0].created_at, '2026-12-20T04:04:00Z');
  assert.notEqual(context.conversation.started_at, context.temporal_context.timestamp_utc);
});

test('resident context excludes messages submitted after the exact current turn', () => {
  const messages = [
    { id: 'first-user', conversation_id: 'conversation-a', role: 'user', content: 'First request' },
    { id: 'first-assistant', conversation_id: 'conversation-a', role: 'assistant', content: 'First response' },
    { id: 'second-user', conversation_id: 'conversation-a', role: 'user', content: 'Second request' },
  ];
  const storage = makeStorage({
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
  });

  const firstTurn = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'first-user',
  });
  assert.deepEqual(firstTurn.conversation_history.map(message => message.content), []);

  const secondTurn = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'second-user',
  });
  assert.deepEqual(secondTurn.conversation_history.map(message => message.content), [
    'First request', 'First response',
  ]);
  assert.equal(JSON.stringify(firstTurn).includes('Second request'), false);
});

test('ordinary House conversations do not inherit unrelated work context or semantic snapshots', () => {
  let checkpointReads = 0;
  let snapshotReads = 0;
  const storage = makeStorage({
    getApplicableResidentSnapshot: () => {
      snapshotReads += 1;
      return {
        id: 'stale-work-snapshot',
        matched_scope: 'conversation_id',
        payload: { objective: 'Investigate the provider uncertainty ledger and watchdog.' },
      };
    },
    getResidentAutonomySettings: () => ({
      lifecycle: {
        intentions: [{
          id: 'intention-active', title: 'An unrelated active intention',
          description: 'This belongs to another lifecycle task.',
          next_action: 'Continue unrelated work.', status: 'active',
        }],
      },
    }),
    listWorkCheckpoints: () => {
      checkpointReads += 1;
      return [{
        id: 'checkpoint-completed', resident_id: 'resident-a', status: 'completed',
        intent: 'A completed work run that must not reappear.',
        next_action: null,
      }];
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });

  assert.deepEqual(context.active_intentions, []);
  assert.deepEqual(context.recent_checkpoints, []);
  assert.equal(context.continuity_snapshot, null);
  assert.equal(snapshotReads, 0, 'ordinary chat must not request a conversation-scoped snapshot');
  assert.equal(checkpointReads, 0);
  assert.equal(JSON.stringify(context).includes('unrelated active intention'), false);
  assert.equal(JSON.stringify(context).includes('completed work run'), false);
  assert.equal(JSON.stringify(context).includes('provider uncertainty ledger'), false);
});

test('lifecycle continuation receives only its explicitly linked checkpoint and intention', () => {
  const storage = makeStorage({
    getResidentAutonomySettings: () => ({
      lifecycle: {
        intentions: [
          { id: 'intention-current', title: 'Current intention', status: 'active' },
          { id: 'intention-other', title: 'Unrelated intention', status: 'active' },
        ],
      },
    }),
    listWorkCheckpoints: (id, options = {}) => {
      assert.equal(id, 'resident-a');
      assert.equal(options.limit, 1000);
      return [
        {
          id: 'checkpoint-current', resident_id: 'resident-a',
          work_item_id: 'continuation-current', status: 'interrupted',
          intent: 'Recover this exact continuation.',
          next_action: 'Resume the interrupted task.',
          findings: ['The exact recovery evidence.'],
          owner_message: 'PRIVATE OWNER TRANSCRIPT MUST NOT BE COPIED',
        },
        {
          id: 'checkpoint-unrelated', resident_id: 'resident-a',
          work_item_id: 'another-item', status: 'completed',
          intent: 'Unrelated completed work.',
        },
        {
          id: 'checkpoint-foreign', resident_id: 'resident-b',
          work_item_id: 'continuation-current', status: 'interrupted',
          intent: 'Foreign resident data.',
        },
      ];
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: 'continuation-current', type: 'continuation',
      payload: { intention_id: 'intention-current' },
    },
  });

  assert.deepEqual(context.active_intentions.map(item => item.id), ['intention-current']);
  assert.deepEqual(context.recent_checkpoints.map(item => item.id), ['checkpoint-current']);
  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes('Unrelated intention'), false);
  assert.equal(serialized.includes('Unrelated completed work'), false);
  assert.equal(serialized.includes('Foreign resident data'), false);
  assert.equal(serialized.includes('PRIVATE OWNER TRANSCRIPT'), false);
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
  }), /not an accepted conversation participant/);
});

test('soft character budget preserves complete recent messages within a modest overrun', () => {
  const messages = [
    { id: 'old-user', conversation_id: 'conversation-a', role: 'user', content: 'The next older message should remain complete.' },
    { id: 'recent-user', conversation_id: 'conversation-a', role: 'user', content: 'recent!!' },
    { id: 'recent-assistant', conversation_id: 'conversation-a', role: 'assistant', content: 'newest!!' },
    { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Current turn' },
  ];
  const storage = makeStorage({
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(
        options.offset || 0,
        (options.offset || 0) + (options.limit || 50),
      );
    },
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
    limits: {
      history_messages: 4,
      history_message_chars: 100,
      history_message_soft_overrun_chars: 0,
      history_total_chars: 16,
      history_soft_overrun_chars: 64,
    },
  });
  assert.deepEqual(context.conversation_history.map(message => message.content), [
    'The next older message should remain complete.',
    'recent!!',
    'newest!!',
  ]);
  assert.equal(context.experience_handoff, null,
    'a complete message may carry the window modestly beyond its nominal character budget');
});

test('default running context stays small and points to the nearest older experience', () => {
  const messages = Array.from({ length: 15 }, (_, index) => ({
    id: 'message-' + String(index).padStart(2, '0'),
    conversation_id: 'conversation-a',
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: 'Recent exchange ' + index,
  }));
  messages.push({
    id: 'current', conversation_id: 'conversation-a', role: 'user',
    content: 'Continue from the latest exchange.',
  });
  const storage = makeStorage({
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(context.conversation_history.length, 12);
  assert.equal(context.conversation_history[0].content, 'Recent exchange 3');
  assert.equal(context.conversation_history.at(-1).content, 'Recent exchange 14');
  assert.equal(context.experience_handoff.experience_id, 'message:message-02');
  assert.equal(context.experience_handoff.reason, 'history_window_boundary');
});

test('soft cutoff trims an oversized boundary message at a sentence or whole-word boundary', () => {
  const oversized = 'The earlier explanation is complete. The remaining detail would exceed the context window.';
  const messages = [
    { id: 'oversized-older', conversation_id: 'conversation-a', role: 'assistant', content: oversized },
    { id: 'recent-user', conversation_id: 'conversation-a', role: 'user', content: 'Recent exchange.' },
    { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Continue this.' },
  ];
  const storage = makeStorage({
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    limits: {
      history_messages: 4,
      history_message_chars: 24,
      history_message_soft_overrun_chars: 0,
      history_total_chars: 20,
      history_soft_overrun_chars: 24,
    },
  });
  assert.equal(context.conversation_history.length, 2);
  const excerpt = context.conversation_history[0];
  assert.equal(excerpt.id, 'oversized-older');
  assert.equal(excerpt.content, 'The earlier explanation');
  assert.equal(excerpt.excerpted, true);
  assert.ok(oversized.startsWith(excerpt.content));
  assert.equal(excerpt.content.endsWith(' '), false);
  assert.equal(context.experience_handoff.experience_id, 'message:oversized-older');
  assert.equal(context.experience_handoff.reason, 'message_truncated');
});

test('oversized history excerpts preserve both the beginning and the ending', () => {
  const longMessage = 'BEGIN: a useful opening decision. ' +
    'middle details are intentionally lengthy and repetitive. '.repeat(30) +
    'END: still open.';
  const messages = [
    { id: 'long-assistant', conversation_id: 'conversation-a', role: 'assistant', content: longMessage },
    { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Continue.' },
  ];
  const storage = makeStorage({
    countConversationMessages: () => 1,
    listConversationMessages: () => [messages[0]],
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    limits: {
      history_messages: 2,
      history_message_chars: 128,
      history_message_soft_overrun_chars: 0,
      history_total_chars: 128,
      history_soft_overrun_chars: 0,
    },
  });
  const excerpt = context.conversation_history[0];
  assert.equal(excerpt.excerpted, true);
  assert.ok(excerpt.content.startsWith('BEGIN: a useful opening decision.'));
  assert.ok(excerpt.content.includes('middle of message omitted'));
  assert.ok(excerpt.content.endsWith('END: still open.'));
  assert.ok(excerpt.content.length <= 128);
  assert.equal(context.experience_handoff.experience_id, 'message:long-assistant');
});

test('House context enforces history and content-size limits', () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    id: `message-${index}`,
    conversation_id: 'conversation-a',
    role: index % 2 ? 'assistant' : 'user',
    content: 'x'.repeat(15) + ' ' + 'y'.repeat(85),
  }));
  const storage = makeStorage({
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(
        options.offset || 0,
        (options.offset || 0) + (options.limit || 50),
      );
    },
    listMemories: () => [],
    listGoals: () => [],
    listTasks: () => [],
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'message-7',
    limits: {
      history_messages: 3,
      history_message_chars: 20,
      history_message_soft_overrun_chars: 0,
      history_total_chars: 60,
      history_soft_overrun_chars: 0,
    },
  });
  assert.equal(context.conversation_history.length, 1,
    'an oversized boundary message is represented once as a natural-boundary excerpt');
  assert.equal(context.conversation_history[0].content, 'x'.repeat(15));
  assert.equal(context.conversation_history[0].excerpted, true);
  assert.equal(context.experience_handoff.reason, 'message_truncated');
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

test('autonomous work context includes the complete owner exchange and active intentions', () => {
  const base = makeStorage();
  const messages = [
    { id: 'owner-message', conversation_id: 'conversation-a', role: 'user', content: 'Can you investigate this?' },
    { id: 'assistant-message', conversation_id: 'conversation-a', role: 'assistant', content: 'I will investigate the underlying issue.' },
  ];
  const storage = {
    ...base,
    getConversationTurn: id => id === 'owner-turn'
      ? { id, resident_id: 'resident-a', conversation_id: 'conversation-a',
          user_message_id: 'owner-message', assistant_message_id: 'assistant-message' }
      : null,
    getConversationMessage: id => messages.find(message => message.id === id) || null,
    getResidentAutonomySettings: () => ({
      lifecycle: {
        intentions: [{
          id: 'intention-1', title: 'Investigate the underlying issue',
          description: 'Follow the open question.', next_action: 'Check the relevant evidence.',
          status: 'active', created_at: '2026-12-11T00:00:00.000Z',
        }],
      },
    }),
  };
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: 'continuation-1', type: 'continuation',
      payload: { turn_id: 'owner-turn', conversation_id: 'conversation-a' },
    },
  });
  assert.equal(context.lifecycle_work.owner_interaction.user_message, 'Can you investigate this?');
  assert.equal(context.lifecycle_work.owner_interaction.assistant_response,
    'I will investigate the underlying issue.');
  assert.deepEqual(context.active_intentions, []);
});

test('autonomous context resolves a resident-owned owner exchange and durable intentions', () => {
  const base = makeStorage();
  const sourceMessages = [
    { id: 'owner-source', conversation_id: 'conversation-a', role: 'user',
      content: 'Please investigate this image.', created_at: '2026-12-29T16:00:00.000Z',
      metadata: { sender: { kind: 'owner', id: 'house-owner', display_name: 'House owner' } } },
    { id: 'assistant-source', conversation_id: 'conversation-a', role: 'assistant',
      content: 'I will inspect it and report back.', created_at: '2026-12-29T16:01:00.000Z' },
  ];
  const storage = {
    ...base,
    getConversationTurn: id => id === 'turn-source'
      ? { id, resident_id: 'resident-a', conversation_id: 'conversation-a',
          user_message_id: 'owner-source', assistant_message_id: 'assistant-source' }
      : null,
    getConversationMessage: id => sourceMessages.find(item => item.id === id) || null,
    getResidentAutonomySettings: () => ({
      lifecycle: { intentions: [{
        id: 'intent-source', title: 'Investigate the image',
        description: 'Inspect the image from the owner exchange.',
        next_action: 'Verify visual evidence.',
        status: 'active', created_at: '2026-12-11T00:00:00.000Z',
      }] },
    }),
  };
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: { id: 'continuation-source', type: 'continuation',
      created_at: '2026-12-29T16:02:00.000Z',
      updated_at: '2026-12-29T16:03:00.000Z',
      payload: { turn_id: 'turn-source' } },
  });
  assert.equal(context.lifecycle_work.owner_interaction.user_message, 'Please investigate this image.');
  assert.equal(context.lifecycle_work.owner_interaction.user_message_created_at, '2026-12-29T16:00:00.000Z');
  assert.deepEqual(context.lifecycle_work.owner_interaction.source_speaker, {
    kind: 'owner', id: 'house-owner', display_name: 'House owner', verified: true,
  });
  assert.equal(context.lifecycle_work.owner_interaction.assistant_response, 'I will inspect it and report back.');
  assert.equal(context.lifecycle_work.owner_interaction.assistant_response_created_at, '2026-12-29T16:01:00.000Z');
  assert.equal(context.lifecycle_work.created_at, '2026-12-29T16:02:00.000Z');
  assert.equal(context.lifecycle_work.updated_at, '2026-12-29T16:03:00.000Z');
  assert.equal(context.lifecycle_work.owner_interaction.has_images, false);
  assert.deepEqual(context.active_intentions, []);
});


test('House work-run context isolates its own objective, intention, and checkpoints', () => {
  const base = makeStorage();
  const workRunId = 'work-run-123';
  const checkpoints = [
    {
      id: 'checkpoint-run-current',
      resident_id: 'resident-a',
      work_run_id: workRunId,
      status: 'in_progress',
      intent: 'Continue the approved five-hour investigation.',
      work_item_id: 'work-item-run-2',
      completed_steps: ['Mapped the failing execution boundary.'],
      findings: ['The provider request timeout is not the whole run deadline.'],
      unresolved_questions: ['Which recovery conditions are safe?'],
      next_action: 'Inspect the durable run state machine.',
      updated_at: '2026-12-12T12:00:00.000Z',
    },
    {
      id: 'checkpoint-other-run',
      resident_id: 'resident-a',
      work_run_id: 'work-run-other',
      status: 'in_progress',
      intent: 'An unrelated work run must not enter this context.',
      findings: ['Private unrelated run detail.'],
      next_action: 'Do unrelated work.',
    },
    {
      id: 'checkpoint-other-resident',
      resident_id: 'resident-b',
      work_run_id: workRunId,
      status: 'in_progress',
      intent: 'Other resident data must not enter this context.',
    },
  ];
  const storage = {
    ...base,
    getWorkRun: id => id === workRunId ? {
      id,
      resident_id: 'resident-a',
      title: 'Understand long-running execution',
      objective: 'Trace the execution path, add safe recovery, and validate the result.',
      status: 'running',
      deadline_at: '2026-12-12T17:00:00.000Z',
      max_duration_ms: 5 * 60 * 60 * 1000,
      slice_timeout_ms: 10 * 60 * 1000,
      completed_slices: 2,
      next_action: 'Inspect the recovery policy.',
      last_turn_id: 'slice-turn-2',
      last_checkpoint_id: 'checkpoint-run-current',
    } : null,
    listWorkCheckpoints: (id, options = {}) => {
      assert.equal(id, 'resident-a');
      assert.equal(options.limit, 100);
      return checkpoints;
    },
    getResidentAutonomySettings: () => ({
      lifecycle: {
        intentions: [
          {
            id: 'intention-run-current',
            title: 'Continue the approved work run',
            description: 'Maintain continuity across bounded slices.',
            next_action: 'Inspect the recovery policy.',
            status: 'active',
            source_context: { work_run_id: workRunId },
          },
          {
            id: 'intention-other-run',
            title: 'Unrelated active project',
            description: 'Must not leak into the current work run.',
            next_action: 'Work on another project.',
            status: 'active',
            source_context: { work_run_id: 'work-run-other' },
          },
          {
            id: 'intention-no-run',
            title: 'General resident intention',
            description: 'Not part of this long-running objective.',
            next_action: 'Consider unrelated work.',
            status: 'active',
            source_context: {},
          },
        ],
      },
    }),
  };
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: `${workRunId}:slice:3`,
      type: 'work_run',
      source_id: workRunId,
      payload: {
        work_run_id: workRunId,
        objective: 'Trace the execution path, add safe recovery, and validate the result.',
        next_action: 'Inspect the recovery policy.',
      },
    },
  });

  assert.equal(context.work_run.id, workRunId);
  assert.equal(context.work_run.completed_slices, 2);
  assert.equal(context.work_run.slice_timeout_ms, 600000);
  assert.equal(context.work_run.next_action, 'Inspect the recovery policy.');
  assert.deepEqual(context.active_intentions.map(item => item.id), ['intention-run-current']);
  assert.deepEqual(context.recent_checkpoints.map(item => item.id), ['checkpoint-run-current']);
  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes('Private unrelated run detail.'), false);
  assert.equal(serialized.includes('Unrelated active project'), false);
  assert.equal(serialized.includes('General resident intention'), false);
  assert.equal(serialized.includes('Other resident data'), false);
});

test('private context surfaces only a uniquely title-matched Reader position', () => {
  let progressReads = 0;
  const storage = makeStorage({
    getConversation: () => ({
      id: 'conversation-a', resident_id: 'resident-a', kind: 'private',
      room_id: null, summary: 'A private reading thread.',
    }),
    getConversationParticipants: () => [{
      participant_kind: 'resident', participant_id: 'resident-a', status: 'accepted',
    }],
    getConversationMessage: id => id === 'current' ? {
      id: 'current', conversation_id: 'conversation-a', role: 'user',
      content: 'Can we continue Quiet Orbit?',
    } : null,
    listConversationMessages: () => [{
      id: 'prior-reading', conversation_id: 'conversation-a', role: 'assistant',
      content: 'We were reading Quiet Orbit together.',
    }],
    countConversationMessages: () => 1,
    isResidentCapabilityEnabled: (id, capability) => {
      assert.equal(id, 'resident-a');
      assert.equal(capability, 'house_library_reader');
      return true;
    },
    getLibrarySource: () => ({ root_path: '/private/library/root' }),
    findLibraryItemsByTitleTerms: (rootPath, options) => {
      assert.equal(rootPath, '/private/library/root');
      assert.ok(options.terms.includes('quiet'));
      assert.ok(options.terms.includes('orbit'));
      return [{ id: 'book-quiet-orbit', title: 'Quiet Orbit', creator: 'A. Reader', format: 'epub' }];
    },
    getLibraryReadingProgress: (residentId, itemId, rootPath) => {
      progressReads += 1;
      assert.equal(residentId, 'resident-a');
      assert.equal(itemId, 'book-quiet-orbit');
      assert.equal(rootPath, '/private/library/root');
      return {
        item_id: 'book-quiet-orbit', title: 'Quiet Orbit', creator: 'A. Reader',
        format: 'epub', position: 2400, status: 'reached_end',
        updated_at: '2027-01-02T12:00:00Z', source_changed: false,
      };
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(progressReads, 1);
  assert.deepEqual(context.library_reading_continuity, {
    item_id: 'book-quiet-orbit',
    title: 'Quiet Orbit',
    creator: 'A. Reader',
    format: 'epub',
    status: 'reached_end',
    position: 2400,
    source_changed: false,
    updated_at: '2027-01-02T12:00:00Z',
  });
  assert.equal(JSON.stringify(context).includes('/private/library/root'), false);

  let sharedProgressReads = 0;
  const sharedStorage = makeStorage({
    getConversation: () => ({
      id: 'conversation-a', resident_id: 'resident-a', kind: 'commons',
      room_id: 'commons-room',
    }),
    getConversationParticipants: () => [],
    isResidentCapabilityEnabled: () => true,
    getLibrarySource: () => ({ root_path: '/private/library/root' }),
    findLibraryItemsByTitleTerms: () => [],
    getLibraryReadingProgress: () => {
      sharedProgressReads += 1;
      return null;
    },
  });
  const sharedContext = buildHouseResidentContext({
    storage: sharedStorage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(sharedProgressReads, 0, 'shared rooms must not query or receive private Reader state');
  assert.equal(sharedContext.library_reading_continuity, null);

  let unrelatedProgressReads = 0;
  const unrelatedStorage = makeStorage({
    getConversation: () => ({
      id: 'conversation-a', resident_id: 'resident-a', kind: 'private', room_id: null,
    }),
    getConversationParticipants: () => [{
      participant_kind: 'resident', participant_id: 'resident-a', status: 'accepted',
    }],
    getConversationMessage: id => id === 'current' ? {
      id: 'current', conversation_id: 'conversation-a', role: 'user',
      content: 'What is the local weather this afternoon?',
    } : null,
    listConversationMessages: () => [{
      id: 'prior-reading', conversation_id: 'conversation-a', role: 'assistant',
      content: 'We were reading Quiet Orbit together.',
    }],
    countConversationMessages: () => 1,
    isResidentCapabilityEnabled: () => true,
    getLibrarySource: () => ({ root_path: '/private/library/root' }),
    findLibraryItemsByTitleTerms: (_rootPath, options) => {
      assert.equal(options.terms.includes('quiet'), false);
      assert.equal(options.terms.includes('orbit'), false);
      return [];
    },
    getLibraryReadingProgress: () => {
      unrelatedProgressReads += 1;
      return null;
    },
  });
  const unrelatedContext = buildHouseResidentContext({
    storage: unrelatedStorage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(unrelatedProgressReads, 0,
    'a full new query should not inherit a book mentioned only in older turns');
  assert.equal(unrelatedContext.library_reading_continuity, null);

  let revokedCatalogReads = 0;
  const revokedStorage = makeStorage({
    getConversation: () => ({
      id: 'conversation-a', resident_id: 'resident-a', kind: 'private', room_id: null,
    }),
    getConversationParticipants: () => [{
      participant_kind: 'resident', participant_id: 'resident-a', status: 'accepted',
    }],
    getConversationMessage: id => id === 'current' ? {
      id: 'current', conversation_id: 'conversation-a', role: 'user',
      content: 'Can we continue Quiet Orbit?',
    } : null,
    listConversationMessages: () => [],
    countConversationMessages: () => 0,
    isResidentCapabilityEnabled: () => false,
    getLibrarySource: () => ({ root_path: '/private/library/root' }),
    findLibraryItemsByTitleTerms: () => {
      revokedCatalogReads += 1;
      return [];
    },
  });
  const revokedContext = buildHouseResidentContext({
    storage: revokedStorage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(revokedCatalogReads, 0,
    'revoked Reader access must prevent automatic catalog and progress lookup');
  assert.equal(revokedContext.library_reading_continuity, null);
});

test('House work-run context never exposes a run owned by another resident', () => {
  const storage = makeStorage({
    getWorkRun: id => id === 'foreign-run' ? {
      id,
      resident_id: 'resident-b',
      title: 'Foreign private objective',
      objective: 'This must never enter resident-a context.',
    } : null,
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: 'foreign-run:slice:1',
      type: 'work_run',
      source_id: 'foreign-run',
      payload: { work_run_id: 'foreign-run' },
    },
  });
  assert.equal(context.work_run, null);
  assert.equal(JSON.stringify(context).includes('Foreign private objective'), false);
});


test('House context emits a content-free assembly diagnostic summary when diagnostics are enabled', async () => {
  const { houseDebug } = await import('../src/diagnostics/debug-logger.js');
  const originalEnabled = houseDebug.enabled;
  const originalInfo = console.info;
  const records = [];
  console.info = line => records.push(line);
  houseDebug.setEnabled(true);
  try {
    buildHouseResidentContext({
      storage: makeStorage(),
      residentId: 'resident-a',
      conversationId: 'conversation-a',
      currentMessageId: 'current',
      turnId: 'turn-context-diagnostic',
    });
  } finally {
    houseDebug.setEnabled(originalEnabled);
    console.info = originalInfo;
  }
  assert.equal(records.length, 1);
  const record = JSON.parse(records[0].replace(/^\[House debug\] /, ''));
  assert.equal(record.category, 'context');
  assert.equal(record.event, 'context.assembled');
  assert.equal(record.trace_id, 'turn-context-diagnostic');
  assert.equal(record.turn_id, 'turn-context-diagnostic');
  assert.equal(record.resident_id, 'resident-a');
  assert.equal(record.conversation_id, 'conversation-a');
  assert.equal(record.history.included_messages, 2);
  assert.equal(record.goals.included, 1);
  assert.equal(record.tasks.included, 1);
  assert.equal(record.checkpoints.queried, false);
  assert.equal(record.measurement.unit, 'characters');
  assert.ok(record.measurement.total_characters > 0);
  assert.ok(record.measurement.components.conversation_history > 0);
  assert.equal(JSON.stringify(record.measurement).includes('Earlier question'), false);
  assert.equal(record.history.included_characters, 30);
  const context = buildHouseResidentContext({
    storage: makeStorage(), residentId: 'resident-a',
    conversationId: 'conversation-a', currentMessageId: 'current',
  });
  assert.equal(context.measurement.unit, 'characters');
  assert.ok(context.measurement.total_characters > 0);
  assert.ok(context.measurement.components.conversation_history > 0);
  assert.equal(JSON.stringify(context.measurement).includes('Earlier question'), false);
  assert.equal(JSON.stringify(record).includes('Earlier question'), false);
  assert.equal(JSON.stringify(record).includes('Private conversation summary'), false);
});


test('autonomy context excludes prior House cycle prompts and paired replies from active history', () => {
  const base = makeStorage();
  const messages = [
    { id: 'old-cycle-prompt', conversation_id: 'conversation-a', role: 'user',
      content: 'STALE DIRECTIVE: resume yesterday unrelated investigation.',
      metadata: { source: 'house-resident-work-cycle', work_item_type: 'work_run' } },
    { id: 'old-cycle-reply', conversation_id: 'conversation-a', role: 'assistant',
      content: 'I will keep investigating that old task.',
      metadata: { source: 'house_runtime', reply_to_message_id: 'old-cycle-prompt' } },
    { id: 'legacy-cycle-prompt', conversation_id: 'conversation-a', role: 'user',
      content: 'LEGACY DIRECTIVE: wait for the owner.',
      metadata: { source: 'house-agency-cycle' } },
    { id: 'legacy-cycle-reply', conversation_id: 'conversation-a', role: 'assistant',
      content: 'I will wait.',
      metadata: { source: 'house_runtime', reply_to_message_id: 'legacy-cycle-prompt' } },
    { id: 'ordinary-user', conversation_id: 'conversation-a', role: 'user', content: 'A relevant past owner question.' },
    { id: 'ordinary-assistant', conversation_id: 'conversation-a', role: 'assistant', content: 'A relevant past answer.' },
    { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Current user message' },
  ];
  const storage = {
    ...base,
    countConversationMessages: () => messages.length,
    listConversationMessages: (_id, options = {}) => messages.slice(
      options.offset || 0, (options.offset || 0) + (options.limit || 50),
    ),
  };
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: { id: 'self-directed-now', type: 'self_directed', payload: {} },
  });
  const history = context.conversation_history.map(item => item.content).join('\n');
  assert.match(history, /A relevant past owner question/);
  assert.match(history, /A relevant past answer/);
  assert.doesNotMatch(history, /STALE DIRECTIVE|old task|LEGACY DIRECTIVE|I will wait/);
});

test('self-directed cycles receive a bounded snapshot of all current active intentions', () => {
  const intentions = Array.from({ length: 15 }, (_, index) => ({
    id: `intention-${index + 1}`,
    title: `Current intention ${index + 1}`,
    description: 'A current resident-selected objective.',
    next_action: `Next step ${index + 1}`,
    status: 'active',
  }));
  const storage = makeStorage({
    getResidentAutonomySettings: () => ({ lifecycle: { intentions } }),
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: { id: 'self-directed-review', type: 'self_directed', payload: {} },
  });
  assert.equal(context.active_intentions.length, 12);
  assert.equal(context.active_intentions_truncated, true);
  assert.equal(context.included.active_intentions_truncated, true);
  assert.deepEqual(context.active_intentions.map(item => item.id),
    intentions.slice(-12).map(item => item.id));
});

test('ordinary conversations still do not receive unrelated active intentions', () => {
  const storage = makeStorage({
    getResidentAutonomySettings: () => ({ lifecycle: { intentions: [
      { id: 'unrelated', title: 'Unrelated', status: 'active' },
    ] } }),
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.deepEqual(context.active_intentions, []);
  assert.equal(context.active_intentions_truncated, false);
});



test('resident context preserves verified current and historical human speaker identities and chronology', () => {
  const messages = [
    { id: 'human-old', conversation_id: 'conversation-a', role: 'user', content: 'Twinkle asked about colors.',
      created_at: '2026-12-14 12:00:00', metadata: { sender: { kind: 'user', id: 'user-twinkle', display_name: 'Twinkle' } } },
    { id: 'resident-old', conversation_id: 'conversation-a', role: 'assistant', content: 'I remember that exchange.',
      created_at: '2026-12-14 12:00:03' },
  ];
  const current = { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Can you continue?',
    created_at: '2026-12-15 13:00:00',
    metadata: { sender: { kind: 'owner', id: 'house-owner', display_name: 'House owner' } } };
  const storage = makeStorage({
    countConversationMessages: () => messages.length + 1,
    listConversationMessages: (_id, options = {}) => [...messages, current].slice(
      options.offset || 0, (options.offset || 0) + (options.limit || 50),
    ),
    getConversationMessage: id => id === current.id ? current : null,
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a', currentMessageId: 'current',
  });
  assert.deepEqual(context.current_speaker, {
    kind: 'owner', id: 'house-owner', display_name: 'House owner', verified: true,
  });
  assert.deepEqual(context.conversation_history[0].sender, {
    kind: 'user', id: 'user-twinkle', display_name: 'Twinkle', verified: true,
  });
  assert.equal(context.conversation_history[0].created_at, '2026-12-14T12:00:00Z');
  assert.deepEqual(context.conversation_focus.scoring_weights, {
    recency: 40, key_subjects: 30, intent: 20, category: 10,
  });
  assert.deepEqual(context.conversation_focus.thread_states,
    ['current', 'related', 'dormant', 'resumed', 'waiting', 'historical']);
});

test('resident context ignores forged or malformed sender metadata', () => {
  const current = { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'Hi',
    metadata: { sender: { kind: 'owner', id: 42, display_name: 'Pretend owner' } } };
  const context = buildHouseResidentContext({
    storage: makeStorage({ getConversationMessage: () => current }),
    residentId: 'resident-a', conversationId: 'conversation-a', currentMessageId: 'current',
  });
  assert.equal(context.current_speaker, null);
});


test('an accepted secondary resident receives its own private context and the shared chat transcript', () => {
  const primaryResident = {
    id: 'resident-a',
    name: 'Resident A',
    system_prompt: 'PRIMARY PRIVATE SYSTEM PROMPT',
    state: { configuration: { model: 'ollama/qwen3:4b' } },
  };
  const secondaryResident = {
    id: 'resident-b',
    name: 'Resident B',
    system_prompt: 'SECONDARY PRIVATE SYSTEM PROMPT',
    state: { configuration: { model: 'ollama/gemma3:4b' } },
  };
  const storage = makeStorage({
    getResident: id => id === primaryResident.id ? primaryResident
      : id === secondaryResident.id ? secondaryResident : null,
    getConversation: id => id === 'conversation-a'
      ? { id, resident_id: primaryResident.id, summary: 'Shared group summary.' }
      : null,
    isConversationParticipant: (conversationId, kind, participantId) =>
      conversationId === 'conversation-a' && kind === 'resident' && participantId === secondaryResident.id,
    listGoals: () => [
      { resident_id: 'resident-b', status: 'active', title: 'B private goal', description: 'Only B should see this.' },
      { resident_id: 'resident-a', status: 'active', title: 'A private goal', description: 'Only A should see this.' },
    ],
    listTasks: () => [
      { resident_id: 'resident-b', status: 'in_progress', title: 'B private task', description: 'Only B should see this.' },
      { resident_id: 'resident-a', status: 'pending', title: 'A private task', description: 'Only A should see this.' },
    ],
    listMemories: () => [
      { resident_id: 'resident-a', content: 'A PRIVATE MEMORY SENTINEL' },
      { resident_id: 'resident-b', content: 'B PRIVATE MEMORY SENTINEL' },
    ],
  });

  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-b',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });

  assert.equal(context.resident.id, 'resident-b');
  assert.equal(context.resident.system_prompt, 'SECONDARY PRIVATE SYSTEM PROMPT');
  assert.equal(context.resident.model, 'ollama/gemma3:4b');
  assert.equal(context.conversation.summary, 'Shared group summary.');
  assert.deepEqual(context.goals.map(goal => goal.title), ['B private goal']);
  assert.deepEqual(context.tasks.map(task => task.title), ['B private task']);

  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes('PRIMARY PRIVATE SYSTEM PROMPT'), false);
  assert.equal(serialized.includes('A private goal'), false);
  assert.equal(serialized.includes('A private task'), false);
  assert.equal(serialized.includes('PRIVATE MEMORY SENTINEL'), false);
  assert.deepEqual(context.memories.ambient, []);
  assert.deepEqual(context.memories.relevant, []);
});

test('a secondary resident cannot assemble context without accepted conversation membership', () => {
  const storage = makeStorage({
    getResident: id => id === 'resident-a' ? {
      id: 'resident-a', name: 'Resident A', system_prompt: 'Be thoughtful.',
      state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
    } : id === 'resident-b' ? {
      id: 'resident-b', name: 'Resident B', system_prompt: 'Resident B private prompt.',
      state: { configuration: { model: 'ollama/gemma3:4b' } },
    } : null,
    getConversation: () => ({
      id: 'conversation-a',
      resident_id: 'resident-a',
      summary: 'Shared group summary.',
    }),
    isConversationParticipant: () => false,
  });

  assert.throws(() => buildHouseResidentContext({
    storage,
    residentId: 'resident-b',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  }), /not an accepted conversation participant/);
});

test('a secondary resident cannot enter an autonomy conversation even with a membership row', () => {
  const storage = makeStorage({
    getResident: id => id === 'resident-a' ? {
      id: 'resident-a', name: 'Resident A', system_prompt: 'Be thoughtful.',
      state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
    } : id === 'resident-b' ? {
      id: 'resident-b', name: 'Resident B', system_prompt: 'Resident B private prompt.',
      state: { configuration: { model: 'ollama/gemma3:4b' } },
    } : null,
    getConversation: () => ({
      id: 'conversation-a',
      resident_id: 'resident-a',
      kind: 'autonomy',
    }),
    isConversationParticipant: () => true,
  });

  assert.throws(() => buildHouseResidentContext({
    storage,
    residentId: 'resident-b',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  }), /not an accepted conversation participant/);
});

test('verified Doctor participants are visibly identified without exposing their private records', () => {
  const storage = makeStorage({
    getConversationMessage: id => id === 'current' ? {
      id,
      conversation_id: 'conversation-a',
      role: 'user',
      metadata: { sender: { kind: 'resident', id: 'resident-doctor' } },
    } : null,
    getResident: id => id === 'resident-a'
      ? { id, name: 'Resident A', system_prompt: 'Be thoughtful.', state: {} }
      : id === 'resident-doctor' ? { id, name: 'Dr Example' } : null,
    isConversationParticipant: (conversationId, kind, id) =>
      conversationId === 'conversation-a' && kind === 'resident' && id === 'resident-doctor',
    isResidentCapabilityEnabled: (id, capability) =>
      id === 'resident-doctor' && capability === 'house_doctor',
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(context.current_speaker.role_label, 'Doctor');
  assert.match(context.current_speaker.display_name, /Dr Example.*Doctor/);
  assert.equal(JSON.stringify(context).includes('Private prompt for Dr Example'), false);
});


test('resident context keeps the human speaker clock separate from the authoritative House clock', () => {
  const houseClock = { timestamp_utc: '2026-12-20T21:00:00.000Z', time_zone: 'America/New_York', local_date: '2026-12-20', local_time: '16:00:00' };
  const humanClock = { timestamp_utc: '2026-12-20T21:00:00.000Z', time_zone: 'Europe/London', local_date: '2026-12-20', local_time: '21:00:00' };
  const context = buildHouseResidentContext({
    storage: makeStorage(),
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
    temporalContext: houseClock,
    humanTemporalContext: humanClock,
  });
  assert.equal(context.temporal_context.time_zone, 'America/New_York');
  assert.equal(context.human_temporal_context.time_zone, 'Europe/London');
  assert.equal(context.human_temporal_context.timestamp_utc, context.temporal_context.timestamp_utc);
  assert.equal(context.measurement.components.human_temporal_context > 0, true);
});


test('resident context injects only a snapshot matched to the exact active work run', () => {
  const scopes = [];
  const storage = makeStorage({
    getResidentAutonomySettings: () => ({ lifecycle: { intentions: [] } }),
    getWorkRun: id => id === 'run-current' || id === 'run-other'
      ? {
          id, resident_id: 'resident-a', title: 'A bounded work run',
          objective: 'Finish the exact objective.', status: 'running',
        }
      : null,
    getApplicableResidentSnapshot: (residentId, scope) => {
      scopes.push(scope);
      if (residentId === 'resident-a' && scope.work_run_id === 'run-current') {
        return {
          id: 'snapshot-current',
          trigger_type: 'work_slice_complete',
          created_at: '2026-12-20T20:00:00.000Z',
          matched_scope: 'work_run_id',
          payload: {
            objective: 'Finish the exact objective.',
            progress: 'The first implementation slice is complete.',
            milestones: ['Storage is durable.'],
            findings: ['Context must remain scoped.'],
            decisions: ['Use the exact work-run reference.'],
            approach: 'Continue with integration tests.',
            unresolved_questions: ['Confirm restart recovery.'],
            blockers: [],
            next_action: 'Finish the test suite.',
          },
        };
      }
      return null;
    },
  });
  const current = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: 'work-item-current', type: 'work_run',
      payload: { work_run_id: 'run-current' },
    },
  });
  assert.equal(current.continuity_snapshot.snapshot_id, 'snapshot-current');
  assert.equal(current.continuity_snapshot.scope, 'work_run_id');
  assert.equal(current.continuity_snapshot.next_action, 'Finish the test suite.');
  assert.equal(current.included.continuity_snapshot, true);
  assert.ok(current.measurement.components.continuity_snapshot > 0);

  const unrelated = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: 'work-item-other', type: 'work_run',
      payload: { work_run_id: 'run-other' },
    },
  });
  assert.equal(unrelated.continuity_snapshot, null);
  assert.equal(unrelated.included.continuity_snapshot, false);
  assert.equal(scopes[0].work_run_id, 'run-current');
  assert.equal(scopes[1].work_run_id, 'run-other');
});


test('resident context includes only the active role charters assigned to that resident', () => {
  const storage = makeStorage({
    listRoles: () => [
      {
        id: 'role-steward',
        slug: 'house-steward',
        name: 'House Steward',
        description: 'Operational care of House.',
        charter: 'Review House health, preserve continuity, and follow through on safe maintenance.',
        status: 'active',
        current_assignment: { resident_id: 'resident-a' },
      },
      {
        id: 'role-doctor',
        slug: 'house-doctor',
        name: 'House Doctor',
        charter: 'Provide confidential specialist advice.',
        status: 'active',
        current_assignment: { resident_id: 'resident-b' },
      },
      {
        id: 'role-retired',
        slug: 'archived-role',
        name: 'Retired role',
        charter: 'This role is retired.',
        status: 'retired',
        current_assignment: { resident_id: 'resident-a' },
      },
      {
        id: 'role-unassigned',
        slug: 'unassigned-role',
        name: 'Unassigned role',
        charter: 'This role has no holder.',
        status: 'active',
        current_assignment: null,
      },
    ],
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.deepEqual(context.roles.map(role => role.id), ['role-steward']);
  assert.equal(context.roles[0].charter,
    'Review House health, preserve continuity, and follow through on safe maintenance.');
  assert.equal(context.roles_truncated, false);
  assert.equal(context.roles.some(role => role.id === 'role-doctor'), false);
  assert.equal(context.roles.some(role => role.id === 'role-retired'), false);
  assert.equal(Object.isFrozen(context.roles), true);
});

test('resident context bounds assigned role charters and reports truncation', () => {
  const storage = makeStorage({
    listRoles: () => Array.from({ length: 8 }, (_, index) => ({
      id: `role-${index}`,
      slug: `role-${index}`,
      name: `Role ${index}`,
      charter: 'A'.repeat(2500),
      status: 'active',
      current_assignment: { resident_id: 'resident-a' },
    })),
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
    limits: { roles: 3, role_charter_chars: 300 },
  });
  assert.equal(context.roles.length, 3);
  assert.equal(context.roles_truncated, true);
  assert.ok(context.roles.every(role => role.charter.length <= 300));
});


test('ordinary resident context primes tagged identity and topic memories with provenance', () => {
  const records = [
    { id: 'memory-identity', resident_id: 'resident-a', type: 'fact',
      content: 'Durable identity and continuity preferences for this resident.',
      status: 'active', revision: 3, tags: ['resident-identity'],
      metadata: { source_experience_ids: ['message:identity-origin'], source: 'resident-authored' },
      created_at: '2026-12-01T10:00:00.000Z' },
    { id: 'memory-topic', resident_id: 'resident-a', type: 'working_note',
      content: 'Memory provenance should preserve source experience IDs and append-only revision history.',
      status: 'active', revision: 2, tags: ['house-tools'],
      metadata: { source_experience_ids: ['message:prior-exchange'], source: 'house-dreaming',
        dreaming_type: 'consolidation' },
      created_at: '2026-12-02T10:00:00.000Z' },
    { id: 'memory-related', resident_id: 'resident-a', type: 'fact',
      content: 'A corroborating observation remains preserved separately from the conclusion.',
      status: 'active', revision: 1, tags: [],
      metadata: { source_experience_ids: ['checkpoint:related-origin'] } },
    { id: 'memory-unrelated', resident_id: 'resident-a', type: 'fact',
      content: 'Gardening notes about tomatoes and compost.', status: 'active', revision: 1, tags: [] },
    { id: 'memory-disputed', resident_id: 'resident-a', type: 'fact',
      content: 'Memory provenance and revision history are not current facts.',
      status: 'disputed', revision: 4, tags: [] },
    { id: 'memory-other', resident_id: 'resident-b', type: 'fact',
      content: 'Memory provenance source experience IDs belonging to another resident.',
      status: 'active', revision: 1, tags: ['resident-identity'] },
    { id: 'memory-future', resident_id: 'resident-a', type: 'fact',
      content: 'Quasar nebula future-queued material should not influence this turn.',
      status: 'active', revision: 1, tags: [] },
  ];
  const messages = [
    { id: 'prior-user', conversation_id: 'conversation-a', role: 'user',
      content: 'How should memory provenance and revision history work?' },
    { id: 'prior-assistant', conversation_id: 'conversation-a', role: 'assistant',
      content: 'Preserve source experience IDs and append-only revisions.' },
    { id: 'current', conversation_id: 'conversation-a', role: 'user', content: 'continue' },
    { id: 'queued-later', conversation_id: 'conversation-a', role: 'user',
      content: 'Tell me about the quasar nebula.' },
  ];
  const storage = makeStorage({
    getConversationMessage: id => messages.find(message => message.id === id) || null,
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
    listMemories: () => records,
    listResidentMemoryTags: (id, memoryId) =>
      records.find(memory => memory.id === memoryId && memory.resident_id === id)?.tags || [],
    listResidentMemoryLinks: (id, memoryId) => memoryId === 'memory-topic'
      ? [{ id: 'link-topic-related', source_memory_id: 'memory-topic',
          target_memory_id: 'memory-related', relation: 'corroborates',
          evidence_ids: ['message:prior-exchange'], status: 'active',
          notes: 'Separate supporting evidence.' }]
      : [],
    getMemoryForResident: (memoryId, id) =>
      records.find(memory => memory.id === memoryId && memory.resident_id === id) || null,
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a', currentMessageId: 'current',
  });
  assert.deepEqual(context.memories.ambient.map(memory => memory.id), ['memory-identity']);
  assert.deepEqual(context.memories.relevant.map(memory => memory.id), ['memory-topic']);
  assert.deepEqual(context.memories.related.map(memory => memory.id), ['memory-related']);
  assert.deepEqual(context.memories.relevant[0].provenance.source_experience_ids, ['message:prior-exchange']);
  assert.equal(context.memories.relevant[0].provenance.source, 'house-dreaming');
  assert.equal(context.memories.related[0].relation, 'corroborates');
  assert.deepEqual(context.memories.relevant[0].relationships[0].evidence_ids, ['message:prior-exchange']);
  for (const id of ['memory-other','memory-disputed','memory-unrelated','memory-future']) {
    assert.equal(JSON.stringify(context.memories).includes(id), false, id + ' must not enter context');
  }
  assert.equal(context.measurement.components.memories, JSON.stringify(context.memories).length);
});

test('memory retrieval failure does not prevent ordinary resident context assembly', () => {
  const context = buildHouseResidentContext({
    storage: makeStorage({ listMemories: () => { throw new Error('temporary memory storage read failure'); } }),
    residentId: 'resident-a', conversationId: 'conversation-a', currentMessageId: 'current',
  });
  assert.equal(context.memories, null);
  assert.equal(context.included.memories, null);
  assert.equal(context.resident.id, 'resident-a');
});


test('terse work-run continuations use the exact active objective for memory recall', () => {
  const storage = makeStorage({
    listMemories: () => [{
      id: 'memory-temporal-work', resident_id: 'resident-a', type: 'working_note',
      content: 'Temporal provenance and message boundaries must retain their original timestamps.',
      status: 'active', revision: 1, tags: [],
      metadata: { source_experience_ids: ['checkpoint:temporal-work'] },
    }],
    listResidentMemoryTags: () => [],
    listResidentMemoryLinks: () => [],
    getWorkRun: id => id === 'work-run-current' ? {
      id, resident_id: 'resident-a', title: 'Temporal integrity',
      objective: 'Investigate temporal provenance and timestamp isolation.',
      next_action: 'Check message turn boundaries.',
      status: 'running',
    } : null,
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
    lifecycleWorkItem: {
      id: 'work-item-current', type: 'work_run',
      payload: { work_run_id: 'work-run-current' },
    },
  });
  assert.equal(context.work_run.id, 'work-run-current');
  assert.deepEqual(context.memories.relevant.map(memory => memory.id), ['memory-temporal-work']);
});



test('automatic memory context respects bounded Doctor and Steward work slices', () => {
  const restrictedTypes = [
    'doctor_page', 'doctor_action', 'doctor_consultation',
    'steward_doctor_response', 'steward_issue_review', 'steward_issue_decision',
  ];
  for (const type of restrictedTypes) {
    let memoryReads = 0;
    const context = buildHouseResidentContext({
      storage: makeStorage({
        listMemories: () => {
          memoryReads += 1;
          return [{ id: 'private-memory', resident_id: 'resident-a',
            type: 'fact', content: 'This work slice must not read memory.',
            status: 'active', tags: ['resident-identity'] }];
        },
      }),
      residentId: 'resident-a',
      conversationId: 'conversation-a',
      currentMessageId: 'current',
      lifecycleWorkItem: { id: 'work-item-restricted', type, payload: {} },
    });
    assert.equal(memoryReads, 0, type + ' must not read resident memories');
    assert.equal(context.memories, null, type + ' must not receive automatic memory context');
  }
});


test('resident context preserves a full interrupted response and identifies it as unfinished', () => {
  const partialResponse = 'This is the preserved visible response. '.repeat(180);
  const messages = [
    { id: 'original-prompt', conversation_id: 'conversation-a', role: 'user', content: 'Please investigate the original issue.' },
    {
      id: 'interrupted-response',
      conversation_id: 'conversation-a',
      role: 'assistant',
      content: partialResponse,
      metadata: {
        source: 'house_cooperative_yield',
        yielded_for_interjection: true,
        checkpoint: {
          completed_capabilities: [
            { name: 'house_workspace_read', call_id: 'read-1', status: 'succeeded' },
          ],
          tool_call_count: 1,
          inference_invocations: 2,
        },
      },
    },
    { id: 'current-interjection', conversation_id: 'conversation-a', role: 'user', content: 'Check one detail before you continue.' },
  ];
  const storage = makeStorage({
    getConversationMessage: id => messages.find(message => message.id === id) || null,
    countConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      return boundary >= 0 ? boundary : scoped.length;
    },
    listConversationMessages: (id, options = {}) => {
      const scoped = messages.filter(message => message.conversation_id === id);
      const boundary = options.before_message_id
        ? scoped.findIndex(message => message.id === options.before_message_id) : -1;
      const beforeCurrent = boundary >= 0 ? scoped.slice(0, boundary) : scoped;
      return beforeCurrent.slice(options.offset || 0, (options.offset || 0) + (options.limit || 50));
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current-interjection',
  });
  assert.deepEqual(context.conversation_history.map(message => message.id), [
    'original-prompt', 'interrupted-response',
  ]);
  assert.equal(context.conversation_history[1].content, partialResponse);
  assert.equal(context.conversation_history[1].excerpted, undefined);
  assert.deepEqual(context.conversation_history[1].interruption, {
    kind: 'human_interjection',
    state: 'unfinished',
    completed_capabilities: [
      { name: 'house_workspace_read', call_id: 'read-1', status: 'succeeded' },
    ],
    tool_call_count: 1,
    inference_invocations: 2,
  });
  assert.equal(context.experience_handoff, null);
});
