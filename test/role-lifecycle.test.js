import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.js';
import { classifyCapabilityRecoveryAttempt, RECOVERY_ATTEMPT_CLASSIFICATIONS } from '../src/tool/recovery-coordinator.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-role-lifecycle-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForRoleTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  return { server, baseUrl };
}

function createResident(server, name) {
  return server.storage.createResident({
    id: randomUUID(),
    name,
    system_prompt: 'Test-only resident prompt.',
    state: {},
  });
}

async function request(baseUrl, path, { method = 'GET', body, apiKey = TEST_OWNER_API_KEY } = {}) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

test('schema 1.53 creates durable role, office, appointment, and audit records', () => {
  assert.equal(SCHEMA_VERSION, '1.72.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.53.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_roles/);
  assert.match(migration.up, /CREATE TABLE house_role_offices/);
  assert.match(migration.up, /CREATE TABLE house_role_assignments/);
  assert.match(migration.up, /CREATE TABLE house_role_events/);
});

test('schema 1.60 adds append-only role-owned Steward decision records', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.60.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_role_steward_decisions/);
  assert.match(migration.up, /UNIQUE\(role_id, originating_turn_id, originating_call_id\)/);
  assert.match(migration.up, /verification_status TEXT NOT NULL DEFAULT 'not_started'/);
  assert.match(migration.up, /FOREIGN KEY \(role_id\) REFERENCES house_roles\(id\)/);
});

test('schema 1.61 stores immutable canonical Steward verification observations', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.61.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_role_steward_decision_verifications/);
  assert.match(migration.up, /UNIQUE\(decision_id, event_id\)/);
  assert.match(migration.up, /house_role_steward_verifications_no_update/);
  assert.match(migration.up, /house_role_steward_verifications_no_delete/);
});

test('schema 1.62 stores immutable decision-linked Steward follow-through receipts', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.62.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_role_steward_follow_through/);
  assert.match(migration.up, /runbook_id TEXT NOT NULL CHECK\(runbook_id = 'prune_expired_disposable_space_scratch'\)/);
  assert.match(migration.up, /UNIQUE\(decision_id, runbook_id\)/);
  assert.match(migration.up, /Steward follow-through receipts are immutable/);
});


test('schema 1.71 stores immutable Steward retrospectives and durable issue taxonomy', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.71.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /ADD COLUMN issue_source TEXT/);
  assert.match(migration.up, /ADD COLUMN issue_subsystem TEXT/);
  assert.match(migration.up, /CREATE TABLE house_role_steward_retrospectives/);
  assert.match(migration.up, /verification_id TEXT NOT NULL UNIQUE/);
  assert.match(migration.up, /house_role_steward_retrospectives_no_update/);
  assert.match(migration.up, /house_role_steward_retrospectives_no_delete/);
});

test('schema 1.72 stores bounded Steward improvement proposals and immutable review history', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.72.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_role_steward_improvement_proposals/);
  assert.match(migration.up, /pending_owner_review/);
  assert.match(migration.up, /accepted_for_planning/);
  assert.match(migration.up, /CREATE TABLE house_role_steward_improvement_events/);
  assert.match(migration.up, /house_role_steward_improvement_events_no_update/);
  assert.match(migration.up, /house_role_steward_improvement_events_no_delete/);
  assert.match(migration.up, /house_role_steward_improvement_proposals_content_immutable/);
});

test('Steward Doctor consultations persist a bounded confidential packet and one independent response', async t => {
  const { server } = await startIsolatedServer(t);
  const steward = createResident(server, 'Consultation Steward');
  const doctor = createResident(server, 'Consultation Doctor');
  const stewardRole = server.storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Owns House operational review and decisions.',
  });
  const doctorRole = server.storage.createRole({
    slug: 'house-doctor',
    name: 'House Doctor',
    charter: 'Provides independent confidential operational advice.',
  });
  server.storage.assignResidentToRole(stewardRole.id, steward.id, 'house-owner');
  server.storage.assignResidentToRole(doctorRole.id, doctor.id, 'house-owner');

  const issueEvent = {
    schema_version: 1,
    event_id: 'steward-doctor-consultation:issue-opened',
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
        private_sentinel: 'must-not-enter-the-case-packet',
      },
    },
  };
  const cursor = server.storage.appendHouseRuntimeEvent(issueEvent);
  server.storage.advanceRoleReviewCheckpoint(stewardRole.id, steward.id, {
    reviewed_through_cursor: cursor,
    reviewed_through_event_id: issueEvent.event_id,
    expected_revision: 0,
    reviewed_event_ids: [issueEvent.event_id],
  });
  const decision = server.storage.recordRoleStewardDecision(stewardRole.id, steward.id, {
    issue_id: 'health:storage',
    issue_revision: 1,
    source_event_ids: [issueEvent.event_id],
    decision: 'request_doctor_review',
    rationale: 'The storage evidence warrants an independent assessment before further action.',
    authority_basis: 'The Steward charter permits confidential specialist advice but retains operational decision authority.',
    planned_action: 'Use the Doctor assessment to decide whether another bounded investigation is warranted.',
    turn_id: 'steward-doctor-decision-turn',
    call_id: 'steward-doctor-decision-call',
  });

  const consultationInput = {
    decision_id: decision.id,
    doctor_role_id: doctorRole.id,
    question: 'Does the current evidence justify any further bounded investigation before considering a permanent fix?',
    turn_id: 'steward-doctor-request-turn',
    call_id: 'steward-doctor-request-call',
  };
  assert.throws(
    () => server.storage.recordRoleStewardDoctorConsultation(stewardRole.id, steward.id, consultationInput),
    error => error.code === 'DOCTOR_HOLDER_REQUIRED',
    'the Doctor must have an explicit grant as well as a current appointment',
  );
  server.storage.setResidentCapabilityEnabled(doctor.id, 'house_doctor', true);

  const consultation = server.storage.recordRoleStewardDoctorConsultation(
    stewardRole.id, steward.id, consultationInput,
  );
  assert.equal(consultation.duplicate, false);
  assert.equal(consultation.steward_role_id, stewardRole.id);
  assert.equal(consultation.doctor_role_id, doctorRole.id);
  assert.equal(consultation.decision_id, decision.id);
  assert.equal(consultation.issue_id, 'health:storage');
  assert.equal(consultation.issue_revision, 1);
  assert.match(consultation.case_packet_sha256, /^[a-f0-9]{64}$/);
  assert.equal(
    consultation.case_packet_sha256,
    createHash('sha256').update(JSON.stringify(consultation.case_packet)).digest('hex'),
  );
  assert.deepEqual(consultation.source_event_ids, [issueEvent.event_id]);
  assert.deepEqual(consultation.case_packet.evidence.map(item => item.event_id), [issueEvent.event_id]);
  assert.equal(consultation.case_packet.issue.issue_id, 'health:storage');
  assert.equal(consultation.case_packet.decision.decision, 'request_doctor_review');
  assert.equal(JSON.stringify(consultation.case_packet).includes('must-not-enter-the-case-packet'), false);
  assert.equal(JSON.stringify(consultation.case_packet).includes(steward.id), false);
  assert.equal(JSON.stringify(consultation.case_packet).includes(doctor.id), false);
  assert.deepEqual(
    Object.keys(consultation.case_packet.issue).sort(),
    ['issue_id', 'revision', 'title', 'summary', 'status', 'observed_status', 'severity',
      'owner_action_required', 'owner_action', 'first_seen_at', 'last_seen_at', 'last_updated_at'].sort(),
  );
  assert.equal(
    server.storage.getRoleStewardDoctorConsultation(consultation.id, stewardRole.id).id,
    consultation.id,
  );
  assert.equal(
    server.storage.getRoleDoctorConsultation(consultation.id, doctorRole.id).id,
    consultation.id,
  );
  assert.equal(server.storage.getRoleStewardDoctorConsultation(consultation.id, doctorRole.id), null,
    'the Doctor role cannot read the Steward-side projection by substituting its role ID');
  assert.equal(server.storage.getRoleDoctorConsultation(consultation.id, stewardRole.id), null,
    'the Steward role cannot read the Doctor-side projection by substituting its role ID');
  assert.equal(server.storage.getRoleDoctorConsultationResponse(consultation.id, stewardRole.id), null);
  assert.equal(server.storage.listRoleDoctorConsultations(doctorRole.id).length, 1);
  assert.equal(server.storage.listRoleStewardDoctorConsultations(stewardRole.id).length, 1);

  const duplicateConsultation = server.storage.recordRoleStewardDoctorConsultation(
    stewardRole.id, steward.id, consultationInput,
  );
  assert.equal(duplicateConsultation.duplicate, true);
  assert.equal(duplicateConsultation.id, consultation.id);
  assert.throws(
    () => server.storage.recordRoleStewardDoctorConsultation(stewardRole.id, steward.id, {
      ...consultationInput,
      question: 'Change the question under the same invocation identity.',
    }),
    error => error.code === 'STEWARD_DOCTOR_CONSULTATION_IDEMPOTENCY_CONFLICT',
  );

  const replacementDoctor = createResident(server, 'Replacement Consultation Doctor');
  server.storage.endCurrentRoleAssignment(doctorRole.id, 'house-owner', 'Doctor appointment handoff');
  server.storage.assignResidentToRole(doctorRole.id, replacementDoctor.id, 'house-owner');
  server.storage.setResidentCapabilityEnabled(replacementDoctor.id, 'house_doctor', true);

  const responseInput = {
    consultation_id: consultation.id,
    response_type: 'challenge',
    assessment: 'The evidence confirms constrained capacity but does not yet establish that deleting more content is the safest next step.',
    recommendation: 'Gather one additional bounded measurement before selecting a permanent remediation.',
    confidence: 'medium',
    evidence_event_ids: [issueEvent.event_id],
    risk_notes: ['Do not infer that disposable scratch is the only contributor to storage pressure.'],
    turn_id: 'doctor-consultation-response-turn',
    call_id: 'doctor-consultation-response-call',
  };
  assert.throws(
    () => server.storage.recordRoleDoctorConsultationResponse(
      doctorRole.id, doctor.id, responseInput,
    ),
    error => error.code === 'DOCTOR_HOLDER_REQUIRED',
    'the former holder cannot answer after the appointment changes',
  );
  assert.throws(
    () => server.storage.recordRoleDoctorConsultationResponse(
      doctorRole.id, replacementDoctor.id, {
        ...responseInput, evidence_event_ids: ['not-in-this-packet'],
      },
    ),
    error => error.code === 'DOCTOR_CONSULTATION_EVIDENCE_INVALID',
  );

  const response = server.storage.recordRoleDoctorConsultationResponse(
    doctorRole.id, replacementDoctor.id, responseInput,
  );
  assert.equal(response.duplicate, false);
  assert.equal(response.consultation_id, consultation.id);
  assert.equal(response.doctor_role_id, doctorRole.id);
  assert.equal(response.responded_by_resident_id, replacementDoctor.id);
  assert.equal(response.response_type, 'challenge');
  assert.equal(response.confidence, 'medium');
  assert.deepEqual(response.evidence_event_ids, [issueEvent.event_id]);
  assert.equal(server.storage.listRoleDoctorConsultations(doctorRole.id).length, 0);
  assert.equal(server.storage.listRoleDoctorConsultations(doctorRole.id, { status: 'answered' }).length, 1);
  assert.equal(
    server.storage.getRoleStewardDoctorConsultation(consultation.id, stewardRole.id).response.id,
    response.id,
    'the Steward can retrieve the response through its own role-scoped consultation',
  );

  const duplicateResponse = server.storage.recordRoleDoctorConsultationResponse(
    doctorRole.id, replacementDoctor.id, responseInput,
  );
  assert.equal(duplicateResponse.duplicate, true);
  assert.equal(duplicateResponse.id, response.id);
  assert.throws(
    () => server.storage.recordRoleDoctorConsultationResponse(doctorRole.id, replacementDoctor.id, {
      ...responseInput,
      assessment: 'Altered assessment under the same invocation identity.',
    }),
    error => error.code === 'DOCTOR_CONSULTATION_RESPONSE_IDEMPOTENCY_CONFLICT',
  );
  assert.throws(
    () => server.storage.recordRoleDoctorConsultationResponse(doctorRole.id, replacementDoctor.id, {
      ...responseInput,
      turn_id: 'doctor-consultation-second-response-turn',
      call_id: 'doctor-consultation-second-response-call',
    }),
    error => error.code === 'DOCTOR_CONSULTATION_ALREADY_ANSWERED',
  );

  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_steward_doctor_consultations SET question = ? WHERE id = ?',
    ).run('mutated', consultation.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_steward_doctor_consultations WHERE id = ?',
    ).run(consultation.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_doctor_consultation_responses SET assessment = ? WHERE id = ?',
    ).run('mutated', response.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_doctor_consultation_responses WHERE id = ?',
    ).run(response.id),
    /immutable/,
  );
});


