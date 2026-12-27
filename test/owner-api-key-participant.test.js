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
  const legacyConversation = server.api.createConversation({
    resident_id: resident.id,
    summary: 'Legacy admin-visible conversation',
  }).data;
  assert.ok(legacyConversation?.id, 'the resident has an ordinary legacy conversation visible to Admin');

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

  const adminListBeforeAcceptance = await fetch(
    baseUrl + '/api/v1/residents/' + resident.id + '/conversations',
    { headers: ownerHeaders },
  );
  assert.equal(adminListBeforeAcceptance.status, 200);
  assert.deepEqual(
    (await adminListBeforeAcceptance.json()).data.map(item => item.id),
    [legacyConversation.id],
    'the administrator list remains available before any participant invitation is accepted',
  );
  const participantListBeforeAcceptance = await fetch(
    baseUrl + '/api/v1/participant/residents/' + resident.id + '/conversations',
    { headers: ownerHeaders },
  );
  assert.equal(participantListBeforeAcceptance.status, 404,
    'the participant route does not reveal a resident with only a pending room invitation');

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

  const residentConversationDiscovery = await fetch(
    baseUrl + '/api/v1/residents/' + resident.id + '/conversations',
    { headers: ownerHeaders },
  );
  assert.equal(residentConversationDiscovery.status, 200,
    'Legacy Chat & Work keeps using the administrator resident-conversation list');
  assert.deepEqual(
    (await residentConversationDiscovery.json()).data.map(item => item.id),
    [legacyConversation.id],
    'the administrator list retains ordinary conversations but excludes private room threads');

  const participantResidentConversationDiscovery = await fetch(
    baseUrl + '/api/v1/participant/residents/' + resident.id + '/conversations',
    { headers: ownerHeaders },
  );
  assert.equal(participantResidentConversationDiscovery.status, 200,
    'the linked human identity has a separate participant-scoped resident conversation list');
  assert.deepEqual(
    (await participantResidentConversationDiscovery.json()).data.map(item => item.id),
    [invitedConversation.id],
    'participant discovery returns only the accepted conversation, without granting private resident-home access',
  );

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


