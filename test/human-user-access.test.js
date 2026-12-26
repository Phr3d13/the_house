import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createUserPrincipal, authorize } from '../src/security/authorization.js';
import { UserSessionStore } from '../src/security/user-session-store.js';

async function createStorage(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-human-user-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return storage;
}

function createResident(storage, id, name) {
  return storage.createResident({
    id, name, system_prompt: 'You are a test resident.',
    state: { status: 'active' },
  });
}

function createUser(storage, loginName, displayName) {
  const user = storage.createHouseUser({ login_name: loginName, display_name: displayName });
  const credential = createUserApiKey();
  const key = storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Test key',
  });
  return { user, credential, key };
}

test('human users receive independent hashed keys and revocable sessions', async t => {
  const storage = await createStorage(t);
  const { user, credential, key } = createUser(storage, 'alex', 'Alex');

  assert.equal(storage.authenticateHouseUserApiKey(credential.key).id, user.id);
  assert.equal(storage.listHouseUserApiKeys(user.id)[0].key_hash, undefined,
    'the account UI must never receive credential verifiers');
  assert.equal(storage.revokeHouseUserApiKey(user.id, key.id), true);
  assert.equal(storage.authenticateHouseUserApiKey(credential.key), null);

  const sessions = new UserSessionStore({ now: () => 1000, createToken: () => 'user-session-token' });
  sessions.create(user.id);
  assert.equal(sessions.get('user-session-token').userId, user.id);
  assert.equal(sessions.revokeUser(user.id), 1);
  assert.equal(sessions.get('user-session-token'), null);
});

test('human user resident grants are opt-in and revoked grants close existing conversation access', async t => {
  const storage = await createStorage(t);
  const residentA = createResident(storage, 'resident-a', 'Resident A');
  const residentB = createResident(storage, 'resident-b', 'Resident B');
  const { user } = createUser(storage, 'alex', 'Alex');

  assert.deepEqual(storage.listResidentsForHouseUser(user.id), []);
  assert.equal(storage.isHouseUserGrantedResident(user.id, residentA.id), false);

  storage.grantHouseUserResidentAccess(user.id, residentA.id);
  assert.deepEqual(storage.listResidentsForHouseUser(user.id).map(row => row.id), [residentA.id]);

  const conversation = storage.createConversation({
    id: 'private-thread',
    resident_id: residentA.id,
    summary: 'Private thread',
    created_by_user_id: user.id,
  });
  assert.equal(storage.isHouseUserAuthorizedForConversation(user.id, conversation.id), true);
  assert.equal(storage.listConversationsForHouseUser(user.id)[0].id, conversation.id);

  storage.revokeHouseUserResidentAccess(user.id, residentA.id);
  assert.equal(storage.isHouseUserAuthorizedForConversation(user.id, conversation.id), false);
  assert.deepEqual(storage.listConversationsForHouseUser(user.id), []);

  // A separate resident grant does not silently grant access to other residents.
  storage.grantHouseUserResidentAccess(user.id, residentB.id);
  assert.equal(storage.isHouseUserGrantedResident(user.id, residentA.id), false);
  assert.equal(storage.isHouseUserGrantedResident(user.id, residentB.id), true);
});

