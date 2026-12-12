import test from 'node:test';
import assert from 'node:assert/strict';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { HouseEventBus } from '../src/events/house-event-bus.js';

function createStorage() {
  const settings = new Map();
  return {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        enabled: true,
        lifecycle: { mode: 'awake', reason: 'initial', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
  };
}

test('scheduler publishes resident lifecycle changes through the House event bus', async () => {
  const eventBus = new HouseEventBus();
  const scheduler = new AutonomyScheduler({
    storage: createStorage(),
    api: {},
    eventBus,
  });
  const received = new Promise(resolve => eventBus.subscribe(resolve));
  await scheduler.workStack.enqueue('resident-live-state', {
    id: 'work-live-state',
    type: 'continuation',
    payload: { title: 'Review the checkpoint' },
  });
  const event = await received;
  assert.equal(event.type, 'resident.lifecycle.changed');
  assert.equal(event.resident_id, 'resident-live-state');
  assert.equal(event.turn_id, null);
  assert.equal(event.data.lifecycle.mode, 'awake');
  assert.equal(event.data.lifecycle.pending_work_count, 1);
  await scheduler.stop();
});
