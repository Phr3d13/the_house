import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseServer } from '../src/server.js';

test('each HouseServer owns isolated tool, schedule, and executor services', () => {
  const first = new HouseServer({ dataDir: '/tmp/house-instance-a' });
  const second = new HouseServer({ dataDir: '/tmp/house-instance-b' });

  assert.notEqual(first.toolRegistry, second.toolRegistry);
  assert.notEqual(first.toolExecutor, second.toolExecutor);
  assert.notEqual(first.scheduleRegistry, second.scheduleRegistry);
  assert.notEqual(first.actionScheduler, second.actionScheduler);

  assert.equal(first.toolExecutor.toolRegistry, first.toolRegistry);
  assert.equal(second.toolExecutor.toolRegistry, second.toolRegistry);
  assert.equal(first.actionScheduler.toolExecutor, first.toolExecutor);
  assert.equal(second.actionScheduler.toolExecutor, second.toolExecutor);
  assert.equal(first.actionScheduler.scheduleRegistry, first.scheduleRegistry);
  assert.equal(second.actionScheduler.scheduleRegistry, second.scheduleRegistry);
});
