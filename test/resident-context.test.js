import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHouseResidentContext } from '../src/context/resident-context.js';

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

test('House context includes conversation and resident-owned work context without injecting memories', () => {
  const context = buildHouseResidentContext({
    storage: makeStorage(),
    residentId: 'resident-a',
    conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(context.version, 1);
  assert.equal(context.resident.system_prompt, 'Be thoughtful.');
  assert.equal(context.resident.model, 'ollama/qwen3-coder-next:latest');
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
  assert.equal(Object.hasOwn(context, 'memories'), false);
  assert.equal(Object.hasOwn(context, 'recent_experiences'), false);
  assert.equal(serialized.includes('Finished goal'), false);
  assert.equal(serialized.includes('Completed task'), false);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(Object.isFrozen(context.conversation_history), true);
});

test('House context carries bounded resident-owned checkpoints across conversation types', () => {
  const checkpoints = [
    {
      id: 'checkpoint-current', resident_id: 'resident-a', status: 'in_progress',
      intent: 'Investigate the persistence boundary.',
      work_item_id: 'work-item-42', session_id: 'session-42',
      attempt_number: 2, checkpoint_version: 1, source_event_ids: ['event-1', 'event-2'],
      completed_steps: ['Mapped the write path.', 'Confirmed restart recovery.'],
      findings: ['Lifecycle settings are durable.', 'Conversation transcripts remain separate.'],
      unresolved_questions: ['Does the client need a status indicator?'],
      next_action: 'Trace the UI status consumer.',
      updated_at: '2026-12-11T12:00:00.000Z',
      // Raw conversation content is deliberately not part of checkpoint projection.
      owner_message: 'PRIVATE OWNER TRANSCRIPT MUST NOT BE COPIED',
    },
    {
      id: 'checkpoint-other', resident_id: 'resident-b', status: 'in_progress',
      intent: 'Other resident private work.',
    },
  ];
  const storage = makeStorage({
    listWorkCheckpoints: (id, options = {}) => {
      assert.equal(id, 'resident-a');
      assert.equal(options.limit, 5);
      return checkpoints;
    },
  });
  const context = buildHouseResidentContext({
    storage, residentId: 'resident-a', conversationId: 'conversation-a',
    currentMessageId: 'current',
  });
  assert.equal(context.recent_checkpoints.length, 1);
  assert.equal(context.recent_checkpoints[0].id, 'checkpoint-current');
  assert.equal(context.recent_checkpoints[0].intent, 'Investigate the persistence boundary.');
  assert.equal(context.recent_checkpoints[0].work_item_id, 'work-item-42');
  assert.equal(context.recent_checkpoints[0].session_id, 'session-42');
  assert.equal(context.recent_checkpoints[0].attempt_number, 2);
  assert.equal(context.recent_checkpoints[0].checkpoint_version, 1);
  assert.deepEqual(context.recent_checkpoints[0].source_event_ids, ['event-1', 'event-2']);
  assert.deepEqual(context.recent_checkpoints[0].completed_steps, [
    'Mapped the write path.', 'Confirmed restart recovery.',
  ]);
  assert.equal(context.recent_checkpoints[0].next_action, 'Trace the UI status consumer.');
  assert.equal(JSON.stringify(context).includes('PRIVATE OWNER TRANSCRIPT'), false);
  assert.equal(JSON.stringify(context).includes('Other resident private work'), false);
  assert.equal(Object.isFrozen(context.recent_checkpoints), true);
  assert.equal(Object.isFrozen(context.recent_checkpoints[0]), true);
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
  assert.equal(context.active_intentions[0].id, 'intention-1');
});

test('autonomous context resolves a resident-owned owner exchange and durable intentions', () => {
  const base = makeStorage();
  const sourceMessages = [
    { id: 'owner-source', conversation_id: 'conversation-a', role: 'user', content: 'Please investigate this image.' },
    { id: 'assistant-source', conversation_id: 'conversation-a', role: 'assistant', content: 'I will inspect it and report back.' },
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
      payload: { turn_id: 'turn-source' } },
  });
  assert.equal(context.lifecycle_work.owner_interaction.user_message, 'Please investigate this image.');
  assert.equal(context.lifecycle_work.owner_interaction.assistant_response, 'I will inspect it and report back.');
  assert.equal(context.lifecycle_work.owner_interaction.has_images, false);
  assert.equal(context.active_intentions[0].id, 'intent-source');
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
