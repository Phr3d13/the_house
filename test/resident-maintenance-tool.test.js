import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

function createDoctorActionProvenance(storage, doctorId, patientId, workItemId, conversationId) {
  const reportId = `doctor-report:${doctorId}:${patientId}:${workItemId}`;
  const sourcePageId = `doctor-review-page:${patientId}:${workItemId}`;
  storage.addAgencyActivity({
    id: reportId,
    resident_id: doctorId,
    activity_type: 'note',
    status: 'reported',
    summary: 'Inspection-backed Doctor report requesting one exact reconciliation',
    details: {
      doctor_record_type: 'report',
      report_id: reportId,
      doctor_resident_id: doctorId,
      patient_resident_id: patientId,
      page_id: sourcePageId,
      inspection_id: `inspection:${patientId}:${workItemId}`,
      approval_required: true,
      proposed_action: 'reconcile_stale_work',
      work_item_id: workItemId,
    },
  });
  return {
    conversation_id: conversationId,
    lifecycle_work_item: {
      id: `doctor-action:${reportId}`,
      type: 'doctor_action',
      status: 'claimed',
      source_id: reportId,
      payload: {
        report_id: reportId,
        source_page_id: sourcePageId,
        patient_resident_id: patientId,
        work_item_id: workItemId,
        proposed_action: 'reconcile_stale_work',
      },
    },
  };
}

