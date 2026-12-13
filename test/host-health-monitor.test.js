import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostHealthMonitor, collectHostTelemetry } from '../src/health/host-health-monitor.js';

const GIB = 1024 * 1024 * 1024;

function healthyResources(overrides = {}) {
  return {
    memory: {
      total_bytes: 16 * GIB,
      available_bytes: 8 * GIB,
      used_bytes: 8 * GIB,
    },
    disk: {
      house_data_directory: {
        available: true,
        total_bytes: 500 * GIB,
        available_bytes: 200 * GIB,
        used_bytes: 300 * GIB,
      },
    },
    cpu: {
      logical_cores: 8,
      model: 'Test CPU',
      load_average: [0.25, 0.5, 0.75],
    },
    gpu: {
      available: true,
      devices: [{
        name: 'Test GPU',
        memory_total_mib: 8192,
        memory_used_mib: 2048,
        memory_free_mib: 6144,
        utilization_percent: 20,
        temperature_celsius: 55,
      }],
    },
    ...overrides,
  };
}

function makeStorage({ quickCheck = 'ok', foreignKeys = [], lease = 'lease-1', database = null } = {}) {
  let quickChecks = 0;
  let foreignKeyChecks = 0;
  const db = database || {
    prepare(sql) {
      if (sql === 'PRAGMA quick_check') {
        return { all() { quickChecks += 1; return [{ quick_check: quickCheck }]; } };
      }
      if (sql === 'PRAGMA foreign_key_check') {
        return { all() { foreignKeyChecks += 1; return foreignKeys; } };
      }
      throw new Error('Unexpected SQL: ' + sql);
    },
  };
  return {
    databasePath: '/house-data/house.db',
    db,
    instanceLeaseOwnerId: lease,
    getDatabase() { return db; },
    getInstanceLease() { return lease ? { owner_id: lease } : null; },
    getQuickChecks: () => quickChecks,
    getForeignKeyChecks: () => foreignKeyChecks,
  };
}

function makeMonitor(overrides = {}) {
  const storage = overrides.storage || makeStorage();
  const resources = overrides.resources || healthyResources();
  const monitor = new HostHealthMonitor({
    storage,
    diagnostics: {
      async systemResources() { return resources; },
      async providerStatus() {
        return {
          available: true,
          provider: 'ollama',
          installed_model_count: 2,
          installed_models: [{ name: 'model-a' }, { name: 'model-b' }],
          loaded_models_available: true,
          loaded_model_count: 1,
          loaded_models: [{ name: 'model-a' }],
        };
      },
      ...overrides.diagnostics,
    },
    collectHostTelemetry: overrides.collectHostTelemetry || (async () => ({
      available: true,
      platform: 'linux',
      memory: { status: 'available', swap_total_bytes: GIB, swap_free_bytes: GIB / 2, swap_used_bytes: GIB / 2 },
      pressure: {
        memory: { status: 'available', some: { avg10: 0, avg60: 0, avg300: 0 } },
        cpu: { status: 'available', some: { avg10: 0, avg60: 0, avg300: 0 } },
        io: { status: 'available', some: { avg10: 0, avg60: 0, avg300: 0 } },
      },
      memory_hardware: { status: 'healthy', available: true, correctable: 0, uncorrectable: 0 },
    })),
    statFile: async filePath => ({
      available: true,
      exists: filePath.endsWith('house.db'),
      size_bytes: filePath.endsWith('house.db') ? 4096 : 0,
    }),
    getRuntime: () => ({ isInitialized: true, adapterId: 'test-runtime', model: { provider_id: 'ollama', model_id: 'test-model' } }),
    getInferenceScheduler: () => ({ getStats: () => ({ maxConcurrent: 1, active: 0, queued: 0, closed: false }) }),
    getTurnCoordinator: () => ({ getStats: () => ({ active: 0, queued: 0, residents: 0, closed: false }) }),
    getAutonomyScheduler: () => ({ isRunning: true, activeResidents: new Set(), pendingWakeResidents: new Set() }),
    getActionScheduler: () => ({ isRunning: true, activeOperations: new Set() }),
    ...overrides,
  });
  return { monitor, storage };
}