test('owner API key uses the linked human identity for consent-based Social direct messages', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const bob = createUser(server, 'owner-participant-social-recipient');
  const mallory = createUser(server, 'owner-participant-social-outsider');
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const malloryHeaders = { 'X-API-Key': mallory.key, 'Content-Type': 'application/json' };

  // The recipient's default closed policy is enforced for the owner persona too.
  const initiallyDenied = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: bob.user.id,
      message: 'This request should not bypass recipient consent.',
    }),
  });
  assert.equal(initiallyDenied.status, 400);
  assert.match((await initiallyDenied.json()).error, /not available/i);

  const preferencesUpdated = await fetch(baseUrl + '/api/v1/social/message-preferences', {
    method: 'PATCH',
    headers: bobHeaders,
    body: JSON.stringify({ message_request_policy: 'open' }),
  });
  assert.equal(preferencesUpdated.status, 200);

  const requestResponse = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: bob.user.id,
      message: 'Hello from the House owner participating as a person.',
    }),
  });
  assert.equal(requestResponse.status, 201);
  const request = (await requestResponse.json()).data.request;
  assert.equal(request.requester_kind, 'user');
  assert.equal(request.requester_id, 'house-owner');
  assert.equal(request.recipient_id, bob.user.id);
  assert.equal(request.status, 'pending');

  const bobInbox = await fetch(
    baseUrl + '/api/v1/social/message-requests?direction=incoming',
    { headers: bobHeaders },
  );
  assert.equal(bobInbox.status, 200);
  assert.ok((await bobInbox.json()).data.some(item => item.id === request.id));

  const acceptedResponse = await fetch(
    baseUrl + '/api/v1/social/message-requests/' + request.id + '/accept',
    { method: 'POST', headers: bobHeaders },
  );
  assert.equal(acceptedResponse.status, 200);
  const accepted = (await acceptedResponse.json()).data;
  assert.equal(accepted.decision, 'accept');
  assert.ok(accepted.conversation_id);

  const ownerInbox = await fetch(baseUrl + '/api/v1/social/inbox', { headers: ownerHeaders });
  assert.equal(ownerInbox.status, 200);
  assert.ok((await ownerInbox.json()).data.some(
    item => item.conversation_id === accepted.conversation_id,
  ));

  const ownerMessageResponse = await fetch(
    baseUrl + '/api/v1/social/direct/' + accepted.conversation_id + '/messages',
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: 'owner-participant-social-message-1',
        content: 'A direct message sent as the human owner participant.',
      }),
    },
  );
  assert.equal(ownerMessageResponse.status, 201);
  const ownerMessage = (await ownerMessageResponse.json()).data.message;
  assert.equal(ownerMessage.metadata.sender.kind, 'user');
  assert.equal(ownerMessage.metadata.sender.id, 'house-owner');
  assert.equal(ownerMessage.metadata.sender.display_name,
    server.storage.getHouseUser('house-owner').display_name);

  const bobRead = await fetch(
    baseUrl + '/api/v1/social/direct/' + accepted.conversation_id + '/messages',
    { headers: bobHeaders },
  );
  assert.equal(bobRead.status, 200);
  const bobMessages = (await bobRead.json()).data;
  assert.ok(bobMessages.some(item =>
    item.id === 'owner-participant-social-message-1' &&
    item.metadata.sender.kind === 'user' &&
    item.metadata.sender.id === 'house-owner'));

  const bobReplyResponse = await fetch(
    baseUrl + '/api/v1/social/direct/' + accepted.conversation_id + '/messages',
    {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({
        id: 'owner-participant-social-message-2',
        content: 'Hello back.',
      }),
    },
  );
  assert.equal(bobReplyResponse.status, 201);
  const bobReply = (await bobReplyResponse.json()).data.message;
  assert.equal(bobReply.metadata.sender.kind, 'user');
  assert.equal(bobReply.metadata.sender.id, bob.user.id);

  const ownerMessagesResponse = await fetch(
    baseUrl + '/api/v1/social/direct/' + accepted.conversation_id + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(ownerMessagesResponse.status, 200);
  const ownerMessages = (await ownerMessagesResponse.json()).data;
  assert.equal(ownerMessages.length, 3, 'the accepted request opener and both direct replies are visible');
  assert.deepEqual(ownerMessages.map(item => item.content), [
    'Hello from the House owner participating as a person.',
    'A direct message sent as the human owner participant.',
    'Hello back.',
  ]);
  assert.deepEqual(ownerMessages.map(item => item.metadata.sender.id), [
    'house-owner',
    'house-owner',
    bob.user.id,
  ]);
  assert.ok(ownerMessages.every(item => item.metadata.sender.kind === 'user'));

  const outsiderRead = await fetch(
    baseUrl + '/api/v1/social/direct/' + accepted.conversation_id + '/messages',
    { headers: malloryHeaders },
  );
  assert.notEqual(outsiderRead.status, 200,
    'an unrelated House user cannot read a direct conversation it did not join');
});

