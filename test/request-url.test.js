import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequestTarget } from '../src/http/request-url.js';

test('parses paths and ordinary query values', () => {
  assert.deepEqual(
    parseRequestTarget('/api/v1/residents?limit=10&sort=recent'),
    { pathname: '/api/v1/residents', query: Object.assign(Object.create(null), { limit: '10', sort: 'recent' }) }
  );
});

test('preserves duplicate query values as arrays', () => {
  const result = parseRequestTarget('/search?tag=one&tag=two&tag=three');
  assert.equal(result.pathname, '/search');
  assert.deepEqual(result.query.tag, ['one', 'two', 'three']);
});

test('does not allow prototype-like query keys to mutate the query object', () => {
  const result = parseRequestTarget('/?__proto__=polluted&constructor=value');
  assert.equal(Object.getPrototypeOf(result.query), null);
  assert.equal(result.query.__proto__, 'polluted');
  assert.equal(result.query.constructor, 'value');
});

test('supports absolute-form request targets without changing the path', () => {
  const result = parseRequestTarget('http://house.local/api/health?check=1');
  assert.equal(result.pathname, '/api/health');
  assert.equal(result.query.check, '1');
});
