import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.js';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';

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
  assert.equal(SCHEMA_VERSION, '1.51.0');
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