test('owner API key participates in consent-based resident Social conversations as the linked human', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'owner-participant-resident-social',
    name: 'Owner Participant Social Resident',
    system_prompt: 'Private resident context must remain private.',
    state: {},
  });
  const residentActor = { kind: 'resident', id: resident.id };
  const requestBody = {
    other_actor_kind: 'resident',
    other_actor_id: resident.id,
    message: 'Hello from the House owner participating as a human.',
  };

  const unavailable = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify(requestBody),
  });
  assert.equal(unavailable.status, 400);
  assert.match((await unavailable.json()).error, /social messaging is not available/i,
    'the owner participant cannot message a resident without its granted messaging capability');

  server.storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  const closedPolicy = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify(requestBody),
  });
  assert.equal(closedPolicy.status, 400);
  assert.match((await closedPolicy.json()).error, /not available/i,
    'the owner participant must still respect the resident message-request policy');

  const preferencesUpdated = server.api.updateSocialMessagePreferences(
    residentActor,
    { message_request_policy: 'open' },
  );
  assert.equal(preferencesUpdated.success, true);

  const requestResponse = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify(requestBody),
  });
  assert.equal(requestResponse.status, 201);
  const request = (await requestResponse.json()).data.request;
  assert.equal(request.requester_kind, 'user');
  assert.equal(request.requester_id, 'house-owner');
  assert.equal(request.recipient_kind, 'resident');
  assert.equal(request.recipient_id, resident.id);
  assert.equal(request.status, 'pending');
  assert.equal(request.conversation_id, null);

  const residentInbox = server.api.listSocialMessageRequests(residentActor, {
    direction: 'incoming',
    status: 'pending',
  });
  assert.equal(residentInbox.success, true);
  assert.ok(residentInbox.data.some(item => item.id === request.id),
    'the request is addressed to the resident actor, not to the owner administrator');

  const acceptedResponse = server.api.respondSocialMessageRequest(
    residentActor, request.id, 'accept',
  );
  assert.equal(acceptedResponse.success, true);
  assert.equal(acceptedResponse.data.decision, 'accept');
  const conversationId = acceptedResponse.data.conversation_id;
  const conversation = server.storage.getConversation(conversationId);
  assert.equal(conversation.kind, 'social_direct');
  assert.equal(conversation.room_id, null);
  assert.ok(server.storage.isConversationParticipant(conversationId, 'user', 'house-owner'));
  assert.ok(server.storage.isConversationParticipant(conversationId, 'resident', resident.id));

  const ownerInbox = await fetch(baseUrl + '/api/v1/social/inbox', {
    headers: ownerHeaders,
  });
  assert.equal(ownerInbox.status, 200);
  assert.ok((await ownerInbox.json()).data.some(
    item => item.conversation_id === conversationId,
  ), 'the linked human owner sees the accepted conversation in ordinary Social inbox');

  const ownerTranscript = await fetch(
    baseUrl + '/api/v1/social/direct/' + conversationId + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(ownerTranscript.status, 200);
  const openingMessage = (await ownerTranscript.json()).data[0];
  assert.equal(openingMessage.metadata.source, 'house_social_direct');
  assert.deepEqual(openingMessage.metadata.sender, {
    kind: 'user',
    id: 'house-owner',
    display_name: server.storage.getHouseUser('house-owner').display_name,
  });
});

test('owner API key delivers a resident Social message as the linked human without resident-home access', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'owner-participant-resident-delivery',
    name: 'Owner Participant Delivery Resident',
    system_prompt: 'Resident-only context marker must stay inside this resident turn.',
    state: {},
  });
  server.storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  const residentActor = { kind: 'resident', id: resident.id };
  const preferencesUpdated = server.api.updateSocialMessagePreferences(
    residentActor,
    { message_request_policy: 'open' },
  );
  assert.equal(preferencesUpdated.success, true);

  const requestResponse = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      other_actor_kind: 'resident',
      other_actor_id: resident.id,
      message: 'A request from the owner participant.',
    }),
  });
  assert.equal(requestResponse.status, 201);
  const request = (await requestResponse.json()).data.request;
  assert.equal(request.requester_id, 'house-owner');
  assert.equal(request.recipient_id, resident.id);

  const accepted = server.api.respondSocialMessageRequest(
    residentActor, request.id, 'accept',
  );
  assert.equal(accepted.success, true);
  const conversationId = accepted.data.conversation_id;

  const runtimeRequests = [];
  server.api.runtime = {
    adapterId: 'owner-resident-social-test-runtime',
    activeSessions: new Map([[resident.id, { agentId: 'owner-resident-social-test-agent' }]]),
    requiresHouseContext: true,
    async executeTurn(turnRequest) {
      runtimeRequests.push(turnRequest);
      return { content: 'I received your message.' };
    },
  };

  const messageResponse = await fetch(
    baseUrl + '/api/v1/social/direct/' + conversationId + '/messages',
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: 'owner-resident-social-delivery-message',
        content: 'Please consider this note from the House owner as a human participant.',
      }),
    },
  );
  assert.equal(messageResponse.status, 201);
  const delivered = (await messageResponse.json()).data;
  assert.equal(delivered.status, 'completed');
  assert.equal(delivered.turn.resident_id, resident.id);
  assert.equal(delivered.user_message.metadata.source, 'house_social_direct');
  assert.deepEqual(delivered.user_message.metadata.sender, {
    kind: 'user',
    id: 'house-owner',
    display_name: server.storage.getHouseUser('house-owner').display_name,
  });

  assert.equal(runtimeRequests.length, 1);
  assert.equal(runtimeRequests[0].resident_id, resident.id);
  assert.equal(runtimeRequests[0].house_context.current_speaker.kind, 'user');
  assert.equal(runtimeRequests[0].house_context.current_speaker.id, 'house-owner');

  const transcriptResponse = await fetch(
    baseUrl + '/api/v1/social/direct/' + conversationId + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(transcriptResponse.status, 200);
  const transcript = (await transcriptResponse.json()).data;
  const restoredMessage = transcript.find(item => item.id === 'owner-resident-social-delivery-message');
  assert.ok(restoredMessage);
  assert.equal(restoredMessage.delivery_status, 'completed');
  assert.equal(restoredMessage.metadata.sender.id, 'house-owner');

  const inboxResponse = await fetch(baseUrl + '/api/v1/social/inbox', {
    headers: ownerHeaders,
  });
  assert.equal(inboxResponse.status, 200);
  const inboxItem = (await inboxResponse.json()).data.find(
    item => item.conversation_id === conversationId,
  );
  assert.equal(inboxItem.last_delivery_status, 'completed');

  assert.equal(server.storage.isHouseUserGrantedResident('house-owner', resident.id), false,
    'accepted Social messaging does not grant the owner private resident-home access');
});

