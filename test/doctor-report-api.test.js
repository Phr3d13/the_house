import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseAPI } from '../src/api/v1.js';

test('owner Doctor report inbox lists unacknowledged reports and includes gated action status', () => {
  const doctor = { id: 'doctor-a', name: 'Doctor A', status: 'active' };
  const patient = { id: 'patient-a', name: 'Patient A', status: 'active' };
  const rows = new Map([['doctor-a', [
    {
      id: 'report-1', resident_id: 'doctor-a', activity_type: 'note',
      created_at: '2026-12-17T10:00:00.000Z',
      details: {
        doctor_record_type: 'report',
        report_id: 'report-1', patient_resident_id: 'patient-a', patient_name: 'Patient A',
        severity: 'emergency', confidence: 'high', diagnosis: 'Evidence-backed concern',
        evidence: ['A durable record is inconsistent.'], recommendation: 'Keep paused.',
        owner_action_required: true, owner_action: 'Review the exact reconciliation.',
        approval_required: true, proposed_action: 'reconcile_stale_work', work_item_id: 'item-1',
      },
    },
    {
      id: 'dispatch-1', resident_id: 'doctor-a', activity_type: 'doctor_report_dispatch',
      details: { doctor_record_type: 'report_dispatch', report_id: 'report-1', action_queue_status: 'blocked', action_queue_reason: 'The claim is still live.' },
    },
    {
      id: 'report-acked', resident_id: 'doctor-a', activity_type: 'note',
      created_at: '2026-12-17T09:00:00.000Z',
      details: { doctor_record_type: 'report', report_id: 'report-acked', patient_resident_id: 'patient-a', severity: 'issue' },
    },
    {
      id: 'ack-row', resident_id: 'doctor-a', activity_type: 'note',
      details: { doctor_record_type: 'report_acknowledged', report_id: 'report-acked' },
    },
  ]]]);
  const storage = {
    listResidents: () => ({ data: [doctor, patient], pagination: { total: 2, total_pages: 1 } }),
    listAgencyActivity: (id, { limit = 100, offset = 0 } = {}) =>
      (rows.get(id) || []).slice(offset, offset + limit),
    getAgencyActivity: id => [...rows.values()].flat().find(row => row.id === id) || null,
    addAgencyActivity(input) {
      const item = { ...structuredClone(input), created_at: new Date().toISOString() };
      rows.get(input.resident_id).push(item);
      return item;
    },
  };
  const api = new HouseAPI(storage);
  const response = api.listDoctorReports({ limit: 25 });
  assert.equal(response.success, true);
  assert.equal(response.data.total_unacknowledged, 1);
  assert.equal(response.data.reports.length, 1);
  assert.equal(response.data.reports[0].report_id, 'report-1');
  assert.equal(response.data.reports[0].severity, 'emergency');
  assert.equal(response.data.reports[0].action_queue_status, 'blocked');
  assert.equal(response.data.reports[0].action_queue_reason, 'The claim is still live.');
});

test('Doctor report acknowledgement is idempotent and refuses non-report activity', () => {
  const activities = new Map([['report-1', {
    id: 'report-1', resident_id: 'doctor-a', activity_type: 'note',
    details: { doctor_record_type: 'report', report_id: 'report-1' },
  }], ['ordinary-activity', {
    id: 'ordinary-activity', resident_id: 'doctor-a', activity_type: 'decision', details: {},
  }]]);
  const rows = [{ ...activities.get('report-1') }];
  const storage = {
    getAgencyActivity: id => activities.get(id) || null,
    listAgencyActivity: () => rows,
    addAgencyActivity(input) {
      const row = { ...structuredClone(input), created_at: new Date().toISOString() };
      activities.set(row.id, row);
      rows.push(row);
      return row;
    },
  };
  const api = new HouseAPI(storage);
  assert.equal(api.acknowledgeDoctorReport('ordinary-activity').success, false);
  const first = api.acknowledgeDoctorReport('report-1');
  assert.equal(first.success, true);
  assert.equal(first.data.duplicate, false);
  const second = api.acknowledgeDoctorReport('report-1');
  assert.equal(second.success, true);
  assert.equal(second.data.duplicate, true);
  assert.ok(activities.has('doctor-report-ack:report-1'),
    'acknowledgement uses an exact deterministic record rather than scanning a capped activity window');
});
