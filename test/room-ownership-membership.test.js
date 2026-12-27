import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.js';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createOwnerPrincipal, createResidentPrincipal, createUserPrincipal } from '../src/security/authorization.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-room-domain-'));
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
  server.storage.createHouseUserApiKey({ user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix });
  return { user, key: credential.key };
}

test('1.49 migration preserves legacy ownership and backfills typed resident memberships', () => {
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.49.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE residents (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE rooms (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, description TEXT,
        type TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE house_users (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE room_members (room_id TEXT NOT NULL, resident_id TEXT NOT NULL,
        role TEXT DEFAULT 'member', joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (room_id, resident_id),
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE);
      INSERT INTO residents (id) VALUES ('legacy-resident');
      INSERT INTO rooms (id, name, type) VALUES ('legacy-room', 'Old room', 'private');
      INSERT INTO room_members (room_id, resident_id, role, joined_at)
        VALUES ('legacy-room', 'legacy-resident', 'admin', '2025-01-02 03:04:05');
    `);
    db.exec('BEGIN IMMEDIATE'); db.exec(migration.up); db.exec('COMMIT');
    assert.deepEqual({ ...db.prepare('SELECT owner_kind, owner_id FROM rooms WHERE id = ?').get('legacy-room') },
      { owner_kind: 'legacy', owner_id: null });
    assert.deepEqual({ ...db.prepare('SELECT room_id, member_kind, member_id, role, joined_at FROM house_room_members').get() },
      { room_id: 'legacy-room', member_kind: 'resident', member_id: 'legacy-resident', role: 'admin', joined_at: '2025-01-02 03:04:05' });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM room_members').get().count, 1);

    db.exec(`
      INSERT INTO residents (id) VALUES ('resident-owner-cleanup');
      INSERT INTO house_users (id) VALUES ('user-owner-cleanup');
      INSERT INTO rooms (id, name, type, owner_kind, owner_id)
        VALUES ('resident-owned-cleanup', 'Resident room', 'private', 'resident', 'resident-owner-cleanup');
      INSERT INTO rooms (id, name, type, owner_kind, owner_id)
        VALUES ('user-owned-cleanup', 'User room', 'private', 'user', 'user-owner-cleanup');
      INSERT INTO house_room_members (room_id, member_kind, member_id)
        VALUES ('resident-owned-cleanup', 'resident', 'resident-owner-cleanup');
      INSERT INTO house_room_members (room_id, member_kind, member_id)
        VALUES ('resident-owned-cleanup', 'user', 'user-owner-cleanup');
      INSERT INTO house_room_members (room_id, member_kind, member_id)
        VALUES ('user-owned-cleanup', 'user', 'user-owner-cleanup');
      DELETE FROM residents WHERE id = 'resident-owner-cleanup';
    `);
    assert.deepEqual({ ...db.prepare('SELECT owner_kind, owner_id FROM rooms WHERE id = ?').get('resident-owned-cleanup') },
      { owner_kind: 'legacy', owner_id: null });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM house_room_members WHERE member_kind = ? AND member_id = ?')
      .get('resident', 'resident-owner-cleanup').count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM house_room_members WHERE room_id = ?')
      .get('resident-owned-cleanup').count, 1,
      'deleting a resident preserves the room and removes only that actor’s membership');

    db.exec("DELETE FROM house_users WHERE id = 'user-owner-cleanup'");
    assert.deepEqual({ ...db.prepare('SELECT owner_kind, owner_id FROM rooms WHERE id = ?').get('user-owned-cleanup') },
      { owner_kind: 'legacy', owner_id: null });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM house_room_members WHERE member_kind = ? AND member_id = ?')
      .get('user', 'user-owner-cleanup').count, 0);

    db.exec(migration.down);
    assert.deepEqual(
      { ...db.prepare('SELECT room_id, resident_id, role, joined_at FROM room_members').get() },
      { room_id: 'legacy-room', resident_id: 'legacy-resident', role: 'admin', joined_at: '2025-01-02 03:04:05' },
      'rollback restores resident membership from the typed canonical table',
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'house_room_members'").get().count, 0);
  } finally { db.close(); }
});


test('schema 1.51 records canonical room identities and removes a deleted resident mapping', () => {
  assert.equal(SCHEMA_VERSION, '1.74.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.51.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'PRAGMA foreign_keys = ON; ' +
      'CREATE TABLE residents (id TEXT PRIMARY KEY NOT NULL); ' +
      'CREATE TABLE rooms (id TEXT PRIMARY KEY NOT NULL, owner_kind TEXT, owner_id TEXT); ' +
      "INSERT INTO residents (id) VALUES ('canonical-resident'); " +
      "INSERT INTO rooms (id, owner_kind, owner_id) VALUES ('canonical-home', 'resident', 'canonical-resident');"
    );
    db.exec(migration.up);
    db.prepare("INSERT INTO house_canonical_rooms (purpose, owner_kind, owner_id, room_id) VALUES ('resident_home', 'resident', 'canonical-resident', 'canonical-home')").run();
    db.prepare("DELETE FROM residents WHERE id = 'canonical-resident'").run();
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM house_canonical_rooms').get().count, 0);
    assert.ok(db.prepare("SELECT id FROM rooms WHERE id = 'canonical-home'").get(),
      'the durable room record is preserved when its resident is deleted');
    db.exec(migration.down);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'house_canonical_rooms'").get().count, 0);
  } finally {
    db.close();
  }
});

test('canonical Common and Resident Rooms are provisioned idempotently', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'canonical-room-alice');
  const aliceHeaders = { 'X-API-Key': alice.key };
  const common = server.storage.getCanonicalRoom('common', 'house', 'house-owner');
  assert.ok(common);
  assert.equal(common.name, 'Common Room');
  assert.equal(common.canonical_purpose, 'common');
  const reconciled = server.storage.ensureCanonicalRooms();
  assert.equal(reconciled.common_room.id, common.id);
  assert.equal(server.storage.getDatabase().prepare("SELECT COUNT(*) AS count FROM house_canonical_rooms WHERE purpose = 'common'").get().count, 1);
  const visibleRooms = await (await fetch(`${baseUrl}/api/v1/rooms`, { headers: aliceHeaders })).json();
  assert.ok(visibleRooms.data.some(room => room.id === common.id && room.canonical_purpose === 'common'));

  const resident = server.storage.createResident({
    id: 'canonical-room-new-resident', name: 'New Resident',
    system_prompt: 'Private test prompt', state: {},
  });
  const home = server.storage.getCanonicalRoom('resident_home', 'resident', resident.id);
  assert.ok(home);
  assert.equal(home.name, "New Resident's Room");
  assert.equal(home.type, 'private');
  assert.equal(home.canonical_purpose, 'resident_home');
  assert.equal(server.storage.isRoomOwner(home.id, 'resident', resident.id), true);
  assert.equal(server.storage.isRoomMemberForActor(home.id, 'resident', resident.id), true);
  assert.equal(server.storage.getRoomMemberForActor(home.id, 'resident', resident.id).role, 'admin');
  assert.equal(server.storage.deleteRoom(home.id), false, 'canonical rooms cannot be deleted through generic room storage');
  assert.equal(server.storage.ensureResidentRoom(resident.id).id, home.id);

  // Simulate a resident that predates automatic room provisioning.
  server.storage.getDatabase().prepare(
    'INSERT INTO residents (id, name, system_prompt, state) ' +
    "VALUES ('canonical-room-preexisting', 'Preexisting Resident', 'Private prompt', '{}')"
  ).run();
  const secondPass = server.storage.ensureCanonicalRooms();
  const existingHome = server.storage.getCanonicalRoom('resident_home', 'resident', 'canonical-room-preexisting');
  assert.ok(existingHome);
  assert.equal(existingHome.owner_id, 'canonical-room-preexisting');
  assert.ok(secondPass.resident_rooms.some(room => room.id === existingHome.id));
  assert.equal(server.storage.ensureCanonicalRooms().common_room.id, common.id);
});
test('humans can read rooms they own, belong to, or that are Commons', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-alice');
  const bob = createUser(server, 'room-bob');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key };
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms`)).status, 401);

  const create = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ name: 'Alice room', type: 'private' }),
  });
  assert.equal(create.status, 201);
  const room = (await create.json()).data;
  assert.equal(room.owner_kind, 'user');
  assert.equal(room.owner_id, alice.user.id);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: aliceHeaders })).status, 200);
  const ownRoster = await (await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members`, { headers: aliceHeaders })).json();
  assert.equal(ownRoster.data[0].member_kind, 'user');
  assert.equal(ownRoster.data[0].member_id, alice.user.id);

  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members`, { headers: bobHeaders })).status, 404);
  const bobRooms = await (await fetch(`${baseUrl}/api/v1/rooms`, { headers: bobHeaders })).json();
  assert.equal(bobRooms.data.some(item => item.id === room.id), false);

  const spoofed = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers: aliceHeaders,
    body: JSON.stringify({ name: 'Spoofed', type: 'private', owner_kind: 'user', owner_id: bob.user.id }),
  });
  assert.equal(spoofed.status, 400);
  const forgedCommons = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ name: 'No', type: 'commons' }),
  });
  assert.equal(forgedCommons.status, 400);

  server.storage.addRoomMemberForActor(room.id, 'user', bob.user.id);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, { headers: bobHeaders })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members`, { headers: bobHeaders })).status, 200);

  const residentGuest = server.storage.createResident({
    id: 'room-roster-private-resident',
    name: 'Roster Resident',
    system_prompt: 'PRIVATE_ROOM_ROSTER_SYSTEM_PROMPT',
    state: { private_marker: 'PRIVATE_ROOM_ROSTER_STATE' },
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', residentGuest.id);
  const safeRosterResponse = await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members`, { headers: aliceHeaders });
  assert.equal(safeRosterResponse.status, 200);
  const safeRoster = (await safeRosterResponse.json()).data;
  const safeResidentMember = safeRoster.find(item => item.member_kind === 'resident');
  assert.deepEqual(safeResidentMember.resident, { id: residentGuest.id, name: 'Roster Resident' });
  assert.doesNotMatch(JSON.stringify(safeRoster), /PRIVATE_ROOM_ROSTER_SYSTEM_PROMPT|PRIVATE_ROOM_ROSTER_STATE/);

  const adminCannotCreateUserOwnedRoom = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      name: 'Impersonated user room', type: 'private',
      owner_kind: 'user', owner_id: alice.user.id,
    }),
  });
  assert.equal(adminCannotCreateUserOwnedRoom.status, 400,
    'House Admin cannot manufacture a human-owned room in another user’s name');

  const commonRoom = server.storage.getCanonicalRoom('common', 'house', 'house-owner');
  assert.ok(commonRoom);
  const commonId = commonRoom.id;
  const duplicateCommon = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ name: 'Second Commons', type: 'commons' }),
  });
  assert.equal(duplicateCommon.status, 400, 'House Admin cannot create a second Common Room');
  assert.equal((await fetch(`${baseUrl}/api/v1/rooms/${commonId}`, { headers: bobHeaders })).status, 200);
  const bobCommons = await (await fetch(`${baseUrl}/api/v1/rooms`, { headers: bobHeaders })).json();
  assert.ok(bobCommons.data.some(item => item.id === commonId));
});

