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


test('owner pause queues a durable private review page for appointed Doctors', async () => {
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: { mode: 'awake', reason: 'working', owner_paused: false, items: [], desires: [], intentions: [] } }],
    ['doctor-a', { enabled: true, lifecycle: { mode: 'asleep', reason: 'resident_rest', owner_paused: false, items: [], desires: [], intentions: [] } }],
    ['doctor-paused', { enabled: true, lifecycle: { mode: 'awake', reason: 'working', owner_paused: true, items: [], desires: [], intentions: [] } }],
    ['doctor-inactive', { enabled: true, lifecycle: { mode: 'awake', reason: 'working', owner_paused: false, items: [], desires: [], intentions: [] } }],
  ]);
  const residents = [{ id: 'patient-a', name: 'Patient', status: 'active' }, { id: 'doctor-a', name: 'Doctor', status: 'active' }, { id: 'doctor-paused', name: 'Paused Doctor', status: 'active' }, { id: 'doctor-inactive', name: 'Inactive Doctor', status: 'inactive' }];
  const activities = new Map();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => ({ data: residents, pagination: { total: residents.length, total_pages: 1 } }),
    isResidentCapabilityEnabled: (id, capability) => ['doctor-a', 'doctor-paused', 'doctor-inactive'].includes(id) && capability === 'house_doctor',
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, structuredClone(value)); return structuredClone(value); },
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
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
  const api = new HouseAPI(storage);
  api.autonomyScheduler = { activeResidents: new Set(), tick: async () => {} };
  const response = await api.controlResidentLifecycle('patient-a', { action: 'pause', reason: 'owner requested a health check' });
  assert.equal(response.success, true);
  assert.equal(response.data.doctor_pages_queued, 3);
  assert.equal(response.data.doctor_page_error, null);
  const page = api.workStack.list('doctor-a').items[0];
  assert.equal(page.type, 'doctor_page');
  assert.equal(page.priority, 92);
  assert.equal(page.payload.severity, 'issue');
  assert.equal(page.payload.patient_resident_id, 'patient-a');
  assert.match(page.payload.instruction, /Do not unpause/);
  assert.equal(api.workStack.list('doctor-paused').items.length, 1);
  assert.equal(api.workStack.list('doctor-paused').owner_paused, true);
  assert.equal(api.workStack.list('doctor-inactive').items.length, 1,
    'an appointed but inactive Doctor keeps the page queued until reactivated');
  assert.equal(api.workStack.list('patient-a').owner_paused, true);
});

test('repeating an existing owner pause does not create another Doctor incident', async () => {
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: { mode: 'awake', reason: 'working', owner_paused: false, items: [], desires: [], intentions: [] } }],
    ['doctor-a', { enabled: true, lifecycle: { mode: 'asleep', reason: 'resident_rest', owner_paused: false, items: [], desires: [], intentions: [] } }],
  ]);
  const residents = [{ id: 'patient-a', name: 'Patient', status: 'active' }, { id: 'doctor-a', name: 'Doctor', status: 'active' }];
  const activities = new Map();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => residents,
    isResidentCapabilityEnabled: (id, capability) => id === 'doctor-a' && capability === 'house_doctor',
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, structuredClone(value)); return structuredClone(value); },
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      const row = { id: input.id || `activity:${activities.size + 1}`, ...structuredClone(input),
        details: structuredClone(input.details || {}), created_at: new Date().toISOString() };
      activities.set(row.id, row);
      return structuredClone(row);
    },
  };
  const api = new HouseAPI(storage);
  api.autonomyScheduler = { activeResidents: new Set(), tick: async () => {} };
  await api.controlResidentLifecycle('patient-a', { action: 'pause', reason: 'maintenance' });
  await api.controlResidentLifecycle('patient-a', { action: 'pause', reason: 'maintenance' });
  assert.equal(api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page').length, 1);
});


