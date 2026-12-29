import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.js';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createResidentPrincipal, createUserPrincipal } from '../src/security/authorization.js';
import { RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT } from '../src/security/resident-capabilities.js';
import { getWorkItemPolicy } from '../src/agency/resident-work-stack.js';
import { isReadOnlyCapabilityAction } from '../src/tool/idempotency.js';
import { isMutatingResidentCapabilityInvocation } from '../src/tool/action-limit.js';
import { HouseEventBus } from '../src/events/house-event-bus.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-room-invitations-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForRoomTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  return { server, baseUrl };
}

function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

async function createUserRoom(baseUrl, headers, name = 'Invite-only room') {
  const response = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers, body: JSON.stringify({ name, type: 'private' }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).data;
}

async function invite(baseUrl, headers, roomId, userId, historyAccess = 'from_acceptance') {
  return fetch(`${baseUrl}/api/v1/rooms/${roomId}/invitations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ invitee_kind: 'user', invitee_id: userId, history_access: historyAccess }),
  });
}

test('schema 1.50 adds explicit room invitations, history policy, and membership journal', () => {
  assert.equal(SCHEMA_VERSION, '1.76.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.50.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const item of DATABASE_MIGRATIONS) {
      if (item.version === '1.50.0') break;
      db.exec(item.up);
    }
    db.exec(migration.up);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    assert.ok(tables.has('house_room_invitations'));
    assert.ok(tables.has('house_room_membership_events'));
    const memberColumns = new Set(db.prepare('PRAGMA table_info(house_room_members)').all().map(row => row.name));
    assert.ok(memberColumns.has('history_access'));
  } finally {
    db.close();
  }
});

test('schema 1.74 backfills stable IDs for pending human conversation invitations', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === '1.74.0');
  assert.ok(migration, 'human conversation invitation identity migration exists');
  assert.equal(migration.transactional, true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL
      );
      CREATE TABLE house_conversation_participants (
        conversation_id TEXT NOT NULL,
        participant_kind TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        status TEXT NOT NULL,
        invitation_id TEXT,
        PRIMARY KEY (conversation_id, participant_kind, participant_id)
      );
      CREATE UNIQUE INDEX idx_house_conversation_participant_invitation
        ON house_conversation_participants(invitation_id)
        WHERE invitation_id IS NOT NULL;
      INSERT INTO conversations (id, kind) VALUES
        ('room-chat', 'chat'), ('direct-chat', 'chat'), ('social', 'social_direct');
      INSERT INTO house_conversation_participants
        (conversation_id, participant_kind, participant_id, status) VALUES
        ('room-chat', 'user', 'human-pending', 'pending'),
        ('direct-chat', 'user', 'human-legacy-pending', 'pending'),
        ('room-chat', 'user', 'human-accepted', 'accepted'),
        ('room-chat', 'resident', 'resident-pending', 'pending'),
        ('social', 'user', 'social-pending', 'pending');
    `);
    db.exec(migration.up);
    const rows = db.prepare(`
      SELECT participant_kind, participant_id, status, invitation_id
      FROM house_conversation_participants
      ORDER BY participant_id
    `).all();
    const byId = Object.fromEntries(rows.map(row => [row.participant_id, row]));
    assert.match(byId['human-pending'].invitation_id, /^[0-9a-f]{32}$/);
    assert.match(byId['human-legacy-pending'].invitation_id, /^[0-9a-f]{32}$/);
    assert.notEqual(byId['human-pending'].invitation_id, byId['human-legacy-pending'].invitation_id);
    assert.equal(byId['human-accepted'].invitation_id, null);
    assert.equal(byId['resident-pending'].invitation_id, null);
    assert.equal(byId['social-pending'].invitation_id, null);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

test('room invitations stay private until acceptance and preserve explicit history access', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-invite-alice');
  const bob = createUser(server, 'room-invite-bob');
  const mallory = createUser(server, 'room-invite-mallory');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const malloryHeaders = { 'X-API-Key': mallory.key };

  const room = await createUserRoom(baseUrl, aliceHeaders);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 404);

  const created = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(created.status, 201);
  const invitation = (await created.json()).data;
  assert.equal(invitation.status, 'pending');
  assert.equal(invitation.history_access, 'from_acceptance');
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members`, { headers: bobHeaders })).status, 404);

  const duplicate = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(duplicate.status, 409);

  const inbox = await (await fetch(`${baseUrl}/api/v1/room-invitations`, { headers: bobHeaders })).json();
  assert.equal(inbox.data.length, 1);
  assert.equal(inbox.data[0].id, invitation.id);
  assert.equal(inbox.data[0].room_name, room.name);
  assert.equal(inbox.data[0].inviter_display_name, alice.user.display_name);
  const otherInbox = await (await fetch(`${baseUrl}/api/v1/room-invitations`, { headers: malloryHeaders })).json();
  assert.equal(otherInbox.data.length, 0);
  assert.equal((await fetch(`${baseUrl}/api/v1/room-invitations/${invitation.id}/accept`, {
    method: 'POST', headers: malloryHeaders,
  })).status, 404);

  const accepted = await fetch(`${baseUrl}/api/v1/room-invitations/${invitation.id}/accept`, {
    method: 'POST', headers: bobHeaders,
  });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).data.status, 'accepted');
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 200);
  assert.equal(
    server.storage.getRoomMemberForActor(room.id, 'user', bob.user.id).history_access,
    'from_acceptance',
  );
  assert.equal((await fetch(`${baseUrl}/api/v1/room-invitations/${invitation.id}/accept`, {
    method: 'POST', headers: bobHeaders,
  })).status, 409);

  const audit = await (await fetch(`${baseUrl}/api/v1/rooms/${room.id}/membership-events`, {
    headers: aliceHeaders,
  })).json();
  assert.deepEqual(audit.data.map(event => event.event_type).sort(), ['invitation_accepted', 'invitation_created']);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}/membership-events`, {
    headers: malloryHeaders,
  })).status, 404);

  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}/membership`, {
    method: 'DELETE', headers: aliceHeaders,
  })).status, 409, 'the room owner cannot leave without transferring ownership');

  const left = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/membership`, {
    method: 'DELETE', headers: bobHeaders,
  });
  assert.equal(left.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 404);
  const auditAfterLeave = await (await fetch(`${baseUrl}/api/v1/rooms/${room.id}/membership-events`, {
    headers: aliceHeaders,
  })).json();
  assert.ok(auditAfterLeave.data.some(event => event.event_type === 'member_left'));
});

test('room management snapshots and lifecycle actions are limited to the accountable room owner and administrators', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-manage-alice');
  const bob = createUser(server, 'room-manage-bob');
  const carol = createUser(server, 'room-manage-carol');
  const dave = createUser(server, 'room-manage-dave');
  const erin = createUser(server, 'room-manage-erin');
  const headers = user => ({ 'X-API-Key': user.key, 'Content-Type': 'application/json' });

  const room = await createUserRoom(baseUrl, headers(alice), 'Managed team space');
  const bobInvite = await invite(baseUrl, headers(alice), room.id, bob.user.id);
  const bobInvitation = (await bobInvite.json()).data;
  assert.equal(bobInvite.status, 201);
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + bobInvitation.id + '/accept', {
    method: 'POST', headers: headers(bob),
  })).status, 200);
  const bobMembershipBeforePromotion = server.storage.getRoomMemberForActor(room.id, 'user', bob.user.id);
  assert.ok(bobMembershipBeforePromotion, 'accepted room invitation must persist Bob as a typed room member');
  const promoteBob = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/members/user/' + bob.user.id + '/role', {
      method: 'PATCH', headers: headers(alice), body: JSON.stringify({ role: 'admin' }),
    });
  const promoteBobResult = await promoteBob.json();
  assert.equal(promoteBob.status, 200, JSON.stringify(promoteBobResult));
  assert.equal(promoteBobResult.data.role, 'admin');

  const carolInvite = await invite(baseUrl, headers(alice), room.id, carol.user.id);
  const carolInvitation = (await carolInvite.json()).data;
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + carolInvitation.id + '/accept', {
    method: 'POST', headers: headers(carol),
  })).status, 200);
  const daveInvite = await invite(baseUrl, headers(alice), room.id, dave.user.id);
  const daveInvitation = (await daveInvite.json()).data;
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + daveInvitation.id + '/accept', {
    method: 'POST', headers: headers(dave),
  })).status, 200);

  const managementUrl = baseUrl + '/api/v1/rooms/' + room.id + '/management';
  const managerSnapshot = await fetch(managementUrl, { headers: headers(bob) });
  assert.equal(managerSnapshot.status, 200);
  const managerData = (await managerSnapshot.json()).data;
  assert.equal(managerData.room.id, room.id);
  assert.deepEqual(new Set(managerData.members.map(member => member.member_id)),
    new Set([alice.user.id, bob.user.id, carol.user.id, dave.user.id]));
  assert.deepEqual(managerData.pending_invitations, []);
  assert.deepEqual(new Set(managerData.invitees.map(user => user.id)),
    new Set([erin.user.id, 'house-owner']),
    'invitee discovery includes the linked owner participant and active users who are neither members nor already invited');
  const linkedOwnerInvitee = managerData.invitees.find(user => user.id === 'house-owner');
  assert.ok(linkedOwnerInvitee);
  assert.equal(linkedOwnerInvitee.login_name, null,
    'the internal owner participant login sentinel is never exposed in invitee discovery');
  assert.equal((await fetch(managementUrl, { headers: headers(carol) })).status, 403,
    'ordinary members cannot read management identities or invitation state');
  assert.equal((await fetch(managementUrl, { headers: headers(erin) })).status, 403,
    'non-members cannot inspect room management');
  assert.equal((await fetch(managementUrl, { headers: { 'X-API-Key': TEST_OWNER_API_KEY } })).status, 403,
    'the House owner does not gain private-room management access');

  const erinInvite = await invite(baseUrl, headers(bob), room.id, erin.user.id);
  assert.equal(erinInvite.status, 201);
  const erinInvitation = (await erinInvite.json()).data;
  const pendingSnapshot = await (await fetch(managementUrl, { headers: headers(bob) })).json();
  assert.equal(pendingSnapshot.data.pending_invitations.length, 1);
  assert.equal(pendingSnapshot.data.pending_invitations[0].invitee_id, erin.user.id);
  assert.equal((await fetch(baseUrl + '/api/v1/rooms/' + room.id, { headers: headers(erin) })).status, 404,
    'a pending invite does not disclose the room before acceptance');
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + erinInvitation.id, {
    method: 'DELETE', headers: headers(bob),
  })).status, 200);
  const afterWithdraw = await (await fetch(managementUrl, { headers: headers(bob) })).json();
  assert.deepEqual(afterWithdraw.data.pending_invitations, []);

    const bobCannotPromoteDave = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/members/user/' + dave.user.id + '/role', {
      method: 'PATCH', headers: headers(bob), body: JSON.stringify({ role: 'admin' }),
    });
  assert.equal(bobCannotPromoteDave.status, 403,
    'delegated administrators cannot grant administrator privileges');
  const promoteCarol = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/members/user/' + carol.user.id + '/role', {
      method: 'PATCH', headers: headers(alice), body: JSON.stringify({ role: 'admin' }),
    });
  assert.equal(promoteCarol.status, 200);
  assert.equal((await promoteCarol.json()).data.role, 'admin');
  const bobCannotDemoteCarol = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/members/user/' + carol.user.id + '/role', {
      method: 'PATCH', headers: headers(bob), body: JSON.stringify({ role: 'member' }),
    });
  assert.equal(bobCannotDemoteCarol.status, 403,
    'delegated administrators cannot change another administrator role');
  const ownerCannotChangeOwnRole = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/members/user/' + alice.user.id + '/role', {
      method: 'PATCH', headers: headers(alice), body: JSON.stringify({ role: 'member' }),
    });
  assert.equal(ownerCannotChangeOwnRole.status, 409, 'room ownership cannot be changed via member roles');
  const bobCannotRemoveAdmin = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/members/user/' + carol.user.id, {
    method: 'DELETE', headers: headers(bob),
  });
  assert.equal(bobCannotRemoveAdmin.status, 404,
    'a room administrator cannot remove another administrator');
  const managerRemovesMember = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/members/user/' + dave.user.id, {
    method: 'DELETE', headers: headers(bob),
  });
  assert.equal(managerRemovesMember.status, 200);
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'user', dave.user.id), false);
  const ownerRemovesAdmin = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/members/user/' + carol.user.id, {
    method: 'DELETE', headers: headers(alice),
  });
  assert.equal(ownerRemovesAdmin.status, 200,
    'the accountable room owner retains authority to remove an administrator');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'user', carol.user.id), false);

  const audit = await (await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/membership-events', {
    headers: headers(bob),
  })).json();
  assert.ok(audit.data.some(event => event.event_type === 'invitation_withdrawn' && event.invitation_id === erinInvitation.id));
  assert.ok(audit.data.some(event => event.event_type === 'member_removed' && event.subject_id === dave.user.id));
  assert.ok(audit.data.some(event => event.event_type === 'member_removed' && event.subject_id === carol.user.id));
  const roleChanges = audit.data.filter(event => event.event_type === 'member_role_changed');
  assert.ok(roleChanges.some(event => event.subject_id === bob.user.id &&
    event.details.previous_role === 'member' && event.details.role === 'admin'));
  assert.ok(roleChanges.some(event => event.subject_id === carol.user.id &&
    event.details.previous_role === 'member' && event.details.role === 'admin'));
});

test('room owners and administrators can edit only name and description, with a room journal entry', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-details-alice');
  const bob = createUser(server, 'room-details-bob');
  const carol = createUser(server, 'room-details-carol');
  const headers = user => ({ 'X-API-Key': user.key, 'Content-Type': 'application/json' });
  const room = await createUserRoom(baseUrl, headers(alice), 'Original space');

  const bobInvite = await invite(baseUrl, headers(alice), room.id, bob.user.id);
  const bobInvitation = (await bobInvite.json()).data;
  assert.equal(bobInvite.status, 201);
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + bobInvitation.id + '/accept', {
    method: 'POST', headers: headers(bob),
  })).status, 200);
  const carolInvite = await invite(baseUrl, headers(alice), room.id, carol.user.id);
  const carolInvitation = (await carolInvite.json()).data;
  assert.equal(carolInvite.status, 201);
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + carolInvitation.id + '/accept', {
    method: 'POST', headers: headers(carol),
  })).status, 200);

  const promoteBob = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/members/user/' + bob.user.id + '/role', {
      method: 'PATCH', headers: headers(alice), body: JSON.stringify({ role: 'admin' }),
    });
  assert.equal(promoteBob.status, 200);
  const managementUrl = baseUrl + '/api/v1/rooms/' + room.id + '/management';

  const ownerUpdate = await fetch(managementUrl, {
    method: 'PATCH', headers: headers(alice),
    body: JSON.stringify({ name: 'Research team', description: 'Shared research and notes.' }),
  });
  assert.equal(ownerUpdate.status, 200);
  const ownerUpdateData = (await ownerUpdate.json()).data;
  assert.equal(ownerUpdateData.room.name, 'Research team');
  assert.equal(ownerUpdateData.room.description, 'Shared research and notes.');

  const adminUpdate = await fetch(managementUrl, {
    method: 'PATCH', headers: headers(bob), body: JSON.stringify({ description: 'A clearer description.' }),
  });
  assert.equal(adminUpdate.status, 200);
  assert.equal((await adminUpdate.json()).data.room.description, 'A clearer description.');

  const ordinaryMemberDenied = await fetch(managementUrl, {
    method: 'PATCH', headers: headers(carol), body: JSON.stringify({ name: 'No permission' }),
  });
  assert.equal(ordinaryMemberDenied.status, 403);
  const houseOwnerDenied = await fetch(managementUrl, {
    method: 'PATCH', headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'House override' }),
  });
  assert.equal(houseOwnerDenied.status, 403);

  for (const invalid of [
    {},
    { name: 'x' },
    { name: 'Valid name', type: 'commons' },
    { name: 'Valid name', owner_id: alice.user.id },
    { description: 'x'.repeat(501) },
  ]) {
    const response = await fetch(managementUrl, {
      method: 'PATCH', headers: headers(alice), body: JSON.stringify(invalid),
    });
    assert.equal(response.status, 400, 'unsupported or invalid details must be rejected');
  }

  const stored = server.storage.getRoom(room.id);
  assert.equal(stored.name, 'Research team');
  assert.equal(stored.description, 'A clearer description.');
  assert.equal(stored.type, 'private');
  assert.equal(stored.owner_kind, 'user');
  assert.equal(stored.owner_id, alice.user.id);

  const snapshot = await (await fetch(managementUrl, { headers: headers(bob) })).json();
  assert.equal(snapshot.data.settings_history.length, 2);
  const descriptionEvent = snapshot.data.settings_history.find(event =>
    event.details.previous_description === 'Shared research and notes.');
  const nameEvent = snapshot.data.settings_history.find(event =>
    event.details.previous_name === 'Original space');
  assert.ok(descriptionEvent);
  assert.equal(descriptionEvent.event_type, 'room_details_updated');
  assert.equal(descriptionEvent.details.description, 'A clearer description.');
  assert.ok(nameEvent);
  assert.equal(nameEvent.details.name, 'Research team');
});