test('linked owner participant can manage and invite into its own invite-only room', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const invitee = createUser(server, 'owner-private-room-invitee');
  const resident = server.storage.createResident({
    id: 'owner-private-room-resident-invitee',
    name: 'Owner Room Resident Invitee',
    system_prompt: 'PRIVATE_OWNER_ROOM_RESIDENT_PROMPT',
    state: { private_marker: 'PRIVATE_OWNER_ROOM_RESIDENT_STATE' },
  });
  const ownerHeaders = {
    'X-API-Key': TEST_OWNER_API_KEY,
    'Content-Type': 'application/json',
  };

  const created = await fetch(baseUrl + '/api/v1/rooms', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      name: 'Owner participant private room',
      type: 'private',
      description: 'A user-owned private room created through the linked persona.',
    }),
  });
  assert.equal(created.status, 201);
  const room = (await created.json()).data;
  assert.equal(room.owner_kind, 'user');
  assert.equal(room.owner_id, 'house-owner');

  const participantRoomResponse = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + room.id, { headers: ownerHeaders },
  );
  assert.equal(participantRoomResponse.status, 200,
    'the invite-only rail can reopen the room through the linked human participant route');
  const participantRoom = (await participantRoomResponse.json()).data;
  assert.equal(participantRoom.owner_kind, 'user');
  assert.equal(participantRoom.owner_id, 'house-owner');

  const participantMembersResponse = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + room.id + '/members', { headers: ownerHeaders },
  );
  assert.equal(participantMembersResponse.status, 200,
    'the room People drawer can load the participant-scoped member roster');
  assert.deepEqual(
    (await participantMembersResponse.json()).data.map(member => [member.member_kind, member.member_id]),
    [['user', 'house-owner']],
  );

  const managementResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/management', {
    headers: ownerHeaders,
  });
  assert.equal(managementResponse.status, 200,
    'the owner browser session routes this management read through its linked human participant');
  const management = (await managementResponse.json()).data;
  assert.ok(management.invitees.some(user => user.id === invitee.user.id));
  assert.ok(management.resident_invitees.some(person => person.id === resident.id));
  assert.deepEqual(management.members.map(member => [member.member_kind, member.member_id]), [
    ['user', 'house-owner'],
  ]);

  const humanInvitation = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/invitations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      invitee_kind: 'user',
      invitee_id: invitee.user.id,
      history_access: 'from_acceptance',
    }),
  });
  assert.equal(humanInvitation.status, 201,
    'the linked owner participant can invite a human into the room');
  assert.equal((await humanInvitation.json()).data.status, 'pending');

  const residentInvitation = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/invitations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      invitee_kind: 'resident',
      invitee_id: resident.id,
      history_access: 'from_acceptance',
    }),
  });
  assert.equal(residentInvitation.status, 201,
    'the linked owner participant can invite a resident into the room');
  assert.equal((await residentInvitation.json()).data.status, 'pending');

  const refreshedManagement = await (await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/management', { headers: ownerHeaders },
  )).json();
  assert.equal(refreshedManagement.success, true);
  assert.deepEqual(
    refreshedManagement.data.pending_invitations.map(invitation => invitation.invitee_kind).sort(),
    ['resident', 'user'],
  );
  assert.doesNotMatch(JSON.stringify(refreshedManagement), /PRIVATE_OWNER_ROOM_RESIDENT_PROMPT|PRIVATE_OWNER_ROOM_RESIDENT_STATE/);
});

