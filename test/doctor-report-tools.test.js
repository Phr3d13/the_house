import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

function createHarness({
  patientLifecycle = null,
  participants = [{
    participant_kind: 'resident',
    participant_id: 'doctor-a',
    role: 'member',
    status: 'accepted',
  }],
  sourceMessage = null,
} = {}) {
  const residents = new Map([
    ['doctor-a', { id: 'doctor-a', name: 'Dr. House', status: 'active' }],
    ['patient-a', { id: 'patient-a', name: 'Patient A', status: 'active' }],
  ]);
  const activities = new Map();
  const events = [];
  const queued = [];
  const doctorPage = {
    id: 'doctor-page:system-pause:patient-a:one:doctor-a',
    type: 'doctor_page',
    status: 'claimed',
    source_id: 'system-pause:patient-a:one',
    payload: { page_kind: 'system_pause_review', incident_id: 'system-pause:patient-a:one', patient_resident_id: 'patient-a' },
  };
  const patientState = patientLifecycle || {
    owner_paused: true,
    items: [{
      id: 'patient-work-1',
      type: 'intention',
      status: 'claimed',
      lease_expires_at: new Date(Date.now() - 60_000).toISOString(),
    }],
  };
  const storage = {
    getResident: id => residents.get(id) || null,
    isResidentCapabilityEnabled: () => true,
    getConversation: id => id === 'doctor-private' ? {
      id, resident_id: 'doctor-a', kind: 'chat', room_id: null,
    } : null,
    getConversationParticipants: () => structuredClone(participants),
    getConversationMessage: id => id === sourceMessage?.id ? structuredClone(sourceMessage) : null,
    listResidentConversationTurns: () => [],
    listConversationTurnToolCalls: () => [],
    listProviderAttempts: () => [],
    listProviderRecoveryReviews: () => [],
    listWorkCheckpoints: () => [],
    addAgencyActivity(input) {
      const row = {
        id: input.id || `activity-${activities.size + 1}`,
        ...structuredClone(input),
        details: structuredClone(input.details || {}),
        created_at: new Date().toISOString(),
      };
      activities.set(row.id, row);
      return structuredClone(row);
    },
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
  };
  const workStack = {
    list: id => id === 'patient-a'
      ? structuredClone(patientState)
      : { mode: 'awake', owner_paused: false, items: [] },
    async enqueue(id, item) {
      queued.push({ resident_id: id, ...structuredClone(item) });
      return { duplicate: false, item };
    },
  };
  const eventBus = { async publish(event) { events.push(structuredClone(event)); return { delivered: 1 }; } };
  const executor = new ToolExecutor({
    storage, workStack, eventBus,
    turnCoordinator: { getResidentStats: () => ({ active: 0, queued: 0 }) },
    autonomyScheduler: { getStats: () => ({ active_residents: [] }) },
    approvalManager: { async request() { throw new Error('reporting must not request repair approval'); } },
  });
  const provenance = {
    conversation_id: 'doctor-private',
    turn_id: 'doctor-turn-1',
    call_id: 'doctor-inspect-call-1',
    lifecycle_work_item: doctorPage,
  };
  return { executor, storage, activities, events, queued, provenance, doctorPage };
}

const reportArgs = overrides => ({
  action: 'report',
  resident_id: 'patient-a',
  page_id: 'doctor-page:system-pause:patient-a:one:doctor-a',
  severity: 'issue',
  confidence: 'high',
  diagnosis: 'The resident is paused and has one old ordinary work claim.',
  evidence: ['The patient is owner-paused.', 'The ordinary work lease expired.'],
  recommendation: 'Keep the resident paused until the exact attempt is reconciled.',
  owner_action_required: false,
  approval_required: false,
  proposed_action: 'none',
  ...overrides,
});

async function inspectBeforeReport(harness) {
  const inspection = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    { action: 'inspect', resident_id: 'patient-a' },
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );
  assert.equal(inspection.success, true);
  assert.equal(typeof inspection.data.inspection_id, 'string');
  return inspection.data.inspection_id;
}

