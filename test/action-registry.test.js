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