test('linked owner participant accepts room and conversation invitations through its human identity', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'linked-owner-invitation-alice');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const roomResponse = await fetch(baseUrl + '/api/v1/rooms', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ name: 'Mixed participant invitation room', type: 'private' }),
  });
  assert.equal(roomResponse.status, 201);
  const room = (await roomResponse.json()).data;
  const resident = server.storage.createResident({
    id: 'linked-owner-invitation-resident',
    name: 'Room Conversation Resident',
    system_prompt: 'PRIVATE_LINKED_OWNER_INVITATION_PROMPT',
    state: { private_marker: 'PRIVATE_LINKED_OWNER_INVITATION_STATE' },
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');

  const conversationResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/conversations', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ resident_id: resident.id, title: 'A mixed human and resident discussion' }),
  });
  assert.equal(conversationResponse.status, 201);
  const conversation = (await conversationResponse.json()).data;

  const roomInvitationResponse = await fetch(baseUrl + '/api/v1/rooms/' + room.id + '/invitations', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      invitee_kind: 'user',
      invitee_id: 'house-owner',
      history_access: 'from_acceptance',
    }),
  });
  assert.equal(roomInvitationResponse.status, 201);
  const roomInvitation = (await roomInvitationResponse.json()).data;
  assert.equal(roomInvitation.status, 'pending');

  const roomInbox = await fetch(baseUrl + '/api/v1/room-invitations', { headers: ownerHeaders });
  assert.equal(roomInbox.status, 200,
    'the owner browser session reads personal room invitations as its linked human participant');
  assert.ok((await roomInbox.json()).data.some(item => item.id === roomInvitation.id));
  const roomAcceptance = await fetch(
    baseUrl + '/api/v1/room-invitations/' + roomInvitation.id + '/accept',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(roomAcceptance.status, 200);
  const membership = server.storage.getRoomMemberForActor(room.id, 'user', 'house-owner');
  assert.equal(membership.role, 'member',
    'accepting an invitation creates ordinary membership, not administrator privileges');
  assert.equal(membership.history_access, 'from_acceptance');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'user', 'house-owner'), true);

  const roomManagement = await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/management', { headers: ownerHeaders },
  );
  assert.equal(roomManagement.status, 403,
    'the linked participant must be separately appointed before managing a room');

  const conversationInvitationResponse = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations',
    {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ user_id: 'house-owner' }),
    },
  );
  assert.equal(conversationInvitationResponse.status, 201);
  const conversationInvitation = (await conversationInvitationResponse.json()).data;
  assert.equal(conversationInvitation.status, 'pending');

  const pendingConversationInbox = await fetch(
    baseUrl + '/api/v1/conversations/invitations', { headers: ownerHeaders },
  );
  assert.equal(pendingConversationInbox.status, 200,
    'pending room-thread invitations are visible to the linked participant without opening the transcript');
  assert.ok((await pendingConversationInbox.json()).data.some(item =>
    item.conversation_id === conversation.id));

  const hiddenTranscript = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', { headers: ownerHeaders },
  );
  assert.equal(hiddenTranscript.status, 404,
    'room membership and a pending conversation invite do not expose the transcript');
  const acceptedConversation = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations/accept',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(acceptedConversation.status, 200);
  assert.equal(server.storage.isHouseUserAuthorizedForConversation('house-owner', conversation.id), true);

  const visibleConversations = await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/conversations', { headers: ownerHeaders },
  );
  assert.equal(visibleConversations.status, 200);
  assert.ok((await visibleConversations.json()).data.some(item => item.id === conversation.id));
  const visibleTranscript = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', { headers: ownerHeaders },
  );
  assert.equal(visibleTranscript.status, 200);
  assert.doesNotMatch(JSON.stringify((await visibleTranscript.json()).data),
    /PRIVATE_LINKED_OWNER_INVITATION_PROMPT|PRIVATE_LINKED_OWNER_INVITATION_STATE/);
});

