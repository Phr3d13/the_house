/**
 * Read-only host and House health observation.
 *
 * This component never changes scheduler limits, retries work, clears data,
 * or invokes privileged repair actions. It reports evidence and uncertainty.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_INTEGRITY_INTERVAL_MS = 15 * 60_000;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function asFiniteNumber(value) {
  if (typeof value !== 'number' &&
      !(typeof value === 'string' && value.trim().length > 0)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseMeminfo(content) {
  const values = {};
  for (const match of content.matchAll(/^([A-Za-z_()]+):\s+(\d+)\s+kB$/gm)) {
    values[match[1]] = Number(match[2]) * 1024;
  }
  return values;
}

function parsePressure(content) {
  const lines = {};
  for (const line of String(content || '').trim().split('\n').filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    const kind = fields.shift();
    const values = {};
    for (const field of fields) {
      const [key, raw] = field.split('=');
      if (key && raw !== undefined) values[key] = asFiniteNumber(raw);
    }
    if (kind) lines[kind] = values;
  }
  return lines;
}

function correctableAvailableForAllControllers(results) {
  return results.length > 0 && results.every(item => item.correctable_available === true);
}

function uncorrectableAvailableForAllControllers(results) {
  return results.length > 0 && results.every(item => item.uncorrectable_available === true);
}

async function readEdacCounters(root = '/sys/devices/system/edac/mc') {
  try {
    const controllers = (await readdir(root)).filter(name => /^mc\d+$/.test(name));
    if (!controllers.length) {
      return { status: 'unknown', available: false, reason: 'edac_controllers_not_present' };
    }

    let correctable = 0;
    let uncorrectable = 0;
    let counterFiles = 0;
    const controllerResults = [];

    for (const controller of controllers) {
      const directory = path.join(root, controller);
      const names = await readdir(directory).catch(() => []);
      const dimmNames = names.filter(entry => /^dimm\d+$/.test(entry));
      let localCorrectable = 0;
      let localUncorrectable = 0;
      let controllerCeAvailable = false;
      let controllerUeAvailable = false;
      let dimmCeCounterFiles = 0;
      let dimmUeCounterFiles = 0;

      // Controller counters usually aggregate DIMM values. Prefer those
      // totals and use per-DIMM counters only for metrics not exposed by the
      // controller, avoiding double-counting the same hardware events.
      for (const [relative, kind] of [['ce_count', 'correctable'], ['ue_count', 'uncorrectable']]) {
        try {
          const raw = (await readFile(path.join(directory, relative), 'utf8')).trim();
          if (!/^\d+$/.test(raw)) continue;
          const count = Number(raw);
          counterFiles += 1;
          if (kind === 'correctable') {
            controllerCeAvailable = true;
            localCorrectable = count;
          } else {
            controllerUeAvailable = true;
            localUncorrectable = count;
          }
        } catch {
          // The per-DIMM counters below are the fallback for this metric.
        }
      }

      for (const name of dimmNames) {
        for (const [relative, kind] of [
          [path.join(name, 'dimm_ce_count'), 'correctable'],
          [path.join(name, 'dimm_ue_count'), 'uncorrectable'],
        ]) {
          if ((kind === 'correctable' && controllerCeAvailable) ||
              (kind === 'uncorrectable' && controllerUeAvailable)) continue;
          try {
            const raw = (await readFile(path.join(directory, relative), 'utf8')).trim();
            if (!/^\d+$/.test(raw)) continue;
            const count = Number(raw);
            counterFiles += 1;
            if (kind === 'correctable') {
              dimmCeCounterFiles += 1;
              localCorrectable += count;
            } else {
              dimmUeCounterFiles += 1;
              localUncorrectable += count;
            }
          } catch {
            // Per-DIMM counters are optional across EDAC drivers.
          }
        }
      }
      const correctableAvailable = controllerCeAvailable ||
        (dimmNames.length > 0 && dimmCeCounterFiles === dimmNames.length);
      const uncorrectableAvailable = controllerUeAvailable ||
        (dimmNames.length > 0 && dimmUeCounterFiles === dimmNames.length);
      correctable += localCorrectable;
      uncorrectable += localUncorrectable;
      controllerResults.push({
        controller,
        correctable: localCorrectable,
        uncorrectable: localUncorrectable,
        correctable_available: correctableAvailable,
        uncorrectable_available: uncorrectableAvailable,
      });
    }

    if (!counterFiles) {
      return {
        status: 'unknown',
        available: false,
        reason: 'edac_counters_not_exposed',
        controllers: controllers.length,
      };
    }
    const countersComplete = controllerResults.every(item =>
      item.correctable_available === true && item.uncorrectable_available === true);
    return {
      status: uncorrectable > 0 || correctable > 0 ? 'degraded' : countersComplete ? 'healthy' : 'unknown',
      available: countersComplete,
      reason: countersComplete ? null : 'edac_counters_incomplete',
      telemetry_coverage: {
        correctable_available: correctableAvailableForAllControllers(controllerResults),
        uncorrectable_available: uncorrectableAvailableForAllControllers(controllerResults),
      },
      scope: 'kernel_edac_counters_since_boot',
      correctable,
      uncorrectable,
      controllers: controllerResults,
      note: 'Zero reported EDAC events do not prove all memory hardware is healthy.',
    };
  } catch (error) {
    return {
      status: 'unknown',
      available: false,
      reason: error.code === 'EACCES' ? 'edac_access_denied' : 'edac_unavailable',
    };
  }
}

export async function collectHostTelemetry(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'linux') {
    return {
      available: false,
      platform,
      reason: 'linux_procfs_and_edac_telemetry_not_supported_on_this_platform',
      memory: { status: 'unknown', reason: 'swap_telemetry_unavailable' },
      pressure: {
        memory: { status: 'unknown', reason: 'pressure_stall_information_unavailable' },
        cpu: { status: 'unknown', reason: 'pressure_stall_information_unavailable' },
        io: { status: 'unknown', reason: 'pressure_stall_information_unavailable' },
      },
      memory_hardware: { status: 'unknown', reason: 'edac_telemetry_not_supported' },
    };
  }

  let meminfo = null;
  try {
    meminfo = parseMeminfo(await readFile('/proc/meminfo', 'utf8'));
  } catch {
    // The capacity snapshot may still be available from the portable OS API.
  }

  const [memoryPressure, cpuPressure, ioPressure, memoryHardware] = await Promise.all([
    readFile('/proc/pressure/memory', 'utf8').then(parsePressure).catch(() => null),
    readFile('/proc/pressure/cpu', 'utf8').then(parsePressure).catch(() => null),
    readFile('/proc/pressure/io', 'utf8').then(parsePressure).catch(() => null),
    readEdacCounters(options.edacRoot),
  ]);

  return {
    available: Boolean(meminfo || memoryPressure || cpuPressure || ioPressure || memoryHardware.available),
    platform,
    memory: meminfo && Number.isFinite(meminfo.SwapTotal) && Number.isFinite(meminfo.SwapFree)
      ? {
          status: 'available',
          swap_total_bytes: meminfo.SwapTotal,
          swap_free_bytes: meminfo.SwapFree,
          swap_used_bytes: Math.max(0, meminfo.SwapTotal - meminfo.SwapFree),
        }
      : { status: 'unknown', reason: 'swap_telemetry_unavailable' },
    pressure: {
      memory: memoryPressure
        ? { status: 'available', ...memoryPressure }
        : { status: 'unknown', reason: 'memory_pressure_file_unavailable' },
      cpu: cpuPressure
        ? { status: 'available', ...cpuPressure }
        : { status: 'unknown', reason: 'cpu_pressure_file_unavailable' },
      io: ioPressure
        ? { status: 'available', ...ioPressure }
        : { status: 'unknown', reason: 'io_pressure_file_unavailable' },
    },
    memory_hardware: memoryHardware,
  };
}

async function statFile(filePath, { missingIsZero = false } = {}) {
  try {
    const info = await stat(filePath);
    return { available: true, exists: true, size_bytes: Number(info.size) };
  } catch (error) {
    if (error.code === 'ENOENT' && missingIsZero) {
      return { available: true, exists: false, size_bytes: 0 };
    }
    return {
      available: false,
      exists: false,
      reason: error.code === 'EACCES' ? 'access_denied' : 'file_unavailable',
    };
  }
}

function evaluateCapacity(snapshot, { minimumBytes, minimumRatio }) {
  if (!snapshot?.available) {
    return { status: 'unknown', reason: snapshot?.reason || 'capacity_probe_unavailable' };
  }
  const total = asFiniteNumber(snapshot.total_bytes);
  const available = asFiniteNumber(snapshot.available_bytes);
  if (!(total > 0) || available === null || available < 0) {
    return { status: 'unknown', reason: 'capacity_values_invalid' };
  }
  const availableRatio = available / total;
  return {
    status: available < minimumBytes || availableRatio < minimumRatio ? 'degraded' : 'healthy',
    total_bytes: total,
    available_bytes: available,
    used_bytes: asFiniteNumber(snapshot.used_bytes),
    available_ratio: availableRatio,
    warning_threshold: { minimum_available_bytes: minimumBytes, minimum_available_ratio: minimumRatio },
  };
}

function safeCall(callback, fallback) {
  if (typeof callback !== 'function') return Promise.resolve(fallback);
  return Promise.resolve().then(callback).catch(error => ({
    ...fallback,
    reason: 'probe_failed',
    error: String(error?.message || error).slice(0, 300),
  }));
}

function aggregateStatus(checks) {
  const statuses = Object.values(checks).map(check => check?.status || 'unknown');
  if (statuses.includes('degraded')) return 'degraded';
  if (statuses.includes('isolated')) return 'isolated';
  if (statuses.includes('recovering')) return 'recovering';
  if (statuses.includes('owner_action_required')) return 'owner_action_required';
  if (statuses.includes('unknown')) return 'unknown';
  return 'healthy';
}

export class HostHealthMonitor {
  constructor(options = {}) {
    this.diagnostics = options.diagnostics || {};
    this.storage = options.storage || null;
    this.getRuntime = options.getRuntime || (() => null);
    this.getInferenceScheduler = options.getInferenceScheduler || (() => null);
    this.getTurnCoordinator = options.getTurnCoordinator || (() => null);
    this.getAutonomyScheduler = options.getAutonomyScheduler || (() => null);
    this.getActionScheduler = options.getActionScheduler || (() => null);
    this.onAssessment = options.onAssessment || null;
    if (this.onAssessment !== null && typeof this.onAssessment !== 'function') {
      throw new TypeError('HostHealthMonitor onAssessment must be a function');
    }
    this.collectHostTelemetry = options.collectHostTelemetry || collectHostTelemetry;
    this.statFile = options.statFile || statFile;
    this.now = options.now || (() => new Date());
    this.setIntervalFn = options.setIntervalFn || setInterval;
    this.clearIntervalFn = options.clearIntervalFn || clearInterval;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.integrityCheckIntervalMs = options.integrityCheckIntervalMs ?? DEFAULT_INTEGRITY_INTERVAL_MS;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1000 || this.intervalMs > 24 * 60 * 60_000) {
      throw new TypeError('Host health interval must be between 1000ms and 24 hours');
    }
    if (!Number.isSafeInteger(this.integrityCheckIntervalMs) ||
        this.integrityCheckIntervalMs < 1000 || this.integrityCheckIntervalMs > 7 * 24 * 60 * 60_000) {
      throw new TypeError('Host health integrity interval must be between 1000ms and 7 days');
    }
    this.timer = null;
    this.isRunning = false;
    this.assessmentPromise = null;
    this.latest = null;
    this.lastIntegrityCheckAt = 0;
    this.lastIntegrityCheck = null;
  }

  async start() {
    if (this.isRunning) return this.getLatest();
    this.isRunning = true;
    // A failed probe is represented in the report and never prevents House startup.
    await this.assess({ reason: 'startup', forceIntegrityCheck: true });
    if (this.isRunning && !this.timer) {
      this.timer = this.setIntervalFn(() => {
        void this.assess({ reason: 'periodic' }).catch(error => {
          console.warn('[Host health] Periodic assessment failed:', error?.message || error);
        });
      }, this.intervalMs);
      this.timer?.unref?.();
    }
    return this.getLatest();
  }

  async stop() {
    this.isRunning = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    if (this.assessmentPromise) await this.assessmentPromise;
  }

  getLatest() {
    return this.latest ? structuredClone(this.latest) : null;
  }

  async checkNow() {
    return this.assess({ reason: 'manual', forceIntegrityCheck: false });
  }

  async #databaseIntegrity(force = false) {
    const nowMs = this.now().getTime();
    if (!force && this.lastIntegrityCheck &&
        nowMs - this.lastIntegrityCheckAt < this.integrityCheckIntervalMs) {
      return { ...this.lastIntegrityCheck, fresh: false };
    }
    const database = this.storage?.getDatabase?.() || this.storage?.db || null;
    if (!database || typeof database.prepare !== 'function') {
      return { status: 'unknown', reason: 'database_connection_unavailable', fresh: false };
    }
    try {
      const quickRows = database.prepare('PRAGMA quick_check').all();
      const quickValues = quickRows.map(row => String(row.quick_check || Object.values(row)[0] || ''));
      const quickOk = quickValues.length > 0 && quickValues.every(value => value.toLowerCase() === 'ok');
      const foreignKeyRows = database.prepare('PRAGMA foreign_key_check').all();
      const result = {
        status: quickOk && foreignKeyRows.length === 0 ? 'healthy' : 'degraded',
        quick_check: quickValues,
        foreign_key_violation_count: foreignKeyRows.length,
        fresh: true,
        checked_at: this.now().toISOString(),
      };
      this.lastIntegrityCheckAt = nowMs;
      this.lastIntegrityCheck = result;
      return result;
    } catch (error) {
      const result = {
        status: 'unknown',
        reason: 'database_integrity_probe_failed',
        error: String(error?.message || error).slice(0, 300),
        fresh: false,
        checked_at: this.now().toISOString(),
      };
      // A failed read is transient evidence, not a completed consistency
      // check. Retry on the next ordinary monitoring cycle rather than
      // suppressing useful recovery information for the full 15-minute cache.
      return result;
    }
  }

  async #databaseFiles() {
    const databasePath = this.storage?.databasePath;
    if (typeof databasePath !== 'string' || !databasePath || databasePath === ':memory:') {
      return { status: 'unknown', reason: 'database_file_path_unavailable' };
    }
    const resolved = path.resolve(databasePath);
    const [database, wal, shm, journal] = await Promise.all([
      this.statFile(resolved),
      this.statFile(`${resolved}-wal`, { missingIsZero: true }),
      this.statFile(`${resolved}-shm`, { missingIsZero: true }),
      this.statFile(`${resolved}-journal`, { missingIsZero: true }),
    ]);
    return {
      status: database.available ? 'healthy' : 'unknown',
      database,
      wal,
      shared_memory: shm,
      journal,
      total_observed_bytes: [database, wal, shm, journal]
        .filter(item => item.available)
        .reduce((sum, item) => sum + item.size_bytes, 0),
    };
  }

  async #collect(reason, forceIntegrityCheck) {
    const capturedAt = this.now().toISOString();
    const runtimeModel = this.getRuntime()?.model;
    const providerId = typeof runtimeModel?.provider_id === 'string'
      ? runtimeModel.provider_id
      : typeof runtimeModel === 'string' && runtimeModel.includes('/')
        ? runtimeModel.slice(0, runtimeModel.indexOf('/')) : null;
    const providerProbe = providerId === 'ollama'
      ? safeCall(this.diagnostics.providerStatus?.bind(this.diagnostics), { available: false, reason: 'provider_probe_unavailable' })
      : Promise.resolve({
          available: false,
          reason: providerId ? 'provider_not_ollama' : 'provider_identity_unavailable',
          provider: providerId,
        });
    const [resources, provider, telemetry] = await Promise.all([
      safeCall(this.diagnostics.systemResources?.bind(this.diagnostics), { available: false, reason: 'resource_probe_unavailable' }),
      providerProbe,
      safeCall(this.collectHostTelemetry, { available: false, reason: 'host_telemetry_unavailable' }),
    ]);

    const memoryCapacity = evaluateCapacity({
      available: true,
      total_bytes: resources?.memory?.total_bytes,
      available_bytes: resources?.memory?.available_bytes,
      used_bytes: resources?.memory?.used_bytes,
    }, { minimumBytes: 512 * MIB, minimumRatio: 0.05 });
    const hardwareMemory = telemetry?.memory_hardware || { status: 'unknown', reason: 'hardware_error_telemetry_unavailable' };
    const memoryStatus = memoryCapacity.status === 'degraded' || hardwareMemory.status === 'degraded'
      ? 'degraded'
      : memoryCapacity.status === 'unknown' || hardwareMemory.status !== 'healthy'
        ? 'unknown' : 'healthy';
    const memory = {
      status: memoryStatus,
      capacity: memoryCapacity,
      swap: telemetry?.memory || { status: 'unknown', reason: 'swap_telemetry_unavailable' },
      pressure: telemetry?.pressure?.memory || { status: 'unknown', reason: 'memory_pressure_telemetry_unavailable' },
      hardware_errors: hardwareMemory,
      note: 'Available RAM is a capacity measurement, not a test of physical RAM health.',
    };

    const diskSnapshot = resources?.disk?.house_data_directory;
    const filesystemCapacity = evaluateCapacity(diskSnapshot, {
      minimumBytes: GIB,
      minimumRatio: 0.05,
    });
    const [integrity, databaseFiles] = await Promise.all([
      this.#databaseIntegrity(forceIntegrityCheck),
      this.#databaseFiles(),
    ]);
    const storageHardware = { status: 'unknown', reason: 'smart_nvme_health_probe_not_enabled_in_read_only_phase' };
    const storageSignals = [filesystemCapacity.status, integrity.status, databaseFiles.status, storageHardware.status];
    const storageStatus = storageSignals.includes('degraded') ? 'degraded'
      : storageSignals.includes('unknown') ? 'unknown' : 'healthy';
    const storage = {
      status: storageStatus,
      filesystem: filesystemCapacity,
      database_integrity: integrity,
      database_files: databaseFiles,
      hardware_health: storageHardware,
    };

    const gpuDevices = Array.isArray(resources?.gpu?.devices) ? resources.gpu.devices : [];
    const gpuValid = resources?.gpu?.available === true && gpuDevices.length > 0 &&
      gpuDevices.every(device =>
        Number.isFinite(asFiniteNumber(device.memory_total_mib)) &&
        Number.isFinite(asFiniteNumber(device.memory_free_mib)) &&
        Number.isFinite(asFiniteNumber(device.temperature_celsius)),
      );
    const gpuHot = gpuValid && gpuDevices.some(device => device.temperature_celsius >= 90);
    const gpu = {
      status: !gpuValid ? 'unknown' : gpuHot ? 'degraded' : 'healthy',
      available: gpuValid,
      reason: gpuValid ? null : resources?.gpu?.reason || 'gpu_telemetry_unavailable',
      devices: gpuDevices,
      ...(gpuHot ? { warning: 'One or more reported GPU temperatures are at or above 90°C.' } : {}),
    };

    const providerStatus = provider?.available === true
      ? 'healthy'
      : ['ollama_endpoint_not_allowed', 'provider_probe_unavailable', 'provider_not_ollama', 'provider_identity_unavailable', 'probe_failed']
        .includes(provider?.reason) ? 'unknown' : 'degraded';
    const inference = {
      status: providerStatus,
      provider,
      note: 'Provider availability is observed without dispatching an inference request.',
    };

    const inferenceScheduler = this.getInferenceScheduler()?.getStats?.() || null;
    const turnCoordinator = this.getTurnCoordinator()?.getStats?.() || null;
    const runtime = this.getRuntime();
    const runtimeInitialized = runtime?.isInitialized === true;
    const lease = this.storage?.getInstanceLease?.() || null;
    const leaseValid = Boolean(
      lease && this.storage?.instanceLeaseOwnerId &&
      lease.owner_id === this.storage.instanceLeaseOwnerId,
    );
    const autonomyScheduler = this.getAutonomyScheduler();
    const actionScheduler = this.getActionScheduler();
    const houseProblems = [];
    if (lease && !leaseValid) houseProblems.push('database_instance_lease_mismatch');
    if (this.storage?.db && !lease) houseProblems.push('database_instance_lease_unavailable');
    if (runtime && !runtimeInitialized) houseProblems.push('runtime_not_initialized');
    if (inferenceScheduler?.closed) houseProblems.push('inference_scheduler_closed');
    if (turnCoordinator?.closed) houseProblems.push('turn_coordinator_closed');
    const house = {
      status: houseProblems.length ? 'degraded'
        : !lease || !runtime || !inferenceScheduler || !turnCoordinator ? 'unknown' : 'healthy',
      problems: houseProblems,
      process: { pid: process.pid, uptime_seconds: Math.floor(process.uptime()) },
      database_lease: {
        status: leaseValid ? 'healthy' : lease ? 'degraded' : 'unknown',
        owned_by_this_process: leaseValid,
      },
      runtime: {
        status: runtimeInitialized ? 'healthy' : runtime ? 'degraded' : 'unknown',
        adapter_id: runtime?.adapterId || null,
      },
      inference_scheduler: inferenceScheduler
        ? { status: inferenceScheduler.closed ? 'degraded' : 'healthy', ...inferenceScheduler }
        : { status: 'unknown', reason: 'inference_scheduler_unavailable' },
      turn_coordinator: turnCoordinator
        ? { status: turnCoordinator.closed ? 'degraded' : 'healthy', ...turnCoordinator }
        : { status: 'unknown', reason: 'turn_coordinator_unavailable' },
      autonomy_scheduler: autonomyScheduler ? {
        status: autonomyScheduler.isRunning ? 'healthy' : 'unknown',
        running: autonomyScheduler.isRunning === true,
        active_residents: autonomyScheduler.activeResidents?.size ?? null,
        pending_wake_residents: autonomyScheduler.pendingWakeResidents?.size ?? null,
      } : { status: 'unknown', reason: 'autonomy_scheduler_unavailable' },
      action_scheduler: actionScheduler ? {
        status: actionScheduler.isRunning ? 'healthy' : 'unknown',
        running: actionScheduler.isRunning === true,
        active_operations: actionScheduler.activeOperations?.size ?? null,
      } : { status: 'unknown', reason: 'action_scheduler_unavailable' },
    };

    const checks = { memory, storage, gpu, inference, house };
    const cpuSnapshot = resources?.cpu || {};
    const cpuLoadAverage = Array.isArray(cpuSnapshot.load_average) ? cpuSnapshot.load_average : null;
    const cpuAvailable = process.platform !== 'win32' &&
      Number.isSafeInteger(cpuSnapshot.logical_cores) &&
      cpuSnapshot.logical_cores > 0 && cpuLoadAverage?.length >= 3 &&
      cpuLoadAverage.slice(0, 3).every(value => asFiniteNumber(value) !== null);
    const report = {
      schema_version: 1,
      captured_at: capturedAt,
      reason,
      status: aggregateStatus(checks),
      checks,
      observations: {
        cpu: {
          available: cpuAvailable,
          logical_cores: cpuAvailable ? cpuSnapshot.logical_cores : null,
          model: typeof cpuSnapshot.model === 'string' ? cpuSnapshot.model : null,
          load_average: cpuAvailable ? cpuLoadAverage.slice(0, 3) : null,
          pressure: telemetry?.pressure?.cpu || { status: 'unknown', reason: 'cpu_pressure_telemetry_unavailable' },
          note: 'Linux load average is a runnable/uninterruptible task average, not a direct CPU utilization percentage.',
        },
        io_pressure: telemetry?.pressure?.io || { status: 'unknown', reason: 'io_pressure_telemetry_unavailable' },
        model_residency: resources?.model_residency || {
          available: false,
          reason: 'model_residency_observation_unavailable',
        },
      },
    };
    this.latest = report;
    return this.getLatest();
  }

  async assess(options = {}) {
    if (this.assessmentPromise) return this.assessmentPromise;
    const reason = options.reason || 'manual';
    const operation = (async () => {
      let report;
      try {
        report = await this.#collect(reason, options.forceIntegrityCheck === true);
      } catch (error) {
        // A top-level fallback keeps monitoring fail-soft if an unforeseen
        // formatting or collection error escapes an individual probe wrapper.
        this.latest = {
          schema_version: 1,
          captured_at: this.now().toISOString(),
          reason,
          status: 'unknown',
          checks: {},
          error: String(error?.message || error).slice(0, 300),
        };
        report = this.getLatest();
      }

      // Resource-dependent controls consume the same completed snapshot. Their
      // failures must not turn a successful health read into a failed assessment.
      if (this.onAssessment) {
        try { await this.onAssessment(report); }
        catch (error) {
          console.warn('[Host health] Assessment observer failed:', error?.message || error);
        }
      }
      return report;
    })();

    this.assessmentPromise = operation;
    try {
      return await operation;
    } finally {
      // Shutdown drains the observation and any resource action it admitted.
      if (this.assessmentPromise === operation) this.assessmentPromise = null;
    }
  }
}