test('an authenticated House owner can guide a Doctor through a private inspection and same-turn report', async () => {
  const ownerMessage = {
    id: 'owner-message-1',
    conversation_id: 'doctor-private',
    role: 'user',
    metadata: { sender: { kind: 'owner', id: 'house-owner' } },
  };
  const harness = createHarness({ sourceMessage: ownerMessage });
  const provenance = {
    ...harness.provenance,
    lifecycle_work_item: null,
    source_message_id: ownerMessage.id,
  };
  const inspection = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    { action: 'inspect', resident_id: 'patient-a' },
    createResidentPrincipal('doctor-a'), null, provenance,
  );

  assert.equal(inspection.success, true);
  assert.equal(inspection.data.review_mode, 'owner_guided_private_chat');
  assert.match(inspection.data.page_id, /^doctor-guided-review-/);
  const receipt = harness.storage.getAgencyActivity(inspection.data.inspection_id);
  assert.equal(receipt.details.owner_guided, true);
  assert.equal(receipt.details.source_message_id, ownerMessage.id);

  const report = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({
      page_id: inspection.data.page_id,
      inspection_id: inspection.data.inspection_id,
    }),
    createResidentPrincipal('doctor-a'), null, provenance,
  );
  assert.equal(report.success, true);
  assert.equal(report.data.page_id, inspection.data.page_id);
  const savedReport = [...harness.activities.values()].find(row =>
    row.details?.doctor_record_type === 'report');
  assert.ok(savedReport);
  assert.equal(savedReport.details.incident_id, null);
  assert.equal(savedReport.details.inspection_id, inspection.data.inspection_id);
  assert.equal(
    [...harness.activities.values()].some(row =>
      row.details?.doctor_record_type === 'incident_reviewed'),
    false,
    'an owner-guided discussion must not close a separately paged incident',
  );
});

test('an owner-guided Doctor conversation rejects additional or pending participants', async () => {
  const ownerMessage = {
    id: 'owner-message-1',
    conversation_id: 'doctor-private',
    role: 'user',
    metadata: { sender: { kind: 'owner', id: 'house-owner' } },
  };
  const harness = createHarness({
    sourceMessage: ownerMessage,
    participants: [
      {
        participant_kind: 'resident',
        participant_id: 'doctor-a',
        role: 'member',
        status: 'accepted',
      },
      {
        participant_kind: 'resident',
        participant_id: 'patient-a',
        role: 'member',
        status: 'pending',
      },
    ],
  });
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    { action: 'inspect', resident_id: 'patient-a' },
    createResidentPrincipal('doctor-a'), null, {
      ...harness.provenance,
      source_message_id: ownerMessage.id,
    },
  );
  assert.equal(result.success, false);
  assert.match(result.error, /private one-to-one conversation/i);
  assert.equal(result.not_executed, true);
});

test('Doctor report is tied to the exact claimed private page and creates an owner-only durable event', async () => {
  const harness = createHarness();
  const inspectionId = await inspectBeforeReport(harness);
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor', reportArgs({ severity: 'emergency', inspection_id: inspectionId }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );

  assert.equal(result.success, true);
  assert.equal(result.data.severity, 'emergency');
  assert.equal(result.data.patient_resident_id, 'patient-a');
  assert.equal(result.data.patient_unpaused, false);
  assert.equal(result.data.owner_event_published, true);
  const report = [...harness.activities.values()].find(row => row.details?.doctor_record_type === 'report');
  assert.ok(report);
  assert.equal(report.resident_id, 'doctor-a');
  assert.equal(report.details.inspection_id, inspectionId);
  assert.equal(report.details.inspection_turn_id, 'doctor-turn-1');
  assert.ok([...harness.activities.values()].some(row => row.details?.doctor_record_type === 'inspection'));
  const incidentReview = [...harness.activities.values()].find(row =>
    row.resident_id === 'patient-a' && row.details?.doctor_record_type === 'incident_reviewed');
  assert.ok(incidentReview, 'the exact patient incident is durably marked reviewed');
  assert.equal(incidentReview.details.incident_id, 'system-pause:patient-a:one');
  assert.equal(incidentReview.details.report_id, report.id);
  assert.equal(harness.activities.size > 0, true);
  assert.equal(harness.events.length, 1);
  assert.equal(harness.events[0].scope, 'owner');
  assert.equal(harness.events[0].type, 'doctor.page.created');
  assert.equal(harness.events[0].resident_id, 'doctor-a');
  assert.equal(harness.events[0].data.report_id, report.id);
});