test('House Admin can explicitly grant linked owner participant manager access to House-owned invite-only spaces', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const invitee = createUser(server, 'house-owned-room-invitee');
  const resident = server.storage.createResident({
    id: 'house-owned-room-resident-invitee',
    name: 'House-owned Room Resident',
    system_prompt: 'PRIVATE_HOUSE_OWNED_RESIDENT_PROMPT',
    state: { private_marker: 'PRIVATE_HOUSE_OWNED_RESIDENT_STATE' },
  });
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const inviteeHeaders = { 'X-API-Key': invitee.key, 'Content-Type': 'application/json' };
  const room = server.storage.createRoom({
    id: 'house-owned-invite-only-room',
    name: 'House-owned invite-only space',
    description: 'Admin-owned space with explicitly granted human management.',
    type: 'private',
    owner_kind: 'house',
    owner_id: 'house-owner',
  });
  assert.ok(room);
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'user', 'house-owner'), false);

  const adminCandidates = await fetch(
    baseUrl + '/api/v1/admin/rooms/linked-owner-participant-access', { headers: ownerHeaders },
  );
  assert.equal(adminCandidates.status, 200);
  assert.ok((await adminCandidates.json()).data.some(space =>
    space.id === room.id && space.participant_role === null));
  const unauthorizedCandidates = await fetch(
    baseUrl + '/api/v1/admin/rooms/linked-owner-participant-access', { headers: inviteeHeaders },
  );
  assert.equal(unauthorizedCandidates.status, 403);

  const participantRoomBefore = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + room.id, { headers: ownerHeaders },
  );
  assert.equal(participantRoomBefore.status, 404,
    'the linked participant cannot enter the Admin-owned space before explicit membership');
  const managementBeforeGrant = await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/management', { headers: ownerHeaders },
  );
  assert.equal(managementBeforeGrant.status, 403,
    'the linked participant does not inherit House Admin management rights');

  const unauthorizedGrant = await fetch(
    baseUrl + '/api/v1/admin/rooms/' + room.id + '/linked-owner-participant-manager',
    { method: 'POST', headers: inviteeHeaders },
  );
  assert.equal(unauthorizedGrant.status, 403, 'ordinary users cannot invoke the Admin grant');

  const grant = await fetch(
    baseUrl + '/api/v1/admin/rooms/' + room.id + '/linked-owner-participant-manager',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(grant.status, 201);
  const granted = (await grant.json()).data;
  assert.equal(granted.outcome, 'added');
  assert.equal(granted.membership.member_kind, 'user');
  assert.equal(granted.membership.member_id, 'house-owner');
  assert.equal(granted.membership.role, 'admin');
  assert.equal(granted.membership.history_access, 'from_acceptance');
  assert.equal(server.storage.getRoom(room.id).owner_kind, 'house');
  assert.equal(server.storage.getRoom(room.id).owner_id, 'house-owner');

  const participantRoom = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + room.id, { headers: ownerHeaders },
  );
  assert.equal(participantRoom.status, 200,
    'the linked human participant gains ordinary room visibility only after the explicit grant');
  const participantRoster = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + room.id + '/members', { headers: ownerHeaders },
  );
  assert.equal(participantRoster.status, 200);
  assert.ok((await participantRoster.json()).data.some(member =>
    member.member_kind === 'user' && member.member_id === 'house-owner' && member.role === 'admin'));

  const managementResponse = await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/management', { headers: ownerHeaders },
  );
  assert.equal(managementResponse.status, 200,
    'the linked participant now reaches the normal participant management API');
  const management = (await managementResponse.json()).data;
  assert.ok(management.invitees.some(user => user.id === invitee.user.id));
  assert.ok(management.resident_invitees.some(person => person.id === resident.id));
  assert.doesNotMatch(JSON.stringify(management),
    /PRIVATE_HOUSE_OWNED_RESIDENT_PROMPT|PRIVATE_HOUSE_OWNED_RESIDENT_STATE/);

  const humanInvitationResponse = await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/invitations',
    {
      method: 'POST', headers: ownerHeaders,
      body: JSON.stringify({
        invitee_kind: 'user', invitee_id: invitee.user.id, history_access: 'from_acceptance',
      }),
    },
  );
  assert.equal(humanInvitationResponse.status, 201);
  const humanInvitation = (await humanInvitationResponse.json()).data;
  assert.equal(humanInvitation.inviter_kind, 'user');
  assert.equal(humanInvitation.inviter_id, 'house-owner');

  server.storage.setResidentCapabilityEnabled(resident.id, 'house_room_conversations', true);
  const residentInvitationResponse = await fetch(
    baseUrl + '/api/v1/rooms/' + room.id + '/invitations',
    {
      method: 'POST', headers: ownerHeaders,
      body: JSON.stringify({
        invitee_kind: 'resident', invitee_id: resident.id, history_access: 'from_acceptance',
      }),
    },
  );
  assert.equal(residentInvitationResponse.status, 201,
    'the linked participant manager can invite a resident into a House-owned private space');
  const residentInvitation = (await residentInvitationResponse.json()).data;
  assert.equal(residentInvitation.inviter_kind, 'user');
  assert.equal(residentInvitation.inviter_id, 'house-owner');

  const residentAcceptance = server.api.respondToRoomInvitation(
    residentInvitation.id, 'accept', createResidentPrincipal(resident.id),
  );
  assert.equal(residentAcceptance.success, true,
    'a resident with its own room-conversation capability can accept that invitation');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', resident.id), true);

  const refreshedCandidates = await fetch(
    baseUrl + '/api/v1/admin/rooms/linked-owner-participant-access', { headers: ownerHeaders },
  );
  assert.equal(
    (await refreshedCandidates.json()).data.find(space => space.id === room.id).participant_role,
    'admin',
  );

  const events = server.storage.listRoomMembershipEvents(room.id, 'user', 'house-owner');
  const grantEvent = events.find(event =>
    event.actor_kind === 'owner' && event.subject_kind === 'user' && event.subject_id === 'house-owner');
  assert.ok(grantEvent, 'the room journal records the grant as an Admin action on the participant identity');
  assert.equal(grantEvent.event_type, 'member_role_changed');
  assert.equal(grantEvent.actor_id, 'house-owner');
  assert.equal(grantEvent.details.membership_created, true);
  assert.equal(grantEvent.details.history_access, 'from_acceptance');

  const commonRoom = server.storage.getCanonicalRoom('common', 'house', 'house-owner');
  const commonGrant = await fetch(
    baseUrl + '/api/v1/admin/rooms/' + commonRoom.id + '/linked-owner-participant-manager',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(commonGrant.status, 404, 'the Admin grant cannot be used to change canonical room access');
});

