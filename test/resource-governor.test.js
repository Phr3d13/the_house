import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceGovernor } from '../src/health/resource-governor.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const NOW = new Date('2026-12-13T18:00:00.000Z');

function makeReport({
  capturedAt = NOW.toISOString(),
  memoryTotal = 16 * GIB,
  memoryAvailable = 8 * GIB,
  storageTotal = 500 * GIB,
  storageAvailable = 200 * GIB,
} = {}) {
  return {
    schema_version: 1,
    captured_at: capturedAt,
    checks: {
      memory: {
        capacity: {
          status: 'healthy',
          total_bytes: memoryTotal,
          available_bytes: memoryAvailable,
          available_ratio: memoryAvailable / memoryTotal,
        },
      },
      storage: {
        filesystem: {
          status: 'healthy',
          total_bytes: storageTotal,
          available_bytes: storageAvailable,
          available_ratio: storageAvailable / storageTotal,
        },
      },
    },
  };
}

function makeGovernor(report, options = {}) {
  return new ResourceGovernor({
    healthMonitor: { getLatest: () => report },
    now: () => NOW,
    ...options,
  });
}

test('resource governor admits optional work when capacity is healthy', () => {
  const governor = makeGovernor(makeReport());
  const decision = governor.getDecision();

  assert.equal(decision.mode, 'normal');
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.policy.routine_autonomy, true);
  assert.equal(decision.policy.scheduled_dreaming, true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), false);
  assert.equal(governor.shouldDeferDreaming(), false);
});

test('large RAM and multi-terabyte volumes do not enter limited mode at modest free percentages', () => {
  const governor = makeGovernor(makeReport({
    memoryTotal: 128 * GIB,
    memoryAvailable: 8 * GIB,
    storageTotal: 4 * 1024 * GIB,
    storageAvailable: 100 * GIB,
  }));

  const decision = governor.getDecision();
  assert.equal(decision.mode, 'normal');
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), false);
  assert.equal(governor.shouldDeferDreaming(), false);
});

test('constrained memory or storage defers resident-initiated work and dreaming', () => {
  const memoryPressure = makeGovernor(makeReport({ memoryAvailable: 1500 * MIB }));
  const memoryDecision = memoryPressure.getDecision();
  assert.equal(memoryDecision.mode, 'constrained');
  assert.ok(memoryDecision.reasons.includes('memory_capacity_constrained'));
  assert.equal(memoryPressure.shouldDeferWorkItem({ type: 'self_directed' }), true);
  assert.equal(memoryPressure.shouldDeferWorkItem({ type: 'intention' }), true);
  assert.equal(memoryPressure.shouldDeferWorkItem({ type: 'desire' }), true);
  assert.equal(memoryPressure.shouldDeferDreaming(), true);

  const storagePressure = makeGovernor(makeReport({ storageTotal: 50 * GIB, storageAvailable: 4 * GIB }));
  const storageDecision = storagePressure.getDecision();
  assert.equal(storageDecision.mode, 'constrained');
  assert.ok(storageDecision.reasons.includes('storage_capacity_constrained'));
  assert.equal(storagePressure.shouldDeferWorkItem({ type: 'self_directed' }), true);
});

test('constrained mode preserves incoming events and approved work but defers background continuations', () => {
  const governor = makeGovernor(makeReport({ memoryAvailable: 1500 * MIB }));

  assert.equal(governor.shouldDeferWorkItem({ type: 'owner_message' }), false);
  assert.equal(governor.shouldDeferWorkItem({ type: 'resident_message' }), false);
  assert.equal(governor.shouldDeferWorkItem({ type: 'safety_event' }), false);
  assert.equal(governor.shouldDeferWorkItem({
    type: 'continuation', payload: { reason: 'owner_turn_completed' },
  }), true);
  assert.equal(governor.shouldDeferWorkItem({
    type: 'continuation', payload: { recovery_checkpoint_id: 'checkpoint-1' },
  }), false);
  assert.equal(governor.shouldDeferWorkItem({ type: 'work_run' }), false);
  assert.equal(governor.shouldDeferWorkItem(
    { type: 'intention', payload: { work_run_id: 'run-1' } },
    { isOwnerAuthorizedWork: true },
  ), false);
});

test('critical capacity defers all new background work but preserves event responses', () => {
  const governor = makeGovernor(makeReport({ memoryAvailable: 300 * MIB }));
  assert.equal(governor.getDecision().mode, 'critical');

  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'intention' }), true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'work_run' }), true);
  assert.equal(governor.shouldDeferWorkItem(
    { type: 'intention', payload: { work_run_id: 'run-1' } },
    { isOwnerAuthorizedWork: true },
  ), true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'owner_message' }), false);
  assert.equal(governor.shouldDeferWorkItem({ type: 'safety_event' }), false);
  assert.equal(governor.shouldDeferWorkItem({
    type: 'continuation', payload: { reason: 'owner_turn_completed' },
  }), true);
  assert.equal(governor.shouldDeferWorkItem({
    type: 'continuation', payload: { recovery_checkpoint_id: 'checkpoint-1' },
  }), true);
});