test('Steward retrospectives require reviewed canonical verification and provide exact-taxonomy precedents to the Doctor', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const steward = createResident(server, 'Retrospective Steward');
  const doctor = createResident(server, 'Retrospective Doctor');
  const stewardRole = server.storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Owns evidence-based House operational review and institutional learning.',
  });
  const doctorRole = server.storage.createRole({
    slug: 'house-doctor',
    name: 'House Doctor',
    charter: 'Provides separate confidential specialist assessment.',
  });
  server.storage.assignResidentToRole(stewardRole.id, steward.id, 'house-owner');
  server.storage.assignResidentToRole(doctorRole.id, doctor.id, 'house-owner');
  server.storage.setResidentCapabilityEnabled(steward.id, 'house_steward', true);
  server.storage.setResidentCapabilityEnabled(doctor.id, 'house_doctor', true);

  const event = (eventId, type, issueId, revision, status, observedStatus, title) => ({
    schema_version: 1,
    event_id: eventId,
    type,
    turn_id: issueId,
    resident_id: 'house',
    timestamp: new Date(Date.UTC(2026, 11, 26, revision)).toISOString(),
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    data: {
      issue: {
        issue_id: issueId,
        source: 'host_health',
        subsystem: 'storage',
        revision,
        title,
        summary: `Bounded test evidence for ${issueId}.`,
        status,
        observed_status: observedStatus,
        severity: 'warning',
        owner_action_required: false,
        owner_action: null,
        first_seen_at: '2026-12-26T12:00:00.000Z',
        last_seen_at: '2026-12-26T12:00:00.000Z',
        last_updated_at: '2026-12-26T12:00:00.000Z',
      },
    },
  });

  const opened = event(
    'steward-retrospective:storage-opened',
    'house.issue.opened',
    'health:storage',
    1,
    'active',
    'degraded',
    'Storage capacity constrained',
  );
  const openedCursor = server.storage.appendHouseRuntimeEvent(opened);
  const reviewed = server.storage.advanceRoleReviewCheckpoint(stewardRole.id, steward.id, {
    reviewed_through_cursor: openedCursor,
    reviewed_through_event_id: opened.event_id,
    expected_revision: 0,
    reviewed_event_ids: [opened.event_id],
  });
  const decision = server.storage.recordRoleStewardDecision(stewardRole.id, steward.id, {
    issue_id: 'health:storage',
    issue_revision: 1,
    source_event_ids: [opened.event_id],
    decision: 'continue_investigation',
    rationale: 'The canonical storage assessment needs another bounded measurement.',
    authority_basis: 'The Steward charter permits evidence review and bounded investigation.',
    planned_action: 'Gather a later canonical measurement and verify the issue outcome.',
    turn_id: 'retrospective-decision-turn',
    call_id: 'retrospective-decision-call',
  });
  assert.equal(decision.issue_source, 'host_health');
  assert.equal(decision.issue_subsystem, 'storage');
  assert.equal(decision.issue_title, 'Storage capacity constrained');

  const resolved = event(
    'steward-retrospective:storage-resolved',
    'house.issue.resolved',
    'health:storage',
    2,
    'resolved',
    'healthy',
    'Storage capacity restored',
  );
  const resolvedCursor = server.storage.appendHouseRuntimeEvent(resolved);
  const verificationRecords = server.storage.recordRoleStewardDecisionVerificationFromIssueEvent(resolved.event_id);
  assert.equal(verificationRecords.length, 1);
  const verification = verificationRecords[0];
  assert.equal(verification.status, 'verified');
  assert.deepEqual(
    server.storage.listRoleStewardRetrospectiveCandidates(stewardRole.id).map(item => item.verification_id),
    [],
    'verification is not eligible until its canonical event is covered by the reviewed-through checkpoint',
  );

  const retrospectiveInput = {
    decision_id: decision.id,
    verification_id: verification.id,
    outcome: 'verified',
    summary: 'House recorded a healthy resolution after the evidence-linked decision.',
    lesson: 'For storage pressure, retain the distinction between measured capacity recovery and proof that a particular cleanup caused it.',
    follow_up: 'Keep checking capacity trends before considering any broader permanent remediation.',
    supporting_event_ids: [opened.event_id, resolved.event_id],
    turn_id: 'retrospective-record-turn',
    call_id: 'retrospective-record-call',
  };
  assert.throws(
    () => server.storage.recordRoleStewardRetrospective(stewardRole.id, steward.id, retrospectiveInput),
    error => error.code === 'STEWARD_RETROSPECTIVE_REVIEW_REQUIRED',
  );
  const advanced = server.storage.advanceRoleReviewCheckpoint(stewardRole.id, steward.id, {
    reviewed_through_cursor: resolvedCursor,
    reviewed_through_event_id: resolved.event_id,
    expected_revision: reviewed.revision,
    reviewed_event_ids: [resolved.event_id],
  });
  assert.equal(advanced.reviewed_through_cursor, resolvedCursor);

  const retrospective = server.storage.recordRoleStewardRetrospective(
    stewardRole.id, steward.id, retrospectiveInput,
  );
  assert.equal(retrospective.duplicate, false);
  assert.equal(retrospective.outcome, 'verified');
  assert.equal(retrospective.verification_id, verification.id);
  assert.deepEqual(retrospective.supporting_event_ids, [opened.event_id, resolved.event_id]);
  assert.deepEqual(
    server.storage.listRoleStewardRetrospectiveCandidates(stewardRole.id),
    [],
    'a recorded retrospective removes that verification from the pending retrospective queue',
  );
  assert.equal(
    server.storage.recordRoleStewardRetrospective(stewardRole.id, steward.id, retrospectiveInput).duplicate,
    true,
    'the same turn/call invocation is idempotent',
  );
  assert.throws(
    () => server.storage.recordRoleStewardRetrospective(stewardRole.id, steward.id, {
      ...retrospectiveInput,
      turn_id: 'different-retrospective-turn',
      call_id: 'different-retrospective-call',
    }),
    error => error.code === 'STEWARD_RETROSPECTIVE_EXISTS',
    'one canonical verification cannot receive multiple immutable retrospectives',
  );
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_steward_retrospectives SET lesson = ? WHERE id = ?',
    ).run('mutated lesson', retrospective.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_steward_retrospectives WHERE id = ?',
    ).run(retrospective.id),
    /immutable/,
  );

  const precedent = server.storage.listRoleStewardDecisionPrecedents(stewardRole.id, {
    source: 'host_health',
    subsystem: 'storage',
    excludeIssueId: 'health:storage-next',
    limit: 3,
  });
  assert.equal(precedent.length, 1);
  assert.equal(precedent[0].decision_id, decision.id);
  assert.equal(precedent[0].match_basis, 'same_source_and_subsystem');
  assert.equal(precedent[0].lesson, retrospective.lesson);
  assert.deepEqual(
    server.storage.listRoleStewardDecisionPrecedents(stewardRole.id, {
      source: 'host_health', subsystem: 'database', excludeIssueId: 'health:storage-next',
    }),
    [],
    'a different subsystem is not treated as precedent',
  );

  const nextOpened = event(
    'steward-retrospective:storage-next-opened',
    'house.issue.opened',
    'health:storage-next',
    1,
    'active',
    'degraded',
    'Storage pressure recurred',
  );
  const nextCursor = server.storage.appendHouseRuntimeEvent(nextOpened);
  const nextCheckpoint = server.storage.advanceRoleReviewCheckpoint(stewardRole.id, steward.id, {
    reviewed_through_cursor: nextCursor,
    reviewed_through_event_id: nextOpened.event_id,
    expected_revision: advanced.revision,
    reviewed_event_ids: [nextOpened.event_id],
  });
  assert.equal(nextCheckpoint.reviewed_through_cursor, nextCursor);
  const nextDecision = server.storage.recordRoleStewardDecision(stewardRole.id, steward.id, {
    issue_id: 'health:storage-next',
    issue_revision: 1,
    source_event_ids: [nextOpened.event_id],
    decision: 'request_doctor_review',
    rationale: 'The repeated storage issue warrants an independent challenge.',
    authority_basis: 'The Steward charter permits scoped Doctor consultation.',
    planned_action: 'Request a bounded Doctor assessment of the recurrence and prior lesson.',
    turn_id: 'retrospective-next-decision-turn',
    call_id: 'retrospective-next-decision-call',
  });
  assert.equal(nextDecision.issue_source, 'host_health');
  const consultation = server.storage.recordRoleStewardDoctorConsultation(stewardRole.id, steward.id, {
    decision_id: nextDecision.id,
    doctor_role_id: doctorRole.id,
    question: 'Does the new evidence support applying the prior storage lesson, or does it show a materially different condition?',
    turn_id: 'retrospective-next-doctor-request-turn',
    call_id: 'retrospective-next-doctor-request-call',
  });
  assert.equal(consultation.case_packet.precedents.length, 1);
  assert.equal(consultation.case_packet.precedents[0].match_basis, 'same_source_and_subsystem');
  assert.equal(consultation.case_packet.precedents[0].verification_event_id, resolved.event_id);
  assert.equal(consultation.case_packet.precedents[0].lesson, retrospective.lesson);

  const response = server.storage.recordRoleDoctorConsultationResponse(
    doctorRole.id, doctor.id, {
      consultation_id: consultation.id,
      response_type: 'challenge',
      assessment: 'The earlier lesson is relevant, but the new issue should be checked for a different cause before reapplication.',
      recommendation: 'Compare the measurements first and retain a safe hold if the evidence diverges.',
      confidence: 'medium',
      evidence_event_ids: [resolved.event_id],
      risk_notes: ['Same subsystem is not proof of the same root cause.'],
      turn_id: 'retrospective-doctor-response-turn',
      call_id: 'retrospective-doctor-response-call',
    },
  );
  assert.deepEqual(response.evidence_event_ids, [resolved.event_id]);

  // The Steward may propose a systemic improvement grounded in immutable
  // retrospectives, but cannot approve or execute it.
  const stewardConversation = server.storage.createConversation({
    resident_id: steward.id,
    kind: 'autonomy',
    summary: 'Private Steward improvement proposal context',
  });
  const proposalResult = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    {
      action: 'propose_improvement',
      role_id: stewardRole.id,
      retrospective_ids: [retrospective.id],
      title: 'Improve storage pressure trend visibility',
      category: 'observability',
      problem_statement: 'The House currently sees individual storage pressure episodes but lacks a durable trend view that distinguishes recurring pressure from a one-off recovery.',
      proposed_change: 'Add a bounded owner-facing trend summary for storage capacity observations, linked to the same-source-and-subsystem retrospective history.',
      expected_benefit: 'Earlier recognition of recurring storage pressure without broadening automated cleanup authority.',
      risk_assessment: 'The summary must exclude resident-private data and raw paths. A trend match must not be treated as proof of a shared root cause.',
      validation_plan: 'Add deterministic tests for trend aggregation, taxonomy isolation, retention gaps, and privacy projection; confirm no operational action is triggered.',
      rollback_plan: 'Disable the trend projection and retain the existing canonical issue journal and immutable retrospective records.',
    },
    createResidentPrincipal(steward.id),
    null,
    {
      agency_cycle: true,
      house_native_runtime: true,
      conversation_id: stewardConversation.id,
      turn_id: 'steward-improvement-proposal-turn',
      call_id: 'steward-improvement-proposal-call',
    },
  );
  assert.equal(proposalResult.success, true, proposalResult.error);
  const proposal = proposalResult.data;
  assert.equal(proposal.duplicate, false);
  assert.equal(proposal.status, 'pending_owner_review');
  assert.deepEqual(proposal.retrospective_ids, [retrospective.id]);
  assert.equal(proposal.events.at(-1).event_type, 'submitted');
  assert.equal(proposal.events[0].actor_kind, 'resident');
  assert.equal(proposal.events[0].actor_id, steward.id);
  assert.equal(
    server.storage.listPendingRoleStewardImprovementProposals()[0].id,
    proposal.id,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_steward_improvement_proposals SET proposed_change = ? WHERE id = ?',
    ).run('silently changed proposal', proposal.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_steward_improvement_proposals WHERE id = ?',
    ).run(proposal.id),
    /retained as institutional history/,
  );

  // The proposal remains reviewable if the resident's Steward appointment
  // ends before the owner gets to it.
  server.storage.endCurrentRoleAssignment(
    stewardRole.id, 'house-owner', 'Steward handoff while proposal review is pending',
  );

  const digest = await request(baseUrl, 'owner/stewardship/digest');
  assert.equal(digest.status, 200);
  assert.equal(digest.body.data.stewardship.improvement_proposals[0].id, proposal.id);
  const ownerQueue = await request(baseUrl, 'owner/stewardship/improvements');
  assert.equal(ownerQueue.status, 200);
  assert.equal(ownerQueue.body.data.proposals[0].id, proposal.id);
  assert.equal(ownerQueue.body.data.proposals[0].status, 'pending_owner_review');
  assert.equal(ownerQueue.body.data.proposals[0].role_name, 'House Steward');
  assert.equal(ownerQueue.body.data.total, 1);

  const reader = createUser(server, 'improvement-proposal-reader');
  const deniedList = await request(baseUrl, 'owner/stewardship/improvements', { apiKey: reader.key });
  assert.equal(deniedList.status, 403);
  const deniedReview = await request(
    baseUrl, `owner/stewardship/improvements/${proposal.id}/review`,
    { method: 'POST', apiKey: reader.key, body: { decision: 'accept_for_planning', note: 'Looks useful.' } },
  );
  assert.equal(deniedReview.status, 403);

  const accepted = await request(
    baseUrl, `owner/stewardship/improvements/${proposal.id}/review`,
    { method: 'POST', body: {
      decision: 'accept_for_planning',
      note: 'Accept for planning and technical design only; implementation requires a separate scoped review.',
    } },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.data.status, 'accepted_for_planning');
  assert.equal(accepted.body.data.reviewed_by_owner_id, 'house-owner');
  assert.equal(accepted.body.data.events.some(event =>
    event.actor_kind === 'owner' && event.actor_id === 'house-owner' &&
    event.event_type === 'accepted_for_planning',
  ), true);
  assert.equal(accepted.body.data.duplicate, false);

  const retry = await request(
    baseUrl, `owner/stewardship/improvements/${proposal.id}/review`,
    { method: 'POST', body: {
      decision: 'accept_for_planning',
      note: 'Accept for planning and technical design only; implementation requires a separate scoped review.',
    } },
  );
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.duplicate, true);

  const conflictingReview = await request(
    baseUrl, `owner/stewardship/improvements/${proposal.id}/review`,
    { method: 'POST', body: { decision: 'reject', note: 'Changed mind.' } },
  );
  assert.equal(conflictingReview.status, 409);
  assert.equal(
    server.storage.listPendingRoleStewardImprovementProposals().some(item => item.id === proposal.id),
    false,
  );
  assert.equal(
    server.storage.getRoleStewardImprovementProposal(proposal.id).status,
    'accepted_for_planning',
    'owner acceptance is a planning decision only and does not execute or authorize implementation',
  );
});

