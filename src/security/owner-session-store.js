import { randomBytes } from 'node:crypto';

/**
 * Ephemeral owner browser sessions. Session tokens are random, opaque, and
 * intentionally invalidated when the House process restarts.
 */
export class OwnerSessionStore {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? 8 * 60 * 60 * 1000;
    this.now = options.now ?? Date.now;
    this.createToken = options.createToken ?? (() => randomBytes(32).toString('base64url'));
    this.sessions = new Map();
  }

  create() {
    const now = this.now();
    this.prune(now);
    const token = this.createToken();
    this.sessions.set(token, now + this.ttlMs);
    return token;
  }

  isValid(token) {
    if (typeof token !== 'string' || token.length === 0) return false;
    const expiresAt = this.sessions.get(token);
    if (!expiresAt) return false;
    if (expiresAt <= this.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  revoke(token) {
    if (typeof token !== 'string') return false;
    return this.sessions.delete(token);
  }

  prune(now = this.now()) {
    for (const [token, expiresAt] of this.sessions) {
      if (expiresAt <= now) this.sessions.delete(token);
    }
  }
}