test('Doctor cannot submit a report for an arbitrary patient or a different page', async () => {
  const harness = createHarness();
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({ resident_id: 'some-other-resident' }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );

  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.equal([...harness.activities.values()].some(row => row.details?.doctor_record_type === 'report'), false);
  assert.equal(harness.events.length, 0);
});

test('a Doctor reconciliation proposal queues one separate exact action item but does not execute it', async () => {
  const harness = createHarness();
  const inspectionId = await inspectBeforeReport(harness);
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({
      inspection_id: inspectionId,
      owner_action_required: true,
      owner_action: 'Approve reconciliation of patient-work-1 after reviewing the evidence.',
      approval_required: true,
      proposed_action: 'reconcile_stale_work',
      work_item_id: 'patient-work-1',
    }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );

  assert.equal(result.success, true);
  assert.equal(result.data.action_queue_status, 'queued');
  assert.equal(harness.queued.length, 1);
  assert.equal(harness.queued[0].type, 'doctor_action');
  assert.equal(harness.queued[0].payload.patient_resident_id, 'patient-a');
  assert.equal(harness.queued[0].payload.work_item_id, 'patient-work-1');
  assert.equal(harness.queued[0].payload.report_id, result.data.report_id);
  assert.equal(harness.events[0].data.action_queue_status, 'queued');
});

test('Doctor inspection distinguishes live, expired, and unverifiable work leases', async () => {
  const future = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const harness = createHarness({ patientLifecycle: {
    owner_paused: true,
    items: [
      { id: 'missing-expiry', type: 'intention', status: 'claimed' },
      { id: 'invalid-expiry', type: 'intention', status: 'claimed', lease_expires_at: 'not-a-date' },
      { id: 'live-expiry', type: 'intention', status: 'claimed', lease_expires_at: future },
      { id: 'expired-expiry', type: 'intention', status: 'claimed', lease_expires_at: past },
    ],
  } });
  harness.storage.listResidentConversationTurns = () => [];
  harness.storage.listConversationTurnToolCalls = () => [];
  harness.storage.listProviderAttempts = () => [];
  harness.storage.listProviderRecoveryReviews = () => [];
  harness.storage.listWorkCheckpoints = () => [];
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor', { action: 'inspect', resident_id: 'patient-a' },
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );

  assert.equal(result.success, true);
  const items = new Map(result.data.work_items.map(item => [item.id, item]));
  assert.equal(items.get('missing-expiry').lease_state, 'unverifiable');
  assert.equal(items.get('missing-expiry').stale_claim, false);
  assert.equal(items.get('invalid-expiry').lease_state, 'unverifiable');
  assert.equal(items.get('invalid-expiry').stale_claim, false);
  assert.equal(items.get('live-expiry').lease_state, 'live');
  assert.equal(items.get('live-expiry').stale_claim, false);
  assert.equal(items.get('expired-expiry').lease_state, 'expired_candidate');
  assert.equal(items.get('expired-expiry').stale_claim, true);
  assert.equal(result.data.summary.work_queue.stale_claims, 1);
  assert.equal(result.data.summary.work_queue.unverifiable_claims, 2);
});


test('Doctor reports require evidence and Emergency cannot be low-confidence', async () => {
  const harness = createHarness();
  const inspectionId = await inspectBeforeReport(harness);
  const noEvidence = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({ inspection_id: inspectionId, evidence: [] }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );
  assert.equal(noEvidence.success, false);
  assert.equal(noEvidence.not_executed, true);

  const lowConfidenceEmergency = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({ inspection_id: inspectionId, severity: 'emergency', confidence: 'low' }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );
  assert.equal(lowConfidenceEmergency.success, false);
  assert.equal(lowConfidenceEmergency.not_executed, true);
  assert.equal([...harness.activities.values()].some(row => row.details?.doctor_record_type === 'report'), false);
});

test('a duplicate Doctor report cannot replace the durable diagnosis or action proposal', async () => {
  const harness = createHarness();
  const inspectionId = await inspectBeforeReport(harness);
  const first = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor', reportArgs({ inspection_id: inspectionId }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );
  assert.equal(first.success, true);
  const conflicting = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({ inspection_id: inspectionId, diagnosis: 'A different diagnosis from the same page.' }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );
  assert.equal(conflicting.success, false);
  assert.equal(conflicting.not_executed, true);
  const saved = harness.storage.getAgencyActivity(first.data.report_id);
  assert.equal(saved.details.diagnosis, 'The resident is paused and has one old ordinary work claim.');
});

