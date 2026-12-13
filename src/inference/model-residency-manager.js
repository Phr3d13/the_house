/**
 * House-owned, provider-neutral model residency policy.
 *
 * Temporary leases preserve a model for specialist handoffs. Resident holds
 * are lifecycle-owned: an awake resident keeps their assigned model warm until
 * House explicitly transitions them to rest. Providers may honor the keep-alive
 * hint using their own policy; this does not guarantee VRAM placement.
 */
import { randomUUID } from 'node:crypto';
import { houseDebug } from '../diagnostics/debug-logger.js';

const DEFAULTS = Object.freeze({
  maxWarmLeases: 1,
  defaultLeaseMs: 30_000,
  maxLeaseMs: 90_000,
  defaultKeepAlive: '30s',
});

const RESOURCE_MODES = new Set(['normal', 'constrained', 'critical', 'unknown']);

function duration(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('Residency duration must be a positive safe integer');
  }
  return value;
}

export class ModelResidencyManager {
  constructor(options = {}) {
    this.maxWarmLeases = options.maxWarmLeases ?? DEFAULTS.maxWarmLeases;
    if (!Number.isSafeInteger(this.maxWarmLeases) || this.maxWarmLeases < 0) {
      throw new TypeError('maxWarmLeases must be a non-negative safe integer');
    }
    this.defaultLeaseMs = duration(options.defaultLeaseMs, DEFAULTS.defaultLeaseMs);
    this.maxLeaseMs = duration(options.maxLeaseMs, DEFAULTS.maxLeaseMs);
    if (this.defaultLeaseMs > this.maxLeaseMs) {
      throw new TypeError('defaultLeaseMs cannot exceed maxLeaseMs');
    }
    this.defaultKeepAlive = options.defaultKeepAlive ?? DEFAULTS.defaultKeepAlive;
    if (typeof this.defaultKeepAlive !== 'string' || !/^\d+(ms|s|m)$/.test(this.defaultKeepAlive)) {
      throw new TypeError('defaultKeepAlive must be a bounded duration string');
    }
    this.active = new Map();
    this.leases = new Map();
    this.residentHolds = new Map();
    this.resourceMode = 'normal';
  }

  setResourceMode(mode) {
    if (!RESOURCE_MODES.has(mode)) {
      throw new TypeError('Residency resource mode must be normal, constrained, critical, or unknown');
    }
    const previous = this.resourceMode;
    this.resourceMode = mode;
    if (previous !== mode) {
      houseDebug.log('residency', 'resource_mode_changed', { previous, mode });
    }
    return Object.freeze({ previous, mode, changed: previous !== mode });
  }

  getResourceMode() {
    return this.resourceMode;
  }

  beginInference(modelKey, requestId) {
    this.#required(modelKey, 'modelKey');
    this.#required(requestId, 'requestId');
    this.#prune();
    this.active.set(requestId, { modelKey, startedAt: Date.now() });
  }

  endInference(requestId) {
    this.active.delete(requestId);
  }

  isModelActive(modelKey) {
    return [...this.active.values()].some(item => item.modelKey === modelKey);
  }