test('group threads persist resident members and require invited humans to accept', async t => {
  const storage = await createStorage(t);
  const residentA = createResident(storage, 'resident-a', 'Resident A');
  const residentB = createResident(storage, 'resident-b', 'Resident B');
  const { user: creator } = createUser(storage, 'alex', 'Alex');
  const { user: invitee } = createUser(storage, 'sam', 'Sam');
  for (const resident of [residentA, residentB]) {
    storage.grantHouseUserResidentAccess(creator.id, resident.id);
    storage.grantHouseUserResidentAccess(invitee.id, resident.id);
  }

  const conversation = storage.createConversation({
    id: 'group-thread',
    resident_id: residentA.id,
    participant_resident_ids: [residentB.id],
    participant_user_ids: [invitee.id],
    created_by_user_id: creator.id,
    summary: 'Household planning',
  });

  assert.equal(storage.isConversationParticipant(conversation.id, 'resident', residentA.id), true);
  assert.equal(storage.isConversationParticipant(conversation.id, 'resident', residentB.id), true);
  assert.equal(storage.isHouseUserAuthorizedForConversation(creator.id, conversation.id), true);
  assert.equal(storage.isHouseUserAuthorizedForConversation(invitee.id, conversation.id), false);
  assert.deepEqual(storage.listConversationsForHouseUser(invitee.id), []);
  assert.equal(storage.listPendingConversationInvitations(invitee.id)[0].conversation_id, conversation.id);

  assert.equal(storage.acceptConversationInvitation(conversation.id, invitee.id).length, 4);
  assert.equal(storage.isHouseUserAuthorizedForConversation(invitee.id, conversation.id), true);
  assert.equal(storage.listConversationsForHouseUser(invitee.id)[0].id, conversation.id);
});

test('user conversation API rejects resident IDs outside the current grant set', async t => {
  const storage = await createStorage(t);
  const residentA = createResident(storage, 'resident-a', 'Resident A');
  const residentB = createResident(storage, 'resident-b', 'Resident B');
  const { user } = createUser(storage, 'alex', 'Alex');
  storage.grantHouseUserResidentAccess(user.id, residentA.id);

  const api = new HouseAPI(storage);
  const rejected = api.createUserConversation(user.id, {
    resident_id: residentA.id,
    resident_ids: [residentB.id],
    summary: 'Should not be created',
  });
  assert.equal(rejected.success, false);
  assert.match(rejected.error, /access/);

  const accepted = api.createUserConversation(user.id, {
    resident_id: residentA.id,
    summary: 'Private thread',
  });
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.created_by_user_id, undefined);
  assert.equal(storage.isHouseUserAuthorizedForConversation(user.id, accepted.data.id), true);
});

test('human users can invite another granted user to an existing chat conversation', async t => {
  const storage = await createStorage(t);
  const resident = createResident(storage, 'resident-invite', 'Resident Invite');
  const { user: inviter } = createUser(storage, 'inviter', 'Inviter');
  const { user: invitee } = createUser(storage, 'invitee', 'Invitee');
  storage.grantHouseUserResidentAccess(inviter.id, resident.id);
  storage.grantHouseUserResidentAccess(invitee.id, resident.id);

  const api = new HouseAPI(storage);
  const created = api.createUserConversation(inviter.id, {
    resident_id: resident.id,
    summary: 'Invitation regression test',
  });
  assert.equal(created.success, true, created.error);

  const invitation = api.inviteUserToConversation(inviter.id, created.data.id, invitee.id);
  assert.equal(invitation.success, true, invitation.error);
  assert.equal(invitation.data.invited, true);
  assert.equal(
    storage.listPendingConversationInvitations(invitee.id)[0]?.conversation_id,
    created.data.id,
  );

  const internalConversation = storage.createConversation({
    id: 'internal-autonomy-thread',
    resident_id: resident.id,
    kind: 'autonomy',
    summary: 'Internal work',
  });
  const rejected = api.inviteUserToConversation(inviter.id, internalConversation.id, invitee.id);
  assert.equal(rejected.success, false, 'internal autonomy conversations must not be inviteable');
});

test('user principals cannot administer House resources', () => {
  const user = createUserPrincipal('user-a');
  assert.equal(authorize(user, 'resident:read', { hasResidentGrant: true }).allowed, true);
  assert.equal(authorize(user, 'conversation:write', { isMember: true }).allowed, true);
  assert.equal(authorize(user, 'house:admin').allowed, false);
  assert.equal(authorize(user, 'resident:write', { hasResidentGrant: true }).allowed, false);
});

