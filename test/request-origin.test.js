import test from 'node:test';
import assert from 'node:assert/strict';
import { isSameHouseOrigin } from '../src/security/request-origin.js';

test('accepts only the exact House host and expected transport', () => {
  assert.equal(isSameHouseOrigin('http://127.0.0.1:8000', '127.0.0.1:8000'), true);
  assert.equal(isSameHouseOrigin('https://house.example', 'house.example', true), true);
  assert.equal(isSameHouseOrigin('http://127.0.0.1:8000', '127.0.0.1:8000', true), false);
});

test('rejects foreign, malformed, and missing origins', () => {
  assert.equal(isSameHouseOrigin('https://attacker.example', 'house.example', true), false);
  assert.equal(isSameHouseOrigin('not a URL', 'house.example', true), false);
  assert.equal(isSameHouseOrigin(undefined, 'house.example', true), false);
  assert.equal(isSameHouseOrigin('https://house.example', '', true), false);
});

import { isAllowedRequestOrigin } from '../src/security/request-origin.js';

test('allows non-browser clients that omit Origin', () => {
  assert.equal(isAllowedRequestOrigin(undefined, 'localhost:8000'), true);
});

test('allows exact same-origin browser requests regardless of host casing', () => {
  assert.equal(isAllowedRequestOrigin('http://localhost:8000', 'localhost:8000'), true);
  assert.equal(isAllowedRequestOrigin('http://localhost:8000', 'LOCALHOST:8000'), true);
});

test('rejects cross-origin and malformed browser requests', () => {
  assert.equal(isAllowedRequestOrigin('https://attacker.example', 'localhost:8000'), false);
  assert.equal(isAllowedRequestOrigin('not a URL', 'localhost:8000'), false);
});

test('requires HTTPS origin when secure transport is configured', () => {
  assert.equal(isAllowedRequestOrigin('http://localhost:8000', 'localhost:8000', true), false);
  assert.equal(isAllowedRequestOrigin('https://localhost:8000', 'localhost:8000', true), true);
});
