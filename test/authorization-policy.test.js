import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorize,
  createOwnerPrincipal,
  createOwnerParticipantPrincipal,
  createResidentPrincipal,
  createServicePrincipal,
  isHousePrincipal,
} from '../src/security/authorization.js';

test('untrusted objects and absent principals are unauthenticated', () => {
  assert.equal(isHousePrincipal({ kind: 'owner', subjectId: 'house-owner' }), false);
  assert.equal(authorize(null, 'resident:read', { residentId: 'a' }).statusCode, 401);
  assert.equal(authorize({ kind: 'owner' }, 'house:admin').allowed, false);
});

test('owner principal may administer House resources', () => {
  const owner = createOwnerPrincipal();
  assert.equal(authorize(owner, 'resident:write', { residentId: 'resident-a' }).allowed, true);
  assert.equal(authorize(owner, 'shared-conversation:archive').allowed, true);
});

test('resident principal is bound to its canonical resident identity', () => {
  const resident = createResidentPrincipal('resident-a');
  assert.equal(authorize(resident, 'resident:read', { residentId: 'resident-a' }).allowed, true);
  const denied = authorize(resident, 'resident:read', { residentId: 'resident-b' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.statusCode, 403);
  assert.equal(authorize(resident, 'resident:write', { residentId: 'resident-b' }).reason, 'resident_scope_violation');
});

test('resident can use only explicitly shared conversation membership', () => {
  const resident = createResidentPrincipal('resident-a');
  assert.equal(authorize(resident, 'shared-conversation:read', { isMember: true }).allowed, true);
  assert.equal(authorize(resident, 'shared-conversation:write', { isMember: false }).allowed, false);
  assert.equal(authorize(resident, 'shared-conversation:archive', { isMember: true }).allowed, false);
});

test('service principal is limited to explicitly granted capabilities', () => {
  const service = createServicePrincipal('runtime', ['resident:conversation:write']);
  assert.equal(authorize(service, 'resident:conversation:write').allowed, true);
  assert.equal(authorize(service, 'house:admin').allowed, false);
});

test('owner-linked participant principal can participate without administrator or resident-home authority', () => {
  const participant = createOwnerParticipantPrincipal();
  assert.equal(isHousePrincipal(participant), true);
  assert.equal(participant.kind, 'owner-participant');
  assert.equal(participant.subjectId, 'house-owner');
  assert.equal(participant.capabilities.includes('house:admin'), false);

  assert.equal(authorize(participant, 'room:read', { isCommonRoom: true }).allowed, true);
  assert.equal(authorize(participant, 'room:read', { isMember: true }).allowed, true);
  assert.equal(authorize(participant, 'room:read', { isMember: false }).allowed, false);
  assert.equal(authorize(participant, 'conversation:write', { isMember: true }).allowed, true);
  assert.equal(authorize(participant, 'conversation:read', { isMember: false }).allowed, false);

  // Even a mistakenly supplied grant cannot turn the participant persona into
  // a route to resident-private resources. Admin authority remains separate.
  assert.equal(authorize(participant, 'resident:read', { hasResidentGrant: true }).allowed, false);
  assert.equal(authorize(participant, 'resident:conversation:write', { hasResidentGrant: true }).allowed, false);
  assert.equal(authorize(participant, 'shared-conversation:read', { isMember: true }).allowed, false);
  assert.equal(authorize(participant, 'house:admin').allowed, false);
});
