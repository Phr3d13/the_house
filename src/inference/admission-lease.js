const admissionLeases = new WeakSet();

/**
 * One-shot transfer of an already-acquired House inference permit.
 * The coordinator retains an idempotent fallback release for non-broker
 * adapters; the broker may claim and release the same permit early.
 */
export class HouseInferenceAdmissionLease {
  #release;
  #claimed = false;
  #released = false;

  constructor(release) {
    if (typeof release !== 'function') throw new TypeError('Inference admission lease requires a release function');
    this.#release = release;
    admissionLeases.add(this);
    Object.freeze(this);
  }

  claim() {
    if (!admissionLeases.has(this)) throw new TypeError('Invalid House inference admission lease');
    if (this.#claimed) throw new Error('House inference admission lease has already been claimed');
    if (this.#released) throw new Error('House inference admission lease has already been released');
    this.#claimed = true;
    return () => this.release();
  }

  release() {
    if (!admissionLeases.has(this)) throw new TypeError('Invalid House inference admission lease');
    if (this.#released) return false;
    this.#released = true;
    this.#release();
    return true;
  }

  getSnapshot() {
    return Object.freeze({ claimed: this.#claimed, released: this.#released });
  }
}

export function assertHouseInferenceAdmissionLease(lease) {
  if (!lease || !admissionLeases.has(lease)) {
    throw new TypeError('Expected a House-owned inference admission lease');
  }
  return lease;
}
