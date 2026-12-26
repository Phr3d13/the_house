import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { ToolRegistry } from '../src/tool/registry.js';
import { ResidentSpaces } from '../src/spaces/resident-spaces.js';

function parseSDKToolResult(result) {
  assert.ok(result && Array.isArray(result.content), 'SDK tools must return AgentToolResult.content');
  const text = result.content.filter(part => part.type === 'text').map(part => part.text || '').join('\n');
  return JSON.parse(text);
}

const residentStorage = {
  getResident: (id) => id ? { id } : null,
  isResidentCapabilityEnabled: () => true,
  addAgencyActivity: () => {},
};

test('House exposes only reviewed capabilities and bounded proposal tools to resident sessions', () => {
  const executor = new ToolExecutor({ storage: residentStorage });
  const tools = executor.getSDKTools('resident-alpha');

  assert.deepEqual(tools.map((tool) => tool.name), [
    'house_datetime', 'house_system_info', 'house_request_model_residency', 'house_request_model_handoff', 'house_return_to_assigned_model', 'house_system_resources', 'house_model_inventory', 'house_model_store_triage', 'house_process_snapshot',
    'house_workspace_list', 'house_workspace_read', 'house_workspace_read_image', 'house_workspace_search', 'house_list_recent_changes', 'house_workspace_write', 'house_workspace_write_markdown', 'house_list_capabilities', 'house_list_goals',
    'house_create_goal', 'house_list_tasks', 'house_create_task', 'house_update_task',
    'house_list_checkpoints', 'house_create_checkpoint', 'house_update_checkpoint', 'house_manage_intention', 'house_manage_interrupted_work', 'house_manage_desire', 'house_rest', 'house_start_work_run', 'house_list_work_runs',
    'house_inspect_work_run',
    'house_manage_work_run', 'house_list_tool_history', 'house_read_tool_call', 'house_record_tool_learning', 'house_doctor', 'house_library_reader', 'house_list_recovery_operations', 'house_inspect_recovery_operation', 'house_resolve_recovery_operation', 'house_resolve_provider_outcome', 'house_web_search', 'house_web_read', 'house_knowyourmeme', 'house_list_memories', 'house_search_memories', 'house_search_experiences', 'house_list_autonomy_sessions', 'house_read_autonomy_session', 'house_list_dreaming_sessions', 'house_read_dreaming_session', 'house_update_memory', 'house_dispute_memory', 'house_archive_memory', 'house_delete_memory', 'house_restore_memory', 'house_read_memory_history', 'house_retract_memory_link', 'house_link_memories', 'house_list_memory_links', 'house_manage_memory_tags', 'house_save_memory',
    'house_save_scratch', 'house_list_scratch', 'house_search_scratch', 'house_update_scratch', 'house_delete_scratch',
    'house_create_document', 'house_list_documents', 'house_read_document', 'house_search_documents',
    'house_update_document', 'house_delete_document', 'house_item_history', 'house_restore_item_version', 'house_publish_to_house_space', 'house_propose_color_palette', 'house_social_profile', 'house_social_contacts', 'house_room_conversations', 'house_resident_room', 'house_social_messages', 'house_resident_collaboration', 'house_propose_tool',
  ]);
  assert.ok(tools.every((tool) => typeof tool.execute === 'function'));
  assert.ok(tools.every((tool) => tool.parameters.type === 'object'));
  const palette = tools.find(tool => tool.name === 'house_propose_color_palette');
  assert.match(palette.description, /DARK or LIGHT overall appearance/);
  assert.match(palette.description, /dark mode does not mean every color should be dark/i);
  assert.match(palette.description, /brightness relationships first/i);
  for (const field of [
    'primary', 'accent', 'background', 'surface', 'text', 'muted',
    'user_message', 'assistant_message', 'border', 'link',
  ]) {
    assert.equal(typeof palette.parameters.properties[field].description, 'string',
      `palette field ${field} has model-facing guidance`);
  }
  const handoff = tools.find(tool => tool.name === 'house_request_model_handoff');
  assert.deepEqual(handoff.parameters.not, {
    required: ['model', 'required_capabilities'],
  }, 'handoff schema must reject requests that specify both selection modes');
});

