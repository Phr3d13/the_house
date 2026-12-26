import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-owner-participant-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForOwnerParticipantTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  const headers = {
    'X-API-Key': TEST_OWNER_API_KEY,
    'Content-Type': 'application/json',
  };
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl, headers };
}

test('owner API key can use linked human participant paths without changing admin visibility', async t => {
  const { server, baseUrl, headers } = await startIsolatedServer(t);
  const linkedOwner = server.storage.getHouseUser('house-owner');
  assert.equal(linkedOwner?.is_owner_participant, true);
  assert.equal(linkedOwner?.status, 'active');

  const profileUpdate = await fetch(baseUrl + '/api/v1/social/profile', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      handle: 'houseownerparticipant',
      bio: 'The House owner participating as a human.',
    }),
  });
  assert.equal(profileUpdate.status, 200);
  const updatedProfile = (await profileUpdate.json()).data;
  assert.equal(updatedProfile.actor_kind, 'user');
  assert.equal(updatedProfile.actor_id, 'house-owner');
  assert.equal(updatedProfile.handle, 'houseownerparticipant');

  const profileRead = await fetch(baseUrl + '/api/v1/social/profile', { headers });
  assert.equal(profileRead.status, 200);
  assert.equal((await profileRead.json()).data.actor_id, 'house-owner');

  const participantRoom = await fetch(baseUrl + '/api/v1/rooms', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Owner participant room', type: 'private' }),
  });
  assert.equal(participantRoom.status, 201);
  const ownRoom = (await participantRoom.json()).data;
  assert.equal(ownRoom.owner_kind, 'user');
  assert.equal(ownRoom.owner_id, 'house-owner');

  const otherUser = server.storage.createHouseUser({
    login_name: 'owner-participant-outsider',
    display_name: 'Participant Outsider',
  });
  const otherRoom = server.storage.createRoom({
    id: 'owner-participant-outsider-room',
    name: 'Outsider private room',
    type: 'private',
    owner_kind: 'user',
    owner_id: otherUser.id,
  });

  const participantDirectory = await fetch(baseUrl + '/api/v1/participant/rooms', { headers });
  assert.equal(participantDirectory.status, 200);
  const participantRooms = (await participantDirectory.json()).data;
  assert.ok(participantRooms.some(room => room.id === ownRoom.id));
  assert.equal(participantRooms.some(room => room.id === otherRoom.id), false,
    'participant discovery must not inherit the owner admin directory');

  const privateRoomAsParticipant = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + otherRoom.id,
    { headers },
  );
  assert.equal(privateRoomAsParticipant.status, 404);

  const adminDirectory = await fetch(baseUrl + '/api/v1/rooms', { headers });
  assert.equal(adminDirectory.status, 200);
  const adminRooms = (await adminDirectory.json()).data;
  assert.ok(adminRooms.some(room => room.id === otherRoom.id),
    'the same credential retains its separate owner-only administration surface');
});


function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

