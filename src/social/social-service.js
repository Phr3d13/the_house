import { randomUUID } from 'node:crypto';

const ACTOR_KINDS = new Set(['user', 'resident']);
const PROFILE_VISIBILITIES = new Set(['private', 'local']);
const REQUEST_POLICIES = new Set(['open', 'contacts_only', 'closed']);
const REQUEST_STATUSES = new Set(['pending', 'accepted', 'declined', 'withdrawn', 'blocked', 'expired']);
const DEFAULT_REQUEST_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

function markNotExecuted(error) {
  if (error && typeof error === 'object') error.not_executed = true;
  return error;
}

function socialDeliveryStatus(status, dispatchState, error) {
  if (!status) return null;
  if (status === 'pending') return 'queued';
  if (status === 'running') {
    if (error) return 'uncertain';
    if (dispatchState === 'not_dispatched') return 'starting';
    if (dispatchState === 'unknown') return 'checking';
  }
  return ['running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(status)
    ? status : null;
}

function actorKey(actor) {
  return `${actor.kind}: ${actor.id}`;
}

function compareActors(left, right) {
  const kindOrder = left.kind.localeCompare(right.kind);
  return kindOrder || left.id.localeCompare(right.id);
}

function orderedPair(left, right) {
  return compareActors(left, right) <= 0
    ? { first: left, second: right }
    : { first: right, second: left };
}

function normalizeHandle(value) {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new TypeError('Profile handle must be text or null');
  const handle = value.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])$/.test(handle)) {
    throw new TypeError('Profile handle must be 2-32 characters, start and end with a letter or number, and contain only letters, numbers, dots, underscores, or hyphens');
  }
  return handle;
}

function optionalText(value, field, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new TypeError(`${field} must be text no longer than ${maxLength} characters`);
  }
  return value.trim();
}

/**
 * House-local social identity and consent records.
 *
 * This service operates on existing House user/resident IDs. Social direct
 * transcripts are independent of resident homes. HTTP callers bind the actor
 * to an authenticated user or trusted resident principal; owner inspection is
 * a distinct read-only path and never creates conversation membership.
 */
export class HouseSocialService {
  constructor(storage, options = {}) {
    if (!storage || typeof storage.getHouseUser !== 'function' ||
        typeof storage.getResident !== 'function') {
      throw new TypeError('HouseSocialService requires initialized House storage');
    }
    this.storage = storage;
    this.eventBus = options.eventBus || null;
    this.maxRequestsPerHour = options.maxRequestsPerHour ?? 20;
    this.requestExpiryMs = options.requestExpiryMs ?? DEFAULT_REQUEST_EXPIRY_MS;
    this.now = options.now ?? (() => new Date().toISOString());
    this.createId = options.createId ?? randomUUID;
    if (!Number.isSafeInteger(this.requestExpiryMs) ||
        this.requestExpiryMs < 1000 || this.requestExpiryMs > 365 * 24 * 60 * 60 * 1000) {
      throw new TypeError('requestExpiryMs must be between one second and 365 days');
    }
    if (!Number.isSafeInteger(this.maxRequestsPerHour) ||
        this.maxRequestsPerHour < 1 || this.maxRequestsPerHour > 1000) {
      throw new TypeError('maxRequestsPerHour must be an integer from 1 to 1000');
    }
  }

