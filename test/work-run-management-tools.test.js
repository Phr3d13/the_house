import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

async function createHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-management-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  const resident = storage.createResident({
    id: 'work-run-management-resident',
    name: 'Work Run Management Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'work-run-management-conversation',
    resident_id: resident.id,
  });
  const api = new HouseAPI(storage);
  const approvalRequests = [];
  const executor = new ToolExecutor({
    storage,
    api,
    approvalManager: {
      async request(input) {
        approvalRequests.push(structuredClone(input));
        return { approved: true };
      },
    },
  });
  executor.workStack = api.workStack;
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { storage, resident, conversation, api, executor, approvalRequests };
}

function createRun(storage, resident, conversation, overrides = {}) {
  return storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Inspect and manage a long-running task',
    objective: 'Exercise the resident work-run inspection and management tools.',
    max_duration_ms: 60 * 60 * 1000,
    slice_timeout_ms: 30 * 60 * 1000,
    ...overrides,
  });
}

test('work-run read tools inspect resident-owned records without approval', async t => {
  const { storage, resident, conversation, executor, approvalRequests } = await createHarness(t);
  const run = createRun(storage, resident, conversation);
  storage.createWorkRunInterjection({
    run_id: run.id,
    resident_id: resident.id,
    content: 'Check the most recent checkpoint before continuing.',
  });

  const principal = createResidentPrincipal(resident.id);
  const listed = await executor.executeResidentCapability(
    resident.id,
    'house_list_work_runs',
    { limit: 10 },
    principal,
    null,
    { turn_id: 'work-run-read-list-turn' },
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.runs.some(item => item.id === run.id), true);

  const inspected = await executor.executeResidentCapability(
    resident.id,
    'house_inspect_work_run',
    { run_id: run.id },
    principal,
    null,
    { turn_id: 'work-run-read-inspect-turn' },
  );
  assert.equal(inspected.success, true);
  assert.equal(inspected.data.run.id, run.id);
  assert.equal(inspected.data.interjections.length, 1);
  assert.equal(approvalRequests.length, 0,
    'read-only list and inspection tools do not require per-call owner approval');
});

test('resident work-run writes request one-use owner approval and retain archive history', async t => {
  const { storage, resident, conversation, executor, approvalRequests } = await createHarness(t);
  const run = createRun(storage, resident, conversation);
  assert.equal(storage.isResidentCapabilityEnabled(resident.id, 'house_manage_work_run'), false,
    'the resident write capability is disabled until the owner explicitly grants it');
  storage.setResidentCapabilityEnabled(resident.id, 'house_manage_work_run', true);
  const principal = createResidentPrincipal(resident.id);

  const paused = await executor.executeResidentCapability(
    resident.id,
    'house_manage_work_run',
    { run_id: run.id, action: 'pause' },
    principal,
    null,
    { turn_id: 'work-run-write-pause-turn', conversation_id: conversation.id },
  );
  assert.equal(paused.success, true);
  assert.equal(paused.data.run.status, 'paused');
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].toolName, 'house_manage_work_run');
  assert.equal(approvalRequests[0].sessionId, null,
    'work-run writes must not inherit or create a conversation-scoped approval grant');

  const cancelled = await executor.executeResidentCapability(
    resident.id,
    'house_manage_work_run',
    { run_id: run.id, action: 'cancel' },
    principal,
    null,
    { turn_id: 'work-run-write-cancel-turn', conversation_id: conversation.id },
  );
  assert.equal(cancelled.success, true);
  assert.equal(cancelled.data.run.status, 'cancelled');
  assert.equal(approvalRequests.length, 2,
    'each mutating invocation needs its own approval');

  const cleared = await executor.executeResidentCapability(
    resident.id,
    'house_manage_work_run',
    { run_id: run.id, action: 'clear' },
    principal,
    null,
    { turn_id: 'work-run-write-clear-turn', conversation_id: conversation.id },
  );
  assert.equal(cleared.success, true);
  assert.equal(cleared.data.run.archived, true);
  assert.equal(cleared.data.history_retained, true);
  assert.equal(approvalRequests.length, 3);

  assert.equal(storage.listWorkRuns(resident.id).some(item => item.id === run.id), false,
    'cleared run is excluded from the default view');
  assert.equal(storage.listWorkRuns(resident.id, { include_archived: true }).some(item => item.id === run.id), true,
    'cleared run remains available in archived history');
});

test('uncertain and active work runs cannot be cleared or hidden', async t => {
  const { storage, resident, conversation, api } = await createHarness(t);
  const active = createRun(storage, resident, conversation);
  const activeResult = api.clearResidentWorkRun(resident.id, active.id);
  assert.equal(activeResult.success, false);
  assert.equal(activeResult.code, 'WORK_RUN_NOT_CLEARABLE');
  assert.equal(storage.getWorkRun(active.id).archived, false);

  const expiredResident = storage.createResident({
    id: 'work-run-management-expired-resident',
    name: 'Expired Work Run Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const expiredConversation = storage.createConversation({
    id: 'work-run-management-expired-conversation',
    resident_id: expiredResident.id,
  });
  const expired = createRun(storage, expiredResident, expiredConversation, { title: 'Expired run' });
  storage.db.prepare('UPDATE house_work_runs SET status = ?, last_turn_id = ? WHERE id = ?')
    .run('expired', 'missing-turn-id', expired.id);
  const expiredResult = api.clearResidentWorkRun(expiredResident.id, expired.id);
  assert.equal(expiredResult.success, false);
  assert.equal(expiredResult.code, 'WORK_RUN_NOT_CLEARABLE',
    'an expired run with an unprovable last turn must remain visible');

  const uncertainResident = storage.createResident({
    id: 'work-run-management-uncertain-resident',
    name: 'Uncertain Work Run Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const uncertainConversation = storage.createConversation({
    id: 'work-run-management-uncertain-conversation',
    resident_id: uncertainResident.id,
  });
  const uncertain = createRun(storage, uncertainResident, uncertainConversation, { title: 'Uncertain run' });
  storage.updateWorkRun(uncertain.id, { status: 'blocked_uncertain' });
  const uncertainResult = api.clearResidentWorkRun(uncertainResident.id, uncertain.id);
  assert.equal(uncertainResult.success, false);
  assert.equal(uncertainResult.code, 'WORK_RUN_NOT_CLEARABLE');
  assert.equal(storage.getWorkRun(uncertain.id).archived, false);
  assert.equal(storage.listWorkRuns(uncertainResident.id).some(item => item.id === uncertain.id), true);
});

