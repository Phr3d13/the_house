import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseSocialService } from '../src/social/social-service.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

async function createFixture(t, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'house-social-'));
  const databasePath = path.join(directory, 'house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const social = new HouseSocialService(storage, options);
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const createUser = (id, loginName = id, displayName = id) =>
    storage.createHouseUser({ id, login_name: loginName, display_name: displayName });
  const createResident = (id, name = id) =>
    storage.createResident({
      id, name, system_prompt: `Private prompt for ${name}`,
      state: { configuration: { model: 'ollama/qwen3:4b' } },
    });

  return { directory, databasePath, storage, social, createUser, createResident };
}

function connect(social, requester, recipient) {
  const sent = social.sendContactRequest(requester, recipient, 'Let us connect.');
  assert.equal(sent.created, true);
  return social.respondToContactRequest(recipient, sent.request.id, 'accept');
}

test('social migration creates a stable House identity and preserves legacy relationship storage', async t => {
  const fixture = await createFixture(t);
  const { storage, social, createResident } = fixture;
  const residentA = createResident('resident-a', 'Resident A');
  const residentB = createResident('resident-b', 'Resident B');

  const version = storage.db.prepare(
    "SELECT version FROM schema_version WHERE version = '1.36.0'"
  ).get();
  assert.ok(version, 'schema 1.36.0 should be recorded');
  const firstIdentity = social.getInstance();
  assert.match(firstIdentity.instance_uuid, /^[0-9a-f-]{36}$/i);

  const legacy = storage.createRelationship({
    resident_id: residentA.id,
    other_resident_id: residentB.id,
    relationship_type: 'legacy acquaintance',
    context: { retained: true },
  });
  assert.equal(legacy.status, 'active');

  await storage.close();
  const reopened = new DatabaseStorage(fixture.databasePath);
  await reopened.initialize();
  const reopenedSocial = new HouseSocialService(reopened);
  assert.equal(reopenedSocial.getInstance().instance_uuid, firstIdentity.instance_uuid);
  assert.deepEqual(reopened.listRelationships(residentA.id).map(row => ({
    id: row.id, relationship_type: row.relationship_type, context: row.context,
  })), [{
    id: legacy.id, relationship_type: 'legacy acquaintance', context: { retained: true },
  }]);
  await reopened.close();
});

test('profiles are private by default and discovery shows only opted-in local profiles', async t => {
  const { storage, social, createUser, createResident } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const resident = createResident('resident-jarvis', 'Jarvis');

  assert.deepEqual(
    (({ visibility, discoverable }) => ({ visibility, discoverable }))(social.getOwnProfile({
      kind: 'resident', id: resident.id,
    })),
    { visibility: 'private', discoverable: false },
  );
  assert.deepEqual(social.discover({ kind: 'user', id: alice.id }).data, []);

  const profile = social.updateOwnProfile({ kind: 'resident', id: resident.id }, {
    handle: 'Jarvis_II',
    bio: 'A local House resident.',
    visibility: 'local',
    discoverable: true,
  });
  assert.equal(profile.handle, 'jarvis_ii');
  assert.equal(profile.visibility, 'local');
  assert.equal(profile.discoverable, true);

  const results = social.discover({ kind: 'user', id: alice.id }, { query: 'jarvis' });
  assert.equal(results.total, 1);
  assert.deepEqual(results.data[0], {
    actor_kind: 'resident',
    actor_id: resident.id,
    display_name: 'Jarvis',
    handle: 'jarvis_ii',
    bio: 'A local House resident.',
  });

  assert.throws(() => social.updateOwnProfile({ kind: 'user', id: alice.id }, {
    handle: 'JARVIS_II',
  }), /UNIQUE constraint failed/i);
  assert.throws(() => social.updateOwnProfile({ kind: 'user', id: alice.id }, {
    visibility: 'private', discoverable: true,
  }), /private profile cannot be discoverable/i);

  const hidden = createUser('user-hidden', 'hidden', 'Hidden');
  social.updateOwnProfile({ kind: 'user', id: hidden.id }, {
    handle: 'hidden',
    visibility: 'local',
    discoverable: false,
  });
  assert.equal(social.discover({ kind: 'user', id: alice.id }).total, 1);
});

