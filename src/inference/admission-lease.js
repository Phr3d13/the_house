const admissionLeases = new WeakSet();

/**
 * One-shot transfer of an already-acquired House inference permit.
 * The coordinator retains an idempotent fallback release for non-broker
 * adapters; the broker may claim and release the same permit early.
 */
export class HouseInferenceAdmissionLease {
  constructor(release) {
    if (typeof release !== 'function') throw new TypeError('Inference admission lease requires a release function');
    this._release = release;
    this._claimed = false;
    this._released = false;
    admissionLeases.add(this);
    Object.seal(this);
  }

  claim() {
    if (!admissionLeases.has(this)) throw new TypeError('Invalid House inference admission lease');
    if (this._claimed) throw new Error('House inference admission lease has already been claimed');
    if (this._released) throw new Error('House inference admission lease has already been released');
    this._claimed = true;
    return () => this.release();
  }

  release() {
    if (!admissionLeases.has(this)) throw new TypeError('Invalid House inference admission lease');
    if (this._released) return false;
    this._released = true;
    this._release();
    return true;
  }

  getSnapshot() {
    return Object.freeze({ claimed: this._claimed, released: this._released });
  }
}

export function assertHouseInferenceAdmissionLease(lease) {
  if (!lease || !admissionLeases.has(lease)) {
    throw new TypeError('Expected a House-owned inference admission lease');
  }
  return lease;
}