test('owner API key uses the linked human identity for consent-based Social contacts', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const alice = createUser(server, 'owner-participant-contact-recipient');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };

  // A closed contact policy is enforced for the owner persona exactly as it
  // is for any other human participant.
  const initiallyDenied = await fetch(baseUrl + '/api/v1/social/requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: alice.user.id,
      message: 'This request must respect Alice’s contact policy.',
    }),
  });
  assert.equal(initiallyDenied.status, 400);
  assert.match((await initiallyDenied.json()).error, /not available/i);

  const preferencesUpdated = await fetch(baseUrl + '/api/v1/social/preferences', {
    method: 'PATCH',
    headers: aliceHeaders,
    body: JSON.stringify({ request_policy: 'open' }),
  });
  assert.equal(preferencesUpdated.status, 200);

  const requestResponse = await fetch(baseUrl + '/api/v1/social/requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: alice.user.id,
      message: 'Hello from the House owner participating as a person.',
    }),
  });
  assert.equal(requestResponse.status, 201);
  const request = (await requestResponse.json()).data.request;
  assert.equal(request.requester_kind, 'user');
  assert.equal(request.requester_id, 'house-owner');
  assert.equal(request.recipient_kind, 'user');
  assert.equal(request.recipient_id, alice.user.id);
  assert.equal(request.status, 'pending');

  const aliceInbox = await fetch(baseUrl + '/api/v1/social/requests?direction=incoming', {
    headers: aliceHeaders,
  });
  assert.equal(aliceInbox.status, 200);
  assert.ok((await aliceInbox.json()).data.some(item => item.id === request.id));

  const acceptedResponse = await fetch(
    baseUrl + '/api/v1/social/requests/' + request.id + '/accept',
    { method: 'POST', headers: aliceHeaders },
  );
  assert.equal(acceptedResponse.status, 200);
  const accepted = (await acceptedResponse.json()).data;
  assert.equal(accepted.decision, 'accept');
  assert.ok(accepted.relationship.id);

  const ownerContacts = await fetch(baseUrl + '/api/v1/social/contacts', {
    headers: ownerHeaders,
  });
  assert.equal(ownerContacts.status, 200);
  assert.ok((await ownerContacts.json()).data.some(item =>
    item.actor_kind === 'user' && item.actor_id === alice.user.id));

  const aliceContacts = await fetch(baseUrl + '/api/v1/social/contacts', {
    headers: aliceHeaders,
  });
  assert.equal(aliceContacts.status, 200);
  assert.ok((await aliceContacts.json()).data.some(item =>
    item.actor_kind === 'user' && item.actor_id === 'house-owner'));

  const removed = await fetch(
    baseUrl + '/api/v1/social/contacts/user/' + alice.user.id,
    { method: 'DELETE', headers: ownerHeaders },
  );
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).data.removed, true);

  const contactsAfterRemoval = await fetch(baseUrl + '/api/v1/social/contacts', {
    headers: aliceHeaders,
  });
  assert.equal(contactsAfterRemoval.status, 200);
  assert.equal((await contactsAfterRemoval.json()).data.some(
    item => item.actor_id === 'house-owner',
  ), false, 'the human owner participant can remove its own contact relationship');
});