test('House can provision resident-owned rooms and resident join routes write typed members', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'room-owner-resident', name: 'Room Owner', system_prompt: 'Test resident', state: {},
  });
  const headers = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const response = await fetch(`${baseUrl}/api/v1/rooms`, {
    method: 'POST', headers,
    body: JSON.stringify({ name: 'Resident home', type: 'private', owner_kind: 'resident', owner_id: resident.id }),
  });
  assert.equal(response.status, 201);
  const room = (await response.json()).data;
  assert.equal(room.owner_kind, 'resident');
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', resident.id), true);
  assert.equal(server.storage.getRoomMember(room.id, resident.id).role, 'admin');

  const guest = server.storage.createResident({
    id: 'room-guest-resident', name: 'Room Guest', system_prompt: 'Test resident', state: {},
  });
  const joined = await fetch(`${baseUrl}/api/v1/residents/${guest.id}/join-room`, {
    method: 'POST', headers, body: JSON.stringify({ room_id: room.id, role: 'member' }),
  });
  assert.equal(joined.status, 201);
  assert.equal(server.storage.isRoomMemberForActor(room.id, 'resident', guest.id), true);
  const roster = await (await fetch(`${baseUrl}/api/v1/rooms/${room.id}/members`, { headers })).json();
  assert.equal(roster.data.length, 2);
  assert.ok(roster.data.every(item => item.member_kind === 'resident'));
});


