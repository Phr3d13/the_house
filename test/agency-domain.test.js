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
  await reopened.close();
});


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
  const [dateTool] = executor.getSDKTools('resident-tool');
  const output = JSON.parse(await dateTool.execute('call-1', {}, undefined, undefined, {
    agentId: 'runtime-agent', conversationId: 'runtime-conversation',
  }));
  assert.equal(output.success, true);
  const events = storage.listAgencyActivity('resident-tool');
  assert.deepEqual(events.map(event => event.activity_type).sort(), ['tool_invocation', 'tool_result']);
  assert.ok(events.some(event => event.status === 'succeeded'));
});
