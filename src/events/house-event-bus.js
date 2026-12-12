/**
 * In-process House event distribution.
 *
 * This is a server-owned boundary between runtime adapters and future client
 * transports. Subscribers receive normalized House events, never provider
 * protocol objects. A slow or failing observer cannot fail a resident turn.
 */
export class HouseEventBus {
  #subscribers = new Set();

  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('House event subscriber must be a function');
    }
    this.#subscribers.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#subscribers.delete(listener);
    };
  }

  async publish(event) {
    if (!event || typeof event !== 'object' ||
        event.schema_version !== 1 ||
        typeof event.event_id !== 'string' ||
        typeof event.type !== 'string' ||
        !(typeof event.turn_id === 'string' ||
          (event.type === 'resident.lifecycle.changed' && event.turn_id === null)) ||
        typeof event.resident_id !== 'string') {
      throw new TypeError('House event bus accepts only normalized House runtime events');
    }

    const subscribers = [...this.#subscribers];
    const results = await Promise.allSettled(
      subscribers.map(listener => Promise.resolve().then(() => listener(event)))
    );
    return {
      delivered: results.filter(result => result.status === 'fulfilled').length,
      failed: results.filter(result => result.status === 'rejected').length,
      subscriber_count: subscribers.length,
    };
  }

  get subscriberCount() {
    return this.#subscribers.size;
  }

  clear() {
    this.#subscribers.clear();
  }
}
