/**
 * House-owned turn admission and serialization.
 *
 * This coordinator is the sole owner of per-resident FIFO admission and
 * global inference permits for House API turns. Runtime adapters receive an
 * already-admitted execution context and must not enqueue or acquire again.
 */
export class HouseTurnCoordinator {
  constructor({ inferenceScheduler } = {}) {
    if (!inferenceScheduler || typeof inferenceScheduler.acquire !== 'function') {
      throw new TypeError('HouseTurnCoordinator requires the House inference scheduler');
    }
    this.inferenceScheduler = inferenceScheduler;
    this.residentTails = new Map();
    this.requests = new Map();
    this.activeByResident = new Map();
    this.idleWaiters = new Map();
    this.closed = false;
  }

  async runTurn({ turnId, residentId }, operation) {
    if (this.closed) throw new Error('House turn coordinator is closed');
    if (typeof turnId !== 'string' || !turnId ||
        typeof residentId !== 'string' || !residentId ||
        typeof operation !== 'function') {
      throw new TypeError('runTurn requires turnId, residentId, and an operation');
    }
    if (this.requests.has(turnId)) throw new Error(`Duplicate House turn request ID: ${turnId}`);

    const controller = new AbortController();
    const request = {
      turnId,
      residentId,
      controller,
      signal: controller.signal,
      phase: 'resident_queue',
      admitted: false,
      runtimeDispatched: false,
    };
    this.requests.set(turnId, request);

    const previous = this.residentTails.get(residentId) || Promise.resolve();
    let releaseResident;
    const residentGate = new Promise(resolve => { releaseResident = resolve; });
    const tail = previous.then(() => residentGate);
    this.residentTails.set(residentId, tail);

    let releaseInference = null;
    try {
      await this.#waitForPrevious(previous, controller.signal);
      if (this.closed) throw new Error('House turn coordinator is shutting down');
      request.phase = 'inference_queue';
      releaseInference = await this.inferenceScheduler.acquire({ signal: controller.signal });
      if (this.closed) throw new Error('House turn coordinator is shutting down');

      request.phase = 'active';
      request.admitted = true;
      this.activeByResident.set(residentId, turnId);
      return await operation({
        signal: controller.signal,
        turnId,
        residentId,
        inferenceAdmitted: true,
        markDispatched: () => {
          if (controller.signal.aborted) {
            throw controller.signal.reason || new Error('Turn cancelled before runtime dispatch');
          }
          request.runtimeDispatched = true;
        },
        cancelBeforeDispatch: () => this.cancelBeforeDispatch(turnId),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        const cancelled = new Error('Turn cancelled before runtime dispatch');
        cancelled.houseRuntimeCancelled = true;
        cancelled.cause = error;
        throw cancelled;
      }
      throw error;
    } finally {
      releaseInference?.();
      releaseResident();
      if (tail) {
        // A cancelled queued entry must remain in the resident's FIFO chain
        // until its predecessor settles; deleting it immediately would let a
        // later request overtake the still-running predecessor.
        void tail.then(() => {
          if (this.residentTails.get(residentId) === tail) this.residentTails.delete(residentId);
        });
      }
      if (this.requests.get(turnId) === request) this.requests.delete(turnId);
      if (this.activeByResident.get(residentId) === turnId) {
        this.activeByResident.delete(residentId);
      }
      this.#notifyIdle(residentId);
    }
  }

  #waitForPrevious(previous, signal) {
    if (signal.aborted) return Promise.reject(signal.reason || new Error('Turn cancelled'));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.reason || new Error('Turn cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      previous.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  cancelQueuedTurn(turnId, reason = 'Turn cancelled by House owner before runtime dispatch') {
    const request = this.requests.get(turnId);
    if (!request || request.runtimeDispatched) return false;
    if (!request.signal.aborted) {
      const error = new Error(reason);
      error.houseRuntimeCancelled = true;
      request.controller.abort(error);
    }
    return true;
  }

  cancelBeforeDispatch(turnId, reason = 'Turn cancelled by House owner before runtime dispatch') {
    const request = this.requests.get(turnId);
    if (!request || request.runtimeDispatched) return false;
    if (!request.signal.aborted) {
      const error = new Error(reason);
      error.houseRuntimeCancelled = true;
      request.controller.abort(error);
    }
    return true;
  }

  cancelQueuedForResident(residentId, reason = 'Resident deactivated before runtime dispatch') {
    let cancelled = 0;
    for (const request of this.requests.values()) {
      if (request.residentId !== residentId || request.runtimeDispatched) continue;
      if (!request.signal.aborted) {
        const error = new Error(reason);
        error.houseRuntimeCancelled = true;
        request.controller.abort(error);
      }
      cancelled += 1;
    }
    return cancelled;
  }

  isTurnActive(turnId) {
    const request = this.requests.get(turnId);
    return Boolean(request && request.admitted && request.phase === 'active');
  }

  getResidentStats(residentId) {
    const requests = [...this.requests.values()].filter(request => request.residentId === residentId);
    return {
      active: requests.filter(request => request.admitted).length,
      queued: requests.filter(request => !request.admitted).length,
      turn_ids: requests.map(request => request.turnId),
    };
  }

  waitForResidentIdle(residentId) {
    if (!this.getResidentStats(residentId).active && !this.getResidentStats(residentId).queued) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const waiters = this.idleWaiters.get(residentId) || new Set();
      waiters.add(resolve);
      this.idleWaiters.set(residentId, waiters);
    });
  }

  #notifyIdle(residentId) {
    const stats = this.getResidentStats(residentId);
    if (stats.active || stats.queued) return;
    const waiters = this.idleWaiters.get(residentId);
    if (!waiters) return;
    this.idleWaiters.delete(residentId);
    for (const resolve of waiters) resolve();
  }

  close(reason = new Error('House turn coordinator is shutting down')) {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.requests.values()) {
      if (!request.runtimeDispatched && !request.signal.aborted) request.controller.abort(reason);
    }
  }

  getStats() {
    return {
      closed: this.closed,
      active: this.activeByResident.size,
      queued: [...this.requests.values()].filter(request => !request.admitted).length,
      residents: new Set([...this.requests.values()].map(request => request.residentId)).size,
    };
  }
}