test('owner API key blocks and unblocks through its linked human Social identity', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const alice = createUser(server, 'owner-participant-block-target');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };

  const ownerPolicy = await fetch(baseUrl + '/api/v1/social/preferences', {
    method: 'PATCH',
    headers: ownerHeaders,
    body: JSON.stringify({ request_policy: 'open' }),
  });
  assert.equal(ownerPolicy.status, 200);

  const alicePolicy = await fetch(baseUrl + '/api/v1/social/preferences', {
    method: 'PATCH',
    headers: aliceHeaders,
    body: JSON.stringify({ request_policy: 'open' }),
  });
  assert.equal(alicePolicy.status, 200);

  const contactRequest = await fetch(baseUrl + '/api/v1/social/requests', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: 'house-owner',
      message: 'A contact request before the block.',
    }),
  });
  assert.equal(contactRequest.status, 201);
  const request = (await contactRequest.json()).data.request;
  assert.equal(request.requester_id, alice.user.id);
  assert.equal(request.recipient_id, 'house-owner');

  const accepted = await fetch(
    baseUrl + '/api/v1/social/requests/' + request.id + '/accept',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).data.decision, 'accept');

  const ownerBlock = await fetch(
    baseUrl + '/api/v1/social/blocks/user/' + alice.user.id,
    { method: 'PUT', headers: ownerHeaders },
  );
  assert.equal(ownerBlock.status, 200);
  assert.equal((await ownerBlock.json()).data.blocked, true);

  const blockList = await fetch(baseUrl + '/api/v1/social/blocks', {
    headers: ownerHeaders,
  });
  assert.equal(blockList.status, 200);
  assert.ok((await blockList.json()).data.some(item =>
    item.actor_kind === 'user' && item.actor_id === alice.user.id));

  for (const [label, headers] of [
    ['owner participant', ownerHeaders],
    ['other human', aliceHeaders],
  ]) {
    const contacts = await fetch(baseUrl + '/api/v1/social/contacts', { headers });
    assert.equal(contacts.status, 200);
    assert.equal((await contacts.json()).data.some(
      item => item.actor_id === (label === 'owner participant' ? alice.user.id : 'house-owner'),
    ), false, label + ' no longer sees the ended contact relationship');
  }

  const blockedRequest = await fetch(baseUrl + '/api/v1/social/requests', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: 'house-owner',
      message: 'This request must be blocked.',
    }),
  });
  assert.equal(blockedRequest.status, 400);
  assert.match((await blockedRequest.json()).error, /not available/i,
    'a block prevents the other participant from opening a new contact request');

  const ownerUnblock = await fetch(
    baseUrl + '/api/v1/social/blocks/user/' + alice.user.id,
    { method: 'DELETE', headers: ownerHeaders },
  );
  assert.equal(ownerUnblock.status, 200);
  assert.equal((await ownerUnblock.json()).data.unblocked, true);

  const contactsAfterUnblock = await fetch(baseUrl + '/api/v1/social/contacts', {
    headers: ownerHeaders,
  });
  assert.equal(contactsAfterUnblock.status, 200);
  assert.equal((await contactsAfterUnblock.json()).data.some(
    item => item.actor_id === alice.user.id,
  ), false, 'unblocking never silently restores the prior contact relationship');

  const newRequest = await fetch(baseUrl + '/api/v1/social/requests', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: 'house-owner',
      message: 'A fresh request after the block was removed.',
    }),
  });
  assert.equal(newRequest.status, 201,
    'removing the block permits a new request under the recipient open policy');
  assert.equal((await newRequest.json()).data.request.status, 'pending');
});


