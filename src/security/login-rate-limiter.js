/**
 * Small in-memory failed-login limiter for the owner credential exchange.
 * Successful authentication clears the address bucket. State is intentionally
 * process-local because owner browser sessions are also process-local.
 */
export class LoginRateLimiter {
  constructor({ maxFailures = 10, windowMs = 15 * 60 * 1000, maxEntries = 10_000, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxFailures) || maxFailures < 1) throw new TypeError('maxFailures must be a positive safe integer');
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new TypeError('windowMs must be a positive safe integer');
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError('maxEntries must be a positive safe integer');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.failures = new Map();
  }

  #prune(now) {
    for (const [key, entry] of this.failures) {
      if (now - entry.window_started_at >= this.windowMs) this.failures.delete(key);
    }
  }

  getStatus(address) {
    const key = typeof address === 'string' && address ? address : 'unknown';
    const now = this.now();
    this.#prune(now);
    const entry = this.failures.get(key);
    if (!entry) return Object.freeze({ allowed: true, retry_after_ms: 0 });
    const retryAfter = Math.max(0, entry.window_started_at + this.windowMs - now);
    return Object.freeze({
      allowed: entry.count < this.maxFailures || retryAfter === 0,
      retry_after_ms: entry.count >= this.maxFailures ? retryAfter : 0,
      failures: entry.count,
    });
  }

  recordFailure(address) {
    const key = typeof address === 'string' && address ? address : 'unknown';
    const now = this.now();
    this.#prune(now);
    let entry = this.failures.get(key);
    if (!entry || now - entry.window_started_at >= this.windowMs) {
      entry = { window_started_at: now, count: 0 };
    }
    entry.count += 1;
    this.failures.delete(key);
    this.failures.set(key, entry);
    while (this.failures.size > this.maxEntries) {
      this.failures.delete(this.failures.keys().next().value);
    }
    return this.getStatus(key);
  }

  reset(address) {
    const key = typeof address === 'string' && address ? address : 'unknown';
    return this.failures.delete(key);
  }
}