test('human timezone preference persists per account and is returned by authentication', async t => {
  const storage = await createStorage(t);
  const { user, credential } = createUser(storage, 'time-user', 'Time User');
  assert.equal(user.time_zone, null);
  assert.equal(user.time_zone_mode, 'auto');

  const automatic = storage.setHouseUserTimeZone(user.id, 'Europe/London', 'auto');
  assert.equal(automatic.time_zone, 'Europe/London');
  assert.equal(automatic.time_zone_mode, 'auto');

  const manual = storage.setHouseUserTimeZone(user.id, 'America/Los_Angeles', 'manual');
  assert.equal(manual.time_zone, 'America/Los_Angeles');
  assert.equal(manual.time_zone_mode, 'manual');
  assert.equal(storage.authenticateHouseUserApiKey(credential.key).time_zone, 'America/Los_Angeles');

  assert.throws(() => storage.setHouseUserTimeZone(user.id, 'Not/A_Real_Zone', 'manual'), /valid IANA/);
  assert.throws(() => storage.setHouseUserTimeZone(user.id, '', 'manual'), /valid IANA/);
  assert.throws(() => storage.setHouseUserTimeZone(user.id, 'UTC', 'server'), /mode must be auto or manual/);
  assert.equal(storage.getHouseUser(user.id).time_zone, 'America/Los_Angeles',
    'invalid updates must not disturb the saved preference');
});

test('the owner has one linked human participant identity but no second user login or resident-home grants', async t => {
  const storage = await createStorage(t);
  const ownerParticipant = storage.getHouseUser('house-owner');
  assert.ok(ownerParticipant);
  assert.equal(ownerParticipant.id, 'house-owner');
  assert.equal(ownerParticipant.display_name, 'House Owner');
  assert.equal(ownerParticipant.status, 'active');
  assert.equal(ownerParticipant.is_owner_participant, true);

  assert.equal(storage.listHouseUsers().some(user => user.id === 'house-owner'), false,
    'the linked participant must not appear as a separately managed user account');
  const actors = storage.listHouseParticipantUsers();
  const ownerActor = actors.find(user => user.id === 'house-owner');
  assert.ok(ownerActor, 'the participant directory must include the owner');
  assert.equal(ownerActor.login_name, null, 'the reserved internal login sentinel must never be exposed');
  assert.equal(ownerActor.is_owner_participant, true);

  const resident = createResident(storage, 'resident-owner-grant-check', 'Resident');
  const credential = createUserApiKey();
  assert.throws(() => storage.createHouseUserApiKey({
    user_id: 'house-owner',
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
  }), /cannot have a separate user API key/i);
  assert.equal(storage.authenticateHouseUserApiKey(credential.key), null);
  assert.deepEqual(storage.listHouseUserApiKeys('house-owner'), []);

  assert.throws(() => storage.setHouseUserStatus('house-owner', 'disabled'), /cannot be disabled/i);
  assert.throws(() => storage.grantHouseUserResidentAccess('house-owner', resident.id),
    /cannot receive resident-home access grants/i);
  assert.equal(storage.isHouseUserGrantedResident('house-owner', resident.id), false);
  assert.deepEqual(storage.listHouseUserResidentAccess('house-owner'), []);
  assert.deepEqual(storage.listResidentsForHouseUser('house-owner'), []);

  // Database guards preserve the boundary even if an older code path or a
  // direct storage caller bypasses the current service-level checks.
  assert.throws(() => storage.db.prepare(`
    INSERT INTO house_user_api_keys (id, user_id, label, key_hash, key_prefix)
    VALUES ('owner-key-test', 'house-owner', 'Not allowed', :hash, :prefix)
  `).run({ ':hash': credential.key_hash, ':prefix': credential.key_prefix }),
  /owner participant cannot have a user API key/i);
  assert.throws(() => storage.db.prepare(`
    INSERT INTO house_user_resident_access (user_id, resident_id, granted_by)
    VALUES ('house-owner', :resident_id, 'owner')
  `).run({ ':resident_id': resident.id }),
  /owner participant cannot receive resident-home grants/i);
  assert.throws(() => storage.db.prepare(
    "UPDATE house_users SET status = 'disabled' WHERE id = 'house-owner'",
  ).run(), /linked owner participant identity is protected/i);
});
