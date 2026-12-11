import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolApprovalManager } from '../src/tool/tool-approval-manager.js';
import { createOwnerPrincipal, createResidentPrincipal } from '../src/security/authorization.js';
import { ToolExecutor } from '../src/tool/executor.js';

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


test('diagnostic resident capabilities wait for one-shot approval before executing', async () => {
  const manager = new ToolApprovalManager({ timeoutMs: 5000 });
  const executed = [];
  const residentId = 'approval-executor-resident';
  const storage = {
    getResident: id => id === residentId ? { id, name: 'Jarvis', status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) => id === residentId &&
      ['house_system_resources', 'house_model_inventory', 'house_process_snapshot'].includes(capability),
    addAgencyActivity: () => {},
  };
  const diagnostics = {
    systemResources: async () => { executed.push('house_system_resources'); return { cpu: 12 }; },
    modelInventory: async () => { executed.push('house_model_inventory'); return { models: 2 }; },
    processSnapshot: async () => { executed.push('house_process_snapshot'); return { processes: 10 }; },
  };
  const executor = new ToolExecutor({ storage, approvalManager: manager, diagnostics });
  const principal = createResidentPrincipal(residentId);

  const inventoryResult = await executor.executeResidentCapability(
    residentId, 'house_model_inventory', { scope: 'test' }, principal,
  );
  assert.equal(inventoryResult.success, true);
  assert.equal(executed.at(-1), 'house_model_inventory');
  assert.equal(manager.listPending().length, 0, 'read-only model inventory does not require a separate approval');

  for (const capability of [
    'house_system_resources',
    'house_process_snapshot',
  ]) {
    const executedBeforeApproval = executed.length;
    const invocation = executor.executeResidentCapability(
      residentId, capability, { scope: 'test' }, principal,
    );
    const [pending] = manager.listPending();
    assert.equal(pending.tool_name, capability);
    assert.equal(executed.length, executedBeforeApproval);
    assert.equal(manager.decide(pending.id, { decision: 'approve' }, createOwnerPrincipal()).success, true);
    const result = await invocation;
    assert.equal(result.success, true);
    assert.ok(result.data);
    assert.equal(executed.at(-1), capability);
  }

  const deniedInvocation = executor.executeResidentCapability(
    residentId, 'house_system_resources', { scope: 'denied' }, principal,
  );
  const [pending] = manager.listPending();
  assert.equal(manager.decide(pending.id, { decision: 'deny' }, createOwnerPrincipal()).success, true);
  const deniedResult = await deniedInvocation;
  assert.equal(deniedResult.success, false);
  assert.equal(deniedResult.not_executed, true);
  assert.match(deniedResult.error, /Owner denied/);
  assert.equal(executed.filter(name => name === 'house_system_resources').length, 1);
});


test('diagnostic capability reports approval wait before its execution boundary', async () => {
  const manager = new ToolApprovalManager({ timeoutMs: 5000 });
  const residentId = 'approval-lifecycle-resident';
  const storage = {
    getResident: id => id === residentId ? { id, name: 'Jarvis', status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) => id === residentId && capability === 'house_system_resources',
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({
    storage,
    approvalManager: manager,
    diagnostics: { systemResources: async () => ({ cpu: 5 }) },
  });
  const lifecycle = [];
  const invocation = executor.executeResidentCapability(
    residentId,
    'house_system_resources',
    {},
    createResidentPrincipal(residentId),
    null,
    {
      onApprovalRequired: () => lifecycle.push('awaiting_approval'),
      onExecutionStarting: () => lifecycle.push('executing'),
    },
  );
  const [pending] = manager.listPending();
  assert.deepEqual(lifecycle, ['awaiting_approval']);
  manager.decide(pending.id, { decision: 'approve' }, createOwnerPrincipal());
  const result = await invocation;
  assert.equal(result.success, true);
  assert.deepEqual(lifecycle, ['awaiting_approval', 'executing']);
});


test('workspace change listing is read-only while every workspace write requires one-time owner approval', async () => {
  const manager = new ToolApprovalManager({ timeoutMs: 5000 });
  const residentId = 'workspace-approval-resident';
  let writes = 0;
  const storage = {
    getResident: id => id === residentId ? { id, name: 'Jarvis', status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) => id === residentId &&
      ['house_list_recent_changes', 'house_workspace_write'].includes(capability),
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({
    storage,
    approvalManager: manager,
    workspace: {
      listRecentChanges: async () => ({ changes: [], read_only: true }),
      write: async args => { writes += 1; return { operation: args.operation, path: args.path, read_only: false }; },
    },
  });
  const principal = createResidentPrincipal(residentId);

  const listing = await executor.executeResidentCapability(
    residentId, 'house_list_recent_changes', { since_hours: 24 }, principal,
  );
  assert.equal(listing.success, true);
  assert.equal(listing.data.read_only, true);
  assert.equal(manager.listPending().length, 0);

  const deniedInvocation = executor.executeResidentCapability(
    residentId, 'house_workspace_write',
    { operation: 'create', path: 'notes.txt', content: 'not yet' }, principal,
  );
  const [deniedPending] = manager.listPending();
  assert.equal(deniedPending.tool_name, 'house_workspace_write');
  assert.equal(deniedPending.arguments.operation, 'create');
  assert.equal(writes, 0, 'workspace must not change before owner approval');
  assert.equal(manager.decide(deniedPending.id, { decision: 'deny' }, createOwnerPrincipal()).success, true);
  const denied = await deniedInvocation;
  assert.equal(denied.success, false);
  assert.equal(denied.not_executed, true);
  assert.equal(writes, 0);

  const approvedInvocation = executor.executeResidentCapability(
    residentId, 'house_workspace_write',
    { operation: 'update', path: 'notes.txt', content: 'approved content' }, principal,
  );
  const [approvedPending] = manager.listPending();
  assert.equal(approvedPending.arguments.operation, 'update');
  assert.equal(manager.decide(approvedPending.id, { decision: 'approve' }, createOwnerPrincipal()).success, true);
  const approved = await approvedInvocation;
  assert.equal(approved.success, true);
  assert.equal(writes, 1);
});
