/**
 * Browser-side controller for one tab's human-interaction lease.
 *
 * House aggregates leases across tabs/devices. This controller deliberately
 * owns only one tab's lease and serializes renew/release requests so a delayed
 * heartbeat cannot resurrect a lease after this tab has left the conversation.
 */
export class HumanInteractionLeaseController {
  constructor({
    request,
    heartbeatMs = 15_000,
    createLeaseId = () => `tab-${globalThis.crypto.randomUUID()}`,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = {}) {
    if (typeof request !== 'function') throw new TypeError('A lease request function is required');
    if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 1_000 || heartbeatMs > 60_000) {
      throw new TypeError('Human interaction heartbeat must be between 1000 and 60000 milliseconds');
    }
    if (typeof createLeaseId !== 'function') throw new TypeError('createLeaseId must be a function');
    this.request = request;
    this.heartbeatMs = heartbeatMs;
    this.createLeaseId = createLeaseId;
    this.clearIntervalFn = clearIntervalFn;
    this.target = null;
    this.engaged = false;
    this.pageActive = false;
    this.lease = null;
    this.disposed = false;
    this.queue = Promise.resolve();
    this.timer = setIntervalFn(() => { void this.refresh(); }, heartbeatMs);
  }

  setTarget({ residentId, conversationId } = {}) {
    this.target = typeof residentId === 'string' && residentId.trim() &&
      typeof conversationId === 'string' && conversationId.trim()
      ? { resident_id: residentId, conversation_id: conversationId }
      : null;
    return this.refresh();
  }

  setEngaged(engaged) {
    this.engaged = engaged === true;
    return this.refresh();
  }

  setPageActive(active) {
    this.pageActive = active === true;
    return this.refresh();
  }

  refresh() {
    if (this.disposed) return Promise.resolve();
    const operation = this.queue.then(() => this.#sync(), () => this.#sync());
    this.queue = operation.catch(() => {});
    return operation.catch(() => {});
  }

  async #sendRelease(lease) {
    try {
      await this.request({ action: 'release', lease_id: lease.lease_id });
    } catch {
      // TTL expiry is the fallback when the tab cannot deliver a release.
    }
  }

  async #sync() {
    const desired = this.engaged && this.pageActive && this.target
      ? { ...this.target } : null;
    if (this.lease && (!desired ||
        this.lease.resident_id !== desired.resident_id ||
        this.lease.conversation_id !== desired.conversation_id)) {
      const previous = this.lease;
      this.lease = null;
      await this.#sendRelease(previous);
    }
    if (!desired) return;

    if (!this.lease) {
      this.lease = {
        lease_id: this.createLeaseId(),
        resident_id: desired.resident_id,
        conversation_id: desired.conversation_id,
      };
    }
    const current = this.lease;
    try {
      await this.request({
        action: 'renew',
        lease_id: current.lease_id,
        resident_id: current.resident_id,
        conversation_id: current.conversation_id,
      });
    } catch {
      // Keep the lease identity. A later heartbeat can renew it; if the tab
      // disappeared, the server-side TTL releases it automatically.
    }

    const stillDesired = this.engaged && this.pageActive && this.target &&
      this.target.resident_id === current.resident_id &&
      this.target.conversation_id === current.conversation_id;
    if (!stillDesired && this.lease === current) {
      this.lease = null;
      await this.#sendRelease(current);
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.engaged = false;
    this.pageActive = false;
    this.clearIntervalFn(this.timer);
    const operation = this.queue.then(() => this.#sync(), () => this.#sync());
    this.queue = operation.catch(() => {});
    await operation.catch(() => {});
  }
}
