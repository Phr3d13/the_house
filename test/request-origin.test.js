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
