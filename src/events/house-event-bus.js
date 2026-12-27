/** Durable, globally ordered House event distribution with isolated observers. */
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
  constructor({ storage = null } = {}) { this.storage = storage; }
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
    } else {
      const roomConversationInvitation = event?.type === 'room.conversation_invitation.created' &&
        event.scope === 'runtime' && event.turn_id === null &&
        event.source?.kind === 'house' &&
        event.data?.target?.kind === 'resident' &&
        event.data.target.id === event.resident_id &&
        typeof event.data?.invitation_id === 'string' &&
        typeof event.data?.conversation_id === 'string' &&
        typeof event.data?.room_id === 'string' &&
        ['user', 'resident'].includes(event.data?.actor?.kind) &&
        typeof event.data.actor.id === 'string';
      const roomMembershipInvitation = event?.type === 'room.membership_invitation.created' &&
        event.scope === 'runtime' && event.turn_id === null &&
        event.source?.kind === 'house' &&
        event.data?.target?.kind === 'resident' &&
        event.data.target.id === event.resident_id &&
        typeof event.data?.invitation_id === 'string' &&
        typeof event.data?.room_id === 'string' &&
        event.data?.actor?.kind === 'user' &&
        typeof event.data.actor.id === 'string';
      if (!event || typeof event !== 'object' || event.schema_version !== 1 ||
          typeof event.event_id !== 'string' || typeof event.type !== 'string' ||
          !(typeof event.turn_id === 'string' ||
            (event.type === 'resident.lifecycle.changed' && event.turn_id === null) ||
            (event.type === 'room.conversation_invitation.created' && roomConversationInvitation) ||
            (event.type === 'room.membership_invitation.created' && roomMembershipInvitation)) ||
          typeof event.resident_id !== 'string') {
        throw new TypeError('House event bus accepts only normalized House runtime events');
      }
    }
    // Fail closed: never fan out an event that cannot be replayed later.
    const durable = this.storage
      ? {
          ...event,
          stream_cursor: social
            ? this.storage.appendHouseSocialEvent(event)
            : this.storage.appendHouseRuntimeEvent(event),
        }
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
