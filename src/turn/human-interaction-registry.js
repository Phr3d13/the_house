/**
 * Expiring, authenticated human-attention leases for resident conversations.
 *
 * Leases are intentionally process-local: a House restart drops stale browser
 * presence immediately, while TTL expiry covers crashed tabs and disconnects.
 * Each tab/device owns a distinct lease, so releasing one does not release
 * another active human interaction.
 */
export class HumanInteractionRegistry {
  constructor({ now = () => Date.now(), ttlMs = 45_000, maxLeases = 10_000 } = {}) {
    if (typeof now !== 'function') throw new TypeError('HumanInteractionRegistry requires a clock function');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 10_000 || ttlMs > 5 * 60_000) {
      throw new TypeError('Human interaction TTL must be between 10000 and 300000 milliseconds');
    }
    if (!Number.isSafeInteger(maxLeases) || maxLeases < 1 || maxLeases > 100_000) {
      throw new TypeError('Human interaction maxLeases must be between 1 and 100000');
    }
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxLeases = maxLeases;
    this.leases = new Map();
  }

  #principalKey(principal) {
    if (!principal || !['owner', 'user'].includes(principal.kind)) {
      throw new TypeError('An authenticated owner or user principal is required');
    }
    if (principal.kind === 'owner') return 'owner:primary';
    if (typeof principal.subjectId !== 'string' || !principal.subjectId.trim()) {
      throw new TypeError('An authenticated user subject is required');
    }
    return 'user:' + principal.subjectId;
  }

  #purgeExpired(now = this.now()) {
    let removed = 0;
    for (const [id, lease] of this.leases) {
      if (lease.expires_at_ms <= now) {
        this.leases.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  renew({ lease_id: leaseId, resident_id: residentId, conversation_id: conversationId, principal } = {}) {
    const principalKey = this.#principalKey(principal);
    if (typeof leaseId !== 'string' || !/^[A-Za-z0-9._:-]{8,160}$/.test(leaseId)) {
      throw new TypeError('A valid human interaction lease ID is required');
    }
    if (typeof residentId !== 'string' || !residentId.trim() || residentId.length > 200) {
      throw new TypeError('A valid resident ID is required');
    }
    if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 200) {
      throw new TypeError('A valid conversation ID is required');
    }
    const now = this.now();
    this.#purgeExpired(now);
    const existing = this.leases.get(leaseId);
    if (existing && existing.principal_key !== principalKey) {
      throw new Error('Human interaction lease belongs to another principal');
    }
    if (existing && (existing.resident_id !== residentId || existing.conversation_id !== conversationId)) {
      throw new Error('Human interaction lease cannot change its resident or conversation');
    }
    if (!existing && this.leases.size >= this.maxLeases) {
      throw new Error('Human interaction lease capacity is temporarily full');
    }
    const lease = {
      lease_id: leaseId,
      resident_id: residentId,
      conversation_id: conversationId,
      principal_key: principalKey,
      renewed_at: new Date(now).toISOString(),
      expires_at_ms: now + this.ttlMs,
    };
    this.leases.set(leaseId, lease);
    return Object.freeze({
      lease_id: leaseId,
      resident_id: residentId,
      conversation_id: conversationId,
      renewed_at: lease.renewed_at,
      expires_at: new Date(lease.expires_at_ms).toISOString(),
      active_leases: this.getResidentLeaseCount(residentId),
      ttl_ms: this.ttlMs,
    });
  }

  release({ lease_id: leaseId, principal } = {}) {
    const principalKey = this.#principalKey(principal);
    if (typeof leaseId !== 'string' || !leaseId) {
      throw new TypeError('A human interaction lease ID is required');
    }
    this.#purgeExpired();
    const lease = this.leases.get(leaseId);
    if (!lease) return Object.freeze({ released: false, resident_id: null, active_leases: 0 });
    if (lease.principal_key !== principalKey) {
      throw new Error('Human interaction lease belongs to another principal');
    }
    this.leases.delete(leaseId);
    return Object.freeze({
      released: true,
      resident_id: lease.resident_id,
      active_leases: this.getResidentLeaseCount(lease.resident_id),
    });
  }

  hasActiveForResident(residentId) {
    if (typeof residentId !== 'string' || !residentId) return false;
    this.#purgeExpired();
    for (const lease of this.leases.values()) {
      if (lease.resident_id === residentId) return true;
    }
    return false;
  }

  getResidentLeaseCount(residentId) {
    this.#purgeExpired();
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.resident_id === residentId) count += 1;
    }
    return count;
  }

  getStats() {
    this.#purgeExpired();
    return Object.freeze({ active_leases: this.leases.size, ttl_ms: this.ttlMs });
  }
}
