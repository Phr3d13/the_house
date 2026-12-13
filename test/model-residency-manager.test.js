import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelResidencyManager } from '../src/inference/model-residency-manager.js';

test('residency manager grants bounded warm leases and reports remaining time', () => {
  const manager = new ModelResidencyManager({ defaultLeaseMs: 20_000, maxLeaseMs: 60_000 });
  const result = manager.requestLease({
    modelKey: 'ollama/qwen3:4b',
    residentId: 'jarvis',
    reason: 'Temporarily switching to vision for image inspection.',
    expectedReturnMs: 15_000,
  });
  assert.equal(result.granted, true);
  assert.equal(result.renewed, false);
  assert.equal(result.lease.expected_return_ms, 15_000);
  assert.equal(manager.getKeepAlive('ollama/qwen3:4b'), '15s');
  assert.equal(manager.getKeepAlive('ollama/gemma3:4b'), '0');
});

test('residency manager enforces warm lease capacity and supports explicit release', () => {
  const manager = new ModelResidencyManager({ maxWarmLeases: 1 });
  const first = manager.requestLease({
    modelKey: 'ollama/qwen3:4b', residentId: 'jarvis',
    reason: 'Temporary model handoff', expectedReturnMs: 20_000,
  });
  const second = manager.requestLease({
    modelKey: 'ollama/gemma3:4b', residentId: 'gemma',
    reason: 'Temporary model handoff', expectedReturnMs: 20_000,
  });
  assert.equal(first.granted, true);
  assert.equal(second.granted, false);
  assert.equal(second.reason, 'warm_lease_capacity_reached');
  assert.equal(manager.releaseLease(first.lease.id, 'someone-else'), false);
  assert.equal(manager.releaseLease(first.lease.id, 'jarvis'), true);
  assert.equal(manager.requestLease({
    modelKey: 'ollama/gemma3:4b', residentId: 'gemma',
    reason: 'Retry after capacity was released', expectedReturnMs: 20_000,
  }).granted, true);
});

test('residency manager renews a resident model lease without creating duplicates', () => {
  const manager = new ModelResidencyManager();
  const request = {
    modelKey: 'ollama/qwen3:4b', residentId: 'jarvis',
    reason: 'Vision handoff', expectedReturnMs: 20_000,
  };
  const first = manager.requestLease(request);
  const renewed = manager.requestLease({ ...request, reason: 'Still returning from vision' });
  assert.equal(renewed.granted, true);
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease.id, first.lease.id);
  assert.equal(manager.getStatus().leases.length, 1);
});

test('active inference is tracked independently from warm leases', () => {
  const manager = new ModelResidencyManager();
  manager.beginInference('ollama/qwen3:4b', 'request-1');
  assert.equal(manager.getKeepAlive('ollama/qwen3:4b'), '30s');
  assert.equal(manager.getStatus().active.length, 1);
  manager.endInference('request-1');
  assert.equal(manager.getStatus().active.length, 0);
  assert.equal(manager.getKeepAlive('ollama/qwen3:4b'), '0');
});

test('residency manager validates requests and caps lease duration', () => {
  const manager = new ModelResidencyManager({ maxLeaseMs: 5_000, defaultLeaseMs: 2_000 });
  assert.throws(() => manager.requestLease({ modelKey: '', residentId: 'jarvis', reason: 'x' }), /modelKey/);
  assert.throws(() => manager.requestLease({
    modelKey: 'ollama/qwen3:4b', residentId: 'jarvis', reason: 'x', expectedReturnMs: -1,
  }), /positive safe integer/);
  const result = manager.requestLease({
    modelKey: 'ollama/qwen3:4b', residentId: 'jarvis',
    reason: 'Long estimate', expectedReturnMs: 30_000,
  });
  assert.ok(result.lease.remaining_ms <= 5_000);
});


test('awake residents hold their assigned model indefinitely until sleep', () => {
  const manager = new ModelResidencyManager();
  const hold = manager.setResidentAwake('jarvis', 'ollama/qwen3-coder-next:latest', 'self_directed_work');
  assert.equal(hold.resident_id, 'jarvis');
  assert.equal(manager.getKeepAlive('ollama/qwen3-coder-next:latest'), '-1');
  assert.equal(manager.getStatus().resident_holds.length, 1);
  assert.equal(manager.setResidentAsleep('jarvis'), true);
  assert.equal(manager.getKeepAlive('ollama/qwen3-coder-next:latest'), '0');
  assert.equal(manager.getStatus().resident_holds.length, 0);
});

test('resident model holds can move models without leaving the previous model warm', () => {
  const manager = new ModelResidencyManager();
  manager.setResidentAwake('jarvis', 'ollama/qwen3:4b', 'awake');
  manager.setResidentAwake('jarvis', 'ollama/qwen3-coder-next:latest', 'model_changed');
  assert.equal(manager.getKeepAlive('ollama/qwen3:4b'), '0');
  assert.equal(manager.getKeepAlive('ollama/qwen3-coder-next:latest'), '-1');
  assert.equal(manager.getResidentHolds().length, 1);
});

test('residency policy limits new warm leases and adapts awake-model keep-alive to resource mode', () => {
  const manager = new ModelResidencyManager({ defaultKeepAlive: '45s' });
  manager.setResidentAwake('resident-a', 'ollama/model-a', 'awake');
  assert.equal(manager.getKeepAlive('ollama/model-a'), '-1');

  const lease = manager.requestLease({
    modelKey: 'ollama/model-b',
    residentId: 'resident-b',
    reason: 'Temporary specialist handoff',
    expectedReturnMs: 30_000,
  });
  assert.equal(lease.granted, true);

  manager.setResourceMode('constrained');
  assert.equal(manager.getKeepAlive('ollama/model-a'), '45s');
  assert.match(manager.getKeepAlive('ollama/model-b'), /^\d+s$/,
    'an existing lease remains protected under pressure');
  const constrained = manager.requestLease({
    modelKey: 'ollama/model-c',
    residentId: 'resident-c',
    reason: 'New handoff during pressure',
    expectedReturnMs: 20_000,
  });
  assert.equal(constrained.granted, false);
  assert.equal(constrained.reason, 'resource_pressure_constrained');

  manager.setResourceMode('critical');
  assert.equal(manager.getKeepAlive('ollama/model-a'), '0');
  assert.match(manager.getKeepAlive('ollama/model-b'), /^\d+s$/);
  assert.equal(manager.getLeases().length, 1, 'critical pressure does not revoke an existing lease');

  manager.setResourceMode('unknown');
  assert.equal(manager.getKeepAlive('ollama/model-a'), '-1',
    'unknown telemetry does not evict an awake resident preferred model');
  const unknownLease = manager.requestLease({
    modelKey: 'ollama/model-d',
    residentId: 'resident-d',
    reason: 'New handoff with unknown capacity',
  });
  assert.equal(unknownLease.granted, false);
  assert.equal(unknownLease.reason, 'resource_pressure_unknown');
});

