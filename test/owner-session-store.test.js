import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnerSessionStore } from '../src/security/owner-session-store.js';

test('creates opaque sessions and validates them until expiry', () => {
  let now = 1000;
  const store = new OwnerSessionStore({ ttlMs: 500, now: () => now, createToken: () => 'opaque-session-token' });
  const token = store.create();
  assert.equal(token, 'opaque-session-token');
  assert.equal(store.isValid(token), true);
  now = 1500;
  assert.equal(store.isValid(token), false);
});

test('revokes sessions and rejects unknown or malformed tokens', () => {
  const store = new OwnerSessionStore({ createToken: () => 'session-a' });
  const token = store.create();
  assert.equal(store.isValid(token), true);
  assert.equal(store.revoke(token), true);
  assert.equal(store.isValid(token), false);
  assert.equal(store.isValid('unknown'), false);
  assert.equal(store.isValid(null), false);
});

test('prunes expired sessions when issuing a new session', () => {
  let now = 0;
  let sequence = 0;
  const store = new OwnerSessionStore({
    ttlMs: 10,
    now: () => now,
    createToken: () => `session-${++sequence}`
  });
  const first = store.create();
  now = 10;
  const second = store.create();
  assert.equal(store.isValid(first), false);
  assert.equal(store.isValid(second), true);
  assert.equal(store.sessions.size, 1);
});