test('room directory, metadata, and roster reads are scoped to the authenticated actor', async t => {
  const { server } = await startIsolatedServer(t);
  const alice = createUser(server, 'room-scope-alice');
  const bob = createUser(server, 'room-scope-bob');
  const firstResident = server.storage.createResident({
    id: 'room-scope-resident-a',
    name: 'Room Scope A',
    system_prompt: 'PRIVATE_A_PROMPT',
    state: { private_marker: 'PRIVATE_A_STATE' },
  });
  const secondResident = server.storage.createResident({
    id: 'room-scope-resident-b',
    name: 'Room Scope B',
    system_prompt: 'PRIVATE_B_PROMPT',
    state: { private_marker: 'PRIVATE_B_STATE' },
  });
  const firstHome = server.storage.getCanonicalRoom('resident_home', 'resident', firstResident.id);
  const secondHome = server.storage.getCanonicalRoom('resident_home', 'resident', secondResident.id);
  const aliceRoom = server.storage.createRoom({
    id: 'room-scope-alice-room',
    name: "Alice's Private Room",
    type: 'private',
    owner_kind: 'user',
    owner_id: alice.user.id,
  });
  const bobRoom = server.storage.createRoom({
    id: 'room-scope-bob-room',
    name: "Bob's Private Room",
    type: 'private',
    owner_kind: 'user',
    owner_id: bob.user.id,
  });
  const role = server.storage.createRole({
    slug: 'room-scope-role',
    name: 'Room Scope Role',
    created_by_id: 'house-owner',
  });
  const officeId = role.office.room_id;
  server.storage.assignResidentToRole(role.id, firstResident.id, 'house-owner');
  server.storage.addRoomMemberForActor(officeId, 'user', alice.user.id);
  const common = server.storage.getCanonicalRoom('common', 'house', 'house-owner');

  const alicePrincipal = createUserPrincipal(alice.user.id);
  const bobPrincipal = createUserPrincipal(bob.user.id);
  const firstPrincipal = createResidentPrincipal(firstResident.id);
  const secondPrincipal = createResidentPrincipal(secondResident.id);
  const ownerPrincipal = createOwnerPrincipal();

  const aliceRooms = server.api.listRooms(null, alicePrincipal);
  assert.equal(aliceRooms.success, true);
  assert.ok(aliceRooms.data.some(room => room.id === common.id));
  assert.ok(aliceRooms.data.some(room => room.id === aliceRoom.id));
  assert.ok(aliceRooms.data.some(room => room.id === officeId));
  assert.equal(aliceRooms.data.some(room => room.id === bobRoom.id), false);
  assert.equal(aliceRooms.data.some(room => room.id === firstHome.id), false);
  assert.equal(aliceRooms.data.some(room => room.id === secondHome.id), false);

  const bobRooms = server.api.listRooms(null, bobPrincipal);
  assert.equal(bobRooms.success, true);
  assert.ok(bobRooms.data.some(room => room.id === bobRoom.id));
  assert.equal(bobRooms.data.some(room => room.id === aliceRoom.id), false);
  assert.equal(bobRooms.data.some(room => room.id === officeId), false);

  const firstRooms = server.api.listRooms(null, firstPrincipal);
  assert.equal(firstRooms.success, true);
  assert.ok(firstRooms.data.some(room => room.id === firstHome.id));
  assert.ok(firstRooms.data.some(room => room.id === officeId));
  assert.ok(firstRooms.data.some(room => room.id === common.id));
  assert.equal(firstRooms.data.some(room => room.id === secondHome.id), false);
  assert.equal(firstRooms.data.some(room => room.id === aliceRoom.id), false);
  assert.equal(firstRooms.data.some(room => room.id === bobRoom.id), false);

  const secondRooms = server.api.listRooms(null, secondPrincipal);
  assert.equal(secondRooms.success, true);
  assert.ok(secondRooms.data.some(room => room.id === secondHome.id));
  assert.equal(secondRooms.data.some(room => room.id === officeId), false);
  assert.equal(secondRooms.data.some(room => room.id === firstHome.id), false);

  assert.equal(server.api.getRoom(officeId, firstPrincipal).success, true);
  assert.equal(server.api.getRoom(officeId, alicePrincipal).success, true);
  assert.equal(server.api.getRoom(officeId, bobPrincipal).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.getRoom(secondHome.id, firstPrincipal).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.getRoom(aliceRoom.id, secondPrincipal).code, 'ROOM_NOT_FOUND');

  const officeRoster = server.api.listRoomMembers(officeId, firstPrincipal);
  assert.equal(officeRoster.success, true);
  assert.ok(officeRoster.data.some(member =>
    member.member_kind === 'resident' && member.member_id === firstResident.id));
  assert.ok(officeRoster.data.some(member =>
    member.member_kind === 'user' && member.member_id === alice.user.id));
  assert.equal(server.api.listRoomMembers(officeId, secondPrincipal).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.listRoomMembers(aliceRoom.id, bobPrincipal).code, 'ROOM_NOT_FOUND');

  const ownerRooms = server.api.listRooms(null, ownerPrincipal);
  assert.equal(ownerRooms.success, true);
  assert.ok(ownerRooms.data.some(room => room.id === aliceRoom.id));
  assert.ok(ownerRooms.data.some(room => room.id === bobRoom.id));
  assert.equal(server.api.getRoom(bobRoom.id, ownerPrincipal).success, true);
  assert.equal(server.api.listRoomMembers(bobRoom.id, ownerPrincipal).success, true);

  assert.equal(server.api.listRooms(null).code, 'AUTHENTICATION_REQUIRED');
  assert.equal(server.api.getRoom(officeId).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.listRoomMembers(officeId).code, 'ROOM_NOT_FOUND');

  server.storage.endCurrentRoleAssignment(role.id, 'house-owner', 'Test transfer');
  assert.equal(server.api.getRoom(officeId, firstPrincipal).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.listRoomMembers(officeId, firstPrincipal).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.listRooms(null, firstPrincipal).data.some(room => room.id === officeId), false);

  server.storage.assignResidentToRole(role.id, secondResident.id, 'house-owner');
  assert.equal(server.api.getRoom(officeId, secondPrincipal).success, true);
  assert.equal(server.api.getRoom(officeId, firstPrincipal).code, 'ROOM_NOT_FOUND');
  assert.equal(server.api.listRooms(null, secondPrincipal).data.some(room => room.id === officeId), true);
});