test('resident space capabilities keep private notes isolated and publish explicit copies', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'house-space-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spaces = new ResidentSpaces({ dataDir: root });
  const executor = new ToolExecutor({ storage: residentStorage, spaces });
  const tools = new Map(executor.getSDKTools('resident-alpha').map(tool => [tool.name, tool]));
  const invoke = async (name, args) => parseSDKToolResult(await tools.get(name).execute(`call-${name}`, args));

  const persistent = await invoke('house_save_scratch', {
    title: 'A thought to revisit', content: 'This idea may become a document.',
  });
  assert.equal(persistent.success, true);
  assert.equal(persistent.data.git_versioned, true);
  const revised = await invoke('house_update_scratch', { item_id: persistent.data.id, content: 'This idea may become a document after revision.' });
  assert.equal(revised.success, true);
  assert.equal(revised.data.revision, 2);
  const sharedScratch = await invoke('house_publish_to_house_space', { item_id: persistent.data.id });
  assert.equal(sharedScratch.success, true);
  assert.equal(sharedScratch.data.kind, 'scratch');

  const disposable = await invoke('house_save_scratch', {
    title: 'Temporary thought', content: 'Useful only briefly.', disposable: true, ttl_hours: 3,
  });
  assert.equal(disposable.success, true);
  assert.equal(disposable.data.git_versioned, false);

  const document = await invoke('house_create_document', {
    title: 'Research collection', content: 'A private research artifact.',
  });
  assert.equal(document.success, true);
  assert.equal(document.data.scope, 'personal');
  assert.equal(document.data.git_versioned, true);

  const published = await invoke('house_publish_to_house_space', { item_id: document.data.id });
  assert.equal(published.success, true);
  assert.equal(published.data.scope, 'house');
  assert.equal(published.data.source.item_id, document.data.id);
  const history = await invoke('house_item_history', { scope: 'house', item_id: published.data.id });
  assert.equal(history.success, true);
  assert.equal(history.data.git_versioned, true);
  assert.equal(history.data.history.length, 1);

  const earlierContent = document.data.content;
  await invoke('house_update_document', {
    item_id: document.data.id,
    title: 'Research collection revised',
    content: 'A revised private research artifact.',
  });
  const personalHistory = await invoke('house_item_history', {
    item_id: document.data.id,
  });
  assert.equal(personalHistory.success, true);
  assert.equal(personalHistory.data.history.length, 2);
  const restored = await invoke('house_restore_item_version', {
    item_id: document.data.id,
    commit_sha: personalHistory.data.history[1].commit,
  });
  assert.equal(restored.success, true, restored.error);
  assert.equal(restored.data.content, earlierContent);
  assert.equal(restored.data.revision, 3);
  const afterRestore = await invoke('house_item_history', { item_id: document.data.id });
  assert.equal(afterRestore.data.history.length, 3);

  const shared = await invoke('house_read_document', { scope: 'house', item_id: published.data.id });
  assert.equal(shared.success, true);
  assert.equal(shared.data.content, document.data.content);

  const listed = await invoke('house_list_scratch', {});
  assert.equal(listed.success, true);
  assert.equal(listed.data.length, 2);
});

test('native runtime schemas mirror only the resident capabilities House enables', async () => {
  const executor = new ToolExecutor({ storage: residentStorage });
  const definitions = executor.getNativeToolDefinitions('resident-alpha', [
    'house_datetime', 'house_system_info', 'house_create_goal',
  ]);
  assert.deepEqual(definitions.map(tool => tool.function.name), [
    'house_datetime', 'house_system_info', 'house_create_goal',
  ]);
  assert.ok(definitions.every(tool => tool.type === 'function'));
  assert.ok(definitions.every(tool => tool.function.parameters.type === 'object'));

  const systemInfo = await executor.executeResidentCapability(
    'resident-alpha', 'house_system_info', {}, createResidentPrincipal('resident-alpha'),
  );
  assert.equal(systemInfo.success, true);
  assert.equal(systemInfo.data.platform, process.platform);
});

test('House tools return the AgentToolResult envelope required by the Letta SDK', async () => {
  const executor = new ToolExecutor({
    storage: {
      ...residentStorage,
      createGoal: (input) => ({ id: 'goal-created', ...input }),
    },
  });
  const tools = executor.getSDKTools('resident-alpha');
  const dateResult = await tools.find(tool => tool.name === 'house_datetime').execute('sdk-date', {});
  assert.equal(Array.isArray(dateResult.content), true);
  assert.equal(dateResult.content[0].type, 'text');
  assert.equal(parseSDKToolResult(dateResult).success, true);
  assert.equal(dateResult.isError, undefined);

  const invalid = await tools.find(tool => tool.name === 'house_create_goal').execute(
    'sdk-invalid-goal', { title: 'Invalid priority', priority: 99 },
  );
  assert.equal(invalid.isError, true);
  assert.match(parseSDKToolResult(invalid).error, /Priority must be an integer/);
});

