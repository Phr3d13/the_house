import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-role-lifecycle-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForRoleTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  return { server, baseUrl };
}

function createResident(server, name) {
  return server.storage.createResident({
    id: randomUUID(),
    name,
    system_prompt: 'Test-only resident prompt.',
    state: {},
  });
}

async function request(baseUrl, path, { method = 'GET', body, apiKey = TEST_OWNER_API_KEY } = {}) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

test('schema 1.53 creates durable role, office, appointment, and audit records', () => {
  assert.equal(SCHEMA_VERSION, '1.57.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.53.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_roles/);
  assert.match(migration.up, /CREATE TABLE house_role_offices/);
  assert.match(migration.up, /CREATE TABLE house_role_assignments/);
  assert.match(migration.up, /CREATE TABLE house_role_events/);
});

test('role lifecycle provisions a stable office and restores independent membership on appointment end', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const first = createResident(server, 'Role Holder One');
  const second = createResident(server, 'Role Holder Two');
  const created = await request(baseUrl, 'roles', {
    method: 'POST',
    body: {
      slug: 'house-steward',
      name: 'House Steward',
      description: 'Coordinates institutional follow-through.',
      charter: 'Maintain reliable House operations.',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.success, true);
  const role = created.body.data;
  assert.equal(role.slug, 'house-steward');
  assert.equal(role.status, 'active');
  assert.equal(role.office.room.owner_kind, 'role');
  assert.equal(role.office.room.owner_id, role.id);
  assert.equal(role.office.room.type, 'private');
  const officeId = role.office.room_id;
  const officeName = role.office.room.name;
  assert.equal(server.storage.deleteRoom(officeId), false);

  const duplicate = await request(baseUrl, 'roles', {
    method: 'POST', body: { slug: 'HOUSE-STEWARD', name: 'Duplicate' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, 'ROLE_SLUG_CONFLICT');

  const user = createUser(server, 'role-reader');
  const hiddenList = await request(baseUrl, 'roles', { apiKey: user.key });
  assert.equal(hiddenList.status, 403);
  const forbiddenCreate = await request(baseUrl, 'roles', {
    method: 'POST', apiKey: user.key, body: { slug: 'user-role', name: 'Not allowed' },
  });
  assert.equal(forbiddenCreate.status, 403);

  const priorMembership = server.storage.addRoomMemberForActor(
    officeId, 'resident', first.id, 'member', 'from_acceptance',
  );
  assert.equal(priorMembership.history_access, 'from_acceptance');
  const appointed = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: first.id },
  });
  assert.equal(appointed.status, 201);
  assert.equal(appointed.body.success, true);
  assert.equal(appointed.body.data.already_assigned, false);
  const assignedMembership = server.storage.getRoomMemberForActor(officeId, 'resident', first.id);
  assert.equal(assignedMembership.role, 'admin');
  assert.equal(assignedMembership.history_access, 'all_history');
  assert.equal(assignedMembership.history_access_after_sequence, null);
  assert.equal(server.storage.canManageRoomForActor(officeId, 'resident', first.id), true);
  assert.equal(server.storage.removeRoomMemberForActor(officeId, 'resident', first.id), false);

  const duplicateAppointment = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: first.id },
  });
  assert.equal(duplicateAppointment.status, 200);
  assert.equal(duplicateAppointment.body.data.already_assigned, true);
  const conflictingAppointment = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: second.id },
  });
  assert.equal(conflictingAppointment.status, 409);
  assert.equal(conflictingAppointment.body.code, 'ROLE_ALREADY_ASSIGNED');

  const updated = await request(baseUrl, 'roles/' + role.id, {
    method: 'PATCH', body: { name: 'Senior House Steward', charter: 'Maintain clear institutional continuity.' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.slug, 'house-steward');
  assert.equal(updated.body.data.name, 'Senior House Steward');
  assert.equal(server.storage.getRoom(officeId).name, 'Senior House Steward Office');
  assert.notEqual(server.storage.getRoom(officeId).name, officeName);

  const retireWhileAssigned = await request(baseUrl, 'roles/' + role.id + '/retire', { method: 'POST' });
  assert.equal(retireWhileAssigned.status, 409);
  assert.equal(retireWhileAssigned.body.code, 'ROLE_HAS_ACTIVE_ASSIGNMENT');

  const endedFirst = await request(baseUrl, 'roles/' + role.id + '/assignments/current/end', {
    method: 'POST', body: { reason: 'Appointment concluded.' },
  });
  assert.equal(endedFirst.status, 200);
  assert.equal(endedFirst.body.data.resident_id, first.id);
  assert.equal(endedFirst.body.data.end_reason, 'Appointment concluded.');
  const restored = server.storage.getRoomMemberForActor(officeId, 'resident', first.id);
  assert.equal(restored.role, priorMembership.role);
  assert.equal(restored.history_access, priorMembership.history_access);
  assert.equal(restored.history_access_after_sequence, priorMembership.history_access_after_sequence);
  assert.equal(restored.joined_at, priorMembership.joined_at);

  const officeConversation = server.storage.createConversation({
    resident_id: first.id, room_id: officeId, summary: 'Institutional office history',
  });
  assert.equal(server.storage.isResidentAuthorizedForConversation(first.id, officeConversation.id), true);
  const firstHome = server.storage.getCanonicalRoom('resident_home', 'resident', first.id);
  const firstPrivateConversation = server.storage.createConversation({
    resident_id: first.id, room_id: firstHome.id, summary: 'Personal resident history',
  });

  const secondBeforeAppointment = server.storage.getResident(second.id);
  const appointedSecond = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: second.id },
  });
  assert.equal(appointedSecond.status, 201);
  assert.equal(server.storage.isRoomAccessibleToActor(officeId, 'resident', second.id), true);
  assert.equal(server.storage.isResidentAuthorizedForConversation(second.id, officeConversation.id), true);
  assert.ok(server.storage.listConversations(second.id).some(item => item.id === officeConversation.id));
  assert.ok(server.storage.getConversationParticipants(officeConversation.id)
    .some(item => item.participant_kind === 'resident' && item.participant_id === second.id));
  const secondAfterAppointment = server.storage.getResident(second.id);
  assert.equal(secondAfterAppointment.system_prompt, secondBeforeAppointment.system_prompt);
  assert.deepEqual(secondAfterAppointment.state, secondBeforeAppointment.state);
  const secondHome = server.storage.getCanonicalRoom('resident_home', 'resident', second.id);
  assert.equal(server.storage.isRoomAccessibleToActor(firstHome.id, 'resident', second.id), false);
  assert.equal(server.storage.isRoomAccessibleToActor(secondHome.id, 'resident', first.id), false);
  assert.equal(server.storage.isResidentAuthorizedForConversation(second.id, firstPrivateConversation.id), false);
  assert.equal(server.storage.listConversations(second.id)
    .some(item => item.id === firstPrivateConversation.id), false);

  const endedSecond = await request(baseUrl, 'roles/' + role.id + '/assignments/current/end', { method: 'POST' });
  assert.equal(endedSecond.status, 200);
  assert.equal(server.storage.getRoomMemberForActor(officeId, 'resident', second.id), null);
  assert.equal(server.storage.isRoomAccessibleToActor(officeId, 'resident', second.id), false);
  assert.equal(server.storage.isResidentAuthorizedForConversation(second.id, officeConversation.id), false);
  assert.equal(server.storage.listConversations(second.id).some(item => item.id === officeConversation.id), false);

  const history = await request(baseUrl, 'roles/' + role.id + '/assignments');
  assert.equal(history.status, 200);
  assert.equal(history.body.data.length, 2);
  assert.ok(history.body.data.every(item => item.ended_at));
  const events = await request(baseUrl, 'roles/' + role.id + '/events');
  assert.equal(events.status, 200);
  assert.ok(events.body.data.some(event => event.event_type === 'role_created'));
  assert.ok(events.body.data.some(event => event.event_type === 'resident_assigned'));
  assert.ok(events.body.data.some(event => event.event_type === 'assignment_ended'));

  const retired = await request(baseUrl, 'roles/' + role.id + '/retire', { method: 'POST' });
  assert.equal(retired.status, 200);
  assert.equal(retired.body.data.status, 'retired');
  assert.equal(server.storage.getRoom(officeId).id, officeId);
  assert.equal((await request(baseUrl, 'roles')).body.data.length, 0);
  assert.equal((await request(baseUrl, 'roles?include_retired=true')).body.data.length, 1);
  const reappointRetired = await request(baseUrl, 'roles/' + role.id + '/assignments', {
    method: 'POST', body: { resident_id: first.id },
  });
  assert.equal(reappointRetired.status, 409);
  assert.equal(reappointRetired.body.code, 'ROLE_RETIRED');
});

test('deleting a resident ends the appointment but retains its historical record and office', async t => {
  const { server } = await startIsolatedServer(t);
  const resident = createResident(server, 'Departing Role Holder');
  const role = server.storage.createRole({
    slug: 'archivist',
    name: 'Archivist',
    created_by_id: 'house-owner',
  });
  server.storage.assignResidentToRole(role.id, resident.id, 'house-owner');
  assert.equal(server.storage.isRoomAccessibleToActor(role.office.room_id, 'resident', resident.id), true);

  assert.equal(server.storage.deleteResident(resident.id), true);
  const assignments = server.storage.listRoleAssignments(role.id);
  assert.equal(assignments.length, 1);
  assert.equal(assignments[0].resident_id, resident.id);
  assert.ok(assignments[0].ended_at);
  assert.equal(assignments[0].ended_by_kind, 'system');
  assert.equal(assignments[0].end_reason, 'Resident deleted');
  assert.equal(server.storage.getRoom(role.office.room_id).id, role.office.room_id);
  const events = server.storage.listRoleEvents(role.id);
  assert.ok(events.some(event => event.event_type === 'assignment_ended' && event.actor_kind === 'system'));
});
