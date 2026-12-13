/**
 * House-owned inference admission scheduler.
 *
 * Coordinates access to local inference resources without depending on Letta
 * or any particular provider. It schedules whole inference operations; it
 * does not attempt token-level preemption. Queued requests use purpose lanes,
 * stable FIFO ordering, and bounded aging so low-priority work cannot starve.
 */

export const INFERENCE_LANE_PRIORITIES = Object.freeze({
  safety: 100,
  interactive: 90,
  recovery: 80,
  work_run: 70,
  evidence: 65,
  autonomy: 50,
  standard: 50,
  background: 30,
  dreaming: 10,
});

export function normalizeInferenceLane(lane = 'standard') {
  if (typeof lane !== 'string' ||
      !Object.hasOwn(INFERENCE_LANE_PRIORITIES, lane)) {
    throw new TypeError(
      'Inference lane must be one of: ' + Object.keys(INFERENCE_LANE_PRIORITIES).join(', '),
    );
  }
  return lane;
}

const AGING_PRIORITY_STEP = 10;
// Keep the emergency lane reserved; other work can age up to the next point below it.
const MAX_AGED_PRIORITY = INFERENCE_LANE_PRIORITIES.safety - 1;

export class InferenceScheduler {
  constructor(options = {}) {
    const maxConcurrent = options.maxConcurrent ?? 1;
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new TypeError('maxConcurrent must be a positive safe integer');
    }
    const agingIntervalMs = options.agingIntervalMs ?? 5000;
    if (!Number.isSafeInteger(agingIntervalMs) || agingIntervalMs < 1) {
      throw new TypeError('agingIntervalMs must be a positive safe integer');
    }
    const now = options.now || Date.now;
    if (typeof now !== 'function') {
      throw new TypeError('Inference scheduler now must be a function');
    }
    const initialTime = now();
    if (!Number.isFinite(initialTime)) {
      throw new TypeError('Inference scheduler clock must return a finite timestamp');
    }

    this.maxConcurrent = maxConcurrent;
    this.agingIntervalMs = agingIntervalMs;
    this.now = now;
    this.active = 0;
    this.queue = [];
    this.nextTicket = 1;
    this.closed = false;
  }

  #effectivePriority(entry, now) {
    // Safety remains an absolute reservation. Aging applies only to ordinary
    // work and can never make a routine request tie or outrank this lane.
    if (entry.lane === 'safety') return INFERENCE_LANE_PRIORITIES.safety;
    const waitedMs = Math.max(0, now - entry.enqueuedAt);
    const agingSteps = Math.floor(waitedMs / this.agingIntervalMs);
    return Math.min(
      MAX_AGED_PRIORITY,
      INFERENCE_LANE_PRIORITIES[entry.lane] + agingSteps * AGING_PRIORITY_STEP,
    );
  }

  #sortQueue() {
    const now = this.now();
    this.queue.sort((left, right) =>
      this.#effectivePriority(right, now) - this.#effectivePriority(left, now) ||
      left.enqueuedAt - right.enqueuedAt ||
      left.ticket - right.ticket
    );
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
    const lane = normalizeInferenceLane(options.lane);
    if (this.closed) {
      return Promise.reject(new Error('Inference scheduler is closed'));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Inference request cancelled while queued'));
    }

    const enqueuedAt = this.now();
    if (!Number.isFinite(enqueuedAt)) {
      return Promise.reject(new TypeError('Inference scheduler clock must return a finite timestamp'));
    }

    return new Promise((resolve, reject) => {
      const entry = {
        ticket: this.nextTicket++,
        lane,
        enqueuedAt,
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
    this.#sortQueue();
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