test('resident SDK tool calls execute through the House executor', async () => {
  const executor = new ToolExecutor({ storage: residentStorage });
  const [dateTool, infoTool] = executor.getSDKTools('resident-alpha');

  const dateResult = parseSDKToolResult(await dateTool.execute(
    'call-date', {}, undefined, undefined,
    { agentId: 'runtime-agent-a', conversationId: 'conversation-a' },
  ));
  assert.equal(dateResult.success, true);
  assert.match(dateResult.data.timestamp_utc, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(dateResult.data.time_zone, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  assert.match(dateResult.data.local_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(dateResult.data.current_month_status, 'in_progress');

  const infoResult = parseSDKToolResult(await infoTool.execute(
    'call-info', {}, undefined, undefined,
    { agentId: 'runtime-agent-a', conversationId: 'conversation-a' },
  ));
  assert.equal(infoResult.success, true);
  assert.equal(infoResult.data.platform, process.platform);
  assert.equal(executor.getStats().executedTools.length, 2);
});

test('registered metadata-only custom tools are not exposed as executable SDK tools', () => {
  const registry = {
    getTool: () => ({ id: 'tool-example', enabled: true }),
    getAllTools: () => [{ id: 'tool-example', name: 'example', enabled: true }],
    canResidentUseTool: () => true,
  };
  const executor = new ToolExecutor({ toolRegistry: registry, storage: residentStorage });
  const names = executor.getSDKTools('resident-alpha').map((tool) => tool.name);

  assert.ok(names.includes('house_create_goal'));
  assert.ok(names.includes('house_create_task'));
  assert.ok(names.includes('house_list_capabilities'));
  assert.equal(names.includes('tool-example'), false);
  assert.equal(executor.getTool('tool-example'), null);
  assert.equal(executor.getAvailableTools('resident-alpha').some((tool) => tool.id === 'tool-example'), false);
});

test('resident capabilities enforce House ownership across resident boundaries', async () => {
  const goals = new Map([
    ['goal-owned-by-beta', { id: 'goal-owned-by-beta', resident_id: 'resident-beta' }],
  ]);
  const tasks = new Map([
    ['task-owned-by-beta', { id: 'task-owned-by-beta', resident_id: 'resident-beta', status: 'pending' }],
  ]);
  const storage = {
    getResident: (id) => ['resident-alpha', 'resident-beta'].includes(id) ? { id } : null,
    isResidentCapabilityEnabled: () => true,
    getGoal: (id) => goals.get(id) || null,
    getTask: (id) => tasks.get(id) || null,
    addAgencyActivity: () => {},
    createTask: (input) => ({ id: 'created-task', ...input }),
    updateTask: (id, updates) => ({ ...tasks.get(id), ...updates }),
  };
  const executor = new ToolExecutor({ storage });
  const tools = executor.getSDKTools('resident-alpha');
  const createTask = tools.find((tool) => tool.name === 'house_create_task');
  const updateTask = tools.find((tool) => tool.name === 'house_update_task');

  const crossResidentGoal = parseSDKToolResult(await createTask.execute('call-1', {
    title: 'Should not attach', goal_id: 'goal-owned-by-beta',
  }));
  assert.equal(crossResidentGoal.success, false);
  assert.match(crossResidentGoal.error, /Goal not found for this resident/);

  const crossResidentTask = parseSDKToolResult(await updateTask.execute('call-2', {
    task_id: 'task-owned-by-beta', status: 'completed',
  }));
  assert.equal(crossResidentTask.success, false);
  assert.match(crossResidentTask.error, /Task not found for this resident/);
});

test('agency planning tools enforce the one-mutation budget and cannot complete tasks', async () => {
  let created = 0;
  const storage = {
    getResident: (id) => id === 'resident-alpha' ? { id } : null,
    isResidentCapabilityEnabled: () => true,
    addAgencyActivity: () => {},
    createGoal: (input) => ({ id: 'goal-created', ...input }),
  };
  const executor = new ToolExecutor({ storage });
  const tools = executor.getSDKTools('resident-alpha', { agencyCycle: true, maxMutations: 1 });
  const createGoal = tools.find((tool) => tool.name === 'house_create_goal');
  const updateTask = tools.find((tool) => tool.name === 'house_update_task');

  const first = parseSDKToolResult(await createGoal.execute('call-1', { title: 'One bounded goal' }));
  created += Number(first.success);
  const second = parseSDKToolResult(await createGoal.execute('call-2', { title: 'A second goal' }));

  assert.equal(first.success, true);
  assert.equal(second.success, false);
  assert.match(second.error, /action limit/);
  assert.equal(created, 1);

  const completion = parseSDKToolResult(await updateTask.execute('call-3', {
    task_id: 'task-alpha', status: 'completed',
  }));
  assert.equal(completion.success, false);
  assert.match(completion.error, /action limit/);
});

test('SDK tool cancellation is honored before House state changes', async () => {
  let created = 0;
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id }),
      isResidentCapabilityEnabled: () => true,
      addAgencyActivity: () => {},
      createGoal: (input) => { created += 1; return input; },
    },
  });
  const createGoal = executor.getSDKTools('resident-alpha')
    .find((tool) => tool.name === 'house_create_goal');
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    createGoal.execute('call-cancelled', { title: 'Cancelled' }, controller.signal),
    /Tool execution cancelled/,
  );
  assert.equal(created, 0);
});


