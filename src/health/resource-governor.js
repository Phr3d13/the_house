/**
 * Read-only resource policy for optional resident work.
 *
 * The governor consumes HostHealthMonitor snapshots and decides which new
 * background operations may be admitted. It never interrupts active work,
 * changes durable queue state, changes scheduler concurrency, or frees host
 * resources itself.
 */
import { getWorkItemPolicy } from '../agency/resident-work-stack.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const DEFAULT_THRESHOLDS = Object.freeze({
  // Capacity floors are intentionally conservative on large-memory hosts.
  // Ratios are still observed, but ordinary model residency should not pause
  // the House merely because a 128 GiB machine has less than 10% RAM free.
  memory: Object.freeze({
    critical_bytes: GIB,
    critical_ratio: 0.015,
    constrained_bytes: 4 * GIB,
    constrained_ratio: 0.03,
    critical_recovery_bytes: 2 * GIB,
    critical_recovery_ratio: 0.02,
    recovery_bytes: 6 * GIB,
    recovery_ratio: 0.05,
  }),
  // Disk pressure is primarily an absolute-capacity concern. A small fraction
  // of a multi-terabyte volume can still be ample working space.
  storage: Object.freeze({
    critical_bytes: 2 * GIB,
    critical_ratio: 0.0025,
    constrained_bytes: 5 * GIB,
    constrained_ratio: 0.01,
    critical_recovery_bytes: 4 * GIB,
    critical_recovery_ratio: 0.005,
    recovery_bytes: 10 * GIB,
    recovery_ratio: 0.015,
  }),
  pressure: Object.freeze({
    cpu: Object.freeze({
      constrained_some_avg60: 35,
      critical_some_avg60: 75,
      constrained_recovery_avg60: 25,
      critical_recovery_avg60: 50,
    }),
    memory: Object.freeze({
      constrained_some_avg60: 15,
      critical_some_avg60: 50,
      constrained_full_avg60: 1.5,
      critical_full_avg60: 8,
      constrained_recovery_some_avg60: 10,
      critical_recovery_some_avg60: 30,
      constrained_recovery_full_avg60: 0.75,
      critical_recovery_full_avg60: 4,
    }),
    // I/O "some" pressure can be caused by an individual task waiting on
    // storage while the rest of the host remains productive. Use materially
    // higher trip points, and give critical holds a wider recovery margin;
    // "full" pressure remains the stronger signal of host-wide I/O starvation.
    io: Object.freeze({
      constrained_some_avg60: 35,
      critical_some_avg60: 75,
      constrained_full_avg60: 3,
      critical_full_avg60: 12,
      constrained_recovery_some_avg60: 25,
      critical_recovery_some_avg60: 55,
      constrained_recovery_full_avg60: 2,
      critical_recovery_full_avg60: 8,
    }),
    gpu: Object.freeze({
      constrained_temperature_celsius: 88,
      critical_temperature_celsius: 90,
      constrained_recovery_temperature_celsius: 85,
      critical_recovery_temperature_celsius: 87,
      constrained_free_ratio: 0.08,
      critical_free_ratio: 0.04,
      constrained_utilization_percent: 90,
      critical_utilization_percent: 98,
      constrained_recovery_free_ratio: 0.12,
      critical_recovery_free_ratio: 0.06,
      constrained_recovery_utilization_percent: 80,
      critical_recovery_utilization_percent: 92,
    }),
  }),
});

const MANDATORY_WORK_CLASSIFICATIONS = new Set([
  'external_request',
  'external_signal',
]);

