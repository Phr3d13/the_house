import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { ResidentDelegationService } from '../src/collaboration/resident-delegation-service.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { SCHEMA_VERSION, DATABASE_MIGRATIONS } from '../src/storage/schema.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-delegation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const createResident = name => storage.createResident({
    id: name.toLowerCase().replaceAll(' ', '-'),
    name,
    system_prompt: 'Private resident prompt.',
    state: {},
  });
  const requester = createResident('Delegation Requester');
  const recipient = createResident('Delegation Specialist');
  const unrelated = createResident('Unrelated Resident');
  for (const resident of [requester, recipient, unrelated]) {
    storage.setResidentCapabilityEnabled(resident.id, 'house_resident_collaboration', true);
  }
  const conversation = storage.createConversation({
    resident_id: requester.id,
    kind: 'autonomy',
    summary: 'Private requester autonomy context',
  });
  const service = new ResidentDelegationService(storage);
  const provenance = {
    agency_cycle: true,
    conversation_id: conversation.id,
    turn_id: 'requester-turn-1',
    call_id: 'requester-call-1',
  };
  return { storage, service, requester, recipient, unrelated, conversation, provenance };
}

test('schema 1.70 creates durable delegation records and immutable history', async t => {
  const { storage } = await fixture(t);
  assert.equal(SCHEMA_VERSION, '1.76.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.70.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  for (const table of ['house_resident_delegations', 'house_resident_delegation_events']) {
    assert.ok(storage.db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name = ?').get(table));
  }
  const triggers = storage.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()
    .map(row => row.name);
  assert.ok(triggers.includes('house_resident_delegation_events_no_update'));
  assert.ok(triggers.includes('house_resident_delegation_events_no_delete'));
});

test('delegations keep requester and recipient scope, provenance, and lifecycle history', async t => {
  const { storage, service, requester, recipient, unrelated, provenance } = await fixture(t);
  const request = service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review a focused implementation proposal.',
    expected_deliverable: 'A recommendation with risks and test suggestions.',
    request_context: 'Review only the stated proposal; do not access unrelated private records.',
  }, provenance);

  assert.equal(request.status, 'requested');
  assert.equal(request.requester_resident_id, requester.id);
  assert.equal(request.recipient_resident_id, recipient.id);
  assert.equal(request.events.length, 1);
  assert.equal(request.events[0].event_type, 'requested');
  assert.deepEqual(service.listDispatchCandidates(), [{
    id: request.id, version: 1, target_resident_id: recipient.id, phase: 'request',
  }]);
  assert.equal(service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review a focused implementation proposal.',
    expected_deliverable: 'A recommendation with risks and test suggestions.',
    request_context: 'Review only the stated proposal; do not access unrelated private records.',
  }, provenance).duplicate, true);

  assert.equal(service.inspect(recipient.id, request.id).objective, request.objective);
  assert.throws(() => service.inspect(unrelated.id, request.id), /not found/i);
  assert.throws(() => service.inspect(requester.id, 'missing-delegation'), /not found/i);
  assert.deepEqual(service.list(requester.id, { direction: 'outgoing' }).map(item => item.id), [request.id]);
  assert.deepEqual(service.list(recipient.id, { direction: 'incoming' }).map(item => item.id), [request.id]);

  const clarification = service.respond(recipient.id, request.id, 'needs_clarification', 'Which proposal revision should I assess?');
  assert.equal(clarification.status, 'needs_clarification');
  assert.deepEqual(service.listDispatchCandidates(), [{
    id: request.id, version: clarification.version, target_resident_id: requester.id, phase: 'update',
  }]);
  const clarified = service.clarify(requester.id, request.id, 'Assess revision 4 only.');
  assert.equal(clarified.status, 'accepted');
  assert.deepEqual(service.listDispatchCandidates(), [{
    id: request.id, version: clarified.version, target_resident_id: recipient.id, phase: 'continue',
  }]);
  const progress = service.updateProgress(recipient.id, request.id, 'I reviewed revision 4 and identified two compatibility risks.');
  assert.equal(progress.status, 'in_progress');
  const returned = service.returnResult(recipient.id, request.id, {
    outcome: 'completed',
    result: 'The proposal is viable after addressing the compatibility risks described in the review.',
    references: ['review-note:revision-4'],
  });
  assert.equal(returned.status, 'returned');
  assert.equal(returned.outcome, 'completed');
  assert.equal(returned.result_references[0], 'review-note:revision-4');
  assert.equal(returned.events.at(-1).event_type, 'result_returned');
  assert.deepEqual(service.listDispatchCandidates(), [{
    id: request.id, version: returned.version, target_resident_id: requester.id, phase: 'update',
  }]);

  assert.throws(() => storage.db.prepare(
    "UPDATE house_resident_delegation_events SET event_type = 'changed' WHERE delegation_id = ?",
  ).run(request.id), /immutable/i);
  assert.throws(() => storage.db.prepare(
    'DELETE FROM house_resident_delegation_events WHERE delegation_id = ?',
  ).run(request.id), /immutable/i);
});