test('appointing a Doctor backfills owner-paused residents without paging the Doctor itself', async () => {
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'owner_pause', owner_paused: true,
      owner_paused_at: '2026-12-17T10:00:00.000Z',
      owner_pause_reason: 'manual inspection', items: [], desires: [], intentions: [],
    } }],
    ['patient-b', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
  ]);
  const residents = [
    { id: 'patient-a', name: 'Paused Patient', status: 'active' },
    { id: 'patient-b', name: 'Working Patient', status: 'active' },
    { id: 'doctor-a', name: 'Doctor', status: 'active' },
  ];
  const activities = new Map();
  const capabilities = new Set();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => ({ data: residents, pagination: { total: residents.length, total_pages: 1 } }),
    setResidentCapabilityEnabled: (id, capability, enabled) => {
      const key = `${id}:${capability}`;
      if (enabled) capabilities.add(key); else capabilities.delete(key);
      return { resident_id: id, capability, enabled };
    },
    isResidentCapabilityEnabled: (id, capability) => capabilities.has(`${id}:${capability}`),
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      const row = { id: input.id || `activity:${activities.size + 1}`, ...structuredClone(input),
        details: structuredClone(input.details || {}), created_at: new Date().toISOString() };
      activities.set(row.id, row);
      return structuredClone(row);
    },
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, structuredClone(value)); return structuredClone(value); },
  };
  const api = new HouseAPI(storage);
  api.workStack = {
    list: id => structuredClone(settings.get(id)?.lifecycle || {}),
    async enqueue(id, item) {
      const state = settings.get(id)?.lifecycle || { items: [] };
      const existing = state.items.find(entry => entry.id === item.id);
      if (existing) return { duplicate: true, item: existing };
      state.items.push({ ...structuredClone(item), status: 'pending' });
      settings.set(id, { ...(settings.get(id) || {}), lifecycle: state });
      return { duplicate: false, item };
    },
  };
  const first = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(first.success, true);
  assert.equal(first.data.doctor_pages_queued, 1);
  assert.equal(first.data.doctor_page_error, null);
  const page = api.workStack.list('doctor-a').items[0];
  assert.equal(page.type, 'doctor_page');
  assert.equal(page.payload.patient_resident_id, 'patient-a');
  assert.equal(page.payload.pause_reason, 'manual inspection');
  const second = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(second.data.doctor_pages_queued, 0);
  assert.equal(api.workStack.list('doctor-a').items.length, 1);
});

test('Doctor appointment reconstructs pre-pager pause transitions from owner lifecycle history after resume', async () => {
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
    ['doctor-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'resident_rest', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
  ]);
  const residents = [
    { id: 'patient-a', name: 'Patient A', status: 'active' },
    { id: 'doctor-a', name: 'Doctor A', status: 'active' },
  ];
  const activities = new Map([
    ['legacy-pause', {
      id: 'legacy-pause', resident_id: 'patient-a', activity_type: 'decision',
      created_at: '2026-12-17T10:00:00.000Z',
      details: { action: 'pause', reason: 'legacy interrupted work', actor: 'house-owner' },
    }],
    ['repeated-pause', {
      id: 'repeated-pause', resident_id: 'patient-a', activity_type: 'decision',
      created_at: '2026-12-17T10:01:00.000Z',
      details: { action: 'pause', reason: 'legacy interrupted work', actor: 'house-owner' },
    }],
    ['legacy-resume', {
      id: 'legacy-resume', resident_id: 'patient-a', activity_type: 'decision',
      created_at: '2026-12-17T10:05:00.000Z',
      details: { action: 'resume', reason: 'legacy interrupted work', actor: 'house-owner' },
    }],
  ]);
  const capabilities = new Set();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => ({ data: residents, pagination: { total: residents.length, total_pages: 1 } }),
    setResidentCapabilityEnabled: (id, capability, enabled) => {
      const key = `${id}:${capability}`;
      if (enabled) capabilities.add(key); else capabilities.delete(key);
      return { resident_id: id, capability, enabled };
    },
    isResidentCapabilityEnabled: (id, capability) => capabilities.has(`${id}:${capability}`),
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      const row = {
        id: input.id || `activity:${activities.size + 1}`,
        ...structuredClone(input),
        details: structuredClone(input.details || {}),
        created_at: new Date().toISOString(),
      };
      activities.set(row.id, row);
      return structuredClone(row);
    },
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
  };
  const api = new HouseAPI(storage);
  api.workStack = {
    list: id => structuredClone(settings.get(id)?.lifecycle || { items: [] }),
    async enqueue(id, item) {
      const state = settings.get(id)?.lifecycle || { items: [] };
      const existing = state.items.find(entry => entry.id === item.id);
      if (existing) return { duplicate: true, item: existing };
      state.items.push({ ...structuredClone(item), status: 'pending' });
      settings.set(id, { ...(settings.get(id) || {}), lifecycle: state });
      return { duplicate: false, item };
    },
  };

  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  assert.equal(appointed.data.doctor_page_error, null);
  const page = api.workStack.list('doctor-a').items.find(item => item.type === 'doctor_page');
  assert.ok(page, 'the legacy owner-pause transition is delivered after the patient resumes');
  assert.equal(page.payload.incident_id, 'owner-pause:patient-a:legacy:legacy-pause');
  assert.equal(page.payload.pause_reason, 'legacy interrupted work');
  assert.equal(api.workStack.list('patient-a').owner_paused, false);
});

