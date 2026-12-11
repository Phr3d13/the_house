import test from 'node:test';
import assert from 'node:assert/strict';
import { LoginRateLimiter } from '../src/security/login-rate-limiter.js';

test('owner login limiter blocks repeated failures and resets after its window', () => {
  let now = 1_000;
  const limiter = new LoginRateLimiter({ maxFailures: 3, windowMs: 1_000, now: () => now });

  assert.equal(limiter.getStatus('127.0.0.1').allowed, true);
  limiter.recordFailure('127.0.0.1');
  limiter.recordFailure('127.0.0.1');
  assert.equal(limiter.getStatus('127.0.0.1').allowed, true);
  const blocked = limiter.recordFailure('127.0.0.1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retry_after_ms, 1_000);

  assert.equal(limiter.getStatus('192.168.1.2').allowed, true);
  now += 1_001;
  assert.equal(limiter.getStatus('127.0.0.1').allowed, true);
});

test('successful owner login can clear only its own address bucket', () => {
  const limiter = new LoginRateLimiter({ maxFailures: 1, windowMs: 10_000 });
  limiter.recordFailure('client-a');
  limiter.recordFailure('client-b');
  limiter.reset('client-a');
  assert.equal(limiter.getStatus('client-a').allowed, true);
  assert.equal(limiter.getStatus('client-b').allowed, false);
});

test('owner login limiter bounds the number of retained address buckets', () => {
  const limiter = new LoginRateLimiter({ maxFailures: 1, windowMs: 10_000, maxEntries: 2 });
  limiter.recordFailure('a');
  limiter.recordFailure('b');
  limiter.recordFailure('c');
  assert.equal(limiter.failures.size, 2);
  assert.equal(limiter.getStatus('a').allowed, true);
});
