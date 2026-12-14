import { randomBytes } from 'node:crypto';

/**
 * Process-local user browser sessions. Tokens are opaque and invalidated when
 * House restarts. Persisted API keys remain the durable credential; a browser
 * receives only a short-lived session cookie after successful key exchange.
 */
export class UserSessionStore {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? 8 * 60 * 60 * 1000;
    this.now = options.now ?? Date.now;
    this.createToken = options.createToken ?? (() => randomBytes(32).toString('base64url'));
    this.sessions = new Map();
  }

  create(userId) {
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new TypeError('A user ID is required for a user session');
    }
    const now = this.now();
    this.prune(now);
    const token = this.createToken();
    this.sessions.set(token, { userId, expiresAt: now + this.ttlMs });
    return token;
  }

  get(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(token);
      return null;
    }
    return { userId: session.userId, expiresAt: session.expiresAt };
  }

  isValid(token) {
    return Boolean(this.get(token));
  }

  revoke(token) {
    if (typeof token !== 'string') return false;
    return this.sessions.delete(token);
  }

  revokeUser(userId) {
    let revoked = 0;
    for (const [token, session] of this.sessions) {
      if (session.userId === userId) {
        this.sessions.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  prune(now = this.now()) {
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }
  }
}
