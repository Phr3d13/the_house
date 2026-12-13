/** Durable, globally ordered House event distribution with isolated observers. */
export class HouseEventBus {
  #subscribers = new Set();
  constructor({ storage = null } = {}) { this.storage = storage; }
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('House event subscriber must be a function');
    this.#subscribers.add(listener);
    let active = true;
    return () => { if (active) { active = false; this.#subscribers.delete(listener); } };
  }
  async publish(event) {
    if (!event || typeof event !== 'object' || event.schema_version !== 1 ||
        typeof event.event_id !== 'string' || typeof event.type !== 'string' ||
        !(typeof event.turn_id === 'string' ||
          (event.type === 'resident.lifecycle.changed' && event.turn_id === null)) ||
        typeof event.resident_id !== 'string') {
      throw new TypeError('House event bus accepts only normalized House runtime events');
    }
    // Fail closed: never fan out an event that cannot be replayed later.
    const durable = this.storage
      ? { ...event, stream_cursor: this.storage.appendHouseRuntimeEvent(event) }
      : event;
    const subscribers = [...this.#subscribers];
    const results = await Promise.allSettled(subscribers.map(listener =>
      Promise.resolve().then(() => listener(durable))));
    return {
      delivered: results.filter(result => result.status === 'fulfilled').length,
      failed: results.filter(result => result.status === 'rejected').length,
      subscriber_count: subscribers.length,
      ...(Number.isSafeInteger(durable.stream_cursor) ? { stream_cursor: durable.stream_cursor } : {}),
    };
  }
  replayAfter(cursor, limit = 1000) {
    if (!this.storage) return { events: [], bounds: null, reset_required: false };
    const bounds = this.storage.getHouseRuntimeEventBounds();
    const reset_required = bounds.oldest_cursor !== null && cursor < bounds.oldest_cursor - 1;
    return { events: reset_required ? [] : this.storage.listHouseRuntimeEventsAfter(cursor, limit), bounds, reset_required };
  }
  get subscriberCount() { return this.#subscribers.size; }
  clear() { this.#subscribers.clear(); }
}
