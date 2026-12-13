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
  memory: Object.freeze({
    critical_bytes: 512 * MIB,
    critical_ratio: 0.05,
    constrained_bytes: 2 * GIB,
    constrained_ratio: 0.10,
    critical_recovery_bytes: 768 * MIB,
    critical_recovery_ratio: 0.075,
    recovery_bytes: 3 * GIB,
    recovery_ratio: 0.125,
  }),
  storage: Object.freeze({
    critical_bytes: GIB,
    critical_ratio: 0.05,
    constrained_bytes: 5 * GIB,
    constrained_ratio: 0.10,
    critical_recovery_bytes: 1.5 * GIB,
    critical_recovery_ratio: 0.075,
    recovery_bytes: 7.5 * GIB,
    recovery_ratio: 0.125,
  }),
});

const MANDATORY_WORK_CLASSIFICATIONS = new Set([
  'external_request',
  'external_signal',
]);

function readCapacity(snapshot) {
  const parseCapacityNumber = value => {
    if (typeof value !== 'number' &&
        !(typeof value === 'string' && value.trim().length > 0)) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  if (!snapshot) return null;
  const total = parseCapacityNumber(snapshot.total_bytes);
  const available = parseCapacityNumber(snapshot.available_bytes);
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
    };
    this.latestDecision = null;
    this.lastKnownMode = null;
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
    const criticalSignal = memoryCritical || storageCritical;
    const memoryConstrained = belowThreshold(
      memory, memoryLimits.constrained_bytes, memoryLimits.constrained_ratio,
    );
    const storageConstrained = belowThreshold(
      storage, storageLimits.constrained_bytes, storageLimits.constrained_ratio,
    );
    const constrainedSignal = memoryConstrained || storageConstrained;

    const previousMode = this.lastKnownMode;
    const criticalRecoveryComplete =
      aboveThreshold(memory, memoryLimits.critical_recovery_bytes, memoryLimits.critical_recovery_ratio) &&
      aboveThreshold(storage, storageLimits.critical_recovery_bytes, storageLimits.critical_recovery_ratio);
    const constrainedRecoveryComplete =
      aboveThreshold(memory, memoryLimits.recovery_bytes, memoryLimits.recovery_ratio) &&
      aboveThreshold(storage, storageLimits.recovery_bytes, storageLimits.recovery_ratio);

    let mode = 'normal';
    const reasons = [];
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
      resources: { memory, storage },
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
