import test from 'node:test';
import assert from 'node:assert/strict';
import { HumanInteractionLeaseController } from '../src/ui/human-interaction-lease.js';

function harness() {
  const calls = [];
  const timers = new Map();
  let nextTimer = 0;
  const controller = new HumanInteractionLeaseController({
    request: async payload => { calls.push(payload); return { success: true }; },
    createLeaseId: (() => { let id = 0; return () => `lease-${++id}`; })(),
    setIntervalFn: callback => { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearIntervalFn: id => timers.delete(id),
  });
  return { controller, calls, timers };
}

test('human interaction controller acquires, heartbeats, and releases its tab lease', async () => {
  const { controller, calls } = harness();
  await controller.setTarget({ residentId: 'resident-a', conversationId: 'conversation-a' });
  await controller.setPageActive(true);
  await controller.setEngaged(true);
  await controller.refresh();
  assert.equal(calls.filter(call => call.action === 'renew').length, 2);
  assert.equal(calls[0].lease_id, calls[1].lease_id);
  await controller.setPageActive(false);
  assert.deepEqual(calls.at(-1), { action: 'release', lease_id: 'lease-1' });
  await controller.dispose();
});

test('human interaction controller changes target by releasing the old lease first', async () => {
  const { controller, calls } = harness();
  await controller.setPageActive(true);
  await controller.setEngaged(true);
  await controller.setTarget({ residentId: 'resident-a', conversationId: 'conversation-a' });
  await controller.setTarget({ residentId: 'resident-b', conversationId: 'conversation-b' });
  const oldReleaseIndex = calls.findIndex(call => call.action === 'release');
  const nextRenewIndex = calls.findIndex(call => call.action === 'renew' && call.resident_id === 'resident-b');
  assert.ok(oldReleaseIndex >= 0);
  assert.ok(nextRenewIndex > oldReleaseIndex);
  assert.equal(calls.filter(call => call.action === 'renew').at(-1).lease_id, 'lease-2');
  await controller.dispose();
});

test('human interaction controller does not acquire before both engagement and page activity', async () => {
  const { controller, calls } = harness();
  await controller.setTarget({ residentId: 'resident-a', conversationId: 'conversation-a' });
  await controller.setPageActive(true);
  assert.equal(calls.length, 0);
  await controller.setEngaged(true);
  assert.equal(calls.filter(call => call.action === 'renew').length, 1);
  await controller.dispose();
});

test('human interaction controller disposal releases and stops future heartbeats', async () => {
  const { controller, calls, timers } = harness();
  await controller.setTarget({ residentId: 'resident-a', conversationId: 'conversation-a' });
  await controller.setPageActive(true);
  await controller.setEngaged(true);
  await controller.dispose();
  const callsAfterDispose = calls.length;
  assert.equal(timers.size, 0);
  await controller.refresh();
  assert.equal(calls.length, callsAfterDispose);
  assert.equal(calls.at(-1).action, 'release');
});