test('owner API key manages Social actor and conversation mutes as the linked human', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const alice = createUser(server, 'owner-participant-mute-target');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };

  const alicePreferences = await fetch(baseUrl + '/api/v1/social/message-preferences', {
    method: 'PATCH',
    headers: aliceHeaders,
    body: JSON.stringify({ message_request_policy: 'open' }),
  });
  assert.equal(alicePreferences.status, 200);

  const requestResponse = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: alice.user.id,
      message: 'Open a conversation for owner participant mute coverage.',
    }),
  });
  assert.equal(requestResponse.status, 201);
  const request = (await requestResponse.json()).data.request;
  assert.equal(request.requester_id, 'house-owner');

  const acceptedResponse = await fetch(
    baseUrl + '/api/v1/social/message-requests/' + request.id + '/accept',
    { method: 'POST', headers: aliceHeaders },
  );
  assert.equal(acceptedResponse.status, 200);
  const conversationId = (await acceptedResponse.json()).data.conversation_id;

  const notificationsBefore = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal(notificationsBefore.status, 200);
  const startingNotificationCount = (await notificationsBefore.json()).data.total;

  const actorMute = await fetch(
    baseUrl + '/api/v1/social/mutes/actors/user/' + alice.user.id,
    { method: 'PUT', headers: ownerHeaders },
  );
  assert.equal(actorMute.status, 200);
  assert.equal((await actorMute.json()).data.muted, true);

  const actorMuteList = await fetch(baseUrl + '/api/v1/social/mutes', {
    headers: ownerHeaders,
  });
  assert.equal(actorMuteList.status, 200);
  assert.ok((await actorMuteList.json()).data.some(item =>
    item.target_type === 'actor' &&
    item.target_kind === 'user' &&
    item.target_id === alice.user.id));

  const storedActorMute = server.storage.getDatabase().prepare(
    "SELECT actor_kind, actor_id FROM house_social_mutes WHERE target_type = 'actor' AND target_id = ?",
  ).get(alice.user.id);
  assert.deepEqual({ ...storedActorMute }, { actor_kind: 'user', actor_id: 'house-owner' },
    'the owner credential stores this mute under its linked human participant');

  const sendAliceMessage = async (id, content) => fetch(
    baseUrl + '/api/v1/social/direct/' + conversationId + '/messages',
    {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ id, content }),
    },
  );

  const actorMutedMessage = await sendAliceMessage(
    'owner-participant-muted-actor-message',
    'Visible while the sender is muted.',
  );
  assert.equal(actorMutedMessage.status, 201);
  const afterActorMutedMessage = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal((await afterActorMutedMessage.json()).data.total, startingNotificationCount,
    'muting an actor suppresses its incoming notifications');

  const ownerTranscriptWhileActorMuted = await fetch(
    baseUrl + '/api/v1/social/direct/' + conversationId + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(ownerTranscriptWhileActorMuted.status, 200);
  assert.ok((await ownerTranscriptWhileActorMuted.json()).data.some(item =>
    item.id === 'owner-participant-muted-actor-message'),
  'muting suppresses notifications without hiding the direct message');

  const actorUnmute = await fetch(
    baseUrl + '/api/v1/social/mutes/actors/user/' + alice.user.id,
    { method: 'DELETE', headers: ownerHeaders },
  );
  assert.equal(actorUnmute.status, 200);
  assert.equal((await actorUnmute.json()).data.unmuted, true);

  const unmutedMessage = await sendAliceMessage(
    'owner-participant-unmuted-actor-message',
    'Notifications resume after actor unmute.',
  );
  assert.equal(unmutedMessage.status, 201);
  const afterActorUnmute = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal((await afterActorUnmute.json()).data.total, startingNotificationCount + 1);

  const conversationMute = await fetch(
    baseUrl + '/api/v1/social/mutes/conversations/' + conversationId,
    { method: 'PUT', headers: ownerHeaders },
  );
  assert.equal(conversationMute.status, 200);
  assert.equal((await conversationMute.json()).data.muted, true);

  const conversationMuteList = await fetch(baseUrl + '/api/v1/social/mutes', {
    headers: ownerHeaders,
  });
  assert.equal(conversationMuteList.status, 200);
  assert.ok((await conversationMuteList.json()).data.some(item =>
    item.target_type === 'conversation' &&
    item.target_id === conversationId));

  const storedConversationMute = server.storage.getDatabase().prepare(
    "SELECT actor_kind, actor_id FROM house_social_mutes WHERE target_type = 'conversation' AND target_id = ?",
  ).get(conversationId);
  assert.deepEqual({ ...storedConversationMute }, { actor_kind: 'user', actor_id: 'house-owner' },
    'the owner credential stores conversation mutes under its linked human participant');

  const conversationMutedMessage = await sendAliceMessage(
    'owner-participant-muted-conversation-message',
    'Visible while the conversation is muted.',
  );
  assert.equal(conversationMutedMessage.status, 201);
  const afterConversationMutedMessage = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal((await afterConversationMutedMessage.json()).data.total, startingNotificationCount + 1,
    'muting a conversation suppresses its incoming notifications');

  const transcriptWhileConversationMuted = await fetch(
    baseUrl + '/api/v1/social/direct/' + conversationId + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(transcriptWhileConversationMuted.status, 200);
  const visibleMessages = (await transcriptWhileConversationMuted.json()).data;
  assert.ok(visibleMessages.some(item => item.id === 'owner-participant-muted-conversation-message'),
    'conversation mute does not hide messages from the transcript');

  const conversationUnmute = await fetch(
    baseUrl + '/api/v1/social/mutes/conversations/' + conversationId,
    { method: 'DELETE', headers: ownerHeaders },
  );
  assert.equal(conversationUnmute.status, 200);
  assert.equal((await conversationUnmute.json()).data.unmuted, true);

  const unmutedConversationMessage = await sendAliceMessage(
    'owner-participant-unmuted-conversation-message',
    'Notifications resume after conversation unmute.',
  );
  assert.equal(unmutedConversationMessage.status, 201);
  const afterConversationUnmute = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal((await afterConversationUnmute.json()).data.total, startingNotificationCount + 2);

  const finalMuteList = await fetch(baseUrl + '/api/v1/social/mutes', {
    headers: ownerHeaders,
  });
  assert.equal(finalMuteList.status, 200);
  assert.deepEqual((await finalMuteList.json()).data, [],
    'both mute controls are removed from the linked human participant account');
});