test('invitees may decline; inviters may withdraw; managers may remove members', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-actions-alice');
  const bob = createUser(server, 'room-actions-bob');
  const carol = createUser(server, 'room-actions-carol');
  const moderator = createUser(server, 'room-actions-moderator');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const carolHeaders = { 'X-API-Key': carol.key, 'Content-Type': 'application/json' };
  const moderatorHeaders = { 'X-API-Key': moderator.key, 'Content-Type': 'application/json' };

  const room = await createUserRoom(baseUrl, aliceHeaders);
  const unauthorizedInvite = await invite(baseUrl, carolHeaders, room.id, bob.user.id);
  assert.equal(unauthorizedInvite.status, 403, 'a non-member cannot invite another user');
  server.storage.addRoomMemberForActor(room.id, 'user', moderator.user.id, 'admin');
  const forbiddenOwnerRemoval = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members/user/${alice.user.id}`, {
    method: 'DELETE', headers: moderatorHeaders,
  });
  assert.equal(forbiddenOwnerRemoval.status, 409, 'room ownership cannot be removed through membership controls');
  const declinedInvite = await invite(baseUrl, aliceHeaders, room.id, carol.user.id);
  const declinedId = (await declinedInvite.json()).data.id;
  const declined = await fetch(`${baseUrl}/api/v1/room-invitations/${declinedId}/decline`, {
    method: 'POST', headers: carolHeaders,
  });
  assert.equal(declined.status, 200);
  assert.equal((await declined.json()).data.status, 'declined');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'user', carol.user.id), false);

  const withdrawnInvite = await invite(baseUrl, aliceHeaders, room.id, carol.user.id);
  const withdrawnId = (await withdrawnInvite.json()).data.id;
  const withdrawn = await fetch(`${baseUrl}/api/v1/room-invitations/${withdrawnId}`, {
    method: 'DELETE', headers: aliceHeaders,
  });
  assert.equal(withdrawn.status, 200);
  assert.equal((await withdrawn.json()).data.status, 'withdrawn');
  const carolInbox = await (await fetch(`${baseUrl}/api/v1/room-invitations`, {
    headers: carolHeaders,
  })).json();
  assert.equal(carolInbox.data.length, 0);

  const invited = await invite(baseUrl, aliceHeaders, room.id, bob.user.id, 'all_history');
  const invitationId = (await invited.json()).data.id;
  assert.equal((await fetch(`${baseUrl}/api/v1/room-invitations/${invitationId}/accept`, {
    method: 'POST', headers: bobHeaders,
  })).status, 200);
  assert.equal(server.storage.getRoomMemberForActor(room.id, 'user', bob.user.id).history_access, 'all_history');

  const forbiddenRemoval = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members/user/${bob.user.id}`, {
    method: 'DELETE', headers: carolHeaders,
  });
  assert.equal(forbiddenRemoval.status, 404);
  const removed = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members/user/${bob.user.id}`, {
    method: 'DELETE', headers: aliceHeaders,
  });
  assert.equal(removed.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 404);
  const auditAfterRemoval = await (await fetch(`${baseUrl}/api/v1/rooms/${room.id}/membership-events`, {
    headers: aliceHeaders,
  })).json();
  assert.ok(auditAfterRemoval.data.some(event => event.event_type === 'member_removed'));

  const expiredInvite = await invite(baseUrl, aliceHeaders, room.id, carol.user.id);
  const expiredId = (await expiredInvite.json()).data.id;
  server.storage.db.prepare("UPDATE house_room_invitations SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .run(expiredId);
  assert.equal((await fetch(`${baseUrl}/api/v1/room-invitations/${expiredId}/accept`, {
    method: 'POST', headers: carolHeaders,
  })).status, 410);
  assert.equal(server.storage.getRoomInvitation(expiredId).status, 'expired');
});

test('resident-owned rooms use the same typed invitation and acceptance lifecycle', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const human = createUser(server, 'resident-room-human');
  const resident = server.storage.createResident({
    id: 'room-invitation-resident-host', name: 'Resident Host', system_prompt: 'Private', state: {},
  });
  const guest = createUser(server, 'resident-room-guest');
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const roomResponse = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers: ownerHeaders,
    body: JSON.stringify({
      name: 'Resident home', type: 'private', owner_kind: 'resident', owner_id: resident.id,
    }),
  });
  assert.equal(roomResponse.status, 201);
  const room = (await roomResponse.json()).data;
  const invitation = server.storage.createRoomInvitation({
    room_id: room.id,
    inviter_kind: 'resident', inviter_id: resident.id,
    invitee_kind: 'user', invitee_id: guest.user.id,
    history_access: 'all_history',
  });
  assert.equal(invitation.status, 'pending');
  assert.equal(server.storage.respondToRoomInvitation(invitation.id, 'user', guest.user.id, 'accept').outcome, 'accepted');
  assert.equal(server.storage.getRoomMemberForActor(room.id, 'user', guest.user.id).history_access, 'all_history');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'user', human.user.id), false);
});


test('resident room host capability manages only its own canonical room and keeps private context out of roster views', async t => {
  const { server } = await startIsolatedServer(t);
  const host = server.storage.createResident({
    id: 'resident-room-host-capability', name: 'Resident Host',
    system_prompt: 'RESIDENT_ROOM_PRIVATE_PROMPT', state: { private_marker: 'RESIDENT_ROOM_PRIVATE_STATE' },
  });
  const otherResident = server.storage.createResident({
    id: 'resident-room-other-host', name: 'Other Resident', system_prompt: 'Other private prompt', state: {},
  });
  const guest = createUser(server, 'resident-room-capability-guest');
  const withdrawnGuest = createUser(server, 'resident-room-capability-withdrawn');
  const hostRoom = server.storage.getCanonicalRoom('resident_home', 'resident', host.id);
  const otherRoom = server.storage.getCanonicalRoom('resident_home', 'resident', otherResident.id);
  const hostPrincipal = createResidentPrincipal(host.id);
  const otherPrincipal = createResidentPrincipal(otherResident.id);
  const capability = 'house_resident_room';

  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes(capability));
  assert.equal(server.storage.isResidentCapabilityEnabled(host.id, capability), false);
  const disabled = await server.toolExecutor.executeResidentCapability(
    host.id, capability, { action: 'get_overview' }, hostPrincipal,
  );
  assert.equal(disabled.success, false);
  assert.equal(disabled.not_executed, true);

  server.storage.setResidentCapabilityEnabled(host.id, capability, true);
  const overview = await server.toolExecutor.executeResidentCapability(
    host.id, capability, { action: 'get_overview' }, hostPrincipal,
  );
  assert.equal(overview.success, true);
  assert.equal(overview.data.room.id, hostRoom.id);
  assert.equal(overview.data.room.canonical_purpose, 'resident_home');
  assert.equal(overview.data.members.some(member =>
    member.member_kind === 'resident' && member.member_id === host.id), true);
  assert.doesNotMatch(JSON.stringify(overview.data), /RESIDENT_ROOM_PRIVATE_PROMPT|RESIDENT_ROOM_PRIVATE_STATE/);

  const invited = await server.toolExecutor.executeResidentCapability(
    host.id, capability, { action: 'invite_user', user_id: guest.user.id }, hostPrincipal,
  );
  assert.equal(invited.success, true);
  assert.equal(invited.data.status, 'pending');
  assert.equal(invited.data.inviter_kind, 'resident');
  assert.equal(invited.data.inviter_id, host.id);
  assert.equal(invited.data.room_id, hostRoom.id);
  assert.equal(invited.data.history_access, 'from_acceptance');

  const accepted = server.api.respondToRoomInvitation(
    invited.data.id, 'accept', createUserPrincipal(guest.user.id),
  );
  assert.equal(accepted.success, true);
  assert.equal(server.storage.isRoomMemberForActor(hostRoom.id, 'user', guest.user.id), true);

  const afterAcceptance = await server.toolExecutor.executeResidentCapability(
    host.id, capability, { action: 'get_overview' }, hostPrincipal,
  );
  assert.equal(afterAcceptance.success, true);
  assert.ok(afterAcceptance.data.members.some(member =>
    member.member_kind === 'user' && member.member_id === guest.user.id &&
    member.user?.display_name === guest.user.display_name));

  const withdrawn = await server.toolExecutor.executeResidentCapability(
    host.id, capability,
    { action: 'invite_user', user_id: withdrawnGuest.user.id, history_access: 'all_history' }, hostPrincipal,
  );
  assert.equal(withdrawn.success, true);
  assert.equal(withdrawn.data.history_access, 'all_history');
  const withdrew = await server.toolExecutor.executeResidentCapability(
    host.id, capability, { action: 'withdraw_invitation', invitation_id: withdrawn.data.id }, hostPrincipal,
  );
  assert.equal(withdrew.success, true);
  assert.equal(withdrew.data.status, 'withdrawn');

  const removed = await server.toolExecutor.executeResidentCapability(
    host.id, capability,
    { action: 'remove_member', member_kind: 'user', member_id: guest.user.id }, hostPrincipal,
  );
  assert.equal(removed.success, true);
  assert.equal(server.storage.isRoomMemberForActor(hostRoom.id, 'user', guest.user.id), false);

  const cannotRemoveOwner = await server.toolExecutor.executeResidentCapability(
    host.id, capability,
    { action: 'remove_member', member_kind: 'resident', member_id: host.id }, hostPrincipal,
  );
  assert.equal(cannotRemoveOwner.success, false);
  assert.match(cannotRemoveOwner.error, /room owner cannot be removed/i);

  const events = await server.toolExecutor.executeResidentCapability(
    host.id, capability, { action: 'list_membership_events' }, hostPrincipal,
  );
  assert.equal(events.success, true);
  assert.ok(events.data.some(event => event.event_type === 'invitation_created'));
  assert.ok(events.data.some(event => event.event_type === 'invitation_withdrawn'));
  assert.ok(events.data.some(event => event.event_type === 'member_removed'));

  const crossRoomInvite = server.api.createRoomInvitation(otherRoom.id, {
    invitee_kind: 'user', invitee_id: withdrawnGuest.user.id,
  }, hostPrincipal);
  assert.equal(crossRoomInvite.success, false);
  assert.equal(crossRoomInvite.code, 'ROOM_NOT_FOUND');
  const crossRoomRemoval = server.api.removeRoomMember(
    otherRoom.id, 'resident', otherResident.id, hostPrincipal,
  );
  assert.equal(crossRoomRemoval.success, false);
  assert.equal(crossRoomRemoval.code, 'ROOM_MEMBER_NOT_FOUND');

  server.storage.setResidentCapabilityEnabled(otherResident.id, capability, true);
  const wrongHost = server.api.getResidentRoomOverview(otherPrincipal);
  assert.equal(wrongHost.success, true);
  assert.equal(wrongHost.data.room.id, otherRoom.id);
  const cannotInspectHostHistory = server.api.listRoomMembershipEvents(hostRoom.id, otherPrincipal);
  assert.equal(cannotInspectHostHistory.success, false);
});

test('schema 1.52 adds a durable message sequence and exact from-acceptance history cursor', () => {
  assert.equal(SCHEMA_VERSION, '1.76.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.52.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE house_room_members (
        room_id TEXT NOT NULL, member_kind TEXT NOT NULL, member_id TEXT NOT NULL,
        role TEXT NOT NULL, history_access TEXT NOT NULL, joined_at TEXT NOT NULL
      );
      CREATE TABLE conversations (id TEXT PRIMARY KEY, room_id TEXT NOT NULL);
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO house_room_members
        (room_id, member_kind, member_id, role, history_access, joined_at)
        VALUES ('room-a', 'user', 'user-a', 'member', 'from_acceptance', '2026-02-01 00:00:02');
      INSERT INTO conversations (id, room_id) VALUES ('conversation-a', 'room-a');
      INSERT INTO conversation_messages (id, conversation_id, created_at)
        VALUES ('before-acceptance', 'conversation-a', '2026-02-01 00:00:01');
      INSERT INTO conversation_messages (id, conversation_id, created_at)
        VALUES ('after-acceptance', 'conversation-a', '2026-02-01 00:00:03');
    `);
    db.exec(migration.up);
    const beforeSequence = db.prepare(
      "SELECT sequence FROM house_conversation_message_sequences WHERE message_id = 'before-acceptance'"
    ).get().sequence;
    const afterSequence = db.prepare(
      "SELECT sequence FROM house_conversation_message_sequences WHERE message_id = 'after-acceptance'"
    ).get().sequence;
    const member = db.prepare(
      "SELECT history_access_after_sequence FROM house_room_members WHERE room_id = 'room-a'"
    ).get();
    assert.equal(member.history_access_after_sequence, beforeSequence);
    assert.ok(afterSequence > beforeSequence);
    const trigger = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'house_conversation_message_sequence_insert'"
    ).get();
    assert.ok(trigger, 'future conversation messages receive a monotonic sequence');
    db.exec("INSERT INTO conversation_messages (id, conversation_id, created_at) VALUES ('future-message', 'conversation-a', '2026-02-01 00:00:04')");
    const futureSequence = db.prepare(
      "SELECT sequence FROM house_conversation_message_sequences WHERE message_id = 'future-message'"
    ).get().sequence;
    assert.ok(futureSequence > afterSequence);
    db.exec(migration.down);
  } finally {
    db.close();
  }
});