test('resident capability executor rejects missing or mismatched trusted principals', async () => {
  const storage = {
    getResident: (id) => ['resident-alpha', 'resident-beta'].includes(id) ? { id } : null,
    isResidentCapabilityEnabled: () => true,
    addAgencyActivity: () => {},
    listGoals: () => [],
  };
  const executor = new ToolExecutor({ storage });

  await assert.rejects(
    executor.executeResidentCapability('resident-alpha', 'house_list_goals', {}),
    /trusted principal/
  );
  await assert.rejects(
    executor.executeResidentCapability('resident-alpha', 'house_list_goals', {}, createResidentPrincipal('resident-beta')),
    /trusted principal/
  );
  const result = await executor.executeResidentCapability(
    'resident-alpha', 'house_list_goals', {}, createResidentPrincipal('resident-alpha')
  );
  assert.deepEqual(result, { success: true, data: [] });
});

test('untrusted principal-shaped objects cannot invoke resident capabilities', async () => {
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id }),
      isResidentCapabilityEnabled: () => true,
      addAgencyActivity: () => {},
    },
  });
  await assert.rejects(
    executor.executeResidentCapability(
      'resident-alpha',
      'house_create_goal',
      { title: 'forged' },
      { kind: 'resident', subjectId: 'resident-alpha' }
    ),
    /trusted principal/
  );
});


test('resident capabilities validate model-supplied values before storage writes', async () => {
  let writes = 0;
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id }),
      isResidentCapabilityEnabled: () => true,
      addAgencyActivity: () => {},
      createGoal: (input) => { writes += 1; return input; },
      createTask: (input) => { writes += 1; return input; },
      createWorkCheckpoint: (input) => { writes += 1; return input; },
    },
  });
  const tools = executor.getSDKTools('resident-alpha');
  const createGoal = tools.find(tool => tool.name === 'house_create_goal');
  const createTask = tools.find(tool => tool.name === 'house_create_task');
  const createCheckpoint = tools.find(tool => tool.name === 'house_create_checkpoint');

  const badPriority = parseSDKToolResult(await createGoal.execute('bad-priority', {
    title: 'Invalid priority', priority: 99,
  }));
  assert.equal(badPriority.success, false);
  assert.match(badPriority.error, /Priority must be an integer/);

  const badTask = parseSDKToolResult(await createTask.execute('bad-task', {
    title: 'Invalid task', priority: 'urgent',
  }));
  assert.equal(badTask.success, false);
  assert.match(badTask.error, /Priority must be an integer/);

  const badCheckpoint = parseSDKToolResult(await createCheckpoint.execute('bad-checkpoint', {
    intent: 'Invalid checkpoint', completed_steps: 'not-an-array',
  }));
  assert.equal(badCheckpoint.success, false);
  assert.match(badCheckpoint.error, /completed_steps must be an array/);
  assert.equal(writes, 0);
});


