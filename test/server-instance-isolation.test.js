import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseServer } from '../src/server.js';

function makeTestServer(options = {}) {
  return new HouseServer({
    host: '127.0.0.1',
    tlsEnabled: false,
    allowInsecureRemote: false,
    secureCookies: false,
    ollamaDbCatalogAutoRefresh: false,
    ...options,
  });
}

test('each HouseServer owns isolated tool, schedule, and executor services', () => {
  const first = makeTestServer({ host: '127.0.0.1', dataDir: '/tmp/house-instance-a' });
  const second = makeTestServer({ host: '127.0.0.1', dataDir: '/tmp/house-instance-b' });

  // Local-first deployments must not listen on every network interface unless
  // the operator explicitly opts in.
  assert.equal(first.host, '127.0.0.1');
  assert.throws(() => makeTestServer({ host: '0.0.0.0' }), /refuses a non-loopback HTTP bind/);
  assert.equal(makeTestServer({ ownerApiKey: 'test-owner-key-that-is-long-enough-123456' }).ownerApiKey,
    'test-owner-key-that-is-long-enough-123456');

  assert.notEqual(first.ownerSessions, second.ownerSessions);
  assert.equal(makeTestServer({ secureCookies: true }).secureCookies, true);

  assert.notEqual(first.toolRegistry, second.toolRegistry);
  assert.notEqual(first.toolExecutor, second.toolExecutor);
  assert.notEqual(first.scheduleRegistry, second.scheduleRegistry);
  assert.notEqual(first.actionScheduler, second.actionScheduler);

  assert.equal(first.toolExecutor.toolRegistry, first.toolRegistry);
  assert.equal(second.toolExecutor.toolRegistry, second.toolRegistry);
  assert.equal(first.actionScheduler.toolExecutor, first.toolExecutor);
  assert.equal(second.actionScheduler.toolExecutor, second.toolExecutor);
  assert.equal(first.actionScheduler.scheduleRegistry, first.scheduleRegistry);
  assert.equal(second.actionScheduler.scheduleRegistry, second.scheduleRegistry);
});