test('unknown or missing capacity fails closed for optional work', () => {
  const governor = makeGovernor(null);
  assert.equal(governor.getDecision().mode, 'unknown');
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'work_run' }), true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'continuation' }), true);
  assert.equal(governor.shouldDeferDreaming(), true);
  assert.equal(governor.shouldDeferWorkItem({ type: 'owner_message' }), false);
});

test('stale health reports cannot authorize optional work', () => {
  const stale = makeReport({
    capturedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
  });
  const governor = makeGovernor(stale, { maxReportAgeMs: 60_000 });
  const decision = governor.getDecision();

  assert.equal(decision.mode, 'unknown');
  assert.deepEqual(decision.reasons, ['health_report_stale']);
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), true);
});

test('resource pressure uses hysteresis before returning to normal', () => {
  let report = makeReport({ memoryAvailable: 1500 * MIB });
  const governor = new ResourceGovernor({
    healthMonitor: { getLatest: () => report },
    now: () => NOW,
  });

  assert.equal(governor.getDecision().mode, 'constrained');
  report = makeReport({ memoryAvailable: 5 * GIB });
  assert.equal(governor.getDecision().mode, 'constrained');
  assert.ok(governor.getDecision().reasons.includes('constrained_recovery_hysteresis'));

  report = makeReport({ memoryAvailable: 8 * GIB });
  assert.equal(governor.getDecision().mode, 'normal');
});

test('critical mode remains latched until both resources clear the recovery margin', () => {
  let report = makeReport({ memoryAvailable: 300 * MIB });
  const governor = new ResourceGovernor({
    healthMonitor: { getLatest: () => report },
    now: () => NOW,
  });
  assert.equal(governor.getDecision().mode, 'critical');

  report = makeReport({ memoryAvailable: 1100 * MIB });
  // Above the critical trip point, but below the recovery margin.
  assert.equal(governor.getDecision().mode, 'critical');
  assert.ok(governor.getDecision().reasons.includes('critical_recovery_hysteresis'));

  report = makeReport({ memoryAvailable: 4 * GIB });
  assert.equal(governor.getDecision().mode, 'normal');
});

test('invalid and null capacity values remain unknown rather than becoming zero', () => {
  const report = makeReport();
  report.checks.memory.capacity.available_bytes = null;
  const governor = makeGovernor(report);

  assert.equal(governor.getDecision().mode, 'unknown');
  assert.ok(governor.getDecision().reasons.includes('memory_capacity_unavailable'));
});

test('decision snapshots identify the latest health evidence and policy state', () => {
  const governor = makeGovernor(makeReport());
  const decision = governor.getDecision();

  assert.equal(decision.captured_at, NOW.toISOString());
  assert.equal(decision.evaluated_at, NOW.toISOString());
  assert.equal(decision.report_age_ms, 0);
  assert.deepEqual(decision.policy, {
    routine_autonomy: true,
    scheduled_dreaming: true,
    owner_authorized_work: true,
    event_responses: true,
  });
});

test('unknown decision snapshots cannot mutate the governor policy', () => {
  const governor = makeGovernor(null);
  const decision = governor.getDecision();
  decision.policy.event_responses = false;
  decision.reasons.push('caller_mutation');

  const next = governor.getDecision();
  assert.equal(next.policy.event_responses, true);
  assert.deepEqual(next.reasons, ['health_report_unavailable']);
});

test('critical admission hold survives stale host telemetry until recovery is proven', () => {
  let report = makeReport({ memoryAvailable: 300 * MIB });
  const governor = new ResourceGovernor({
    healthMonitor: { getLatest: () => report },
    now: () => NOW,
  });
  assert.equal(governor.getDecision().mode, 'critical');

  report = makeReport({
    capturedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
  });
  const decision = governor.getDecision();
  assert.equal(decision.mode, 'critical');
  assert.ok(decision.reasons.includes('health_report_stale'));
  assert.equal(decision.policy.routine_autonomy, false);
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), true);
});

test('non-numeric capacity values fail closed', () => {
  const report = makeReport();
  report.checks.memory.capacity.available_bytes = true;
  const governor = makeGovernor(report);
  assert.equal(governor.getDecision().mode, 'unknown');
});


test('CPU, memory, and I/O PSI pressure constrains optional admission', () => {
  const report = makeReport();
  report.checks.memory.pressure = {
    status: 'available',
    some: { avg10: 18, avg60: 18, avg300: 12 },
    full: { avg10: 0.4, avg60: 0.4, avg300: 0.2 },
  };
  report.observations = {
    cpu: { pressure: { status: 'available', some: { avg60: 35 } } },
    io_pressure: {
      status: 'available',
      some: { avg60: 35 },
      full: { avg60: 0.2 },
    },
  };

  const governor = makeGovernor(report);
  const decision = governor.getDecision();

  assert.equal(decision.mode, 'constrained');
  assert.ok(decision.reasons.includes('cpu_pressure_constrained'));
  assert.ok(decision.reasons.includes('memory_pressure_constrained'));
  assert.ok(decision.reasons.includes('io_pressure_constrained'));
  assert.equal(decision.resources.pressure.cpu.some_avg60_percent, 35);
  assert.equal(decision.resources.swap.status, 'unknown',
    'missing swap evidence stays unknown and does not masquerade as zero use');
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), true);

  report.checks.memory.pressure.full.avg60 = 10;
  const critical = governor.getDecision();
  assert.equal(critical.mode, 'critical');
  assert.ok(critical.reasons.includes('memory_pressure_critical'));
});