test('room conversations require both room access and conversation participation; history offers are enforced', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-chat-alice');
  const bob = createUser(server, 'room-chat-bob');
  const carol = createUser(server, 'room-chat-carol');
  const dave = createUser(server, 'room-chat-dave');
  const mallory = createUser(server, 'room-chat-mallory');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const carolHeaders = { 'X-API-Key': carol.key, 'Content-Type': 'application/json' };
  const daveHeaders = { 'X-API-Key': dave.key, 'Content-Type': 'application/json' };
  const malloryHeaders = { 'X-API-Key': mallory.key, 'Content-Type': 'application/json' };
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };

  const room = await createUserRoom(baseUrl, aliceHeaders, 'Resident collaboration room');
  const resident = server.storage.createResident({
    id: 'room-chat-resident',
    name: 'Room Host',
    system_prompt: 'A private resident prompt that must remain private.',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');

  const conversation = server.storage.createConversation({
    resident_id: resident.id,
    room_id: room.id,
    summary: 'Shared room discussion',
    created_by_user_id: alice.user.id,
  });
  server.storage.getDatabase().prepare(
    "UPDATE conversations SET created_at = '2000-01-01 00:00:00', updated_at = '2000-01-01 00:00:00' WHERE id = ?"
  ).run(conversation.id);
  const oldMessage = server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'user',
    content: 'Visible only to all-history members.',
  });
  const oldAssistantMessage = server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'Old assistant response must stay hidden from from-acceptance members.',
  });
  const oldSequence = server.storage.getDatabase().prepare(
    'SELECT sequence FROM house_conversation_message_sequences WHERE message_id = ?'
  ).get(oldAssistantMessage.id).sequence;
  server.storage.getDatabase().prepare(
    'INSERT INTO conversation_message_attachments (id, message_id, mime_type, byte_size, data) VALUES (?, ?, ?, ?, ?)'
  ).run('room-chat-old-attachment', oldMessage.id, 'image/png', 1, new Uint8Array([1]));

  const bobInviteResponse = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(bobInviteResponse.status, 201);
  const bobInvitation = (await bobInviteResponse.json()).data;
  assert.equal(bobInvitation.history_access, 'from_acceptance');
  const bobAccepted = await fetch(`${baseUrl}/api/v1/room-invitations/${bobInvitation.id}/accept`, {
    method: 'POST', headers: bobHeaders,
  });
  assert.equal(bobAccepted.status, 200);
  const bobMembership = server.storage.getRoomMemberForActor(room.id, 'user', bob.user.id);
  assert.equal(bobMembership.history_access, 'from_acceptance');
  assert.equal(bobMembership.history_access_after_sequence, oldSequence);
  assert.equal(server.storage.isHouseUserGrantedResident(bob.user.id, resident.id), false,
    'room participation does not grant resident-private access');

  const carolInviteResponse = await invite(baseUrl, aliceHeaders, room.id, carol.user.id, 'all_history');
  assert.equal(carolInviteResponse.status, 201);
  const carolInvitation = (await carolInviteResponse.json()).data;
  const carolAccepted = await fetch(`${baseUrl}/api/v1/room-invitations/${carolInvitation.id}/accept`, {
    method: 'POST', headers: carolHeaders,
  });
  assert.equal(carolAccepted.status, 200);
  assert.equal(
    server.storage.getRoomMemberForActor(room.id, 'user', carol.user.id).history_access_after_sequence,
    null,
  );

  const daveInviteResponse = await invite(baseUrl, aliceHeaders, room.id, dave.user.id);
  assert.equal(daveInviteResponse.status, 201);
  const daveInvitation = (await daveInviteResponse.json()).data;
  assert.equal((await fetch(`${baseUrl}/api/v1/room-invitations/${daveInvitation.id}/accept`, {
    method: 'POST', headers: daveHeaders,
  })).status, 200);

  // Room membership and conversation participation are independent, explicit boundaries.
  server.storage.addConversationParticipant(conversation.id, 'user', bob.user.id);
  server.storage.addConversationParticipant(conversation.id, 'user', carol.user.id);
  server.storage.getDatabase().prepare(
    `INSERT INTO house_conversation_participants
      (conversation_id, participant_kind, participant_id, role)
      VALUES (?, 'user', ?, 'member')`
  ).run(conversation.id, mallory.user.id);

  const bobWrite = await fetch(`${baseUrl}/api/v1/conversations/${conversation.id}/messages`, {
    method: 'POST',
    headers: bobHeaders,
    body: JSON.stringify({ role: 'user', content: 'A new message after joining.' }),
  });
  assert.equal(bobWrite.status, 201, 'room participation does not require resident-private grants');
  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'A new assistant response after joining.',
  });

  const bobConversationList = await fetch(
    `${baseUrl}/api/v1/residents/${resident.id}/conversations`, { headers: bobHeaders },
  );
  assert.equal(bobConversationList.status, 200,
    'room participants can use resident-scoped conversation discovery without a private resident grant');
  const bobConversationListData = await bobConversationList.json();
  assert.equal(bobConversationListData.data.find(item => item.id === conversation.id).unread_count, 1,
    'hidden earlier messages do not inflate the room conversation unread count');

  const bobResponses = await fetch(
    `${baseUrl}/api/v1/residents/${resident.id}/responses?conversation_id=${conversation.id}`,
    { headers: bobHeaders },
  );
  assert.equal(bobResponses.status, 200);
  const bobResponseContent = (await bobResponses.json()).data.responses.map(message => message.content);
  assert.deepEqual(bobResponseContent, ['A new assistant response after joining.']);

  const bobMessages = await (await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages?after_sequence=0`, { headers: bobHeaders },
  )).json();
  assert.deepEqual(bobMessages.data.map(message => message.content), [
    'A new message after joining.',
    'A new assistant response after joining.',
  ]);

  const bobState = await (await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/state`, { headers: bobHeaders },
  )).json();
  assert.deepEqual(bobState.data.messages.map(message => message.content), [
    'A new message after joining.',
    'A new assistant response after joining.',
  ]);
  assert.ok(Array.isArray(bobState.data.participants));
  assert.ok(!JSON.stringify(bobState.data.participants).includes(resident.system_prompt));

  const carolResponses = await fetch(
    `${baseUrl}/api/v1/residents/${resident.id}/responses?conversation_id=${conversation.id}`,
    { headers: carolHeaders },
  );
  assert.equal(carolResponses.status, 200);
  assert.deepEqual(
    (await carolResponses.json()).data.responses.map(message => message.content),
    [
      'Old assistant response must stay hidden from from-acceptance members.',
      'A new assistant response after joining.',
    ],
  );

  const carolMessages = await (await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages`, { headers: carolHeaders },
  )).json();
  assert.deepEqual(
    carolMessages.data.map(message => message.content),
    [
      'Visible only to all-history members.',
      'Old assistant response must stay hidden from from-acceptance members.',
      'A new message after joining.',
      'A new assistant response after joining.',
    ],
  );

  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}`, { headers: bobHeaders },
  )).status, 200);
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/participants`, { headers: bobHeaders },
  )).status, 200);
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages/${oldMessage.id}/attachments/room-chat-old-attachment`,
    { headers: bobHeaders },
  )).status, 404, 'a from-acceptance member cannot fetch an older attachment');
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages/${oldMessage.id}/attachments/room-chat-old-attachment`,
    { headers: carolHeaders },
  )).status, 200, 'an all-history member can fetch older attachments');

  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages`, { headers: daveHeaders },
  )).status, 404, 'room membership alone is not enough without conversation participation');
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages`, { headers: malloryHeaders },
  )).status, 404, 'conversation participation alone is not enough without room membership');
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/participants`, { headers: malloryHeaders },
  )).status, 404);
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}`, { headers: ownerHeaders },
  )).status, 404, 'owner status does not grant access to private room transcripts');
  assert.equal((await fetch(
    `${baseUrl}/api/v1/residents/${resident.id}/responses?conversation_id=${conversation.id}`,
    { headers: ownerHeaders },
  )).status, 404, 'legacy resident response projection must not bypass private room access');
  assert.equal((await fetch(
    `${baseUrl}/api/v1/residents/${resident.id}/responses?conversation_id=${conversation.id}`,
    { headers: malloryHeaders },
  )).status, 404, 'legacy response projection must enforce both authorization boundaries');

  const removed = await fetch(
    `${baseUrl}/api/v1/rooms/${room.id}/members/user/${bob.user.id}`,
    { method: 'DELETE', headers: aliceHeaders },
  );
  assert.equal(removed.status, 200);
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages`, { headers: bobHeaders },
  )).status, 404, 'room-member removal immediately revokes conversation access');
  assert.equal((await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/messages`,
    { method: 'POST', headers: bobHeaders, body: JSON.stringify({ role: 'user', content: 'Must be rejected.' }) },
  )).status, 404);
});


test('a room contains independent conversations and each actor discovers only accepted streams', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-stream-alice');
  const bob = createUser(server, 'room-stream-bob');
  const mallory = createUser(server, 'room-stream-outsider');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const malloryHeaders = { 'X-API-Key': mallory.key, 'Content-Type': 'application/json' };

  const room = await createUserRoom(baseUrl, aliceHeaders, 'Multiple conversation room');
  const resident = server.storage.createResident({
    id: 'room-stream-resident',
    name: 'Room Conversation Resident',
    system_prompt: 'Private resident prompt must not be exposed by room discovery.',
    state: { private_marker: 'ROOM_STREAM_PRIVATE_STATE' },
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');

  const bobRoomInvite = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(bobRoomInvite.status, 201);
  const bobRoomInvitation = (await bobRoomInvite.json()).data;
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + bobRoomInvitation.id + '/accept', {
    method: 'POST', headers: bobHeaders,
  })).status, 200);
  assert.equal(server.storage.isHouseUserGrantedResident(alice.user.id, resident.id), false);
  assert.equal(server.storage.isHouseUserGrantedResident(bob.user.id, resident.id), false);

  const roomConversationsUrl = baseUrl + '/api/v1/rooms/' + room.id + '/conversations';
  const createdMain = await fetch(roomConversationsUrl, {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      resident_id: resident.id,
      summary: 'Main conversation',
      user_ids: [bob.user.id],
    }),
  });
  assert.equal(createdMain.status, 201);
  const main = (await createdMain.json()).data;
  assert.equal(main.room_id, room.id);
  assert.equal(main.resident_id, resident.id);
  assert.equal(main.participants.find(item => item.participant_kind === 'user' && item.participant_id === bob.user.id).status, 'pending');
  const pendingInbox = await fetch(baseUrl + '/api/v1/conversations/invitations', { headers: bobHeaders });
  assert.equal(pendingInbox.status, 200);
  const pendingInboxData = (await pendingInbox.json()).data;
  assert.ok(pendingInboxData.some(item => item.conversation_id === main.id),
    'room-scoped conversation invitations appear for admitted users without private resident grants');

  const createdBreakout = await fetch(roomConversationsUrl, {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ resident_id: resident.id, summary: 'Planning breakout' }),
  });
  assert.equal(createdBreakout.status, 201);
  const breakout = (await createdBreakout.json()).data;
  assert.equal(breakout.room_id, room.id);
  assert.notEqual(breakout.id, main.id);

  const aliceStreams = await (await fetch(roomConversationsUrl, { headers: aliceHeaders })).json();
  assert.deepEqual(new Set(aliceStreams.data.map(item => item.id)), new Set([main.id, breakout.id]));
  assert.equal(aliceStreams.data.length, 2);
  assert.ok(aliceStreams.data.every(item => item.room_id === room.id));
  assert.equal(aliceStreams.data[0].id, main.id, 'the primary conversation is listed before active breakouts');
  assert.equal(aliceStreams.data.find(item => item.id === main.id).is_primary, true);
  assert.equal(aliceStreams.data.find(item => item.id === breakout.id).is_primary, false);

  const bobBeforeAcceptance = await (await fetch(roomConversationsUrl, { headers: bobHeaders })).json();
  assert.deepEqual(bobBeforeAcceptance.data, [],
    'room membership alone and a pending conversation invitation do not reveal a thread');

  const accepted = await fetch(
    baseUrl + '/api/v1/conversations/' + main.id + '/invitations/accept',
    { method: 'POST', headers: bobHeaders },
  );
  assert.equal(accepted.status, 200);
  const bobAfterAcceptance = await (await fetch(roomConversationsUrl, { headers: bobHeaders })).json();
  assert.deepEqual(bobAfterAcceptance.data.map(item => item.id), [main.id]);

  const primaryUrl = baseUrl + '/api/v1/rooms/' + room.id + '/primary-conversation';
  const bobPromotion = await fetch(primaryUrl, {
    method: 'PUT', headers: bobHeaders,
    body: JSON.stringify({ conversation_id: breakout.id }),
  });
  assert.equal(bobPromotion.status, 403, 'a room member without manager authority cannot promote a stream');

  const alicePromotion = await fetch(primaryUrl, {
    method: 'PUT', headers: aliceHeaders,
    body: JSON.stringify({ conversation_id: breakout.id }),
  });
  assert.equal(alicePromotion.status, 200);
  assert.deepEqual((await alicePromotion.json()).data, {
    room_id: room.id, conversation_id: breakout.id, is_primary: true,
  });

  const afterPromotion = await (await fetch(roomConversationsUrl, { headers: aliceHeaders })).json();
  assert.equal(afterPromotion.data[0].id, breakout.id);
  assert.equal(afterPromotion.data.find(item => item.id === breakout.id).is_primary, true);
  assert.equal(afterPromotion.data.find(item => item.id === main.id).is_primary, false);

  const bobAfterPromotion = await (await fetch(roomConversationsUrl, { headers: bobHeaders })).json();
  assert.deepEqual(bobAfterPromotion.data.map(item => item.id), [main.id],
    'primary designation does not grant conversation participation');
  assert.equal(bobAfterPromotion.data[0].is_primary, false,
    'primary designation does not reveal the hidden stream or its transcript');

  const createdBobThread = await fetch(roomConversationsUrl, {
    method: 'POST',
    headers: bobHeaders,
    body: JSON.stringify({ resident_id: resident.id, summary: 'Bob independent thread' }),
  });
  assert.equal(createdBobThread.status, 201);
  const bobThread = (await createdBobThread.json()).data;
  assert.notEqual(bobThread.id, main.id);
  assert.notEqual(bobThread.id, breakout.id);

  const bobStreams = await (await fetch(roomConversationsUrl, { headers: bobHeaders })).json();
  assert.deepEqual(new Set(bobStreams.data.map(item => item.id)), new Set([main.id, bobThread.id]));
  const aliceAfterBobThread = await (await fetch(roomConversationsUrl, { headers: aliceHeaders })).json();
  assert.deepEqual(new Set(aliceAfterBobThread.data.map(item => item.id)), new Set([main.id, breakout.id]),
    'conversation creation and membership remain independent within one room');

  const aliceMainMessage = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/messages', {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ role: 'user', content: 'Main conversation only.' }),
  });
  assert.equal(aliceMainMessage.status, 201);
  const aliceBreakoutMessage = await fetch(baseUrl + '/api/v1/conversations/' + breakout.id + '/messages', {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ role: 'user', content: 'Breakout conversation only.' }),
  });
  assert.equal(aliceBreakoutMessage.status, 201);
  const mainMessages = await (await fetch(
    baseUrl + '/api/v1/conversations/' + main.id + '/messages', { headers: aliceHeaders },
  )).json();
  const breakoutMessages = await (await fetch(
    baseUrl + '/api/v1/conversations/' + breakout.id + '/messages', { headers: aliceHeaders },
  )).json();
  assert.deepEqual(mainMessages.data.map(item => item.content), ['Main conversation only.']);
  assert.deepEqual(breakoutMessages.data.map(item => item.content), ['Breakout conversation only.']);

  assert.equal((await fetch(roomConversationsUrl, { headers: malloryHeaders })).status, 404);
  assert.equal((await fetch(roomConversationsUrl, {
    method: 'POST', headers: malloryHeaders,
    body: JSON.stringify({ resident_id: resident.id, summary: 'Unauthorized' }),
  })).status, 404);
  assert.equal((await fetch(primaryUrl, {
    method: 'PUT', headers: malloryHeaders,
    body: JSON.stringify({ conversation_id: main.id }),
  })).status, 404, 'outsiders cannot change a room primary conversation');
  const ownerPrivateRoom = await fetch(roomConversationsUrl, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(ownerPrivateRoom.status, 404,
    'owner governance does not grant access to private room conversation transcripts');
  assert.equal((await fetch(primaryUrl, {
    method: 'PUT', headers: { 'X-API-Key': TEST_OWNER_API_KEY },
    body: JSON.stringify({ conversation_id: main.id }),
  })).status, 404, 'owner governance cannot administer private-room conversation selection');
});


test('human conversation invitation acceptance starts a fresh history boundary inside an existing room', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'conversation-history-manager');
  const bob = createUser(server, 'conversation-history-invitee');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, aliceHeaders, 'Conversation history boundary');

  const roomInvitationResponse = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(roomInvitationResponse.status, 201);
  const roomInvitation = (await roomInvitationResponse.json()).data;
  const roomAccepted = await fetch(
    baseUrl + '/api/v1/room-invitations/' + roomInvitation.id + '/accept',
    { method: 'POST', headers: bobHeaders },
  );
  assert.equal(roomAccepted.status, 200);

  const resident = server.storage.createResident({
    id: 'conversation-history-boundary-resident',
    name: 'History Resident',
    system_prompt: 'Private resident prompt.',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');

  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      resident_id: resident.id,
      title: 'History boundary test',
      user_ids: [bob.user.id],
    }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;

  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'This message predates the human invitation acceptance.',
  });
  assert.equal(
    (await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/state?limit=100', {
      headers: bobHeaders,
    })).status,
    404,
    'a pending invitation cannot read the thread',
  );

  const accepted = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations/accept',
    { method: 'POST', headers: bobHeaders },
  );
  assert.equal(accepted.status, 200);

  const afterAcceptance = await (await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/state?limit=100',
    { headers: bobHeaders },
  )).json();
  assert.equal(afterAcceptance.success, true);
  assert.deepEqual(afterAcceptance.data.messages, [],
    'acceptance does not reveal messages that predate the accepted conversation membership');

  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'This message was posted after acceptance.',
  });
  const afterNewMessage = await (await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/state?limit=100',
    { headers: bobHeaders },
  )).json();
  assert.deepEqual(
    afterNewMessage.data.messages.map(message => message.content),
    ['This message was posted after acceptance.'],
    'messages posted after acceptance remain visible',
  );
  const humanMembership = server.storage.db.prepare(`
    SELECT joined_after_sequence
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'user' AND participant_id = ?
  `).get(conversation.id, bob.user.id);
  assert.ok(humanMembership.joined_after_sequence > 0,
    'the exact accepted sequence is persisted on the human participant');
});

test('room conversation lifecycle supports rename, archive, safe restore, and primary promotion', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-lifecycle-alice');
  const bob = createUser(server, 'room-lifecycle-bob');
  const carol = createUser(server, 'room-lifecycle-carol');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const carolHeaders = { 'X-API-Key': carol.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, aliceHeaders, 'Conversation lifecycle room');
  const resident = server.storage.createResident({
    id: 'room-lifecycle-resident',
    name: 'Lifecycle Resident',
    system_prompt: 'Room lifecycle test resident.',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');

  const roomInvite = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(roomInvite.status, 201);
  const roomInvitation = (await roomInvite.json()).data;
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + roomInvitation.id + '/accept', {
    method: 'POST', headers: bobHeaders,
  })).status, 200);
  const carolRoomInvite = await invite(baseUrl, aliceHeaders, room.id, carol.user.id);
  assert.equal(carolRoomInvite.status, 201);
  const carolRoomInvitation = (await carolRoomInvite.json()).data;
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + carolRoomInvitation.id + '/accept', {
    method: 'POST', headers: carolHeaders,
  })).status, 200);
  server.storage.db.prepare(`
    UPDATE house_room_members SET role = 'admin'
    WHERE room_id = ? AND member_kind = 'user' AND member_id = ?
  `).run(room.id, carol.user.id);

  const conversationsUrl = baseUrl + '/api/v1/rooms/' + room.id + '/conversations';
  const createdMain = await fetch(conversationsUrl, {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ resident_id: resident.id, summary: 'Context stays separate', title: 'Main discussion' }),
  });
  assert.equal(createdMain.status, 201);
  const main = (await createdMain.json()).data;
  assert.equal(main.title, 'Main discussion');
  assert.equal(main.is_primary, true);

  const createdBreakout = await fetch(conversationsUrl, {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ resident_id: resident.id, summary: 'A focused side topic' }),
  });
  assert.equal(createdBreakout.status, 201);
  const breakout = (await createdBreakout.json()).data;
  assert.equal(breakout.is_primary, false);

  const conversationUrl = baseUrl + '/api/v1/rooms/' + room.id + '/conversations/' + main.id;
  const ownerPrivateRoomRename = await fetch(conversationUrl, {
    method: 'PATCH', headers: { 'X-API-Key': TEST_OWNER_API_KEY },
    body: JSON.stringify({ title: 'Owner cannot inspect private thread' }),
  });
  assert.equal(ownerPrivateRoomRename.status, 404,
    'owner governance does not grant access to private-room conversations');
  const ownerPrivateRoomArchive = await fetch(conversationUrl + '/archive', {
    method: 'POST', headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(ownerPrivateRoomArchive.status, 404,
    'owner governance cannot archive a private-room conversation');
  const unauthorizedRename = await fetch(conversationUrl, {
    method: 'PATCH', headers: bobHeaders, body: JSON.stringify({ title: 'Not my thread' }),
  });
  assert.equal(unauthorizedRename.status, 404,
    'room membership alone does not disclose or grant management rights over another participant’s thread');

  const pendingConversationInvite = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/invitations', {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ user_id: carol.user.id }),
  });
  assert.equal(pendingConversationInvite.status, 201);

  const firstHumanInvitation = (await pendingConversationInvite.json()).data;
  assert.equal(firstHumanInvitation.invited, true);
  assert.equal(firstHumanInvitation.status, 'pending');
  assert.ok(firstHumanInvitation.invitation_id, 'human conversation invitations receive stable invitation IDs');
  const carolInbox = await (await fetch(baseUrl + '/api/v1/conversations/invitations', {
    headers: carolHeaders,
  })).json();
  const inboxItem = carolInbox.data.find(item => item.conversation_id === main.id);
  assert.equal(inboxItem.invitation_id, firstHumanInvitation.invitation_id);

  const duplicateHumanInvitation = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/invitations', {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ user_id: carol.user.id }),
  });
  assert.equal(duplicateHumanInvitation.status, 201);
  const duplicateHumanInvitationData = (await duplicateHumanInvitation.json()).data;
  assert.equal(duplicateHumanInvitationData.invited, false);
  assert.equal(duplicateHumanInvitationData.reason, 'invitation_pending');
  assert.equal(duplicateHumanInvitationData.invitation_id, firstHumanInvitation.invitation_id,
    'a duplicate pending invite is idempotent and reuses the current invitation ID');

  const declinedHumanInvitation = await fetch(
    baseUrl + '/api/v1/conversations/' + main.id + '/invitations/decline',
    { method: 'POST', headers: carolHeaders },
  );
  assert.equal(declinedHumanInvitation.status, 200);
  const declinedHumanInvitationData = (await declinedHumanInvitation.json()).data;
  assert.ok(Array.isArray(declinedHumanInvitationData.participants),
    'accept and decline return the same participant-list shape');
  assert.equal(declinedHumanInvitationData.participants.find(participant =>
    participant.participant_kind === 'user' && participant.participant_id === carol.user.id).status, 'declined');

  const reissuedHumanInvitation = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/invitations', {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ user_id: carol.user.id }),
  });
  assert.equal(reissuedHumanInvitation.status, 201);
  const reissuedHumanInvitationData = (await reissuedHumanInvitation.json()).data;
  assert.equal(reissuedHumanInvitationData.invited, true);
  assert.notEqual(reissuedHumanInvitationData.invitation_id, firstHumanInvitation.invitation_id,
    'a declined human invitation can be reissued with a fresh ID');
  const renamed = await fetch(conversationUrl, {
    method: 'PATCH', headers: aliceHeaders, body: JSON.stringify({ title: 'House announcements' }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).data.renamed, true);
  const renamedConversation = await fetch(baseUrl + '/api/v1/conversations/' + main.id, {
    headers: aliceHeaders,
  });
  assert.equal((await renamedConversation.json()).data.title, 'House announcements');
  const invalidRename = await fetch(conversationUrl, {
    method: 'PATCH', headers: aliceHeaders, body: JSON.stringify({ title: '   ' }),
  });
  assert.equal(invalidRename.status, 400);

  const activeTurn = server.storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: main.id,
    idempotency_key: 'room-lifecycle-active-turn',
    user_message: { id: 'room-lifecycle-active-message', content: 'A turn must settle first.' },
  });
  const archiveUrl = conversationUrl + '/archive';
  const blockedArchive = await fetch(archiveUrl, { method: 'POST', headers: aliceHeaders });
  assert.equal(blockedArchive.status, 409);
  assert.equal((await blockedArchive.json()).code, 'CONVERSATION_ACTIVE_TURN');
  server.storage.cancelConversationTurn(activeTurn.turn.id, 'Cancelled by lifecycle test');

  const archivedResponse = await fetch(archiveUrl, { method: 'POST', headers: aliceHeaders });
  assert.equal(archivedResponse.status, 200);
  const archived = (await archivedResponse.json()).data;
  assert.equal(archived.archived, true);
  assert.equal(archived.primary_changed, true,
    'archiving the primary stream promotes the earliest remaining active stream');
  const archivedConversation = await fetch(baseUrl + '/api/v1/conversations/' + main.id, {
    headers: aliceHeaders,
  });
  const archivedConversationData = (await archivedConversation.json()).data;
  assert.equal(archivedConversationData.is_archived, true);
  assert.equal(archivedConversationData.is_primary, false);

  const activeStreams = await (await fetch(conversationsUrl, { headers: aliceHeaders })).json();
  assert.deepEqual(activeStreams.data.map(item => item.id), [breakout.id]);
  const allStreams = await (await fetch(conversationsUrl + '?include_archived=true', {
    headers: aliceHeaders,
  })).json();
  assert.deepEqual(new Set(allStreams.data.map(item => item.id)), new Set([main.id, breakout.id]));
  assert.equal(allStreams.data.find(item => item.id === main.id).is_archived, true);
  const bobArchivedStreams = await (await fetch(conversationsUrl + '?include_archived=true', {
    headers: bobHeaders,
  })).json();
  assert.deepEqual(bobArchivedStreams.data, [],
    'the archive filter does not bypass accepted conversation membership');
  const carolInboxAfterArchive = await (await fetch(baseUrl + '/api/v1/conversations/invitations', {
    headers: carolHeaders,
  })).json();
  assert.equal(carolInboxAfterArchive.data.some(item => item.conversation_id === main.id), false,
    'archived conversations no longer leave stale pending invitations in the human inbox');
  const carolDeclineArchived = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/invitations/decline', {
    method: 'POST', headers: carolHeaders,
  });
  assert.equal(carolDeclineArchived.status, 404,
    'declining, like accepting, is unavailable after the conversation is archived');

  const carolAcceptance = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/invitations/accept', {
    method: 'POST', headers: carolHeaders,
  });
  assert.equal(carolAcceptance.status, 404,
    'archiving prevents acceptance of a pending conversation invitation');

  const rejectedPost = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/messages', {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ role: 'user', content: 'This must remain read-only.' }),
  });
  assert.equal(rejectedPost.status, 409);
  assert.equal((await rejectedPost.json()).code, 'CONVERSATION_ARCHIVED');
  const readableHistory = await fetch(baseUrl + '/api/v1/conversations/' + main.id + '/messages', {
    headers: aliceHeaders,
  });
  assert.equal(readableHistory.status, 200,
    'archiving preserves history for participants who already had access');

  const rejectedArchivedRename = await fetch(conversationUrl, {
    method: 'PATCH', headers: aliceHeaders, body: JSON.stringify({ title: 'Rename while archived' }),
  });
  assert.equal(rejectedArchivedRename.status, 409);

  const restoredResponse = await fetch(conversationUrl + '/restore', {
    method: 'POST', headers: aliceHeaders,
  });
  assert.equal(restoredResponse.status, 200);
  const restored = (await restoredResponse.json()).data;
  assert.equal(restored.restored, true);
  const restoredConversation = await fetch(baseUrl + '/api/v1/conversations/' + main.id, {
    headers: aliceHeaders,
  });
  const restoredConversationData = (await restoredConversation.json()).data;
  assert.equal(restoredConversationData.is_archived, false);
  assert.equal(restoredConversationData.title, 'House announcements');
  assert.equal(restoredConversationData.is_primary, false,
    'restoring a conversation does not steal primary status from an existing active stream');

  const auditUrl = conversationUrl + '/events';
  const participantAuditResponse = await fetch(auditUrl, { headers: aliceHeaders });
  assert.equal(participantAuditResponse.status, 200);
  const participantAudit = (await participantAuditResponse.json()).data;
  assert.deepEqual(participantAudit.map(event => event.event_type), ['restored', 'archived', 'renamed']);
  assert.equal(participantAudit.every(event => event.titles_redacted === false), true);
  const renameEvent = participantAudit.find(event => event.event_type === 'renamed');
  assert.equal(renameEvent.previous_title, 'Main discussion');
  assert.equal(renameEvent.title, 'House announcements');

  const managerAuditResponse = await fetch(auditUrl, { headers: carolHeaders });
  assert.equal(managerAuditResponse.status, 200,
    'an authorized room manager can inspect operational events without becoming a conversation participant');
  const managerAudit = (await managerAuditResponse.json()).data;
  assert.equal(managerAudit.length, 3);
  assert.equal(managerAudit.every(event => event.titles_redacted === true), true);
  assert.equal(managerAudit.every(event => event.previous_title === null && event.title === null), true,
    'room management does not reveal a private conversation title history');

  const pagedAudit = await (await fetch(auditUrl + '?limit=1&offset=0', { headers: aliceHeaders })).json();
  assert.equal(pagedAudit.data.length, 1);
  assert.equal(pagedAudit.data[0].event_type, 'restored');

  assert.equal((await fetch(auditUrl, { headers: bobHeaders })).status, 404,
    'room membership alone does not grant access to a conversation lifecycle journal');
  assert.equal((await fetch(auditUrl, { headers: { 'X-API-Key': TEST_OWNER_API_KEY } })).status, 404,
    'owner governance does not grant private-room lifecycle access');

  const events = server.storage.db.prepare(`
    SELECT event_type, actor_kind, actor_id, previous_title, title
    FROM house_room_conversation_events
    WHERE conversation_id = ?
    ORDER BY created_at, rowid
  `).all(main.id);
  assert.deepEqual(events.map(event => event.event_type), ['renamed', 'archived', 'restored']);
  assert.ok(events.every(event => event.actor_kind === 'user' && event.actor_id === alice.user.id));
  assert.equal(events[0].previous_title, 'Main discussion');
  assert.equal(events[0].title, 'House announcements');

  const inviteBeforeRoomAccessLoss = await fetch(
    baseUrl + '/api/v1/conversations/' + breakout.id + '/invitations',
    { method: 'POST', headers: aliceHeaders, body: JSON.stringify({ user_id: carol.user.id }) },
  );
  assert.equal(inviteBeforeRoomAccessLoss.status, 201);
  assert.equal(server.storage.removeRoomMemberForActor(room.id, 'user', carol.user.id), true);
  const carolInboxAfterRoomLeave = await (await fetch(baseUrl + '/api/v1/conversations/invitations', {
    headers: carolHeaders,
  })).json();
  assert.equal(carolInboxAfterRoomLeave.data.some(item => item.conversation_id === breakout.id), false,
    'room conversation invitations disappear when the invitee loses room membership');
  const carolDeclineAfterRoomLeave = await fetch(
    baseUrl + '/api/v1/conversations/' + breakout.id + '/invitations/decline',
    { method: 'POST', headers: carolHeaders },
  );
  assert.equal(carolDeclineAfterRoomLeave.status, 404,
    'a user who has lost room membership cannot decide an invitation for that room');
});

test('a restored room conversation becomes primary when its room has no active primary stream', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-lifecycle-single-primary');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Single stream lifecycle room');
  const resident = server.storage.createResident({
    id: 'room-lifecycle-single-resident',
    name: 'Single Lifecycle Resident',
    system_prompt: 'Test resident.',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');
  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers,
    body: JSON.stringify({ resident_id: resident.id, title: 'Only stream' }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;
  const root = baseUrl + '/api/v1/rooms/' + room.id + '/conversations/' + conversation.id;
  assert.equal((await fetch(root + '/archive', { method: 'POST', headers })).status, 200);
  assert.equal((await fetch(root + '/restore', { method: 'POST', headers })).status, 200);
  const restored = server.storage.getConversation(conversation.id);
  assert.equal(restored.is_archived, false);
  assert.equal(restored.is_primary, true,
    'restoration fills the room primary slot when no other active stream owns it');
});


test('room conversation invitations require room membership and the invited resident decides independently', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-resident-invite-owner');
  const bob = createUser(server, 'room-resident-invite-member');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, aliceHeaders, 'Resident invitation room');

  const host = server.storage.createResident({
    id: 'room-resident-invitation-host',
    name: 'Conversation Host',
    system_prompt: 'PRIVATE_HOST_PROMPT',
    state: {},
  });
  const invited = server.storage.createResident({
    id: 'room-resident-invitation-target',
    name: 'Invited Resident',
    system_prompt: 'PRIVATE_INVITEE_PROMPT',
    state: { private_marker: 'PRIVATE_INVITEE_STATE' },
  });
  const outside = server.storage.createResident({
    id: 'room-resident-invitation-outsider',
    name: 'Outside Resident',
    system_prompt: 'PRIVATE_OUTSIDE_PROMPT',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');
  server.storage.addRoomMemberForActor(room.id, 'resident', invited.id, 'member');

  const bobRoomInvite = await invite(baseUrl, aliceHeaders, room.id, bob.user.id);
  assert.equal(bobRoomInvite.status, 201);
  const bobInvitation = (await bobRoomInvite.json()).data;
  assert.equal((await fetch(baseUrl + '/api/v1/room-invitations/' + bobInvitation.id + '/accept', {
    method: 'POST', headers: bobHeaders,
  })).status, 200);

  const conversationResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ resident_id: host.id, title: 'Shared planning', summary: 'Must not be copied into the invitation event.' }),
  });
  assert.equal(conversationResponse.status, 201);
  const conversation = (await conversationResponse.json()).data;
  const invitationUrl = baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations';

  const roomMemberCannotInvite = await fetch(invitationUrl, {
    method: 'POST', headers: bobHeaders, body: JSON.stringify({ resident_id: invited.id }),
  });
  assert.equal(roomMemberCannotInvite.status, 404,
    'room membership without conversation ownership or room-management authority is insufficient');

  const nonmemberInvite = await fetch(invitationUrl, {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ resident_id: outside.id }),
  });
  assert.equal(nonmemberInvite.status, 400);
  assert.equal((await nonmemberInvite.json()).code, 'ROOM_MEMBERSHIP_REQUIRED');

  const created = await fetch(invitationUrl, {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ resident_id: invited.id }),
  });
  assert.equal(created.status, 201);
  const invitation = (await created.json()).data;
  assert.equal(invitation.invited, true);
  assert.equal(invitation.status, 'pending');
  assert.equal(invitation.resident_id, invited.id);
  assert.equal(server.storage.isResidentAuthorizedForConversation(invited.id, conversation.id), false,
    'a pending invitation does not grant transcript participation');

  await new Promise(resolve => setImmediate(resolve));
  const event = server.storage.db.prepare(
    'SELECT payload FROM house_runtime_events WHERE event_id = ?',
  ).get('room-conversation-invitation:' + invitation.invitation_id);
  assert.ok(event, 'the invitation event is durably journaled');
  const eventPayload = JSON.parse(event.payload);
  assert.equal(eventPayload.data.invitation_id, invitation.invitation_id);
  assert.equal(eventPayload.data.conversation_id, conversation.id);
  assert.equal(eventPayload.data.target.id, invited.id);
  assert.equal(JSON.stringify(eventPayload).includes('Must not be copied'), false);
  assert.doesNotMatch(JSON.stringify(eventPayload), /PRIVATE_INVITEE_PROMPT|PRIVATE_INVITEE_STATE/);

  const principal = createResidentPrincipal(invited.id);
  const capability = 'house_room_conversations';
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes(capability));
  assert.equal(server.storage.isResidentCapabilityEnabled(invited.id, capability), false);
  const disabled = await server.toolExecutor.executeResidentCapability(
    invited.id, capability, { action: 'list_invitations' }, principal,
  );
  assert.equal(disabled.success, false);
  assert.equal(disabled.not_executed, true);

  server.storage.setResidentCapabilityEnabled(invited.id, capability, true);
  const listed = await server.toolExecutor.executeResidentCapability(
    invited.id, capability, { action: 'list_invitations' }, principal,
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].invitation_id, invitation.invitation_id);
  assert.equal(listed.data[0].conversation_id, conversation.id);
  assert.equal(Object.hasOwn(listed.data[0], 'summary'), false);
  assert.doesNotMatch(JSON.stringify(listed.data), /PRIVATE_INVITEE_PROMPT|PRIVATE_INVITEE_STATE/);

  const accepted = await server.toolExecutor.executeResidentCapability(
    invited.id, capability,
    { action: 'accept_invitation', invitation_id: invitation.invitation_id },
    principal,
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.status, 'accepted');
  assert.equal(server.storage.isResidentAuthorizedForConversation(invited.id, conversation.id), true);
  assert.equal(
    server.storage.listResidentRoomConversationFollows(invited.id)
      .some(follow => follow.conversation_id === conversation.id),
    true,
    'accepting the thread invitation subscribes the resident to its shared conversation',
  );
  assert.deepEqual(
    server.storage.listPendingRoomConversationInvitations(invited.id)
      .map(item => item.invitation_id),
    [],
  );
});

test('resident room conversation invitation decline is attributable and archived invitations cannot be accepted', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-resident-invite-lifecycle-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Invitation lifecycle room');
  const host = server.storage.createResident({
    id: 'room-resident-invitation-lifecycle-host',
    name: 'Lifecycle Host',
    system_prompt: 'Host prompt.',
    state: {},
  });
  const invitee = server.storage.createResident({
    id: 'room-resident-invitation-lifecycle-target',
    name: 'Lifecycle Invitee',
    system_prompt: 'Invitee prompt.',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');
  server.storage.addRoomMemberForActor(room.id, 'resident', invitee.id, 'member');
  server.storage.setResidentCapabilityEnabled(invitee.id, 'house_room_conversations', true);
  const principal = createResidentPrincipal(invitee.id);

  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers,
    body: JSON.stringify({ resident_id: host.id, title: 'Invitation decisions' }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;
  const invitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: invitee.id }),
  });
  assert.equal(invitationResponse.status, 201);
  const invitation = (await invitationResponse.json()).data;

  const declined = await server.toolExecutor.executeResidentCapability(
    invitee.id, 'house_room_conversations',
    { action: 'decline_invitation', invitation_id: invitation.invitation_id },
    principal,
  );
  assert.equal(declined.success, true);
  assert.equal(declined.data.status, 'declined');
  assert.equal(server.storage.isResidentAuthorizedForConversation(invitee.id, conversation.id), false);

  const reinvited = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: invitee.id }),
  });
  assert.equal(reinvited.status, 201);
  const secondInvitation = (await reinvited.json()).data;
  assert.notEqual(secondInvitation.invitation_id, invitation.invitation_id,
    'a declined invitation can be reissued with a fresh durable ID');

  const archived = await fetch(baseUrl + '/api/v1/rooms/' + room.id +
    '/conversations/' + conversation.id + '/archive', { method: 'POST', headers });
  assert.equal(archived.status, 200);
  const cannotAccept = await server.toolExecutor.executeResidentCapability(
    invitee.id, 'house_room_conversations',
    { action: 'accept_invitation', invitation_id: secondInvitation.invitation_id },
    principal,
  );
  assert.equal(cannotAccept.success, false);
  assert.equal(cannotAccept.not_executed, true);
  assert.equal(server.storage.isResidentAuthorizedForConversation(invitee.id, conversation.id), false);

  const events = server.storage.db.prepare(`
    SELECT event_type, actor_kind, actor_id, invitation_id
    FROM house_room_conversation_participant_events
    WHERE conversation_id = ?
    ORDER BY created_at, rowid
  `).all(conversation.id);
  assert.deepEqual(events.map(event => event.event_type), [
    'invitation_created', 'invitation_declined', 'invitation_created',
  ]);
  assert.equal(events[1].actor_kind, 'resident');
  assert.equal(events[1].actor_id, invitee.id);
});


test('resident conversation follows preserve the acceptance history boundary and never grant membership', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-follow-boundary-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Follow boundary room');
  const host = server.storage.createResident({
    id: 'room-follow-boundary-host', name: 'Follow Host', system_prompt: 'PRIVATE_HOST_CONTEXT', state: {},
  });
  const reader = server.storage.createResident({
    id: 'room-follow-boundary-reader', name: 'Follow Reader', system_prompt: 'PRIVATE_READER_CONTEXT', state: {},
  });
  const outsider = server.storage.createResident({
    id: 'room-follow-boundary-outsider', name: 'Follow Outsider', system_prompt: 'PRIVATE_OUTSIDER_CONTEXT', state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');
  server.storage.addRoomMemberForActor(room.id, 'resident', reader.id, 'member');

  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers,
    body: JSON.stringify({ resident_id: host.id, title: 'Followable topic' }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;
  server.storage.createConversationMessage({
    id: 'follow-boundary-before-acceptance',
    conversation_id: conversation.id,
    role: 'user',
    content: 'BEFORE_ACCEPTANCE_MUST_NOT_BE_VISIBLE',
    metadata: { sender: { kind: 'user', id: alice.user.id } },
  });

  const invitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: reader.id }),
  });
  assert.equal(invitationResponse.status, 201);
  const invitation = (await invitationResponse.json()).data;
  const capability = 'house_room_conversations';
  const principal = createResidentPrincipal(reader.id);
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes(capability));
  const disabled = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'follow_conversation', conversation_id: conversation.id }, principal,
  );
  assert.equal(disabled.success, false);
  assert.equal(disabled.not_executed, true);

  server.storage.setResidentCapabilityEnabled(reader.id, capability, true);
  const accepted = await server.toolExecutor.executeResidentCapability(
    reader.id, capability,
    { action: 'accept_invitation', invitation_id: invitation.invitation_id },
    principal,
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.status, 'accepted');
  const joinBoundary = server.storage.db.prepare(
    'SELECT joined_after_sequence FROM house_conversation_participants WHERE invitation_id = ?',
  ).get(invitation.invitation_id);
  assert.ok(joinBoundary.joined_after_sequence >= 1);

  server.storage.createConversationMessage({
    id: 'follow-boundary-after-acceptance',
    conversation_id: conversation.id,
    role: 'user',
    content: 'AFTER_ACCEPTANCE_VISIBLE_TO_READER',
    metadata: { sender: { kind: 'user', id: alice.user.id } },
  });
  const transcript = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'read_conversation', conversation_id: conversation.id }, principal,
  );
  assert.equal(transcript.success, true);
  assert.deepEqual(transcript.data.messages.map(message => message.id), ['follow-boundary-after-acceptance']);
  assert.doesNotMatch(JSON.stringify(transcript.data), /BEFORE_ACCEPTANCE_MUST_NOT_BE_VISIBLE|PRIVATE_READER_CONTEXT/);

  const followed = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'follow_conversation', conversation_id: conversation.id }, principal,
  );
  assert.equal(followed.success, true);
  assert.equal(followed.data.following, true);
  assert.equal(followed.data.changed, false,
    'accepting the invitation already starts following; an explicit follow is idempotent');
  const follows = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'list_follows' }, principal,
  );
  assert.equal(follows.success, true);
  assert.equal(follows.data.length, 1);
  assert.equal(follows.data[0].conversation_id, conversation.id);
  assert.equal(follows.data[0].has_pending_attention, false);

  const conversations = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'list_conversations' }, principal,
  );
  assert.equal(conversations.success, true);
  assert.equal(conversations.data.find(row => row.conversation_id === conversation.id)?.is_following, true);

  server.storage.setResidentCapabilityEnabled(outsider.id, capability, true);
  const outsiderFollow = await server.toolExecutor.executeResidentCapability(
    outsider.id, capability, { action: 'follow_conversation', conversation_id: conversation.id },
    createResidentPrincipal(outsider.id),
  );
  assert.equal(outsiderFollow.success, false);
  assert.equal(outsiderFollow.not_executed, true);

  const unfollowed = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'unfollow_conversation', conversation_id: conversation.id }, principal,
  );
  assert.equal(unfollowed.success, true);
  assert.equal(unfollowed.data.following, false);
  assert.equal(server.storage.isResidentAuthorizedForConversation(reader.id, conversation.id), true,
    'unfollowing never removes accepted conversation participation');
  const historicalFollow = server.storage.db.prepare(
    'SELECT unfollowed_at FROM house_room_conversation_follows WHERE id = ?',
  ).get(followed.data.follow_id);
  assert.ok(historicalFollow.unfollowed_at);
});

test('followed room attention coalesces human messages and respects explicit unfollow', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-follow-attention-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Follow attention room');
  const host = server.storage.createResident({
    id: 'room-follow-attention-host', name: 'Attention Host', system_prompt: 'Host prompt.', state: {},
  });
  const reader = server.storage.createResident({
    id: 'room-follow-attention-reader', name: 'Attention Reader', system_prompt: 'PRIVATE_READER_STATE', state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');
  server.storage.addRoomMemberForActor(room.id, 'resident', reader.id, 'member');
  const capability = 'house_room_conversations';
  server.storage.setResidentCapabilityEnabled(host.id, capability, true);
  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: host.id, title: 'Attention topic' }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;
  const invitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: reader.id }),
  });
  assert.equal(invitationResponse.status, 201);
  const invitation = (await invitationResponse.json()).data;
  const principal = createResidentPrincipal(reader.id);
  server.storage.setResidentCapabilityEnabled(reader.id, capability, true);
  const accepted = await server.toolExecutor.executeResidentCapability(
    reader.id, capability,
    { action: 'accept_invitation', invitation_id: invitation.invitation_id }, principal,
  );
  assert.equal(accepted.success, true);
  const followed = server.storage.listResidentRoomConversationFollows(reader.id)
    .find(follow => follow.conversation_id === conversation.id);
  assert.ok(followed, 'accepting the invitation subscribes the resident to the thread');

  const sendTurn = id => server.storage.createConversationTurn({
    resident_id: host.id,
    conversation_id: conversation.id,
    idempotency_key: 'follow-attention-key-' + id,
    user_message: {
      id,
      content: 'PRIVATE_MESSAGE_BODY_' + id,
      metadata: { sender: { kind: 'user', id: alice.user.id } },
    },
  });
  sendTurn('follow-attention-message-1');
  sendTurn('follow-attention-message-2');
  let candidates = server.storage.listPendingRoomConversationAttention(reader.id);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].follow_id, followed.follow_id);
  assert.equal(candidates[0].generation, 2);
  assert.equal(candidates[0].message_count, 2);
  assert.equal(candidates[0].latest_message_id, 'follow-attention-message-2');
  assert.doesNotMatch(JSON.stringify(candidates), /PRIVATE_MESSAGE_BODY|PRIVATE_READER_STATE/);

  assert.equal(server.storage.markRoomConversationAttentionQueued(
    followed.follow_id, candidates[0].generation,
  ), true);
  sendTurn('follow-attention-message-3');
  candidates = server.storage.listPendingRoomConversationAttention(reader.id);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].generation, 3);
  assert.equal(candidates[0].queued_generation, 2);
  assert.equal(candidates[0].message_count, 1);

  assert.equal(getWorkItemPolicy('room_conversation_attention')?.wake, 'preserve_rest');

  const unfollowed = await server.toolExecutor.executeResidentCapability(
    reader.id, capability, { action: 'unfollow_conversation', conversation_id: conversation.id }, principal,
  );
  assert.equal(unfollowed.success, true);
  assert.equal(server.storage.listPendingRoomConversationAttention(reader.id).length, 0);
  assert.equal(server.storage.isResidentAuthorizedForConversation(reader.id, conversation.id), true);
  const refollowed = server.storage.followRoomConversation(reader.id, conversation.id);
  assert.equal(refollowed.following, true);
  assert.notEqual(refollowed.follow_id, followed.follow_id);
  assert.equal(server.storage.listPendingRoomConversationAttention(reader.id).length, 0);
});



test('human room posts are stored without resident turns and notify followed autonomy', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'human-room-post-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Human room post');
  const host = server.storage.createResident({
    id: 'human-room-post-host', name: 'Room Host', system_prompt: 'Host prompt.', state: {},
  });
  const peer = server.storage.createResident({
    id: 'human-room-post-peer', name: 'Room Peer', system_prompt: 'Peer prompt.', state: {},
  });
  const reader = server.storage.createResident({
    id: 'human-room-post-reader', name: 'Room Reader', system_prompt: 'PRIVATE_READER_PROMPT', state: {},
  });
  for (const resident of [host, peer]) {
    server.storage.setResidentCapabilityEnabled(resident.id, 'house_room_conversations', true);
  }
  for (const resident of [host, peer, reader]) {
    server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');
  }

  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers, body: JSON.stringify({
      resident_id: host.id,
      resident_ids: [peer.id],
      title: 'Autonomy decides',
    }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;
  const notifiedConversations = [];
  const scheduler = server.api.autonomyScheduler;
  const originalNotifyRoomConversationMessage = scheduler.notifyRoomConversationMessage.bind(scheduler);
  scheduler.notifyRoomConversationMessage = async conversationId => {
    notifiedConversations.push(conversationId);
    return originalNotifyRoomConversationMessage(conversationId);
  };
  const primaryFollows = server.storage.listResidentRoomConversationFollows(host.id);
  assert.equal(primaryFollows.length, 1,
    'the primary resident follows a human-created room conversation they were explicitly selected for');
  assert.equal(primaryFollows[0].conversation_id, conversation.id);
  const peerFollows = server.storage.listResidentRoomConversationFollows(peer.id);
  assert.equal(peerFollows.length, 1,
    'every explicitly selected resident participant follows the shared thread');
  assert.equal(peerFollows[0].conversation_id, conversation.id);
  // Simulate a pre-existing room thread created before participant follows were added.
  server.storage.db.prepare(
    'DELETE FROM house_room_conversation_follows WHERE id IN (?, ?)',
  ).run(primaryFollows[0].follow_id, peerFollows[0].follow_id);

  const invitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: reader.id }),
  });
  assert.equal(invitationResponse.status, 201);
  const invitation = (await invitationResponse.json()).data;
  const capability = 'house_room_conversations';
  server.storage.setResidentCapabilityEnabled(reader.id, capability, true);
  const principal = createResidentPrincipal(reader.id);
  const accepted = await server.toolExecutor.executeResidentCapability(
    reader.id, capability,
    { action: 'accept_invitation', invitation_id: invitation.invitation_id }, principal,
  );
  assert.equal(accepted.success, true);
  const readerFollows = server.storage.listResidentRoomConversationFollows(reader.id);
  const followed = readerFollows.find(follow => follow.conversation_id === conversation.id);
  assert.ok(followed,
    'accepting a conversation invitation subscribes the resident to the shared thread');

  const messageId = 'human-room-post-idempotency';
  const imageDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF2kAAAAASUVORK5CYII=';
  const payload = {
    id: messageId,
    role: 'user',
    content: 'A room message, not a crafted prompt.',
    images: [imageDataUrl],
  };
  const post = () => fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': messageId },
    body: JSON.stringify(payload),
  });
  const first = await post();
  assert.equal(first.status, 201);
  const firstResult = (await first.json()).data;
  assert.equal(firstResult.status, 'stored');
  assert.equal(firstResult.created, true);
  assert.equal(firstResult.message.id, messageId);
  assert.equal(firstResult.message.role, 'user');
  assert.equal(firstResult.message.metadata.sender.kind, 'user');
  assert.equal(firstResult.message.metadata.sender.id, alice.user.id);
  assert.equal(firstResult.message.metadata.source, 'human_user');
  assert.equal(firstResult.message.attachments.length, 1);
  assert.equal(firstResult.message.attachments[0].mime_type, 'image/png');
  const attachmentResponse = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/messages/' + messageId +
      '/attachments/' + firstResult.message.attachments[0].id,
    { headers },
  );
  assert.equal(attachmentResponse.status, 200);
  assert.equal(
    Buffer.from(await attachmentResponse.arrayBuffer()).length,
    Buffer.from(imageDataUrl.split(',')[1], 'base64').length,
  );
  assert.equal(firstResult.turn, undefined);
  assert.deepEqual(notifiedConversations, [conversation.id],
    'a committed human room post is handed to autonomy exactly once');

  const turnCount = Number(server.storage.db.prepare(
    'SELECT COUNT(*) AS count FROM conversation_turns WHERE conversation_id = ?',
  ).get(conversation.id).count);
  assert.equal(turnCount, 0, 'a human room post must not create a resident inference turn');

  const pending = server.storage.listPendingRoomConversationAttention(reader.id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].follow_id, followed.follow_id);
  assert.equal(pending[0].generation, 1);
  assert.equal(pending[0].message_count, 1);

  const primaryPending = server.storage.listPendingRoomConversationAttention(host.id);
  assert.equal(primaryPending.length, 1,
    'the primary resident receives room attention without requiring a second follow action');
  assert.equal(primaryPending[0].conversation_id, conversation.id);
  assert.equal(primaryPending[0].message_count, 1);
  const peerPending = server.storage.listPendingRoomConversationAttention(peer.id);
  assert.equal(peerPending.length, 1,
    'additional accepted residents also receive their own attention opportunity');
  assert.equal(peerPending[0].conversation_id, conversation.id);
  assert.equal(peerPending[0].message_count, 1);
  assert.doesNotMatch(JSON.stringify([...pending, ...primaryPending, ...peerPending]), /A room message|PRIVATE_READER_PROMPT/,
    'attention records contain metadata only, not message bodies or resident prompt content');

  const retry = await post();
  assert.equal(retry.status, 201);
  const retryResult = (await retry.json()).data;
  assert.equal(retryResult.created, false);
  assert.equal(retryResult.message.id, messageId);
  assert.deepEqual(notifiedConversations, [conversation.id],
    'an idempotent retry must not restart the attention review window');
  assert.equal(server.storage.listConversationMessages(conversation.id, { limit: 20 }).length, 1);
  assert.equal(server.storage.listPendingRoomConversationAttention(reader.id)[0].generation, 1,
    'an idempotent retry must not create a second autonomy attention event');
  assert.equal(Number(server.storage.db.prepare(
    'SELECT COUNT(*) AS count FROM conversation_turns WHERE conversation_id = ?',
  ).get(conversation.id).count), 0);

  server.storage.unfollowRoomConversation(host.id, conversation.id);
  const secondPost = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'human-room-post-after-primary-unfollow' },
    body: JSON.stringify({
      id: 'human-room-post-after-primary-unfollow',
      role: 'user',
      content: 'A later room message after the primary resident unfollowed.',
    }),
  });
  assert.equal(secondPost.status, 201);
  assert.equal(server.storage.listPendingRoomConversationAttention(host.id).length, 0,
    'an explicit primary-resident unfollow is not silently reversed by a later room post');
  assert.equal(server.storage.listPendingRoomConversationAttention(peer.id).length, 1,
    'one participant unfollowing does not prevent other residents from receiving room attention');
});

test('accepted room residents can contribute with exact turn attribution and idempotent delivery', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-contribution-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Contribution room');
  const host = server.storage.createResident({
    id: 'room-contribution-host', name: 'Conversation Host', system_prompt: 'Host prompt.', state: {},
  });
  const sender = server.storage.createResident({
    id: 'room-contribution-sender', name: 'Room Contributor', system_prompt: 'Private sender prompt.', state: {},
  });
  const watcher = server.storage.createResident({
    id: 'room-contribution-watcher', name: 'Room Watcher', system_prompt: 'Private watcher prompt.', state: {},
  });
  const capability = 'house_room_conversations';
  for (const resident of [host, sender, watcher]) {
    server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');
    server.storage.setResidentCapabilityEnabled(resident.id, capability, true);
  }

  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: host.id, title: 'Contribution thread' }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;

  for (const resident of [sender, watcher]) {
    const invitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
      method: 'POST', headers, body: JSON.stringify({ resident_id: resident.id }),
    });
    assert.equal(invitationResponse.status, 201);
    const invitation = (await invitationResponse.json()).data;
    const accepted = await server.toolExecutor.executeResidentCapability(
      resident.id, capability,
      { action: 'accept_invitation', invitation_id: invitation.invitation_id },
      createResidentPrincipal(resident.id),
    );
    assert.equal(accepted.success, true);
    const follows = server.storage.listResidentRoomConversationFollows(resident.id);
    assert.equal(follows.length, 1,
      'accepting a room conversation invitation starts following the shared conversation');
    assert.equal(follows[0].conversation_id, conversation.id);
  }

  const originConversation = server.storage.createConversation({
    id: 'room-contribution-sender-autonomy', resident_id: sender.id, kind: 'autonomy',
  });
  const origin = server.storage.createConversationTurn({
    resident_id: sender.id,
    conversation_id: originConversation.id,
    idempotency_key: 'room-contribution-origin-turn-key',
    user_message: {
      id: 'room-contribution-origin-turn',
      content: 'Review the conversation and decide whether you have something useful to add.',
      metadata: { source: 'autonomy_cycle' },
    },
  });
  assert.equal(server.storage.startConversationTurn(origin.turn.id).started, true);
  const provenance = {
    conversation_id: originConversation.id,
    turn_id: origin.turn.id,
    call_id: 'call-room-contribution-once',
    source_message_id: origin.user_message.id,
    lifecycle_work_item: {
      id: 'room-conversation-attention:sender-follow:1',
      type: 'room_conversation_attention',
    },
    agency_cycle: true,
  };
  const args = {
    action: 'send_message',
    conversation_id: conversation.id,
    content: 'I can take responsibility for checking the references before we settle on an approach.',
  };

  const sent = await server.toolExecutor.executeResidentCapability(
    sender.id, capability, args, createResidentPrincipal(sender.id), null, provenance,
  );
  assert.equal(sent.success, true);
  assert.equal(sent.data.created, true);
  assert.equal(sent.data.message.role, 'assistant');
  assert.equal(sent.data.message.content, args.content);
  assert.deepEqual(sent.data.message.metadata.sender, {
    kind: 'resident', id: sender.id, display_name: sender.name,
  });
  assert.equal(sent.data.message.metadata.source, 'house_room_conversation_contribution');
  assert.equal(sent.data.message.metadata.origin.kind, 'resident_turn_tool_call');
  assert.equal(sent.data.message.metadata.origin.turn_id, origin.turn.id);
  assert.equal(sent.data.message.metadata.origin.call_id, provenance.call_id);
  assert.equal(sent.data.message.metadata.origin.agency_cycle, true);

  assert.equal(server.storage.completeConversationTurn(origin.turn.id, {
    id: 'room-contribution-origin-assistant',
    content: 'I added a useful contribution to the room.',
    metadata: { source: 'house_runtime' },
  }).turn.status, 'completed');

  const retried = await server.toolExecutor.executeResidentCapability(
    sender.id, capability, args, createResidentPrincipal(sender.id), null, provenance,
  );
  assert.equal(retried.success, true);
  assert.equal(retried.data.created, false);
  assert.equal(retried.data.message.id, sent.data.message.id,
    'replaying the same turn/tool call returns the original room message');
  assert.equal(server.storage.listPendingRoomConversationAttention(host.id)[0].generation, 1,
    'idempotent retries do not create duplicate attention');
  assert.equal(server.storage.listPendingRoomConversationAttention(watcher.id)[0].generation, 1);
  const conflictingRetry = await server.toolExecutor.executeResidentCapability(
    sender.id, capability, { ...args, content: 'A different body for the same call.' },
    createResidentPrincipal(sender.id), null, provenance,
  );
  assert.equal(conflictingRetry.success, false);
  assert.equal(conflictingRetry.not_executed, true);

  const transcript = server.storage.readResidentRoomConversationMessages(sender.id, conversation.id);
  assert.equal(transcript.messages.filter(message => message.id === sent.data.message.id).length, 1);
  const roomTurns = server.storage.db.prepare(
    'SELECT COUNT(*) AS count FROM conversation_turns WHERE conversation_id = ?',
  ).get(conversation.id);
  assert.equal(Number(roomTurns.count), 0,
    'a resident contribution is a room message, not a nested inference turn');
  assert.equal(server.storage.listPendingRoomConversationAttention(sender.id).length, 0,
    'a resident does not notify themselves about their own contribution');
  assert.equal(server.storage.listPendingRoomConversationAttention(host.id).length, 1,
    'a resident contribution creates attention for the primary resident');
  assert.equal(server.storage.listPendingRoomConversationAttention(watcher.id).length, 1,
    'a resident contribution creates attention for every other follower');
  assert.equal(server.storage.listPendingRoomConversationAttention(host.id)[0].latest_message_id, sent.data.message.id);
  assert.equal(server.storage.listPendingRoomConversationAttention(watcher.id)[0].latest_message_id, sent.data.message.id);

  const watcherFollow = server.storage.listResidentRoomConversationFollows(watcher.id)
    .find(follow => follow.conversation_id === conversation.id);
  const watcherAttention = server.storage.listPendingRoomConversationAttention(watcher.id)[0];
  assert.equal(server.storage.markRoomConversationAttentionQueued(
    watcherFollow.follow_id, watcherAttention.generation,
  ), true, 'simulate the watcher receiving the first resident message attention');

  const watcherOriginConversation = server.storage.createConversation({
    id: 'room-contribution-watcher-autonomy', resident_id: watcher.id, kind: 'autonomy',
  });
  const watcherOrigin = server.storage.createConversationTurn({
    resident_id: watcher.id,
    conversation_id: watcherOriginConversation.id,
    idempotency_key: 'room-contribution-watcher-origin-key',
    user_message: {
      id: 'room-contribution-watcher-origin',
      content: 'Respond to the shared room discussion if useful.',
      metadata: { source: 'autonomy_cycle' },
    },
  });
  assert.equal(server.storage.startConversationTurn(watcherOrigin.turn.id).started, true);
  const watcherProvenance = {
    conversation_id: watcherOriginConversation.id,
    turn_id: watcherOrigin.turn.id,
    call_id: 'call-room-contribution-watcher-once',
    source_message_id: watcherOrigin.user_message.id,
    lifecycle_work_item: {
      id: 'room-conversation-attention:watcher-follow:1',
      type: 'room_conversation_attention',
    },
    agency_cycle: true,
  };
  const watcherReply = await server.toolExecutor.executeResidentCapability(
    watcher.id, capability,
    {
      action: 'send_message',
      conversation_id: conversation.id,
      content: 'I checked the references and agree that we should validate them before deciding.',
    },
    createResidentPrincipal(watcher.id), null, watcherProvenance,
  );
  assert.equal(watcherReply.success, true);
  assert.equal(watcherReply.data.created, true);
  assert.equal(server.storage.completeConversationTurn(watcherOrigin.turn.id, {
    id: 'room-contribution-watcher-origin-assistant',
    content: 'I added my findings to the shared room thread.',
    metadata: { source: 'house_runtime' },
  }).turn.status, 'completed');

  const senderFollow = server.storage.listResidentRoomConversationFollows(sender.id)
    .find(follow => follow.conversation_id === conversation.id);
  const hostAfterReply = server.storage.listPendingRoomConversationAttention(host.id)[0];
  const senderAfterReply = server.storage.listPendingRoomConversationAttention(sender.id)[0];
  assert.equal(hostAfterReply.generation, 2);
  assert.equal(hostAfterReply.message_count, 2,
    'the host can catch up on both resident contributions as one coalesced attention opportunity');
  assert.equal(hostAfterReply.latest_message_id, watcherReply.data.message.id);
  assert.equal(senderAfterReply.follow_id, senderFollow.follow_id);
  assert.equal(senderAfterReply.latest_message_id, watcherReply.data.message.id,
    'the first resident contributor receives a new opportunity to continue the exchange');
  assert.equal(server.storage.listPendingRoomConversationAttention(watcher.id).length, 0,
    'the second resident is not notified about their own reply');
});

test('room membership alone does not authorize a resident to contribute to a conversation', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-contribution-authorization-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Contribution authorization room');
  const host = server.storage.createResident({
    id: 'room-contribution-authorization-host', name: 'Thread Host', system_prompt: 'Host prompt.', state: {},
  });
  const outsider = server.storage.createResident({
    id: 'room-contribution-authorization-outsider', name: 'Room Member Only', system_prompt: 'Outsider prompt.', state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');
  server.storage.addRoomMemberForActor(room.id, 'resident', outsider.id, 'member');
  server.storage.setResidentCapabilityEnabled(outsider.id, 'house_room_conversations', true);

  const created = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST', headers, body: JSON.stringify({ resident_id: host.id, title: 'Accepted participants only' }),
  });
  assert.equal(created.status, 201);
  const conversation = (await created.json()).data;

  const originConversation = server.storage.createConversation({
    id: 'room-contribution-outsider-autonomy', resident_id: outsider.id, kind: 'autonomy',
  });
  const origin = server.storage.createConversationTurn({
    resident_id: outsider.id,
    conversation_id: originConversation.id,
    idempotency_key: 'room-contribution-outsider-turn-key',
    user_message: {
      id: 'room-contribution-outsider-turn',
      content: 'I want to contribute to a room I can access.',
      metadata: { source: 'autonomy_cycle' },
    },
  });
  assert.equal(server.storage.startConversationTurn(origin.turn.id).started, true);
  const rejected = await server.toolExecutor.executeResidentCapability(
    outsider.id, 'house_room_conversations',
    { action: 'send_message', conversation_id: conversation.id, content: 'I have something to add.' },
    createResidentPrincipal(outsider.id),
    null,
    {
      conversation_id: originConversation.id,
      turn_id: origin.turn.id,
      call_id: 'call-room-contribution-not-a-participant',
      source_message_id: origin.user_message.id,
      agency_cycle: true,
    },
  );
  assert.equal(rejected.success, false);
  assert.equal(rejected.not_executed, true);
  assert.equal(server.storage.db.prepare(
    'SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = ?',
  ).get(conversation.id).count, 0);
  assert.equal(server.storage.completeConversationTurn(origin.turn.id, {
    id: 'room-contribution-outsider-assistant',
    content: 'I did not contribute because I had not accepted this conversation.',
    metadata: { source: 'test' },
  }).turn.status, 'completed');
});


test('residents can start attributed room discussions and invite room members by consent', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-discussion-creator-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Resident-initiated discussion room');
  const humanInvitee = createUser(server, 'room-discussion-human-member');
  const humanOutsider = createUser(server, 'room-discussion-human-outsider');
  const humanHeaders = { 'X-API-Key': humanInvitee.key, 'Content-Type': 'application/json' };
  const humanRoomInviteResponse = await invite(baseUrl, headers, room.id, humanInvitee.user.id);
  assert.equal(humanRoomInviteResponse.status, 201);
  const humanRoomInvitation = (await humanRoomInviteResponse.json()).data;
  const humanRoomAccepted = await fetch(
    baseUrl + '/api/v1/room-invitations/' + humanRoomInvitation.id + '/accept',
    { method: 'POST', headers: humanHeaders },
  );
  assert.equal(humanRoomAccepted.status, 200);
  const creator = server.storage.createResident({
    id: 'room-discussion-creator', name: 'Discussion Starter', system_prompt: 'Private creator prompt.', state: {},
  });
  const invitee = server.storage.createResident({
    id: 'room-discussion-invitee', name: 'Invited Resident', system_prompt: 'Private invitee prompt.', state: {},
  });
  const nonMember = server.storage.createResident({
    id: 'room-discussion-nonmember', name: 'Uninvited Resident', system_prompt: 'Private nonmember prompt.', state: {},
  });
  for (const resident of [creator, invitee]) {
    server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');
    server.storage.setResidentCapabilityEnabled(resident.id, 'house_room_conversations', true);
  }

  const capability = 'house_room_conversations';
  const principal = createResidentPrincipal(creator.id);
  const rooms = await server.toolExecutor.executeResidentCapability(
    creator.id, capability, { action: 'list_rooms' }, principal,
  );
  assert.equal(rooms.success, true);
  assert.ok(rooms.data.some(item => item.room_id === room.id));
  assert.equal(rooms.data.some(item => item.room_id === 'not-a-room'), false);
  const roster = await server.toolExecutor.executeResidentCapability(
    creator.id, capability, { action: 'list_room_members', room_id: room.id }, principal,
  );
  assert.equal(roster.success, true);
  assert.deepEqual(
    roster.data.members.filter(item => item.member_kind === 'resident')
      .map(item => item.resident_id).sort(),
    [creator.id, invitee.id].sort(),
  );
  assert.equal(roster.data.members.some(item => item.member_kind === 'resident' && item.resident_id === nonMember.id), false);
  assert.ok(roster.data.members.some(item =>
    item.member_kind === 'resident' && item.resident_id === creator.id && item.name === creator.name));
  const humanRosterEntry = roster.data.members.find(item =>
    item.member_kind === 'user' && item.user_id === humanInvitee.user.id);
  assert.equal(humanRosterEntry?.name, humanInvitee.user.display_name);
  assert.equal(humanRosterEntry?.member_id, humanInvitee.user.id);
  assert.equal(roster.data.members.some(item =>
    item.member_kind === 'user' && item.user_id === humanOutsider.user.id), false);
  assert.doesNotMatch(JSON.stringify(roster.data), /login_name|api_key|PRIVATE_|system_prompt|email/i,
    'the mixed roster exposes only safe public identity fields');

  const originConversation = server.storage.createConversation({
    id: 'room-discussion-origin-autonomy', resident_id: creator.id, kind: 'autonomy',
  });
  const origin = server.storage.createConversationTurn({
    resident_id: creator.id,
    conversation_id: originConversation.id,
    idempotency_key: 'room-discussion-origin-turn-key',
    user_message: {
      id: 'room-discussion-origin-message',
      content: 'Consider whether a focused discussion would help other members of this room.',
      metadata: { source: 'autonomy_cycle' },
    },
  });
  assert.equal(server.storage.startConversationTurn(origin.turn.id).started, true);
  const provenance = {
    conversation_id: originConversation.id,
    turn_id: origin.turn.id,
    call_id: 'call-create-room-discussion-once',
    source_message_id: origin.user_message.id,
    lifecycle_work_item: {
      id: 'self-directed:room-discussion-creator',
      type: 'self_directed',
    },
    agency_cycle: true,
  };
  const args = {
    action: 'create_conversation',
    room_id: room.id,
    title: 'Coordinating the next research pass',
    summary: 'A focused room discussion for coordinating follow-up research.',
    invite_resident_ids: [invitee.id],
  };
  const created = await server.toolExecutor.executeResidentCapability(
    creator.id, capability, args, principal, null, provenance,
  );
  assert.equal(created.success, true);
  assert.equal(created.data.created, true);
  const conversation = created.data.conversation;
  const humanInviteProvenance = { ...provenance, call_id: 'call-invite-human-room-member' };
  const humanInvitationResult = await server.toolExecutor.executeResidentCapability(
    creator.id, capability,
    { action: 'invite_user', conversation_id: conversation.id, user_id: humanInvitee.user.id },
    principal, null, humanInviteProvenance,
  );
  assert.equal(humanInvitationResult.success, true);
  assert.equal(humanInvitationResult.data.invited, true);
  assert.equal(humanInvitationResult.data.invited_by_kind, 'resident');
  assert.equal(humanInvitationResult.data.invited_by_name, creator.name);
  const repeatHumanInvitation = server.storage.inviteUserToResidentRoomConversation(
    conversation.id, creator.id, humanInvitee.user.id,
  );
  assert.equal(repeatHumanInvitation.invited, false);
  assert.equal(repeatHumanInvitation.reason, 'invitation_pending');
  assert.equal(repeatHumanInvitation.invitation_id, humanInvitationResult.data.invitation_id);

  const humanInbox = server.storage.listPendingConversationInvitations(humanInvitee.user.id);
  const pendingHumanInvitation = humanInbox.find(item => item.conversation_id === conversation.id);
  assert.equal(pendingHumanInvitation?.invitation_id, humanInvitationResult.data.invitation_id);
  assert.equal(pendingHumanInvitation?.invited_by_kind, 'resident');
  assert.equal(pendingHumanInvitation?.invited_by_name, creator.name);
  const humanInviterRecord = server.storage.db.prepare(`
    SELECT invited_by_user_id, invited_by_resident_id, status
    FROM house_conversation_participants
    WHERE conversation_id = ? AND participant_kind = 'user' AND participant_id = ?
  `).get(conversation.id, humanInvitee.user.id);
  assert.equal(humanInviterRecord.invited_by_user_id, null);
  assert.equal(humanInviterRecord.invited_by_resident_id, creator.id);
  assert.equal(humanInviterRecord.status, 'pending');

  server.storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'This room discussion message predates the human acceptance.',
  });
  assert.equal(
    (await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/state?limit=100', {
      headers: humanHeaders,
    })).status,
    404,
    'an existing room member cannot read a resident-created discussion before accepting its invitation',
  );
  const humanAccepted = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations/accept',
    { method: 'POST', headers: humanHeaders },
  );
  assert.equal(humanAccepted.status, 200);
  const humanAfterAcceptance = await (await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/state?limit=100',
    { headers: humanHeaders },
  )).json();
  assert.deepEqual(humanAfterAcceptance.data.messages, [],
    'acceptance does not reveal messages posted before the resident invitation');
  assert.equal(
    server.storage.getRoomMemberForActor(room.id, 'user', humanInvitee.user.id).member_id,
    humanInvitee.user.id,
    'conversation acceptance does not add or alter room membership',
  );

  const outsiderInvite = await server.toolExecutor.executeResidentCapability(
    creator.id, capability,
    { action: 'invite_user', conversation_id: conversation.id, user_id: humanOutsider.user.id },
    principal, null, { ...provenance, call_id: 'call-invite-nonmember-human' },
  );
  assert.equal(outsiderInvite.success, false);
  assert.equal(outsiderInvite.not_executed, true,
    'a resident cannot invite a human who has not been admitted to the room');

  assert.equal(conversation.room_id, room.id);
  assert.equal(conversation.resident_id, creator.id);
  assert.equal(conversation.title, args.title);

  const participants = created.data.participants;
  assert.equal(participants.find(item =>
    item.participant_kind === 'resident' && item.participant_id === creator.id,
  ).role, 'owner');
  assert.equal(participants.find(item =>
    item.participant_kind === 'resident' && item.participant_id === creator.id,
  ).status, 'accepted');
  assert.equal(participants.find(item =>
    item.participant_kind === 'resident' && item.participant_id === invitee.id,
  ).status, 'pending');
  assert.equal(server.storage.isResidentAuthorizedForConversation(invitee.id, conversation.id), false,
    'a room invitation does not grant conversation participation before acceptance');

  const originRecord = server.storage.db.prepare(`
    SELECT creator_resident_id, originating_turn_id, originating_call_id,
      source_conversation_id, source_message_id, source_work_item_id,
      source_work_item_type, trigger_type, invitation_ids_json
    FROM house_room_conversation_origins WHERE conversation_id = ?
  `).get(conversation.id);
  assert.equal(originRecord.creator_resident_id, creator.id);
  assert.equal(originRecord.originating_turn_id, provenance.turn_id);
  assert.equal(originRecord.originating_call_id, provenance.call_id);
  assert.equal(originRecord.source_conversation_id, originConversation.id);
  assert.equal(originRecord.source_message_id, origin.user_message.id);
  assert.equal(originRecord.source_work_item_id, provenance.lifecycle_work_item.id);
  assert.equal(originRecord.source_work_item_type, 'self_directed');
  assert.equal(originRecord.trigger_type, 'autonomy_opportunity');
  const durableInvitation = JSON.parse(originRecord.invitation_ids_json)[0];
  assert.equal(durableInvitation.resident_id, invitee.id);
  assert.equal(durableInvitation.invitation_id, created.data.invitations[0].invitation_id);

  const journalEvent = server.storage.db.prepare(
    'SELECT payload FROM house_runtime_events WHERE event_id = ?',
  ).get('room-conversation-invitation:' + durableInvitation.invitation_id);
  assert.ok(journalEvent, 'the resident invitation event commits with the discussion');
  const journalEventPayload = JSON.parse(journalEvent.payload);
  assert.equal(journalEventPayload.data.actor.kind, 'resident');
  assert.equal(journalEventPayload.data.actor.id, creator.id);

  const participantEvents = server.storage.db.prepare(`
    SELECT event_type, actor_kind, actor_id, subject_id
    FROM house_room_conversation_participant_events
    WHERE conversation_id = ?
  `).all(conversation.id);
  assert.deepEqual(participantEvents.map(item => ({
    event_type: item.event_type, actor_kind: item.actor_kind,
    actor_id: item.actor_id, subject_id: item.subject_id,
  })), [{
    event_type: 'invitation_created', actor_kind: 'resident',
    actor_id: creator.id, subject_id: invitee.id,
  }]);

  const inbox = await server.toolExecutor.executeResidentCapability(
    invitee.id, capability, { action: 'list_invitations' },
    createResidentPrincipal(invitee.id),
  );
  assert.equal(inbox.success, true);
  assert.equal(inbox.data.length, 1);
  assert.equal(inbox.data[0].invited_by_kind, 'resident');
  assert.equal(inbox.data[0].invited_by_resident_id, creator.id);
  assert.equal(inbox.data[0].invited_by_name, creator.name);
  assert.equal(inbox.data[0].conversation_id, conversation.id);

  const deniedRead = await server.toolExecutor.executeResidentCapability(
    invitee.id, capability,
    { action: 'read_conversation', conversation_id: conversation.id },
    createResidentPrincipal(invitee.id),
  );
  assert.equal(deniedRead.success, false);
  assert.equal(deniedRead.not_executed, true);

  const accepted = await server.toolExecutor.executeResidentCapability(
    invitee.id, capability,
    { action: 'accept_invitation', invitation_id: created.data.invitations[0].invitation_id },
    createResidentPrincipal(invitee.id),
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.status, 'accepted');
  assert.equal(server.storage.isResidentAuthorizedForConversation(invitee.id, conversation.id), true);
  const nonOwnerHumanInvite = await server.toolExecutor.executeResidentCapability(
    invitee.id, capability,
    { action: 'invite_user', conversation_id: conversation.id, user_id: humanInvitee.user.id },
    createResidentPrincipal(invitee.id), null,
    { ...provenance, call_id: 'call-non-owner-invite-human' },
  );
  assert.equal(nonOwnerHumanInvite.success, false);
  assert.equal(nonOwnerHumanInvite.not_executed, true,
    'an invited resident cannot invite humans to a discussion they did not create');
  assert.equal(server.storage.getRoomMemberForActor(room.id, 'resident', invitee.id).member_id, invitee.id,
    'conversation acceptance does not change room membership');
  assert.equal(server.storage.listResidentRoomConversationFollows(invitee.id).some(
    item => item.conversation_id === conversation.id,
  ), true, 'acceptance starts following the shared thread by default');

  const creatorFollows = await server.toolExecutor.executeResidentCapability(
    creator.id, capability, { action: 'list_follows' }, principal,
  );
  assert.equal(creatorFollows.success, true);
  assert.ok(creatorFollows.data.some(item => item.conversation_id === conversation.id),
    'the resident who started a discussion automatically follows its own thread');

  // The originating autonomy turn can post the first contribution into the
  // new room thread without creating a synthetic prompt or room-local turn.
  const opener = await server.toolExecutor.executeResidentCapability(
    creator.id, capability,
    {
      action: 'send_message',
      conversation_id: conversation.id,
      content: 'I opened this thread so we can coordinate the research pass in one place.',
    },
    principal,
    null,
    { ...provenance, call_id: 'call-open-created-room-discussion' },
  );
  assert.equal(opener.success, true);
  assert.equal(opener.data.created, true);
  const humanTranscriptResponse = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/state?limit=100',
    { headers: humanHeaders },
  );
  assert.equal(humanTranscriptResponse.status, 200);
  const humanTranscript = await humanTranscriptResponse.json();
  assert.deepEqual(humanTranscript.data.messages.map(item => item.content), [
    'I opened this thread so we can coordinate the research pass in one place.',
  ], 'the human sees contributions posted after accepting, but not earlier thread history');
  const transcript = await server.toolExecutor.executeResidentCapability(
    invitee.id, capability,
    { action: 'read_conversation', conversation_id: conversation.id },
    createResidentPrincipal(invitee.id),
  );
  assert.equal(transcript.success, true);
  assert.deepEqual(transcript.data.messages.map(item => item.content), [
    'I opened this thread so we can coordinate the research pass in one place.',
  ]);
  assert.equal(server.storage.db.prepare(
    'SELECT COUNT(*) AS count FROM conversation_turns WHERE conversation_id = ?',
  ).get(conversation.id).count, 0,
  'the private autonomy turn remains the only inference turn; the new room thread contains messages only');

  // Creation retries return the same discussion and exact invitation identity.
  assert.equal(server.storage.completeConversationTurn(origin.turn.id, {
    id: 'room-discussion-origin-assistant',
    content: 'I created a focused discussion for the room.',
    metadata: { source: 'house_runtime' },
  }).turn.status, 'completed');
  const retried = await server.toolExecutor.executeResidentCapability(
    creator.id, capability, args, principal, null, provenance,
  );
  assert.equal(retried.success, true);
  assert.equal(retried.data.created, false);
  assert.equal(retried.data.conversation.id, conversation.id);
  assert.equal(retried.data.invitations[0].invitation_id, created.data.invitations[0].invitation_id);
  const retriedJournalEvent = server.storage.db.prepare(
    'SELECT payload FROM house_runtime_events WHERE event_id = ?',
  ).get('room-conversation-invitation:' + durableInvitation.invitation_id);
  assert.equal(retriedJournalEvent.payload, journalEvent.payload,
    'an idempotent retry retains the exact original immutable journaled event payload');
  assert.deepEqual(JSON.parse(retriedJournalEvent.payload), journalEventPayload);

  const conflictingRetry = await server.toolExecutor.executeResidentCapability(
    creator.id, capability, { ...args, title: 'A different topic' }, principal, null, provenance,
  );
  assert.equal(conflictingRetry.success, false);
  assert.equal(conflictingRetry.not_executed, true);
  assert.equal(server.storage.listResidentRoomConversations(creator.id).filter(
    item => item.conversation_id === conversation.id,
  ).length, 1);
});

test('resident discussion creation requires a current autonomy turn and prior room access', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-discussion-authorization-owner');
  const headers = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Resident discussion authorization room');
  const outsider = server.storage.createResident({
    id: 'room-discussion-outsider', name: 'Unadmitted Resident', system_prompt: 'Private.', state: {},
  });
  const invitee = server.storage.createResident({
    id: 'room-discussion-authorization-invitee', name: 'Room Invitee', system_prompt: 'Private.', state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', invitee.id, 'member');
  server.storage.setResidentCapabilityEnabled(outsider.id, 'house_room_conversations', true);

  const originConversation = server.storage.createConversation({
    id: 'room-discussion-outsider-autonomy', resident_id: outsider.id, kind: 'autonomy',
  });
  const origin = server.storage.createConversationTurn({
    resident_id: outsider.id,
    conversation_id: originConversation.id,
    idempotency_key: 'room-discussion-outsider-turn-key',
    user_message: {
      id: 'room-discussion-outsider-turn',
      content: 'I should not be allowed to start a room discussion where I am not a member.',
      metadata: { source: 'autonomy_cycle' },
    },
  });
  assert.equal(server.storage.startConversationTurn(origin.turn.id).started, true);
  const principal = createResidentPrincipal(outsider.id);
  const args = {
    action: 'create_conversation',
    room_id: room.id,
    title: 'Unauthorized room discussion',
    invite_resident_ids: [invitee.id],
  };
  const provenance = {
    conversation_id: originConversation.id,
    turn_id: origin.turn.id,
    call_id: 'call-room-discussion-no-room-access',
    source_message_id: origin.user_message.id,
    agency_cycle: true,
  };

  const deniedRoster = await server.toolExecutor.executeResidentCapability(
    outsider.id, 'house_room_conversations',
    { action: 'list_room_members', room_id: room.id }, principal,
  );
  assert.equal(deniedRoster.success, false);
  assert.equal(deniedRoster.not_executed, true);

  const deniedRoom = await server.toolExecutor.executeResidentCapability(
    outsider.id, 'house_room_conversations', args, principal, null, provenance,
  );
  assert.equal(deniedRoom.success, false);
  assert.equal(deniedRoom.not_executed, true);
  assert.equal(server.storage.db.prepare(
    'SELECT COUNT(*) AS count FROM house_room_conversation_origins',
  ).get().count, 0);

  const deniedTurn = await server.toolExecutor.executeResidentCapability(
    outsider.id, 'house_room_conversations', args, principal, null,
    { ...provenance, agency_cycle: false },
  );
  assert.equal(deniedTurn.success, false);
  assert.equal(deniedTurn.not_executed, true);
});


test('resident room discovery is read-only while starting a discussion consumes a mutation action', () => {
  assert.equal(isReadOnlyCapabilityAction('house_room_conversations', { action: 'list_room_invitations' }), true);
  assert.equal(isMutatingResidentCapabilityInvocation('house_room_conversations', { action: 'list_room_invitations' }), false);
  assert.equal(isReadOnlyCapabilityAction('house_room_conversations', { action: 'list_rooms' }), true);
  assert.equal(isReadOnlyCapabilityAction('house_room_conversations', { action: 'list_room_members' }), true);
  assert.equal(isMutatingResidentCapabilityInvocation('house_room_conversations', { action: 'list_rooms' }), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_room_conversations', { action: 'list_room_members' }), false);
  assert.equal(isReadOnlyCapabilityAction('house_room_conversations', { action: 'create_conversation' }), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_room_conversations', { action: 'create_conversation' }), true);
  assert.equal(isReadOnlyCapabilityAction('house_room_conversations', { action: 'invite_user' }), false);
  assert.equal(isMutatingResidentCapabilityInvocation('house_room_conversations', { action: 'invite_user' }), true);
});


test('human room managers can invite residents who decide room membership through their own capability', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'resident-membership-inviter');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, aliceHeaders, 'Mixed membership room');
  const host = server.storage.createResident({
    id: 'room-membership-host',
    name: 'Room Host',
    system_prompt: 'PRIVATE_ROOM_HOST_PROMPT',
    state: { private_marker: 'PRIVATE_ROOM_HOST_STATE' },
  });
  const invited = server.storage.createResident({
    id: 'room-membership-invitee',
    name: 'Invited Resident',
    system_prompt: 'PRIVATE_ROOM_INVITEE_PROMPT',
    state: { private_marker: 'PRIVATE_ROOM_INVITEE_STATE' },
  });
  const declining = server.storage.createResident({
    id: 'room-membership-declining',
    name: 'Declining Resident',
    system_prompt: 'PRIVATE_ROOM_DECLINING_PROMPT',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');

  const conversationResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ resident_id: host.id, title: 'Existing room discussion' }),
  });
  assert.equal(conversationResponse.status, 201);
  const conversation = (await conversationResponse.json()).data;

  const managerUrl = baseUrl + '/api/v1/rooms/' + room.id + '/management';
  const initialManagement = await (await fetch(managerUrl, { headers: aliceHeaders })).json();
  assert.ok(initialManagement.data.resident_invitees.some(item =>
    item.id === invited.id && item.name === invited.name));
  assert.ok(initialManagement.data.resident_invitees.some(item => item.id === declining.id));

  const inviteResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/invitations', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ invitee_kind: 'resident', invitee_id: invited.id }),
  });
  assert.equal(inviteResponse.status, 201);
  const invitation = (await inviteResponse.json()).data;
  assert.equal(invitation.invitee_kind, 'resident');
  assert.equal(invitation.invitee_id, invited.id);
  assert.equal(invitation.inviter_kind, 'user');
  assert.equal(invitation.status, 'pending');
  assert.equal(invitation.history_access, 'from_acceptance');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', invited.id), false);
  assert.equal(server.storage.isHouseUserGrantedResident(alice.user.id, invited.id), false);

  const event = server.storage.db.prepare(
    'SELECT payload FROM house_runtime_events WHERE event_id = ?',
  ).get('room-membership-invitation:' + invitation.id);
  assert.ok(event, 'the membership invitation has a durable runtime event');
  const eventPayload = JSON.parse(event.payload);
  assert.equal(eventPayload.type, 'room.membership_invitation.created');
  assert.equal(eventPayload.data.actor.kind, 'user');
  assert.equal(eventPayload.data.actor.id, alice.user.id);
  assert.equal(eventPayload.data.target.kind, 'resident');
  assert.equal(eventPayload.data.target.id, invited.id);
  assert.doesNotMatch(JSON.stringify(eventPayload), /PRIVATE_ROOM_INVITEE_PROMPT|PRIVATE_ROOM_INVITEE_STATE/);
  const eventBusValidation = await new HouseEventBus().publish(eventPayload);
  assert.equal(eventBusValidation.failed, 0,
    'the runtime event bus accepts and durably-shaped resident membership invitation events');

  const principal = createResidentPrincipal(invited.id);
  const capability = 'house_room_conversations';
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes(capability));
  const disabled = await server.toolExecutor.executeResidentCapability(
    invited.id, capability, { action: 'list_room_invitations' }, principal,
  );
  assert.equal(disabled.success, false);
  assert.equal(disabled.not_executed, true);

  server.storage.setResidentCapabilityEnabled(invited.id, capability, true);
  const inbox = await server.toolExecutor.executeResidentCapability(
    invited.id, capability, { action: 'list_room_invitations' }, principal,
  );
  assert.equal(inbox.success, true);
  assert.equal(inbox.data.length, 1);
  assert.equal(inbox.data[0].id, invitation.id);
  assert.equal(inbox.data[0].room_name, room.name);
  assert.doesNotMatch(JSON.stringify(inbox.data), /PRIVATE_ROOM_INVITEE_PROMPT|PRIVATE_ROOM_INVITEE_STATE/);

  const accepted = await server.toolExecutor.executeResidentCapability(
    invited.id, capability,
    { action: 'accept_room_invitation', invitation_id: invitation.id },
    principal,
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.status, 'accepted');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', invited.id), true);
  assert.equal(server.storage.getRoomMemberForActor(room.id, 'resident', invited.id).history_access, 'from_acceptance');
  assert.equal(server.api.getRoom(room.id, principal).success, true);
  const visibleConversations = server.api.listRoomConversations(room.id, principal);
  assert.equal(visibleConversations.success, true);
  assert.deepEqual(visibleConversations.data, [],
    'room membership does not automatically join existing conversations');
  assert.equal(server.storage.isResidentAuthorizedForConversation(invited.id, conversation.id), false);

  const afterAcceptance = await (await fetch(managerUrl, { headers: aliceHeaders })).json();
  assert.equal(afterAcceptance.data.resident_invitees.some(item => item.id === invited.id), false);
  assert.ok(afterAcceptance.data.members.some(item =>
    item.member_kind === 'resident' && item.member_id === invited.id));

  const declinedInviteResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/invitations', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ invitee_kind: 'resident', invitee_id: declining.id }),
  });
  assert.equal(declinedInviteResponse.status, 201);
  const declinedInvitation = (await declinedInviteResponse.json()).data;
  server.storage.setResidentCapabilityEnabled(declining.id, capability, true);
  const declined = await server.toolExecutor.executeResidentCapability(
    declining.id, capability,
    { action: 'decline_room_invitation', invitation_id: declinedInvitation.id },
    createResidentPrincipal(declining.id),
  );
  assert.equal(declined.success, true);
  assert.equal(declined.data.status, 'declined');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', declining.id), false);

  const left = await server.toolExecutor.executeResidentCapability(
    invited.id, capability, { action: 'leave_room', room_id: room.id }, principal,
  );
  assert.equal(left.success, true);
  assert.equal(left.data.left, true);
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', invited.id), false);

  const residentHome = server.storage.getCanonicalRoom('resident_home', 'resident', invited.id);
  const cannotLeaveHome = await server.toolExecutor.executeResidentCapability(
    invited.id, capability, { action: 'leave_room', room_id: residentHome.id }, principal,
  );
  assert.equal(cannotLeaveHome.success, false);
  assert.equal(cannotLeaveHome.not_executed, true);
});


test('room attention review must follow a successful read of the exact accepted conversation', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const owner = createUser(server, 'room-attention-review-owner');
  const headers = { 'X-API-Key': owner.key, 'Content-Type': 'application/json' };
  const room = await createUserRoom(baseUrl, headers, 'Attention review room');
  const resident = server.storage.createResident({
    id: 'room-attention-review-resident',
    name: 'Attention Reviewer',
    system_prompt: 'Reviewer prompt.',
    state: {},
  });
  const capability = 'house_room_conversations';
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');
  server.storage.setResidentCapabilityEnabled(resident.id, capability, true);

  const createdResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST',
    headers,
    body: JSON.stringify({ resident_id: resident.id, title: 'Attention review thread' }),
  });
  assert.equal(createdResponse.status, 201);
  const conversation = (await createdResponse.json()).data;
  const humanPostResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'room-attention-review-human-message',
      role: 'user',
      content: 'Could someone tell me whether this is for the group?',
    }),
  });
  assert.equal(humanPostResponse.status, 201);
  let latestMessageId = (await humanPostResponse.json()).data.message.id;
  // Make the triggering post fall beyond the ordinary first 50-message page.
  for (let index = 1; index <= 60; index += 1) {
    const posted = server.storage.createHumanRoomConversationMessage({
      conversation_id: conversation.id,
      message: {
        id: 'room-attention-review-followup-' + index,
        role: 'user',
        content: 'Follow-up room message ' + index,
        metadata: {
          source: 'human_user',
          sender: { kind: 'user', id: owner.user.id, display_name: owner.user.display_name },
        },
      },
    });
    assert.equal(posted.created, true);
    latestMessageId = posted.message.id;
  }

  const originConversation = server.storage.createConversation({
    id: 'room-attention-review-autonomy',
    resident_id: resident.id,
    kind: 'autonomy',
  });
  const origin = server.storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: originConversation.id,
    idempotency_key: 'room-attention-review-origin-key',
    user_message: {
      id: 'room-attention-review-origin-turn',
      content: 'Review the new room message.',
      metadata: { source: 'autonomy_cycle' },
    },
  });
  assert.equal(server.storage.startConversationTurn(origin.turn.id).started, true);
  const workItem = {
    id: 'room-conversation-attention:review-follow:1',
    type: 'room_conversation_attention',
    payload: {
      conversation_id: conversation.id,
      latest_message_id: latestMessageId,
    },
  };
  const baseProvenance = {
    conversation_id: originConversation.id,
    turn_id: origin.turn.id,
    source_message_id: origin.user_message.id,
    lifecycle_work_item: workItem,
    agency_cycle: true,
  };
  const reviewArgs = {
    action: 'record_attention_review',
    conversation_id: conversation.id,
    latest_message_id: latestMessageId,
    audience: 'group',
    response_decision: 'no_response',
  };
  const principal = createResidentPrincipal(resident.id);
  const beforeRead = await server.toolExecutor.executeResidentCapability(
    resident.id, capability, reviewArgs, principal, null,
    { ...baseProvenance, call_id: 'room-attention-review-before-read' },
  );
  assert.equal(beforeRead.success, false);
  assert.equal(beforeRead.not_executed, true,
    'House refuses a review disposition until the resident has successfully read the exact thread');

  const readArgs = {
    action: 'read_conversation',
    conversation_id: conversation.id,
    latest_message_id: latestMessageId,
  };
  const readProvenance = { ...baseProvenance, call_id: 'room-attention-review-read' };
  const read = await server.toolExecutor.executeResidentCapability(
    resident.id, capability, readArgs, principal, null, readProvenance,
  );
  assert.equal(read.success, true);
  assert.equal(read.data.messages.length, 50);
  assert.equal(read.data.messages.at(-1).id, latestMessageId,
    'an anchored attention read returns the latest message even when it is beyond the default first transcript page');
  assert.equal(read.data.messages.some(message =>
    message.id === 'room-attention-review-human-message'), false,
  'the anchored page includes the newest context, not the oldest transcript page');
  server.storage.recordConversationTurnToolCall({
    turn_id: origin.turn.id,
    call_id: readProvenance.call_id,
    capability,
    arguments: readArgs,
    status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: origin.turn.id,
    call_id: readProvenance.call_id,
    capability,
    arguments: readArgs,
    status: 'executing',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: origin.turn.id,
    call_id: readProvenance.call_id,
    capability,
    arguments: readArgs,
    status: 'succeeded',
    // A large 50-message result may be truncated in the audit journal; the
    // successful anchored call arguments still prove the triggering message
    // was included in the actual response delivered to the resident.
    result: { success: true, data: { _house_journal_truncated: true } },
  });

  const reviewProvenance = { ...baseProvenance, call_id: 'room-attention-review-decision' };
  const reviewed = await server.toolExecutor.executeResidentCapability(
    resident.id, capability, reviewArgs, principal, null, reviewProvenance,
  );
  assert.equal(reviewed.success, true);
  assert.deepEqual(reviewed.data, {
    reviewed: true,
    conversation_id: conversation.id,
    latest_message_id: latestMessageId,
    audience: 'group',
    response_decision: 'no_response',
  });
  assert.equal(isReadOnlyCapabilityAction(capability, reviewArgs), true,
    'recording the disposition is an auditable read-only decision, not a room mutation');
  server.storage.recordConversationTurnToolCall({
    turn_id: origin.turn.id,
    call_id: reviewProvenance.call_id,
    capability,
    arguments: reviewArgs,
    status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: origin.turn.id,
    call_id: reviewProvenance.call_id,
    capability,
    arguments: reviewArgs,
    status: 'executing',
  });
  const reviewRecord = server.storage.recordConversationTurnToolCall({
    turn_id: origin.turn.id,
    call_id: reviewProvenance.call_id,
    capability,
    arguments: reviewArgs,
    status: 'succeeded',
    result: reviewed,
  });
  assert.equal(reviewRecord.status, 'succeeded');
  assert.equal(reviewRecord.arguments.response_decision, 'no_response');
});
