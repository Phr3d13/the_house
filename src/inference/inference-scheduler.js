/**
 * House-owned inference admission scheduler.
 *
 * Coordinates access to local inference resources without depending on Letta
 * or any particular provider. It schedules whole inference operations; it
 * does not attempt token-level preemption.
 */
export class InferenceScheduler {
  constructor(options = {}) {
    const maxConcurrent = options.maxConcurrent ?? 1;
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new TypeError('maxConcurrent must be a positive safe integer');
    }

    this.maxConcurrent = maxConcurrent;
    this.active = 0;
    this.queue = [];
    this.nextTicket = 1;
    this.closed = false;
  }

  /**
   * Wait for an inference slot.
   *
   * Resolves with an idempotent release function. An AbortSignal only cancels
   * a request while it is queued; once admitted, the caller remains responsible
   * for stopping its runtime operation and releasing the slot in finally.
   */
  acquire(options = {}) {
    const { signal } = options;
    if (this.closed) {
      return Promise.reject(new Error('Inference scheduler is closed'));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Inference request cancelled while queued'));
    }

    return new Promise((resolve, reject) => {
      const entry = {
        ticket: this.nextTicket++,
        resolve,
        reject,
        signal,
        abortHandler: null,
        admitted: false,
      };

      if (signal) {
        entry.abortHandler = () => {
          if (entry.admitted) return;
          const index = this.queue.indexOf(entry);
          if (index === -1) return;
          this.queue.splice(index, 1);
          signal.removeEventListener('abort', entry.abortHandler);
          reject(signal.reason ?? new Error('Inference request cancelled while queued'));
          this.#dispatch();
        };
        signal.addEventListener('abort', entry.abortHandler, { once: true });
      }

      this.queue.push(entry);
      this.#dispatch();
    });
  }

  setMaxConcurrent(maxConcurrent) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16) {
      throw new TypeError('maxConcurrent must be an integer between 1 and 16');
    }
    this.maxConcurrent = maxConcurrent;
    this.#dispatch();
    return this.maxConcurrent;
  }

  async run(operation, options = {}) {
    if (typeof operation !== 'function') {
      throw new TypeError('Inference operation must be a function');
    }
    const release = await this.acquire(options);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  #dispatch() {
    while (!this.closed && this.active < this.maxConcurrent && this.queue.length > 0) {
      const entry = this.queue.shift();
      if (entry.signal?.aborted) {
        entry.signal.removeEventListener('abort', entry.abortHandler);
        entry.reject(entry.signal.reason ?? new Error('Inference request cancelled while queued'));
        continue;
      }

      entry.admitted = true;
      if (entry.signal && entry.abortHandler) {
        entry.signal.removeEventListener('abort', entry.abortHandler);
      }
      this.active += 1;

      let released = false;
      entry.resolve(() => {
        if (released) return;
        released = true;
        this.active -= 1;
        this.#dispatch();
      });
    }
  }

  /**
   * Reject queued requests during House shutdown. Active operations are not
   * interrupted; their owning runtime must cancel or drain them independently.
   */
  close(reason = new Error('Inference scheduler is shutting down')) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.queue.splice(0)) {
      if (entry.signal && entry.abortHandler) {
        entry.signal.removeEventListener('abort', entry.abortHandler);
      }
      entry.reject(reason);
    }
  }

  getStats() {
    return {
      maxConcurrent: this.maxConcurrent,
      active: this.active,
      queued: this.queue.length,
      closed: this.closed,
    };
  }
}
