/**
 * House-owned runtime event envelope.
 *
 * Adapters may report progress through this boundary, but may not expose
 * provider protocol objects or private reasoning/tool payloads.
 */

export const HOUSE_RUNTIME_EVENT_SCHEMA_VERSION = 1;

const ALLOWED_EVENT_TYPES = new Set([
  'turn.started',
  'turn.progress',
  'assistant.content.delta',
  'tool.call.status',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'turn.uncertain',
]);

export function createRuntimeEventEmitter({
  turnId,
  residentId,
  conversationId,
  userMessageId,
  adapterId,
  sink,
  sourceKind = 'runtime_adapter',
  now = () => new Date(),
} = {}) {
  if (typeof turnId !== 'string' || !turnId.trim()) {
    throw new TypeError('Runtime events require a House turn ID');
  }
  if (typeof residentId !== 'string' || !residentId.trim()) {
    throw new TypeError('Runtime events require a House resident ID');
  }
  if (typeof adapterId !== 'string' || !adapterId.trim()) {
    throw new TypeError('Runtime events require an adapter ID');
  }
  if (!['house', 'runtime_adapter'].includes(sourceKind)) {
    throw new TypeError('Runtime event source kind must be house or runtime_adapter');
  }
  if (sink !== undefined && typeof sink !== 'function') {
    throw new TypeError('Runtime event sink must be a function');
  }

  let sequence = 0;
  // Runtime adapters may report events from concurrent callbacks. Serialize
  // sink delivery so durable stream checkpoints and SSE observers always see
  // the same per-turn sequence order.
  let sinkQueue = Promise.resolve();
  return async (type, data = {}, options = {}) => {
    if (!ALLOWED_EVENT_TYPES.has(type)) {
      throw new TypeError(`Unsupported House runtime event type: ${type}`);
    }
    const eventSourceKind = options.sourceKind || sourceKind;
    if (!['house', 'runtime_adapter'].includes(eventSourceKind)) {
      throw new TypeError('Runtime event source kind must be house or runtime_adapter');
    }
    const event = Object.freeze({
      schema_version: HOUSE_RUNTIME_EVENT_SCHEMA_VERSION,
      event_id: `${turnId}:${++sequence}`,
      turn_id: turnId,
      resident_id: residentId,
      ...(typeof conversationId === 'string' && conversationId.trim()
        ? { conversation_id: conversationId } : {}),
      ...(typeof userMessageId === 'string' && userMessageId.trim()
        ? { user_message_id: userMessageId } : {}),
      sequence,
      type,
      occurred_at: now().toISOString(),
      source: { kind: eventSourceKind, adapter_id: adapterId },
      data: Object.freeze({ ...data }),
    });
    if (sink) {
      const delivery = sinkQueue.then(() => sink(event));
      sinkQueue = delivery.catch(() => {});
      await delivery;
    }
    return event;
  };
}