test('owner overview returns compact summaries and explicit inspection reveals the full immutable record', async t => {
  const { storage, service, requester, recipient, unrelated, provenance } = await fixture(t);
  const request = service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review the bounded implementation and identify its remaining risks.',
    expected_deliverable: 'A detailed assessment with test evidence.',
    request_context: 'Only inspect the supplied scope and do not read private records.',
  }, provenance);
  service.respond(recipient.id, request.id, 'accept', 'I will review the requested scope.');
  service.updateProgress(recipient.id, request.id, 'The review found one compatibility risk.');
  service.returnResult(recipient.id, request.id, {
    outcome: 'completed',
    result: 'The change is viable after addressing the compatibility issue.',
    references: ['review:change-17'],
  });

  storage.setResidentCapabilityEnabled(requester.id, 'house_resident_collaboration', false);
  storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', false);
  const summaries = service.listForOwner(requester.id);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].id, request.id);
  assert.equal(summaries[0].status, 'returned');
  assert.match(summaries[0].objective_summary, /^Review the bounded implementation/);
  for (const hidden of ['objective', 'expected_deliverable', 'request_context', 'progress', 'result', 'result_references', 'events']) {
    assert.equal(Object.hasOwn(summaries[0], hidden), false, hidden + ' must be omitted from owner summary');
  }

  const full = service.inspectForOwner(requester.id, request.id);
  assert.equal(full.request_context, 'Only inspect the supplied scope and do not read private records.');
  assert.equal(full.expected_deliverable, 'A detailed assessment with test evidence.');
  assert.equal(full.progress, 'The review found one compatibility risk.');
  assert.equal(full.result, 'The change is viable after addressing the compatibility issue.');
  assert.deepEqual(full.result_references, ['review:change-17']);
  assert.ok(full.events.some(event => event.event_type === 'result_returned'));
  assert.throws(() => service.inspectForOwner(unrelated.id, request.id), /not found/i);
  assert.throws(() => service.inspectForOwner(requester.id, 'missing-delegation'), /not found/i);
});

test('maximum bounded task context fits its immutable request event', async t => {
  const { service, requester, recipient, provenance } = await fixture(t);
  const created = service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'O'.repeat(4000),
    expected_deliverable: 'D'.repeat(1500),
    request_context: 'C'.repeat(8000),
  }, provenance);
  assert.equal(created.status, 'requested');
  assert.equal(created.objective.length, 4000);
  assert.equal(created.expected_deliverable.length, 1500);
  assert.equal(created.request_context.length, 8000);
});

test('delegation creation rejects missing grants, self-delegation, and non-private work provenance', async t => {
  const { storage, service, requester, recipient, provenance } = await fixture(t);
  storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', false);
  assert.throws(() => service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review the change.',
    expected_deliverable: 'A short review.',
  }, provenance), /owner-granted/i);

  storage.setResidentCapabilityEnabled(recipient.id, 'house_resident_collaboration', true);
  assert.throws(() => service.createRequest(requester.id, {
    recipient_resident_id: requester.id,
    objective: 'Review the change.',
    expected_deliverable: 'A short review.',
  }, provenance), /cannot delegate work to itself/i);

  const shared = storage.createConversation({
    resident_id: requester.id,
    kind: 'chat',
    summary: 'Not a private autonomy context',
  });
  assert.throws(() => service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review the change.',
    expected_deliverable: 'A short review.',
  }, { ...provenance, conversation_id: shared.id }), /private autonomy/i);
  assert.throws(() => service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review the change.',
    expected_deliverable: 'A short review.',
  }, { ...provenance, agency_cycle: false }), /private autonomy/i);
});