test('owner can grant a generic Doctor role that exposes metadata and reconciles only a proven stale claim', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-Doctor-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const Doctor = storage.createResident({
    id: 'resident-Doctor-test',
    name: 'Care Coordinator',
    system_prompt: 'The Doctor has its own identity and prompt.',
    state: {},
  });
  const target = storage.createResident({
    id: 'resident-maintenance-target',
    name: 'Maintenance Target',
    system_prompt: 'PRIVATE TARGET SYSTEM PROMPT',
    state: {},
  });
  const doctorConversation = storage.createConversation({
    id: 'doctor-private-work-context',
    resident_id: Doctor.id,
    summary: 'Private Doctor work context',
  });

  // An old injected clock makes the lease expired relative to the real
  // execution clock, while preserving the exact work-attempt identity.
  const stack = new ResidentWorkStack({
    storage,
    now: () => new Date(Date.now() - 5 * 60_000),
    leaseMs: 1_000,
  });
  const queued = await stack.enqueue(target.id, {
    id: 'stale-ordinary-work-item',
    type: 'intention',
    source_id: 'stale-ordinary-work-source',
    payload: {
      title: 'PRIVATE TASK TITLE',
      next_action: 'PRIVATE TASK DETAILS',
    },
  });
  const claimed = await stack.claimNext(target.id);
  assert.equal(claimed.id, queued.item.id);
  await stack.setOwnerPaused(target.id, true, 'owner_test');

  const checkpoint = storage.getWorkCheckpoint(claimed.checkpoint_id);
  assert.ok(checkpoint, 'claim should create its durable work checkpoint');
  storage.updateWorkCheckpoint(checkpoint.id, {
    intent: 'PRIVATE CHECKPOINT INTENT',
    next_action: 'PRIVATE CHECKPOINT NEXT ACTION',
    status: 'interrupted',
  });

  const api = new HouseAPI(storage, { workStack: stack });
  const capabilityState = api.listResidentCapabilities(Doctor.id);
  assert.equal(capabilityState.success, true);
  assert.equal(
    capabilityState.data.find(item => item.capability === 'house_doctor').enabled,
    false,
    'cross-resident maintenance must be disabled by default',
  );
  assert.equal(
    storage.isResidentCapabilityEnabled(Doctor.id, 'house_doctor'),
    false,
  );

  const approvalRequests = [];
  const executor = new ToolExecutor({
    storage,
    workStack: stack,
    approvalManager: {
      request: async request => {
        approvalRequests.push(request);
        return { approved: true };
      },
    },
  });
  executor.turnCoordinator = { getResidentStats: () => ({ active: 0, queued: 0 }) };
  executor.autonomyScheduler = { getStats: () => ({ active_residents: [] }) };
  const principal = createResidentPrincipal(Doctor.id);

  const denied = await executor.executeResidentCapability(
    Doctor.id, 'house_doctor', { action: 'overview' }, principal, null,
    { conversation_id: doctorConversation.id },
  );
  assert.equal(denied.success, false);
  assert.match(denied.error, /disabled|revoked/i);

  const grant = await api.setResidentCapability(Doctor.id, 'house_doctor', { enabled: true });
  assert.equal(grant.success, true);
  assert.equal(grant.data.enabled, true);
  const missingContextDenied = await executor.executeResidentCapability(
    Doctor.id, 'house_doctor', { action: 'overview' }, principal,
  );
  assert.equal(missingContextDenied.success, false);
  assert.match(missingContextDenied.error, /private House work context/i);
  assert.equal(missingContextDenied.not_executed, true);

  const originalGetConversation = storage.getConversation.bind(storage);
  storage.getConversation = id => id === 'doctor-patient-social'
    ? { id, resident_id: null, room_id: null, kind: 'social_direct' }
    : originalGetConversation(id);
  const patientSocialDenied = await executor.executeResidentCapability(
    Doctor.id, 'house_doctor', { action: 'overview' }, principal, null,
    { conversation_id: 'doctor-patient-social' },
  );
  assert.equal(patientSocialDenied.success, false);
  assert.match(patientSocialDenied.error, /private House work context/i);
  assert.equal(patientSocialDenied.not_executed, true);
  storage.getConversation = originalGetConversation;

  const sharedRoom = storage.createConversation({
    id: 'doctor-shared-room',
    resident_id: Doctor.id,
    summary: 'Shared room must not be used for Doctor maintenance',
  });
  storage.addConversationParticipant(sharedRoom.id, 'resident', target.id);
  const sharedRoomDenied = await executor.executeResidentCapability(
    Doctor.id, 'house_doctor', { action: 'overview' }, principal, null,
    { conversation_id: sharedRoom.id },
  );
  assert.equal(sharedRoomDenied.success, false);
  assert.match(sharedRoomDenied.error, /other accepted participants/i);
  assert.equal(sharedRoomDenied.not_executed, true);

  const overview = await executor.executeResidentCapability(
    Doctor.id, 'house_doctor', { action: 'overview' }, principal, null,
    { conversation_id: doctorConversation.id },
  );
  assert.equal(overview.success, true);
  assert.equal(overview.data.total, 2);
  assert.ok(overview.data.residents.some(item => item.resident_id === target.id));
  assert.equal(
    JSON.stringify(overview.data).includes('PRIVATE TARGET SYSTEM PROMPT'),
    false,
    'overview must not expose the target prompt',
  );

  const inspection = await executor.executeResidentCapability(
    Doctor.id, 'house_doctor',
    { action: 'inspect', resident_id: target.id },
    principal, null, { conversation_id: doctorConversation.id },
  );
  assert.equal(inspection.success, true);
  assert.equal(approvalRequests.length, 0, 'Doctor overview and inspection are read-only');
  assert.equal(inspection.data.summary.owner_paused, true);
  assert.equal(inspection.data.work_items[0].id, claimed.id);
  const inspectionText = JSON.stringify(inspection.data);
  for (const privateContent of [
    'PRIVATE TARGET SYSTEM PROMPT',
    'PRIVATE TASK TITLE',
    'PRIVATE TASK DETAILS',
    'PRIVATE CHECKPOINT INTENT',
    'PRIVATE CHECKPOINT NEXT ACTION',
  ]) {
    assert.equal(inspectionText.includes(privateContent), false,
      `Doctor inspection must not expose ${privateContent}`);
  }

  const reconciled = await executor.executeResidentCapability(
    Doctor.id,
    'house_doctor',
    {
      action: 'reconcile_stale_work',
      resident_id: target.id,
      work_item_id: claimed.id,
    },
    principal, null, createDoctorActionProvenance(storage, Doctor.id, target.id, claimed.id, doctorConversation.id),
  );
  assert.equal(reconciled.success, true);
  assert.equal(approvalRequests.length, 1, 'cross-resident reconciliation requires one-use owner approval');
  assert.equal(approvalRequests[0].sessionId, null, 'approval must not inherit a reusable conversation grant');
  assert.match(approvalRequests[0].description, /Doctor report .* requests one-use approval to reconcile exact work item/);
  assert.equal(reconciled.data.action, 'requeued');
  assert.equal(reconciled.data.original_turn_replayed, false);
  assert.equal(reconciled.data.tool_calls_replayed, false);
  assert.equal(reconciled.data.resident_unpaused, false);
  const after = stack.list(target.id);
  assert.equal(after.owner_paused, true);
  assert.equal(after.items.find(item => item.id === claimed.id).status, 'pending');
});