  #db() {
    if (!this.storage.db) throw new Error('House database is not available');
    return this.storage.db;
  }

  #transaction(operation) {
    const db = this.#db();
    const events = [];
    const recordEvent = event => {
      this.storage.appendHouseSocialEvent(event);
      this.#createNotificationForEvent(event);
      events.push(event);
    };
    try { db.exec('BEGIN IMMEDIATE'); }
    catch (error) { throw markNotExecuted(error); }
    try {
      const result = operation(recordEvent);
      db.exec('COMMIT');
      // Events are durable before live publication. Replay covers a process
      // exit between commit and notification; subscribers never see uncommitted state.
      for (const event of events) {
        if (!this.eventBus?.publish) continue;
        try {
          Promise.resolve(this.eventBus.publish(event)).catch(error => {
            console.warn('[House Social] Live event publication failed; durable replay remains available:', error?.message || error);
          });
        } catch (error) {
          console.warn('[House Social] Live event publication failed; durable replay remains available:', error?.message || error);
        }
      }
      return result;
    } catch (error) {
      let rollbackConfirmed = false;
      try { db.exec('ROLLBACK'); rollbackConfirmed = true; } catch { /* transaction may already be closed */ }
      if (rollbackConfirmed) markNotExecuted(error);
      else if (error && typeof error === 'object') error.effect_outcome_uncertain = true;
      throw error;
    }
  }

  #socialEvent(type, eventKey, actor, target, details = {}) {
    const conversationId = details.conversation_id || null;
    const { conversation_id: _conversationId, ...data } = details;
    return {
      schema_version: 1,
      scope: 'social',
      event_id: `social:${type}:${eventKey}`,
      turn_id: null,
      resident_id: null,
      ...(conversationId ? { conversation_id: conversationId } : {}),
      type,
      occurred_at: this.now(),
      source: { kind: 'house', adapter_id: 'house-social-service' },
      data: {
        actor: { kind: actor.kind, id: actor.id },
        target: { kind: target.kind, id: target.id },
        ...data,
      },
    };
  }

  #createNotificationForEvent(event) {
    const notificationTypes = {
      'social.contact_request.created': 'contact_request_received',
      'social.message_request.created': 'message_request_received',
      'social.contact_request.accepted': 'contact_request_accepted',
      'social.contact_request.declined': 'contact_request_declined',
      'social.message_request.accepted': 'message_request_accepted',
      'social.message_request.declined': 'message_request_declined',
      'social.direct_message.created': 'direct_message_received',
    };
    const notificationType = notificationTypes[event?.type];
    const actor = event?.data?.actor;
    const recipient = event?.data?.target;
    // Resident inbox review remains in the resident work stack. This durable
    // notification center is scoped to authenticated human-user accounts.
    if (!notificationType || recipient?.kind !== 'user' ||
        typeof recipient.id !== 'string' || !actor ||
        !ACTOR_KINDS.has(actor.kind) || typeof actor.id !== 'string' ||
        (actor.kind === recipient.kind && actor.id === recipient.id)) return;

    const user = this.storage.getHouseUser(recipient.id);
    if (!user || user.status !== 'active') return;
    if (this.isNotificationMuted(recipient, event)) return;

    this.#db().prepare(`
      INSERT OR IGNORE INTO house_social_notifications
        (id, recipient_user_id, event_id, notification_type,
         actor_kind, actor_id, actor_display_name, request_id, conversation_id, created_at)
      VALUES (:id, :recipient_user_id, :event_id, :notification_type,
         :actor_kind, :actor_id, :actor_display_name, :request_id, :conversation_id, :created_at)
    `).run({
      ':id': this.createId(),
      ':recipient_user_id': recipient.id,
      ':event_id': event.event_id,
      ':notification_type': notificationType,
      ':actor_kind': actor.kind,
      ':actor_id': actor.id,
      ':actor_display_name': this.#actorDisplayName(actor),
      ':request_id': typeof event.data.request_id === 'string' ? event.data.request_id : null,
      ':conversation_id': typeof event.conversation_id === 'string' ? event.conversation_id : null,
      ':created_at': event.occurred_at || this.now(),
    });
  }

  #normalizeActor(actor, { requireActive = true } = {}) {
    if (!actor || !ACTOR_KINDS.has(actor.kind) ||
        typeof actor.id !== 'string' || !actor.id.trim()) {
      throw new TypeError('A valid local House actor is required');
    }
    const normalized = { kind: actor.kind, id: actor.id.trim() };
    if (!requireActive) return normalized;

    if (normalized.kind === 'user') {
      const user = this.storage.getHouseUser(normalized.id);
      if (!user || user.status !== 'active') throw new Error('House social actor is unavailable');
      return normalized;
    }
    const resident = this.storage.getResident(normalized.id);
    if (!resident || (resident.status && resident.status !== 'active')) {
      throw new Error('House social actor is unavailable');
    }
    return normalized;
  }

  #normalizeMessageActor(actorInput) {
    const actor = this.#normalizeActor(actorInput);
    if (actor.kind === 'resident' &&
        this.storage.isResidentCapabilityEnabled?.(actor.id, 'house_social_messages') !== true) {
      throw new Error('House resident social messaging is not available');
    }
    return actor;
  }

  #messagePreferencesRow(actor) {
    return this.#db().prepare(`
      SELECT message_request_policy, datetime(created_at) AS created_at,
        datetime(updated_at) AS updated_at
      FROM house_social_message_preferences
      WHERE actor_kind = :kind AND actor_id = :id
    `).get({ ':kind': actor.kind, ':id': actor.id }) || null;
  }

  #messageRequestView(row, viewer) {
    if (!row) return null;
    const incoming = row.recipient_kind === viewer.kind && row.recipient_id === viewer.id;
    const other = incoming
      ? { kind: row.requester_kind, id: row.requester_id }
      : { kind: row.recipient_kind, id: row.recipient_id };
    return {
      id: row.id,
      requester_kind: row.requester_kind,
      requester_id: row.requester_id,
      recipient_kind: row.recipient_kind,
      recipient_id: row.recipient_id,
      other_actor: { kind: other.kind, id: other.id, display_name: this.#actorDisplayName(other) },
      message: row.message,
      status: row.status,
      conversation_id: row.conversation_id || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      decided_at: row.decided_at,
      expires_at: row.expires_at || null,
    };
  }

  #recordOwnerInspection(ownerId, action, conversationId = null, messageCount = 0) {
    if (ownerId !== 'house-owner') throw new Error('House owner access is required');
    this.#db().prepare(`
      INSERT INTO house_social_owner_inspections
        (id, owner_id, action, conversation_id, message_count, inspected_at)
      VALUES (:id, :owner_id, :action, :conversation_id, :message_count, :inspected_at)
    `).run({
      ':id': this.createId(),
      ':owner_id': ownerId,
      ':action': action,
      ':conversation_id': conversationId,
      ':message_count': messageCount,
      ':inspected_at': this.now(),
    });
  }

  #actorDisplayName(actor) {
    if (actor.kind === 'user') {
      return this.storage.getHouseUser(actor.id)?.display_name || 'House user';
    }
    const name = this.storage.getResident(actor.id)?.name || 'House resident';
    return this.storage.isResidentCapabilityEnabled?.(actor.id, 'house_doctor') === true
      ? `${name} · Doctor`
      : name;
  }

  #pairParams(left, right) {
    const pair = orderedPair(left, right);
    return {
      pair_first_kind: pair.first.kind,
      pair_first_id: pair.first.id,
      pair_second_kind: pair.second.kind,
      pair_second_id: pair.second.id,
    };
  }

  #findPairBlock(left, right) {
    return this.#db().prepare(`
      SELECT * FROM house_social_blocks
      WHERE (blocker_kind = :left_kind AND blocker_id = :left_id
         AND blocked_kind = :right_kind AND blocked_id = :right_id)
         OR
            (blocker_kind = :right_kind AND blocker_id = :right_id
         AND blocked_kind = :left_kind AND blocked_id = :left_id)
      LIMIT 1
    `).get({
      ':left_kind': left.kind, ':left_id': left.id,
      ':right_kind': right.kind, ':right_id': right.id,
    }) || null;
  }

  #findActiveRelationship(left, right) {
    const pair = this.#pairParams(left, right);
    return this.#db().prepare(`
      SELECT * FROM house_social_relationships
      WHERE pair_first_kind = :pair_first_kind
        AND pair_first_id = :pair_first_id
        AND pair_second_kind = :pair_second_kind
        AND pair_second_id = :pair_second_id
        AND status = 'active'
      LIMIT 1
    `).get({
      ':pair_first_kind': pair.pair_first_kind,
      ':pair_first_id': pair.pair_first_id,
      ':pair_second_kind': pair.pair_second_kind,
      ':pair_second_id': pair.pair_second_id,
    }) || null;
  }

  #findPendingRequest(left, right) {
    const pair = this.#pairParams(left, right);
    return this.#db().prepare(`
      SELECT * FROM house_social_contact_requests
      WHERE pair_first_kind = :pair_first_kind
        AND pair_first_id = :pair_first_id
        AND pair_second_kind = :pair_second_kind
        AND pair_second_id = :pair_second_id
        AND status = 'pending'
      LIMIT 1
    `).get({
      ':pair_first_kind': pair.pair_first_kind,
      ':pair_first_id': pair.pair_first_id,
      ':pair_second_kind': pair.pair_second_kind,
      ':pair_second_id': pair.pair_second_id,
    }) || null;
  }

  #profileRow(actor) {
    return this.#db().prepare(`
      SELECT actor_kind, actor_id, handle, bio, visibility, discoverable,
        datetime(created_at) AS created_at, datetime(updated_at) AS updated_at
      FROM house_social_profiles
      WHERE actor_kind = :kind AND actor_id = :id
    `).get({ ':kind': actor.kind, ':id': actor.id }) || null;
  }

  #preferencesRow(actor) {
    return this.#db().prepare(`
      SELECT request_policy, datetime(created_at) AS created_at,
        datetime(updated_at) AS updated_at
      FROM house_social_contact_preferences
      WHERE actor_kind = :kind AND actor_id = :id
    `).get({ ':kind': actor.kind, ':id': actor.id }) || null;
  }

  #profileView(actor, profile = this.#profileRow(actor)) {
    return {
      actor_kind: actor.kind,
      actor_id: actor.id,
      display_name: this.#actorDisplayName(actor),
      role_label: actor.kind === 'resident' &&
        this.storage.isResidentCapabilityEnabled?.(actor.id, 'house_doctor') === true
        ? 'Doctor' : null,
      ...(actor.kind === 'resident' &&
        this.storage.isResidentCapabilityEnabled?.(actor.id, 'house_doctor') === true ? {
          role_confidentiality: 'Direct Doctor-patient Social conversations are participant-only. The Doctor role grants no access to other residents private records.',
        } : {}),
      handle: profile?.handle ?? null,
      bio: profile?.bio ?? '',
      visibility: profile?.visibility ?? 'private',
      discoverable: Number(profile?.discoverable ?? 0) === 1,
      created_at: profile?.created_at ?? null,
      updated_at: profile?.updated_at ?? null,
    };
  }

  #recordAudit(actor, action, target, details = {}, requestId = null, relationshipId = null) {
    this.#db().prepare(`
      INSERT INTO house_social_audit_events
        (id, actor_kind, actor_id, action, target_kind, target_id,
         request_id, relationship_id, details, created_at)
      VALUES (:id, :actor_kind, :actor_id, :action, :target_kind, :target_id,
         :request_id, :relationship_id, :details, :created_at)
    `).run({
      ':id': this.createId(),
      ':actor_kind': actor.kind,
      ':actor_id': actor.id,
      ':action': action,
      ':target_kind': target?.kind || null,
      ':target_id': target?.id || null,
      ':request_id': requestId,
      ':relationship_id': relationshipId,
      ':details': JSON.stringify(details),
      ':created_at': this.now(),
    });
  }

  #requestView(row, viewer) {
    if (!row) return null;
    const incoming = row.recipient_kind === viewer.kind && row.recipient_id === viewer.id;
    const other = incoming
      ? { kind: row.requester_kind, id: row.requester_id }
      : { kind: row.recipient_kind, id: row.recipient_id };
    return {
      id: row.id,
      requester_kind: row.requester_kind,
      requester_id: row.requester_id,
      recipient_kind: row.recipient_kind,
      recipient_id: row.recipient_id,
      other_actor: {
        kind: other.kind,
        id: other.id,
        display_name: this.#actorDisplayName(other),
      },
      message: row.message,
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
      decided_at: row.decided_at,
      expires_at: row.expires_at || null,
    };
  }

  #listActiveRelatedActors(actor) {
    const rows = this.#db().prepare(`
      SELECT pair_first_kind, pair_first_id, pair_second_kind, pair_second_id
      FROM house_social_relationships
      WHERE status = 'active'
        AND (
          (pair_first_kind = :kind AND pair_first_id = :id)
          OR (pair_second_kind = :kind AND pair_second_id = :id)
        )
    `).all({ ':kind': actor.kind, ':id': actor.id });
    return rows.map(row => row.pair_first_kind === actor.kind && row.pair_first_id === actor.id
      ? { kind: row.pair_second_kind, id: row.pair_second_id }
      : { kind: row.pair_first_kind, id: row.pair_first_id });
  }

  #isSecondDegreeContact(requester, recipient) {
    // contacts_only means the requester must already be connected to at
    // least one of the recipient's accepted contacts (a friend-of-a-friend).
    const recipientContacts = this.#listActiveRelatedActors(recipient);
    return recipientContacts.some(contact => Boolean(this.#findActiveRelationship(requester, contact)));
  }

  getInstance() {
    const row = this.#db().prepare(`
      SELECT instance_uuid, datetime(created_at) AS created_at
      FROM house_social_instance WHERE id = 'primary'
    `).get();
    if (!row) throw new Error('House social instance identity has not been initialized');
    return { instance_uuid: row.instance_uuid, created_at: row.created_at };
  }

  getOwnProfile(actorInput) {
    const actor = this.#normalizeActor(actorInput);
    return this.#profileView(actor);
  }

  updateOwnProfile(actorInput, input = {}) {
    const actor = this.#normalizeActor(actorInput);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('Profile updates must be an object');
    }
    const allowed = ['handle', 'bio', 'visibility', 'discoverable'];
    if (!Object.keys(input).length || Object.keys(input).some(key => !allowed.includes(key))) {
      throw new TypeError('Profile updates must contain one or more supported profile fields');
    }
    const current = this.#profileRow(actor);
    const handle = Object.hasOwn(input, 'handle')
      ? normalizeHandle(input.handle) : (current?.handle ?? null);
    const bio = Object.hasOwn(input, 'bio')
      ? optionalText(input.bio, 'Profile bio', 500) : (current?.bio ?? '');
    const visibility = Object.hasOwn(input, 'visibility')
      ? input.visibility : (current?.visibility ?? 'private');
    if (!PROFILE_VISIBILITIES.has(visibility)) {
      throw new TypeError('Profile visibility must be private or local');
    }
    let discoverable = Object.hasOwn(input, 'discoverable')
      ? input.discoverable : Number(current?.discoverable ?? 0) === 1;
    if (typeof discoverable !== 'boolean') throw new TypeError('discoverable must be a boolean');
    if (visibility === 'private' && discoverable) {
      throw new TypeError('A private profile cannot be discoverable');
    }
    if (visibility === 'private') discoverable = false;

    return this.#transaction(() => {
      this.#normalizeActor(actor);
      this.#db().prepare(`
        INSERT INTO house_social_profiles
          (actor_kind, actor_id, handle, bio, visibility, discoverable, created_at, updated_at)
        VALUES (:kind, :id, :handle, :bio, :visibility, :discoverable, :now, :now)
        ON CONFLICT(actor_kind, actor_id) DO UPDATE SET
          handle = excluded.handle,
          bio = excluded.bio,
          visibility = excluded.visibility,
          discoverable = excluded.discoverable,
          updated_at = excluded.updated_at
      `).run({
        ':kind': actor.kind, ':id': actor.id, ':handle': handle, ':bio': bio,
        ':visibility': visibility, ':discoverable': discoverable ? 1 : 0,
        ':now': this.now(),
      });
      this.#recordAudit(actor, 'profile_updated', actor, {
        changed_fields: Object.keys(input).sort(),
      });
      return this.#profileView(actor);
    });
  }

  getContactPreferences(actorInput) {
    const actor = this.#normalizeActor(actorInput);
    const row = this.#preferencesRow(actor);
    return {
      actor_kind: actor.kind,
      actor_id: actor.id,
      request_policy: row?.request_policy ?? 'closed',
      created_at: row?.created_at ?? null,
      updated_at: row?.updated_at ?? null,
    };
  }

  getMessagePreferences(actorInput) {
    const actor = this.#normalizeMessageActor(actorInput);
    const row = this.#messagePreferencesRow(actor);
    return {
      actor_kind: actor.kind,
      actor_id: actor.id,
      message_request_policy: row?.message_request_policy ?? 'closed',
      created_at: row?.created_at ?? null,
      updated_at: row?.updated_at ?? null,
    };
  }

  updateMessagePreferences(actorInput, input = {}) {
    const actor = this.#normalizeMessageActor(actorInput);
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 1 ||
        !Object.hasOwn(input, 'message_request_policy') ||
        !REQUEST_POLICIES.has(input.message_request_policy)) {
      throw new TypeError('message_request_policy must be open, contacts_only, or closed');
    }
    return this.#transaction(() => {
      this.#normalizeMessageActor(actor);
      this.#db().prepare(`
        INSERT INTO house_social_message_preferences
          (actor_kind, actor_id, message_request_policy, created_at, updated_at)
        VALUES (:kind, :id, :policy, :now, :now)
        ON CONFLICT(actor_kind, actor_id) DO UPDATE SET
          message_request_policy = excluded.message_request_policy,
          updated_at = excluded.updated_at
      `).run({
        ':kind': actor.kind, ':id': actor.id,
        ':policy': input.message_request_policy, ':now': this.now(),
      });
      this.#recordAudit(actor, 'message_preferences_updated', actor, {
        message_request_policy: input.message_request_policy,
      });
      return this.getMessagePreferences(actor);
    });
  }


  listMutes(actorInput) {
    const actor = this.#normalizeMessageActor(actorInput);
    return this.#db().prepare(`
      SELECT target_type, target_kind, target_id,
        datetime(created_at) AS created_at, datetime(updated_at) AS updated_at
      FROM house_social_mutes
      WHERE actor_kind = :kind AND actor_id = :id
      ORDER BY target_type, target_kind, target_id
    `).all({ ':kind': actor.kind, ':id': actor.id });
  }

  muteActor(actorInput, targetInput) {
    const actor = this.#normalizeMessageActor(actorInput);
    const target = this.#normalizeMessageActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) throw new Error('An actor cannot mute itself');
    return this.#transaction(() => {
      this.#normalizeMessageActor(actor);
      this.#normalizeMessageActor(target);
      const result = this.#db().prepare(`
        INSERT OR IGNORE INTO house_social_mutes
          (actor_kind, actor_id, target_type, target_kind, target_id, created_at, updated_at)
        VALUES (:kind, :id, 'actor', :target_kind, :target_id, :now, :now)
      `).run({
        ':kind': actor.kind, ':id': actor.id,
        ':target_kind': target.kind, ':target_id': target.id, ':now': this.now(),
      });
      this.#recordAudit(actor, 'social_actor_muted', target);
      return { muted: true, created: Number(result.changes) === 1, target };
    });
  }

  unmuteActor(actorInput, targetInput) {
    const actor = this.#normalizeMessageActor(actorInput);
    const target = this.#normalizeMessageActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) throw new Error('An actor cannot unmute itself');
    return this.#transaction(() => {
      this.#normalizeMessageActor(actor);
      this.#normalizeMessageActor(target);
      const result = this.#db().prepare(`
        DELETE FROM house_social_mutes
        WHERE actor_kind = :kind AND actor_id = :id
          AND target_type = 'actor' AND target_kind = :target_kind AND target_id = :target_id
      `).run({
        ':kind': actor.kind, ':id': actor.id,
        ':target_kind': target.kind, ':target_id': target.id,
      });
      if (Number(result.changes) === 1) this.#recordAudit(actor, 'social_actor_unmuted', target);
      return { unmuted: Number(result.changes) === 1, target };
    });
  }

  muteConversation(actorInput, conversationId) {
    const actor = this.#normalizeMessageActor(actorInput);
    if (typeof conversationId !== 'string' || !conversationId.trim()) throw new TypeError('A conversation ID is required');
    const counterpart = this.getDirectCounterpart(actor, conversationId);
    return this.#transaction(() => {
      this.getDirectCounterpart(actor, conversationId);
      const result = this.#db().prepare(`
        INSERT OR IGNORE INTO house_social_mutes
          (actor_kind, actor_id, target_type, target_kind, target_id, created_at, updated_at)
        VALUES (:kind, :id, 'conversation', 'conversation', :conversation_id, :now, :now)
      `).run({
        ':kind': actor.kind, ':id': actor.id,
        ':conversation_id': conversationId, ':now': this.now(),
      });
      this.#recordAudit(actor, 'social_conversation_muted', counterpart, {
        conversation_id: conversationId,
      });
      return { muted: true, created: Number(result.changes) === 1, conversation_id: conversationId };
    });
  }

  unmuteConversation(actorInput, conversationId) {
    const actor = this.#normalizeMessageActor(actorInput);
    if (typeof conversationId !== 'string' || !conversationId.trim()) throw new TypeError('A conversation ID is required');
    const counterpart = this.getDirectCounterpart(actor, conversationId);
    return this.#transaction(() => {
      this.getDirectCounterpart(actor, conversationId);
      const result = this.#db().prepare(`
        DELETE FROM house_social_mutes
        WHERE actor_kind = :kind AND actor_id = :id
          AND target_type = 'conversation' AND target_kind = 'conversation' AND target_id = :conversation_id
      `).run({
        ':kind': actor.kind, ':id': actor.id, ':conversation_id': conversationId,
      });
      if (Number(result.changes) === 1) this.#recordAudit(actor, 'social_conversation_unmuted', counterpart, {
        conversation_id: conversationId,
      });
      return { unmuted: Number(result.changes) === 1, conversation_id: conversationId };
    });
  }

  isNotificationMuted(actorInput, event) {
    const actor = this.#normalizeMessageActor(actorInput);
    const eventActor = event?.data?.actor;
    const eventTarget = event?.data?.target;
    const sameActor = value => value?.kind === actor.kind && value?.id === actor.id;
    // A mute suppresses incoming notifications only. Never hide a user's own
    // actions/status updates merely because they muted the other participant.
    if (!sameActor(eventTarget) || !eventActor ||
        !ACTOR_KINDS.has(eventActor.kind) || typeof eventActor.id !== 'string') return false;
    const counterpart = eventActor;
    return Boolean(this.#db().prepare(`
      SELECT 1 FROM house_social_mutes
      WHERE actor_kind = :kind AND actor_id = :id
        AND (
          (target_type = 'actor' AND target_kind = :target_kind AND target_id = :target_id)
          OR (:conversation_id IS NOT NULL AND target_type = 'conversation'
            AND target_kind = 'conversation' AND target_id = :conversation_id)
        )
      LIMIT 1
    `).get({
      ':kind': actor.kind, ':id': actor.id,
      ':target_kind': counterpart.kind, ':target_id': counterpart.id,
      ':conversation_id': typeof event.conversation_id === 'string' ? event.conversation_id : null,
    }));
  }

  updateContactPreferences(actorInput, input = {}) {
    const actor = this.#normalizeActor(actorInput);
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 1 || !Object.hasOwn(input, 'request_policy') ||
        !REQUEST_POLICIES.has(input.request_policy)) {
      throw new TypeError('Contact preferences must set request_policy to open, contacts_only, or closed');
    }
    return this.#transaction(() => {
      this.#normalizeActor(actor);
      this.#db().prepare(`
        INSERT INTO house_social_contact_preferences
          (actor_kind, actor_id, request_policy, created_at, updated_at)
        VALUES (:kind, :id, :policy, :now, :now)
        ON CONFLICT(actor_kind, actor_id) DO UPDATE SET
          request_policy = excluded.request_policy,
          updated_at = excluded.updated_at
      `).run({
        ':kind': actor.kind, ':id': actor.id,
        ':policy': input.request_policy, ':now': this.now(),
      });
      this.#recordAudit(actor, 'contact_preferences_updated', actor, {
        request_policy: input.request_policy,
      });
      return this.getContactPreferences(actor);
    });
  }

  discover(actorInput, { query = '', limit = 20, offset = 0 } = {}) {
    const actor = this.#normalizeActor(actorInput);
    const search = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (query !== undefined && (typeof query !== 'string' || query.length > 120)) {
      throw new TypeError('Discovery query must be text no longer than 120 characters');
    }
    if (search && search.length < 2) throw new TypeError('Discovery query must contain at least two characters');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new TypeError('Discovery limit must be an integer from 1 to 50');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Discovery offset must be a non-negative integer up to 1000000');
    }

    const rows = this.#db().prepare(`
      SELECT 'user' AS actor_kind, u.id AS actor_id, u.display_name AS display_name,
        p.handle AS handle, p.bio AS bio
      FROM house_users u
      JOIN house_social_profiles p
        ON p.actor_kind = 'user' AND p.actor_id = u.id
      WHERE u.status = 'active' AND p.visibility = 'local' AND p.discoverable = 1
      UNION ALL
      SELECT 'resident' AS actor_kind, r.id AS actor_id, r.name AS display_name,
        p.handle AS handle, p.bio AS bio
      FROM residents r
      JOIN house_social_profiles p
        ON p.actor_kind = 'resident' AND p.actor_id = r.id
      WHERE (r.status IS NULL OR r.status = 'active')
        AND p.visibility = 'local' AND p.discoverable = 1
      ORDER BY display_name COLLATE NOCASE, actor_kind, actor_id
    `).all();

    const visible = rows.filter(row => {
      const target = { kind: row.actor_kind, id: row.actor_id };
      if (target.kind === actor.kind && target.id === actor.id) return false;
      if (this.#findPairBlock(actor, target)) return false;
      return !search ||
        row.display_name.toLowerCase().includes(search) ||
        String(row.handle || '').toLowerCase().includes(search);
    });
    return {
      data: visible.slice(offset, offset + limit).map(row => ({
        actor_kind: row.actor_kind,
        actor_id: row.actor_id,
        display_name: row.display_name,
        handle: row.handle,
        bio: row.bio,
      })),
      total: visible.length,
      limit,
      offset,
    };
  }

  getContactOverview(actorInput, { limit = 20, offset = 0 } = {}) {
    const actor = this.#normalizeActor(actorInput);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Social contact overview pagination is invalid');
    }

    const contacts = this.listContacts(actor);
    const blocks = this.listBlocks(actor);
    const incomingRequests = this.listContactRequests(actor, {
      direction: 'incoming', status: 'pending', limit, offset,
    });
    const outgoingRequests = this.listContactRequests(actor, {
      direction: 'outgoing', status: 'pending', limit, offset,
    });

    return {
      actor_kind: actor.kind,
      actor_id: actor.id,
      preferences: this.getContactPreferences(actor),
      contacts: contacts.slice(offset, offset + limit),
      contact_count: contacts.length,
      incoming_requests: incomingRequests,
      outgoing_requests: outgoingRequests,
      blocks: blocks.slice(offset, offset + limit),
      block_count: blocks.length,
    };
  }

  listContacts(actorInput) {
    const actor = this.#normalizeActor(actorInput);
    return this.#listActiveRelatedActors(actor)
      .filter(other => {
        try { this.#normalizeActor(other); return true; } catch { return false; }
      })
      .filter(other => !this.#findPairBlock(actor, other))
      .map(other => {
        const profile = this.#profileRow(other);
        return {
          actor_kind: other.kind,
          actor_id: other.id,
          display_name: this.#actorDisplayName(other),
          handle: profile?.visibility === 'local' ? profile.handle : null,
          bio: profile?.visibility === 'local' ? profile.bio : '',
          connected_at: this.#findActiveRelationship(actor, other)?.created_at || null,
        };
      });
  }

  expirePendingRequests() {
    const now = this.now();
    // Most Social reads check expiry as a convenience. Avoid taking SQLite's
    // writer lock on every inbox refresh when there is nothing to expire.
    const dueRequest = this.#db().prepare(`
      SELECT 1 AS due
      FROM house_social_contact_requests
      WHERE status = 'pending' AND expires_at IS NOT NULL
        AND datetime(expires_at) <= datetime(:now)
      UNION ALL
      SELECT 1 AS due
      FROM house_social_message_requests
      WHERE status = 'pending' AND expires_at IS NOT NULL
        AND datetime(expires_at) <= datetime(:now)
      LIMIT 1
    `).get({ ':now': now });
    if (!dueRequest) {
      return {
        contact_requests_expired: 0,
        message_requests_expired: 0,
        total_expired: 0,
      };
    }

    return this.#transaction(recordEvent => {
      const contactRows = this.#db().prepare(`
        SELECT id, requester_kind, requester_id, recipient_kind, recipient_id, expires_at
        FROM house_social_contact_requests
        WHERE status = 'pending' AND expires_at IS NOT NULL
          AND datetime(expires_at) <= datetime(:now)
        ORDER BY expires_at, id
      `).all({ ':now': now });
      const expireContact = this.#db().prepare(`
        UPDATE house_social_contact_requests
        SET status = 'expired', decided_at = :now, updated_at = :now
        WHERE id = :id AND status = 'pending'
      `);
      for (const row of contactRows) {
        const result = expireContact.run({ ':now': now, ':id': row.id });
        if (Number(result.changes) !== 1) continue;
        recordEvent(this.#socialEvent('social.contact_request.expired', row.id,
          { kind: row.requester_kind, id: row.requester_id },
          { kind: row.recipient_kind, id: row.recipient_id },
          { request_id: row.id, expires_at: row.expires_at }));
      }

      const messageRows = this.#db().prepare(`
        SELECT id, requester_kind, requester_id, recipient_kind, recipient_id, expires_at
        FROM house_social_message_requests
        WHERE status = 'pending' AND expires_at IS NOT NULL
          AND datetime(expires_at) <= datetime(:now)
        ORDER BY expires_at, id
      `).all({ ':now': now });
      const expireMessage = this.#db().prepare(`
        UPDATE house_social_message_requests
        SET status = 'expired', decided_at = :now, updated_at = :now
        WHERE id = :id AND status = 'pending'
      `);
      for (const row of messageRows) {
        const result = expireMessage.run({ ':now': now, ':id': row.id });
        if (Number(result.changes) !== 1) continue;
        recordEvent(this.#socialEvent('social.message_request.expired', row.id,
          { kind: row.requester_kind, id: row.requester_id },
          { kind: row.recipient_kind, id: row.recipient_id },
          { request_id: row.id, expires_at: row.expires_at }));
      }
      return {
        contact_requests_expired: contactRows.length,
        message_requests_expired: messageRows.length,
        total_expired: contactRows.length + messageRows.length,
      };
    });
  }

  listContactRequests(actorInput, {
    direction = 'incoming', status = 'pending', limit = 50, offset = 0,
  } = {}) {
    const actor = this.#normalizeActor(actorInput);
    this.expirePendingRequests();
    if (!['incoming', 'outgoing'].includes(direction)) {
      throw new TypeError('Request direction must be incoming or outgoing');
    }
    if (status !== 'all' && !REQUEST_STATUSES.has(status)) {
      throw new TypeError('Request status filter is invalid');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Request pagination is invalid');
    }
    const fieldKind = direction === 'incoming' ? 'recipient_kind' : 'requester_kind';
    const fieldId = direction === 'incoming' ? 'recipient_id' : 'requester_id';
    const statusClause = status === 'all' ? '' : 'AND status = :status';
    const rows = this.#db().prepare(`
      SELECT id, requester_kind, requester_id, recipient_kind, recipient_id,
        message, status, created_at, updated_at, decided_at, expires_at
      FROM house_social_contact_requests
      WHERE ${fieldKind} = :kind AND ${fieldId} = :id
        ${statusClause}
      ORDER BY created_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':kind': actor.kind, ':id': actor.id,
      ...(status === 'all' ? {} : { ':status': status }),
      ':limit': limit, ':offset': offset,
    });
    return rows.map(row => this.#requestView(row, actor));
  }

  sendContactRequest(actorInput, targetInput, message = '') {
    const requester = this.#normalizeActor(actorInput);
    this.expirePendingRequests();
    const recipient = this.#normalizeActor(targetInput);
    if (requester.kind === recipient.kind && requester.id === recipient.id) {
      throw new Error('An actor cannot send a contact request to itself');
    }
    if (typeof message !== 'string' || message.length > 500) {
      throw new TypeError('Contact request message must be text no longer than 500 characters');
    }
    const pair = this.#pairParams(requester, recipient);

    return this.#transaction(recordEvent => {
      this.#normalizeActor(requester);
      this.#normalizeActor(recipient);
      if (this.#findPairBlock(requester, recipient)) {
        throw new Error('This contact request is not available');
      }
      const relationship = this.#findActiveRelationship(requester, recipient);
      if (relationship) return { created: false, reason: 'already_connected', relationship_id: relationship.id };

      const pending = this.#findPendingRequest(requester, recipient);
      if (pending) {
        return {
          created: false,
          reason: pending.requester_kind === requester.kind && pending.requester_id === requester.id
            ? 'already_pending' : 'incoming_request_pending',
          request: this.#requestView(pending, requester),
        };
      }

      // A resident must have an owner-granted social capability before
      // local humans can deliver contact requests to its inbox. The resident's
      // own request policy is a separate, additional consent decision.
      const residentCanReceive = recipient.kind !== 'resident' ||
        (typeof this.storage.isResidentCapabilityEnabled === 'function' &&
         this.storage.isResidentCapabilityEnabled(recipient.id, 'house_social_contacts'));
      const policy = this.#preferencesRow(recipient)?.request_policy ?? 'closed';
      if (!residentCanReceive || policy === 'closed' ||
          (policy === 'contacts_only' && !this.#isSecondDegreeContact(requester, recipient))) {
        throw new Error('This contact request is not available');
      }

      const recentCount = this.#db().prepare(`
        SELECT COUNT(*) AS count FROM house_social_contact_requests
        WHERE requester_kind = :kind AND requester_id = :id
          AND datetime(created_at) >= datetime('now', '-1 hour')
      `).get({ ':kind': requester.kind, ':id': requester.id })?.count || 0;
      if (recentCount >= this.maxRequestsPerHour) {
        throw new Error('Contact request rate limit reached; try again later');
      }

      const id = this.createId();
      const now = this.now();
      this.#db().prepare(`
        INSERT INTO house_social_contact_requests
          (id, requester_kind, requester_id, recipient_kind, recipient_id,
           pair_first_kind, pair_first_id, pair_second_kind, pair_second_id,
           message, status, created_at, updated_at, expires_at)
        VALUES (:id, :requester_kind, :requester_id, :recipient_kind, :recipient_id,
           :pair_first_kind, :pair_first_id, :pair_second_kind, :pair_second_id,
           :message, 'pending', :now, :now, :expires_at)
      `).run({
        ':id': id, ':requester_kind': requester.kind, ':requester_id': requester.id,
        ':recipient_kind': recipient.kind, ':recipient_id': recipient.id,
        ':pair_first_kind': pair.pair_first_kind, ':pair_first_id': pair.pair_first_id,
        ':pair_second_kind': pair.pair_second_kind, ':pair_second_id': pair.pair_second_id,
        ':message': message.trim(), ':now': now,
        ':expires_at': new Date(Date.parse(now) + this.requestExpiryMs).toISOString(),
      });
      this.#recordAudit(requester, 'contact_request_sent', recipient, {}, id);
      const row = this.#db().prepare(
        'SELECT * FROM house_social_contact_requests WHERE id = :id'
      ).get({ ':id': id });
      recordEvent(this.#socialEvent('social.contact_request.created', id, requester, recipient, {
        request_id: id,
      }));
      return { created: true, request: this.#requestView(row, requester) };
    });
  }

  respondToContactRequest(actorInput, requestId, decision) {
    const actor = this.#normalizeActor(actorInput);
    this.expirePendingRequests();
    if (typeof requestId !== 'string' || !requestId.trim()) {
      throw new TypeError('A contact request ID is required');
    }
    if (!['accept', 'decline'].includes(decision)) {
      throw new TypeError('Decision must be accept or decline');
    }

    return this.#transaction(recordEvent => {
      this.#normalizeActor(actor);
      const row = this.#db().prepare(
        'SELECT * FROM house_social_contact_requests WHERE id = :id'
      ).get({ ':id': requestId });
      if (!row || row.recipient_kind !== actor.kind || row.recipient_id !== actor.id ||
          row.status !== 'pending') {
        throw new Error('Pending contact request not found');
      }
      const requester = { kind: row.requester_kind, id: row.requester_id };
      this.#normalizeActor(requester);
      if (this.#findPairBlock(actor, requester)) {
        throw new Error('This contact request is not available');
      }

      const now = this.now();
      this.#db().prepare(`
        UPDATE house_social_contact_requests
        SET status = :status, responded_by_kind = :actor_kind,
            responded_by_id = :actor_id, decided_at = :now, updated_at = :now
        WHERE id = :id AND status = 'pending'
      `).run({
        ':status': decision === 'accept' ? 'accepted' : 'declined',
        ':actor_kind': actor.kind, ':actor_id': actor.id,
        ':now': now, ':id': requestId,
      });

      let relationship = null;
      if (decision === 'accept') {
        const pair = this.#pairParams(actor, requester);
        const relationshipId = this.createId();
        this.#db().prepare(`
          INSERT INTO house_social_relationships
            (id, pair_first_kind, pair_first_id, pair_second_kind, pair_second_id,
             status, accepted_from_request_id, created_at)
          VALUES (:id, :first_kind, :first_id, :second_kind, :second_id,
             'active', :request_id, :now)
        `).run({
          ':id': relationshipId,
          ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
          ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
          ':request_id': requestId, ':now': now,
        });
        relationship = this.#findActiveRelationship(actor, requester);
      }
      this.#recordAudit(actor,
        decision === 'accept' ? 'contact_request_accepted' : 'contact_request_declined',
        requester, {}, requestId, relationship?.id || null);
      recordEvent(this.#socialEvent(
        decision === 'accept' ? 'social.contact_request.accepted' : 'social.contact_request.declined',
        requestId, actor, requester,
        { request_id: requestId, ...(relationship?.id ? { relationship_id: relationship.id } : {}) },
      ));
      return {
        decision,
        request_id: requestId,
        relationship,
      };
    });
  }

  withdrawContactRequest(actorInput, requestId) {
    const actor = this.#normalizeActor(actorInput);
    this.expirePendingRequests();
    if (typeof requestId !== 'string' || !requestId.trim()) {
      throw new TypeError('A contact request ID is required');
    }
    return this.#transaction(recordEvent => {
      this.#normalizeActor(actor);
      const row = this.#db().prepare(
        'SELECT * FROM house_social_contact_requests WHERE id = :id'
      ).get({ ':id': requestId });
      if (!row || row.requester_kind !== actor.kind || row.requester_id !== actor.id ||
          row.status !== 'pending') {
        throw new Error('Pending contact request not found');
      }
      const recipient = { kind: row.recipient_kind, id: row.recipient_id };
      const now = this.now();
      this.#db().prepare(`
        UPDATE house_social_contact_requests
        SET status = 'withdrawn', responded_by_kind = :actor_kind,
            responded_by_id = :actor_id, decided_at = :now, updated_at = :now
        WHERE id = :id AND status = 'pending'
      `).run({
        ':actor_kind': actor.kind, ':actor_id': actor.id,
        ':now': now, ':id': requestId,
      });
      this.#recordAudit(actor, 'contact_request_withdrawn', recipient, {}, requestId);
      recordEvent(this.#socialEvent('social.contact_request.withdrawn', requestId, actor, recipient, {
        request_id: requestId,
      }));
      return { request_id: requestId, decision: 'withdrawn' };
    });
  }

  sendMessageRequest(actorInput, targetInput, message = '') {
    const requester = this.#normalizeMessageActor(actorInput);
    this.expirePendingRequests();
    const recipient = this.#normalizeMessageActor(targetInput);
    if (requester.kind === recipient.kind && requester.id === recipient.id) throw new Error('An actor cannot message itself');
    if (typeof message !== 'string' || message.trim().length < 1 || message.length > 2000) {
      throw new TypeError('Message request text must contain 1-2000 characters');
    }
    const pair = this.#pairParams(requester, recipient);
    return this.#transaction(recordEvent => {
      this.#normalizeMessageActor(requester);
      this.#normalizeMessageActor(recipient);
      if (this.#findPairBlock(requester, recipient)) throw new Error('This message request is not available');
      const existingConversation = this.#db().prepare(`
        SELECT conversation_id FROM house_social_direct_pairs
        WHERE pair_first_kind = :first_kind AND pair_first_id = :first_id
          AND pair_second_kind = :second_kind AND pair_second_id = :second_id
      `).get({
        ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
        ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
      });
      if (existingConversation) return { created: false, reason: 'conversation_exists', conversation_id: existingConversation.conversation_id };
      const pending = this.#db().prepare(`
        SELECT * FROM house_social_message_requests
        WHERE pair_first_kind = :first_kind AND pair_first_id = :first_id
          AND pair_second_kind = :second_kind AND pair_second_id = :second_id
          AND status = 'pending' LIMIT 1
      `).get({
        ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
        ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
      });
      if (pending) return {
        created: false,
        reason: pending.requester_kind === requester.kind && pending.requester_id === requester.id
          ? 'already_pending' : 'incoming_request_pending',
        request: this.#messageRequestView(pending, requester),
      };
      const policy = this.#messagePreferencesRow(recipient)?.message_request_policy ?? 'closed';
      const connected = Boolean(this.#findActiveRelationship(requester, recipient));
      if (policy === 'closed' || (policy === 'contacts_only' && !connected)) {
        throw new Error('This message request is not available');
      }
      const recentCount = this.#db().prepare(`
        SELECT COUNT(*) AS count FROM house_social_message_requests
        WHERE requester_kind = :kind AND requester_id = :id
          AND datetime(created_at) >= datetime('now', '-1 hour')
      `).get({ ':kind': requester.kind, ':id': requester.id })?.count || 0;
      if (recentCount >= this.maxRequestsPerHour) throw new Error('Message request rate limit reached; try again later');
      const id = this.createId();
      const now = this.now();
      this.#db().prepare(`
        INSERT INTO house_social_message_requests
          (id, requester_kind, requester_id, recipient_kind, recipient_id,
           pair_first_kind, pair_first_id, pair_second_kind, pair_second_id,
           message, status, created_at, updated_at, expires_at)
        VALUES (:id, :requester_kind, :requester_id, :recipient_kind, :recipient_id,
           :pair_first_kind, :pair_first_id, :pair_second_kind, :pair_second_id,
           :message, 'pending', :now, :now, :expires_at)
      `).run({
        ':id': id, ':requester_kind': requester.kind, ':requester_id': requester.id,
        ':recipient_kind': recipient.kind, ':recipient_id': recipient.id,
        ':pair_first_kind': pair.pair_first_kind, ':pair_first_id': pair.pair_first_id,
        ':pair_second_kind': pair.pair_second_kind, ':pair_second_id': pair.pair_second_id,
        ':message': message.trim(), ':now': now,
        ':expires_at': new Date(Date.parse(now) + this.requestExpiryMs).toISOString(),
      });
      this.#recordAudit(requester, 'message_request_sent', recipient, {}, id);
      const row = this.#db().prepare('SELECT * FROM house_social_message_requests WHERE id = :id').get({ ':id': id });
      recordEvent(this.#socialEvent('social.message_request.created', id, requester, recipient, {
        request_id: id,
      }));
      return { created: true, request: this.#messageRequestView(row, requester) };
    });
  }

  listMessageRequests(actorInput, { direction = 'incoming', status = 'pending', limit = 50, offset = 0 } = {}) {
    const actor = this.#normalizeMessageActor(actorInput);
    this.expirePendingRequests();
    if (!['incoming', 'outgoing', 'all'].includes(direction)) throw new TypeError('Message request direction is invalid');
    if (!['pending', 'accepted', 'declined', 'withdrawn', 'blocked', 'expired', 'all'].includes(status)) throw new TypeError('Message request status is invalid');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Message request pagination is invalid');
    }
    const clauses = [];
    const params = { ':kind': actor.kind, ':id': actor.id, ':limit': limit, ':offset': offset };
    if (direction === 'incoming') clauses.push('recipient_kind = :kind AND recipient_id = :id');
    else if (direction === 'outgoing') clauses.push('requester_kind = :kind AND requester_id = :id');
    else clauses.push('((requester_kind = :kind AND requester_id = :id) OR (recipient_kind = :kind AND recipient_id = :id))');
    if (status !== 'all') { clauses.push('status = :status'); params[':status'] = status; }
    const rows = this.#db().prepare(`
      SELECT * FROM house_social_message_requests WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset
    `).all(params);
    return rows.map(row => this.#messageRequestView(row, actor));
  }

  respondToMessageRequest(actorInput, requestId, decision) {
    const actor = this.#normalizeMessageActor(actorInput);
    this.expirePendingRequests();
    if (typeof requestId !== 'string' || !requestId.trim()) throw new TypeError('A message request ID is required');
    if (!['accept', 'decline'].includes(decision)) throw new TypeError('Decision must be accept or decline');
    return this.#transaction(recordEvent => {
      this.#normalizeMessageActor(actor);
      const row = this.#db().prepare('SELECT * FROM house_social_message_requests WHERE id = :id').get({ ':id': requestId });
      if (!row || row.recipient_kind !== actor.kind || row.recipient_id !== actor.id) throw new Error('Message request not found');
      if (row.status === 'accepted' && decision === 'accept' && row.conversation_id) {
        return { decision: 'accept', request_id: requestId, conversation_id: row.conversation_id, request_message: row.message, duplicate: true };
      }
      if (row.status !== 'pending') throw new Error('Pending message request not found');
      const requester = this.#normalizeMessageActor({ kind: row.requester_kind, id: row.requester_id });
      if (this.#findPairBlock(actor, requester)) throw new Error('This message request is not available');
      const now = this.now();
      let conversationId = null;
      if (decision === 'accept') {
        const pair = this.#pairParams(actor, requester);
        const prior = this.#db().prepare(`
          SELECT conversation_id FROM house_social_direct_pairs
          WHERE pair_first_kind = :first_kind AND pair_first_id = :first_id
            AND pair_second_kind = :second_kind AND pair_second_id = :second_id
        `).get({
          ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
          ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
        });
        if (prior) throw new Error('A direct conversation already exists for these actors');
        conversationId = this.createId();
        const createdByUserId = requester.kind === 'user' ? requester.id : actor.kind === 'user' ? actor.id : null;
        this.#db().prepare(`
          INSERT INTO conversations (id, resident_id, room_id, summary, created_at, kind, created_by_user_id, updated_at)
          VALUES (:id, NULL, NULL, 'Direct message', :now, 'social_direct', :created_by, :now)
        `).run({ ':id': conversationId, ':now': now, ':created_by': createdByUserId });
        const addParticipant = this.#db().prepare(`
          INSERT INTO house_conversation_participants
            (conversation_id, participant_kind, participant_id, role, joined_at, status, invited_by_user_id)
          VALUES (:conversation_id, :kind, :actor_id, 'member', :now, 'accepted', :invited_by)
        `);
        addParticipant.run({ ':conversation_id': conversationId, ':kind': requester.kind, ':actor_id': requester.id, ':now': now, ':invited_by': createdByUserId });
        addParticipant.run({ ':conversation_id': conversationId, ':kind': actor.kind, ':actor_id': actor.id, ':now': now, ':invited_by': createdByUserId });
        this.#db().prepare(`
          INSERT INTO house_social_direct_pairs
            (conversation_id, pair_first_kind, pair_first_id, pair_second_kind, pair_second_id, created_at)
          VALUES (:conversation_id, :first_kind, :first_id, :second_kind, :second_id, :now)
        `).run({
          ':conversation_id': conversationId, ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
          ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id, ':now': now,
        });
        this.storage.createConversationMessage({
          id: this.createId(), conversation_id: conversationId,
          role: requester.kind === 'resident' && actor.kind === 'user' ? 'assistant' : 'user',
          content: row.message,
          metadata: { source: 'house_social_direct', request_id: row.id,
            sender: { kind: requester.kind, id: requester.id, display_name: this.#actorDisplayName(requester) } },
        });
      }
      this.#db().prepare(`
        UPDATE house_social_message_requests
        SET status = :status, responded_by_kind = :kind, responded_by_id = :actor_id,
            conversation_id = :conversation_id, decided_at = :now, updated_at = :now
        WHERE id = :id AND status = 'pending'
      `).run({
        ':status': decision === 'accept' ? 'accepted' : 'declined',
        ':kind': actor.kind, ':actor_id': actor.id, ':conversation_id': conversationId, ':now': now, ':id': requestId,
      });
      this.#recordAudit(actor, decision === 'accept' ? 'message_request_accepted' : 'message_request_declined',
        requester, { conversation_id: conversationId }, requestId);
      recordEvent(this.#socialEvent(
        decision === 'accept' ? 'social.message_request.accepted' : 'social.message_request.declined',
        requestId, actor, requester,
        { request_id: requestId, ...(conversationId ? { conversation_id: conversationId } : {}) },
      ));
      return { decision, request_id: requestId, conversation_id: conversationId, request_message: decision === 'accept' ? row.message : null };
    });
  }

  withdrawMessageRequest(actorInput, requestId) {
    const actor = this.#normalizeMessageActor(actorInput);
    this.expirePendingRequests();
    if (typeof requestId !== 'string' || !requestId.trim()) throw new TypeError('A message request ID is required');
    return this.#transaction(recordEvent => {
      this.#normalizeMessageActor(actor);
      const row = this.#db().prepare('SELECT * FROM house_social_message_requests WHERE id = :id').get({ ':id': requestId });
      if (!row || row.requester_kind !== actor.kind || row.requester_id !== actor.id || row.status !== 'pending') {
        throw new Error('Pending message request not found');
      }
      const recipient = this.#normalizeMessageActor({ kind: row.recipient_kind, id: row.recipient_id });
      const now = this.now();
      this.#db().prepare(`
        UPDATE house_social_message_requests
        SET status = 'withdrawn', responded_by_kind = :kind, responded_by_id = :actor_id,
            decided_at = :now, updated_at = :now WHERE id = :id AND status = 'pending'
      `).run({ ':kind': actor.kind, ':actor_id': actor.id, ':now': now, ':id': requestId });
      this.#recordAudit(actor, 'message_request_withdrawn', recipient, {}, requestId);
      recordEvent(this.#socialEvent('social.message_request.withdrawn', requestId, actor, recipient, {
        request_id: requestId,
      }));
      return { request_id: requestId, decision: 'withdrawn' };
    });
  }

  listNotifications(actorInput, { limit = 50, offset = 0 } = {}) {
    const actor = this.#normalizeActor(actorInput);
    if (actor.kind !== 'user') throw new Error('Social notifications are available only to human users');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Social notification pagination is invalid');
    }

    const rows = this.#db().prepare(`
      SELECT id, event_id, notification_type, actor_kind, actor_id,
        actor_display_name, request_id, conversation_id,
        datetime(created_at) AS created_at,
        CASE WHEN read_at IS NULL THEN NULL ELSE datetime(read_at) END AS read_at
      FROM house_social_notifications
      WHERE recipient_user_id = :user_id
      ORDER BY created_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':user_id': actor.id, ':limit': limit, ':offset': offset });
    const total = this.#db().prepare(`
      SELECT COUNT(*) AS count FROM house_social_notifications
      WHERE recipient_user_id = :user_id
    `).get({ ':user_id': actor.id }).count;
    const unread = this.#db().prepare(`
      SELECT COUNT(*) AS count FROM house_social_notifications
      WHERE recipient_user_id = :user_id AND read_at IS NULL
    `).get({ ':user_id': actor.id }).count;

    return {
      notifications: rows.map(row => ({
        id: row.id,
        event_id: row.event_id,
        type: row.notification_type,
        actor: {
          kind: row.actor_kind,
          id: row.actor_id,
          display_name: row.actor_display_name || this.#actorDisplayName({
            kind: row.actor_kind, id: row.actor_id,
          }),
        },
        request_id: row.request_id,
        conversation_id: row.conversation_id,
        created_at: row.created_at,
        read_at: row.read_at,
        is_read: Boolean(row.read_at),
      })),
      total: Number(total) || 0,
      unread_count: Number(unread) || 0,
    };
  }

  markNotificationRead(actorInput, notificationId) {
    const actor = this.#normalizeActor(actorInput);
    if (actor.kind !== 'user') throw new Error('Social notifications are available only to human users');
    if (typeof notificationId !== 'string' || !notificationId.trim()) {
      throw new TypeError('A Social notification ID is required');
    }
    const existing = this.#db().prepare(`
      SELECT read_at FROM house_social_notifications
      WHERE id = :id AND recipient_user_id = :user_id
    `).get({ ':id': notificationId, ':user_id': actor.id });
    if (!existing) return { updated: false, read: false };
    if (existing.read_at) return { updated: false, read: true };
    this.#db().prepare(`
      UPDATE house_social_notifications SET read_at = :read_at
      WHERE id = :id AND recipient_user_id = :user_id AND read_at IS NULL
    `).run({ ':read_at': this.now(), ':id': notificationId, ':user_id': actor.id });
    return { updated: true, read: true };
  }

  markAllNotificationsRead(actorInput) {
    const actor = this.#normalizeActor(actorInput);
    if (actor.kind !== 'user') throw new Error('Social notifications are available only to human users');
    const result = this.#db().prepare(`
      UPDATE house_social_notifications SET read_at = :read_at
      WHERE recipient_user_id = :user_id AND read_at IS NULL
    `).run({ ':read_at': this.now(), ':user_id': actor.id });
    return { updated_count: Number(result.changes) || 0 };
  }

  getMessageInbox(actorInput, { limit = 20, offset = 0 } = {}) {
    const actor = this.#normalizeMessageActor(actorInput);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Social message inbox pagination is invalid');
    }

    const incomingRequests = this.listMessageRequests(actor, {
      direction: 'incoming', status: 'pending', limit, offset,
    });
    const outgoingRequests = this.listMessageRequests(actor, {
      direction: 'outgoing', status: 'pending', limit, offset,
    });
    const allConversations = this.listDirectConversations(actor);
    const conversations = allConversations.slice(offset, offset + limit);

    return {
      actor_kind: actor.kind,
      actor_id: actor.id,
      preferences: this.getMessagePreferences(actor),
      incoming_requests: incomingRequests,
      outgoing_requests: outgoingRequests,
      conversations,
      conversation_count: allConversations.length,
      unread_conversation_count: allConversations.filter(item => item.unread_count > 0).length,
      unread_message_count: allConversations.reduce((total, item) => total + item.unread_count, 0),
      mutes: this.listMutes(actor),
    };
  }

  listDirectConversations(actorInput) {
    const actor = this.#normalizeMessageActor(actorInput);
    this.expirePendingRequests();
    const rows = this.#db().prepare(`
      SELECT c.id AS conversation_id, c.summary, datetime(c.created_at) AS created_at,
        datetime(COALESCE(c.updated_at, c.created_at)) AS updated_at,
        d.pair_first_kind, d.pair_first_id, d.pair_second_kind, d.pair_second_id,
        (SELECT COUNT(*) FROM conversation_messages m
          WHERE m.conversation_id = c.id AND m.role IN ('user','assistant')) AS message_count,
        (SELECT COUNT(*) FROM conversation_messages m
          WHERE m.conversation_id = c.id AND m.role IN ('user','assistant')
            AND (self.last_read_at IS NULL OR datetime(m.created_at) > datetime(self.last_read_at))
            AND NOT (json_extract(m.metadata, '$.sender.kind') = :kind
              AND json_extract(m.metadata, '$.sender.id') = :actor_id)
        ) AS unread_count,
        last_delivery.status AS last_delivery_turn_status,
        last_delivery.dispatch_state AS last_delivery_dispatch_state,
        last_delivery.turn_error AS last_delivery_turn_error,
        last_delivery.updated_at AS last_delivery_updated_at
      FROM house_social_direct_pairs d
      JOIN conversations c ON c.id = d.conversation_id AND c.kind = 'social_direct'
      LEFT JOIN (
        SELECT conversation_id, status, dispatch_state, turn_error, updated_at
        FROM (
          SELECT m.conversation_id, t.status, t.dispatch_state, t.error AS turn_error,
            datetime(t.updated_at) AS updated_at,
            ROW_NUMBER() OVER (
              PARTITION BY m.conversation_id
              ORDER BY m.created_at DESC, m.rowid DESC
            ) AS delivery_rank
          FROM conversation_messages m
          JOIN conversation_turns t ON t.user_message_id = m.id
          WHERE m.role = 'user'
        )
        WHERE delivery_rank = 1
      ) last_delivery ON last_delivery.conversation_id = c.id
      JOIN house_conversation_participants self
        ON self.conversation_id = c.id AND self.participant_kind = :kind
       AND self.participant_id = :actor_id AND self.status = 'accepted'
      WHERE (d.pair_first_kind = :kind AND d.pair_first_id = :actor_id)
         OR (d.pair_second_kind = :kind AND d.pair_second_id = :actor_id)
      ORDER BY COALESCE(c.updated_at, c.created_at) DESC, c.id DESC
    `).all({ ':kind': actor.kind, ':actor_id': actor.id });
    return rows.flatMap(row => {
      const other = row.pair_first_kind === actor.kind && row.pair_first_id === actor.id
        ? { kind: row.pair_second_kind, id: row.pair_second_id }
        : { kind: row.pair_first_kind, id: row.pair_first_id };
      if (this.#findPairBlock(actor, other)) return [];
      try { this.#normalizeMessageActor(other); } catch { return []; }
      return [{
        conversation_id: row.conversation_id, summary: row.summary,
        other_actor: { kind: other.kind, id: other.id, display_name: this.#actorDisplayName(other) },
        created_at: row.created_at, updated_at: row.updated_at,
        message_count: Number(row.message_count) || 0,
        unread_count: Number(row.unread_count) || 0,
        ...(row.last_delivery_turn_status ? {
          last_delivery_status: socialDeliveryStatus(
            row.last_delivery_turn_status,
            row.last_delivery_dispatch_state,
            row.last_delivery_turn_error,
          ),
          last_delivery_updated_at: row.last_delivery_updated_at,
        } : {}),
      }];
    });
  }

  getDirectCounterpart(actorInput, conversationId) {
    const actor = this.#normalizeMessageActor(actorInput);
    const pair = this.#db().prepare('SELECT * FROM house_social_direct_pairs WHERE conversation_id = :id').get({ ':id': conversationId });
    if (!pair || !this.storage.isConversationParticipant(conversationId, actor.kind, actor.id)) {
      throw new Error('Direct conversation not found');
    }
    const other = pair.pair_first_kind === actor.kind && pair.pair_first_id === actor.id
      ? { kind: pair.pair_second_kind, id: pair.pair_second_id }
      : { kind: pair.pair_first_kind, id: pair.pair_first_id };
    this.#normalizeMessageActor(other);
    if (this.#findPairBlock(actor, other)) throw new Error('Direct conversation is not available');
    return { ...other, display_name: this.#actorDisplayName(other) };
  }

  listDirectMessages(actorInput, conversationId, { limit = 50, offset = 0 } = {}) {
    const actor = this.#normalizeMessageActor(actorInput);
    if (typeof conversationId !== 'string' || !conversationId.trim()) throw new TypeError('A direct conversation ID is required');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Direct message pagination is invalid');
    }
    this.getDirectCounterpart(actor, conversationId);
    // Social participants see only the shared user/resident transcript.
    // Tool/system messages belong to the private runtime execution record and
    // must not be exposed just because they share a Social conversation ID.
    const rows = this.#db().prepare(`
      SELECT m.id, m.conversation_id, m.role, m.content, m.metadata,
        datetime(m.created_at) AS created_at,
        t.id AS delivery_turn_id,
        t.status AS delivery_turn_status,
        t.dispatch_state AS delivery_dispatch_state,
        t.error AS delivery_turn_error,
        datetime(t.updated_at) AS delivery_updated_at
      FROM conversation_messages m
      LEFT JOIN conversation_turns t ON t.user_message_id = m.id
      WHERE m.conversation_id = :conversation_id AND m.role IN ('user','assistant')
      ORDER BY m.created_at ASC, m.rowid ASC
      LIMIT :limit OFFSET :offset
    `).all({
      ':conversation_id': conversationId, ':limit': limit, ':offset': offset,
    });
    // A Social message addressed to a resident reuses that resident's durable
    // House turn. Derive its current state from the persisted turn row so a
    // reconnect sees the same result as the original live event. Never expose
    // the runtime's private error text or turn/tool/provider identifiers.
    const messages = rows.map(row => {
      const message = this.storage.getConversationMessage(row.id);
      if (!row.delivery_turn_id) return message;

      const deliveryStatus = socialDeliveryStatus(
        row.delivery_turn_status,
        row.delivery_dispatch_state,
        row.delivery_turn_error,
      );

      return {
        ...message,
        delivery_status: deliveryStatus,
        delivery_updated_at: row.delivery_updated_at,
      };
    });
    this.storage.markConversationRead(conversationId, actor.kind, actor.id);
    // Opening a conversation is also an acknowledgement of its direct-message
    // notifications. Keep the notification badge consistent with inbox unread.
    if (actor.kind === 'user') {
      this.#db().prepare(`
        UPDATE house_social_notifications SET read_at = :read_at
        WHERE recipient_user_id = :user_id AND conversation_id = :conversation_id
          AND notification_type = 'direct_message_received' AND read_at IS NULL
      `).run({
        ':read_at': this.now(), ':user_id': actor.id, ':conversation_id': conversationId,
      });
    }
    return messages;
  }

  sendDirectMessage(actorInput, conversationId, content, messageId = null) {
    let actor;
    let recipient;
    let existing;
    try {
      actor = this.#normalizeMessageActor(actorInput);
      if (typeof conversationId !== 'string' || !conversationId.trim()) throw new TypeError('A direct conversation ID is required');
      if (typeof content !== 'string' || !content.trim() || content.length > 8000) throw new TypeError('Direct message content must contain 1-8000 characters');
      if (typeof messageId !== 'string' || !messageId.trim() || messageId.length > 200) throw new TypeError('A stable direct message ID is required');
      recipient = this.getDirectCounterpart(actor, conversationId);
      existing = this.storage.getConversationMessage(messageId);
      if (existing) {
        if (existing.conversation_id === conversationId && existing.content === content.trim() &&
            existing.metadata?.sender?.kind === actor.kind && existing.metadata?.sender?.id === actor.id) {
          return { duplicate: true, message: existing, recipient, conversation_id: conversationId };
        }
        throw new Error('Direct message ID was already used for different content');
      }
    } catch (error) {
      if (error?.effect_outcome_uncertain !== true) markNotExecuted(error);
      throw error;
    }
    if (recipient.kind === 'resident') {
      return {
        requires_turn_delivery: true, duplicate: false, conversation_id: conversationId,
        message_id: messageId, content: content.trim(),
        sender: { kind: actor.kind, id: actor.id, display_name: this.#actorDisplayName(actor) },
        recipient,
      };
    }
    return this.#transaction(recordEvent => {
      this.#normalizeMessageActor(actor);
      const again = this.getDirectCounterpart(actor, conversationId);
      if (again.kind !== 'user' || again.id !== recipient.id) throw new Error('Direct conversation changed while sending');
      const duplicate = this.storage.getConversationMessage(messageId);
      if (duplicate) {
        if (duplicate.conversation_id === conversationId && duplicate.content === content.trim() &&
            duplicate.metadata?.sender?.kind === actor.kind && duplicate.metadata?.sender?.id === actor.id) {
          return { duplicate: true, message: duplicate, recipient, conversation_id: conversationId };
        }
        throw new Error('Direct message ID was already used for different content');
      }
      const message = this.storage.createConversationMessage({
        id: messageId, conversation_id: conversationId, role: actor.kind === 'resident' ? 'assistant' : 'user',
        content: content.trim(), metadata: { source: 'house_social_direct',
          sender: { kind: actor.kind, id: actor.id, display_name: this.#actorDisplayName(actor) } },
      });
      this.#recordAudit(actor, 'direct_message_sent', recipient, { conversation_id: conversationId, message_id: messageId });
      this.storage.markConversationRead(conversationId, actor.kind, actor.id);
      recordEvent(this.#socialEvent('social.direct_message.created', messageId, actor, recipient, {
        conversation_id: conversationId, message_id: messageId,
      }));
      return { duplicate: false, message, recipient, conversation_id: conversationId };
    });
  }

  recordDirectMessageTurnQueued(actorInput, recipientInput, conversationId, messageId, turnId = null) {
    const actor = this.#normalizeMessageActor(actorInput);
    const recipient = this.#normalizeMessageActor(recipientInput);
    if (!this.storage.isConversationParticipant(conversationId, actor.kind, actor.id) ||
        !this.storage.isConversationParticipant(conversationId, recipient.kind, recipient.id)) {
      throw new Error('Direct conversation not found');
    }
    if (this.#findPairBlock(actor, recipient)) throw new Error('Direct conversation is not available');
    return this.#transaction(recordEvent => {
      this.#recordAudit(actor, 'direct_message_sent', recipient, {
        conversation_id: conversationId, message_id: messageId, delivery: 'house_turn',
      });
      this.storage.markConversationRead(conversationId, actor.kind, actor.id);
      recordEvent(this.#socialEvent('social.direct_message.queued', messageId, actor, recipient, {
        conversation_id: conversationId, message_id: messageId, turn_id: turnId,
        delivery_status: 'queued',
      }));
      return true;
    });
  }

  recordDirectMessageDeliveryStatus(actorInput, recipientInput, conversationId, messageId, turnId, deliveryStatus) {
    const actor = this.#normalizeMessageActor(actorInput);
    const recipient = this.#normalizeMessageActor(recipientInput);
    const allowedStatuses = new Set(['pending', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'uncertain']);
    if (typeof messageId !== 'string' || !messageId.trim() ||
        typeof turnId !== 'string' || !turnId.trim() || !allowedStatuses.has(deliveryStatus)) {
      throw new TypeError('Direct-message delivery status evidence is invalid');
    }
    if (!this.storage.isConversationParticipant(conversationId, actor.kind, actor.id) ||
        !this.storage.isConversationParticipant(conversationId, recipient.kind, recipient.id)) {
      throw new Error('Direct conversation not found');
    }
    if (this.#findPairBlock(actor, recipient)) throw new Error('Direct conversation is not available');
    return this.#transaction(recordEvent => {
      recordEvent(this.#socialEvent(
        'social.direct_message.delivery_status_changed',
        `${messageId}:${deliveryStatus}`,
        actor,
        recipient,
        {
          conversation_id: conversationId,
          message_id: messageId,
          turn_id: turnId,
          delivery_status: deliveryStatus,
        },
      ));
      return true;
    });
  }

  removeContact(actorInput, targetInput) {
    const actor = this.#normalizeActor(actorInput);
    const target = this.#normalizeActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) {
      throw new Error('An actor cannot remove itself as a contact');
    }
    return this.#transaction(recordEvent => {
      this.#normalizeActor(actor);
      this.#normalizeActor(target);
      const relationship = this.#findActiveRelationship(actor, target);
      if (!relationship) return { removed: false };
      const now = this.now();
      this.#db().prepare(`
        UPDATE house_social_relationships
        SET status = 'ended', ended_by_kind = :kind, ended_by_id = :id, ended_at = :now
        WHERE id = :relationship_id AND status = 'active'
      `).run({
        ':kind': actor.kind, ':id': actor.id, ':now': now,
        ':relationship_id': relationship.id,
      });
      this.#recordAudit(actor, 'contact_removed', target, {}, null, relationship.id);
      recordEvent(this.#socialEvent('social.contact.removed', relationship.id, actor, target, {
        relationship_id: relationship.id,
      }));
      return { removed: true, relationship_id: relationship.id };
    });
  }

  blockActor(actorInput, targetInput) {
    const actor = this.#normalizeActor(actorInput);
    const target = this.#normalizeActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) {
      throw new Error('An actor cannot block itself');
    }
    return this.#transaction(recordEvent => {
      this.#normalizeActor(actor);
      this.#normalizeActor(target);
      const existing = this.#db().prepare(`
        SELECT id FROM house_social_blocks
        WHERE blocker_kind = :blocker_kind AND blocker_id = :blocker_id
          AND blocked_kind = :blocked_kind AND blocked_id = :blocked_id
      `).get({
        ':blocker_kind': actor.kind, ':blocker_id': actor.id,
        ':blocked_kind': target.kind, ':blocked_id': target.id,
      });
      if (existing) return { blocked: false, reason: 'already_blocked' };

      const blockId = this.createId();
      const now = this.now();
      this.#db().prepare(`
        INSERT INTO house_social_blocks
          (id, blocker_kind, blocker_id, blocked_kind, blocked_id, created_at)
        VALUES (:id, :blocker_kind, :blocker_id, :blocked_kind, :blocked_id, :now)
      `).run({
        ':id': blockId,
        ':blocker_kind': actor.kind, ':blocker_id': actor.id,
        ':blocked_kind': target.kind, ':blocked_id': target.id,
        ':now': now,
      });

      const relationship = this.#findActiveRelationship(actor, target);
      if (relationship) {
        this.#db().prepare(`
          UPDATE house_social_relationships
          SET status = 'ended', ended_by_kind = :kind, ended_by_id = :id, ended_at = :now
          WHERE id = :relationship_id AND status = 'active'
        `).run({
          ':kind': actor.kind, ':id': actor.id, ':now': now,
          ':relationship_id': relationship.id,
        });
      }
      const pair = this.#pairParams(actor, target);
      const pending = this.#db().prepare(`
        SELECT id, requester_kind, requester_id, recipient_kind, recipient_id
        FROM house_social_contact_requests
        WHERE status = 'pending'
          AND pair_first_kind = :first_kind AND pair_first_id = :first_id
          AND pair_second_kind = :second_kind AND pair_second_id = :second_id
      `).all({
        ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
        ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
      });
      this.#db().prepare(`
        UPDATE house_social_contact_requests
        SET status = 'blocked', responded_by_kind = :kind, responded_by_id = :id,
            decided_at = :now, updated_at = :now
        WHERE status = 'pending'
          AND pair_first_kind = :first_kind AND pair_first_id = :first_id
          AND pair_second_kind = :second_kind AND pair_second_id = :second_id
      `).run({
        ':kind': actor.kind, ':id': actor.id, ':now': now,
        ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
        ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
      });
      const pendingMessages = this.#db().prepare(`
        SELECT id FROM house_social_message_requests
        WHERE status = 'pending'
          AND pair_first_kind = :first_kind AND pair_first_id = :first_id
          AND pair_second_kind = :second_kind AND pair_second_id = :second_id
      `).all({
        ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
        ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
      });
      this.#db().prepare(`
        UPDATE house_social_message_requests
        SET status = 'blocked', responded_by_kind = :kind, responded_by_id = :id,
            decided_at = :now, updated_at = :now
        WHERE status = 'pending'
          AND pair_first_kind = :first_kind AND pair_first_id = :first_id
          AND pair_second_kind = :second_kind AND pair_second_id = :second_id
      `).run({
        ':kind': actor.kind, ':id': actor.id, ':now': now,
        ':first_kind': pair.pair_first_kind, ':first_id': pair.pair_first_id,
        ':second_kind': pair.pair_second_kind, ':second_id': pair.pair_second_id,
      });
      this.#recordAudit(actor, 'actor_blocked', target, {
        cancelled_pending_requests: pending.length,
        cancelled_pending_message_requests: pendingMessages.length,
        ended_relationship: Boolean(relationship),
      }, null, relationship?.id || null);
      recordEvent(this.#socialEvent('social.actor.blocked', blockId, actor, target, {
        cancelled_pending_requests: pending.length,
        cancelled_pending_message_requests: pendingMessages.length,
        ended_relationship: Boolean(relationship),
      }));
      return {
        blocked: true,
        cancelled_pending_requests: pending.length,
        cancelled_pending_message_requests: pendingMessages.length,
      };
    });
  }

  unblockActor(actorInput, targetInput) {
    const actor = this.#normalizeActor(actorInput);
    const target = this.#normalizeActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) {
      throw new Error('An actor cannot unblock itself');
    }
    return this.#transaction(recordEvent => {
      this.#normalizeActor(actor);
      this.#normalizeActor(target);
      const result = this.#db().prepare(`
        DELETE FROM house_social_blocks
        WHERE blocker_kind = :blocker_kind AND blocker_id = :blocker_id
          AND blocked_kind = :blocked_kind AND blocked_id = :blocked_id
      `).run({
        ':blocker_kind': actor.kind, ':blocker_id': actor.id,
        ':blocked_kind': target.kind, ':blocked_id': target.id,
      });
      const removed = Number(result.changes) === 1;
      if (removed) {
        this.#recordAudit(actor, 'actor_unblocked', target);
        recordEvent(this.#socialEvent('social.actor.unblocked', this.createId(), actor, target));
      }
      return { unblocked: removed };
    });
  }

  listBlocks(actorInput) {
    const actor = this.#normalizeActor(actorInput);
    const rows = this.#db().prepare(`
      SELECT blocked_kind, blocked_id, datetime(created_at) AS created_at
      FROM house_social_blocks
      WHERE blocker_kind = :kind AND blocker_id = :id
      ORDER BY created_at DESC
    `).all({ ':kind': actor.kind, ':id': actor.id });
    return rows.map(row => ({
      actor_kind: row.blocked_kind,
      actor_id: row.blocked_id,
      display_name: this.#actorDisplayName({ kind: row.blocked_kind, id: row.blocked_id }),
      created_at: row.created_at,
    }));
  }

  listOwnerResidentDirectConversations(ownerId = 'house-owner', { limit = 100, offset = 0 } = {}) {
    if (ownerId !== 'house-owner') throw new Error('House owner access is required');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Owner Social conversation pagination is invalid');
    }
    const rows = this.#db().prepare(`
      SELECT c.id AS conversation_id, c.summary,
        datetime(c.created_at) AS created_at,
        datetime(COALESCE(c.updated_at, c.created_at)) AS updated_at,
        d.pair_first_id AS first_resident_id, first_resident.name AS first_resident_name,
        d.pair_second_id AS second_resident_id, second_resident.name AS second_resident_name,
        (SELECT COUNT(*) FROM conversation_messages m
          WHERE m.conversation_id = c.id AND m.role IN ('user','assistant')) AS message_count
      FROM house_social_direct_pairs d
      JOIN conversations c ON c.id = d.conversation_id AND c.kind = 'social_direct'
      JOIN residents first_resident
        ON d.pair_first_kind = 'resident' AND first_resident.id = d.pair_first_id
      JOIN residents second_resident
        ON d.pair_second_kind = 'resident' AND second_resident.id = d.pair_second_id
      WHERE d.pair_first_kind = 'resident' AND d.pair_second_kind = 'resident'
        AND (SELECT COUNT(*) FROM house_conversation_participants p
          WHERE p.conversation_id = c.id AND p.status = 'accepted') = 2
        AND EXISTS (SELECT 1 FROM house_conversation_participants p
          WHERE p.conversation_id = c.id AND p.participant_kind = 'resident'
            AND p.participant_id = d.pair_first_id AND p.status = 'accepted')
        AND EXISTS (SELECT 1 FROM house_conversation_participants p
          WHERE p.conversation_id = c.id AND p.participant_kind = 'resident'
            AND p.participant_id = d.pair_second_id AND p.status = 'accepted')
      ORDER BY COALESCE(c.updated_at, c.created_at) DESC, c.id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':limit': limit, ':offset': offset });
    this.#recordOwnerInspection(ownerId, 'listed_resident_direct_conversations');
    return rows.map(row => ({
      conversation_id: row.conversation_id,
      summary: row.summary,
      participants: [
        { resident_id: row.first_resident_id, display_name: row.first_resident_name },
        { resident_id: row.second_resident_id, display_name: row.second_resident_name },
      ],
      created_at: row.created_at, updated_at: row.updated_at,
      message_count: Number(row.message_count) || 0,
    }));
  }

  listOwnerResidentDirectMessages(ownerId, conversationId, { limit = 100, offset = 0 } = {}) {
    if (ownerId !== 'house-owner') throw new Error('House owner access is required');
    if (typeof conversationId !== 'string' || !conversationId.trim()) throw new TypeError('A direct conversation ID is required');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Owner Social message pagination is invalid');
    }
    const pair = this.#db().prepare(`
      SELECT d.pair_first_id, d.pair_second_id
      FROM house_social_direct_pairs d
      JOIN conversations c ON c.id = d.conversation_id AND c.kind = 'social_direct'
      WHERE d.conversation_id = :id
        AND d.pair_first_kind = 'resident' AND d.pair_second_kind = 'resident'
        AND (SELECT COUNT(*) FROM house_conversation_participants p
          WHERE p.conversation_id = c.id AND p.status = 'accepted') = 2
        AND EXISTS (SELECT 1 FROM house_conversation_participants p
          WHERE p.conversation_id = c.id AND p.participant_kind = 'resident'
            AND p.participant_id = d.pair_first_id AND p.status = 'accepted')
        AND EXISTS (SELECT 1 FROM house_conversation_participants p
          WHERE p.conversation_id = c.id AND p.participant_kind = 'resident'
            AND p.participant_id = d.pair_second_id AND p.status = 'accepted')
    `).get({ ':id': conversationId });
    if (!pair) throw new Error('Resident direct conversation not found');

    const rows = this.#db().prepare(`
      SELECT id, role, content, metadata, datetime(created_at) AS created_at
      FROM conversation_messages
      WHERE conversation_id = :conversation_id AND role IN ('user','assistant')
      ORDER BY created_at ASC, rowid ASC LIMIT :limit OFFSET :offset
    `).all({ ':conversation_id': conversationId, ':limit': limit, ':offset': offset });
    const participantIds = new Set([pair.pair_first_id, pair.pair_second_id]);
    const messages = rows.map(row => {
      let metadata = null;
      try { metadata = row.metadata ? JSON.parse(row.metadata) : null; } catch {}
      const rawSender = metadata?.sender;
      const senderId = rawSender?.kind === 'resident' && participantIds.has(rawSender.id)
        ? rawSender.id
        : (typeof metadata?.resident_id === 'string' && participantIds.has(metadata.resident_id)
          ? metadata.resident_id : null);
      return {
        id: row.id, role: row.role, content: row.content,
        created_at: row.created_at, sender_resident_id: senderId,
      };
    });
    // This is a read-only transcript operation: do not mark read, emit a
    // conversation event, enqueue a turn, or assemble resident private context.
    this.#recordOwnerInspection(ownerId, 'viewed_resident_direct_transcript', conversationId, messages.length);
    return messages;
  }

  listOwnerResidentDirectInspectionEvents(ownerId = 'house-owner', { limit = 100, offset = 0 } = {}) {
    if (ownerId !== 'house-owner') throw new Error('House owner access is required');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Owner Social inspection pagination is invalid');
    }
    return this.#db().prepare(`
      SELECT id, owner_id, action, conversation_id, message_count,
        datetime(inspected_at) AS inspected_at
      FROM house_social_owner_inspections
      ORDER BY inspected_at DESC, id DESC LIMIT :limit OFFSET :offset
    `).all({ ':limit': limit, ':offset': offset });
  }

  listAuditEvents({ limit = 100, offset = 0 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Social audit pagination is invalid');
    }
    return this.#db().prepare(`
      SELECT id, actor_kind, actor_id, action, target_kind, target_id,
        request_id, relationship_id, details,
        datetime(created_at) AS created_at
      FROM house_social_audit_events
      ORDER BY created_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':limit': limit, ':offset': offset })
      .map(row => ({ ...row, details: JSON.parse(row.details) }));
  }
}