test('schema 1.63 adds immutable role-scoped Steward–Doctor consultation and response records', () => {
  assert.equal(SCHEMA_VERSION, '1.71.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.63.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_role_steward_doctor_consultations/);
  assert.match(migration.up, /decision_id TEXT NOT NULL UNIQUE/);
  assert.match(migration.up, /FOREIGN KEY \(decision_id, steward_role_id\)/);
  assert.match(migration.up, /FOREIGN KEY \(consultation_id, doctor_role_id\)/);
  assert.match(migration.up, /FOREIGN KEY \(created_by_resident_id\) REFERENCES residents\(id\) ON DELETE RESTRICT/);
  assert.match(migration.up, /FOREIGN KEY \(responded_by_resident_id\) REFERENCES residents\(id\) ON DELETE RESTRICT/);
  assert.match(migration.up, /UNIQUE\(steward_role_id, originating_turn_id, originating_call_id\)/);
  assert.match(migration.up, /CREATE TABLE house_role_doctor_consultation_responses/);
  assert.match(migration.up, /consultation_id TEXT NOT NULL UNIQUE/);
  assert.match(migration.up, /house_role_steward_doctor_consultations_no_update/);
  assert.match(migration.up, /house_role_steward_doctor_consultations_no_delete/);
  assert.match(migration.up, /house_role_doctor_consultation_responses_no_update/);
  assert.match(migration.up, /house_role_doctor_consultation_responses_no_delete/);
});

test('role lifecycle provisions a stable office and restores independent membership on appointment end', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const first = createResident(server, 'Role Holder One');
  const second = createResident(server, 'Role Holder Two');
  const created = await request(baseUrl, 'roles', {
    method: 'POST',
    body: {
      slug: 'house-steward',
      name: 'House Steward',
      description: 'Coordinates institutional follow-through.',
      charter: 'Maintain reliable House operations.',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.success, true);
  const role = created.body.data;
  assert.equal(role.slug, 'house-steward');
  assert.equal(role.status, 'active');
  assert.equal(role.office.room.owner_kind, 'role');
  assert.equal(role.office.room.owner_id, role.id);
  assert.equal(role.office.room.type, 'private');
  const officeId = role.office.room_id;
  const officeName = role.office.room.name;
  assert.equal(server.storage.deleteRoom(officeId), false);

  const duplicate = await request(baseUrl, 'roles', {
    method: 'POST', body: { slug: 'HOUSE-STEWARD', name: 'Duplicate' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, 'ROLE_SLUG_CONFLICT');

  const user = createUser(server, 'role-reader');
  const hiddenList = await request(baseUrl, 'roles', { apiKey: user.key });
  assert.equal(hiddenList.status, 403);
  const forbiddenCreate = await request(baseUrl, 'roles', {
    method: 'POST', apiKey: user.key, body: { slug: 'user-role', name: 'Not allowed' },
  });
  assert.equal(forbiddenCreate.status, 403);

  const priorMembership = server.storage.addRoomMemberForActor(
    officeId, 'resident', first.id, 'member', 'from_acceptance',
  );
  assert.equal(priorMembership.history_access, 'from_acceptance');
  const appointed = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: first.id },
  });
  assert.equal(appointed.status, 201);
  assert.equal(appointed.body.success, true);
  assert.equal(appointed.body.data.already_assigned, false);
  const assignedMembership = server.storage.getRoomMemberForActor(officeId, 'resident', first.id);
  assert.equal(assignedMembership.role, 'admin');
  assert.equal(assignedMembership.history_access, 'all_history');
  assert.equal(assignedMembership.history_access_after_sequence, null);
  assert.equal(server.storage.canManageRoomForActor(officeId, 'resident', first.id), true);
  assert.equal(server.storage.removeRoomMemberForActor(officeId, 'resident', first.id), false);

  const duplicateAppointment = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: first.id },
  });
  assert.equal(duplicateAppointment.status, 200);
  assert.equal(duplicateAppointment.body.data.already_assigned, true);
  const conflictingAppointment = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: second.id },
  });
  assert.equal(conflictingAppointment.status, 409);
  assert.equal(conflictingAppointment.body.code, 'ROLE_ALREADY_ASSIGNED');

  const updated = await request(baseUrl, 'roles/' + role.id, {
    method: 'PATCH', body: { name: 'Senior House Steward', charter: 'Maintain clear institutional continuity.' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.slug, 'house-steward');
  assert.equal(updated.body.data.name, 'Senior House Steward');
  assert.equal(server.storage.getRoom(officeId).name, 'Senior House Steward Office');
  assert.notEqual(server.storage.getRoom(officeId).name, officeName);

  const retireWhileAssigned = await request(baseUrl, 'roles/' + role.id + '/retire', { method: 'POST' });
  assert.equal(retireWhileAssigned.status, 409);
  assert.equal(retireWhileAssigned.body.code, 'ROLE_HAS_ACTIVE_ASSIGNMENT');

  const endedFirst = await request(baseUrl, 'roles/' + role.id + '/assignments/current/end', {
    method: 'POST', body: { reason: 'Appointment concluded.' },
  });
  assert.equal(endedFirst.status, 200);
  assert.equal(endedFirst.body.data.resident_id, first.id);
  assert.equal(endedFirst.body.data.end_reason, 'Appointment concluded.');
  const restored = server.storage.getRoomMemberForActor(officeId, 'resident', first.id);
  assert.equal(restored.role, priorMembership.role);
  assert.equal(restored.history_access, priorMembership.history_access);
  assert.equal(restored.history_access_after_sequence, priorMembership.history_access_after_sequence);
  assert.equal(restored.joined_at, priorMembership.joined_at);

  const officeConversation = server.storage.createConversation({
    resident_id: first.id, room_id: officeId, summary: 'Institutional office history',
  });
  assert.equal(server.storage.isResidentAuthorizedForConversation(first.id, officeConversation.id), true);
  const firstHome = server.storage.getCanonicalRoom('resident_home', 'resident', first.id);
  const firstPrivateConversation = server.storage.createConversation({
    resident_id: first.id, room_id: firstHome.id, summary: 'Personal resident history',
  });

  const secondBeforeAppointment = server.storage.getResident(second.id);
  const appointedSecond = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: second.id },
  });
  assert.equal(appointedSecond.status, 201);
  assert.equal(server.storage.isRoomAccessibleToActor(officeId, 'resident', second.id), true);
  assert.equal(server.storage.isResidentAuthorizedForConversation(second.id, officeConversation.id), true);
  assert.ok(server.storage.listConversations(second.id).some(item => item.id === officeConversation.id));
  assert.ok(server.storage.getConversationParticipants(officeConversation.id)
    .some(item => item.participant_kind === 'resident' && item.participant_id === second.id));
  const secondAfterAppointment = server.storage.getResident(second.id);
  assert.equal(secondAfterAppointment.system_prompt, secondBeforeAppointment.system_prompt);
  assert.deepEqual(secondAfterAppointment.state, secondBeforeAppointment.state);
  const secondHome = server.storage.getCanonicalRoom('resident_home', 'resident', second.id);
  assert.equal(server.storage.isRoomAccessibleToActor(firstHome.id, 'resident', second.id), false);
  assert.equal(server.storage.isRoomAccessibleToActor(secondHome.id, 'resident', first.id), false);
  assert.equal(server.storage.isResidentAuthorizedForConversation(second.id, firstPrivateConversation.id), false);
  assert.equal(server.storage.listConversations(second.id)
    .some(item => item.id === firstPrivateConversation.id), false);

  const endedSecond = await request(baseUrl, 'roles/' + role.id + '/assignments/current/end', { method: 'POST' });
  assert.equal(endedSecond.status, 200);
  assert.equal(server.storage.getRoomMemberForActor(officeId, 'resident', second.id), null);
  assert.equal(server.storage.isRoomAccessibleToActor(officeId, 'resident', second.id), false);
  assert.equal(server.storage.isResidentAuthorizedForConversation(second.id, officeConversation.id), false);
  assert.equal(server.storage.listConversations(second.id).some(item => item.id === officeConversation.id), false);

  const history = await request(baseUrl, 'roles/' + role.id + '/assignments');
  assert.equal(history.status, 200);
  assert.equal(history.body.data.length, 2);
  assert.ok(history.body.data.every(item => item.ended_at));
  const events = await request(baseUrl, 'roles/' + role.id + '/events');
  assert.equal(events.status, 200);
  assert.ok(events.body.data.some(event => event.event_type === 'role_created'));
  assert.ok(events.body.data.some(event => event.event_type === 'resident_assigned'));
  assert.ok(events.body.data.some(event => event.event_type === 'assignment_ended'));

  const retired = await request(baseUrl, 'roles/' + role.id + '/retire', { method: 'POST' });
  assert.equal(retired.status, 200);
  assert.equal(retired.body.data.status, 'retired');
  assert.equal(server.storage.getRoom(officeId).id, officeId);
  assert.equal((await request(baseUrl, 'roles')).body.data.length, 0);
  assert.equal((await request(baseUrl, 'roles?include_retired=true')).body.data.length, 1);
  const reappointRetired = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: first.id },
  });
  assert.equal(reappointRetired.status, 409);
  assert.equal(reappointRetired.body.code, 'ROLE_RETIRED');
});

