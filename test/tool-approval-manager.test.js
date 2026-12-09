import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolApprovalManager } from '../src/tool/tool-approval-manager.js';
import { createOwnerPrincipal } from '../src/security/authorization.js';

test('tool approval is one-shot and returns an immutable invocation decision', async () => {
  const manager = new ToolApprovalManager({ timeoutMs: 5000 });
  const request = manager.request({
    residentId: 'resident-a', residentName: 'Jarvis', toolName: 'house_system_resources',
    description: 'Read system resource metrics.', arguments: { scope: 'default' },
  });
  const [pending] = manager.listPending();
  assert.equal(pending.resident_id, 'resident-a');
  assert.deepEqual(pending.arguments, { scope: 'default' });
  assert.equal(manager.decide(pending.id, { decision: 'approve' }, { kind: 'resident' }).success, false);
  assert.equal(manager.decide(pending.id, { decision: 'approve' }, createOwnerPrincipal()).success, true);
  assert.equal((await request).approved, true);
  assert.equal(manager.listPending().length, 0);
  assert.equal(manager.decide(pending.id, { decision: 'approve' }, { kind: 'owner' }).success, false);
});

test('tool approval denial and timeout fail closed', async () => {
  const manager = new ToolApprovalManager({ timeoutMs: 1000 });
  const deniedRequest = manager.request({ residentId: 'r', toolName: 'house_process_snapshot' });
  const [denied] = manager.listPending();
  manager.decide(denied.id, { decision: 'deny', reason: 'Not now' }, { kind: 'owner' });
  assert.equal((await deniedRequest).approved, false);

  const timed = await manager.request({ residentId: 'r', toolName: 'house_model_inventory' });
  assert.equal(timed.approved, false);
  assert.equal(timed.reason, 'owner_approval_timeout');
});

test('tool approval aborts pending invocations', async () => {
  const manager = new ToolApprovalManager({ timeoutMs: 5000 });
  const controller = new AbortController();
  const pendingRequest = manager.request({ residentId: 'r', toolName: 'house_system_resources', signal: controller.signal });
  controller.abort();
  const result = await pendingRequest;
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'invocation_cancelled');
  assert.equal(manager.listPending().length, 0);
});