test('Doctor role cannot inspect its own resident or reconcile a live lease', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-Doctor-guards-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const actor = storage.createResident({
    id: 'resident-Doctor-guard',
    name: 'Coordinator',
    system_prompt: 'Test',
    state: {},
  });
  const doctorConversation = storage.createConversation({
    id: 'doctor-private-guard-context',
    resident_id: actor.id,
    summary: 'Private Doctor context',
  });
  const target = storage.createResident({
    id: 'resident-Doctor-live-target',
    name: 'Live Target',
    system_prompt: 'Test',
    state: {},
  });
  const stack = new ResidentWorkStack({ storage, leaseMs: 60_000 });
  await stack.enqueue(target.id, {
    id: 'live-work-item',
    type: 'intention',
    payload: { title: 'Safe target task' },
  });
  const claimed = await stack.claimNext(target.id);
  await stack.setOwnerPaused(target.id, true, 'owner_test');
  const api = new HouseAPI(storage, { workStack: stack });
  api.setResidentCapability(actor.id, 'house_doctor', { enabled: true });
  const executor = new ToolExecutor({
    storage,
    workStack: stack,
    approvalManager: { request: async () => ({ approved: true }) },
  });
  executor.turnCoordinator = { getResidentStats: () => ({ active: 0, queued: 0 }) };
  executor.autonomyScheduler = { getStats: () => ({ active_residents: [] }) };
  const principal = createResidentPrincipal(actor.id);

  const selfInspect = await executor.executeResidentCapability(
    actor.id, 'house_doctor',
    { action: 'inspect', resident_id: actor.id },
    principal, null, { conversation_id: doctorConversation.id },
  );
  assert.equal(selfInspect.success, false);
  assert.match(selfInspect.error, /other residents/);

  const liveLease = await executor.executeResidentCapability(
    actor.id, 'house_doctor',
    { action: 'reconcile_stale_work', resident_id: target.id, work_item_id: claimed.id },
    principal, null, createDoctorActionProvenance(storage, actor.id, target.id, claimed.id, doctorConversation.id),
  );
  assert.equal(liveLease.success, false);
  assert.match(liveLease.error, /lease has not expired/);
  assert.equal(stack.list(target.id).items.find(item => item.id === claimed.id).status, 'claimed');
});

test('Doctor role never treats provider uncertainty as permission to replay or unpause work', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-Doctor-provider-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const Doctor = storage.createResident({
    id: 'resident-Doctor-provider-actor',
    name: 'Coordinator',
    system_prompt: 'Test',
    state: {},
  });
  const target = storage.createResident({
    id: 'resident-Doctor-provider-target',
    name: 'Provider Uncertain Target',
    system_prompt: 'Test',
    state: {},
  });
  const doctorConversation = storage.createConversation({
    id: 'doctor-private-provider-context',
    resident_id: Doctor.id,
    summary: 'Private Doctor context',
  });
  const stack = new ResidentWorkStack({
    storage,
    now: () => new Date(Date.now() - 5 * 60_000),
    leaseMs: 1_000,
  });
  const conversation = storage.createConversation({
    id: 'resident-Doctor-provider-conversation',
    resident_id: target.id,
  });
  await stack.enqueue(target.id, {
    id: 'provider-uncertain-work-item',
    type: 'intention',
    source_id: 'provider-uncertain-work-source',
    payload: { title: 'Provider uncertain task', conversation_id: conversation.id },
  });
  const claimed = await stack.claimNext(target.id);
  const turn = storage.createConversationTurn({
    resident_id: target.id,
    conversation_id: conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'provider-uncertain-user-message', content: 'A bounded test turn' },
  });
  storage.startConversationTurn(turn.turn.id);
  storage.beginProviderAttempt({
    request_id: 'provider-uncertain-request',
    turn_id: turn.turn.id,
    resident_id: target.id,
    provider_id: 'ollama',
    model_id: 'test-model',
  });
  storage.markProviderAttemptRunning('provider-uncertain-request');
  storage.interruptConversationTurnForRecovery(
    turn.turn.id,
    'Backend cancellation could not be confirmed.',
  );
  await stack.setOwnerPaused(target.id, true, 'owner_test');

  const api = new HouseAPI(storage, { workStack: stack });
  api.setResidentCapability(Doctor.id, 'house_doctor', { enabled: true });
  const executor = new ToolExecutor({
    storage,
    workStack: stack,
    approvalManager: { request: async () => ({ approved: true }) },
  });
  executor.turnCoordinator = { getResidentStats: () => ({ active: 0, queued: 0 }) };
  executor.autonomyScheduler = { getStats: () => ({ active_residents: [] }) };

  const result = await executor.executeResidentCapability(
    Doctor.id,
    'house_doctor',
    {
      action: 'reconcile_stale_work',
      resident_id: target.id,
      work_item_id: claimed.id,
    },
    createResidentPrincipal(Doctor.id), null,
    createDoctorActionProvenance(storage, Doctor.id, target.id, claimed.id, doctorConversation.id),
  );
  assert.equal(result.success, true);
  assert.equal(result.data.action, 'blocked');
  assert.match(result.data.message, /provider outcome/i);
  assert.equal(result.data.original_turn_replayed, false);
  assert.equal(result.data.tool_calls_replayed, false);
  assert.equal(result.data.resident_unpaused, false);
  const after = stack.list(target.id);
  assert.equal(after.owner_paused, true);
  assert.equal(after.reason, 'provider_outcome_uncertain');
  assert.equal(after.items.find(item => item.id === claimed.id).status, 'failed');
  assert.equal(storage.getConversationTurn(turn.turn.id).status, 'interrupted');
});