test('GPU admission pressure combines VRAM headroom with activity and temperature', () => {
  const report = makeReport();
  const device = {
    name: 'Test GPU',
    memory_total_mib: 8192,
    memory_free_mib: 768,
    utilization_percent: 10,
    temperature_celsius: 48,
  };
  report.checks.gpu = { status: 'healthy', devices: [device] };
  const governor = makeGovernor(report);

  assert.equal(governor.getDecision().mode, 'normal',
    'a loaded model may reserve VRAM while the GPU is otherwise idle');

  device.utilization_percent = 90;
  assert.equal(governor.getDecision().mode, 'normal',
    'a busy GPU with modest VRAM headroom should not alone constrain resident work');

  device.memory_free_mib = 512;
  const constrained = governor.getDecision();
  assert.equal(constrained.mode, 'constrained');
  assert.ok(constrained.reasons.includes('gpu_vram_pressure_constrained'));

  device.memory_free_mib = 256;
  device.utilization_percent = 98;
  const critical = governor.getDecision();
  assert.equal(critical.mode, 'critical');
  assert.ok(critical.reasons.includes('gpu_vram_pressure_critical'));

  device.memory_free_mib = 4096;
  device.utilization_percent = 20;
  device.temperature_celsius = 91;
  const hot = governor.getDecision();
  assert.equal(hot.mode, 'critical');
  assert.ok(hot.reasons.includes('gpu_temperature_critical'));
});

test('pressure holds survive missing evidence and require recovery margins', () => {
  let report = makeReport();
  report.checks.memory.pressure = {
    status: 'available',
    some: { avg60: 55 },
    full: { avg60: 10 },
  };
  const governor = makeGovernor(report);
  assert.equal(governor.getDecision().mode, 'critical');

  report.checks.memory.pressure = { status: 'unknown' };
  const unverified = governor.getDecision();
  assert.equal(unverified.mode, 'critical');
  assert.ok(unverified.reasons.includes('memory_pressure_recovery_unverified'));

  report.checks.memory.pressure = {
    status: 'available',
    some: { avg60: 35 },
    full: { avg60: 5 },
  };
  assert.equal(governor.getDecision().mode, 'critical',
    'a critical PSI hold remains until both memory pressure metrics clear the relaxed critical recovery margin');

  report.checks.memory.pressure = {
    status: 'available',
    some: { avg60: 20 },
    full: { avg60: 1 },
  };
  assert.equal(governor.getDecision().mode, 'constrained',
    'after critical recovery, sustained moderate pressure may step down to constrained');

  report.checks.memory.pressure = {
    status: 'available',
    some: { avg60: 8 },
    full: { avg60: 0.5 },
  };
  assert.equal(governor.getDecision().mode, 'normal');
});


test('I/O pressure tolerates localized stalls and recovers cleanly from a critical hold', () => {
  let report = makeReport();
  report.observations = {
    io_pressure: {
      status: 'available',
      some: { avg60: 80 },
      full: { avg60: 20 },
    },
  };
  const governor = makeGovernor(report);
  const critical = governor.getDecision();
  assert.equal(critical.mode, 'critical');
  assert.ok(critical.reasons.includes('io_pressure_critical'));

  // A sustained but non-critical level must release the critical hold using
  // the relaxed recovery margin, rather than waiting for near-zero I/O stalls.
  report.observations.io_pressure.some.avg60 = 40;
  report.observations.io_pressure.full.avg60 = 5;
  const steppedDown = governor.getDecision();
  assert.equal(steppedDown.mode, 'constrained');
  assert.equal(steppedDown.resources.pressure.io.level, 'constrained');
  assert.ok(steppedDown.reasons.includes('io_pressure_constrained'));
  assert.ok(!steppedDown.reasons.includes('io_pressure_critical_recovery_hysteresis'));

  // The constrained state still has a smaller recovery margin to prevent
  // rapid mode flapping around its admission threshold.
  report.observations.io_pressure.some.avg60 = 25;
  report.observations.io_pressure.full.avg60 = 2;
  const recovering = governor.getDecision();
  assert.equal(recovering.mode, 'constrained');
  assert.ok(recovering.reasons.includes('io_pressure_constrained_recovery_hysteresis'));

  report.observations.io_pressure.some.avg60 = 20;
  report.observations.io_pressure.full.avg60 = 1;
  const recovered = governor.getDecision();
  assert.equal(recovered.mode, 'normal');
  assert.equal(recovered.resources.pressure.io.level, 'normal');
  assert.equal(governor.shouldDeferWorkItem({ type: 'self_directed' }), false);
  assert.equal(governor.shouldDeferDreaming(), false);
});