test('Doctor report cannot be submitted without a same-turn inspection receipt', async () => {
  const harness = createHarness();
  const noReceipt = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({ inspection_id: 'missing-inspection-receipt' }),
    createResidentPrincipal('doctor-a'), null, harness.provenance,
  );
  assert.equal(noReceipt.success, false);
  assert.equal(noReceipt.not_executed, true);

  const inspectionId = await inspectBeforeReport(harness);
  const differentTurn = { ...harness.provenance, turn_id: 'another-private-turn' };
  const staleReceipt = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_doctor',
    reportArgs({ inspection_id: inspectionId }),
    createResidentPrincipal('doctor-a'), null, differentTurn,
  );
  assert.equal(staleReceipt.success, false);
  assert.equal(staleReceipt.not_executed, true);
  assert.equal([...harness.activities.values()].some(row => row.details?.doctor_record_type === 'report'), false);
  assert.equal(harness.events.length, 0);
});


test('a resident with historical Doctor confidentiality can read their own autonomy session from private chat', async () => {
  const harness = createHarness();
  // The Doctor role is no longer enabled; historical Doctor records retain
  // confidentiality classification without taking away self-observation.
  harness.storage.isResidentCapabilityEnabled = (_residentId, capability) => capability !== 'house_doctor';
  harness.storage.listAgencyActivity = () => [{
    id: 'old-doctor-report',
    resident_id: 'doctor-a',
    activity_type: 'note',
    details: { doctor_record_type: 'report' },
  }];
  harness.storage.getConversation = id => id === 'doctor-private'
    ? { id, resident_id: 'doctor-a', kind: 'chat', room_id: null }
    : id === 'own-autonomy'
      ? { id, resident_id: 'doctor-a', kind: 'autonomy', room_id: null }
      : null;
  harness.storage.getConversationTurn = id => id === 'own-session'
    ? {
        id, resident_id: 'doctor-a', conversation_id: 'own-autonomy',
        status: 'completed', user_message_id: 'own-user-message',
        assistant_message_id: 'own-assistant-message',
      }
    : null;
  harness.storage.getConversationMessage = id => ({
    id, role: id === 'own-user-message' ? 'user' : 'assistant',
    content: id === 'own-user-message' ? 'Check my recent autonomy work.' : 'I completed the review.',
  });
  harness.storage.listConversationTurnToolCalls = () => [];
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_read_autonomy_session', { turn_id: 'own-session' },
    createResidentPrincipal('doctor-a'), null, {
      ...harness.provenance, lifecycle_work_item: null,
    },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.session_id, 'own-session');
  assert.equal(result.data.messages.length, 2);
});

test('a resident cannot read another resident autonomy session, even from private chat', async () => {
  const harness = createHarness();
  harness.storage.getConversation = id => id === 'doctor-private'
    ? { id, resident_id: 'doctor-a', kind: 'chat', room_id: null }
    : id === 'patient-autonomy'
      ? { id, resident_id: 'patient-a', kind: 'autonomy', room_id: null }
      : null;
  harness.storage.getConversationTurn = id => id === 'patient-session'
    ? { id, resident_id: 'patient-a', conversation_id: 'patient-autonomy' }
    : null;
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_read_autonomy_session', { turn_id: 'patient-session' },
    createResidentPrincipal('doctor-a'), null, {
      ...harness.provenance, lifecycle_work_item: null,
    },
  );
  assert.equal(result.success, false);
  assert.match(result.error, /not found for this resident/);
});

test('historical Doctor confidentiality blocks self-history reads in a shared chat', async () => {
  const harness = createHarness();
  harness.storage.getConversation = id => id === 'shared-chat'
    ? { id, resident_id: 'doctor-a', kind: 'chat', room_id: null }
    : null;
  harness.storage.getConversationParticipants = () => [
    { participant_kind: 'resident', participant_id: 'doctor-a', status: 'accepted' },
    { participant_kind: 'resident', participant_id: 'patient-a', status: 'accepted' },
  ];
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_list_autonomy_sessions', {},
    createResidentPrincipal('doctor-a'), null, {
      ...harness.provenance,
      conversation_id: 'shared-chat',
      lifecycle_work_item: null,
    },
  );
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /confidentiality/);
});

