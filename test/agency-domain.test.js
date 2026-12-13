import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { ToolExecutor } from '../src/tool/executor.js';

test('House goals, tasks, projects and activity persist with resident ownership', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-agency-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'resident-a', name: 'A', system_prompt: 'A', state: {} });
  storage.createResident({ id: 'resident-b', name: 'B', system_prompt: 'B', state: {} });
  const api = new HouseAPI(storage);

  const goalResponse = api.createGoal('resident-a', {
    title: 'Build a useful skill', description: 'A persistent House goal', priority: 2,
  });
  assert.equal(goalResponse.success, true);
  const goal = goalResponse.data;
  assert.equal(goal.resident_id, 'resident-a');

  const taskResponse = api.createTask('resident-a', {
    title: 'Research the first step', goal_id: goal.id, next_action: 'Collect sources',
  });
  assert.equal(taskResponse.success, true);
  assert.deepEqual(taskResponse.data.provenance, {});
  assert.equal(taskResponse.data.goal_id, goal.id);

  assert.equal(api.updateGoal('resident-a', goal.id, { status: 'paused' }).data.status, 'paused');
  assert.equal(api.updateTask('resident-a', taskResponse.data.id, {
    status: 'in_progress', next_action: 'Compare two sources',
  }).data.status, 'in_progress');

  assert.equal(api.updateGoal('resident-b', goal.id, { status: 'completed' }).success, false);
  assert.equal(api.updateTask('resident-b', taskResponse.data.id, { status: 'completed' }).success, false);
  assert.equal(api.createTask('resident-b', {
    title: 'Cross resident reference', goal_id: goal.id,
  }).success, false);

  const checkpointResponse = api.createWorkCheckpoint('resident-a', {
    goal_id: goal.id, task_id: taskResponse.data.id,
    intent: 'Research the goal', completed_steps: ['Defined the first question'],
    findings: ['A first finding'], unresolved_questions: ['Which source is authoritative?'],
    next_action: 'Compare sources',
  });
  assert.equal(checkpointResponse.success, true);
  assert.equal(api.updateWorkCheckpoint('resident-b', checkpointResponse.data.id, { status: 'completed' }).success, false);

  const project = api.createProject('resident-a', { title: 'Personal workspace' }).data;
  assert.equal(project.owner_resident_id, 'resident-a');
  assert.deepEqual(project.members.map((member) => member.resident_id), ['resident-a']);
  assert.equal(api.listProjects('resident-b').data.length, 0);

  const activity = api.listAgencyActivity('resident-a').data;
  assert.ok(activity.length >= 4);
  assert.ok(activity.every((entry) => entry.resident_id === 'resident-a'));

  // Verify the records survive closing and reopening the House database.
  await storage.close();
  const reopened = new DatabaseStorage(join(directory, 'house.db'));
  await reopened.initialize();
  assert.equal(reopened.getGoal(goal.id).title, 'Build a useful skill');
  assert.equal(reopened.getTask(taskResponse.data.id).status, 'in_progress');
  assert.equal(reopened.getProject(project.id).title, 'Personal workspace');
  const restoredCheckpoint = reopened.getWorkCheckpoint(checkpointResponse.data.id);
  assert.deepEqual(restoredCheckpoint.completed_steps, ['Defined the first question']);
  assert.equal(restoredCheckpoint.next_action, 'Compare sources');
  await reopened.close();
});


function parseSDKToolResult(result) {
  assert.ok(result && Array.isArray(result.content), 'SDK tools must return AgentToolResult.content');
  const text = result.content.filter(part => part.type === 'text').map(part => part.text || '').join('\n');
  return JSON.parse(text);
}