test('host health monitor reports measured subsystem health and preserves unprobed hardware as unknown', async () => {
  const { monitor } = makeMonitor();
  const report = await monitor.assess({ reason: 'test', forceIntegrityCheck: true });

  assert.equal(report.schema_version, 1);
  assert.equal(report.reason, 'test');
  assert.equal(report.checks.memory.status, 'healthy');
  assert.equal(report.checks.memory.hardware_errors.status, 'healthy');
  assert.equal(report.checks.storage.filesystem.status, 'healthy');
  assert.equal(report.checks.storage.database_integrity.status, 'healthy');
  assert.equal(report.checks.storage.hardware_health.status, 'unknown');
  assert.equal(report.checks.gpu.status, 'healthy');
  assert.equal(report.checks.inference.status, 'healthy');
  assert.equal(report.checks.inference.provider.installed_model_count, 2);
  assert.equal(report.checks.house.status, 'healthy');
  assert.equal(report.observations.cpu.available, true);
  assert.equal(report.observations.cpu.logical_cores, 8);
  assert.deepEqual(report.observations.cpu.load_average, [0.25, 0.5, 0.75]);
  assert.equal(report.status, 'unknown', 'the aggregate must not claim fully healthy while storage hardware telemetry is unknown');
});

test('host health monitor marks critically low available memory as degraded', async () => {
  const { monitor } = makeMonitor({
    resources: healthyResources({
      memory: { total_bytes: 16 * GIB, available_bytes: 256 * 1024 * 1024, used_bytes: 15 * GIB },
    }),
  });
  const report = await monitor.assess();
  assert.equal(report.checks.memory.status, 'degraded');
  assert.equal(report.status, 'degraded');
});

test('host health monitor marks low filesystem capacity without performing cleanup', async () => {
  const { monitor, storage } = makeMonitor({
    resources: healthyResources({
      disk: { house_data_directory: {
        available: true, total_bytes: 100 * GIB, available_bytes: 512 * 1024 * 1024,
        used_bytes: 99 * GIB,
      } },
    }),
  });
  const before = storage.getQuickChecks();
  const report = await monitor.assess();
  assert.equal(report.checks.storage.filesystem.status, 'degraded');
  assert.equal(report.checks.storage.status, 'degraded');
  assert.equal(storage.getQuickChecks(), before + 1);
});

test('host health monitor treats missing EDAC telemetry as unknown rather than healthy', async () => {
  const { monitor } = makeMonitor({
    collectHostTelemetry: async () => ({
      available: false,
      memory: { status: 'unknown', reason: 'swap_telemetry_unavailable' },
      pressure: { memory: { status: 'unknown' }, cpu: { status: 'unknown' }, io: { status: 'unknown' } },
      memory_hardware: { status: 'unknown', reason: 'edac_counters_not_exposed' },
    }),
  });
  const report = await monitor.assess();
  assert.equal(report.checks.memory.capacity.status, 'healthy');
  assert.equal(report.checks.memory.hardware_errors.status, 'unknown');
  assert.equal(report.checks.memory.status, 'unknown');
});

test('host health monitor identifies database corruption from read-only integrity checks', async () => {
  const storage = makeStorage({ quickCheck: 'database disk image is malformed' });
  const { monitor } = makeMonitor({ storage });
  const report = await monitor.assess({ forceIntegrityCheck: true });
  assert.equal(report.checks.storage.database_integrity.status, 'degraded');
  assert.deepEqual(report.checks.storage.database_integrity.quick_check, ['database disk image is malformed']);
  assert.equal(report.checks.storage.status, 'degraded');
});

test('host health monitor identifies foreign-key violations without mutating the database', async () => {
  const storage = makeStorage({ foreignKeys: [{ table: 'conversation_turns', rowid: 42, parent: 'conversations', fkid: 0 }] });
  const { monitor } = makeMonitor({ storage });
  const report = await monitor.assess({ forceIntegrityCheck: true });
  assert.equal(report.checks.storage.database_integrity.status, 'degraded');
  assert.equal(report.checks.storage.database_integrity.foreign_key_violation_count, 1);
});

test('host health monitor reports database probe failures as unknown', async () => {
  const storage = makeStorage({
    database: { prepare() { throw new Error('database connection busy'); } },
  });
  const { monitor } = makeMonitor({ storage });
  const report = await monitor.assess({ forceIntegrityCheck: true });
  assert.equal(report.checks.storage.database_integrity.status, 'unknown');
  assert.equal(report.checks.storage.database_integrity.reason, 'database_integrity_probe_failed');
});