test('deactivated residents cannot obtain or continue using House capability tools', async () => {
  let status = 'active';
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id, status }),
      isResidentCapabilityEnabled: () => true,
      addAgencyActivity: () => {},
      createGoal: (input) => input,
    },
  });

  const createGoal = executor.getSDKTools('resident-alpha')
    .find(tool => tool.name === 'house_create_goal');
  status = 'deactivated';

  await assert.rejects(
    createGoal.execute('after-deactivation', { title: 'Must not be created' }),
    /Resident is not active/,
  );
  assert.throws(
    () => executor.getSDKTools('resident-alpha'),
    /Resident is not active/,
  );
});


test('built-in tool lookup accepts the declared kebab-case tool IDs', () => {
  const executor = new ToolExecutor();
  assert.equal(executor.getTool('builtin-datetime'), executor.getTool('datetime'));
  assert.equal(executor.getTool('builtin-system-info'), executor.getTool('systemInfo'));
  assert.equal(executor.getTool('builtin-log'), executor.getTool('log'));
});


test('resident-bound built-in tool calls reject deactivated residents', async () => {
  let status = 'active';
  let activityWrites = 0;
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id, status }),
      isResidentCapabilityEnabled: () => true,
      addAgencyActivity: () => { activityWrites += 1; },
    },
  });

  const active = await executor.executeTool('builtin-datetime', {}, 'resident-alpha');
  assert.equal(active.success, true);
  assert.equal(activityWrites, 2);

  status = 'deactivated';
  const denied = await executor.executeTool('builtin-datetime', {}, 'resident-alpha');
  assert.equal(denied.success, false);
  assert.match(denied.error, /Resident is not active/);
  assert.equal(activityWrites, 2, 'denied invocation must not write activity records');
});


test('agency planning cycle charges its mutation budget for prohibited closure attempts', async () => {
  let goalWrites = 0;
  const storage = {
    getResident: (id) => ({ id }),
    isResidentCapabilityEnabled: () => true,
    addAgencyActivity: () => {},
    getTask: () => ({ id: 'task-alpha', resident_id: 'resident-alpha', status: 'pending' }),
    updateTask: () => { throw new Error('prohibited task mutation must not reach storage'); },
    createGoal: (input) => { goalWrites += 1; return input; },
  };
  const executor = new ToolExecutor({ storage });
  const tools = executor.getSDKTools('resident-alpha', { agencyCycle: true, maxMutations: 1 });
  const updateTask = tools.find(tool => tool.name === 'house_update_task');
  const createGoal = tools.find(tool => tool.name === 'house_create_goal');

  const prohibited = parseSDKToolResult(await updateTask.execute('close-attempt', {
    task_id: 'task-alpha', status: 'completed',
  }));
  assert.equal(prohibited.success, false);
  assert.match(prohibited.error, /cannot mark work completed/i);

  const laterMutation = parseSDKToolResult(await createGoal.execute('goal-attempt', {
    title: 'Must not be created',
  }));
  assert.equal(laterMutation.success, false);
  assert.match(laterMutation.error, /action limit/i);
  assert.equal(goalWrites, 0);
});


test('direct resident-bound builtin execution cannot bypass capability revocation', async () => {
  let enabled = true;
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_residentId, capability) => capability === 'house_datetime' && enabled,
      addAgencyActivity: () => {},
    },
  });
  assert.equal((await executor.executeTool('builtin-datetime', {}, 'resident-alpha')).success, true);
  enabled = false;
  const denied = await executor.executeTool('builtin-datetime', {}, 'resident-alpha');
  assert.equal(denied.success, false);
  assert.match(denied.error, /disabled or unavailable/);
});


test('resident-bound execution denies built-ins without an explicit House capability', async () => {
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: () => true,
      addAgencyActivity: () => {},
    },
  });

  const denied = await executor.executeTool('builtin-log', {
    message: 'This must not reach the host logger',
  }, 'resident-alpha');
  assert.equal(denied.success, false);
  assert.match(denied.error, /not exposed as a resident capability/);

  const available = executor.getAvailableTools('resident-alpha');
  assert.deepEqual(available.map(tool => tool.id), ['builtin-datetime', 'builtin-systemInfo']);
});

