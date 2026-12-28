import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { ResidentDelegationService } from '../src/collaboration/resident-delegation-service.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

function fakeClock(iso) {
  let current = new Date(iso);
  return {
    now: () => new Date(current),
    advance(ms) { current = new Date(current.getTime() + ms); },
  };
}

async function executeCollaboration(executor, resident, conversationId, action, args, turnId, callId) {
  const result = await executor.executeResidentCapability(
    resident.id,
    'house_resident_collaboration',
    { action, ...args },
    createResidentPrincipal(resident.id),
    null,
    {
      agency_cycle: true,
      conversation_id: conversationId,
      turn_id: turnId,
      call_id: callId,
    },
  );
  assert.equal(result.success, true, result.error || `Expected ${action} to succeed`);
  return result.data;
}

test('scheduler reconciles and completes resident delegation across restart without overriding rest or revoked grants', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-delegation-scheduler-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const clock = fakeClock('2026-12-28T23:00:00.000Z');
  const requester = storage.createResident({
    id: 'delegation-requester',
    name: 'Delegation Requester',
    system_prompt: 'Requester test resident.',
    state: {},
  });
  const recipient = storage.createResident({
    id: 'delegation-recipient',
    name: 'Delegation Recipient',
    system_prompt: 'Recipient test resident.',
    state: {},
  });

  for (const resident of [requester, recipient]) {
    const current = storage.getResidentAutonomySettings(resident.id);
    storage.updateResidentAutonomySettings(resident.id, {
      ...current,
      enabled: true,
      interval_minutes: 60,
      last_wake_at: clock.now().toISOString(),
      next_wake_at: new Date(clock.now().getTime() + 60 * 60_000).toISOString(),
    });
    storage.setResidentCapabilityEnabled(resident.id, 'house_resident_collaboration', true);
  }

  const initialStack = new ResidentWorkStack({ storage, now: clock.now });
  await initialStack.setMode(requester.id, 'asleep', 'resident_rest', {
    residentChoice: true,
    restSourceTurnId: 'requester-chose-rest',
    allowPending: true,
  });
  await initialStack.setMode(recipient.id, 'asleep', 'resident_rest', {
    residentChoice: true,
    restSourceTurnId: 'recipient-chose-rest',
    allowPending: true,
  });

  const requesterConversation = storage.createConversation({
    resident_id: requester.id,
    kind: 'autonomy',
    summary: 'Private requester autonomy context',
  });
  const initialService = new ResidentDelegationService(storage, { now: clock.now });
  const delegation = initialService.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review one bounded scheduler integration proposal.',
    expected_deliverable: 'A concise assessment with findings and test evidence.',
    request_context: 'Assess only this proposal. Do not inspect unrelated private records.',
  }, {
    agency_cycle: true,
    conversation_id: requesterConversation.id,
    turn_id: 'requester-delegation-turn',
    call_id: 'requester-delegation-call',
  });
  assert.equal(delegation.status, 'requested');

  // Simulate a process exit after the durable delegation record commits but
  // before its recipient work-stack notification is created.
  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();

  const workStack = new ResidentWorkStack({ storage, now: clock.now });
  const service = new ResidentDelegationService(storage, { now: clock.now });
  const executor = new ToolExecutor({ storage, workStack, delegationService: service });
  const recipientConversation = storage.createConversation({
    resident_id: recipient.id,
    kind: 'autonomy',
    summary: 'Private recipient autonomy context',
  });

  // A recipient without the explicit grant receives neither a work item nor a
  // scheduler turn, even though a durable delegation request exists.
  storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', false);
  const dispatches = [];
  const requesterUpdates = [];
  let progressRecorded = false;
  const api = {
    async runAgencyCycle(residentId, _body, options) {
      const workItem = options.work_item;
      dispatches.push({ resident_id: residentId, work_item_id: workItem.id, type: workItem.type, phase: workItem.payload?.phase });

      // The scheduler may also resume ordinary self-directed work after an
      // explicit wake. It is independent of delegation authorization.
      if (workItem.type === 'self_directed') {
        // No delegation side effect; this slice only verifies the separate gate.
      } else if (residentId === recipient.id && workItem.type === 'resident_delegation' && workItem.payload?.phase === 'request') {
        await executeCollaboration(
          executor, recipient, recipientConversation.id, 'accept',
          { delegation_id: delegation.id, response: 'I can complete this bounded review.' },
          'recipient-accept-turn', 'recipient-accept-call',
        );
      } else if (residentId === recipient.id && workItem.type === 'resident_delegation' && workItem.payload?.phase === 'continue') {
        if (!progressRecorded) {
          await executeCollaboration(
            executor, recipient, recipientConversation.id, 'update_progress',
            { delegation_id: delegation.id, progress: 'Reviewed the proposal and identified two specific risks.' },
            'recipient-progress-turn', 'recipient-progress-call',
          );
          progressRecorded = true;
        } else {
          await executeCollaboration(
            executor, recipient, recipientConversation.id, 'return_result',
            {
              delegation_id: delegation.id,
              outcome: 'completed',
              result: 'The proposal is sound with two mitigations documented.',
              result_references: ['test:delegation-scheduler'],
            },
            'recipient-result-turn', 'recipient-result-call',
          );
        }
      } else if (residentId === requester.id && workItem.type === 'resident_delegation' && workItem.payload?.phase === 'update') {
        const current = service.inspect(requester.id, delegation.id);
        requesterUpdates.push({ work_item_id: workItem.id, status: current.status });
      } else {
        assert.fail(`Unexpected scheduler dispatch: ${residentId} / ${workItem.type} / ${workItem.payload?.phase}`);
      }

      return {
        success: true,
        data: { status: 'completed', turn: { id: `delegation-turn-${dispatches.length}` } },
      };
    },
  };

  const scheduler = new AutonomyScheduler({
    storage,
    api,
    workStack,
    now: clock.now,
    maxSessionSlices: 20,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();

  try {
    await scheduler.tick();
    assert.equal(dispatches.length, 0, 'a missing collaboration grant blocks dispatch');
    assert.equal(workStack.list(recipient.id).items.filter(item =>
      item.type === 'resident_delegation' && item.payload?.delegation_id === delegation.id,
    ).length, 0, 'startup reconciliation does not create work for an unauthorized recipient');

    storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', true);
    await scheduler.tick();
    let recipientLifecycle = workStack.list(recipient.id);
    let requestItems = recipientLifecycle.items.filter(item =>
      item.type === 'resident_delegation' &&
      item.payload?.delegation_id === delegation.id &&
      item.payload?.phase === 'request',
    );
    assert.equal(requestItems.length, 1, 'restart reconciliation creates the missing request notification');
    assert.equal(requestItems[0].status, 'pending');
    assert.equal(recipientLifecycle.mode, 'asleep');
    assert.equal(recipientLifecycle.rest_kind, 'resident_choice');
    assert.equal(dispatches.length, 0, 'preserve_rest work does not wake the recipient');

    await scheduler.tick();
    requestItems = workStack.list(recipient.id).items.filter(item =>
      item.type === 'resident_delegation' &&
      item.payload?.delegation_id === delegation.id &&
      item.payload?.phase === 'request',
    );
    assert.equal(requestItems.length, 1, 'repeated reconciliation is idempotent');
    assert.equal(dispatches.length, 0);

    // Wake through an explicit House event, then revoke the grant before
    // scheduler admission to verify that permission is checked again.
    await workStack.setMode(recipient.id, 'awake', 'external_house_event');
    storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', false);
    await scheduler.tick();
    const delegationDispatches = () => dispatches.filter(item => item.type === 'resident_delegation');
    assert.equal(delegationDispatches().length, 0,
      'a queued delegation is held when its grant is revoked even if unrelated self-directed work is admitted');
    assert.equal(workStack.list(recipient.id).items.find(item => item.id === requestItems[0].id).status, 'pending');

    storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', true);
    await scheduler.tick();
    assert.equal(delegationDispatches().length, 1);
    assert.equal(delegationDispatches()[0].resident_id, recipient.id);
    assert.equal(delegationDispatches()[0].phase, 'request');
    assert.equal(service.inspect(recipient.id, delegation.id).status, 'accepted');

    await scheduler.tick();
    assert.equal(delegationDispatches().length, 2);
    assert.equal(delegationDispatches()[1].phase, 'continue');
    assert.equal(service.inspect(recipient.id, delegation.id).status, 'in_progress');
    const requesterAfterProgress = workStack.list(requester.id);
    assert.equal(requesterAfterProgress.mode, 'asleep');
    assert.equal(requesterAfterProgress.rest_kind, 'resident_choice');
    const progressNotices = requesterAfterProgress.items.filter(item =>
      item.type === 'resident_delegation' &&
      item.payload?.delegation_id === delegation.id &&
      item.payload?.phase === 'update',
    );
    assert.equal(progressNotices.length, 1);
    assert.equal(progressNotices[0].status, 'pending');

    await scheduler.tick();
    assert.equal(delegationDispatches().length, 3);
    assert.equal(delegationDispatches()[2].phase, 'continue');
    const returned = service.inspect(requester.id, delegation.id);
    assert.equal(returned.status, 'returned');
    assert.equal(returned.outcome, 'completed');
    assert.equal(returned.result_references[0], 'test:delegation-scheduler');

    // The requester remains at resident-chosen rest after the result is
    // queued. Repeated scheduler reconciliation must not duplicate that
    // version-specific update notification.
    await scheduler.tick();
    const requesterAtRest = workStack.list(requester.id);
    assert.equal(requesterAtRest.mode, 'asleep');
    assert.equal(requesterAtRest.rest_kind, 'resident_choice');
    const updateItems = requesterAtRest.items.filter(item =>
      item.type === 'resident_delegation' &&
      item.payload?.delegation_id === delegation.id &&
      item.payload?.phase === 'update',
    );
    assert.equal(updateItems.length, 2, 'progress and final result each create one versioned update');
    assert.ok(updateItems.every(item => item.status === 'pending'));
    assert.equal(delegationDispatches().length, 3, 'the requester is not woken by a delegation update');

    await workStack.setMode(requester.id, 'awake', 'external_house_event');
    await scheduler.tick();
    assert.equal(delegationDispatches().length, 4);
    assert.equal(delegationDispatches()[3].resident_id, requester.id);
    assert.equal(delegationDispatches()[3].phase, 'update');
    assert.equal(requesterUpdates[0].status, 'returned');

    await scheduler.tick();
    assert.equal(delegationDispatches().length, 5);
    assert.equal(delegationDispatches()[4].resident_id, requester.id);
    assert.equal(delegationDispatches()[4].phase, 'update');
    assert.equal(requesterUpdates[1].status, 'returned');

    const finalRecipientRecord = service.inspect(recipient.id, delegation.id);
    assert.ok(finalRecipientRecord.events.some(event => event.event_type === 'accepted'));
    assert.ok(finalRecipientRecord.events.some(event => event.event_type === 'progress_updated'));
    assert.ok(finalRecipientRecord.events.some(event => event.event_type === 'result_returned'));
    assert.ok(finalRecipientRecord.events.filter(event => event.event_type === 'checkpoint_saved').length >= 3,
      'scheduler settlement links the exact House work checkpoints to the delegation history');

    const finalRecipientLifecycle = workStack.list(recipient.id);
    assert.ok(finalRecipientLifecycle.items.filter(item =>
      item.type === 'resident_delegation' &&
      item.payload?.delegation_id === delegation.id &&
      item.payload?.phase === 'continue',
    ).every(item => ['completed', 'cancelled'].includes(item.status)));
    assert.ok(workStack.list(requester.id).items.filter(item =>
      item.type === 'resident_delegation' &&
      item.payload?.delegation_id === delegation.id &&
      item.payload?.phase === 'update',
    ).every(item => item.status === 'completed'));
  } finally {
    await scheduler.stop();
  }
});