test('host health monitor distinguishes an unavailable provider from unsupported provider telemetry', async () => {
  const unsupported = makeMonitor({
    diagnostics: { async providerStatus() { return { available: false, reason: 'ollama_endpoint_not_allowed' }; } },
  }).monitor;
  const unsupportedReport = await unsupported.assess();
  assert.equal(unsupportedReport.checks.inference.status, 'unknown');

  const unavailable = makeMonitor({
    diagnostics: { async providerStatus() { return { available: false, reason: 'service_unreachable' }; } },
  }).monitor;
  const unavailableReport = await unavailable.assess();
  assert.equal(unavailableReport.checks.inference.status, 'degraded');
});

test('host health monitor rate-limits SQLite consistency checks between configured intervals', async () => {
  let clock = new Date('2026-12-13T12:00:00.000Z');
  const storage = makeStorage();
  const { monitor } = makeMonitor({
    storage,
    now: () => new Date(clock),
    integrityCheckIntervalMs: 60_000,
  });

  await monitor.assess({ forceIntegrityCheck: true });
  assert.equal(storage.getQuickChecks(), 1);

  clock = new Date('2026-12-13T12:00:30.000Z');
  const cached = await monitor.assess();
  assert.equal(storage.getQuickChecks(), 1);
  assert.equal(cached.checks.storage.database_integrity.fresh, false);

  clock = new Date('2026-12-13T12:01:01.000Z');
  const refreshed = await monitor.assess();
  assert.equal(storage.getQuickChecks(), 2);
  assert.equal(refreshed.checks.storage.database_integrity.fresh, true);
});

test('host health monitor starts with an initial assessment and stops its periodic timer cleanly', async () => {
  let intervalCallback = null;
  let cleared = false;
  const { monitor } = makeMonitor({
    setIntervalFn(callback, intervalMs) {
      assert.equal(intervalMs, 60_000);
      intervalCallback = callback;
      return { unref() {} };
    },
    clearIntervalFn() { cleared = true; },
  });

  const initial = await monitor.start();
  assert.equal(initial.reason, 'startup');
  assert.equal(monitor.isRunning, true);
  assert.equal(typeof intervalCallback, 'function');
  await monitor.stop();
  assert.equal(monitor.isRunning, false);
  assert.equal(cleared, true);
});

test('overlapping host health requests share one in-flight read-only assessment', async () => {
  let resolveResources;
  let probeCalls = 0;
  const resourcesPromise = new Promise(resolve => { resolveResources = resolve; });
  const { monitor } = makeMonitor({
    diagnostics: {
      async systemResources() {
        probeCalls += 1;
        return resourcesPromise;
      },
    },
  });

  const first = monitor.assess();
  const second = monitor.assess();
  await Promise.resolve();
  assert.equal(probeCalls, 1);
  resolveResources(healthyResources());
  const [firstReport, secondReport] = await Promise.all([first, second]);
  assert.deepEqual(firstReport, secondReport);
  assert.equal(probeCalls, 1);
});


test('host health monitor does not mark a non-Ollama runtime degraded because Ollama is absent', async () => {
  const { monitor } = makeMonitor({
    getRuntime: () => ({
      isInitialized: true,
      adapterId: 'other-runtime',
      model: { provider_id: 'other-provider', model_id: 'model-x' },
    }),
    diagnostics: {
      async providerStatus() {
        throw new Error('Ollama probe must not run for another provider');
      },
    },
  });
  const report = await monitor.assess();
  assert.equal(report.checks.inference.status, 'unknown');
  assert.equal(report.checks.inference.provider.reason, 'provider_not_ollama');
  assert.equal(report.checks.house.status, 'healthy');
});


test('EDAC controller totals take precedence over per-DIMM counters without double-counting', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-health-edac-total-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const controller = join(root, 'mc0');
  await mkdir(join(controller, 'dimm0'), { recursive: true });
  await mkdir(join(controller, 'dimm1'), { recursive: true });
  await Promise.all([
    writeFile(join(controller, 'ce_count'), '3'),
    writeFile(join(controller, 'ue_count'), '0'),
    writeFile(join(controller, 'dimm0', 'dimm_ce_count'), '2'),
    writeFile(join(controller, 'dimm0', 'dimm_ue_count'), '0'),
    writeFile(join(controller, 'dimm1', 'dimm_ce_count'), '1'),
    writeFile(join(controller, 'dimm1', 'dimm_ue_count'), '0'),
  ]);

  const telemetry = await collectHostTelemetry({ edacRoot: root });
  assert.equal(telemetry.memory_hardware.correctable, 3);
  assert.equal(telemetry.memory_hardware.uncorrectable, 0);
  assert.equal(telemetry.memory_hardware.status, 'degraded');
  assert.equal(telemetry.memory_hardware.available, true);
});