test('legacy pause history matching a journaled incident does not create a duplicate Doctor page', async () => {
  const incidentId = 'owner-pause:patient-a:modern-incident';
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
    ['doctor-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'resident_rest', owner_paused: false,
      items: [], desires: [], intentions: [],
    } }],
  ]);
  const residents = [
    { id: 'patient-a', name: 'Patient A', status: 'active' },
    { id: 'doctor-a', name: 'Doctor A', status: 'active' },
  ];
  const activities = new Map([
    ['modern-incident', {
      id: 'modern-incident', resident_id: 'patient-a', activity_type: 'note',
      created_at: '2026-12-17T10:00:00.000Z',
      details: {
        doctor_record_type: 'incident', incident_id: incidentId,
        patient_name: 'Patient A', pause_reason: 'manual inspection',
        paused_at: '2026-12-17T10:00:00.000Z',
      },
    }],
    ['modern-pause-decision', {
      id: 'modern-pause-decision', resident_id: 'patient-a', activity_type: 'decision',
      created_at: '2026-12-17T10:00:00.250Z',
      details: { action: 'pause', reason: 'manual inspection', actor: 'house-owner' },
    }],
  ]);
  const capabilities = new Set();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => ({ data: residents, pagination: { total: residents.length, total_pages: 1 } }),
    setResidentCapabilityEnabled: (id, capability, enabled) => {
      const key = `${id}:${capability}`;
      if (enabled) capabilities.add(key); else capabilities.delete(key);
      return { resident_id: id, capability, enabled };
    },
    isResidentCapabilityEnabled: (id, capability) => capabilities.has(`${id}:${capability}`),
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      const row = {
        id: input.id || `activity:${activities.size + 1}`,
        ...structuredClone(input),
        details: structuredClone(input.details || {}),
        created_at: new Date().toISOString(),
      };
      activities.set(row.id, row);
      return structuredClone(row);
    },
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
  };
  const api = new HouseAPI(storage);
  api.workStack = {
    list: id => structuredClone(settings.get(id)?.lifecycle || { items: [] }),
    async enqueue(id, item) {
      const state = settings.get(id)?.lifecycle || { items: [] };
      const existing = state.items.find(entry => entry.id === item.id);
      if (existing) return { duplicate: true, item: existing };
      state.items.push({ ...structuredClone(item), status: 'pending' });
      settings.set(id, { ...(settings.get(id) || {}), lifecycle: state });
      return { duplicate: false, item };
    },
  };

  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  const pages = api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page');
  assert.equal(pages.length, 1);
  assert.equal(pages[0].id, `doctor-page:${incidentId}:doctor-a`);
});

test('an unassigned pause incident is retained and backfilled after the patient resumes', async () => {
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: {
      mode: 'awake', reason: 'working', owner_paused: false, items: [], desires: [], intentions: [],
    } }],
    ['doctor-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'resident_rest', owner_paused: false, items: [], desires: [], intentions: [],
    } }],
  ]);
  const residents = [
    { id: 'patient-a', name: 'Patient A', status: 'active' },
    { id: 'doctor-a', name: 'Doctor A', status: 'active' },
  ];
  const activities = new Map();
  const capabilities = new Set();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => ({ data: residents, pagination: { total: residents.length, total_pages: 1 } }),
    setResidentCapabilityEnabled: (id, capability, enabled) => {
      const key = `${id}:${capability}`;
      if (enabled) capabilities.add(key); else capabilities.delete(key);
      return { resident_id: id, capability, enabled };
    },
    isResidentCapabilityEnabled: (id, capability) => capabilities.has(`${id}:${capability}`),
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      if (input.details?.doctor_record_type === 'incident') throw new Error('simulated incident journal write failure');
      const row = { id: input.id || `activity:${activities.size + 1}`, ...structuredClone(input),
        details: structuredClone(input.details || {}), created_at: new Date().toISOString() };
      activities.set(row.id, row);
      return structuredClone(row);
    },
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, structuredClone(value)); return structuredClone(value); },
  };
  const api = new HouseAPI(storage);
  const paused = await api.controlResidentLifecycle('patient-a', { action: 'pause', reason: 'review this interruption' });
  assert.equal(paused.success, true);
  assert.equal(paused.data.doctor_pages_queued, 0);
  assert.match(paused.data.doctor_page_error, /simulated incident journal write failure/);
  const incident = [...activities.values()].find(row => row.details?.doctor_record_type === 'incident_delivery_failure');
  assert.ok(incident, 'House retains a confidential recoverable incident journal when the primary incident write fails');

  const resumed = await api.controlResidentLifecycle('patient-a', { action: 'resume' });
  assert.equal(resumed.success, true);
  assert.equal(api.workStack.list('patient-a').owner_paused, false);

  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1);
  const page = api.workStack.list('doctor-a').items.find(item => item.type === 'doctor_page');
  assert.ok(page, 'the historical incident is delivered after appointment');
  assert.equal(page.payload.incident_id, incident.details.incident_id);
  assert.equal(page.payload.patient_resident_id, 'patient-a');
  assert.equal(api.workStack.list('patient-a').owner_paused, false,
    'delivering a historical review never re-pauses the patient');
});