function parseFiniteNumber(value) {
  if (typeof value !== 'number' &&
      !(typeof value === 'string' && value.trim().length > 0)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parsePercent(value) {
  const parsed = parseFiniteNumber(value);
  return parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function readSwap(snapshot) {
  const total = parseFiniteNumber(snapshot?.swap_total_bytes);
  const free = parseFiniteNumber(snapshot?.swap_free_bytes);
  const used = parseFiniteNumber(snapshot?.swap_used_bytes);
  if (total === null || total <= 0 || free === null || free < 0 || free > total ||
      used === null || used < 0 || used > total) {
    return { status: 'unknown' };
  }
  return {
    status: 'available',
    total_bytes: total,
    free_bytes: free,
    used_bytes: used,
    used_ratio: used / total,
  };
}

function readCapacity(snapshot) {
  if (!snapshot) return null;
  const total = parseFiniteNumber(snapshot.total_bytes);
  const available = parseFiniteNumber(snapshot.available_bytes);
  if (!Number.isFinite(total) || total <= 0 ||
      !Number.isFinite(available) || available < 0 || available > total) {
    return null;
  }
  return {
    total_bytes: total,
    available_bytes: available,
    available_ratio: available / total,
  };
}

function belowThreshold(capacity, bytes, ratio) {
  return capacity.available_bytes < bytes || capacity.available_ratio < ratio;
}

function aboveThreshold(capacity, bytes, ratio) {
  return capacity.available_bytes >= bytes && capacity.available_ratio >= ratio;
}

function readPsiLine(signal, line) {
  const source = signal?.[line];
  if (!source || typeof source !== 'object') return null;
  return parsePercent(source.avg60);
}

function applyPressureHysteresis({
  key,
  available,
  rawLevel,
  previousLevel,
  criticalRecoveryComplete,
  constrainedRecoveryComplete,
  reasons,
}) {
  let level = rawLevel;
  if (!available) {
    level = previousLevel;
    if (previousLevel > 0) reasons.push(key + '_pressure_recovery_unverified');
  } else if (previousLevel === 2 && !criticalRecoveryComplete) {
    level = 2;
    reasons.push(key + '_pressure_critical_recovery_hysteresis');
  } else if (previousLevel === 1 && rawLevel === 0 && !constrainedRecoveryComplete) {
    level = 1;
    reasons.push(key + '_pressure_constrained_recovery_hysteresis');
  }

  if (rawLevel === 2) reasons.push(key + '_pressure_critical');
  else if (rawLevel === 1) reasons.push(key + '_pressure_constrained');
  return level;
}

function evaluateCpuPressure(report, previousLevel, limits) {
  const signal = report.observations?.cpu?.pressure;
  const some = readPsiLine(signal, 'some');
  const available = some !== null && signal?.status !== 'unknown';
  const reasons = [];
  const rawLevel = !available ? 0
    : some >= limits.critical_some_avg60 ? 2
      : some >= limits.constrained_some_avg60 ? 1 : 0;
  const criticalRecoveryComplete = some !== null &&
    some < limits.critical_recovery_avg60;
  const constrainedRecoveryComplete = some !== null &&
    some < limits.constrained_recovery_avg60;
  const level = applyPressureHysteresis({
    key: 'cpu',
    available,
    rawLevel,
    previousLevel,
    criticalRecoveryComplete,
    constrainedRecoveryComplete,
    reasons,
  });
  return {
    level,
    reasons,
    resource: {
      status: available ? 'available' : 'unknown',
      level: level === 2 ? 'critical' : level === 1 ? 'constrained' : 'normal',
      some_avg60_percent: some,
    },
  };
}

function evaluatePsiPressure(reportSignal, key, previousLevel, limits) {
  const some = readPsiLine(reportSignal, 'some');
  const full = readPsiLine(reportSignal, 'full');
  const available = (some !== null || full !== null) && reportSignal?.status !== 'unknown';
  const reasons = [];
  const rawLevel = !available ? 0
    : (some !== null && some >= limits.critical_some_avg60) ||
      (full !== null && full >= limits.critical_full_avg60) ? 2
      : (some !== null && some >= limits.constrained_some_avg60) ||
        (full !== null && full >= limits.constrained_full_avg60) ? 1 : 0;
  const criticalRecoveryComplete = some !== null && full !== null &&
    some < limits.critical_recovery_some_avg60 &&
    full < limits.critical_recovery_full_avg60;
  const constrainedRecoveryComplete = some !== null && full !== null &&
    some < limits.constrained_recovery_some_avg60 &&
    full < limits.constrained_recovery_full_avg60;
  const level = applyPressureHysteresis({
    key,
    available,
    rawLevel,
    previousLevel,
    criticalRecoveryComplete,
    constrainedRecoveryComplete,
    reasons,
  });
  return {
    level,
    reasons,
    resource: {
      status: available ? 'available' : 'unknown',
      level: level === 2 ? 'critical' : level === 1 ? 'constrained' : 'normal',
      some_avg60_percent: some,
      full_avg60_percent: full,
    },
  };
}

function evaluateGpuPressure(report, previousLevel, limits) {
  const devices = Array.isArray(report.checks?.gpu?.devices)
    ? report.checks.gpu.devices : [];
  const normalized = devices.map((device, index) => {
    const total = parseFiniteNumber(device?.memory_total_mib);
    const free = parseFiniteNumber(device?.memory_free_mib);
    const utilization = parsePercent(device?.utilization_percent);
    const temperature = parseFiniteNumber(device?.temperature_celsius);
    const validVram = total !== null && total > 0 &&
      free !== null && free >= 0 && free <= total;
    const validTemperature = temperature !== null && temperature >= 0 && temperature <= 150;
    return {
      index,
      name: typeof device?.name === 'string' ? device.name : null,
      free_ratio: validVram ? free / total : null,
      utilization_percent: utilization,
      temperature_celsius: validTemperature ? temperature : null,
      valid_vram: validVram,
      valid_temperature: validTemperature,
    };
  });
  const available = normalized.some(device =>
    device.valid_vram || device.valid_temperature || device.utilization_percent !== null);
  const reasons = [];
  let rawLevel = 0;
  for (const device of normalized) {
    if (device.temperature_celsius !== null) {
      if (device.temperature_celsius >= limits.critical_temperature_celsius) {
        rawLevel = Math.max(rawLevel, 2);
      } else if (device.temperature_celsius >= limits.constrained_temperature_celsius) {
        rawLevel = Math.max(rawLevel, 1);
      }
    }
    // Low free VRAM is common when a resident model is loaded. Treat it as
    // pressure only when the GPU is also busy; occupancy alone is not a hold.
    if (device.valid_vram && device.utilization_percent !== null) {
      if (device.free_ratio <= limits.critical_free_ratio &&
          device.utilization_percent >= limits.critical_utilization_percent) {
        rawLevel = Math.max(rawLevel, 2);
      } else if (device.free_ratio <= limits.constrained_free_ratio &&
          device.utilization_percent >= limits.constrained_utilization_percent) {
        rawLevel = Math.max(rawLevel, 1);
      }
    }
  }

  const temperatureCoverage = normalized.length > 0 &&
    normalized.every(device => device.valid_temperature);
  const vramCoverage = normalized.length > 0 &&
    normalized.every(device => device.valid_vram && device.utilization_percent !== null);
  const criticalRecoveryComplete = temperatureCoverage && vramCoverage &&
    normalized.every(device =>
      device.temperature_celsius < limits.critical_recovery_temperature_celsius &&
      !(device.free_ratio <= limits.critical_recovery_free_ratio &&
        device.utilization_percent >= limits.critical_recovery_utilization_percent));
  const constrainedRecoveryComplete = temperatureCoverage && vramCoverage &&
    normalized.every(device =>
      device.temperature_celsius < limits.constrained_recovery_temperature_celsius &&
      !(device.free_ratio <= limits.constrained_recovery_free_ratio &&
        device.utilization_percent >= limits.constrained_recovery_utilization_percent));

  if (rawLevel === 2) {
    if (normalized.some(device => device.temperature_celsius !== null &&
        device.temperature_celsius >= limits.critical_temperature_celsius)) {
      reasons.push('gpu_temperature_critical');
    }
    if (normalized.some(device => device.valid_vram &&
        device.utilization_percent !== null &&
        device.free_ratio <= limits.critical_free_ratio &&
        device.utilization_percent >= limits.critical_utilization_percent)) {
      reasons.push('gpu_vram_pressure_critical');
    }
  } else if (rawLevel === 1) {
    if (normalized.some(device => device.temperature_celsius !== null &&
        device.temperature_celsius >= limits.constrained_temperature_celsius)) {
      reasons.push('gpu_temperature_constrained');
    }
    if (normalized.some(device => device.valid_vram &&
        device.utilization_percent !== null &&
        device.free_ratio <= limits.constrained_free_ratio &&
        device.utilization_percent >= limits.constrained_utilization_percent)) {
      reasons.push('gpu_vram_pressure_constrained');
    }
  }

  const level = applyPressureHysteresis({
    key: 'gpu',
    available,
    rawLevel,
    previousLevel,
    criticalRecoveryComplete,
    constrainedRecoveryComplete,
    reasons,
  });
  return {
    level,
    reasons,
    resource: {
      status: available ? 'available' : 'unknown',
      level: level === 2 ? 'critical' : level === 1 ? 'constrained' : 'normal',
      devices: normalized.map(({ index, name, free_ratio, utilization_percent, temperature_celsius }) => ({
        index,
        name,
        free_ratio,
        utilization_percent,
        temperature_celsius,
      })),
    },
  };
}

function evaluatePressure(report, previousLevels, limits) {
  const cpu = evaluateCpuPressure(report, previousLevels.cpu || 0, limits.cpu);
  const memory = evaluatePsiPressure(
    report.checks?.memory?.pressure, 'memory', previousLevels.memory || 0, limits.memory,
  );
  const io = evaluatePsiPressure(
    report.observations?.io_pressure, 'io', previousLevels.io || 0, limits.io,
  );
  const gpu = evaluateGpuPressure(report, previousLevels.gpu || 0, limits.gpu);
  const levels = {
    cpu: cpu.level,
    memory: memory.level,
    io: io.level,
    gpu: gpu.level,
  };
  return {
    levels,
    reasons: [...cpu.reasons, ...memory.reasons, ...io.reasons, ...gpu.reasons],
    resources: {
      cpu: cpu.resource,
      memory: memory.resource,
      io: io.resource,
      gpu: gpu.resource,
    },
    criticalRecoveryComplete: Object.values(levels).every(level => level < 2),
    constrainedRecoveryComplete: Object.values(levels).every(level => level === 0),
  };
}

export class ResourceGovernor {
  constructor(options = {}) {
    if (!options.healthMonitor || typeof options.healthMonitor.getLatest !== 'function') {
      throw new TypeError('ResourceGovernor requires a HostHealthMonitor with getLatest()');
    }
    this.healthMonitor = options.healthMonitor;
    this.now = options.now || (() => new Date());
    this.maxReportAgeMs = options.maxReportAgeMs ??
      Math.max(180_000, (this.healthMonitor.intervalMs || 60_000) * 3);
    if (!Number.isSafeInteger(this.maxReportAgeMs) || this.maxReportAgeMs < 1000) {
      throw new TypeError('maxReportAgeMs must be an integer of at least 1000ms');
    }
    this.thresholds = {
      memory: { ...DEFAULT_THRESHOLDS.memory, ...(options.thresholds?.memory || {}) },
      storage: { ...DEFAULT_THRESHOLDS.storage, ...(options.thresholds?.storage || {}) },
      pressure: {
        cpu: { ...DEFAULT_THRESHOLDS.pressure.cpu, ...(options.thresholds?.pressure?.cpu || {}) },
        memory: { ...DEFAULT_THRESHOLDS.pressure.memory, ...(options.thresholds?.pressure?.memory || {}) },
        io: { ...DEFAULT_THRESHOLDS.pressure.io, ...(options.thresholds?.pressure?.io || {}) },
        gpu: { ...DEFAULT_THRESHOLDS.pressure.gpu, ...(options.thresholds?.pressure?.gpu || {}) },
      },
    };
    this.latestDecision = null;
    this.lastKnownMode = null;
    this.lastPressureLevels = { cpu: 0, memory: 0, io: 0, gpu: 0 };
  }

  #unknownDecision(report, reason, reportAgeMs = null) {
    const mode = this.lastKnownMode === 'critical' ? 'critical' : 'unknown';
    const decision = {
      schema_version: 1,
      mode,
      captured_at: report?.captured_at || null,
      evaluated_at: this.now().toISOString(),
      report_age_ms: reportAgeMs,
      reasons: [reason],
      resources: {
        memory: { status: 'unknown' },
        storage: { status: 'unknown' },
        swap: { status: 'unknown' },
        pressure: {
          cpu: { status: 'unknown' },
          memory: { status: 'unknown' },
          io: { status: 'unknown' },
          gpu: { status: 'unknown' },
        },
      },
      policy: {
        routine_autonomy: false,
        scheduled_dreaming: false,
        owner_authorized_work: false,
        event_responses: true,
      },
    };
    this.latestDecision = decision;
    return structuredClone(decision);
  }

  evaluate() {
    const report = this.healthMonitor.getLatest();
    if (!report || typeof report !== 'object') {
      return this.#unknownDecision(null, 'health_report_unavailable');
    }

    const capturedAtMs = Date.parse(report.captured_at || '');
    const nowMs = this.now().getTime();
    if (!Number.isFinite(capturedAtMs) || !Number.isFinite(nowMs)) {
      return this.#unknownDecision(report, 'health_report_timestamp_invalid');
    }
    const reportAgeMs = Math.max(0, nowMs - capturedAtMs);
    if (reportAgeMs > this.maxReportAgeMs) {
      return this.#unknownDecision(report, 'health_report_stale', reportAgeMs);
    }

    const memory = readCapacity(report.checks?.memory?.capacity);
    const storage = readCapacity(report.checks?.storage?.filesystem);
    const swap = readSwap(report.checks?.memory?.swap);
    if (!memory || !storage) {
      const missing = [
        !memory ? 'memory_capacity_unavailable' : null,
        !storage ? 'storage_capacity_unavailable' : null,
      ].filter(Boolean).join(',');
      return this.#unknownDecision(report, missing, reportAgeMs);
    }

    const memoryLimits = this.thresholds.memory;
    const storageLimits = this.thresholds.storage;
    const memoryCritical = belowThreshold(
      memory, memoryLimits.critical_bytes, memoryLimits.critical_ratio,
    );
    const storageCritical = belowThreshold(
      storage, storageLimits.critical_bytes, storageLimits.critical_ratio,
    );
    const memoryConstrained = belowThreshold(
      memory, memoryLimits.constrained_bytes, memoryLimits.constrained_ratio,
    );
    const storageConstrained = belowThreshold(
      storage, storageLimits.constrained_bytes, storageLimits.constrained_ratio,
    );

    const pressure = evaluatePressure(report, this.lastPressureLevels, this.thresholds.pressure);
    this.lastPressureLevels = pressure.levels;
    const pressureCritical = Object.values(pressure.levels).some(level => level === 2);
    const pressureConstrained = Object.values(pressure.levels).some(level => level >= 1);
    const criticalSignal = memoryCritical || storageCritical || pressureCritical;
    const constrainedSignal = memoryConstrained || storageConstrained || pressureConstrained;

    const previousMode = this.lastKnownMode;
    const criticalRecoveryComplete =
      aboveThreshold(memory, memoryLimits.critical_recovery_bytes, memoryLimits.critical_recovery_ratio) &&
      aboveThreshold(storage, storageLimits.critical_recovery_bytes, storageLimits.critical_recovery_ratio) &&
      pressure.criticalRecoveryComplete;
    const constrainedRecoveryComplete =
      aboveThreshold(memory, memoryLimits.recovery_bytes, memoryLimits.recovery_ratio) &&
      aboveThreshold(storage, storageLimits.recovery_bytes, storageLimits.recovery_ratio) &&
      pressure.constrainedRecoveryComplete;

    let mode = 'normal';
    const reasons = [...pressure.reasons];
    if (memoryCritical) reasons.push('memory_capacity_critical');
    if (storageCritical) reasons.push('storage_capacity_critical');
    if (criticalSignal || (previousMode === 'critical' && !criticalRecoveryComplete)) {
      mode = 'critical';
      if (!criticalSignal) reasons.push('critical_recovery_hysteresis');
    } else if (constrainedSignal || (previousMode === 'constrained' && !constrainedRecoveryComplete)) {
      mode = 'constrained';
      if (!constrainedSignal) reasons.push('constrained_recovery_hysteresis');
      if (memoryConstrained) reasons.push('memory_capacity_constrained');
      if (storageConstrained) reasons.push('storage_capacity_constrained');
    }

    const decision = {
      schema_version: 1,
      mode,
      captured_at: report.captured_at,
      evaluated_at: this.now().toISOString(),
      report_age_ms: reportAgeMs,
      reasons,
      resources: {
        memory,
        storage,
        swap,
        pressure: pressure.resources,
      },
      policy: {
        routine_autonomy: mode === 'normal',
        scheduled_dreaming: mode === 'normal',
        owner_authorized_work: mode === 'normal' || mode === 'constrained',
        event_responses: true,
      },
    };
    this.latestDecision = decision;
    this.lastKnownMode = mode;
    return structuredClone(decision);
  }

  getDecision() {
    return this.evaluate();
  }

  shouldDeferWorkItem(workItem, options = {}) {
    const decision = this.evaluate();
    const classification = getWorkItemPolicy(workItem?.type)?.classification || 'unclassified';
    if (MANDATORY_WORK_CLASSIFICATIONS.has(classification)) return false;
    if (decision.mode === 'normal') return false;
    const ownerAuthorizedRecovery = typeof workItem?.payload?.recovery_checkpoint_id === 'string' &&
      workItem.payload.recovery_checkpoint_id.length > 0;
    const ownerAuthorizedWork = options.isOwnerAuthorizedWork === true ||
      classification === 'owner_authorized_work' || ownerAuthorizedRecovery;
    if (decision.mode === 'constrained' && ownerAuthorizedWork) return false;
    // Unknown capacity is not treated as healthy. Critical and unknown states
    // retain only incoming requests, safety events, and turn continuations.
    return true;
  }

  shouldDeferDreaming() {
    return this.evaluate().mode !== 'normal';
  }
}

export { DEFAULT_THRESHOLDS as RESOURCE_GOVERNOR_DEFAULT_THRESHOLDS };
