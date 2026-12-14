import test from 'node:test';
import assert from 'node:assert/strict';
import { HumanInteractionRegistry } from '../src/turn/human-interaction-registry.js';

test('human interaction leases aggregate across tabs and renew independently', () => {
  let now = Date.parse('2026-12-14T16:00:00.000Z');
  const registry = new HumanInteractionRegistry({ now: () => now });
  const owner = { kind: 'owner' };

  registry.renew({
    lease_id: 'tab-session-0001',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal: owner,
  });
  registry.renew({
    lease_id: 'tab-session-0002',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal: owner,
  });

  assert.equal(registry.hasActiveForResident('resident-a'), true);
  assert.equal(registry.getResidentLeaseCount('resident-a'), 2);
  const released = registry.release({ lease_id: 'tab-session-0001', principal: owner });
  assert.equal(released.released, true);
  assert.equal(released.active_leases, 1);
  assert.equal(registry.hasActiveForResident('resident-a'), true);
});

test('human interaction leases expire after missed heartbeats and can be recreated', () => {
  let now = 10_000;
  const registry = new HumanInteractionRegistry({ now: () => now, ttlMs: 10_000 });
  const principal = { kind: 'user', subjectId: 'user-1' };
  registry.renew({
    lease_id: 'tab-session-0001',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal,
  });
  now += 10_001;
  assert.equal(registry.hasActiveForResident('resident-a'), false);
  assert.equal(registry.getStats().active_leases, 0);
});

test('human interaction lease IDs cannot be stolen or moved to another conversation', () => {
  const registry = new HumanInteractionRegistry();
  registry.renew({
    lease_id: 'tab-session-0001',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal: { kind: 'owner' },
  });
  assert.throws(() => registry.release({
    lease_id: 'tab-session-0001',
    principal: { kind: 'user', subjectId: 'user-1' },
  }), /another principal/);
  assert.throws(() => registry.renew({
    lease_id: 'tab-session-0001',
    resident_id: 'resident-b',
    conversation_id: 'conversation-a',
    principal: { kind: 'owner' },
  }), /cannot change/);
});

test('human interaction registry validates lease limits and principal identity', () => {
  assert.throws(() => new HumanInteractionRegistry({ ttlMs: 1000 }), /TTL/);
  const registry = new HumanInteractionRegistry({ maxLeases: 1 });
  const principal = { kind: 'owner' };
  registry.renew({
    lease_id: 'tab-session-0001',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal,
  });
  assert.throws(() => registry.renew({
    lease_id: 'tab-session-0002',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal,
  }), /capacity/);
  assert.throws(() => registry.renew({
    lease_id: 'bad',
    resident_id: 'resident-a',
    conversation_id: 'conversation-a',
    principal,
  }), /lease ID/);
});