  /**
   * Keep a resident's assigned model loaded for the full awake interval.
   * The hold is intentionally not time-limited; it ends only on an explicit
   * sleep/deactivation transition or when the process exits.
   */
  setResidentAwake(residentId, modelKey, reason = 'resident_awake') {
    this.#required(residentId, 'residentId');
    this.#required(modelKey, 'modelKey');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new TypeError('Resident residency reason must be 1 to 500 characters');
    }
    const previous = this.residentHolds.get(residentId);
    const hold = Object.freeze({
      resident_id: residentId,
      model: modelKey,
      reason: reason.trim(),
      started_at: previous?.model === modelKey ? previous.started_at : new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    this.residentHolds.set(residentId, hold);
    houseDebug.log('residency', 'resident_model_held', { resident_id: residentId, model: modelKey, reason });
    return hold;
  }

  setResidentAsleep(residentId) {
    const released = this.residentHolds.delete(residentId);
    houseDebug.log('residency', 'resident_model_hold_released', { resident_id: residentId, released });
    return released;
  }

  releaseResident(residentId) {
    return this.setResidentAsleep(residentId);
  }

  getResidentHolds() {
    return [...this.residentHolds.values()];
  }

  getLeases() {
    this.#prune();
    return [...this.leases.values()].map(lease => this.#publicLease(lease));
  }

  requestLease({ modelKey, residentId, reason, expectedReturnMs, requestedMs } = {}) {
    this.#required(modelKey, 'modelKey');
    this.#required(residentId, 'residentId');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new TypeError('Residency lease reason must be 1 to 500 characters');
    }
    const expected = duration(expectedReturnMs, this.defaultLeaseMs);
    const requested = duration(requestedMs, expected);
    const ttlMs = Math.min(expected, requested, this.maxLeaseMs);
    this.#prune();

    const existing = [...this.leases.values()].find(lease =>
      lease.modelKey === modelKey && lease.residentId === residentId
    );
    if (existing) {
      // Resource pressure may stop a lease from being extended, but it never
      // revokes an already-granted lease before its bounded expiry.
      if (this.resourceMode !== 'normal') {
        return Object.freeze({
          granted: true,
          renewed: false,
          lease: this.#publicLease(existing),
          retention: 'existing_lease_unchanged',
        });
      }
      existing.expiresAt = Date.now() + ttlMs;
      existing.reason = reason.trim();
      existing.expectedReturnMs = expected;
      houseDebug.log('residency', 'lease_renewed', { resident_id: residentId, model: modelKey, lease_id: existing.id, ttl_ms: ttlMs });
      return Object.freeze({ granted: true, renewed: true, lease: this.#publicLease(existing) });
    }

    if (this.resourceMode !== 'normal') {
      houseDebug.log('residency', 'lease_denied_resource_pressure', {
        resident_id: residentId, model: modelKey, resource_mode: this.resourceMode,
      });
      return Object.freeze({
        granted: false,
        renewed: false,
        reason: `resource_pressure_${this.resourceMode}`,
        resource_mode: this.resourceMode,
        active_models: [...new Set([...this.active.values()].map(item => item.modelKey))],
      });
    }

    if (this.leases.size >= this.maxWarmLeases) {
      return Object.freeze({
        granted: false,
        renewed: false,
        reason: 'warm_lease_capacity_reached',
        active_models: [...new Set([...this.active.values()].map(item => item.modelKey))],
      });
    }

    const lease = {
      id: randomUUID(),
      modelKey,
      residentId,
      reason: reason.trim(),
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      expectedReturnMs: expected,
    };
    this.leases.set(lease.id, lease);
    houseDebug.log('residency', 'lease_granted', { resident_id: residentId, model: modelKey, lease_id: lease.id, ttl_ms: ttlMs });
    return Object.freeze({ granted: true, renewed: false, lease: this.#publicLease(lease) });
  }

  releaseLease(leaseId, residentId) {
    const lease = this.leases.get(leaseId);
    if (!lease || (residentId && lease.residentId !== residentId)) return false;
    this.leases.delete(leaseId);
    return true;
  }

  getKeepAlive(modelKey) {
    this.#prune();
    const lease = [...this.leases.values()].find(item => item.modelKey === modelKey);
    if (lease) return `${Math.max(1, Math.ceil(Math.max(0, lease.expiresAt - Date.now()) / 1000))}s`;

    const held = [...this.residentHolds.values()].some(item => item.model === modelKey);
    if (held) {
      if (this.resourceMode === 'constrained') return this.defaultKeepAlive;
      if (this.resourceMode === 'critical') return '0';
      // Unknown telemetry blocks new temporary residency but does not evict
      // resident-preferred models without evidence of actual pressure.
      return '-1';
    }

    const active = [...this.active.values()].some(item => item.modelKey === modelKey);
    if (active) return this.defaultKeepAlive;
    return '0';
  }

  getStatus() {
    this.#prune();
    return Object.freeze({
      policy: Object.freeze({
        max_warm_leases: this.maxWarmLeases,
        default_lease_ms: this.defaultLeaseMs,
        max_lease_ms: this.maxLeaseMs,
        default_keep_alive: this.defaultKeepAlive,
        resource_mode: this.resourceMode,
      }),
      active: Object.freeze([...this.active.entries()].map(([requestId, item]) => Object.freeze({
        request_id: requestId, model: item.modelKey, started_at: new Date(item.startedAt).toISOString(),
      }))),
      resident_holds: Object.freeze(this.getResidentHolds()),
      leases: Object.freeze([...this.leases.values()].map(lease => this.#publicLease(lease))),
    });
  }

  #prune() {
    const now = Date.now();
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt <= now) this.leases.delete(id);
    }
  }

  #publicLease(lease) {
    return Object.freeze({
      id: lease.id,
      model: lease.modelKey,
      resident_id: lease.residentId,
      reason: lease.reason,
      created_at: new Date(lease.createdAt).toISOString(),
      expires_at: new Date(lease.expiresAt).toISOString(),
      remaining_ms: Math.max(0, lease.expiresAt - Date.now()),
      expected_return_ms: lease.expectedReturnMs,
    });
  }

  #required(value, label) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`Residency ${label} must be a non-empty string`);
  }
}
