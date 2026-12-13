import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleRegistry } from '../src/action/registry.js';

test('schedule creation ignores caller-supplied identity and execution history', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-schedule-registry-'));
  const registry = new ScheduleRegistry();
  await registry.initialize(directory);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  const schedule = await registry.createSchedule({
    id: 'schedule-forged-id',
    residentId: 'resident-schedule',
    name: 'Safe schedule',
    triggerType: 'once',
    trigger: '2030-01-01T00:00:00.000Z',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime' } },
    createdAt: '2000-01-01T00:00:00.000Z',
    updatedAt: '2000-01-01T00:00:00.000Z',
    triggerCount: 99,
    lastTriggeredAt: '2030-01-01T00:00:00.000Z',
  });

  assert.match(schedule.id, /^schedule-[a-f0-9-]+$/);
  assert.notEqual(schedule.id, 'schedule-forged-id');
  assert.equal(schedule.triggerCount, 0);
  assert.equal(schedule.lastTriggeredAt, undefined);
  assert.notEqual(schedule.createdAt, '2000-01-01T00:00:00.000Z');
  assert.equal(registry.getSchedule(schedule.id).id, schedule.id);
});

test('schedule updates cannot replace identity, owner, or execution history', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-schedule-update-'));
  const registry = new ScheduleRegistry();
  await registry.initialize(directory);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  const original = await registry.createSchedule({
    residentId: 'resident-original',
    name: 'Original name',
    triggerType: 'once',
    trigger: '2030-01-01T00:00:00.000Z',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime' } },
  });
  const updated = await registry.updateSchedule(original.id, {
    id: 'schedule-forged-replacement',
    residentId: 'resident-attacker',
    createdAt: '2000-01-01T00:00:00.000Z',
    triggerCount: 500,
    lastTriggeredAt: '2030-01-01T00:00:00.000Z',
    name: 'Updated name',
  });

  assert.equal(updated.id, original.id);
  assert.equal(updated.residentId, 'resident-original');
  assert.equal(updated.createdAt, original.createdAt);
  assert.equal(updated.triggerCount, 0);
  assert.equal(updated.lastTriggeredAt, undefined);
  assert.equal(updated.name, 'Updated name');
  const persisted = JSON.parse(await readFile(join(directory, 'schedules', original.id + '.json'), 'utf8'));
  assert.equal(persisted.id, original.id);
  assert.equal(persisted.residentId, 'resident-original');
  assert.equal(persisted.name, 'Updated name');
});

test('an interrupted schedule trigger becomes uncertain and is never replayed on restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-schedule-recovery-'));
  const firstRegistry = new ScheduleRegistry();
  await firstRegistry.initialize(directory);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  const schedule = await firstRegistry.createSchedule({
    residentId: 'resident-recovery',
    name: 'Potentially mutating action',
    triggerType: 'once',
    trigger: '2026-01-01T00:00:00.000Z',
    action: { type: 'call-tool', payload: { toolId: 'house_save_memory' } },
  });
  const begun = await firstRegistry.beginTrigger(schedule.id, 'trigger-attempt-1');
  assert.equal(begun.accepted, true);
  assert.equal(firstRegistry.getSchedule(schedule.id).lastTriggerStatus, 'running');
  assert.equal(firstRegistry.getSchedule(schedule.id).triggerCount, 1);

  // Simulate a process crash: a fresh registry loads the persisted 'running' marker.
  const restartedRegistry = new ScheduleRegistry();
  await restartedRegistry.initialize(directory);
  const recovered = restartedRegistry.getSchedule(schedule.id);
  assert.equal(recovered.lastTriggerStatus, 'uncertain');
  assert.equal(recovered.lastTriggerId, 'trigger-attempt-1');
  assert.equal(restartedRegistry.isScheduleDue(recovered, new Date('2026-12-11T00:00:00.000Z')), false);
  assert.deepEqual(
    await restartedRegistry.beginTrigger(schedule.id, 'trigger-attempt-2'),
    { accepted: false, reason: 'schedule_outcome_uncertain' },
  );
});

test('known schedule outcomes are durably recorded against their trigger identity', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-schedule-outcome-'));
  const registry = new ScheduleRegistry();
  await registry.initialize(directory);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  const schedule = await registry.createSchedule({
    residentId: 'resident-outcome',
    name: 'Known action',
    triggerType: 'recurring',
    trigger: '* * * * *',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime' } },
  });
  const begun = await registry.beginTrigger(schedule.id, 'trigger-outcome-1');
  assert.equal(begun.accepted, true);
  const completed = await registry.completeTrigger(schedule.id, 'trigger-outcome-1', { success: true });
  assert.equal(completed.lastTriggerStatus, 'completed');
  assert.equal(completed.triggerCount, 1);
  assert.equal(await registry.completeTrigger(schedule.id, 'different-trigger', { success: true }), null);
  assert.equal(registry.getSchedule(schedule.id).lastTriggerStatus, 'completed');

  const failedAttempt = await registry.beginTrigger(schedule.id, 'trigger-outcome-2');
  assert.equal(failedAttempt.accepted, true);
  const failed = await registry.completeTrigger(schedule.id, 'trigger-outcome-2', {
    success: false, error: 'capability was revoked',
  });
  assert.equal(failed.lastTriggerStatus, 'failed');
  assert.equal(registry.isScheduleDue(failed, new Date(Date.now() + 120_000)), false);
  // A deliberate owner-triggered retry remains possible after a known failure.
  assert.equal((await registry.beginTrigger(schedule.id, 'trigger-outcome-3')).accepted, true);
});
