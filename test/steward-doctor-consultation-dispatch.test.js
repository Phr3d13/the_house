import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { hasDoctorConfidentiality } from '../src/security/doctor-confidentiality.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-steward-doctor-dispatch-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForStewardDoctorDispatchTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  server.toolExecutor.workStack = new ResidentWorkStack({ storage: server.storage });
  return server;
}

function createResident(server, name) {
  return server.storage.createResident({
    id: randomUUID(),
    name,
    system_prompt: 'Test-only role resident prompt.',
    state: {},
  });
}

test('Steward dispatches a packet-only Doctor work item and receives the bounded advice back through its role record', async t => {
  const server = await startIsolatedServer(t);
  const { storage, toolExecutor, issueManager } = server;
  const steward = createResident(server, 'Dispatch Steward');
  const doctor = createResident(server, 'Dispatch Doctor');
  const stewardRole = storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Owns House operational decisions.',
  });
  const doctorRole = storage.createRole({
    slug: 'house-doctor',
    name: 'House Doctor',
    charter: 'Provides independent, confidential operational advice.',
  });
  storage.assignResidentToRole(stewardRole.id, steward.id, 'house-owner');
  storage.assignResidentToRole(doctorRole.id, doctor.id, 'house-owner');
  storage.setResidentCapabilityEnabled(steward.id, 'house_steward', true);
  storage.setResidentCapabilityEnabled(doctor.id, 'house_doctor', true);

  const stewardConversation = storage.createConversation({
    resident_id: steward.id, kind: 'autonomy', summary: 'Private Steward autonomy context',
  });
  const doctorConversation = storage.createConversation({
    resident_id: doctor.id, kind: 'autonomy', summary: 'Private Doctor autonomy context',
  });

  const issueEvent = {
    schema_version: 1,
    event_id: 'steward-doctor-dispatch:issue-opened',
    type: 'house.issue.opened',
    turn_id: 'health:storage',
    resident_id: 'house',
    timestamp: '2026-12-25T12:00:00.000Z',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    data: {
      issue: {
        issue_id: 'health:storage',
        revision: 1,
        source: 'host_health',
        subsystem: 'storage',
        title: 'Storage capacity constrained',
        summary: 'Free space is below the configured operational threshold.',
        status: 'owner_action_required',
        observed_status: 'degraded',
        severity: 'warning',
        owner_action_required: false,
        owner_action: null,
        first_seen_at: '2026-12-25T11:59:00.000Z',
        last_seen_at: '2026-12-25T12:00:00.000Z',
        last_updated_at: '2026-12-25T12:00:00.000Z',
        private_sentinel: 'must-not-enter-the-Doctor-packet',
      },
    },
  };
  const cursor = storage.appendHouseRuntimeEvent(issueEvent);
  storage.advanceRoleReviewCheckpoint(stewardRole.id, steward.id, {
    reviewed_through_cursor: cursor,
    reviewed_through_event_id: issueEvent.event_id,
    expected_revision: 0,
    reviewed_event_ids: [issueEvent.event_id],
  });
  issueManager.getSnapshot = () => ({
    status: 'owner_action_required',
    journal_available: true,
    history_complete: true,
    latest_assessment_at: issueEvent.timestamp,
    active_issue_count: 1,
    owner_action_required_count: 0,
    issues: [{
      issue_id: 'health:storage',
      source: 'host_health',
      subsystem: 'storage',
      title: 'Storage capacity constrained',
      summary: 'Free space is below the configured operational threshold.',
      status: 'owner_action_required',
      observed_status: 'degraded',
      severity: 'warning',
      owner_action_required: false,
      owner_action: null,
      first_seen_at: issueEvent.timestamp,
      last_seen_at: issueEvent.timestamp,
      last_updated_at: issueEvent.timestamp,
      revision: 1,
      journal_state: 'durable',
    }],
    recently_resolved: [],
    coverage: { event_journal: true },
  });

  const decisionArgs = {
    action: 'record_decision',
    role_id: stewardRole.id,
    issue_id: 'health:storage',
    issue_revision: 1,
    source_event_ids: [issueEvent.event_id],
    decision: 'request_doctor_review',
    rationale: 'Request an independent view before choosing the next safe operational step.',
    authority_basis: 'The Steward charter permits specialist advice while retaining the decision.',
    planned_action: 'Review the Doctor assessment and decide whether further investigation is warranted.',
    doctor_role_id: doctorRole.id,
    consultation_question: 'Does this evidence justify another bounded read-only measurement before a remediation decision?',
  };
  const stewardProvenance = {
    agency_cycle: true,
    conversation_id: stewardConversation.id,
    house_native_runtime: true,
    turn_id: 'steward-consultation-turn',
    call_id: 'steward-consultation-call',
  };

  const request = await toolExecutor.executeResidentCapability(
    steward.id, 'house_steward', decisionArgs,
    createResidentPrincipal(steward.id), null, stewardProvenance,
  );
  assert.equal(request.success, true, request.error);
  assert.equal(request.data.decision, 'request_doctor_review');
  assert.equal(request.data.doctor_consultation.question, decisionArgs.consultation_question);
  assert.equal(request.data.doctor_consultation.status, 'pending');
  assert.equal(request.data.doctor_consultation_dispatch.status, 'queued');
  const consultationId = request.data.doctor_consultation.id;

  const doctorLifecycle = toolExecutor.workStack.list(doctor.id);
  const doctorPage = doctorLifecycle.items.find(item => item.id === `doctor-consultation:${consultationId}`);
  assert.ok(doctorPage);
  assert.equal(doctorPage.type, 'doctor_consultation');
  assert.equal(doctorPage.payload.page_kind, 'steward_doctor_consultation');
  assert.equal(doctorPage.payload.consultation_id, consultationId);
  assert.equal(doctorPage.payload.doctor_role_id, doctorRole.id);
  assert.deepEqual(Object.keys(doctorPage.payload).sort(), [
    'consultation_id', 'decision_id', 'doctor_role_id', 'page_kind', 'steward_role_id',
  ].sort());
  assert.equal(JSON.stringify(doctorPage).includes('must-not-enter-the-Doctor-packet'), false);
  assert.equal(JSON.stringify(doctorPage).includes(decisionArgs.consultation_question), false);

  const duplicateRequest = await toolExecutor.executeResidentCapability(
    steward.id, 'house_steward', decisionArgs,
    createResidentPrincipal(steward.id), null, stewardProvenance,
  );
  assert.equal(duplicateRequest.success, true, duplicateRequest.error);
  assert.equal(duplicateRequest.data.duplicate, true);
  assert.equal(duplicateRequest.data.doctor_consultation_dispatch.status, 'already_queued');
  assert.equal(
    toolExecutor.workStack.list(doctor.id).items.filter(item => item.id === doctorPage.id).length,
    1,
    'a response-lost retry must not create a second Doctor request',
  );

  const claimedDoctorPage = await toolExecutor.workStack.claimNext(doctor.id, { workItemId: doctorPage.id });
  assert.equal(claimedDoctorPage.status, 'claimed');
  const doctorProvenance = {
    agency_cycle: true,
    house_native_runtime: true,
    conversation_id: doctorConversation.id,
    turn_id: 'doctor-consultation-read-turn',
    call_id: 'doctor-consultation-read-call',
    lifecycle_work_item: claimedDoctorPage,
  };

  const privateChatCannotReadPacket = await toolExecutor.executeResidentCapability(
    doctor.id, 'house_doctor',
    { action: 'consultation', consultation_id: consultationId },
    createResidentPrincipal(doctor.id), null, {
      ...doctorProvenance,
      lifecycle_work_item: null,
    },
  );
  assert.equal(privateChatCannotReadPacket.success, false);
  assert.equal(privateChatCannotReadPacket.not_executed, true);

  const wrongPacket = await toolExecutor.executeResidentCapability(
    doctor.id, 'house_doctor',
    { action: 'consultation', consultation_id: 'another-consultation' },
    createResidentPrincipal(doctor.id), null, doctorProvenance,
  );
  assert.equal(wrongPacket.success, false);
  assert.equal(wrongPacket.not_executed, true);

  const packetResult = await toolExecutor.executeResidentCapability(
    doctor.id, 'house_doctor',
    { action: 'consultation', consultation_id: consultationId },
    createResidentPrincipal(doctor.id), null, doctorProvenance,
  );
  assert.equal(packetResult.success, true, packetResult.error);
  assert.equal(packetResult.data.question, decisionArgs.consultation_question);
  assert.equal(packetResult.data.case_packet.issue.issue_id, 'health:storage');
  assert.equal(packetResult.data.case_packet.decision.decision, 'request_doctor_review');
  assert.equal(JSON.stringify(packetResult.data).includes('must-not-enter-the-Doctor-packet'), false);
  assert.equal(JSON.stringify(packetResult.data).includes(steward.id), false);
  assert.equal(JSON.stringify(packetResult.data).includes(doctor.id), false);

  const unrelatedDoctorAction = await toolExecutor.executeResidentCapability(
    doctor.id, 'house_doctor',
    { action: 'inspect', resident_id: steward.id },
    createResidentPrincipal(doctor.id), null, doctorProvenance,
  );
  assert.equal(unrelatedDoctorAction.success, false);
  assert.equal(unrelatedDoctorAction.not_executed, true);

  const unrelatedCapability = await toolExecutor.executeResidentCapability(
    doctor.id, 'house_save_memory',
    { type: 'working_note', content: 'This must remain forbidden during Doctor consultation.' },
    createResidentPrincipal(doctor.id), null, doctorProvenance,
  );
  assert.equal(unrelatedCapability.success, false);
  assert.equal(unrelatedCapability.not_executed, true);

  const responseArgs = {
    action: 'respond_consultation',
    consultation_id: consultationId,
    response_type: 'challenge',
    assessment: 'The evidence shows constrained storage but does not establish that deleting scratch is the safest next step.',
    recommendation: 'Collect one additional bounded read-only measurement before selecting remediation.',
    confidence: 'medium',
    evidence_event_ids: [issueEvent.event_id],
    risk_notes: ['Do not assume scratch is the only contributor to the capacity issue.'],
  };
  const responseProvenance = {
    ...doctorProvenance,
    turn_id: 'doctor-consultation-response-turn',
    call_id: 'doctor-consultation-response-call',
  };
  const responseResult = await toolExecutor.executeResidentCapability(
    doctor.id, 'house_doctor', responseArgs,
    createResidentPrincipal(doctor.id), null, responseProvenance,
  );
  assert.equal(responseResult.success, true, responseResult.error);
  assert.equal(responseResult.data.response.response_type, 'challenge');
  assert.equal(responseResult.data.patient_records_accessed, false);
  assert.equal(responseResult.data.action_authority_granted, false);
  assert.equal(responseResult.data.steward_follow_up.status, 'queued');

  const stewardFollowUp = toolExecutor.workStack.list(steward.id).items.find(
    item => item.id === `steward-doctor-response:${consultationId}`,
  );
  assert.ok(stewardFollowUp);
  assert.equal(stewardFollowUp.type, 'steward_doctor_response');
  assert.deepEqual(Object.keys(stewardFollowUp.payload).sort(), [
    'consultation_id', 'decision_id', 'steward_role_id',
  ].sort());
  assert.equal(JSON.stringify(stewardFollowUp).includes(responseArgs.assessment), false);
  assert.equal(JSON.stringify(stewardFollowUp).includes(responseArgs.recommendation), false);

  const stewardOverview = await toolExecutor.executeResidentCapability(
    steward.id, 'house_steward', { action: 'overview' },
    createResidentPrincipal(steward.id), null, {
      agency_cycle: true,
      conversation_id: stewardConversation.id,
      turn_id: 'steward-response-review-turn',
      call_id: 'steward-response-review-call',
    },
  );
  assert.equal(stewardOverview.success, true, stewardOverview.error);
  const reviewedDecision = stewardOverview.data.decisions.find(item => item.id === request.data.id);
  assert.equal(reviewedDecision.doctor_consultation.id, consultationId);
  assert.equal(reviewedDecision.doctor_consultation.status, 'answered');
  assert.equal(reviewedDecision.doctor_consultation.response.response_type, 'challenge');
  assert.equal(reviewedDecision.doctor_consultation.response.assessment, responseArgs.assessment);
  assert.equal(reviewedDecision.doctor_consultation.response.recommendation, responseArgs.recommendation);
  assert.deepEqual(reviewedDecision.doctor_consultation.response.evidence_event_ids, [issueEvent.event_id]);
  assert.equal(Object.hasOwn(reviewedDecision.doctor_consultation, 'case_packet'), false);

  const retryDispatch = await toolExecutor.executeResidentCapability(
    steward.id, 'house_steward',
    { action: 'dispatch_doctor_consultation', consultation_id: consultationId },
    createResidentPrincipal(steward.id), null, {
      agency_cycle: true,
      conversation_id: stewardConversation.id,
      turn_id: 'steward-consultation-redelivery-turn',
      call_id: 'steward-consultation-redelivery-call',
    },
  );
  assert.equal(retryDispatch.success, true, retryDispatch.error);
  assert.equal(retryDispatch.data.dispatch_status, 'already_answered');
  assert.equal(retryDispatch.data.work_item_id, null);
  assert.equal(retryDispatch.data.duplicate, true);

  const replacementSteward = createResident(server, 'Replacement Dispatch Steward');
  storage.endCurrentRoleAssignment(stewardRole.id, 'house-owner', 'Steward handoff');
  storage.assignResidentToRole(stewardRole.id, replacementSteward.id, 'house-owner');
  storage.setResidentCapabilityEnabled(replacementSteward.id, 'house_steward', true);
  const replacementStewardConversation = storage.createConversation({
    resident_id: replacementSteward.id,
    kind: 'autonomy',
    summary: 'Replacement Steward private autonomy context',
  });
  const redispatchResponses = await toolExecutor.executeResidentCapability(
    replacementSteward.id, 'house_steward',
    { action: 'dispatch_doctor_responses' },
    createResidentPrincipal(replacementSteward.id), null, {
      agency_cycle: true,
      conversation_id: replacementStewardConversation.id,
      house_native_runtime: true,
      turn_id: 'replacement-steward-response-dispatch-turn',
      call_id: 'replacement-steward-response-dispatch-call',
    },
  );
  assert.equal(redispatchResponses.success, true, redispatchResponses.error);
  assert.equal(redispatchResponses.data.responses_found, 1);
  assert.equal(redispatchResponses.data.results[0].dispatch_status, 'queued');
  const replacementNotice = toolExecutor.workStack.list(replacementSteward.id).items.find(
    item => item.id === `steward-doctor-response:${consultationId}`,
  );
  assert.ok(replacementNotice);
  assert.equal(replacementNotice.payload.consultation_id, consultationId);
  assert.equal(JSON.stringify(replacementNotice).includes(responseArgs.assessment), false);

  // A resident may hold both roles, but a Steward response notice must not
  // become a Doctor maintenance context through that second appointment.
  storage.endCurrentRoleAssignment(doctorRole.id, 'house-owner', 'Multi-role boundary test');
  storage.assignResidentToRole(doctorRole.id, replacementSteward.id, 'house-owner');
  storage.setResidentCapabilityEnabled(replacementSteward.id, 'house_doctor', true);
  const claimedStewardNotice = await toolExecutor.workStack.claimNext(
    replacementSteward.id, { workItemId: replacementNotice.id },
  );
  assert.equal(claimedStewardNotice.status, 'claimed');
  const multiRoleProvenance = {
    agency_cycle: true,
    house_native_runtime: true,
    conversation_id: replacementStewardConversation.id,
    turn_id: 'multi-role-steward-notice-turn',
    call_id: 'multi-role-steward-notice-call',
    lifecycle_work_item: claimedStewardNotice,
  };
  const DoctorFromStewardNotice = await toolExecutor.executeResidentCapability(
    replacementSteward.id, 'house_doctor',
    { action: 'overview' },
    createResidentPrincipal(replacementSteward.id), null, multiRoleProvenance,
  );
  assert.equal(DoctorFromStewardNotice.success, false);
  assert.equal(DoctorFromStewardNotice.not_executed, true);

  storage.setResidentCapabilityEnabled(doctor.id, 'house_doctor', false);
  assert.equal(hasDoctorConfidentiality(storage, doctor.id), true,
    'confidentiality remains after grant revocation while consultation records/work remain');
});