test('Common Room roster is House-wide, exposes public identities only, and linked owner can create participant threads', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'common-roster-alice');
  const bob = createUser(server, 'common-roster-bob');
  const charlie = createUser(server, 'common-roster-charlie');
  const disabled = createUser(server, 'common-roster-disabled');
  server.storage.setHouseUserStatus(disabled.user.id, 'disabled');

  const resident = server.storage.createResident({
    id: 'common-roster-resident',
    name: 'Common Room Resident',
    system_prompt: 'COMMON_ROSTER_PRIVATE_PROMPT',
    state: { private_marker: 'COMMON_ROSTER_PRIVATE_STATE' },
  });
  const deactivatedResident = server.storage.createResident({
    id: 'common-roster-deactivated',
    name: 'Deactivated Resident',
    system_prompt: 'PRIVATE',
    state: {},
  });
  server.storage.updateResident(deactivatedResident.id, { status: 'deactivated' });

  const common = server.storage.getCanonicalRoom('common', 'house', 'house-owner');
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' };
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };

  for (const headers of [ownerHeaders, aliceHeaders]) {
    const response = await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/members', { headers });
    assert.equal(response.status, 200);
    const members = (await response.json()).data;
    assert.ok(members.some(member => member.member_kind === 'user' && member.member_id === alice.user.id));
    assert.ok(members.some(member => member.member_kind === 'resident' && member.member_id === resident.id));
    assert.equal(members.some(member => member.member_id === disabled.user.id), false);
    assert.equal(members.some(member => member.member_id === deactivatedResident.id), false);
    assert.doesNotMatch(JSON.stringify(members), /login_name|system_prompt|COMMON_ROSTER_PRIVATE_PROMPT|COMMON_ROSTER_PRIVATE_STATE/);
    assert.equal(members.find(member => member.member_id === alice.user.id).user.display_name, alice.user.display_name);
    assert.equal(members.find(member => member.member_id === resident.id).resident.name, 'Common Room Resident');
  }

  const ownerCreate = await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/conversations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      resident_id: resident.id,
      title: 'House welcome',
      summary: 'Welcome to the Common Room',
      user_ids: [alice.user.id, bob.user.id],
      // A forged body field must not choose the creator identity.
      created_by_user_id: alice.user.id,
    }),
  });
  assert.equal(ownerCreate.status, 201);
  const conversation = (await ownerCreate.json()).data;
  assert.equal(conversation.room_id, common.id);
  assert.equal(server.storage.db.prepare(
    'SELECT created_by_user_id FROM conversations WHERE id = ?',
  ).get(conversation.id).created_by_user_id, 'house-owner');
  assert.equal(conversation.participants.find(p =>
    p.participant_kind === 'user' && p.participant_id === 'house-owner').status, 'accepted',
  'the linked human identity participates as the creator of its Common Room thread');
  assert.equal(conversation.participants.find(p => p.participant_kind === 'user' && p.participant_id === alice.user.id).status, 'pending');
  assert.equal(conversation.participants.find(p => p.participant_kind === 'user' && p.participant_id === bob.user.id).status, 'pending');

  const residentInvitee = server.storage.createResident({
    id: 'common-roster-resident-invitee',
    name: 'Additional Common Room Resident',
    system_prompt: 'PRIVATE_INVITEE_PROMPT',
    state: { private_marker: 'PRIVATE_INVITEE_STATE' },
  });
  const residentInvitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ resident_id: residentInvitee.id }),
  });
  assert.equal(residentInvitationResponse.status, 201,
    'the linked owner participant can invite a second resident through the same consent flow');
  const residentInvitation = (await residentInvitationResponse.json()).data;
  assert.equal(residentInvitation.status, 'pending');
  assert.equal(server.storage.getConversationParticipants(conversation.id).find(participant =>
    participant.participant_kind === 'resident' && participant.participant_id === residentInvitee.id).status, 'pending',
  'additional residents are invited, not silently enrolled');

  const humanInvitationResponse = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ user_id: charlie.user.id }),
  });
  assert.equal(humanInvitationResponse.status, 201,
    'the linked owner participant can invite a human after the conversation already exists');
  assert.equal(server.storage.getConversationParticipants(conversation.id).find(participant =>
    participant.participant_kind === 'user' && participant.participant_id === charlie.user.id).status, 'pending',
  'the human invite remains pending until the person accepts');

  const ownerMessage = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      role: 'user',
      content: 'The owner is speaking in the Common Room as a human participant.',
    }),
  });
  assert.equal(ownerMessage.status, 201,
    'the owner API key can post through its linked human participant identity');
  const ownerTranscript = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/messages', {
    headers: ownerHeaders,
  });
  assert.equal(ownerTranscript.status, 200);
  const ownerMessageRecord = (await ownerTranscript.json()).data.find(message =>
    message.content === 'The owner is speaking in the Common Room as a human participant.');
  assert.ok(ownerMessageRecord);
  assert.equal(ownerMessageRecord.metadata.source, 'human_user');
  assert.deepEqual(ownerMessageRecord.metadata.sender, {
    kind: 'user',
    id: 'house-owner',
    display_name: server.storage.getHouseUser('house-owner').display_name,
  });

  const userBeforeAcceptance = await (await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/conversations', {
    headers: aliceHeaders,
  })).json();
  assert.deepEqual(userBeforeAcceptance.data, [], 'a pending thread invite does not expose the conversation');

  const accept = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations/accept', {
    method: 'POST', headers: aliceHeaders,
  });
  assert.equal(accept.status, 200);
  const userAfterAcceptance = await (await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/conversations', {
    headers: aliceHeaders,
  })).json();
  assert.ok(userAfterAcceptance.data.some(item => item.id === conversation.id));

  const bobBeforeAcceptance = await (await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/conversations', {
    headers: { 'X-API-Key': bob.key, 'Content-Type': 'application/json' },
  })).json();
  assert.deepEqual(bobBeforeAcceptance.data, [], 'the second human invite remains private until accepted');
  const bobAcceptance = await fetch(baseUrl + '/api/v1/conversations/' + conversation.id + '/invitations/accept', {
    method: 'POST',
    headers: { 'X-API-Key': bob.key, 'Content-Type': 'application/json' },
  });
  assert.equal(bobAcceptance.status, 200);
  const bobAfterAcceptance = await (await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/conversations', {
    headers: { 'X-API-Key': bob.key, 'Content-Type': 'application/json' },
  })).json();
  assert.ok(bobAfterAcceptance.data.some(item => item.id === conversation.id));

  const privateRoom = server.storage.createRoom({
    id: 'common-roster-private-room',
    name: 'Private user room',
    type: 'private',
    owner_kind: 'user',
    owner_id: alice.user.id,
  });
  server.storage.addRoomMemberForActor(privateRoom.id, 'resident', resident.id, 'member');
  const ownerPrivateMembers = await fetch(baseUrl + '/api/v1/rooms/' + privateRoom.id + '/members', {
    headers: ownerHeaders,
  });
  assert.equal(ownerPrivateMembers.status, 200,
    'the owner directory may read the server-authorized public-identity membership projection');
  const ownerPrivateConversations = await fetch(baseUrl + '/api/v1/rooms/' + privateRoom.id + '/conversations', {
    headers: ownerHeaders,
  });
  assert.equal(ownerPrivateConversations.status, 404,
    'room metadata and membership visibility do not grant owner access to private conversation contents');

  const ownerPrivateCreate = await fetch(baseUrl + '/api/v1/rooms/' + privateRoom.id + '/conversations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      resident_id: resident.id,
      participant_user_ids: [alice.user.id],
      title: 'Must be denied',
    }),
  });
  assert.equal(ownerPrivateCreate.status, 404, 'owner governance must not become private-room conversation authority');

  const genericOwnerPrivateCreate = await fetch(baseUrl + '/api/v1/conversations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      resident_id: resident.id,
      room_id: privateRoom.id,
      participant_user_ids: [alice.user.id],
      title: 'Must also be denied through the legacy generic route',
    }),
  });
  assert.equal(genericOwnerPrivateCreate.status, 404,
    'the generic owner conversation endpoint cannot bypass the room-scoped Common Room policy');

  const ownerWithoutAdditionalInvitees = await fetch(baseUrl + '/api/v1/rooms/' + common.id + '/conversations', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ resident_id: resident.id, title: 'Owner-started discussion' }),
  });
  assert.equal(ownerWithoutAdditionalInvitees.status, 201,
    'the linked human owner can create a Common Room conversation without inviting another human first');
  const ownerStartedConversation = (await ownerWithoutAdditionalInvitees.json()).data;
  assert.equal(server.storage.db.prepare(
    'SELECT created_by_user_id FROM conversations WHERE id = ?',
  ).get(ownerStartedConversation.id).created_by_user_id, 'house-owner');
  assert.equal(ownerStartedConversation.participants.find(participant =>
    participant.participant_kind === 'user' && participant.participant_id === 'house-owner').status, 'accepted',
  'the linked human identity is an accepted participant on its own conversation');
});

