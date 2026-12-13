import test from 'node:test';
import assert from 'node:assert/strict';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { HouseAPI } from '../src/api/v1.js';

const residentId = 'resident-provider-hold';

function makeStorage() {
  let settings = {
    enabled: false,
    interval_minutes: 60,
    timeout_ms: 60_000,
    next_wake_at: null,
  };
  let runReconciliations = 0;
  return {
    listResidents: () => [{ id: residentId, status: 'active' }],
    getResident: id => id === residentId ? { id, status: 'active' } : null,
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    addAgencyActivity() {},
    listWorkRuns() { runReconciliations += 1; return []; },
    getWorkRun: () => null,
    getRunReconciliations: () => runReconciliations,
    getSettings: () => structuredClone(settings),
  };
}

test('provider uncertainty is a hard barrier to queue wake, direct wake, claim, and lifecycle resume', async () => {
  const storage = makeStorage();
  const workStack = new ResidentWorkStack({ storage });
  await workStack.setMode(residentId, 'asleep', 'provider_outcome_uncertain', { allowPending: true });

  const queued = await workStack.enqueue(residentId, {
    id: 'owner-message-during-uncertainty',
    type: 'owner_message',
    payload: { content: 'A new owner message must wait.' },
  });
  assert.equal(queued.item.status, 'pending');
  assert.equal(queued.state.mode, 'asleep');
  assert.equal(queued.state.reason, 'provider_outcome_uncertain');

  assert.equal(await workStack.claimNext(residentId), null,
    'no queue item can be claimed while backend generation may still be running');
  const directResume = await workStack.setMode(residentId, 'awake', 'owner_resumed');
  assert.equal(directResume.success, false);
  assert.equal(directResume.code, 'PROVIDER_OUTCOME_UNCERTAIN');

  const api = new HouseAPI(storage, { workStack });
  const lifecycleResume = await api.controlResidentLifecycle(residentId, { action: 'resume' });
  assert.equal(lifecycleResume.success, false);
  assert.equal(lifecycleResume.code, 'PROVIDER_OUTCOME_UNCERTAIN');

  const lifecycle = workStack.list(residentId);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(lifecycle.items.find(item => item.id === 'owner-message-during-uncertainty').status, 'pending');
});

test('enabling autonomy preserves the preference but cannot wake a provider-uncertain resident', async () => {
  const storage = makeStorage();
  const workStack = new ResidentWorkStack({ storage });
  await workStack.setMode(residentId, 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  let wakeCalls = 0;
  const api = new HouseAPI(storage, {
    workStack,
    autonomyScheduler: {
      wakeResident() { wakeCalls += 1; return true; },
    },
  });

  const result = api.updateResidentAutonomy(residentId, { enabled: true });
  assert.equal(result.success, true);
  assert.equal(result.data.enabled, true);
  assert.equal(result.data.next_wake_at, null);
  assert.equal(result.data.last_status, 'blocked_uncertain');
  assert.equal(wakeCalls, 0);
  assert.equal(workStack.list(residentId).reason, 'provider_outcome_uncertain');
});

test('scheduler rejects owner and external wake signals during provider uncertainty and skips reconciliation', async () => {
  const storage = makeStorage();
  const workStack = new ResidentWorkStack({ storage });
  await workStack.enqueue(residentId, {
    id: 'preserved-intention',
    type: 'intention',
    payload: { title: 'Preserve this intention' },
  });
  await workStack.setMode(residentId, 'asleep', 'provider_outcome_uncertain', { allowPending: true });

  let inferenceCalls = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack,
    api: {
      async runAgencyCycle() {
        inferenceCalls += 1;
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  assert.equal(scheduler.wakeResident(residentId, { ownerActivation: true }), false);
  assert.equal(scheduler.wakeResident(residentId, { externalEvent: true }), false);
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(inferenceCalls, 0);
  assert.equal(storage.getRunReconciliations(), 0,
    'work-run reconciliation must not create or advance queue work during the hold');
  const lifecycle = workStack.list(residentId);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(lifecycle.items.find(item => item.id === 'preserved-intention').status, 'pending');
});