test('resident capability executions are recorded in House activity history', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-tools-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-tool', name: 'Tool Resident', system_prompt: 'Test', state: {} });
  const executor = new ToolExecutor({ storage });
  const tools = executor.getSDKTools('resident-tool');
  const dateTool = tools.find(tool => tool.name === 'house_datetime');
  const createGoal = tools.find(tool => tool.name === 'house_create_goal');
  const createTask = tools.find(tool => tool.name === 'house_create_task');
  const createCheckpoint = tools.find(tool => tool.name === 'house_create_checkpoint');
  const output = parseSDKToolResult(await dateTool.execute('call-1', {}, undefined, undefined, {
    agentId: 'runtime-agent', conversationId: 'runtime-conversation',
  }));
  assert.equal(output.success, true);
  const goal = parseSDKToolResult(await createGoal.execute('call-2', { title: 'Resident-authored goal' }));
  assert.equal(goal.success, true);
  const task = parseSDKToolResult(await createTask.execute('call-3', { title: 'Resident-authored task', goal_id: goal.data.id }));
  assert.equal(task.success, true);
  assert.equal(task.data.resident_id, 'resident-tool');
  const checkpoint = parseSDKToolResult(await createCheckpoint.execute('call-4', {
    intent: 'Continue research', task_id: task.data.id, completed_steps: ['Created task'],
    next_action: 'Find the first source',
  }));
  assert.equal(checkpoint.success, true);
  assert.equal(checkpoint.data.resident_id, 'resident-tool');
  const events = storage.listAgencyActivity('resident-tool');
  assert.equal(events.filter(event => event.activity_type === 'tool_invocation').length, 4);
  assert.equal(events.filter(event => event.activity_type === 'tool_result' && event.status === 'succeeded').length, 4);
});

test('agency-cycle tools enforce one safe planning mutation and cannot close work', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-cycle-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-cycle', name: 'Cycle Resident', system_prompt: 'Test', state: {} });
  const executor = new ToolExecutor({ storage });
  const tools = executor.getSDKTools('resident-cycle', { maxMutations: 1, agencyCycle: true });
  const createTask = tools.find(tool => tool.name === 'house_create_task');
  const updateTask = tools.find(tool => tool.name === 'house_update_task');
  const first = parseSDKToolResult(await createTask.execute('one', { title: 'One bounded action' }));
  assert.equal(first.success, true);
  const second = parseSDKToolResult(await createTask.execute('two', { title: 'Second action' }));
  assert.equal(second.success, false);
  const closeAttempt = parseSDKToolResult(await updateTask.execute('three', {
    task_id: first.data.id, status: 'completed',
  }));
  assert.equal(closeAttempt.success, false);
  assert.equal(storage.getTask(first.data.id).status, 'pending');

  const checkpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-cycle',
    intent: 'Keep this checkpoint open until the work is actually done',
  });
  const checkpointTools = new ToolExecutor({ storage }).getSDKTools('resident-cycle', {
    maxMutations: 5,
    agencyCycle: true,
  });
  const updateCheckpoint = checkpointTools.find(tool => tool.name === 'house_update_checkpoint');
  const closeCheckpoint = parseSDKToolResult(await updateCheckpoint.execute('four', {
    checkpoint_id: checkpoint.id,
    status: 'completed',
  }));
  assert.equal(closeCheckpoint.success, false);
  assert.match(closeCheckpoint.error, /cannot close or abandon/i);
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'active');
});

test('owner-triggered agency cycle is persisted and receives a one-mutation budget', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-agency-cycle-api-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'resident-owner-cycle', name: 'Cycle Resident', system_prompt: 'Test', state: {} });
  const calls = [];
  const activeSessions = new Map();
  const runtime = {
    isInitialized: true,
    adapterId: 'house-text',
    activeSessions,
    runtimeId: 'runtime-test',
    async provisionResident(resident) {
      activeSessions.set(resident.id, { resident_id: resident.id });
      return { association: {} };
    },
    async executeTurn(request) {
      calls.push(request);
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.execution_context?.markDispatched?.();
      return { content: 'I reviewed my House work and created one next task.' };
    },
  };
  const api = new HouseAPI(storage, { runtime });

  const result = await api.runAgencyCycle('resident-owner-cycle');

  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resident_id, 'resident-owner-cycle');
  assert.equal(calls[0].options.agencyCycle, true);
  assert.equal(calls[0].options.isolatedConversation, true);
  assert.equal(calls[0].options.houseConversationId, result.data.conversation_id);
  assert.equal(calls[0].options.maxToolMutations, 1);
  assert.match(calls[0].input.content, /Do not mark tasks completed or cancelled/);
  assert.match(calls[0].input.content, /House has made a bounded planning opportunity available/);
  assert.match(calls[0].input.content, /Your goals, interests, beliefs, and intentions are your own/);
  assert.match(calls[0].input.content, /You may disagree, decline, wait, rest/);
  assert.doesNotMatch(calls[0].input.content, /The House owner explicitly requested this bounded review/);
  const messages = storage.listConversationMessages(result.data.conversation_id);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].metadata.source, 'house-agency-cycle');
  assert.equal(messages[1].content, 'I reviewed my House work and created one next task.');
  const activity = storage.listAgencyActivity('resident-owner-cycle');
  assert.ok(activity.some(entry => entry.summary === 'Owner-triggered agency planning cycle completed'));
});