test('resident available-tool discovery reflects capability revocation', () => {
  const executor = new ToolExecutor({
    storage: {
      getResident: (id) => ({ id, status: 'active' }),
      isResidentCapabilityEnabled: (_residentId, capability) => capability === 'house_datetime',
    },
  });

  assert.deepEqual(
    executor.getAvailableTools('resident-alpha').map(tool => tool.id),
    ['builtin-datetime'],
  );
  assert.equal(executor.getAvailableTools().length, 3, 'owner-level discovery retains all built-ins');
});


test('builtin registry metadata does not advertise unmapped tools to residents', () => {
  const registry = new ToolRegistry();
  const tools = registry.getBuiltinTools();
  const log = tools.find(tool => tool.id === 'builtin-log');
  const datetime = tools.find(tool => tool.id === 'builtin-datetime');
  const systemInfo = tools.find(tool => tool.id === 'builtin-systemInfo');

  assert.deepEqual(log.allowedResidentIds, []);
  assert.equal(datetime.allowedResidentIds, null);
  assert.equal(systemInfo.allowedResidentIds, null);
});

test('new custom tool definitions default to no resident access and preserve explicit sharing', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'house-tool-registry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ToolRegistry();
  await registry.initialize(dataDir);

  const privateTool = await registry.createTool({
    name: 'private-helper',
    description: 'A metadata-only helper proposal.',
  });
  assert.deepEqual(privateTool.allowedResidentIds, []);
  assert.equal(registry.canResidentUseTool(privateTool.id, 'resident-alpha'), false);

  const reloadedRegistry = new ToolRegistry();
  await reloadedRegistry.initialize(dataDir);
  assert.deepEqual(reloadedRegistry.getTool(privateTool.id).allowedResidentIds, []);
  assert.equal(reloadedRegistry.canResidentUseTool(privateTool.id, 'resident-alpha'), false);

  const sharedTool = await registry.createTool({
    name: 'shared-helper',
    description: 'A metadata-only shared helper proposal.',
    allowedResidentIds: null,
  });
  assert.equal(registry.canResidentUseTool(sharedTool.id, 'resident-alpha'), true);
});

