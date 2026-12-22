import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseAPI } from '../src/api/v1.js';

test('owner lifecycle inspection reports phase, intentions, and queued work', async () => {
  const settings = new Map([['resident-a', {
    enabled: true,
    next_wake_at: null,
    lifecycle: { version: 1, mode: 'asleep', phase: 'asleep', reason: 'no_work',
      desires: [], intentions: [], items: [] },
  }]]);
  const storage = {
    getResident: id => id === 'resident-a' ? { id, status: 'active' } : null,
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
  };
  const api = new HouseAPI(storage);
  api.autonomyScheduler = {
    getStats: () => ({
      running: true, tick_active: false,
      active_residents: [], deferred_busy_residents: [], pending_wake_residents: [],
    }),
  };
  const created = await api.workStack.manageIntention('resident-a', {
    action: 'create',
    title: 'Investigate lifecycle continuity',
    next_action: 'Check the owner interaction context.',
  });
  assert.equal(created.intention.status, 'active');
  const response = api.getResidentLifecycle('resident-a');
  assert.equal(response.success, true);
  assert.equal(response.data.mode, 'awake');
  assert.equal(response.data.phase, 'considering');
  assert.equal(response.data.active_intentions[0].id, created.intention.id);
  assert.equal(response.data.pending_work[0].type, 'intention');
  assert.equal(response.data.pending_work_count, 1);
  assert.equal(response.data.scheduler.running, true);
});


function makeDoctorPagerFixture({ appointedDoctors = [], extraResidents = [] } = {}) {
  const residents = [
    { id: 'patient-a', name: 'Patient A', status: 'active' },
    ...extraResidents.map(entry => ({ id: entry.id, name: entry.name || entry.id, status: 'active' })),
    { id: 'doctor-a', name: 'Doctor A', status: 'active' },
    { id: 'doctor-paused', name: 'Paused Doctor', status: 'active' },
    { id: 'doctor-inactive', name: 'Inactive Doctor', status: 'inactive' },
  ];
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
    ...extraResidents.map(entry => [entry.id, { enabled: true, lifecycle: structuredClone(entry.lifecycle) }]),
    ['doctor-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'resident_rest', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
    ['doctor-paused', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: true,
      items: [], desires: [], intentions: [],
    } }],
    ['doctor-inactive', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
  ]);
  const capabilities = new Set(appointedDoctors.map(id => `${id}:house_doctor`));
  const activities = new Map();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => residents,
    setResidentCapabilityEnabled: (id, capability, enabled) => {
      const key = `${id}:${capability}`;
      if (enabled) capabilities.add(key); else capabilities.delete(key);
      return { resident_id: id, capability, enabled };
    },
    isResidentCapabilityEnabled: (id, capability) => capabilities.has(`${id}:${capability}`),
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      const existing = activities.get(input.id);
      if (existing) return structuredClone(existing);
      const row = {
        id: input.id || `activity:${activities.size + 1}`,
        ...structuredClone(input),
        details: structuredClone(input.details || {}),
        created_at: new Date().toISOString(),
      };
      activities.set(row.id, row);
      return structuredClone(row);
    },
  };
  return { storage, settings, residents, capabilities, activities };
}

test('owner can explicitly wake a resident from a pre-existing open-ended rest state', async () => {
  const fixture = makeDoctorPagerFixture();
  const api = new HouseAPI(fixture.storage);
  const wakeRequests = [];
  api.autonomyScheduler = {
    wakeResident(residentId, options) { wakeRequests.push({ residentId, options }); return true; },
  };

  const before = api.workStack.list('doctor-a');
  assert.equal(before.mode, 'asleep');
  assert.equal(before.reason, 'resident_rest');
  assert.equal(before.rest_kind, null, 'exercise the legacy state shape');

  const result = await api.controlResidentLifecycle('doctor-a', { action: 'wake' });
  assert.equal(result.success, true);
  assert.equal(result.data.lifecycle.mode, 'awake');
  assert.equal(result.data.lifecycle.rest_kind, null);
  assert.equal(result.data.lifecycle.reason, 'owner_woke_resident');
  assert.equal(wakeRequests.length, 1);
  assert.equal(wakeRequests[0].options.externalEvent, true);
});



