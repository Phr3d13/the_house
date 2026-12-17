import { randomUUID } from 'node:crypto';

const ACTOR_KINDS = new Set(['user', 'resident']);
const PROFILE_VISIBILITIES = new Set(['private', 'local']);
const REQUEST_POLICIES = new Set(['open', 'contacts_only', 'closed']);
const REQUEST_STATUSES = new Set(['pending', 'accepted', 'declined', 'withdrawn', 'blocked']);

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
 * This service deliberately operates on existing House user/resident IDs.
 * It never creates resident or user identities, exposes resident-home data,
 * sends messages, or trusts an actor ID supplied as the acting principal.
 */
export class HouseSocialService {
  constructor(storage, options = {}) {
    if (!storage || typeof storage.getHouseUser !== 'function' ||
        typeof storage.getResident !== 'function') {
      throw new TypeError('HouseSocialService requires initialized House storage');
    }
    this.storage = storage;
    this.maxRequestsPerHour = options.maxRequestsPerHour ?? 20;
    this.now = options.now ?? (() => new Date().toISOString());
    this.createId = options.createId ?? randomUUID;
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
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
      throw error;
    }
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

  #actorDisplayName(actor) {
    if (actor.kind === 'user') {
      return this.storage.getHouseUser(actor.id)?.display_name || 'House user';
    }
    return this.storage.getResident(actor.id)?.name || 'House resident';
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

  listContactRequests(actorInput, {
    direction = 'incoming', status = 'pending', limit = 50, offset = 0,
  } = {}) {
    const actor = this.#normalizeActor(actorInput);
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
        message, status, created_at, updated_at, decided_at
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
    const recipient = this.#normalizeActor(targetInput);
    if (requester.kind === recipient.kind && requester.id === recipient.id) {
      throw new Error('An actor cannot send a contact request to itself');
    }
    if (typeof message !== 'string' || message.length > 500) {
      throw new TypeError('Contact request message must be text no longer than 500 characters');
    }
    const pair = this.#pairParams(requester, recipient);

    return this.#transaction(() => {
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
           message, status, created_at, updated_at)
        VALUES (:id, :requester_kind, :requester_id, :recipient_kind, :recipient_id,
           :pair_first_kind, :pair_first_id, :pair_second_kind, :pair_second_id,
           :message, 'pending', :now, :now)
      `).run({
        ':id': id, ':requester_kind': requester.kind, ':requester_id': requester.id,
        ':recipient_kind': recipient.kind, ':recipient_id': recipient.id,
        ':pair_first_kind': pair.pair_first_kind, ':pair_first_id': pair.pair_first_id,
        ':pair_second_kind': pair.pair_second_kind, ':pair_second_id': pair.pair_second_id,
        ':message': message.trim(), ':now': now,
      });
      this.#recordAudit(requester, 'contact_request_sent', recipient, {}, id);
      const row = this.#db().prepare(
        'SELECT * FROM house_social_contact_requests WHERE id = :id'
      ).get({ ':id': id });
      return { created: true, request: this.#requestView(row, requester) };
    });
  }

  respondToContactRequest(actorInput, requestId, decision) {
    const actor = this.#normalizeActor(actorInput);
    if (typeof requestId !== 'string' || !requestId.trim()) {
      throw new TypeError('A contact request ID is required');
    }
    if (!['accept', 'decline'].includes(decision)) {
      throw new TypeError('Decision must be accept or decline');
    }

    return this.#transaction(() => {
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
      return {
        decision,
        request_id: requestId,
        relationship,
      };
    });
  }

  withdrawContactRequest(actorInput, requestId) {
    const actor = this.#normalizeActor(actorInput);
    if (typeof requestId !== 'string' || !requestId.trim()) {
      throw new TypeError('A contact request ID is required');
    }
    return this.#transaction(() => {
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
      return { request_id: requestId, decision: 'withdrawn' };
    });
  }

  removeContact(actorInput, targetInput) {
    const actor = this.#normalizeActor(actorInput);
    const target = this.#normalizeActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) {
      throw new Error('An actor cannot remove itself as a contact');
    }
    return this.#transaction(() => {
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
      return { removed: true, relationship_id: relationship.id };
    });
  }

  blockActor(actorInput, targetInput) {
    const actor = this.#normalizeActor(actorInput);
    const target = this.#normalizeActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) {
      throw new Error('An actor cannot block itself');
    }
    return this.#transaction(() => {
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
      this.#recordAudit(actor, 'actor_blocked', target, {
        cancelled_pending_requests: pending.length,
        ended_relationship: Boolean(relationship),
      }, null, relationship?.id || null);
      return { blocked: true, cancelled_pending_requests: pending.length };
    });
  }

  unblockActor(actorInput, targetInput) {
    const actor = this.#normalizeActor(actorInput);
    const target = this.#normalizeActor(targetInput);
    if (actor.kind === target.kind && actor.id === target.id) {
      throw new Error('An actor cannot unblock itself');
    }
    return this.#transaction(() => {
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
      if (removed) this.#recordAudit(actor, 'actor_unblocked', target);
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