test('contact requests require recipient policy and only the recipient can accept or decline', async t => {
  const { storage, social, createUser, createResident } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const resident = createResident('resident-jarvis', 'Jarvis');

  assert.equal(social.getContactPreferences({ kind: 'resident', id: resident.id }).request_policy, 'closed');
  assert.throws(() => social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'resident', id: resident.id }, 'Hello',
  ), /not available/i);

  const { RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT } =
    await import('../src/security/resident-capabilities.js');
  assert.ok(RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes('house_social_contacts'));
  // The resident's home owner must explicitly grant this capability before
  // the resident can opt into incoming social contact requests.
  const capabilityStorage = social.storage;
  capabilityStorage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', true);
  social.updateContactPreferences({ kind: 'resident', id: resident.id }, { request_policy: 'open' });
  capabilityStorage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', false);
  assert.throws(() => social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'resident', id: resident.id }, 'Hello',
  ), /not available/i);
  capabilityStorage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', true);
  const sent = social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'resident', id: resident.id }, 'Would you like to connect?',
  );
  assert.equal(sent.created, true);
  assert.equal(sent.request.status, 'pending');
  assert.equal(sent.request.message, 'Would you like to connect?');

  const incoming = social.listContactRequests(
    { kind: 'resident', id: resident.id }, { direction: 'incoming' },
  );
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].message, 'Would you like to connect?');
  assert.throws(() => social.respondToContactRequest(
    { kind: 'user', id: alice.id }, sent.request.id, 'accept',
  ), /Pending contact request not found/);

  const accepted = social.respondToContactRequest(
    { kind: 'resident', id: resident.id }, sent.request.id, 'accept',
  );
  assert.equal(accepted.decision, 'accept');
  assert.ok(accepted.relationship.id);
  assert.equal(social.listContacts({ kind: 'user', id: alice.id })[0].actor_id, resident.id);
  assert.equal(social.listContacts({ kind: 'resident', id: resident.id })[0].actor_id, alice.id);
  assert.equal(storage.isHouseUserGrantedResident(alice.id, resident.id), false,
    'social contact acceptance must not create resident-home access');
  assert.equal(social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'resident', id: resident.id },
  ).reason, 'already_connected');

  const removed = social.removeContact(
    { kind: 'user', id: alice.id }, { kind: 'resident', id: resident.id },
  );
  assert.equal(removed.removed, true);
  assert.deepEqual(social.listContacts({ kind: 'resident', id: resident.id }), []);
  assert.deepEqual(social.listRelationships(resident.id), []);
});

test('decline and withdrawal are distinct durable outcomes', async t => {
  const { social, createUser } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const bob = createUser('user-bob', 'bob', 'Bob');
  social.updateContactPreferences({ kind: 'user', id: bob.id }, { request_policy: 'open' });

  const first = social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'First request',
  );
  assert.equal(social.respondToContactRequest(
    { kind: 'user', id: bob.id }, first.request.id, 'decline',
  ).decision, 'decline');
  assert.equal(social.listContactRequests({ kind: 'user', id: alice.id }, {
    direction: 'outgoing', status: 'declined',
  })[0].status, 'declined');

  const second = social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'Second request',
  );
  assert.equal(social.withdrawContactRequest(
    { kind: 'user', id: alice.id }, second.request.id,
  ).decision, 'withdrawn');
  assert.equal(social.listContactRequests({ kind: 'user', id: alice.id }, {
    direction: 'outgoing', status: 'withdrawn',
  })[0].status, 'withdrawn');
  assert.throws(() => social.withdrawContactRequest(
    { kind: 'user', id: bob.id }, second.request.id,
  ), /Pending contact request not found/);
});

test('blocking cancels pending requests, ends contacts, and unblocking never restores them', async t => {
  const { social, createUser } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const bob = createUser('user-bob', 'bob', 'Bob');
  social.updateContactPreferences({ kind: 'user', id: bob.id }, { request_policy: 'open' });

  const first = social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id },
  );
  social.respondToContactRequest({ kind: 'user', id: bob.id }, first.request.id, 'accept');
  const second = social.sendContactRequest(
    { kind: 'user', id: bob.id }, { kind: 'user', id: alice.id },
  );
  assert.equal(second.reason, 'already_connected');

  const blocked = social.blockActor(
    { kind: 'user', id: bob.id }, { kind: 'user', id: alice.id },
  );
  assert.equal(blocked.blocked, true);
  assert.equal(social.listContacts({ kind: 'user', id: alice.id }).length, 0);
  assert.throws(() => social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id },
  ), /not available/i);
  assert.equal(social.unblockActor(
    { kind: 'user', id: bob.id }, { kind: 'user', id: alice.id },
  ).unblocked, true);
  assert.equal(social.listContacts({ kind: 'user', id: alice.id }).length, 0);
  assert.equal(social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id },
  ).created, true);
});

test('blocking cancels an outstanding request with blocked provenance', async t => {
  const { social, createUser } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const bob = createUser('user-bob', 'bob', 'Bob');
  social.updateContactPreferences({ kind: 'user', id: bob.id }, { request_policy: 'open' });
  const sent = social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id },
  );

  assert.equal(social.blockActor(
    { kind: 'user', id: bob.id }, { kind: 'user', id: alice.id },
  ).cancelled_pending_requests, 1);
  assert.equal(social.listContactRequests({ kind: 'user', id: alice.id }, {
    direction: 'outgoing', status: 'blocked',
  })[0].id, sent.request.id);
});