test('only the requester can cancel and terminal delegation states cannot be reopened', async t => {
  const { service, requester, recipient, provenance } = await fixture(t);
  const request = service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Check the bounded design.',
    expected_deliverable: 'A concise assessment.',
  }, provenance);
  assert.throws(() => service.cancel(recipient.id, request.id, 'No longer needed'), /only the requester/i);
  const cancelled = service.cancel(requester.id, request.id, 'The design changed.');
  assert.equal(cancelled.status, 'cancelled');
  assert.throws(() => service.respond(recipient.id, request.id, 'accept'), /no longer awaiting/i);
});


test('resident collaboration capability queues an identifier-only private work item', async t => {
  const { storage, requester, recipient, provenance } = await fixture(t);
  const stack = new ResidentWorkStack({ storage });
  const executor = new ToolExecutor({ storage, workStack: stack });
  const result = await executor.executeResidentCapability(
    requester.id,
    'house_resident_collaboration',
    {
      action: 'create_request',
      recipient_resident_id: recipient.id,
      objective: 'Review one bounded design proposal.',
      expected_deliverable: 'A concise risk assessment and recommended tests.',
      request_context: 'Only assess the supplied proposal. Do not inspect unrelated private records.',
    },
    createResidentPrincipal(requester.id),
    null,
    provenance,
  );
  assert.equal(result.success, true, result.error);
  assert.equal(result.data.status, 'requested');
  const queued = stack.list(recipient.id).items.find(item =>
    item.type === 'resident_delegation' &&
    item.payload?.delegation_id === result.data.id,
  );
  assert.ok(queued);
  assert.deepEqual(Object.keys(queued.payload).sort(), ['delegation_id', 'phase', 'version']);
  assert.equal(JSON.stringify(queued).includes('Only assess the supplied proposal'), false);
  assert.equal(JSON.stringify(queued).includes('risk assessment'), false);
  const requestRecord = executor.delegationService.inspect(recipient.id, result.data.id);
  assert.ok(requestRecord.events.some(event =>
    event.event_type === 'work_item_queued' &&
    event.details.work_item_id === queued.id &&
    event.actor_resident_id === requester.id
  ));

  const recipientConversation = storage.createConversation({
    resident_id: recipient.id,
    kind: 'autonomy',
    summary: 'Private specialist autonomy context',
  });
  const recipientProvenance = {
    agency_cycle: true,
    conversation_id: recipientConversation.id,
    turn_id: 'specialist-turn-1',
    call_id: 'specialist-call-1',
  };
  const accepted = await executor.executeResidentCapability(
    recipient.id, 'house_resident_collaboration',
    { action: 'accept', delegation_id: result.data.id, response: 'I can assess this bounded proposal.' },
    createResidentPrincipal(recipient.id), null, recipientProvenance,
  );
  assert.equal(accepted.success, true, accepted.error);
  assert.equal(accepted.data.status, 'accepted');
  assert.equal(executor.delegationService.canWorkOn(recipient.id, result.data.id, 'request'), false);
  assert.equal(executor.delegationService.canWorkOn(recipient.id, result.data.id, 'continue'), true);

  const progress = await executor.executeResidentCapability(
    recipient.id, 'house_resident_collaboration',
    { action: 'update_progress', delegation_id: result.data.id, progress: 'Reviewed the stated proposal and identified two risks.' },
    createResidentPrincipal(recipient.id), null,
    { ...recipientProvenance, turn_id: 'specialist-turn-2', call_id: 'specialist-call-2' },
  );
  assert.equal(progress.success, true, progress.error);
  assert.equal(progress.data.status, 'in_progress');
  assert.ok(stack.list(recipient.id).items.some(item =>
    item.type === 'resident_delegation' &&
    item.payload?.delegation_id === result.data.id &&
    item.payload?.phase === 'continue' &&
    item.payload?.version === progress.data.version
  ));
});