test('authenticated humans can read shared House Space without receiving Personal Space data', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const alice = createUser(server, 'house-space-reader-alice');
  const aliceHeaders = { 'X-API-Key': alice.key };
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };
  const authorId = 'house-space-test-author';

  const shared = await server.residentSpaces.create({
    scope: 'house',
    residentId: authorId,
    kind: 'document',
    title: 'Shared operating notes',
    description: 'House-wide reference material.',
    content: 'A shared resource about resident coordination.',
    tags: ['house', 'coordination'],
  });
  const privateItem = await server.residentSpaces.create({
    scope: 'personal',
    residentId: authorId,
    kind: 'document',
    title: 'Private draft',
    content: 'This must never appear in House Space.',
  });

  assert.equal((await fetch(baseUrl + '/api/v1/house-space')).status, 401,
    'House Space still requires an authenticated House account');

  for (const headers of [ownerHeaders, aliceHeaders]) {
    const listingResponse = await fetch(baseUrl + '/api/v1/house-space', { headers });
    assert.equal(listingResponse.status, 200);
    const listing = (await listingResponse.json()).data;
    assert.ok(listing.some(item => item.id === shared.id));
    assert.equal(listing.some(item => item.id === privateItem.id), false,
      'the fixed House scope never lists Personal Space records');

    const publicItem = listing.find(item => item.id === shared.id);
    assert.equal(publicItem.author_kind, 'resident');
    assert.equal(Object.hasOwn(publicItem, 'created_by_resident_id'), false,
      'the public House Space projection does not expose internal creator IDs');
    assert.equal(Object.hasOwn(publicItem, 'git_commit'), false,
      'internal repository commit metadata is not part of the reader contract');

    const readResponse = await fetch(baseUrl + '/api/v1/house-space/items/' + shared.id, { headers });
    assert.equal(readResponse.status, 200);
    assert.equal((await readResponse.json()).data.content, shared.content);

    const searchResponse = await fetch(baseUrl + '/api/v1/house-space/search?q=shared%20resource', { headers });
    assert.equal(searchResponse.status, 200);
    assert.ok((await searchResponse.json()).data.some(item => item.id === shared.id));
    
    const privateRead = await fetch(baseUrl + '/api/v1/house-space/items/' + privateItem.id, { headers });
    assert.equal(privateRead.status, 404,
      'even a known Personal Space item ID cannot be read through the shared House Space API');
  }

  const invalidSearch = await fetch(baseUrl + '/api/v1/house-space/search?q=x', { headers: aliceHeaders });
  assert.equal(invalidSearch.status, 400);
  const missing = await fetch(baseUrl + '/api/v1/house-space/items/not-a-real-item', { headers: aliceHeaders });
  assert.equal(missing.status, 404, 'unknown but well-formed item IDs are not found');

  const write = await fetch(baseUrl + '/api/v1/house-space', {
    method: 'POST',
    headers: { ...aliceHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'personal' }),
  });
  assert.equal(write.status, 403, 'human House Space endpoints are read-only');

  const unsupportedMethod = await fetch(baseUrl + '/api/v1/house-space/items/' + shared.id, {
    method: 'DELETE', headers: ownerHeaders,
  });
  assert.equal(unsupportedMethod.status, 405,
    'owner access to shared content does not introduce an HTTP mutation surface');
});