test('contacts_only accepts requests from a contact of an accepted contact', async t => {
  const { social, createUser } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const bob = createUser('user-bob', 'bob', 'Bob');
  const carol = createUser('user-carol', 'carol', 'Carol');

  social.updateContactPreferences({ kind: 'user', id: bob.id }, { request_policy: 'open' });
  social.updateContactPreferences({ kind: 'user', id: alice.id }, { request_policy: 'open' });
  social.updateContactPreferences({ kind: 'user', id: carol.id }, { request_policy: 'contacts_only' });
  connect(social, { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id });
  connect(social, { kind: 'user', id: carol.id }, { kind: 'user', id: alice.id });

  const request = social.sendContactRequest(
    { kind: 'user', id: bob.id }, { kind: 'user', id: carol.id },
  );
  assert.equal(request.created, true);
  const unrelated = createUser('user-dave', 'dave', 'Dave');
  assert.throws(() => social.sendContactRequest(
    { kind: 'user', id: unrelated.id }, { kind: 'user', id: carol.id },
  ), /not available/i);
});

test('resident social capabilities are opt-in and remain bound to the resident principal', async t => {
  const { storage, social, createResident, createUser } = await createFixture(t);
  const resident = createResident('resident-jarvis', 'Jarvis');
  const user = createUser('user-alice', 'alice', 'Alice');
  const executor = new ToolExecutor({ storage, socialService: social });
  const principal = createResidentPrincipal(resident.id);

  assert.equal(storage.isResidentCapabilityEnabled(resident.id, 'house_social_profile'), false);
  assert.deepEqual(executor.getNativeToolDefinitions(resident.id, ['house_social_profile']), []);
  const disabled = await executor.executeResidentCapability(
    resident.id, 'house_social_profile', { action: 'get' }, principal,
  );
  assert.equal(disabled.success, false);
  assert.equal(disabled.not_executed, true);

  storage.setResidentCapabilityEnabled(resident.id, 'house_social_profile', true);
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', true);
  const updated = await executor.executeResidentCapability(
    resident.id,
    'house_social_profile',
    { action: 'update', handle: 'jarvis', bio: 'House resident', visibility: 'local', discoverable: true },
    principal,
  );
  assert.equal(updated.success, true);
  assert.equal(updated.data.handle, 'jarvis');

  const preferences = await executor.executeResidentCapability(
    resident.id,
    'house_social_contacts',
    { action: 'set_preferences', request_policy: 'open' },
    principal,
  );
  assert.equal(preferences.success, true);
  assert.equal(preferences.data.request_policy, 'open');

  const definitions = executor.getNativeToolDefinitions(resident.id, [
    'house_social_profile', 'house_social_contacts',
  ]);
  assert.deepEqual(definitions.map(item => item.function.name), [
    'house_social_profile', 'house_social_contacts',
  ]);

  await assert.rejects(executor.executeResidentCapability(
    resident.id,
    'house_social_profile',
    { action: 'get' },
    createResidentPrincipal('different-resident'),
  ), /trusted principal bound to this House resident/i);
  assert.equal(storage.isHouseUserGrantedResident(user.id, resident.id), false);
});

test('House Social audit is durable, bounded, and does not copy private message text', async t => {
  const { social, createUser } = await createFixture(t);
  const alice = createUser('user-alice', 'alice', 'Alice');
  const bob = createUser('user-bob', 'bob', 'Bob');
  social.updateContactPreferences({ kind: 'user', id: bob.id }, { request_policy: 'open' });
  social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'PRIVATE REQUEST MESSAGE',
  );

  const events = social.listAuditEvents();
  assert.ok(events.some(event => event.action === 'contact_request_sent'));
  assert.ok(events.some(event => event.action === 'contact_preferences_updated'));
  assert.equal(JSON.stringify(events).includes('PRIVATE REQUEST MESSAGE'), false);
  assert.ok(events.every(item => item.actor_id && item.action));
  assert.throws(() => social.listAuditEvents({ limit: 501 }), /pagination/i);
});


test('outgoing contact requests are rate-limited per actor across recipients', async t => {
  const { social, createUser } = await createFixture(t, { maxRequestsPerHour: 1 });
  const alice = createUser('user-alice', 'alice', 'Alice');
  const bob = createUser('user-bob', 'bob', 'Bob');
  const carol = createUser('user-carol', 'carol', 'Carol');
  social.updateContactPreferences({ kind: 'user', id: bob.id }, { request_policy: 'open' });
  social.updateContactPreferences({ kind: 'user', id: carol.id }, { request_policy: 'open' });

  assert.equal(social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: bob.id },
  ).created, true);
  assert.throws(() => social.sendContactRequest(
    { kind: 'user', id: alice.id }, { kind: 'user', id: carol.id },
  ), /rate limit/i);
});
