/**
 * Provider-neutral execution lease for one House turn.
 *
 * The House coordinator creates and owns the lease. Runtime adapters receive
 * only its frozen execution context: an abort signal and the two operations
 * needed to coordinate the dispatch boundary. Provider cancellation remains
 * a separate adapter responsibility once dispatch has occurred.
 */
export class HouseTurnExecutionLease {
  constructor({ turnId, residentId, traceId = turnId, inferenceLane = 'standard' } = {}) {
    if (typeof turnId !== 'string' || !turnId ||
        typeof residentId !== 'string' || !residentId) {
      throw new TypeError('HouseTurnExecutionLease requires turnId and residentId');
    }

    if (typeof traceId !== 'string' || !traceId) throw new TypeError('HouseTurnExecutionLease requires traceId');
    this.turnId = turnId;
    this.residentId = residentId;
    this.traceId = traceId;
    this.inferenceLane = inferenceLane;
    this.controller = new AbortController();
    this.phase = 'queued';
    this.dispatchedAt = null;
    this.createdAt = new Date().toISOString();

    this.context = Object.freeze({
      signal: this.controller.signal,
      turnId,
      residentId,
      traceId,
      inferenceLane,
      inferenceAdmitted: true,
      markDispatched: () => this.markDispatched(),
      cancelBeforeDispatch: reason => this.cancelBeforeDispatch(reason),
      getSnapshot: () => this.getSnapshot(),
    });
  }

  get signal() {
    return this.controller.signal;
  }

  markAdmitted() {
    if (this.signal.aborted) {
      throw this.signal.reason || new Error('Turn cancelled before runtime admission');
    }
    if (this.phase !== 'queued') {
      throw new Error(`Cannot admit House turn lease from phase ${this.phase}`);
    }
    this.phase = 'admitted';
  }

  markDispatched() {
    if (this.signal.aborted) {
      throw this.signal.reason || new Error('Turn cancelled before runtime dispatch');
    }
    if (this.phase !== 'admitted') {
      throw new Error(`Cannot dispatch House turn lease from phase ${this.phase}`);
    }
    this.phase = 'dispatched';
    this.dispatchedAt = new Date().toISOString();
    return this.getSnapshot();
  }

  cancelBeforeDispatch(reason = 'Turn cancelled by House owner before runtime dispatch') {
    if (this.phase === 'dispatched' || this.phase === 'settled') return false;
    if (!this.signal.aborted) {
      const error = reason instanceof Error ? reason : new Error(String(reason));
      if (error.houseRuntimeDeadlineExceeded !== true) error.houseRuntimeCancelled = true;
      this.controller.abort(error);
    }
    return true;
  }

  markSettled() {
    this.phase = 'settled';
  }

  getSnapshot() {
    return Object.freeze({
      turn_id: this.turnId,
      resident_id: this.residentId,
      trace_id: this.traceId,
      phase: this.phase,
      aborted: this.signal.aborted,
      dispatched_at: this.dispatchedAt,
      created_at: this.createdAt,
    });
  }
}