test('deleting a resident ends the appointment but retains its historical record and office', async t => {
  const { server } = await startIsolatedServer(t);
  const resident = createResident(server, 'Departing Role Holder');
  const role = server.storage.createRole({
    slug: 'archivist',
    name: 'Archivist',
    created_by_id: 'house-owner',
  });
  server.storage.assignResidentToRole(role.id, resident.id, 'house-owner');
  assert.equal(server.storage.isRoomAccessibleToActor(role.office.room_id, 'resident', resident.id), true);

  assert.equal(server.storage.deleteResident(resident.id), true);
  const assignments = server.storage.listRoleAssignments(role.id);
  assert.equal(assignments.length, 1);
  assert.equal(assignments[0].resident_id, resident.id);
  assert.ok(assignments[0].ended_at);
  assert.equal(assignments[0].ended_by_kind, 'system');
  assert.equal(assignments[0].end_reason, 'Resident deleted');
  assert.equal(server.storage.getRoom(role.office.room_id).id, role.office.room_id);
  const events = server.storage.listRoleEvents(role.id);
  assert.ok(events.some(event => event.event_type === 'assignment_ended' && event.actor_kind === 'system'));
});

test('Steward briefing reads only the House issue summary from its own private autonomy turn', async t => {
  const { server } = await startIsolatedServer(t);
  const steward = createResident(server, 'Steward Briefing Pilot');
  const role = server.storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    description: 'Coordinates House operational continuity.',
    charter: 'Review House issue summaries and preserve safe continuity.',
  });
  server.storage.assignResidentToRole(role.id, steward.id, 'house-owner');

  assert.equal(server.api.listResidentCapabilities(steward.id).data
    .find(item => item.capability === 'house_steward').enabled, false,
  'an appointment must not implicitly grant capabilities');
  const grant = server.api.setResidentCapability(steward.id, 'house_steward', { enabled: true });
  assert.equal(grant.success, true);
  assert.strictEqual(server.toolExecutor.issueManager, server.issueManager,
    'the executor receives the canonical House issue manager');

  server.issueManager.getSnapshot = () => ({
    status: 'owner_action_required',
    journal_available: true,
    history_complete: true,
    latest_assessment_at: '2026-12-25T12:00:00.000Z',
    active_issue_count: 1,
    owner_action_required_count: 1,
    issues: [{
      issue_id: 'health:storage',
      source: 'host_health',
      subsystem: 'storage',
      title: 'Storage capacity',
      summary: 'Available storage is below the configured threshold.',
      status: 'owner_action_required',
      observed_status: 'degraded',
      severity: 'critical',
      owner_action_required: true,
      owner_action: 'Add or free physical storage.',
      first_seen_at: '2026-12-25T11:00:00.000Z',
      last_seen_at: '2026-12-25T12:00:00.000Z',
      evidence: {
        filesystem: { status: 'degraded', available_ratio: 0.02 },
        database_integrity: { status: 'healthy' },
      },
      resource_policy: { optional_work_admission: 'restricted' },
      remediation: { runbook_id: 'prune_expired_disposable_space_scratch', status: 'completed', deleted_count: 3, bytes_reclaimed: 4096 },
      revision: 2,
      journal_state: 'durable',
    }],
    recently_resolved: [],
    recent_runtime_failures: [{
      resident_id: 'private-resident-id',
      error: 'private traceback content must not be disclosed',
    }],
    coverage: { event_journal: true },
  });

  const autonomy = server.storage.createConversation({
    resident_id: steward.id,
    kind: 'autonomy',
    summary: 'Private Steward work context',
  });

  const openedEvent = {
    schema_version: 1,
    event_id: 'steward-briefing:issue-opened',
    type: 'house.issue.opened',
    turn_id: 'health:storage',
    resident_id: 'house',
    timestamp: '2026-12-25T11:00:00.000Z',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    data: {
      issue: {
        issue_id: 'health:storage',
        source: 'host_health',
        subsystem: 'storage',
        title: 'Storage capacity',
        summary: 'Available storage is below the configured threshold.',
        status: 'degraded',
        severity: 'critical',
        owner_action_required: true,
        owner_action: 'Add or free physical storage.',
        evidence: {
          filesystem: { status: 'degraded', available_ratio: 0.02 },
          database_integrity: { status: 'healthy' },
        },
        journal_state: 'durable',
        revision: 1,
      },
      private_resident_id: 'must-not-leak-from-event-payload',
    },
  };
  const updatedEvent = {
    ...openedEvent,
    event_id: 'steward-briefing:issue-updated',
    type: 'house.issue.updated',
    timestamp: '2026-12-25T11:30:00.000Z',
    data: {
      issue: {
        ...openedEvent.data.issue,
        summary: 'Storage remains below the configured threshold.',
        status: 'owner_action_required',
        observed_status: 'degraded',
        evidence: {
          filesystem: { status: 'degraded', available_ratio: 0.02 },
          database_integrity: { status: 'healthy' },
        },
        journal_state: 'durable',
        revision: 2,
      },
      private_resident_id: 'must-not-leak-from-event-payload',
    },
  };
  const unrelatedEvent = {
    schema_version: 1,
    event_id: 'steward-briefing:unrelated-runtime-event',
    type: 'turn.completed',
    turn_id: 'private-turn-id',
    resident_id: 'private-resident-id',
    timestamp: '2026-12-25T11:45:00.000Z',
    scope: 'owner',
    source: { kind: 'house', component: 'turn_coordinator' },
    data: { private_content: 'must-not-leak-from-non-issue-event' },
  };
  server.storage.appendHouseRuntimeEvent(openedEvent);
  server.storage.appendHouseRuntimeEvent(updatedEvent);
  const result = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    { action: 'overview' },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'owner_action_required');
  assert.equal(result.data.active_issue_count, 1);
  assert.equal(result.data.issues[0].issue_id, 'health:storage');
  assert.equal(result.data.issues[0].latest_event_id, updatedEvent.event_id);
  assert.equal(result.data.issues[0].latest_event_revision, 2);
  const latestIssueTransition = server.storage.getLatestHouseIssueTransition('health:storage');
  assert.equal(latestIssueTransition.event_id, updatedEvent.event_id);
  assert.equal(latestIssueTransition.event_type, 'house.issue.updated');
  assert.equal(latestIssueTransition.issue_revision, 2);
  assert.equal(typeof latestIssueTransition.cursor, 'number');
  // A later unrelated runtime event must remain beyond the exact review prefix.
  server.storage.appendHouseRuntimeEvent(unrelatedEvent);
  assert.deepEqual(result.data.issues[0].remediation, {
    runbook_id: 'prune_expired_disposable_space_scratch',
    status: 'completed',
    started_at: null,
    completed_at: null,
    deleted_count: 3,
    bytes_reclaimed: 4096,
    review_required_count: 0,
    skipped_count: 0,
    failed_count: 0,
    result_status: null,
  });
  assert.equal('recent_runtime_failures' in result.data, false);
  assert.equal(JSON.stringify(result.data).includes('private-resident-id'), false);
  assert.equal(JSON.stringify(result.data).includes('private traceback content'), false);
  assert.equal(JSON.stringify(result.data).includes(steward.id), false,
    'the Steward briefing does not expose the resident ID stored for checkpoint attribution');
  assert.equal(server.storage.getRoleReviewCheckpoint(role.id).revision, 0,
    'reading the briefing must not automatically acknowledge or advance the review');
  const reviewBatch = result.data.review_batch;
  assert.equal(reviewBatch.available, true);
  assert.equal(reviewBatch.history_gap, false);
  assert.equal(reviewBatch.through_event_id, updatedEvent.event_id,
    'the cursor is pinned to the exact event shown in the original batch');
  assert.ok(server.storage.getHouseRuntimeEventBounds().latest_cursor > reviewBatch.through_cursor,
    'events that arrive after overview remain outside the acknowledged prefix');
  assert.deepEqual(
    [...reviewBatch.reviewed_event_ids].sort(),
    [openedEvent.event_id, updatedEvent.event_id].sort(),
  );
  assert.deepEqual(
    reviewBatch.issue_events.map(event => [event.event_id, event.type]),
    [
      [openedEvent.event_id, 'house.issue.opened'],
      [updatedEvent.event_id, 'house.issue.updated'],
    ],
  );
  assert.equal(JSON.stringify(reviewBatch).includes('must-not-leak'), false);
  assert.equal(JSON.stringify(reviewBatch).includes('private-resident-id'), false);

  const incompleteReview = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    {
      action: 'complete_review',
      role_id: role.id,
      reviewed_through_cursor: reviewBatch.through_cursor,
      reviewed_through_event_id: reviewBatch.through_event_id,
      expected_revision: reviewBatch.expected_revision,
      reviewed_event_ids: reviewBatch.reviewed_event_ids.slice(1),
    },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(incompleteReview.success, false);
  assert.equal(incompleteReview.not_executed, true);
  assert.equal(server.storage.getRoleReviewCheckpoint(role.id).revision, 0,
    'an incomplete or inaccurate acknowledgement cannot advance the role checkpoint');
  const uncertainReviewCall = {
    capability: 'house_steward',
    arguments: {
      action: 'complete_review',
      role_id: role.id,
      reviewed_through_cursor: reviewBatch.through_cursor,
      reviewed_through_event_id: reviewBatch.through_event_id,
      expected_revision: reviewBatch.expected_revision,
      reviewed_event_ids: reviewBatch.reviewed_event_ids,
    },
    status: 'uncertain',
  };
  const recoveryContext = {
    storage: server.storage,
    turn: { id: 'steward-review-test-turn', resident_id: steward.id },
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(uncertainReviewCall, null, recoveryContext),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED,
    'an unchanged checkpoint proves that the atomic acknowledgement did not commit',
  );

  const completedReview = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    {
      action: 'complete_review',
      role_id: role.id,
      reviewed_through_cursor: reviewBatch.through_cursor,
      reviewed_through_event_id: reviewBatch.through_event_id,
      expected_revision: reviewBatch.expected_revision,
      reviewed_event_ids: reviewBatch.reviewed_event_ids,
    },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(completedReview.success, true);
  assert.equal(completedReview.data.advanced, true);
  assert.equal(completedReview.data.revision, 1);
  const durableReview = server.storage.getRoleReviewCheckpoint(role.id);
  assert.equal(durableReview.reviewed_through_cursor, reviewBatch.through_cursor);
  assert.equal(durableReview.reviewed_through_event_id, reviewBatch.through_event_id);
  assert.equal(durableReview.updated_by_resident_id, steward.id);
  assert.equal(
    classifyCapabilityRecoveryAttempt(uncertainReviewCall, null, recoveryContext),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED,
    'the durable role checkpoint proves a response-lost acknowledgement committed',
  );

  const duplicateReview = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    {
      action: 'complete_review',
      role_id: role.id,
      reviewed_through_cursor: reviewBatch.through_cursor,
      reviewed_through_event_id: reviewBatch.through_event_id,
      expected_revision: reviewBatch.expected_revision,
      reviewed_event_ids: reviewBatch.reviewed_event_ids,
    },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(duplicateReview.success, true);
  assert.equal(duplicateReview.data.already_current, true);
  assert.equal(server.storage.getRoleReviewCheckpoint(role.id).revision, 1,
    'duplicate completion is idempotent');

  const decisionArgs = {
    action: 'record_decision',
    role_id: role.id,
    issue_id: 'health:storage',
    issue_revision: 2,
    source_event_ids: [openedEvent.event_id, result.data.issues[0].latest_event_id],
    decision: 'maintain_safe_hold',
    rationale: 'Storage remains below the configured threshold and the canonical review has no safe in-House way to create physical capacity.',
    authority_basis: 'The Steward may preserve safe containment and continue investigation, but this role grant does not authorize destructive storage operations.',
    planned_action: 'Maintain restricted optional-work admission and revisit after a fresh host-health assessment.',
  };
  const decisionProvenance = {
    agency_cycle: true,
    conversation_id: autonomy.id,
    house_native_runtime: true,
    turn_id: 'steward-decision-turn-1',
    call_id: 'steward-decision-call-1',
  };
  const uncertainDecisionCall = {
    capability: 'house_steward',
    call_id: decisionProvenance.call_id,
    arguments: decisionArgs,
    status: 'uncertain',
  };
  const decisionRecoveryContext = {
    storage: server.storage,
    turn: { id: decisionProvenance.turn_id, resident_id: steward.id },
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(uncertainDecisionCall, null, decisionRecoveryContext),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED,
    'the absence of the unique role/turn/call receipt proves no decision committed',
  );

  const eventCursorBeforeDecision = server.storage.getHouseRuntimeEventBounds().latest_cursor;
  const recordedDecision = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    decisionArgs,
    createResidentPrincipal(steward.id),
    null,
    decisionProvenance,
  );
  assert.equal(recordedDecision.success, true);
  assert.equal(recordedDecision.data.duplicate, false);
  assert.equal(recordedDecision.data.decision, 'maintain_safe_hold');
  assert.equal(recordedDecision.data.verification_status, 'not_started',
    'the resident cannot claim that an action was verified');
  assert.equal(recordedDecision.data.verification_summary, null);
  assert.equal('created_by_resident_id' in recordedDecision.data, false);
  assert.equal('originating_turn_id' in recordedDecision.data, false);
  assert.equal(
    server.storage.getRoleStewardDecisionByInvocation(
      role.id, decisionProvenance.turn_id, decisionProvenance.call_id,
    ).created_by_resident_id,
    steward.id,
    'House retains internal authorship for audit and recovery',
  );
  assert.equal(
    classifyCapabilityRecoveryAttempt(uncertainDecisionCall, null, decisionRecoveryContext),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED,
    'the exact role-owned receipt proves a response-lost decision committed',
  );
  assert.equal(server.storage.getHouseRuntimeEventBounds().latest_cursor, eventCursorBeforeDecision,
    'recording a decision must not manufacture or duplicate a canonical incident event');

  const duplicateDecision = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    decisionArgs,
    createResidentPrincipal(steward.id),
    null,
    decisionProvenance,
  );
  assert.equal(duplicateDecision.success, true);
  assert.equal(duplicateDecision.data.duplicate, true);
  assert.equal(duplicateDecision.data.id, recordedDecision.data.id);
  assert.equal(server.storage.listRoleStewardDecisions(role.id).length, 1);

  const followThroughArgs = {
    action: 'execute_follow_through',
    role_id: role.id,
    decision_id: recordedDecision.data.id,
    runbook_id: 'prune_expired_disposable_space_scratch',
  };
  const followThroughProvenance = {
    agency_cycle: true,
    conversation_id: autonomy.id,
    house_native_runtime: true,
    turn_id: 'steward-follow-through-turn-1',
    call_id: 'steward-follow-through-call-1',
  };
  const followThroughCall = {
    capability: 'house_steward',
    call_id: followThroughProvenance.call_id,
    arguments: followThroughArgs,
    status: 'uncertain',
  };
  const followThroughRecoveryContext = {
    storage: server.storage,
    turn: { id: followThroughProvenance.turn_id, resident_id: steward.id },
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(followThroughCall, null, followThroughRecoveryContext),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED,
    'no exact follow-through receipt proves the runbook has not been requested',
  );

  const runbooks = server.maintenanceRunbooks;
  const runbookDefinition = runbooks.listRunbooks()
    .find(item => item.id === followThroughArgs.runbook_id);
  assert.equal(runbookDefinition.owner_approval_required, false);
  runbooks.inspect = async () => ({
    status: 'ready',
    bounded: false,
    eligible_count: 2,
    selected_count: 2,
    review_required_count: 0,
  });
  let runbookCalls = 0;
  runbooks.run = async (runbookId, { source }) => {
    runbookCalls += 1;
    assert.equal(runbookId, followThroughArgs.runbook_id);
    const runId = 'steward-follow-through-run-1';
    await server.eventBus.publish({
      schema_version: 1,
      event_id: 'maintenance-steward-follow-through-started',
      type: 'maintenance.runbook.started',
      turn_id: runId,
      resident_id: 'house',
      timestamp: '2026-12-25T12:05:00.000Z',
      data: { runbook_id: runbookId, source, policy: { max_items: 50 } },
    });
    server.storage.recordRoleStewardFollowThroughMaintenanceEvent('maintenance-steward-follow-through-started');
    await server.eventBus.publish({
      schema_version: 1,
      event_id: 'maintenance-steward-follow-through-completed',
      type: 'maintenance.runbook.completed',
      turn_id: runId,
      resident_id: 'house',
      timestamp: '2026-12-25T12:05:01.000Z',
      data: {
        runbook_id: runbookId,
        source,
        status: 'completed',
        deleted_count: 2,
        bytes_reclaimed: 4096,
        review_required_count: 0,
        skipped_count: 0,
        failed_count: 0,
      },
    });
    server.storage.recordRoleStewardFollowThroughMaintenanceEvent('maintenance-steward-follow-through-completed');
    return { success: true, status: 'completed', run_id: runId };
  };

  const followThrough = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    followThroughArgs,
    createResidentPrincipal(steward.id),
    null,
    followThroughProvenance,
  );
  assert.equal(followThrough.success, true);
  assert.equal(followThrough.data.execution_status, 'completed');
  assert.equal(followThrough.data.deleted_count, 2);
  assert.equal(followThrough.data.bytes_reclaimed, 4096);
  assert.equal(followThrough.data.duplicate, false);
  assert.equal(runbookCalls, 1);
  const durableFollowThroughReceipt = server.storage.getRoleStewardFollowThroughByInvocation(
    role.id, followThroughProvenance.turn_id, followThroughProvenance.call_id,
  );
  assert.equal(durableFollowThroughReceipt.execution.state, 'settled');
  assert.equal(server.storage.listRoleStewardFollowThrough(role.id).length, 1);
  assert.equal(
    server.storage.recordRoleStewardFollowThroughMaintenanceEvent(
      'maintenance-steward-follow-through-completed',
    )[0].duplicate,
    true,
    'replaying the same canonical runbook event does not duplicate its immutable receipt',
  );
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_steward_follow_through SET runbook_id = ? WHERE id = ?',
    ).run('arbitrary_command', durableFollowThroughReceipt.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_steward_follow_through WHERE id = ?',
    ).run(durableFollowThroughReceipt.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_steward_follow_through_events SET status = ? WHERE follow_through_id = ?',
    ).run('forged', durableFollowThroughReceipt.id),
    /immutable/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_steward_follow_through_events WHERE follow_through_id = ?',
    ).run(durableFollowThroughReceipt.id),
    /immutable/,
  );
  assert.equal(
    classifyCapabilityRecoveryAttempt(followThroughCall, null, followThroughRecoveryContext),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED,
    'the durable maintenance completion event proves the exact runbook invocation settled',
  );

  const duplicateFollowThrough = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    followThroughArgs,
    createResidentPrincipal(steward.id),
    null,
    followThroughProvenance,
  );
  assert.equal(duplicateFollowThrough.success, true);
  assert.equal(duplicateFollowThrough.data.duplicate, true);
  assert.equal(duplicateFollowThrough.data.run_id, followThrough.data.run_id);
  assert.equal(runbookCalls, 1,
    'a response-lost retry returns the durable runbook receipt without repeating cleanup');

  const secondDecisionArgs = {
    ...decisionArgs,
    decision: 'continue_investigation',
    rationale: 'The initial bounded cleanup was verified as an issue outcome but storage remains constrained; continue only this reviewed, non-destructive follow-through.',
    planned_action: 'Recheck only explicitly disposable scratch after the next fresh health review.',
  };
  const secondDecisionProvenance = {
    ...decisionProvenance,
    turn_id: 'steward-decision-turn-uncertain-followthrough',
    call_id: 'steward-decision-call-uncertain-followthrough',
  };
  const secondDecision = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    secondDecisionArgs,
    createResidentPrincipal(steward.id),
    null,
    secondDecisionProvenance,
  );
  assert.equal(secondDecision.success, true);
  const uncertainFollowThroughArgs = {
    ...followThroughArgs,
    decision_id: secondDecision.data.id,
  };
  const uncertainFollowThroughProvenance = {
    ...followThroughProvenance,
    turn_id: 'steward-follow-through-turn-uncertain',
    call_id: 'steward-follow-through-call-uncertain',
  };
  let uncertainRunbookCalls = 0;
  runbooks.run = async (runbookId, { source }) => {
    uncertainRunbookCalls += 1;
    await server.eventBus.publish({
      schema_version: 1,
      event_id: 'maintenance-steward-follow-through-uncertain-started',
      type: 'maintenance.runbook.started',
      turn_id: 'steward-follow-through-run-uncertain',
      resident_id: 'house',
      timestamp: '2026-12-25T12:06:00.000Z',
      data: { runbook_id: runbookId, source, policy: { max_items: 50 } },
    });
    server.storage.recordRoleStewardFollowThroughMaintenanceEvent('maintenance-steward-follow-through-uncertain-started');
    return {
      success: false,
      status: 'outcome_unrecorded',
      cleanup_completed_before_error: true,
    };
  };
  const uncertainFollowThroughCall = {
    capability: 'house_steward',
    call_id: uncertainFollowThroughProvenance.call_id,
    arguments: uncertainFollowThroughArgs,
    status: 'uncertain',
  };
  const uncertainFollowThroughRecoveryContext = {
    storage: server.storage,
    turn: { id: uncertainFollowThroughProvenance.turn_id, resident_id: steward.id },
  };
  const uncertainFollowThrough = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    uncertainFollowThroughArgs,
    createResidentPrincipal(steward.id),
    null,
    uncertainFollowThroughProvenance,
  );
  assert.equal(uncertainFollowThrough.success, true);
  assert.equal(uncertainFollowThrough.data.outcome_uncertain, true);
  assert.equal(uncertainFollowThrough.data.execution_status, 'outcome_unknown');
  assert.equal(uncertainRunbookCalls, 1);
  assert.equal(
    classifyCapabilityRecoveryAttempt(
      uncertainFollowThroughCall, null, uncertainFollowThroughRecoveryContext,
    ),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
    'a durable start without a terminal event proves execution may have occurred but is not replay-safe',
  );
  const uncertainFollowThroughRetry = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    uncertainFollowThroughArgs,
    createResidentPrincipal(steward.id),
    null,
    uncertainFollowThroughProvenance,
  );
  assert.equal(uncertainFollowThroughRetry.success, true);
  assert.equal(uncertainFollowThroughRetry.data.outcome_uncertain, true);
  assert.equal(uncertainFollowThroughRetry.data.duplicate, true);
  assert.equal(uncertainRunbookCalls, 1,
    'a durable started-but-unsettled runbook is never replayed on a response-lost retry');

  const decisionWithFollowThrough = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    { action: 'overview' },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(decisionWithFollowThrough.success, true);
  assert.equal(decisionWithFollowThrough.data.decisions.length, 2);
  const firstDecisionOverview = decisionWithFollowThrough.data.decisions
    .find(item => item.id === recordedDecision.data.id);
  const secondDecisionOverview = decisionWithFollowThrough.data.decisions
    .find(item => item.id === secondDecision.data.id);
  assert.equal(firstDecisionOverview.follow_through.execution.state, 'settled');
  assert.equal(secondDecisionOverview.follow_through.execution.state, 'outcome_unknown');


  const conflictingDuplicate = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    { ...decisionArgs, planned_action: 'Perform a different action under the same original tool-call identity.' },
    createResidentPrincipal(steward.id),
    null,
    decisionProvenance,
  );
  assert.equal(conflictingDuplicate.success, false);
  assert.equal(conflictingDuplicate.not_executed, true);
  assert.equal(server.storage.listRoleStewardDecisions(role.id).length, 2,
    'a conflicting retry cannot add a third decision');

  const overviewAfterDecision = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    { action: 'overview' },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(overviewAfterDecision.success, true);
  assert.equal(overviewAfterDecision.data.issues[0].latest_event_id, updatedEvent.event_id,
    'the current issue retains its latest canonical evidence reference after its event is behind the checkpoint');
  assert.equal(overviewAfterDecision.data.decisions.length, 2);
  const originalDecisionOverview = overviewAfterDecision.data.decisions
    .find(item => item.id === recordedDecision.data.id);
  assert.ok(originalDecisionOverview);
  assert.equal(originalDecisionOverview.verification_status, 'not_started');
  assert.deepEqual(originalDecisionOverview.verification_history, []);

  const resolvedEvent = {
    ...updatedEvent,
    event_id: 'steward-briefing:issue-resolved-after-decision',
    type: 'house.issue.resolved',
    timestamp: '2026-12-25T12:15:00.000Z',
    data: {
      issue: {
        ...updatedEvent.data.issue,
        status: 'resolved',
        observed_status: 'healthy',
        owner_action_required: false,
        owner_action: null,
        resolved_at: '2026-12-25T12:15:00.000Z',
        revision: 3,
      },
    },
  };
  await server.eventBus.publish(resolvedEvent);
  const verifiedDecision = server.storage.listRoleStewardDecisions(role.id)
    .find(item => item.id === recordedDecision.data.id);
  assert.equal(verifiedDecision.verification_status, 'verified');
  assert.deepEqual(verifiedDecision.verification_event_ids, [resolvedEvent.event_id]);
  const verificationHistory = server.storage.listRoleStewardDecisionVerifications(verifiedDecision.id);
  assert.equal(verificationHistory.length, 1);
  assert.equal(verificationHistory[0].status, 'verified');
  assert.equal(verificationHistory[0].event_id, resolvedEvent.event_id);
  assert.match(verificationHistory[0].summary, /not execution of the planned action/);

  const regressedEvent = {
    ...resolvedEvent,
    event_id: 'steward-briefing:issue-regressed-after-resolution',
    type: 'house.issue.updated',
    timestamp: '2026-12-25T12:20:00.000Z',
    data: {
      issue: {
        ...resolvedEvent.data.issue,
        status: 'owner_action_required',
        observed_status: 'degraded',
        owner_action_required: true,
        owner_action: 'Storage capacity remains constrained.',
        revision: 4,
      },
    },
  };
  await server.eventBus.publish(regressedEvent);
  const regressedDecision = server.storage.listRoleStewardDecisions(role.id)
    .find(item => item.id === recordedDecision.data.id);
  assert.equal(regressedDecision.verification_status, 'failed',
    'a later active issue transition invalidates the currently verified outcome');
  const regressedHistory = server.storage.listRoleStewardDecisionVerifications(verifiedDecision.id);
  assert.deepEqual(regressedHistory.map(item => item.status), ['failed', 'verified']);
  assert.deepEqual(regressedDecision.verification_event_ids, [regressedEvent.event_id]);

  const unknownEvent = {
    ...regressedEvent,
    event_id: 'steward-briefing:issue-telemetry-unknown',
    timestamp: '2026-12-25T12:25:00.000Z',
    data: {
      issue: {
        ...regressedEvent.data.issue,
        last_observed_status: 'unknown',
        revision: 5,
      },
    },
  };
  await server.eventBus.publish(unknownEvent);
  const inconclusiveDecision = server.storage.listRoleStewardDecisions(role.id)
    .find(item => item.id === recordedDecision.data.id);
  assert.equal(inconclusiveDecision.verification_status, 'inconclusive',
    'missing telemetry cannot preserve a stale outcome verdict');
  assert.equal(
    server.storage.listRoleStewardDecisionVerifications(verifiedDecision.id)[0].observed_status,
    'unknown',
  );
  const inconclusiveHistory = server.storage.listRoleStewardDecisionVerifications(verifiedDecision.id);
  assert.deepEqual(inconclusiveHistory.map(item => item.status), ['inconclusive', 'failed', 'verified']);
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_role_steward_decision_verifications SET summary = ? WHERE id = ?',
    ).run('resident-edited verification', verificationHistory[0].id),
    /append-only/,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_role_steward_decision_verifications WHERE id = ?',
    ).run(verificationHistory[0].id),
    /append-only/,
  );
  const refreshedOverview = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    { action: 'overview' },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(refreshedOverview.success, true);
  const originalDecisionAfterRefresh = refreshedOverview.data.decisions
    .find(item => item.id === recordedDecision.data.id);
  assert.equal(originalDecisionAfterRefresh.verification_status, 'inconclusive');
  assert.deepEqual(
    originalDecisionAfterRefresh.verification_history.map(item => item.status),
    ['inconclusive', 'failed', 'verified'],
  );
  assert.equal(JSON.stringify(overviewAfterDecision.data.decisions).includes(steward.id), false,
    'role decision history does not expose the private identity of its author');

  const unreviewedIssueEvent = {
    ...updatedEvent,
    event_id: 'steward-briefing:issue-updated-after-review',
    type: 'house.issue.updated',
    timestamp: '2026-12-25T12:30:00.000Z',
    data: {
      issue: {
        ...updatedEvent.data.issue,
        summary: 'A newer issue revision has not yet been reviewed.',
        status: 'owner_action_required',
        observed_status: 'degraded',
        revision: 6,
      },
    },
  };
  server.storage.appendHouseRuntimeEvent(unreviewedIssueEvent);
  const previousIssueSnapshot = server.issueManager.getSnapshot();
  server.issueManager.getSnapshot = () => ({
    ...previousIssueSnapshot,
    issues: previousIssueSnapshot.issues.map(issue => issue.issue_id === 'health:storage'
      ? { ...issue, revision: 6, summary: 'A newer issue revision has not yet been reviewed.' }
      : issue),
  });
  const staleDecision = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    {
      ...decisionArgs,
      issue_revision: 6,
      source_event_ids: [openedEvent.event_id, updatedEvent.event_id, resolvedEvent.event_id, regressedEvent.event_id, unknownEvent.event_id, unreviewedIssueEvent.event_id],
    },
    createResidentPrincipal(steward.id),
    null,
    { ...decisionProvenance, turn_id: 'steward-decision-turn-2', call_id: 'steward-decision-call-2' },
  );
  assert.equal(staleDecision.success, false);
  assert.equal(staleDecision.not_executed, true);
  assert.equal(server.storage.listRoleStewardDecisions(role.id).length, 2,
    'a newer transition beyond the review checkpoint cannot add a third decision');

  const staleFollowThrough = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    followThroughArgs,
    createResidentPrincipal(steward.id),
    null,
    {
      ...followThroughProvenance,
      turn_id: 'steward-follow-through-turn-stale',
      call_id: 'steward-follow-through-call-stale',
    },
  );
  assert.equal(staleFollowThrough.success, false);
  assert.equal(staleFollowThrough.not_executed, true);
  assert.equal(runbookCalls, 1,
    'House refuses to execute against issue evidence that advanced after the linked decision');

  const shared = server.storage.createConversation({
    resident_id: steward.id,
    kind: 'chat',
    summary: 'Shared chat context',
  });
  const sharedResult = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    { action: 'overview' },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: shared.id },
  );
  assert.equal(sharedResult.success, false);
  assert.equal(sharedResult.not_executed, true);
  const sharedReviewResult = await server.toolExecutor.executeResidentCapability(
    steward.id,
    'house_steward',
    {
      action: 'complete_review',
      role_id: role.id,
      reviewed_through_cursor: reviewBatch.through_cursor,
      reviewed_through_event_id: reviewBatch.through_event_id,
      expected_revision: reviewBatch.expected_revision,
      reviewed_event_ids: reviewBatch.reviewed_event_ids,
    },
    createResidentPrincipal(steward.id),
    null,
    { agency_cycle: true, conversation_id: shared.id },
  );
  assert.equal(sharedReviewResult.success, false);
  assert.equal(sharedReviewResult.not_executed, true);

  const unappointed = createResident(server, 'Unappointed Resident');
  server.api.setResidentCapability(unappointed.id, 'house_steward', { enabled: true });
  assert.deepEqual(server.toolExecutor.getNativeToolDefinitions(unappointed.id, ['house_steward']), []);
  const unappointedResult = await server.toolExecutor.executeResidentCapability(
    unappointed.id,
    'house_steward',
    { action: 'overview' },
    createResidentPrincipal(unappointed.id),
    null,
    { agency_cycle: true, conversation_id: autonomy.id },
  );
  assert.equal(unappointedResult.success, false);
  assert.equal(unappointedResult.not_executed, true);

  await server.storage.close();
  await server.storage.initialize();
  assert.equal(server.storage.listRoleStewardDecisions(role.id).length, 2,
    'both role decisions survive a House database restart');
  const replacement = createResident(server, 'Replacement Steward for Decision History');
  server.storage.endCurrentRoleAssignment(role.id, 'house-owner', 'decision-history-handoff');
  server.storage.assignResidentToRole(role.id, replacement.id, 'house-owner');
  const originalDecisionAfterHandoff = server.storage.listRoleStewardDecisions(role.id)
    .find(item => item.id === recordedDecision.data.id);
  assert.ok(originalDecisionAfterHandoff,
    'the new role holder inherits the role record without inheriting the old resident identity');
  assert.equal(
    originalDecisionAfterHandoff.created_by_resident_id,
    steward.id,
    'House preserves original authorship internally across the handoff',
  );
  assert.throws(() => server.storage.recordRoleStewardDecision(role.id, steward.id, {
    issue_id: 'health:storage',
    issue_revision: 2,
    source_event_ids: [openedEvent.event_id, updatedEvent.event_id],
    decision: 'maintain_safe_hold',
    rationale: decisionArgs.rationale,
    authority_basis: decisionArgs.authority_basis,
    planned_action: decisionArgs.planned_action,
    turn_id: 'steward-after-handoff',
    call_id: 'steward-after-handoff-call',
  }), error => error.code === 'STEWARD_HOLDER_REQUIRED',
  'the former holder cannot create new role decisions after the handoff');

  server.storage.db.prepare(
    'DELETE FROM house_runtime_events WHERE event_id IN (?, ?)',
  ).run(
    'maintenance-steward-follow-through-started',
    'maintenance-steward-follow-through-completed',
  );
  assert.equal(
    server.storage.getRoleStewardFollowThroughByInvocation(
      role.id, followThroughProvenance.turn_id, followThroughProvenance.call_id,
    ).execution.state,
    'settled',
    'the bounded runtime journal may prune old events without erasing the durable follow-through receipt',
  );
});