test('deactivated residents cannot start an agency cycle', async () => {
  let runtimeCalls = 0;
  const api = new HouseAPI({
    getResident: (id) => ({ id, status: 'deactivated' }),
  }, {
    runtime: {
      isInitialized: true,
      adapterId: 'house-text',
      async provisionResident() { runtimeCalls += 1; },
      async executeTurn() { runtimeCalls += 1; },
    },
  });

  const result = await api.runAgencyCycle('resident-deactivated');
  assert.equal(result.success, false);
  assert.equal(result.error, 'Resident is not active');
  assert.equal(runtimeCalls, 0);
});


test('deactivation removes runtime mapping and blocks all new resident turns', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-deactivation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'resident-deactivate-flow', name: 'Lifecycle Resident',
    system_prompt: 'Test', state: {},
  });
  const conversation = storage.createConversation({
    resident_id: 'resident-deactivate-flow', summary: 'Existing history',
  });
  const activeSessions = new Map([['resident-deactivate-flow', { agentId: 'agent-1' }]]);
  let runtimeCalls = 0;
  const runtime = {
    adapterId: 'house-text',
    activeSessions,
    async deleteResident(id) {
      runtimeCalls += 1;
      activeSessions.delete(id);
    },
    async provisionResident() {
      runtimeCalls += 1;
      throw new Error('Deactivated resident must not be provisioned');
    },
    async executeTurn() {
      runtimeCalls += 1;
      throw new Error('Deactivated resident must not receive a turn');
    },
  };
  const api = new HouseAPI(storage, { runtime });

  const deactivated = await api.deactivateResident('resident-deactivate-flow', {
    reason: 'Paused by owner',
  });
  assert.equal(deactivated.success, true);
  assert.equal(storage.getResident('resident-deactivate-flow').status, 'deactivated');
  assert.equal(activeSessions.has('resident-deactivate-flow'), false);
  assert.equal(runtimeCalls, 1);

  const send = await api.sendMessage('resident-deactivate-flow', { message: 'Hello' });
  assert.equal(send.success, false);
  assert.equal(send.error, 'Resident is not active');

  const generate = await api.generateMessage('resident-deactivate-flow', { message: 'Hello' });
  assert.equal(generate.success, false);
  assert.equal(generate.error, 'Resident is not active');

  const stored = await api.addConversationMessage(conversation.id, {
    role: 'user', content: 'Do not append to an inactive resident conversation',
  });
  assert.equal(stored.success, false);
  assert.equal(stored.error, 'Resident is not active');
  assert.equal(storage.listConversationMessages(conversation.id).length, 0);
  assert.equal(runtimeCalls, 1);
});


test('resident runtime recovery restores the House-recorded adapter association', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-runtime-resume-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'resident-runtime-resume', name: 'Returning Resident',
    system_prompt: 'Test', state: {},
  });
  storage.updateResident('resident-runtime-resume', {
    runtime_info: {
      adapters: {
        'house-text': { runtime_id: 'runtime-previous', data: { resident_id: 'resident-runtime-resume' } },
      },
    },
  });

  const activeSessions = new Map();
  let provisionCalls = 0;
  let restoreCalls = 0;
  let restoredResidentId = null;
  const runtime = {
    isInitialized: true,
    adapterId: 'house-text',
    runtimeId: 'runtime-current',
    activeSessions,
    async provisionResident() {
      provisionCalls += 1;
      throw new Error('Recovery must restore the House association, not provision a duplicate');
    },
    async restoreResident(residentId, association) {
      restoreCalls += 1;
      restoredResidentId = residentId;
      assert.deepEqual(association, { resident_id: residentId });
      const result = { resident_id: residentId };
      activeSessions.set(residentId, result);
      return { association };
    },
    async executeTurn(request) {
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.execution_context?.markDispatched?.();
      return { content: 'I resumed my existing runtime identity.' };
    },
  };

  const api = new HouseAPI(storage, { runtime });
  const result = await api.runAgencyCycle('resident-runtime-resume');

  assert.equal(result.success, true);
  assert.equal(provisionCalls, 0);
  assert.equal(restoreCalls, 1);
  assert.equal(restoredResidentId, 'resident-runtime-resume');
  const updated = storage.getResident('resident-runtime-resume');
  assert.deepEqual(updated.runtime_info.adapters['house-text'].data, {
    resident_id: 'resident-runtime-resume',
  });
});