test('owner API key manages Social message preferences and private notifications as the linked human', async t => {
  const { server, baseUrl, headers: ownerHeaders } = await startIsolatedServer(t);
  const alice = createUser(server, 'owner-participant-notification-alice');
  const bob = createUser(server, 'owner-participant-notification-bob');
  const outsider = createUser(server, 'owner-participant-notification-outsider');
  const aliceHeaders = { 'X-API-Key': alice.key, 'Content-Type': 'application/json' };
  const bobHeaders = { 'X-API-Key': bob.key, 'Content-Type': 'application/json' };
  const outsiderHeaders = { 'X-API-Key': outsider.key, 'Content-Type': 'application/json' };

  const defaultPreferences = await fetch(baseUrl + '/api/v1/social/message-preferences', {
    headers: ownerHeaders,
  });
  assert.equal(defaultPreferences.status, 200);
  assert.deepEqual((await defaultPreferences.json()).data, {
    actor_kind: 'user',
    actor_id: 'house-owner',
    message_request_policy: 'closed',
    created_at: null,
    updated_at: null,
  }, 'owner message preferences are exposed through the linked human identity');

  const deniedWhileClosed = await fetch(baseUrl + '/api/v1/social/message-requests', {
    method: 'POST',
    headers: aliceHeaders,
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: 'house-owner',
      message: 'This request must respect the owner participant default.',
    }),
  });
  assert.equal(deniedWhileClosed.status, 400);
  assert.match((await deniedWhileClosed.json()).error, /not available/i);

  const openedPreferences = await fetch(baseUrl + '/api/v1/social/message-preferences', {
    method: 'PATCH',
    headers: ownerHeaders,
    body: JSON.stringify({ message_request_policy: 'open' }),
  });
  assert.equal(openedPreferences.status, 200);
  const opened = (await openedPreferences.json()).data;
  assert.equal(opened.actor_kind, 'user');
  assert.equal(opened.actor_id, 'house-owner');
  assert.equal(opened.message_request_policy, 'open');

  const confirmedPreferences = await fetch(baseUrl + '/api/v1/social/message-preferences', {
    headers: ownerHeaders,
  });
  assert.equal(confirmedPreferences.status, 200);
  assert.equal((await confirmedPreferences.json()).data.message_request_policy, 'open');

  const sendMessageRequest = async (headers, message) => fetch(
    baseUrl + '/api/v1/social/message-requests',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        other_actor_kind: 'user',
        other_actor_id: 'house-owner',
        message,
      }),
    },
  );

  const aliceRequestResponse = await sendMessageRequest(
    aliceHeaders, 'PRIVATE_ALICE_MESSAGE_REQUEST_BODY',
  );
  assert.equal(aliceRequestResponse.status, 201);
  const aliceRequest = (await aliceRequestResponse.json()).data.request;
  assert.equal(aliceRequest.requester_id, alice.user.id);
  assert.equal(aliceRequest.recipient_id, 'house-owner');

  const bobRequestResponse = await sendMessageRequest(
    bobHeaders, 'PRIVATE_BOB_MESSAGE_REQUEST_BODY',
  );
  assert.equal(bobRequestResponse.status, 201);
  const bobRequest = (await bobRequestResponse.json()).data.request;
  assert.equal(bobRequest.requester_id, bob.user.id);
  assert.equal(bobRequest.recipient_id, 'house-owner');

  const ownerNotificationsResponse = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal(ownerNotificationsResponse.status, 200);
  const ownerNotifications = (await ownerNotificationsResponse.json()).data;
  assert.equal(ownerNotifications.total, 2);
  assert.equal(ownerNotifications.unread_count, 2);
  const aliceNotification = ownerNotifications.notifications.find(item =>
    item.request_id === aliceRequest.id);
  const bobNotification = ownerNotifications.notifications.find(item =>
    item.request_id === bobRequest.id);
  assert.ok(aliceNotification);
  assert.ok(bobNotification);
  assert.equal(aliceNotification.actor.kind, 'user');
  assert.equal(aliceNotification.actor.id, alice.user.id);
  assert.equal(aliceNotification.is_read, false);
  assert.equal(aliceNotification.type, 'message_request_received');
  assert.doesNotMatch(JSON.stringify(ownerNotifications), /PRIVATE_(ALICE|BOB)_MESSAGE_REQUEST_BODY/,
    'notification summaries do not disclose private request message bodies');

  const storedNotification = server.storage.getDatabase().prepare(
    'SELECT recipient_user_id FROM house_social_notifications WHERE id = ?',
  ).get(aliceNotification.id);
  assert.equal(storedNotification.recipient_user_id, 'house-owner',
    'the notification is persisted for the linked human account, not the owner administrator');

  const outsiderNotifications = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: outsiderHeaders,
  });
  assert.equal(outsiderNotifications.status, 200);
  assert.equal((await outsiderNotifications.json()).data.total, 0,
    'another human cannot discover the owner participant notifications');

  const outsiderRead = await fetch(
    baseUrl + '/api/v1/social/notifications/' + aliceNotification.id + '/read',
    { method: 'POST', headers: outsiderHeaders },
  );
  assert.equal(outsiderRead.status, 200);
  assert.deepEqual((await outsiderRead.json()).data, { updated: false, read: false },
    'another human cannot mark the owner participant notification read or learn its state');

  const ownerReadOne = await fetch(
    baseUrl + '/api/v1/social/notifications/' + aliceNotification.id + '/read',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(ownerReadOne.status, 200);
  assert.deepEqual((await ownerReadOne.json()).data, { updated: true, read: true });

  const ownerReadOneAgain = await fetch(
    baseUrl + '/api/v1/social/notifications/' + aliceNotification.id + '/read',
    { method: 'POST', headers: ownerHeaders },
  );
  assert.equal(ownerReadOneAgain.status, 200);
  assert.deepEqual((await ownerReadOneAgain.json()).data, { updated: false, read: true },
    'marking an already-read notification is idempotent');

  const beforeReadAll = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal((await beforeReadAll.json()).data.unread_count, 1);

  const readAll = await fetch(baseUrl + '/api/v1/social/notifications/read-all', {
    method: 'POST',
    headers: ownerHeaders,
  });
  assert.equal(readAll.status, 200);
  assert.deepEqual((await readAll.json()).data, { updated_count: 1 });

  const afterReadAll = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: ownerHeaders,
  });
  assert.equal(afterReadAll.status, 200);
  const finalNotifications = (await afterReadAll.json()).data;
  assert.equal(finalNotifications.unread_count, 0);
  assert.ok(finalNotifications.notifications.every(item => item.is_read),
    'read-all marks only the linked human participant notification inbox as read');

  const closedPreferences = await fetch(baseUrl + '/api/v1/social/message-preferences', {
    method: 'PATCH',
    headers: ownerHeaders,
    body: JSON.stringify({ message_request_policy: 'closed' }),
  });
  assert.equal(closedPreferences.status, 200);
  assert.equal((await closedPreferences.json()).data.actor_id, 'house-owner');

  const deniedAfterClose = await sendMessageRequest(
    outsiderHeaders, 'This request must be denied after the owner closes requests.',
  );
  assert.equal(deniedAfterClose.status, 400);
  assert.match((await deniedAfterClose.json()).error, /not available/i);
});