test('appointed Doctor cannot read private autonomy or tool history from a Social conversation', async () => {
  const harness = createHarness();
  harness.storage.getConversation = id => id === 'doctor-social'
    ? { id, resident_id: 'doctor-a', kind: 'social_direct', room_id: null }
    : id === 'doctor-private'
      ? { id, resident_id: 'doctor-a', kind: 'autonomy', room_id: null }
      : null;
  harness.storage.getConversationParticipants = id => id === 'doctor-social'
    ? [
        { participant_kind: 'resident', participant_id: 'doctor-a', status: 'accepted' },
        { participant_kind: 'resident', participant_id: 'patient-a', status: 'accepted' },
      ]
    : [{ participant_kind: 'resident', participant_id: 'doctor-a', status: 'accepted' }];
  const result = await harness.executor.executeResidentCapability(
    'doctor-a', 'house_read_autonomy_session', { turn_id: 'confidential-review-turn' },
    createResidentPrincipal('doctor-a'), null,
    { conversation_id: 'doctor-social' },
  );
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /confidentiality/);
});


test('Doctor review slices cannot write patient case details into other resident records', async () => {
  const harness = createHarness();
  const result = await harness.executor.executeResidentCapability(
    'doctor-a',
    'house_save_memory',
    { type: 'working_note', content: 'Patient A confidential diagnosis and case notes.' },
    createResidentPrincipal('doctor-a'),
    null,
    harness.provenance,
  );
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /Doctor review and action slices/);
  assert.equal([...harness.activities.values()].some(row =>
    row.activity_type === 'memory' ||
    JSON.stringify(row.details || {}).includes('confidential diagnosis')),
  false);
});

test('an owner-approved Doctor action that fails the fresh safety check records a terminal blocked outcome', async () => {
  const harness = createHarness({
    patientLifecycle: { owner_paused: false, items: [] },
  });
  const actionPage = {
    id: 'doctor-action:stale-patient',
    type: 'doctor_action',
    status: 'claimed',
    source_id: 'doctor-report:stale-patient',
    payload: {
      report_id: 'doctor-report:stale-patient',
      source_page_id: 'doctor-page:origin',
      patient_resident_id: 'patient-a',
      work_item_id: 'patient-work-1',
      proposed_action: 'reconcile_stale_work',
    },
  };
  harness.provenance.lifecycle_work_item = actionPage;
  harness.activities.set('doctor-report:stale-patient', {
    id: 'doctor-report:stale-patient',
    resident_id: 'doctor-a',
    activity_type: 'note',
    details: {
      doctor_record_type: 'report',
      report_id: 'doctor-report:stale-patient',
      doctor_resident_id: 'doctor-a',
      patient_resident_id: 'patient-a',
      page_id: 'doctor-page:origin',
      inspection_id: 'inspection:stale-patient',
      inspection_turn_id: 'turn:stale-patient',
      inspection_snapshot_hash: 'snapshot:stale-patient',
      approval_required: true,
      proposed_action: 'reconcile_stale_work',
      work_item_id: 'patient-work-1',
    },
  });
  harness.executor.approvalManager = {
    async request() { return { approved: true }; },
  };

  const result = await harness.executor.executeResidentCapability(
    'doctor-a',
    'house_doctor',
    {
      action: 'reconcile_stale_work',
      resident_id: 'patient-a',
      work_item_id: 'patient-work-1',
    },
    createResidentPrincipal('doctor-a'),
    null,
    harness.provenance,
  );

  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /must already be owner-paused/);
  const outcome = [...harness.activities.values()].find(activity =>
    activity.details?.doctor_record_type === 'action_result');
  assert.ok(outcome, 'House records the exact refusal instead of forcing another approval cycle');
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.details.doctor_resident_id, 'doctor-a');
  assert.equal(outcome.details.report_id, 'doctor-report:stale-patient');
  assert.equal(outcome.details.action_work_item_id, actionPage.id);
  assert.equal(outcome.details.patient_resident_id, 'patient-a');
  assert.equal(outcome.details.target_work_item_id, 'patient-work-1');
  assert.equal(outcome.details.recovery_action, 'blocked');
  assert.equal(outcome.details.recovery_classification, 'not_executed');
  assert.match(outcome.details.reason, /must already be owner-paused/);
});