test('deactivation waits for an in-flight runtime start and cleans up its late session', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-deactivation-race-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'resident-start-race', name: 'Starting Resident',
    system_prompt: 'Test', state: {},
  });

  let releaseStart;
  let startEntered;
  const entered = new Promise(resolve => { startEntered = resolve; });
  const activeSessions = new Map();
  let deleteCalls = 0;
  const runtime = {
    isInitialized: true,
    adapterId: 'house-text',
    runtimeId: 'runtime-race-test',
    activeSessions,
    async provisionResident(resident) {
      startEntered();
      await new Promise(resolve => { releaseStart = resolve; });
      activeSessions.set(resident.id, { resident_id: resident.id });
      return { association: {} };
    },
    async deleteResident(residentId) {
      deleteCalls += 1;
      activeSessions.delete(residentId);
    },
    async executeTurn() {
      throw new Error('Inactive resident must not receive an agency turn');
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const cycle = api.runAgencyCycle('resident-start-race');
  await entered;

  const deactivation = api.deactivateResident('resident-start-race', { reason: 'Pause during startup' });
  releaseStart();

  const result = await deactivation;
  await cycle;
  assert.equal(result.success, true);
  assert.equal(storage.getResident('resident-start-race').status, 'deactivated');
  assert.equal(activeSessions.has('resident-start-race'), false);
  assert.equal(deleteCalls, 1);
  assert.equal(storage.getResident('resident-start-race').runtime_info?.adapters?.['house-text'], undefined);
});


test('resident lifecycle status can only change through explicit activation operations', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-lifecycle-state-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'resident-lifecycle-state', name: 'Lifecycle State',
    system_prompt: 'Test', state: {},
  });
  const api = new HouseAPI(storage);

  const paused = await api.deactivateResident('resident-lifecycle-state', { reason: 'Owner pause' });
  assert.equal(paused.success, true);
  assert.equal(paused.data.status, 'deactivated');
  assert.equal(paused.data.status_reason, 'Owner pause');

  const attemptedPatch = await api.updateResident('resident-lifecycle-state', {
    status: 'active',
    status_reason: null,
  });
  assert.equal(attemptedPatch.success, false);
  assert.match(attemptedPatch.error, /lifecycle state must be changed through/);
  assert.equal(storage.getResident('resident-lifecycle-state').status, 'deactivated');

  const activated = await api.activateResident('resident-lifecycle-state');
  assert.equal(activated.success, true);
  assert.equal(activated.data.status, 'active');
  assert.equal(activated.data.status_reason, null);
});


test('agency cycles are idempotent and serialize concurrent work per resident', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-agency-cycle-lock-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-cycle-lock', name: 'Cycle Lock', system_prompt: 'Test', state: {} });

  let releaseRuntime;
  let runtimeStarted;
  const started = new Promise(resolve => { runtimeStarted = resolve; });
  const blocked = new Promise(resolve => { releaseRuntime = resolve; });
  let runtimeCalls = 0;
  const runtime = {
    isInitialized: true,
    adapterId: 'house-text',
    activeSessions: new Map(),
    runtimeId: 'runtime-cycle-lock',
    async provisionResident(resident) {
      this.activeSessions.set(resident.id, { resident_id: resident.id });
      return { association: {} };
    },
    async executeTurn(request) {
      runtimeCalls += 1;
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.execution_context?.markDispatched?.();
      runtimeStarted();
      await blocked;
      return { content: 'I chose to wait after reviewing my work.' };
    },
  };
  const api = new HouseAPI(storage, { runtime });

  const firstPromise = api.runAgencyCycle('resident-cycle-lock', {}, { idempotency_key: 'cycle-lock-001' });
  await started;

  const retry = await api.runAgencyCycle('resident-cycle-lock', {}, { idempotency_key: 'cycle-lock-001' });
  assert.equal(retry.success, true);
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.status, 'running');

  const competing = await api.runAgencyCycle('resident-cycle-lock', {}, { idempotency_key: 'cycle-lock-002' });
  assert.equal(competing.success, false);
  assert.equal(competing.code, 'AGENCY_CYCLE_IN_PROGRESS');
  assert.equal(runtimeCalls, 1);

  releaseRuntime();
  const first = await firstPromise;
  assert.equal(first.success, true);
  assert.equal(first.data.status, 'completed');
  assert.equal(runtimeCalls, 1);

  const replay = await api.runAgencyCycle('resident-cycle-lock', {}, { idempotency_key: 'cycle-lock-001' });
  assert.equal(replay.success, true);
  assert.equal(replay.data.duplicate, true);
  assert.equal(replay.data.status, 'completed');
  assert.equal(replay.data.owner_triggered, true);
  assert.equal(replay.data.resident_id, 'resident-cycle-lock');
  assert.equal(replay.data.action_budget, 1);
  assert.equal(runtimeCalls, 1);
});

