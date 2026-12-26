import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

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