test('Steward review checkpoint is durable, monotonic, and compare-and-swap guarded', async t => {
  const { server } = await startIsolatedServer(t);
  const steward = createResident(server, 'Checkpoint Steward');
  const role = server.storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Owns House operational review continuity.',
    created_by_id: 'house-owner',
  });
  server.storage.assignResidentToRole(role.id, steward.id, 'house-owner');

  const initial = server.storage.getRoleReviewCheckpoint(role.id);
  assert.equal(initial.reviewed_through_cursor, 0);
  assert.equal(initial.revision, 0);

  const event = {
    schema_version: 1,
    event_id: 'steward-review-test:event-1',
    type: 'house.issue.opened',
    turn_id: 'health:storage',
    resident_id: 'house',
    timestamp: new Date().toISOString(),
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    data: { issue: { issue_id: 'health:storage', revision: 1 } },
  };
  const cursor = server.storage.appendHouseRuntimeEvent(event);
  assert.throws(() => server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: cursor,
    reviewed_through_event_id: event.event_id,
    reviewed_event_ids: [],
    expected_revision: 0,
  }), error => error.code === 'REVIEW_CHECKPOINT_INCOMPLETE');

  const advanced = server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: cursor,
    reviewed_through_event_id: event.event_id,
    reviewed_event_ids: [event.event_id],
    expected_revision: 0,
  });
  assert.equal(advanced.advanced, true);
  assert.equal(advanced.revision, 1);
  assert.equal(advanced.reviewed_through_cursor, cursor);

  const duplicate = server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: cursor,
    reviewed_through_event_id: event.event_id,
    reviewed_event_ids: [event.event_id],
    expected_revision: 0,
  });
  assert.equal(duplicate.already_current, true);
  assert.equal(duplicate.revision, 1);

  assert.throws(() => server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: cursor + 1,
    reviewed_through_event_id: 'not-in-journal',
    reviewed_event_ids: [event.event_id],
    expected_revision: 1,
  }), error => error.code === 'REVIEW_CHECKPOINT_EVENT_MISMATCH');

  const staleDuplicate = server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: cursor,
    reviewed_through_event_id: event.event_id,
    reviewed_event_ids: [event.event_id],
    expected_revision: 0,
  });
  assert.equal(staleDuplicate.already_current, true);
  assert.equal(staleDuplicate.revision, 1);

  const nextEvent = { ...event, event_id: 'steward-review-test:event-2', type: 'house.issue.updated' };
  const nextCursor = server.storage.appendHouseRuntimeEvent(nextEvent);
  assert.throws(() => server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: 0,
    reviewed_through_event_id: null,
    reviewed_event_ids: [],
    expected_revision: 1,
  }), error => error.code === 'REVIEW_CHECKPOINT_REGRESSION');

  await server.storage.close();
  await server.storage.initialize();
  const restored = server.storage.getRoleReviewCheckpoint(role.id);
  assert.equal(restored.reviewed_through_cursor, cursor);
  assert.equal(restored.reviewed_through_event_id, event.event_id);
  assert.equal(restored.revision, 1);

  const replacement = createResident(server, 'Replacement Steward');
  server.storage.endCurrentRoleAssignment(role.id, 'house-owner', 'handoff');
  server.storage.assignResidentToRole(role.id, replacement.id, 'house-owner');
  assert.throws(() => server.storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: nextCursor,
    reviewed_through_event_id: nextEvent.event_id,
    reviewed_event_ids: [nextEvent.event_id],
    expected_revision: 1,
  }), error => error.code === 'STEWARD_HOLDER_REQUIRED');
  const resumed = server.storage.advanceRoleReviewCheckpoint(role.id, replacement.id, {
    reviewed_through_cursor: nextCursor,
    reviewed_through_event_id: nextEvent.event_id,
    reviewed_event_ids: [nextEvent.event_id],
    expected_revision: 1,
  });
  assert.equal(resumed.revision, 2);
  assert.equal(resumed.reviewed_through_event_id, nextEvent.event_id);
});