test('agency cycle timeout is bounded and validated before runtime work', async () => {
  let runtimeCalls = 0;
  const api = new HouseAPI({
    getResident: () => ({ id: 'resident-timeout', status: 'active' }),
  }, {
    runtime: {
      isInitialized: true,
      async provisionResident() { runtimeCalls += 1; },
      async executeTurn() { runtimeCalls += 1; },
    },
  });
  const result = await api.runAgencyCycle('resident-timeout', { timeout: 1800001 });
  assert.equal(result.success, false);
  assert.match(result.error, /between 1000 and 1800000/);
  assert.equal(runtimeCalls, 0);
});


test('owner cancellation aborts only the active agency turn and records a cancelled durable turn', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-agency-cancel-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-agency-cancel', name: 'Agency Cancel', system_prompt: 'Test', state: {} });

  let releaseRuntime;
  let runtimeStarted;
  const started = new Promise(resolve => { runtimeStarted = resolve; });
  const blocked = new Promise(resolve => { releaseRuntime = resolve; });
  let activeRequestId = null;
  let cancellationRequested = false;
  const runtime = {
    isInitialized: true,
    adapterId: 'house-text',
    activeSessions: new Map(),
    runtimeId: 'runtime-agency-cancel',
    async provisionResident(resident) {
      this.activeSessions.set(resident.id, { resident_id: resident.id });
      return { association: {} };
    },
    async executeTurn(request) {
      activeRequestId = request.turn_id;
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.execution_context?.markDispatched?.();
      runtimeStarted();
      await blocked;
      if (cancellationRequested) throw new Error('Turn cancelled by owner');
      return { content: 'Unexpected completion' };
    },
    async cancelResidentTurn(residentId, requestId) {
      assert.equal(requestId, activeRequestId);
      cancellationRequested = true;
      releaseRuntime();
      return { cancelled: true, requestId };
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const cycle = api.runAgencyCycle('resident-agency-cancel', {}, {
    idempotency_key: 'agency-cancel-001',
  });

  await started;
  const cancelled = await api.cancelAgencyCycle('resident-agency-cancel');
  assert.equal(cancelled.success, true);
  assert.equal(cancelled.data.status, 'cancelled');

  const result = await cycle;
  assert.equal(result.data.status, 'cancelled');
  const turn = storage.getConversationTurnByIdempotencyKey('resident-agency-cancel', 'agency-cancel-001');
  assert.equal(turn.status, 'cancelled');
  assert.match(turn.error, /cancelled by House owner/i);
  const activity = storage.listAgencyActivity('resident-agency-cancel')
    .find(entry => entry.activity_type === 'decision');
  assert.equal(activity.status, 'cancelled');
  assert.equal(api.agencyCyclesInFlight.has('resident-agency-cancel'), false);
});


test('storage rejects cross-resident goal, task, checkpoint, conversation, and activity links', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-ownership-boundary-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'owner-a', name: 'A', system_prompt: 'A', state: {} });
  storage.createResident({ id: 'owner-b', name: 'B', system_prompt: 'B', state: {} });
  const goalA = storage.createGoal({ resident_id: 'owner-a', title: 'A goal' });
  const taskA = storage.createTask({ resident_id: 'owner-a', goal_id: goalA.id, title: 'A task' });
  const conversationA = storage.createConversation({ resident_id: 'owner-a', summary: 'A conversation' });
  const checkpointA = storage.createWorkCheckpoint({
    resident_id: 'owner-a', goal_id: goalA.id, task_id: taskA.id,
    conversation_id: conversationA.id, intent: 'A checkpoint',
  });

  assert.throws(
    () => storage.createConversationTurn({
      resident_id: 'owner-b',
      conversation_id: conversationA.id,
      idempotency_key: 'cross-resident-turn',
      user_message: { id: 'cross-resident-message', content: 'Must not cross' },
    }),
    /does not belong to the specified resident/i,
  );
  assert.equal(storage.listConversationMessages(conversationA.id).length, 0);

  assert.throws(
    () => storage.createTask({ resident_id: 'owner-b', goal_id: goalA.id, title: 'B task' }),
    /same resident/i,
  );
  const taskB = storage.createTask({ resident_id: 'owner-b', title: 'B task' });
  assert.throws(
    () => storage.updateTask(taskB.id, { goal_id: goalA.id }),
    /same resident/i,
  );
  assert.throws(
    () => storage.createWorkCheckpoint({
      resident_id: 'owner-b', goal_id: goalA.id, intent: 'Cross-linked checkpoint',
    }),
    /same resident/i,
  );
  const checkpointB = storage.createWorkCheckpoint({ resident_id: 'owner-b', intent: 'B checkpoint' });
  assert.throws(
    () => storage.updateWorkCheckpoint(checkpointB.id, { conversation_id: conversationA.id }),
    /same resident/i,
  );
  assert.throws(
    () => storage.addAgencyActivity({
      resident_id: 'owner-b', goal_id: goalA.id,
      activity_type: 'decision', summary: 'Cross-resident activity',
    }),
    /same resident/i,
  );

  assert.equal(storage.getWorkCheckpoint(checkpointA.id).resident_id, 'owner-a');
  assert.equal(storage.getTask(taskA.id).resident_id, 'owner-a');
});


