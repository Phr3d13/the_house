/** Durable, globally ordered House event distribution with isolated observers. */
const EVENT_BATCH_MAX_EVENTS = 64;
const EVENT_BATCH_MAX_BYTES = 2 * 1024 * 1024;
const EVENT_BATCH_DELAY_MS = 8;

const HOUSE_SOCIAL_EVENT_TYPES = new Set([
  'social.contact_request.created',
  'social.contact_request.accepted',
  'social.contact_request.declined',
  'social.contact_request.withdrawn',
  'social.contact_request.expired',
  'social.message_request.expired',
  'social.contact.removed',
  'social.actor.blocked',
  'social.actor.unblocked',
  'social.message_request.created',
  'social.message_request.accepted',
  'social.message_request.declined',
  'social.message_request.withdrawn',
  'social.direct_message.created',
  'social.direct_message.queued',
  'social.direct_message.delivery_status_changed',
]);

export class HouseEventBus {
  #subscribers = new Set();
  #pending = [];
  #pendingBytes = 0;
  #flushTimer = null;
  #flushPromise = null;

  constructor({ storage = null } = {}) {
    this.storage = storage;
    this.persistsAssistantStreamDeltas = Boolean(
      storage && typeof storage.appendHouseEventsBatch === 'function',
    );
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('House event subscriber must be a function');
    this.#subscribers.add(listener);
    let active = true;
    return () => { if (active) { active = false; this.#subscribers.delete(listener); } };
  }

  async publish(event) {
    const social = event?.scope === 'social';
    if (social) {
      const actor = event.data?.actor;
      const target = event.data?.target;
      if (event.schema_version !== 1 || typeof event.event_id !== 'string' ||
          !HOUSE_SOCIAL_EVENT_TYPES.has(event.type) || event.turn_id !== null ||
          event.resident_id !== null || event.source?.kind !== 'house' ||
          !actor || !['user', 'resident'].includes(actor.kind) || typeof actor.id !== 'string' ||
          !target || !['user', 'resident'].includes(target.kind) || typeof target.id !== 'string') {
        throw new TypeError('House event bus accepts only normalized House Social domain events');
      }
    } else if (!event || typeof event !== 'object' || event.schema_version !== 1 ||
        typeof event.event_id !== 'string' || typeof event.type !== 'string' ||
        !(typeof event.turn_id === 'string' ||
          (event.type === 'resident.lifecycle.changed' && event.turn_id === null)) ||
        typeof event.resident_id !== 'string') {
      throw new TypeError('House event bus accepts only normalized House runtime events');
    }

    let serialized;
    try { serialized = JSON.stringify(event); }
    catch (error) { throw new TypeError('House events must be JSON serializable', { cause: error }); }
    if (typeof serialized !== 'string') throw new TypeError('House events must be JSON serializable');
    const bytes = Buffer.byteLength(serialized, 'utf8');

    // A flush owns the active batch while subscribers are notified. Do not let
    // another burst accumulate behind it without limit: wait for capacity, then
    // retry admission. One individually oversized event is still allowed as a
    // singleton batch so large legitimate domain events remain supported.
    if (this.#flushPromise &&
        (this.#pending.length >= EVENT_BATCH_MAX_EVENTS ||
         (this.#pending.length > 0 && this.#pendingBytes + bytes > EVENT_BATCH_MAX_BYTES))) {
      await this.#flushPromise.catch(() => {});
      return this.publish(event);
    }

    const result = new Promise((resolve, reject) => {
      this.#pending.push({ event, social, bytes, resolve, reject });
      this.#pendingBytes += bytes;
    });

    const immediateStreamDelta = event.type === 'assistant.content.delta' &&
      !this.#flushPromise && this.#pending.length === 1;
    if (this.#pending.length >= EVENT_BATCH_MAX_EVENTS ||
        this.#pendingBytes >= EVENT_BATCH_MAX_BYTES ||
        immediateStreamDelta) {
      // The native runtime awaits each content reporter call. Commit the first
      // delta immediately when no other work is queued, avoiding a fixed
      // per-chunk delay for a single resident. Concurrent publishers can still
      // join the active flush or its short follow-up batch.
      void this.#flush();
    } else {
      this.#scheduleFlush(EVENT_BATCH_DELAY_MS);
    }
    return result;
  }

  #scheduleFlush(delayMs) {
    if (this.#flushTimer || this.#pending.length === 0) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      void this.#flush();
    }, delayMs);
  }

  async #flush() {
    if (this.#flushPromise) return this.#flushPromise;
    if (this.#pending.length === 0) return;
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = null;

    const batch = this.#pending.splice(0, EVENT_BATCH_MAX_EVENTS);
    const batchBytes = batch.reduce((sum, item) => sum + item.bytes, 0);
    this.#pendingBytes = Math.max(0, this.#pendingBytes - batchBytes);

    const operation = (async () => {
      let persistenceResults;
      try {
        if (this.storage && typeof this.storage.appendHouseEventsBatch === 'function') {
          persistenceResults = this.storage.appendHouseEventsBatch(batch.map(item => item.event));
        } else if (this.storage) {
          persistenceResults = batch.map(item => ({
            persisted: true,
            stream_cursor: item.social
              ? this.storage.appendHouseSocialEvent(item.event)
              : this.storage.appendHouseRuntimeEvent(item.event),
          }));
        } else {
          persistenceResults = batch.map(() => ({ persisted: true, stream_cursor: null }));
        }
        if (!Array.isArray(persistenceResults) || persistenceResults.length !== batch.length) {
          throw new Error('House storage returned an invalid event batch result');
        }
      } catch (error) {
        for (const item of batch) item.reject(error);
        return;
      }

      // Persistence commits before fanout. Delivery remains ordered by the
      // globally assigned cursor, and a failed write never reaches subscribers.
      for (let index = 0; index < batch.length; index += 1) {
        const item = batch[index];
        const persisted = persistenceResults[index];
        if (persisted?.persisted === false) {
          item.resolve({ delivered: 0, failed: 0, subscriber_count: 0 });
          continue;
        }
        const durable = Number.isSafeInteger(persisted?.stream_cursor)
          ? { ...item.event, stream_cursor: persisted.stream_cursor }
          : item.event;
        const subscribers = [...this.#subscribers];
        const results = await Promise.allSettled(subscribers.map(listener =>
          Promise.resolve().then(() => listener(durable))));
        item.resolve({
          delivered: results.filter(result => result.status === 'fulfilled').length,
          failed: results.filter(result => result.status === 'rejected').length,
          subscriber_count: subscribers.length,
          ...(Number.isSafeInteger(durable.stream_cursor)
            ? { stream_cursor: durable.stream_cursor } : {}),
        });
      }
    })();

    this.#flushPromise = operation;
    try {
      await operation;
    } finally {
      if (this.#flushPromise === operation) this.#flushPromise = null;
      if (this.#pending.length) this.#scheduleFlush(
        this.#pending.length >= EVENT_BATCH_MAX_EVENTS ? 0 : EVENT_BATCH_DELAY_MS,
      );
    }
  }

  /** Drain all buffered durable events before House closes SQLite. */
  async flush() {
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = null;
    while (this.#flushPromise || this.#pending.length) {
      if (this.#flushPromise) await this.#flushPromise;
      else await this.#flush();
    }
    return true;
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
