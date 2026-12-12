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