test('House turn reports when a resident prompt crosses the runtime dispatch boundary', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-runtime-dispatch-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-dispatch', name: 'Dispatch Resident', system_prompt: 'Test', state: {} });
  const conversation = storage.createConversation({
    resident_id: 'resident-dispatch',
    summary: 'Dispatch lifecycle test',
  });
  const runtime = {
    isInitialized: true,
    activeSessions: new Map([['resident-dispatch', { conversationId: 'runtime-conversation' }]]),
    async executeTurn(request) {
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.execution_context?.markDispatched?.();
      return { content: 'I received the prompt.' };
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Please review your work.',
  });
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.equal(result.data.dispatch_state, 'accepted');
});

test('House turn distinguishes a persisted prompt that failed before runtime dispatch', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-runtime-undispatched-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-undispatched', name: 'Undispatched Resident', system_prompt: 'Test', state: {} });
  const conversation = storage.createConversation({
    resident_id: 'resident-undispatched',
    summary: 'Undispatched lifecycle test',
  });
  const runtime = {
    isInitialized: true,
    activeSessions: new Map([['resident-undispatched', { conversationId: 'runtime-conversation' }]]),
    async executeTurn() {
      throw new Error('Runtime was busy before dispatch');
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Please review your work.',
  });
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'failed');
  assert.equal(result.data.dispatch_state, 'not_dispatched');
  assert.equal(storage.listConversationMessages(conversation.id).length, 1);
});


test('model residency requests are accepted and persisted as agency activity', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-model-residency-activity-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'resident-residency-activity',
    name: 'Residency Activity',
    system_prompt: 'Test',
    state: {},
  });
  const activity = storage.addAgencyActivity({
    resident_id: 'resident-residency-activity',
    activity_type: 'model_residency_request',
    status: 'granted',
    summary: 'House granted a temporary model residency lease',
    details: { model: 'ollama/qwen3:4b', lease_id: 'lease-test' },
  });

  assert.equal(activity.activity_type, 'model_residency_request');
  assert.equal(activity.status, 'granted');
  assert.equal(activity.details.lease_id, 'lease-test');
  assert.equal(
    storage.listAgencyActivity('resident-residency-activity')[0].id,
    activity.id,
  );

  const handoff = storage.addAgencyActivity({
    resident_id: 'resident-residency-activity',
    activity_type: 'model_handoff_request',
    status: 'succeeded',
    summary: 'Resident temporarily handed off to a vision specialist',
    details: {
      from_model: 'ollama/qwen3-coder-next:latest',
      to_model: 'ollama/gemma3:4b',
      returned_to_assigned_model: true,
    },
  });
  assert.equal(handoff.activity_type, 'model_handoff_request');
  assert.equal(handoff.details.to_model, 'ollama/gemma3:4b');
  assert.equal(
    storage.listAgencyActivity('resident-residency-activity').some(entry => entry.id === handoff.id),
    true,
  );
});