test('custom tool updates cannot change registry identity or creation timestamp', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'house-tool-registry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ToolRegistry();
  await registry.initialize(dataDir);
  const created = await registry.createTool({
    name: 'identity-check',
    description: 'A metadata-only identity check tool.',
  });

  const updated = await registry.updateTool(created.id, {
    id: 'tool-deadbeef',
    createdAt: '2000-01-01T00:00:00.000Z',
    description: 'An updated metadata-only identity check tool.',
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(registry.getTool(created.id).id, created.id);
  assert.equal(registry.getTool('tool-deadbeef'), null);

  const persisted = JSON.parse(await readFile(path.join(dataDir, 'tools', `${created.id}.json`), 'utf8'));
  assert.equal(persisted.id, created.id);
  assert.equal(persisted.createdAt, created.createdAt);
});

test('resident can submit a durable tool proposal but approval does not make it executable', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'house-tool-proposals-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ToolRegistry();
  await registry.initialize(dataDir);
  const activity = [];
  let proposalCapabilityEnabled = true;
  const executor = new ToolExecutor({
    toolRegistry: registry,
    storage: {
      getResident: (id) => id === 'resident-alpha' ? { id, status: 'active' } : null,
      isResidentCapabilityEnabled: (_id, capability) => capability === 'house_propose_tool' ? proposalCapabilityEnabled : true,
      addAgencyActivity: (entry) => activity.push(entry),
    },
  });
  const propose = executor.getSDKTools('resident-alpha')
    .find(tool => tool.name === 'house_propose_tool');

  const result = parseSDKToolResult(await propose.execute('proposal-call', {
    name: 'workspace_search',
    description: 'Search an explicitly approved House workspace.',
    rationale: 'I need a bounded way to find project documents.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  }));
  assert.equal(result.success, true);
  const proposal = result.data;
  assert.equal(proposal.proposedByResidentId, 'resident-alpha');
  assert.equal(proposal.status, 'pending');
  assert.equal(registry.getTool(proposal.id), null);
  assert.equal(executor.getTool(proposal.id), null);
  assert.equal(executor.getAvailableTools('resident-alpha').some(tool => tool.id === proposal.id), false);
  assert.ok(activity.some(entry => entry.activity_type === 'tool_invocation'));
  assert.ok(activity.some(entry => entry.activity_type === 'tool_result' && entry.status === 'succeeded'));

  proposalCapabilityEnabled = false;
  const revoked = parseSDKToolResult(await propose.execute('proposal-call-revoked', {
    name: 'another_tool',
    description: 'This proposal must be blocked after capability revocation.',
    rationale: 'Verify that owner revocation applies to proposal submission.',
  }));
  assert.equal(revoked.success, false);
  assert.match(revoked.error, /capability has been revoked/);
  assert.equal(registry.getToolProposals().length, 1);

  const reloaded = new ToolRegistry();
  await reloaded.initialize(dataDir);
  assert.equal(reloaded.getToolProposal(proposal.id).status, 'pending');
  const approved = await reloaded.reviewToolProposal(proposal.id, {
    decision: 'approved',
    reviewNote: 'Concept approved for a separate implementation review.',
    reviewerOwnerId: 'house-owner',
  });
  assert.equal(approved.status, 'approved');
  assert.equal(reloaded.getTool(proposal.id), null);

  await assert.rejects(
    reloaded.reviewToolProposal(proposal.id, { decision: 'rejected', reviewerOwnerId: 'house-owner' }),
    /Only pending tool proposals/,
  );
});

test('tool proposals reject oversized parameter schemas and invalid owner decisions', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'house-tool-proposals-invalid-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ToolRegistry();
  await registry.initialize(dataDir);

  await assert.rejects(
    registry.createToolProposal('resident-alpha', {
      name: 'oversized',
      description: 'A parameter schema that is far too large.',
      rationale: 'This should be rejected before persistence.',
      parameters: { type: 'object', properties: { payload: 'x'.repeat(33000) } },
    }),
    /exceeds 32 KB/,
  );
  await assert.rejects(
    registry.reviewToolProposal('proposal-deadbeef', { decision: 'install', reviewerOwnerId: 'house-owner' }),
    /must be approved or rejected/,
  );
  await assert.rejects(
    registry.createToolProposal('resident-alpha', {
      name: 'source_field_rejected',
      description: 'Executable source must never be accepted in proposal metadata.',
      rationale: 'The proposal API is metadata-only.',
      source: 'process.exit(1)',
    }),
    /Unrecognized key/,
  );
  await assert.rejects(
    registry.createToolProposal('resident-alpha', {
      name: 'non_json_value',
      description: 'Non-JSON parameter values must be rejected.',
      rationale: 'Only bounded JSON metadata is accepted.',
      parameters: { type: 'object', properties: { date: new Date() } },
    }),
    /bounded, finite JSON data/,
  );
  await assert.rejects(
    registry.createToolProposal('resident-alpha', {
      name: 'non_finite_value',
      description: 'Non-finite numbers must be rejected.',
      rationale: 'Only bounded JSON metadata is accepted.',
      parameters: { type: 'object', properties: { count: Infinity } },
    }),
    /bounded, finite JSON data/,
  );
  const cyclic = {};
  cyclic.self = cyclic;
  await assert.rejects(
    registry.createToolProposal('resident-alpha', {
      name: 'cyclic_value',
      description: 'Cyclic parameter values must be rejected.',
      rationale: 'Only bounded JSON metadata is accepted.',
      parameters: { type: 'object', properties: { cycle: cyclic } },
    }),
    /bounded, finite JSON data/,
  );
  assert.equal(registry.getToolProposals().length, 0);
});

test('proposal review requires an owner identity and serializes competing decisions', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'house-tool-proposal-review-lock-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ToolRegistry();
  await registry.initialize(dataDir);
  const proposal = await registry.createToolProposal('resident-alpha', {
    name: 'review_lock_test',
    description: 'A proposal used to test concurrent owner review.',
    rationale: 'Only one decision may be committed for a pending proposal.',
  });

  await assert.rejects(
    registry.reviewToolProposal(proposal.id, { decision: 'approved' }),
    /authenticated House owner identity/,
  );
  const outcomes = await Promise.allSettled([
    registry.reviewToolProposal(proposal.id, {
      decision: 'approved', reviewerOwnerId: 'house-owner-a',
    }),
    registry.reviewToolProposal(proposal.id, {
      decision: 'rejected', reviewerOwnerId: 'house-owner-b',
    }),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1);
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'tool-proposals', proposal.id + '.json'), 'utf8'));
  assert.equal(persisted.status, registry.getToolProposal(proposal.id).status);
  assert.ok(['house-owner-a', 'house-owner-b'].includes(persisted.reviewedByOwnerId));
});