test('owner API key can accept room and conversation invitations and participate as the linked human', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const alice = createUser(server, 'owner-participant-room-inviter');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };

  const roomResponse = await fetch(baseUrl + '/api/v1/rooms', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ name: 'Owner participant invite room', type: 'private' }),
  });
  assert.equal(roomResponse.status, 201);
  const room = (await roomResponse.json()).data;

  // Owner administration can inspect the administrative directory, but the
  // linked human persona must not see this room as a participant before invite acceptance.
  assert.equal((await fetch(baseUrl + '/api/v1/rooms/' + room.id, {
    headers: ownerHeaders,
  })).status, 200);
  const participantBefore = await (await fetch(baseUrl + '/api/v1/participant/rooms', {
    headers: ownerHeaders,
  })).json();
  assert.equal(participantBefore.data.some(item => item.id === room.id), false);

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
  assert.equal(roomInvitation.invitee_id, 'house-owner');
  assert.equal(roomInvitation.status, 'pending');

  const ownerInbox = await fetch(baseUrl + '/api/v1/room-invitations', { headers: ownerHeaders });
  assert.equal(ownerInbox.status, 200);
  assert.ok((await ownerInbox.json()).data.some(item => item.id === roomInvitation.id));

  const roomAcceptance = await fetch(
    baseUrl + '/api/v1/room-invitations/' + roomInvitation.id + '/accept',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(roomAcceptance.status, 200);
  assert.equal((await roomAcceptance.json()).data.status, 'accepted');
  assert.ok(server.storage.getRoomMemberForActor(room.id, 'user', 'house-owner'));

  const participantAfter = await (await fetch(baseUrl + '/api/v1/participant/rooms', {
    headers: ownerHeaders,
  })).json();
  assert.ok(participantAfter.data.some(item => item.id === room.id));

  const resident = server.storage.createResident({
    id: 'owner-participant-room-resident',
    name: 'Owner Participant Room Resident',
    system_prompt: 'Private prompt; room membership must not expose this.',
    state: {},
  });
  server.storage.addRoomMemberForActor(room.id, 'resident', resident.id, 'member');
  assert.equal(server.storage.isHouseUserGrantedResident('house-owner', resident.id), false,
    'room membership must not grant private resident access');

  const conversationsUrl = baseUrl + '/api/v1/rooms/' + room.id + '/conversations';
  const invitedConversationResponse = await fetch(conversationsUrl, {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      resident_id: resident.id,
      summary: 'A thread with the owner participant',
      user_ids: ['house-owner'],
    }),
  });
  assert.equal(invitedConversationResponse.status, 201);
  const invitedConversation = (await invitedConversationResponse.json()).data;
  assert.equal(
    invitedConversation.participants.find(item =>
      item.participant_kind === 'user' && item.participant_id === 'house-owner').status,
    'pending',
  );

  const unrelatedConversationResponse = await fetch(conversationsUrl, {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({ resident_id: resident.id, summary: 'A separate private thread' }),
  });
  assert.equal(unrelatedConversationResponse.status, 201);
  const unrelatedConversation = (await unrelatedConversationResponse.json()).data;

  const pendingConversationInbox = await fetch(
    baseUrl + '/api/v1/conversations/invitations',
    { headers: ownerHeaders },
  );
  assert.equal(pendingConversationInbox.status, 200);
  assert.ok((await pendingConversationInbox.json()).data.some(
    item => item.conversation_id === invitedConversation.id,
  ));

  const beforeConversationAcceptance = await (await fetch(conversationsUrl, {
    headers: ownerHeaders,
  })).json();
  assert.deepEqual(beforeConversationAcceptance.data, [],
    'room membership and a pending thread invitation do not reveal the conversation');

  const deniedUninvitedTranscript = await fetch(
    baseUrl + '/api/v1/conversations/' + unrelatedConversation.id + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(deniedUninvitedTranscript.status, 404,
    'the owner administrator principal does not inherit private conversation access');

  const conversationAcceptance = await fetch(
    baseUrl + '/api/v1/conversations/' + invitedConversation.id + '/invitations/accept',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(conversationAcceptance.status, 200);

  const afterConversationAcceptance = await (await fetch(conversationsUrl, {
    headers: ownerHeaders,
  })).json();
  assert.deepEqual(afterConversationAcceptance.data.map(item => item.id), [invitedConversation.id],
    'the linked participant sees only the accepted conversation, not other room threads');

  const messageResponse = await fetch(
    baseUrl + '/api/v1/conversations/' + invitedConversation.id + '/messages',
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ role: 'user', content: 'Hello from the owner as a human participant.' }),
    },
  );
  assert.equal(messageResponse.status, 201);

  const storedMessage = server.storage.getDatabase().prepare(
    "SELECT metadata FROM conversation_messages WHERE conversation_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1",
  ).get(invitedConversation.id);
  const metadata = JSON.parse(storedMessage.metadata);
  assert.equal(metadata.source, 'human_user');
  assert.deepEqual(metadata.sender, {
    kind: 'user',
    id: 'house-owner',
    display_name: server.storage.getHouseUser('house-owner').display_name,
  });
});