test('appointing a Doctor does not recreate an incident that already has a verified review', async () => {
  const settings = new Map([
    ['patient-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'owner_pause', owner_paused: true,
      owner_paused_at: '2026-12-17T10:00:00.000Z',
      owner_pause_reason: 'manual inspection', items: [], desires: [], intentions: [],
    } }],
    ['doctor-a', { enabled: true, lifecycle: {
      mode: 'asleep', reason: 'resident_rest', owner_paused: false, items: [], desires: [], intentions: [],
    } }],
  ]);
  const residents = [
    { id: 'patient-a', name: 'Patient A', status: 'active' },
    { id: 'doctor-a', name: 'Doctor A', status: 'active' },
  ];
  const activities = new Map([
    ['incident-a', {
      id: 'incident-a', resident_id: 'patient-a',
      details: {
        doctor_record_type: 'incident',
        incident_id: 'owner-pause:patient-a:2026-12-17T10:00:00.000Z',
        patient_name: 'Patient A', pause_reason: 'manual inspection',
        paused_at: '2026-12-17T10:00:00.000Z',
      },
    }],
    ['report-a', {
      id: 'report-a', resident_id: 'doctor-a',
      details: {
        doctor_record_type: 'report',
        report_id: 'doctor-report-a',
        incident_id: 'owner-pause:patient-a:2026-12-17T10:00:00.000Z',
        page_id: 'doctor-page-a',
        patient_resident_id: 'patient-a',
        inspection_id: 'inspection-a',
        inspection_turn_id: 'doctor-turn-a',
        inspection_snapshot_hash: 'verified-snapshot-hash',
      },
    }],
    ['incident-b', {
      id: 'incident-b', resident_id: 'patient-a',
      details: {
        doctor_record_type: 'incident',
        incident_id: 'owner-pause:patient-a:marker-without-report',
        patient_name: 'Patient A', pause_reason: 'another inspection',
        paused_at: '2026-12-17T11:00:00.000Z',
      },
    }],
    ['marker-without-report', {
      id: 'marker-without-report', resident_id: 'patient-a',
      details: {
        doctor_record_type: 'incident_reviewed',
        incident_id: 'owner-pause:patient-a:marker-without-report',
        report_id: 'missing-doctor-report',
        doctor_resident_id: 'doctor-a',
        page_id: 'missing-doctor-page',
        patient_resident_id: 'patient-a',
      },
    }],
  ]);
  const capabilities = new Set();
  const storage = {
    getResident: id => residents.find(row => row.id === id) || null,
    listResidents: () => ({ data: residents, pagination: { total: residents.length, total_pages: 1 } }),
    setResidentCapabilityEnabled: (id, capability, enabled) => {
      const key = `${id}:${capability}`;
      if (enabled) capabilities.add(key); else capabilities.delete(key);
      return { resident_id: id, capability, enabled };
    },
    isResidentCapabilityEnabled: (id, capability) => capabilities.has(`${id}:${capability}`),
    getAgencyActivity: id => structuredClone(activities.get(id) || null),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      [...activities.values()].filter(row => row.resident_id === id).slice(offset, offset + limit),
    addAgencyActivity(input) {
      const row = {
        id: input.id || `activity:${activities.size + 1}`,
        ...structuredClone(input),
        details: structuredClone(input.details || {}),
        created_at: new Date().toISOString(),
      };
      activities.set(row.id, row);
      return structuredClone(row);
    },
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
  };
  const api = new HouseAPI(storage);
  const appointed = await api.setResidentCapability('doctor-a', 'house_doctor', { enabled: true });
  assert.equal(appointed.success, true);
  assert.equal(appointed.data.doctor_pages_queued, 1,
    'a closure marker without its referenced durable report is not accepted as a verified examination');
  const queued = api.workStack.list('doctor-a').items.filter(item => item.type === 'doctor_page');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].payload.incident_id, 'owner-pause:patient-a:marker-without-report');
  assert.equal(api.workStack.list('patient-a').owner_paused, true);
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