test('owner wake does not bypass an owner pause or House safety hold', async () => {
  const fixture = makeDoctorPagerFixture();
  const api = new HouseAPI(fixture.storage);
  await api.workStack.setOwnerPaused('doctor-a', true, 'owner maintenance');

  const ownerPaused = await api.controlResidentLifecycle('doctor-a', { action: 'wake' });
  assert.equal(ownerPaused.success, false);
  assert.equal(ownerPaused.code, 'RESIDENT_PAUSED');
  assert.equal(api.workStack.list('doctor-a').owner_paused, true);

  await api.workStack.setOwnerPaused('doctor-a', false, 'owner maintenance complete');
  await api.workStack.setMode('doctor-a', 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  const safetyHeld = await api.controlResidentLifecycle('doctor-a', { action: 'wake' });
  assert.equal(safetyHeld.success, false);
  assert.equal(safetyHeld.code, 'PROVIDER_OUTCOME_UNCERTAIN');
  assert.equal(api.workStack.list('doctor-a').system_paused, true);
});


test('owner pause and stop do not page the Doctor or create system incidents', async () => {
  const fixture = makeDoctorPagerFixture({ appointedDoctors: ['doctor-a'] });
  const api = new HouseAPI(fixture.storage);
  api.autonomyScheduler = { activeResidents: new Set(), tick: async () => {} };

  const paused = await api.controlResidentLifecycle('patient-a', {
    action: 'pause', reason: 'preparing the House for shutdown',
  });
  assert.equal(paused.success, true);
  assert.equal(paused.data.doctor_pages_queued, 0);
  assert.equal(paused.data.owner_paused, true);
  assert.equal(paused.data.system_paused, false);
  assert.equal(paused.data.resident_paused, true);
  assert.equal(paused.data.pause_source, 'owner');
  await api.controlResidentLifecycle('patient-a', { action: 'resume' });
  const stopped = await api.controlResidentLifecycle('patient-a', {
    action: 'stop', reason: 'preparing the House for shutdown',
  });
  assert.equal(stopped.success, true);
  assert.equal(stopped.data.doctor_pages_queued, 0);
  assert.equal(api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page').length, 0);
  assert.equal([...fixture.activities.values()].filter(activity =>
    ['incident', 'incident_delivery_failure'].includes(activity.details?.doctor_record_type),
  ).length, 0);
  assert.equal(api.workStack.list('patient-a').owner_paused, true);
});

test('a system safety hold creates one confidential Doctor page per appointed Doctor', async () => {
  const fixture = makeDoctorPagerFixture({
    appointedDoctors: ['doctor-a', 'doctor-paused', 'doctor-inactive'],
  });
  const api = new HouseAPI(fixture.storage);

  const held = await api.workStack.setMode('patient-a', 'asleep', 'provider_outcome_uncertain', {
    allowPending: true,
  });
  assert.equal(held.success, true);
  assert.equal(held.state.owner_paused, false,
    'a system safety hold is not mislabeled as an owner pause');
  assert.equal(held.state.system_paused, true);
  const incident = [...fixture.activities.values()].find(activity =>
    activity.details?.doctor_record_type === 'incident',
  );
  assert.equal(incident.details.pause_source, 'system');
  assert.equal(incident.details.pause_reason, 'provider_outcome_uncertain');

  for (const doctorId of ['doctor-a', 'doctor-paused', 'doctor-inactive']) {
    const pages = api.workStack.list(doctorId).items.filter(item => item.type === 'doctor_page');
    assert.equal(pages.length, 1);
    assert.equal(pages[0].payload.page_kind, 'system_pause_review');
    assert.equal(pages[0].payload.patient_resident_id, 'patient-a');
  }
  await api.workStack.setMode('patient-a', 'asleep', 'provider_outcome_uncertain', {
    allowPending: true,
  });
  assert.equal(api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page').length, 1,
    'repeated reconciliation sweeps during the same hold do not duplicate Doctor pages');
});

test('owner resume cannot bypass an active system safety hold, but clears it after reconciliation', async () => {
  const fixture = makeDoctorPagerFixture();
  const api = new HouseAPI(fixture.storage);
  await api.workStack.setMode('patient-a', 'asleep', 'capability_outcome_uncertain', { allowPending: true });

  const blocked = await api.controlResidentLifecycle('patient-a', { action: 'resume' });
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, 'CAPABILITY_OUTCOME_UNCERTAIN');
  assert.equal(api.workStack.list('patient-a').owner_paused, false);
  assert.equal(api.workStack.list('patient-a').system_paused, true);

  await api.workStack.setMode('patient-a', 'asleep', 'owner_reconciled_interrupted_work', { allowPending: true });
  const resumed = await api.controlResidentLifecycle('patient-a', { action: 'resume' });
  assert.equal(resumed.success, true);
  assert.equal(resumed.data.lifecycle.owner_paused, false);
  assert.equal(resumed.data.lifecycle.system_paused, false);
});

test('House startup refresh backfills legacy system holds for already-appointed Doctors', async () => {
  const fixture = makeDoctorPagerFixture({ appointedDoctors: ['doctor-a'] });
  const previous = fixture.settings.get('patient-a');
  const pauseAt = '2026-12-17T10:00:00.000Z';
  fixture.settings.set('patient-a', {
    ...previous,
    lifecycle: {
      ...previous.lifecycle,
      mode: 'asleep',
      reason: 'owner_reconciled_interrupted_work',
      system_paused: true,
      system_pause_reason: 'provider_outcome_uncertain',
      system_paused_at: pauseAt,
      last_system_pause_id: 'system-pause:patient-a:legacy-startup',
      last_system_pause_at: pauseAt,
      last_system_pause_reason: 'provider_outcome_uncertain',
    },
  });
  fixture.storage.listResidents = () => ({
    data: fixture.residents,
    pagination: { total_pages: 1 },
  });
  const api = new HouseAPI(fixture.storage);

  await api.refreshResidentOutcomeHolds();

  const pages = api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page');
  assert.equal(pages.length, 1);
  assert.equal(pages[0].payload.incident_id, 'system-pause:patient-a:legacy-startup');
  assert.equal(pages[0].payload.page_kind, 'system_pause_review');
});

test('a House system safety hold blocks direct agency cycles regardless of caller source', async () => {
  const fixture = makeDoctorPagerFixture();
  const api = new HouseAPI(fixture.storage, { runtime: { isInitialized: true } });
  await api.workStack.setMode('patient-a', 'asleep', 'provider_outcome_uncertain', { allowPending: true });

  const directOwnerCycle = await api.runAgencyCycle('patient-a', { timeout: 1000 }, { source: 'owner' });
  assert.equal(directOwnerCycle.success, false);
  assert.equal(directOwnerCycle.code, 'PROVIDER_OUTCOME_UNCERTAIN');
  assert.match(directOwnerCycle.error, /system safety hold/i);
  assert.equal(api.workStack.list('patient-a').owner_paused, false);
  assert.equal(api.workStack.list('patient-a').system_paused, true);
});

test('normal resident rest and owner-paused residents do not produce Doctor backfill pages', async () => {
  const fixture = makeDoctorPagerFixture({
    extraResidents: [{
      id: 'owner-paused-patient',
      lifecycle: {
        mode: 'asleep', reason: 'owner_pause', owner_paused: true,
        owner_pause_reason: 'preparing shutdown',
        owner_paused_at: '2026-12-17T10:00:00.000Z',
        items: [], desires: [], intentions: [],
      },
    }],
  });
  const api = new HouseAPI(fixture.storage);
  await api.workStack.setMode('patient-a', 'asleep', 'no_pending_work', { allowPending: true });
  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 0);
  assert.equal(api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page').length, 0);
});

test('appointing a Doctor backfills an unassigned system hold after the patient resumes', async () => {
  const fixture = makeDoctorPagerFixture();
  const api = new HouseAPI(fixture.storage);
  await api.workStack.setMode('patient-a', 'asleep', 'capability_outcome_uncertain', { allowPending: true });
  await api.workStack.setMode('patient-a', 'asleep', 'owner_reconciled_interrupted_work', { allowPending: true });

  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  const page = api.workStack.list('doctor-a').items.find(item => item.type === 'doctor_page');
  assert.equal(page.payload.page_kind, 'system_pause_review');
  assert.equal(page.payload.pause_reason, 'capability_outcome_uncertain');
  assert.equal(api.workStack.list('patient-a').reason, 'owner_reconciled_interrupted_work');
});

test('a failed system incident journal write is retained as a backfillable delivery-failure record', async () => {
  const fixture = makeDoctorPagerFixture();
  const originalAdd = fixture.storage.addAgencyActivity;
  fixture.storage.addAgencyActivity = input => {
    if (input.details?.doctor_record_type === 'incident') {
      throw new Error('simulated incident journal write failure');
    }
    return originalAdd(input);
  };
  const api = new HouseAPI(fixture.storage);
  await api.workStack.setMode('patient-a', 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  const failure = [...fixture.activities.values()].find(activity =>
    activity.details?.doctor_record_type === 'incident_delivery_failure',
  );
  assert.ok(failure);
  assert.equal(failure.details.pause_source, 'system');

  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  assert.equal(api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page').length, 1);
});

test('Doctor appointment ignores legacy owner-pause incidents and reconstructs only legacy system holds', async () => {
  const fixture = makeDoctorPagerFixture({
    extraResidents: [{
      id: 'legacy-owner-paused',
      lifecycle: {
        mode: 'asleep', reason: 'owner_pause', owner_paused: true,
        owner_pause_reason: 'shutdown preparation',
        owner_paused_at: '2026-12-17T10:00:00.000Z',
        items: [], desires: [], intentions: [],
      },
    }, {
      id: 'legacy-system-held',
      lifecycle: {
        mode: 'asleep', reason: 'owner_pause', owner_paused: true,
        owner_pause_reason: 'provider_outcome_uncertain',
        owner_paused_at: '2026-12-17T11:00:00.000Z',
        items: [], desires: [], intentions: [],
      },
    }],
  });
  const api = new HouseAPI(fixture.storage);
  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  const pages = api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page');
  assert.equal(pages.length, 1);
  assert.equal(pages[0].payload.patient_resident_id, 'legacy-system-held');
  assert.equal(pages[0].payload.pause_reason, 'provider_outcome_uncertain');
});

test('verified Doctor reports close only their exact system-pause incident during appointment backfill', async () => {
  const fixture = makeDoctorPagerFixture();
  const verifiedIncidentId = 'system-pause:patient-a:verified';
  const openIncidentId = 'system-pause:patient-a:open';
  fixture.activities.set('incident-verified', {
    id: 'incident-verified', resident_id: 'patient-a',
    details: {
      doctor_record_type: 'incident', pause_source: 'system',
      incident_id: verifiedIncidentId, patient_name: 'Patient A',
      pause_reason: 'provider_outcome_uncertain',
      paused_at: '2026-12-17T10:00:00.000Z',
    },
  });
  fixture.activities.set('report-verified', {
    id: 'report-verified', resident_id: 'doctor-a',
    details: {
      doctor_record_type: 'report', report_id: 'report-verified',
      incident_id: verifiedIncidentId, page_id: 'page-verified',
      patient_resident_id: 'patient-a', doctor_resident_id: 'doctor-a',
      inspection_id: 'inspection-verified', inspection_turn_id: 'turn-verified',
      inspection_snapshot_hash: 'verified-snapshot-hash',
    },
  });
  fixture.activities.set('incident-open', {
    id: 'incident-open', resident_id: 'patient-a',
    details: {
      doctor_record_type: 'incident', pause_source: 'system',
      incident_id: openIncidentId, patient_name: 'Patient A',
      pause_reason: 'capability_outcome_uncertain',
      paused_at: '2026-12-17T11:00:00.000Z',
    },
  });
  const api = new HouseAPI(fixture.storage);
  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  const pages = api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page');
  assert.equal(pages.length, 1);
  assert.equal(pages[0].payload.incident_id, openIncidentId);
});

test('owner recovery distinguishes prior-attempt turn lineage from a missing current continuation turn', () => {
  const residentId = 'resident-recovery-lineage';
  const currentAttemptKey = 'lifecycle:' + 'a'.repeat(64);
  const previousAttemptKey = 'lifecycle:' + 'b'.repeat(64);
  const previousTurn = {
    id: 'previous-attempt-turn',
    resident_id: residentId,
    conversation_id: 'resident-private-chat',
    idempotency_key: previousAttemptKey,
    status: 'interrupted',
  };
  const workItemId = 'owner-recovery:parent-checkpoint';
  const checkpoint = {
    id: 'child-checkpoint',
    resident_id: residentId,
    work_item_id: workItemId,
    conversation_id: 'resident-private-chat',
    status: 'interrupted',
    intent: 'Owner-reviewed continuation: resume_awake_lifecycle',
    next_action: 'resume_awake_lifecycle',
    active_attempt_key: currentAttemptKey,
    associated_attempt_key: currentAttemptKey,
    source_turn_id: null,
    source_event_ids: [workItemId, 'parent-checkpoint', previousTurn.id],
    completed_steps: [],
  };
  const workItem = {
    id: workItemId,
    type: 'continuation',
    status: 'failed',
    source_id: workItemId,
    attempts: 1,
    active_attempt_key: null,
    last_attempt_key: currentAttemptKey,
    available_at: null,
    result: { error: 'House restarted before the current turn was created.' },
    payload: {
      recovery_checkpoint_id: 'parent-checkpoint',
      recovery_from_work_item_id: 'resume-awake:original',
      recovery_from_attempt_key: previousAttemptKey,
      recovery_from_turn_id: previousTurn.id,
    },
  };
  const settings = new Map([[residentId, {
    enabled: true,
    lifecycle: {
      mode: 'asleep',
      phase: 'asleep',
      reason: 'owner_paused',
      owner_paused: true,
      items: [workItem],
      desires: [],
      intentions: [],
      recovered_checkpoint_ids: [],
    },
  }]]);
  const storage = {
    getResident: id => id === residentId ? { id, status: 'active' } : null,
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
    listWorkCheckpoints: (_id, query = {}) =>
      query.status === 'interrupted' ? [structuredClone(checkpoint)] : [],
    updateWorkCheckpoint: () => null,
    getConversationTurnByIdempotencyKey: (_id, key) =>
      key === currentAttemptKey ? null : null,
    getConversationTurn: id => id === previousTurn.id ? structuredClone(previousTurn) : null,
  };

  const recovery = new HouseAPI(storage).listResidentWorkRecovery(residentId);
  assert.equal(recovery.success, true);
  assert.equal(recovery.data.items.length, 1);
  const record = recovery.data.items[0];
  assert.equal(record.source_turn_missing_proven_not_executed, true,
    'a previous attempt turn carried as continuation lineage is not the current attempt');
  assert.equal(record.safe_to_continue, true,
    'the owner-approved continuation must become available when the exact current attempt has no House turn');
  assert.equal(record.blockers.length, 0);
});


test('resident lifecycle only reports deferred-busy while the turn coordinator still has work', () => {
  const settings = new Map([['resident-a', {
    enabled: true,
    next_wake_at: null,
    lifecycle: {
      version: 1, mode: 'asleep', phase: 'asleep', reason: 'no_work',
      desires: [], intentions: [], items: [],
    },
  }]]);
  const storage = {
    getResident: id => id === 'resident-a' ? { id, status: 'active' } : null,
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
  };
  let turnStats = { active: 0, queued: 0 };
  const api = new HouseAPI(storage, {
    turnCoordinator: { getResidentStats: () => ({ ...turnStats }) },
  });
  api.autonomyScheduler = {
    getStats: () => ({
      running: true,
      tick_active: false,
      active_residents: [],
      deferred_busy_residents: ['resident-a'],
      pending_wake_residents: [],
    }),
  };

  assert.equal(api.getResidentLifecycle('resident-a').data.scheduler.deferred_busy, false,
    'a leftover scheduler marker is not proof that a turn remains active');
  turnStats = { active: 1, queued: 0 };
  assert.equal(api.getResidentLifecycle('resident-a').data.scheduler.deferred_busy, true,
    'a scheduler deferral remains visible while the turn coordinator confirms the lane is occupied');
});