test('incomplete EDAC counters remain unknown instead of reporting a clean memory state', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-health-edac-incomplete-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const controller = join(root, 'mc0');
  await mkdir(controller, { recursive: true });
  await writeFile(join(controller, 'ce_count'), '0');

  const telemetry = await collectHostTelemetry({ edacRoot: root });
  assert.equal(telemetry.memory_hardware.status, 'unknown');
  assert.equal(telemetry.memory_hardware.available, false);
  assert.equal(telemetry.memory_hardware.reason, 'edac_counters_incomplete');
  assert.deepEqual(telemetry.memory_hardware.telemetry_coverage, {
    correctable_available: true,
    uncorrectable_available: false,
  });
});

test('stopping during the initial host health assessment drains it and prevents the timer from starting', async () => {
  let resolveResources;
  let intervalCreated = false;
  const resources = new Promise(resolve => { resolveResources = resolve; });
  const { monitor } = makeMonitor({
    diagnostics: {
      async systemResources() { return resources; },
    },
    setIntervalFn() {
      intervalCreated = true;
      return { unref() {} };
    },
  });

  const starting = monitor.start();
  await Promise.resolve();
  let stopped = false;
  const stopping = monitor.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false, 'stop waits for the read-only assessment to settle');

  resolveResources(healthyResources());
  await Promise.all([starting, stopping]);
  assert.equal(stopped, true);
  assert.equal(intervalCreated, false, 'a stopped monitor must not start its polling timer');
  assert.equal(monitor.isRunning, false);
});

test('individual health probe failures are recorded and do not block monitor startup', async () => {
  const { monitor } = makeMonitor({
    diagnostics: {
      async systemResources() { throw new Error('resource snapshot failed'); },
      async providerStatus() { throw new Error('provider snapshot failed'); },
    },
  });
  const report = await monitor.start();
  assert.equal(report.status, 'unknown');
  assert.equal(report.checks.memory.status, 'unknown');
  assert.equal(report.checks.inference.status, 'unknown');
  assert.equal(monitor.isRunning, true);
  await monitor.stop();
});


test('a transient SQLite probe failure is retried on the next health cycle', async () => {
  let shouldFail = true;
  let quickChecks = 0;
  const database = {
    prepare(sql) {
      if (sql === 'PRAGMA quick_check') {
        return { all() {
          quickChecks += 1;
          if (shouldFail) {
            shouldFail = false;
            throw new Error('temporary database busy state');
          }
          return [{ quick_check: 'ok' }];
        } };
      }
      if (sql === 'PRAGMA foreign_key_check') return { all() { return []; } };
      throw new Error('Unexpected SQL: ' + sql);
    },
  };
  const storage = makeStorage({ database });
  const { monitor } = makeMonitor({ storage });

  const failed = await monitor.assess({ forceIntegrityCheck: true });
  assert.equal(failed.checks.storage.database_integrity.status, 'unknown');
  assert.equal(quickChecks, 1);

  const retried = await monitor.assess();
  assert.equal(retried.checks.storage.database_integrity.status, 'healthy');
  assert.equal(retried.checks.storage.database_integrity.fresh, true);
  assert.equal(quickChecks, 2);
});

test('host health monitor notifies resource controllers and shutdown drains their reconciliation', async () => {
  const observed = [];
  let markObserverEntered;
  let releaseObserver;
  const observerEntered = new Promise(resolve => { markObserverEntered = resolve; });
  const observerGate = new Promise(resolve => { releaseObserver = resolve; });
  const { monitor } = makeMonitor({
    onAssessment: async report => {
      observed.push({ reason: report.reason, captured_at: report.captured_at });
      markObserverEntered();
      await observerGate;
    },
  });

  const assessment = monitor.assess({ reason: 'residency-policy-test' });
  await observerEntered;
  assert.equal(observed.length, 1);
  assert.equal(observed[0].reason, 'residency-policy-test');
  assert.equal(observed[0].captured_at, monitor.getLatest().captured_at);

  let stopSettled = false;
  const stopping = monitor.stop().then(() => { stopSettled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopSettled, false, 'shutdown waits for the resource observer to finish');
  releaseObserver();
  const report = await assessment;
  await stopping;
  assert.equal(stopSettled, true);
  assert.equal(report.captured_at, observed[0].captured_at);
});