test('Doctor review and follow-up pages cannot read ordinary Social or workspace capabilities', async () => {
  for (const [capability, args] of [
    ['house_social_messages', { action: 'list_conversations' }],
    ['house_workspace_list', {}],
    ['house_search_memories', { query: 'patient case notes' }],
  ]) {
    const harness = createHarness();
    const result = await harness.executor.executeResidentCapability(
      'doctor-a', capability, args, createResidentPrincipal('doctor-a'), null, harness.provenance,
    );
    assert.equal(result.success, false, `${capability} is outside the bounded Doctor review capability`);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /may only perform their bounded house_doctor operation/);
  }
});

test('Doctor cannot reconcile from the review page before publishing the owner report', async () => {
  const harness = createHarness();
  const result = await harness.executor.executeResidentCapability(
    'doctor-a',
    'house_doctor',
    { action: 'reconcile_stale_work', resident_id: 'patient-a', work_item_id: 'patient-work-1' },
    createResidentPrincipal('doctor-a'),
    null,
    harness.provenance,
  );
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /exact claimed follow-up page/);
  assert.equal([...harness.activities.values()].some(row =>
    row.details?.doctor_record_type === 'action_approval'), false,
  'no approval prompt is created before the owner can review the diagnosis and evidence');
});

test('a generic private Doctor conversation cannot request reconciliation', async () => {
  const harness = createHarness();
  harness.provenance.lifecycle_work_item = null;
  harness.executor.approvalManager = {
    async request() { throw new Error('generic Doctor conversation must not open an approval prompt'); },
  };
  const result = await harness.executor.executeResidentCapability(
    'doctor-a',
    'house_doctor',
    { action: 'reconcile_stale_work', resident_id: 'patient-a', work_item_id: 'patient-work-1' },
    createResidentPrincipal('doctor-a'),
    null,
    harness.provenance,
  );
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /exact claimed follow-up page/);
  assert.equal([...harness.activities.values()].some(row =>
    row.details?.doctor_record_type === 'action_approval'), false);
});

test('a Doctor follow-up cannot substitute a different patient work item', async () => {
  const harness = createHarness();
  harness.provenance.lifecycle_work_item = {
    id: 'doctor-action:report-bound',
    type: 'doctor_action',
    status: 'claimed',
    payload: {
      report_id: 'doctor-report:bound',
      source_page_id: 'doctor-page:origin',
      patient_resident_id: 'patient-a',
      work_item_id: 'patient-work-1',
      proposed_action: 'reconcile_stale_work',
    },
  };
  harness.activities.set('doctor-report:bound', {
    id: 'doctor-report:bound',
    resident_id: 'doctor-a',
    activity_type: 'note',
    details: {
      doctor_record_type: 'report',
      report_id: 'doctor-report:bound',
      doctor_resident_id: 'doctor-a',
      patient_resident_id: 'patient-a',
      page_id: 'doctor-page:origin',
      inspection_id: 'inspection:bound',
      inspection_turn_id: 'turn:bound',
      inspection_snapshot_hash: 'snapshot:bound',
      approval_required: true,
      proposed_action: 'reconcile_stale_work',
      work_item_id: 'patient-work-1',
    },
  });
  const result = await harness.executor.executeResidentCapability(
    'doctor-a',
    'house_doctor',
    { action: 'reconcile_stale_work', resident_id: 'patient-a', work_item_id: 'patient-work-2' },
    createResidentPrincipal('doctor-a'),
    null,
    harness.provenance,
  );
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /exact claimed follow-up page/);
  const outcome = [...harness.activities.values()].find(row =>
    row.details?.doctor_record_type === 'action_result');
  assert.ok(outcome, 'the exact follow-up is closed as blocked rather than repeatedly requesting approval');
  assert.equal(outcome.details.report_id, 'doctor-report:bound');
  assert.equal(outcome.details.action_work_item_id, 'doctor-action:report-bound');
  assert.equal(outcome.details.target_work_item_id, 'patient-work-1');
  assert.equal(outcome.details.recovery_action, 'blocked');
});

