import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApiAuthentication, verifyOwnerApiKey } from '../src/security/owner-api-key.js';

const key = 'test-only-house-owner-key-with-more-than-32-characters';

test('accepts the configured owner key', () => {
  assert.equal(verifyOwnerApiKey(key, key), true);
  assert.deepEqual(ownerApiAuthentication(key, key), { authenticated: true, principal: 'owner' });
});

test('rejects absent, incorrect, and unconfigured credentials', () => {
  assert.equal(verifyOwnerApiKey(key, undefined), false);
  assert.equal(verifyOwnerApiKey(key, 'wrong'), false);
  assert.equal(ownerApiAuthentication(key, 'wrong').statusCode, 401);
  assert.equal(ownerApiAuthentication(undefined, key).statusCode, 503);
  assert.equal(ownerApiAuthentication('short', key).statusCode, 503);
});

test('rejects an empty configured key and empty supplied key', () => {
  assert.equal(verifyOwnerApiKey('', ''), false);
  assert.equal(verifyOwnerApiKey(key, ''), false);
});
