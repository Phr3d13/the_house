import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const DEFAULT_HEARTBEAT_SECONDS = 30;
const MAX_ACTIVE_ENROLLMENT_KEYS = 10;
const MAX_CAPABILITIES_BYTES = 64 * 1024;
const ALLOWED_PLATFORMS = new Set(['linux', 'windows', 'darwin']);
const ALLOWED_AVAILABILITY = new Set(['available', 'busy', 'paused', 'unavailable']);

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

function text(value, field, maxLength, { required = true } = {}) {
  if (value === undefined || value === null) {
    if (!required) return '';
    throw new TypeError(`Model Space ${field} is required`);
  }
  if (typeof value !== 'string') throw new TypeError(`Model Space ${field} must be text`);
  const normalized = value.trim();
  if ((required && !normalized) || normalized.length > maxLength) {
    throw new TypeError(`Model Space ${field} must contain ${required ? '1–' : 'at most '}${maxLength} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new TypeError(`Model Space ${field} contains a control character`);
  }
  return normalized;
}

function normalizeCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Model Space capabilities must be a JSON object');
  }
  let serialized;
  try { serialized = JSON.stringify(value); }
  catch { throw new TypeError('Model Space capabilities must be valid JSON data'); }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_CAPABILITIES_BYTES) {
    throw new TypeError('Model Space capabilities exceed the 64 KiB limit');
  }
  return serialized;
}

function normalizeVersion(value) {
  const version = text(value, 'worker version', 64);
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(version)) {
    throw new TypeError('Model Space worker version contains unsupported characters');
  }
  return version;
}

function normalizeAvailability(value = 'available') {
  if (typeof value !== 'string' || !ALLOWED_AVAILABILITY.has(value)) {
    throw new TypeError('Model Space availability is invalid');
  }
  return value;
}

function normalizeEnrollmentNode(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Model Space node details are required');
  }
  const platform = text(input.platform, 'platform', 16);
  if (!ALLOWED_PLATFORMS.has(platform)) throw new TypeError('Model Space platform is not supported');
  const architecture = text(input.architecture, 'architecture', 32);
  if (!/^[a-zA-Z0-9_-]+$/.test(architecture)) {
    throw new TypeError('Model Space architecture contains unsupported characters');
  }
  return {
    name: text(input.name, 'node name', 128),
    workerVersion: normalizeVersion(input.worker_version),
    platform,
    architecture,
    availability: normalizeAvailability(input.availability),
    capabilities: normalizeCapabilities(input.capabilities),
  };
}

function normalizeHeartbeat(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Model Space heartbeat body is required');
  }
  const activeJobs = input.active_jobs === undefined ? 0 : input.active_jobs;
  if (!Number.isSafeInteger(activeJobs) || activeJobs < 0 || activeJobs > 100_000) {
    throw new TypeError('Model Space active_jobs must be a non-negative safe integer');
  }
  return {
    workerVersion: normalizeVersion(input.worker_version),
    availability: normalizeAvailability(input.availability),
    activeJobs,
    capabilities: normalizeCapabilities(input.capabilities),
  };
}

/**
 * Stores owner-enrolled compute nodes and their latest hardware observations.
 * It deliberately does not reserve resources or grant workers access to House
 * conversations, memories, resident tools, or owner credentials.
 */
export class ModelSpaceRegistry {
  constructor({ storage, now = () => new Date() } = {}) {
    if (!storage || typeof storage.getDatabase !== 'function') {
      throw new TypeError('ModelSpaceRegistry requires House database storage');
    }
    if (typeof now !== 'function') throw new TypeError('ModelSpaceRegistry now must be a function');
    this.storage = storage;
    this.now = now;
    this.sessions = new Map();
  }

  #database() {
    const db = this.storage.getDatabase();
    if (!db) throw new Error('Model Space storage is not initialized');
    return db;
  }

  #currentDate() {
    const value = this.now();
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError('Model Space clock returned an invalid date');
    return date;
  }

  createEnrollmentKey({ label = '', expiresInSeconds = 900 } = {}) {
    if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 3600) {
      throw new TypeError('Enrollment key expiry must be between 60 and 3600 seconds');
    }
    const normalizedLabel = text(label, 'enrollment key label', 80, { required: false });
    const db = this.#database();
    const now = this.#currentDate();
    const active = db.prepare(`
      SELECT COUNT(*) AS count FROM model_space_enrollment_keys
      WHERE consumed_at IS NULL AND revoked_at IS NULL
        AND datetime(expires_at) > datetime(:now)
    `).get({ ':now': now.toISOString() });
    if (Number(active?.count || 0) >= MAX_ACTIVE_ENROLLMENT_KEYS) {
      const error = new Error('The maximum number of active Model Space enrollment keys has been reached');
      error.code = 'MODEL_SPACE_KEY_LIMIT';
      throw error;
    }

    const id = randomUUID();
    const enrollmentKey = randomBytes(32).toString('base64url');
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000).toISOString();
    db.prepare(`
      INSERT INTO model_space_enrollment_keys (id, key_hash, label, created_at, expires_at)
      VALUES (:id, :key_hash, :label, :created_at, :expires_at)
    `).run({
      ':id': id,
      ':key_hash': sha256(enrollmentKey),
      ':label': normalizedLabel,
      ':created_at': createdAt,
      ':expires_at': expiresAt,
    });
    return Object.freeze({ id, enrollment_key: enrollmentKey, label: normalizedLabel, created_at: createdAt, expires_at: expiresAt });
  }

  revokeEnrollmentKey(id) {
    const keyId = text(id, 'enrollment key ID', 128);
    const now = this.#currentDate().toISOString();
    const result = this.#database().prepare(`
      UPDATE model_space_enrollment_keys SET revoked_at = :now
      WHERE id = :id AND consumed_at IS NULL AND revoked_at IS NULL
    `).run({ ':id': keyId, ':now': now });
    return Number(result.changes) === 1;
  }

  enroll(input = {}) {
    const enrollmentKey = typeof input?.enrollment_key === 'string' ? input.enrollment_key.trim() : '';
    if (enrollmentKey.length < 32 || enrollmentKey.length > 4096) return null;
    const node = normalizeEnrollmentNode(input.node);
    const db = this.#database();
    const now = this.#currentDate().toISOString();
    const nodeId = randomUUID();
    const nodeToken = randomBytes(32).toString('base64url');

    db.exec('BEGIN IMMEDIATE');
    try {
      const key = db.prepare(`
        SELECT id FROM model_space_enrollment_keys
        WHERE key_hash = :key_hash AND consumed_at IS NULL AND revoked_at IS NULL
          AND datetime(expires_at) > datetime(:now)
      `).get({ ':key_hash': sha256(enrollmentKey), ':now': now });
      if (!key) {
        db.exec('ROLLBACK');
        return null;
      }
      db.prepare(`
        INSERT INTO model_space_nodes
          (id, name, worker_version, platform, architecture, availability, enabled,
           token_hash, capabilities, heartbeat_interval_seconds, active_jobs, created_at, updated_at)
        VALUES
          (:id, :name, :worker_version, :platform, :architecture, :availability, 1,
           :token_hash, :capabilities, :heartbeat_interval_seconds, 0, :created_at, :updated_at)
      `).run({
        ':id': nodeId,
        ':name': node.name,
        ':worker_version': node.workerVersion,
        ':platform': node.platform,
        ':architecture': node.architecture,
        ':availability': node.availability,
        ':token_hash': sha256(nodeToken),
        ':capabilities': node.capabilities,
        ':heartbeat_interval_seconds': DEFAULT_HEARTBEAT_SECONDS,
        ':created_at': now,
        ':updated_at': now,
      });
      const consumed = db.prepare(`
        UPDATE model_space_enrollment_keys SET consumed_at = :now, node_id = :node_id
        WHERE id = :id AND consumed_at IS NULL AND revoked_at IS NULL
      `).run({ ':id': key.id, ':node_id': nodeId, ':now': now });
      if (Number(consumed.changes) !== 1) throw new Error('Enrollment key could not be consumed atomically');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return Object.freeze({ node_id: nodeId, node_token: nodeToken, heartbeat_interval_seconds: DEFAULT_HEARTBEAT_SECONDS });
  }

  authenticateNode(nodeId, token) {
    const id = text(nodeId, 'node ID', 128);
    if (typeof token !== 'string' || token.length < 32 || token.length > 4096) return null;
    const db = this.#database();
    const row = db.prepare(`
      SELECT id, name, worker_version, platform, architecture, availability, enabled,
             capabilities, token_hash, heartbeat_interval_seconds
      FROM model_space_nodes WHERE id = :id AND revoked_at IS NULL
    `).get({ ':id': id });
    if (!row || typeof row.token_hash !== 'string') return null;
    const suppliedHash = Buffer.from(sha256(token), 'hex');
    const storedHash = Buffer.from(row.token_hash, 'hex');
    if (suppliedHash.length !== storedHash.length || !timingSafeEqual(suppliedHash, storedHash)) return null;
    let capabilities = {};
    try {
      capabilities = JSON.parse(row.capabilities || '{}');
    } catch {
      capabilities = {};
    }
    return Object.freeze({
      id: row.id,
      name: row.name,
      worker_version: row.worker_version,
      platform: row.platform,
      architecture: row.architecture,
      availability: row.availability,
      enabled: Number(row.enabled) === 1,
      capabilities,
      heartbeat_interval_seconds: Number(row.heartbeat_interval_seconds) || DEFAULT_HEARTBEAT_SECONDS,
    });
  }

  attachSession(nodeId, token, session) {
    if (!session || typeof session.close !== 'function') {
      throw new TypeError('Model Space session must expose close()');
    }
    const node = this.authenticateNode(nodeId, token);
    if (!node || !node.enabled) return false;
    const previous = this.sessions.get(node.id);
    if (previous && previous !== session) void previous.close(new Error('Replaced by a newer worker connection'));
    this.sessions.set(node.id, session);
    return true;
  }

  detachSession(nodeId, session) {
    const id = text(nodeId, 'node ID', 128);
    if (session === undefined || this.sessions.get(id) === session) {
      this.sessions.delete(id);
      return true;
    }
    return false;
  }

  getSession(nodeId) {
    return this.sessions.get(String(nodeId)) || null;
  }

  async closeSessions(reason = new Error('House is closing Model Space worker connections')) {
    const entries = [...this.sessions.entries()];
    for (const [nodeId, session] of entries) this.detachSession(nodeId, session);
    await Promise.all(entries.map(([, session]) => session.close(reason)));
    return entries.length;
  }

  listAvailableRemoteModels() {
    const profiles = new Map();
    for (const [nodeId, session] of this.sessions.entries()) {
      if (!session || session.closed || !session.ready) continue;
      const capabilities = session.capabilities && typeof session.capabilities === 'object'
        ? session.capabilities : {};
      const runtimes = capabilities.runtimes && typeof capabilities.runtimes === 'object'
        ? capabilities.runtimes : {};
      const runtime = runtimes.house || runtimes.ollama;
      const models = Array.isArray(runtime?.installed_models) ? runtime.installed_models : [];
      for (const model of models) {
        const modelId = typeof model?.name === 'string' ? model.name.trim() : '';
        if (!modelId) continue;
        const existing = profiles.get(modelId);
        const capabilitiesList = Array.isArray(model?.capabilities)
          ? model.capabilities.filter(value => typeof value === 'string' && value.trim())
          : [];
        const candidate = {
          provider_id: 'model-space',
          model_id: modelId,
          size_bytes: Number.isSafeInteger(model?.size_bytes) ? model.size_bytes : null,
          loaded: model?.loaded === true,
          capabilities: [...new Set(capabilitiesList)],
          worker_node_id: nodeId,
        };
        if (!existing ||
            Number(candidate.loaded) > Number(existing.loaded) ||
            ((candidate.size_bytes ?? Number.MAX_SAFE_INTEGER) < (existing.size_bytes ?? Number.MAX_SAFE_INTEGER))) {
          profiles.set(modelId, candidate);
        } else {
          existing.capabilities = [...new Set([...existing.capabilities, ...candidate.capabilities])];
        }
      }
    }
    return [...profiles.values()].sort((left, right) =>
      Number(right.loaded) - Number(left.loaded) ||
      (left.size_bytes ?? Number.MAX_SAFE_INTEGER) - (right.size_bytes ?? Number.MAX_SAFE_INTEGER) ||
      left.model_id.localeCompare(right.model_id)
    );
  }

  findSessionForModel(modelId) {
    const candidates = [...this.sessions.values()]
      .filter(session => session && session.ready && !session.closed && session.activeJobs === 0 && session.supportsModel(modelId));
    candidates.sort((left, right) =>
      String(left.lastMessageAt || '').localeCompare(String(right.lastMessageAt || '')) ||
      String(left.nodeId).localeCompare(String(right.nodeId))
    );
    return candidates[0] || null;
  }

  heartbeat(nodeId, token, input = {}) {
    const id = text(nodeId, 'node ID', 128);
    if (typeof token !== 'string' || token.length < 32 || token.length > 4096) return null;
    const db = this.#database();
    const row = db.prepare(`
      SELECT token_hash, enabled, revoked_at, heartbeat_interval_seconds
      FROM model_space_nodes WHERE id = :id
    `).get({ ':id': id });
    if (!row || row.revoked_at || typeof row.token_hash !== 'string') return null;
    const suppliedHash = Buffer.from(sha256(token), 'hex');
    const storedHash = Buffer.from(row.token_hash, 'hex');
    if (suppliedHash.length !== storedHash.length || !timingSafeEqual(suppliedHash, storedHash)) return null;

    const interval = Number(row.heartbeat_interval_seconds) || DEFAULT_HEARTBEAT_SECONDS;
    if (Number(row.enabled) !== 1) {
      return Object.freeze({ enabled: false, heartbeat_interval_seconds: interval });
    }
    const heartbeat = normalizeHeartbeat(input);
    const now = this.#currentDate().toISOString();
    const result = db.prepare(`
      UPDATE model_space_nodes
      SET worker_version = :worker_version, availability = :availability,
          active_jobs = :active_jobs, capabilities = :capabilities,
          last_seen_at = :last_seen_at, updated_at = :updated_at
      WHERE id = :id AND token_hash = :token_hash AND enabled = 1 AND revoked_at IS NULL
    `).run({
      ':id': id,
      ':token_hash': row.token_hash,
      ':worker_version': heartbeat.workerVersion,
      ':availability': heartbeat.availability,
      ':active_jobs': heartbeat.activeJobs,
      ':capabilities': heartbeat.capabilities,
      ':last_seen_at': now,
      ':updated_at': now,
    });
    if (Number(result.changes) !== 1) return null;
    return Object.freeze({ enabled: true, heartbeat_interval_seconds: interval });
  }

  setNodeEnabled(id, enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('Model Space enabled state must be boolean');
    const nodeId = text(id, 'node ID', 128);
    const result = this.#database().prepare(`
      UPDATE model_space_nodes SET enabled = :enabled, updated_at = :updated_at
      WHERE id = :id AND revoked_at IS NULL
    `).run({ ':id': nodeId, ':enabled': enabled ? 1 : 0, ':updated_at': this.#currentDate().toISOString() });
    if (Number(result.changes) === 1 && !enabled) {
      const session = this.sessions.get(nodeId);
      this.sessions.delete(nodeId);
      if (session) void session.close(new Error('House disabled this worker'));
    }
    return Number(result.changes) === 1;
  }

  revokeNode(id) {
    const nodeId = text(id, 'node ID', 128);
    const now = this.#currentDate().toISOString();
    const result = this.#database().prepare(`
      UPDATE model_space_nodes
      SET enabled = 0, token_hash = NULL, revoked_at = :revoked_at, updated_at = :updated_at
      WHERE id = :id AND revoked_at IS NULL
    `).run({ ':id': nodeId, ':revoked_at': now, ':updated_at': now });
    if (Number(result.changes) === 1) {
      const session = this.sessions.get(nodeId);
      this.sessions.delete(nodeId);
      if (session) void session.close(new Error('House revoked this worker'));
    }
    return Number(result.changes) === 1;
  }

  listNodes() {
    const now = this.#currentDate().getTime();
    const rows = this.#database().prepare(`
      SELECT id, name, worker_version, platform, architecture, availability, enabled,
             capabilities, heartbeat_interval_seconds, active_jobs, created_at,
             last_seen_at, updated_at, revoked_at
      FROM model_space_nodes ORDER BY created_at DESC, id ASC LIMIT 200
    `).all();
    return rows.map(row => {
      let capabilities = {};
      try { capabilities = JSON.parse(row.capabilities || '{}'); } catch {}
      const lastSeen = Date.parse(row.last_seen_at || '');
      const enabled = Number(row.enabled) === 1;
      const revoked = Boolean(row.revoked_at);
      const interval = Number(row.heartbeat_interval_seconds) || DEFAULT_HEARTBEAT_SECONDS;
      const ageMs = now - lastSeen;
      const online = enabled && !revoked && Number.isFinite(lastSeen) &&
        ageMs >= -60_000 && ageMs <= interval * 3 * 1000;
      return {
        id: row.id, name: row.name, worker_version: row.worker_version,
        platform: row.platform, architecture: row.architecture,
        availability: row.availability, enabled,
        status: revoked ? 'revoked' : !enabled ? 'disabled' : online ? 'online' : 'offline',
        active_jobs: Number(row.active_jobs) || 0,
        heartbeat_interval_seconds: interval, capabilities,
        created_at: row.created_at, last_seen_at: row.last_seen_at,
        updated_at: row.updated_at, revoked_at: row.revoked_at,
      };
    });
  }

  listEnrollmentKeys() {
    const now = this.#currentDate().getTime();
    return this.#database().prepare(`
      SELECT id, label, created_at, expires_at, consumed_at, revoked_at, node_id
      FROM model_space_enrollment_keys ORDER BY created_at DESC, id ASC LIMIT 100
    `).all().map(row => ({
      ...row,
      status: row.revoked_at ? 'revoked' : row.consumed_at ? 'used'
        : Date.parse(row.expires_at) <= now ? 'expired' : 'active',
    }));
  }

  getSnapshot() {
    return Object.freeze({
      heartbeat_interval_seconds: DEFAULT_HEARTBEAT_SECONDS,
      enrollment_key_limit: MAX_ACTIVE_ENROLLMENT_KEYS,
      nodes: this.listNodes(),
      enrollment_keys: this.listEnrollmentKeys(),
    });
  }
}
