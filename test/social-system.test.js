import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseEventBus } from '../src/events/house-event-bus.js';
import { HouseSocialService } from '../src/social/social-service.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { HouseAPI } from '../src/api/v1.js';
import { buildHouseResidentContext } from '../src/context/resident-context.js';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';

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
    "SELECT version FROM schema_version WHERE version = '1.40.0'"
  ).get();
  assert.ok(version, 'schema 1.40.0 should be recorded');
  const journalColumns = new Map(storage.db.prepare('PRAGMA table_info(house_runtime_events)').all()
    .map(column => [column.name, column]));
  assert.equal(journalColumns.get('resident_id').notnull, 0,
    'domain events do not need a fabricated resident identity');
  assert.ok(journalColumns.has('event_scope'));
  assert.ok(journalColumns.has('conversation_id'));
  const contactRequestColumns = new Set(storage.db.prepare('PRAGMA table_info(house_social_contact_requests)').all()
    .map(column => column.name));
  const messageRequestColumns = new Set(storage.db.prepare('PRAGMA table_info(house_social_message_requests)').all()
    .map(column => column.name));
  assert.ok(contactRequestColumns.has('expires_at'));
  assert.ok(messageRequestColumns.has('expires_at'));
  assert.ok(storage.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'house_social_mutes'").get());
  const notificationColumns = new Set(storage.db.prepare('PRAGMA table_info(house_social_notifications)').all()
    .map(column => column.name));
  for (const column of ['recipient_user_id', 'event_id', 'notification_type', 'actor_kind',
    'actor_id', 'actor_display_name', 'request_id', 'conversation_id', 'created_at', 'read_at']) {
    assert.ok(notificationColumns.has(column), 'notification storage includes ' + column);
  }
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

test('Social request mutations write durable, replayable events without exposing request text', async t => {
  const { storage, createUser } = await createFixture(t);
  const eventBus = new HouseEventBus({ storage });
  const social = new HouseSocialService(storage, { eventBus });
  const sender = createUser('social-event-sender');
  const recipient = createUser('social-event-recipient');
  social.updateMessagePreferences({ kind: 'user', id: recipient.id }, { message_request_policy: 'open' });
  const live = [];
  eventBus.subscribe(event => live.push(event));

  const created = social.sendMessageRequest(
    { kind: 'user', id: sender.id },
    { kind: 'user', id: recipient.id },
    'PRIVATE_REQUEST_BODY_MUST_NOT_ENTER_THE_EVENT',
  );
  assert.equal(created.created, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.length, 1);
  assert.equal(live[0].type, 'social.message_request.created');
  assert.equal(live[0].turn_id, null);
  assert.equal(live[0].resident_id, null);
  assert.equal(live[0].data.request_id, created.request.id);
  assert.equal(JSON.stringify(live[0]).includes('PRIVATE_REQUEST_BODY'), false);

  const journal = storage.listHouseRuntimeEventsAfter(0);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].scope, 'social');
  assert.equal(journal[0].stream_cursor, 1);
  assert.equal(JSON.stringify(journal[0]).includes('PRIVATE_REQUEST_BODY'), false);

  const accepted = social.respondToMessageRequest(
    { kind: 'user', id: recipient.id },
    created.request.id,
    'accept',
  );
  assert.equal(accepted.decision, 'accept');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(live.map(event => event.type), [
    'social.message_request.created',
    'social.message_request.accepted',
  ]);
  assert.equal(live[1].conversation_id, accepted.conversation_id);
  const socialEvents = storage.listHouseRuntimeEventsAfter(0)
    .filter(event => event.scope === 'social');
  assert.deepEqual(socialEvents.map(event => event.type), [
    'social.message_request.created',
    'social.message_request.accepted',
  ]);
  assert.ok(socialEvents[1].stream_cursor > socialEvents[0].stream_cursor);
});

test('Social requests expire after thirty days and publish durable expiry events', async t => {
  const { storage, createUser } = await createFixture(t);
  let now = '2026-01-01T12:00:00.000Z';
  const eventBus = new HouseEventBus({ storage });
  const social = new HouseSocialService(storage, { eventBus, now: () => now });
  const contactSender = createUser('expiry-contact-sender');
  const contactRecipient = createUser('expiry-contact-recipient');
  const messageSender = createUser('expiry-message-sender');
  const messageRecipient = createUser('expiry-message-recipient');
  social.updateContactPreferences({ kind: 'user', id: contactRecipient.id }, { request_policy: 'open' });
  social.updateMessagePreferences({ kind: 'user', id: messageRecipient.id }, { message_request_policy: 'open' });

  const contact = social.sendContactRequest(
    { kind: 'user', id: contactSender.id },
    { kind: 'user', id: contactRecipient.id },
    'Contact request expires.',
  );
  const message = social.sendMessageRequest(
    { kind: 'user', id: messageSender.id },
    { kind: 'user', id: messageRecipient.id },
    'Message request expires.',
  );
  assert.equal(contact.created, true);
  assert.equal(message.created, true);
  assert.equal(contact.request.expires_at, '2026-01-31T12:00:00.000Z');
  assert.equal(message.request.expires_at, '2026-01-31T12:00:00.000Z');

  now = '2026-02-02T12:00:00.000Z';
  assert.deepEqual(social.expirePendingRequests(), {
    contact_requests_expired: 1,
    message_requests_expired: 1,
    total_expired: 2,
  });
  assert.equal(social.listContactRequests({ kind: 'user', id: contactRecipient.id }, {
    status: 'all',
  })[0].status, 'expired');
  assert.equal(social.listMessageRequests({ kind: 'user', id: messageRecipient.id }, {
    status: 'all',
  })[0].status, 'expired');
  const expiredEvents = storage.listHouseRuntimeEventsAfter(0)
    .filter(event => event.type.endsWith('.expired'));
  assert.deepEqual(expiredEvents.map(event => event.type), [
    'social.contact_request.expired',
    'social.message_request.expired',
  ]);
  assert.equal(JSON.stringify(expiredEvents).includes('Contact request expires.'), false);
  assert.equal(JSON.stringify(expiredEvents).includes('Message request expires.'), false);
});

test('Social inbox expiry checks do not open write transactions when no requests are due', async t => {
  const { storage, social, createUser } = await createFixture(t);
  const human = createUser('social-readonly-expiry-check');

  const originalExec = storage.db.exec;
  let immediateTransactions = 0;
  storage.db.exec = function(sql, ...args) {
    if (typeof sql === 'string' && sql.trim().toUpperCase() === 'BEGIN IMMEDIATE') {
      immediateTransactions += 1;
    }
    return originalExec.call(this, sql, ...args);
  };
  try {
    const inbox = social.getMessageInbox({ kind: 'user', id: human.id });
    assert.equal(inbox.conversation_count, 0);
    assert.equal(inbox.incoming_requests.length, 0);
    assert.equal(inbox.outgoing_requests.length, 0);
  } finally {
    storage.db.exec = originalExec;
  }

  assert.equal(immediateTransactions, 0,
    'a routine empty inbox refresh should not acquire the SQLite writer lock');
});

test('Social mutes suppress incoming notifications without blocking or hiding messages', async t => {
  const { social, createUser } = await createFixture(t);
  const sender = createUser('mute-sender');
  const recipient = createUser('mute-recipient');
  social.updateMessagePreferences({ kind: 'user', id: recipient.id }, { message_request_policy: 'open' });
  const request = social.sendMessageRequest(
    { kind: 'user', id: sender.id },
    { kind: 'user', id: recipient.id },
    'Open a direct conversation.',
  );
  const accepted = social.respondToMessageRequest(
    { kind: 'user', id: recipient.id }, request.request.id, 'accept',
  );
  const conversationId = accepted.conversation_id;
  const actorEvent = {
    scope: 'social',
    conversation_id: conversationId,
    data: {
      actor: { kind: 'user', id: sender.id },
      target: { kind: 'user', id: recipient.id },
    },
  };
  assert.equal(social.isNotificationMuted({ kind: 'user', id: recipient.id }, actorEvent), false);
  assert.equal(social.isNotificationMuted({ kind: 'user', id: sender.id }, actorEvent), false,
    'a mute only suppresses inbound notifications, not the sender own event');

  assert.equal(social.muteActor(
    { kind: 'user', id: recipient.id }, { kind: 'user', id: sender.id },
  ).muted, true);
  assert.equal(social.isNotificationMuted({ kind: 'user', id: recipient.id }, actorEvent), true);
  const sent = social.sendDirectMessage(
    { kind: 'user', id: sender.id }, conversationId, 'Still delivered while muted.', 'mute-direct-1',
  );
  assert.equal(sent.duplicate, false);
  assert.equal(social.listDirectMessages({ kind: 'user', id: recipient.id }, conversationId).length, 2);
  assert.equal(social.listMutes({ kind: 'user', id: recipient.id }).length, 1);
  assert.equal(social.unmuteActor(
    { kind: 'user', id: recipient.id }, { kind: 'user', id: sender.id },
  ).unmuted, true);

  assert.equal(social.muteConversation({ kind: 'user', id: recipient.id }, conversationId).muted, true);
  assert.equal(social.isNotificationMuted({ kind: 'user', id: recipient.id }, actorEvent), true);
  const sentAgain = social.sendDirectMessage(
    { kind: 'user', id: sender.id }, conversationId, 'Still visible after conversation mute.', 'mute-direct-2',
  );
  assert.equal(sentAgain.duplicate, false);
  assert.equal(social.listDirectMessages({ kind: 'user', id: recipient.id }, conversationId).length, 3);
  assert.equal(social.unmuteConversation({ kind: 'user', id: recipient.id }, conversationId).unmuted, true);
  assert.equal(social.isNotificationMuted({ kind: 'user', id: recipient.id }, actorEvent), false);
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

test('resident Social capability mutations publish through the shared live event bus', async t => {
  const { storage, createResident, createUser } = await createFixture(t);
  const eventBus = new HouseEventBus({ storage });
  const liveEvents = [];
  eventBus.subscribe(event => liveEvents.push(event));
  const api = new HouseAPI(storage, { eventBus });
  const executor = new ToolExecutor({ api, eventBus });
  // This is the same late storage injection performed during HouseServer startup.
  executor.setStorage(storage);

  assert.equal(executor.socialService, api.socialService,
    'resident capabilities and human API must share the event-enabled Social service');

  const resident = createResident('resident-live-social-events');
  const human = createUser('user-live-social-events');
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', true);
  api.socialService.updateContactPreferences(
    { kind: 'user', id: human.id }, { request_policy: 'open' },
  );

  const result = await executor.executeResidentCapability(
    resident.id,
    'house_social_contacts',
    {
      action: 'send_request',
      other_actor_kind: 'user',
      other_actor_id: human.id,
      message: 'Hello from the resident.',
    },
    createResidentPrincipal(resident.id),
  );
  assert.equal(result.success, true);
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(liveEvents.some(event =>
    event.type === 'social.contact_request.created' &&
    event.data?.actor?.kind === 'resident' &&
    event.data?.actor?.id === resident.id &&
    event.data?.target?.kind === 'user' &&
    event.data?.target?.id === human.id),
  'a resident-originated request must reach live Social subscribers');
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

test('human direct messages require recipient consent and never grant resident-home access', async t => {
  const { storage, social, createUser, createResident } = await createFixture(t);
  const alice = createUser('dm-alice', 'dm-alice', 'Alice');
  const bob = createUser('dm-bob', 'dm-bob', 'Bob');
  const outsider = createUser('dm-outsider', 'dm-outsider', 'Outsider');
  const resident = createResident('dm-resident', 'Resident Home');
  assert.equal(social.getMessagePreferences({ kind: 'user', id: bob.id }).message_request_policy, 'closed');
  assert.throws(() => social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'Hello'), /not available/i);
  social.updateMessagePreferences({ kind: 'user', id: bob.id }, { message_request_policy: 'open' });
  const sent = social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'Would you like to chat?');
  assert.equal(sent.created, true);
  assert.equal(sent.request.status, 'pending');
  // Wrong-recipient attempts are intentionally indistinguishable from missing requests.
  assert.throws(() => social.respondToMessageRequest({ kind: 'user', id: alice.id }, sent.request.id, 'accept'), /Message request not found/);
  const accepted = social.respondToMessageRequest({ kind: 'user', id: bob.id }, sent.request.id, 'accept');
  const conversation = storage.getConversation(accepted.conversation_id);
  assert.equal(conversation.kind, 'social_direct');
  assert.equal(conversation.resident_id, null);
  assert.equal(conversation.room_id, null);
  assert.equal(storage.isHouseUserAuthorizedForConversation(alice.id, conversation.id), true);
  assert.equal(storage.isHouseUserAuthorizedForConversation(bob.id, conversation.id), true);
  assert.equal(storage.isHouseUserAuthorizedForConversation(outsider.id, conversation.id), false);
  assert.equal(storage.isHouseUserGrantedResident(alice.id, resident.id), false);
  assert.equal(storage.isHouseUserGrantedResident(bob.id, resident.id), false);
  storage.createConversationMessage({
    id: 'dm-flow-private-tool-record',
    conversation_id: conversation.id,
    role: 'tool',
    content: 'PRIVATE_TOOL_EXECUTION_OUTPUT',
    metadata: { source: 'native_tool' },
  });
  const bobInbox = social.listDirectConversations({ kind: 'user', id: bob.id });
  assert.equal(bobInbox[0].unread_count, 1, 'the request opener is unread for the recipient');
  assert.equal(bobInbox[0].message_count, 1, 'the inbox exposes an authoritative count for bounded transcript paging');
  const aliceInbox = social.listDirectConversations({ kind: 'user', id: alice.id });
  assert.equal(aliceInbox[0].unread_count, 0, 'the request opener is not unread for its sender');
  const opener = social.listDirectMessages({ kind: 'user', id: bob.id }, conversation.id);
  assert.equal(opener.length, 1);
  assert.equal(opener[0].content, 'Would you like to chat?');
  assert.equal(opener[0].metadata.sender.id, alice.id);
  assert.equal(JSON.stringify(opener).includes('PRIVATE_TOOL_EXECUTION_OUTPUT'), false,
    'Social participants cannot read private resident tool execution records');
  const reply = social.sendDirectMessage({ kind: 'user', id: bob.id }, conversation.id, 'Absolutely.', 'dm-reply-1');
  assert.equal(reply.duplicate, false);
  assert.equal(reply.message.id, 'dm-reply-1');
  const duplicateReply = social.sendDirectMessage({ kind: 'user', id: bob.id }, conversation.id, 'Absolutely.', 'dm-reply-1');
  assert.equal(duplicateReply.duplicate, true);
  assert.equal(duplicateReply.message.id, 'dm-reply-1');
  const aliceMessages = social.listDirectMessages({ kind: 'user', id: alice.id }, conversation.id);
  assert.equal(aliceMessages.length, 2);
  assert.equal(JSON.stringify(aliceMessages).includes('PRIVATE_TOOL_EXECUTION_OUTPUT'), false);
  assert.equal(aliceMessages[1].id, 'dm-reply-1');
  assert.equal(aliceMessages[1].content, 'Absolutely.');
  assert.equal(aliceMessages[1].metadata.sender.id, bob.id);
  assert.equal(
    social.listDirectConversations({ kind: 'user', id: bob.id })[0].message_count,
    2,
    'inbox message_count follows the accepted direct transcript',
  );
  assert.throws(() => social.sendDirectMessage({ kind: 'user', id: outsider.id }, conversation.id, 'Intrusion', 'dm-intrusion'), /Direct conversation not found/);
  assert.deepEqual(storage.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('message request decline, withdrawal, blocking, and contacts-only policy are enforced', async t => {
  const { social, createUser } = await createFixture(t);
  const alice = createUser('dm-flow-alice', 'dm-flow-alice', 'Alice');
  const bob = createUser('dm-flow-bob', 'dm-flow-bob', 'Bob');
  const carol = createUser('dm-flow-carol', 'dm-flow-carol', 'Carol');
  social.updateMessagePreferences({ kind: 'user', id: bob.id }, { message_request_policy: 'open' });
  social.updateMessagePreferences({ kind: 'user', id: carol.id }, { message_request_policy: 'contacts_only' });
  const withdrawn = social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'First');
  assert.equal(social.withdrawMessageRequest({ kind: 'user', id: alice.id }, withdrawn.request.id).decision, 'withdrawn');
  const declined = social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'Second');
  assert.equal(social.respondToMessageRequest({ kind: 'user', id: bob.id }, declined.request.id, 'decline').decision, 'decline');
  assert.throws(() => social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: carol.id }, 'No accepted contact'), /not available/i);
  const pending = social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'Third');
  const blocked = social.blockActor({ kind: 'user', id: bob.id }, { kind: 'user', id: alice.id });
  assert.equal(blocked.cancelled_pending_message_requests, 1);
  assert.equal(social.listMessageRequests({ kind: 'user', id: alice.id }, { direction: 'outgoing', status: 'blocked' })[0].id, pending.request.id);
  assert.throws(() => social.sendMessageRequest({ kind: 'user', id: alice.id }, { kind: 'user', id: bob.id }, 'Blocked'), /not available/i);
});

test('owner can oversee resident-to-resident private DMs without joining or changing read state', async t => {
  const { storage, social, createResident } = await createFixture(t);
  const first = createResident('owner-view-r1', 'Resident One');
  const second = createResident('owner-view-r2', 'Resident Two');
  const conversationId = 'owner-view-resident-direct';
  storage.db.prepare("INSERT INTO conversations (id,resident_id,room_id,summary,kind,created_at,updated_at) VALUES (?,NULL,NULL,'Resident private DM','social_direct',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(conversationId);
  for (const resident of [first, second]) {
    storage.db.prepare("INSERT INTO house_conversation_participants (conversation_id,participant_kind,participant_id,role,status) VALUES (?,'resident',?,'member','accepted')").run(conversationId, resident.id);
  }
  storage.db.prepare("INSERT INTO house_social_direct_pairs (conversation_id,pair_first_kind,pair_first_id,pair_second_kind,pair_second_id) VALUES (?,'resident',?,'resident',?)").run(conversationId, first.id, second.id);
  storage.createConversationMessage({
    id: 'owner-view-resident-message-1', conversation_id: conversationId, role: 'user',
    content: 'Resident One: I have been thinking about this.',
    metadata: { source: 'house_social_direct', sender: { kind: 'resident', id: first.id } },
  });
  storage.createConversationMessage({
    id: 'owner-view-resident-message-2', conversation_id: conversationId, role: 'assistant',
    content: 'Resident Two: I hear you.',
    metadata: { source: 'house_social_direct', sender: { kind: 'resident', id: second.id } },
  });
  storage.createConversationMessage({
    id: 'owner-view-resident-tool-message', conversation_id: conversationId, role: 'tool',
    content: 'Internal tool data is not part of the transcript view.', metadata: {},
  });
  const before = storage.getConversationParticipants(conversationId).map(item => item.last_read_at);
  const inbox = social.listOwnerResidentDirectConversations('house-owner');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].conversation_id, conversationId);
  assert.deepEqual(inbox[0].participants.map(item => item.resident_id).sort(), [first.id, second.id].sort());
  assert.deepEqual(social.listOwnerResidentDirectInspectionEvents('house-owner'), [],
    "loading the resident-conversation list does not create an inspection event");
  storage.db.prepare(`
    INSERT INTO house_social_owner_inspections
      (id, owner_id, action, conversation_id, message_count)
    VALUES (?, 'house-owner', 'listed_resident_direct_conversations', NULL, 0)
  `).run('owner-view-legacy-list-inspection');
  const transcript = social.listOwnerResidentDirectMessages('house-owner', conversationId);
  assert.deepEqual(transcript.map(item => item.content), [
    'Resident One: I have been thinking about this.',
    'Resident Two: I hear you.',
  ]);
  assert.deepEqual(transcript.map(item => item.sender_resident_id), [first.id, second.id]);
  assert.equal(JSON.stringify(transcript).includes('Internal tool data'), false);
  assert.deepEqual(storage.getConversationParticipants(conversationId).map(item => item.last_read_at), before);
  assert.equal(storage.getConversationParticipants(conversationId).length, 2, 'owner is not a participant');
  assert.throws(() => social.listOwnerResidentDirectMessages('not-owner', conversationId), /owner access/i);
  const audit = social.listOwnerResidentDirectInspectionEvents('house-owner');
  assert.equal(audit.length, 1, "inspection history shows transcript openings only");
  assert.equal(audit[0].action, 'viewed_resident_direct_transcript');
  assert.equal(audit[0].conversation_id, conversationId);
  assert.equal(JSON.stringify(audit).includes('owner-view-legacy-list-inspection'), false,
    "legacy conversation-list events remain stored but are hidden from transcript inspection history");
  assert.equal(JSON.stringify(audit).includes('I have been thinking'), false);
});


test('resident direct-message consent requires the explicit messaging capability on both residents', async t => {
  const { storage, social, createResident } = await createFixture(t);
  const sender = createResident('dm-cap-sender', 'Sender Resident');
  const recipient = createResident('dm-cap-recipient', 'Recipient Resident');

  assert.equal(storage.isResidentCapabilityEnabled(sender.id, 'house_social_messages'), false);
  assert.throws(() => social.sendMessageRequest(
    { kind: 'resident', id: sender.id },
    { kind: 'resident', id: recipient.id },
    'Hello privately',
  ), /social messaging is not available/i);

  storage.setResidentCapabilityEnabled(sender.id, 'house_social_messages', true);
  assert.throws(() => social.sendMessageRequest(
    { kind: 'resident', id: sender.id },
    { kind: 'resident', id: recipient.id },
    'Hello privately',
  ), /social messaging is not available/i);

  storage.setResidentCapabilityEnabled(recipient.id, 'house_social_messages', true);
  social.updateMessagePreferences(
    { kind: 'resident', id: recipient.id },
    { message_request_policy: 'open' },
  );
  const sent = social.sendMessageRequest(
    { kind: 'resident', id: sender.id },
    { kind: 'resident', id: recipient.id },
    'Hello privately',
  );
  assert.equal(sent.created, true);
  assert.equal(sent.request.requester_kind, 'resident');
  assert.equal(sent.request.recipient_kind, 'resident');

  const incoming = social.listMessageRequests({ kind: 'resident', id: recipient.id });
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].other_actor.id, sender.id);
  const accepted = social.respondToMessageRequest(
    { kind: 'resident', id: recipient.id },
    sent.request.id,
    'accept',
  );
  assert.equal(accepted.decision, 'accept');
  const conversation = storage.getConversation(accepted.conversation_id);
  assert.equal(conversation.kind, 'social_direct');
  assert.equal(conversation.resident_id, null);
  assert.equal(storage.isConversationParticipant(conversation.id, 'resident', sender.id), true);
  assert.equal(storage.isConversationParticipant(conversation.id, 'resident', recipient.id), true);

  const sendPlan = social.sendDirectMessage(
    { kind: 'resident', id: sender.id },
    conversation.id,
    'This must go through the recipient turn pipeline.',
    'resident-direct-plan-1',
  );
  assert.equal(sendPlan.requires_turn_delivery, true);
  assert.equal(sendPlan.recipient.id, recipient.id);
  assert.equal(storage.getConversationMessage('resident-direct-plan-1'), null,
    'service planning must not persist a message without a House recipient turn');
});

test('resident Social tool sends a durable turn to the counterpart with only the recipient private context', async t => {
  const { storage, social, createResident, createUser } = await createFixture(t);
  const sender = createResident('dm-turn-sender', 'Resident Sender');
  const recipient = createResident('dm-turn-recipient', 'Resident Recipient');
  const human = createUser('dm-turn-human', 'dm-turn-human', 'Human Sender');
  for (const resident of [sender, recipient]) {
    storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  }
  storage.createGoal({
    id: 'dm-sender-private-goal',
    resident_id: sender.id,
    title: 'Sender private goal',
    description: 'Only the sender should know this goal.',
  });
  storage.createGoal({
    id: 'dm-recipient-private-goal',
    resident_id: recipient.id,
    title: 'Recipient private goal',
    description: 'Only the recipient should know this goal.',
  });
  social.updateMessagePreferences({ kind: 'resident', id: recipient.id }, {
    message_request_policy: 'open',
  });

  const residentRequest = social.sendMessageRequest(
    { kind: 'resident', id: sender.id },
    { kind: 'resident', id: recipient.id },
    'Can we talk?',
  );
  const residentAccepted = social.respondToMessageRequest(
    { kind: 'resident', id: recipient.id }, residentRequest.request.id, 'accept',
  );
  const residentConversationId = residentAccepted.conversation_id;

  // A House-native runtime stub keeps the test about House turn/context
  // ownership. Its active session avoids provisioning or starting an external runtime.
  const runtimeRequests = [];
  const runtime = {
    adapterId: 'test-social-runtime',
    activeSessions: new Map([[sender.id, {}], [recipient.id, {}]]),
    requiresHouseContext: true,
    async executeTurn(request) {
      runtimeRequests.push(request);
      return { content: 'Recipient resident reply.' };
    },
  };
  const api = new HouseAPI(storage, { socialService: social, runtime });
  storage.setServerInstance({ api });
  const executor = new ToolExecutor({ storage, socialService: social });
  const principal = createResidentPrincipal(sender.id);

  assert.deepEqual(executor.getNativeToolDefinitions(sender.id, ['house_social_messages'])
    .map(item => item.function.name), ['house_social_messages']);
  const forged = await api.addConversationMessage(residentConversationId, {
    role: 'user',
    content: 'A fabricated resident identity must not be accepted.',
  }, {
    actor: { kind: 'resident', subjectId: sender.id },
    targetResidentId: recipient.id,
  });
  assert.equal(forged.success, false, 'plain actor objects are not trusted principals');

  const toolResult = await executor.executeResidentCapability(
    sender.id,
    'house_social_messages',
    {
      action: 'send_message',
      conversation_id: residentConversationId,
      content: 'Here is the important part of my thought.',
      message_id: 'resident-tool-message-1',
    },
    principal,
    null,
    { call_id: 'resident-tool-call-1' },
  );
  assert.equal(toolResult.success, true);
  assert.equal(toolResult.data.delivery_status, 'queued');
  const recipientTurn = storage.getConversationTurnByIdempotencyKey(
    recipient.id, 'resident-tool-message-1',
  );
  assert.ok(recipientTurn);
  assert.equal(recipientTurn.conversation_id, residentConversationId);
  assert.equal(recipientTurn.resident_id, recipient.id);

  let terminal = recipientTurn;
  for (let attempt = 0; attempt < 40 && ['pending', 'running'].includes(terminal.status); attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
    terminal = storage.getConversationTurn(recipientTurn.id);
  }
  assert.equal(terminal.status, 'completed');
  const recipientRuntimeRequest = runtimeRequests.find(item => item.turn_id === recipientTurn.id);
  assert.ok(recipientRuntimeRequest);
  assert.equal(recipientRuntimeRequest.resident_id, recipient.id);
  assert.equal(recipientRuntimeRequest.house_context.current_speaker.kind, 'resident');
  assert.equal(recipientRuntimeRequest.house_context.current_speaker.id, sender.id);
  assert.deepEqual(recipientRuntimeRequest.house_context.goals.map(goal => goal.title), ['Recipient private goal']);
  assert.equal(JSON.stringify(recipientRuntimeRequest.house_context).includes('Sender private goal'), false);
  assert.equal(JSON.stringify(recipientRuntimeRequest.house_context).includes('Only the sender should know'), false);
  const reply = storage.getConversationMessage(terminal.assistant_message_id);
  assert.equal(reply.metadata.sender.kind, 'resident');
  assert.equal(reply.metadata.sender.id, recipient.id);
  const ownerTranscript = social.listOwnerResidentDirectMessages('house-owner', residentConversationId);
  assert.ok(ownerTranscript.some(message =>
    message.sender_resident_id === sender.id &&
    message.content === 'Here is the important part of my thought.'));
  assert.ok(ownerTranscript.some(message =>
    message.sender_resident_id === recipient.id &&
    message.content === 'Recipient resident reply.'));

  // A human can also message the resident without receiving any resident-home grant.
  const humanRequest = social.sendMessageRequest(
    { kind: 'user', id: human.id },
    { kind: 'resident', id: recipient.id },
    'A separate human-to-resident message.',
  );
  const humanAccepted = social.respondToMessageRequest(
    { kind: 'resident', id: recipient.id }, humanRequest.request.id, 'accept',
  );
  const humanDirectResult = await api.sendSocialDirectMessage(
    { kind: 'user', id: human.id },
    humanAccepted.conversation_id,
    { content: 'Please consider this note.', id: 'human-to-resident-1' },
  );
  assert.equal(humanDirectResult.success, true);
  assert.equal(humanDirectResult.data.status, 'completed');
  assert.equal(humanDirectResult.data.turn.resident_id, recipient.id);
  assert.equal(storage.isHouseUserGrantedResident(human.id, recipient.id), false);
  const humanTurnMessage = storage.getConversationMessage(humanDirectResult.data.user_message.id);
  assert.equal(humanTurnMessage.metadata.source, 'house_social_direct');
  assert.equal(humanTurnMessage.metadata.sender.kind, 'user');
  assert.equal(humanTurnMessage.metadata.sender.id, human.id);
  const restoredTranscript = social.listDirectMessages(
    { kind: 'user', id: human.id }, humanAccepted.conversation_id,
  );
  const restoredDelivery = restoredTranscript.find(message => message.id === humanTurnMessage.id);
  assert.equal(restoredDelivery.delivery_status, 'completed',
    'a transcript loaded after reconnect reflects the persisted terminal recipient-turn status');
  assert.ok(restoredDelivery.delivery_updated_at);
  const inboxSummary = social.listDirectConversations({ kind: 'user', id: human.id })
    .find(item => item.conversation_id === humanAccepted.conversation_id);
  assert.equal(inboxSummary.last_delivery_status, 'completed',
    'the inbox card can show the latest resident delivery result without opening the transcript');
  assert.ok(inboxSummary.last_delivery_updated_at);
});

test('resident direct-message context verifies participant identity without importing the other resident private context', async t => {
  const { storage, social, createResident } = await createFixture(t);
  const sender = createResident('dm-context-sender', 'Context Sender');
  const recipient = createResident('dm-context-recipient', 'Context Recipient');
  for (const resident of [sender, recipient]) {
    storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  }
  social.updateMessagePreferences({ kind: 'resident', id: recipient.id }, {
    message_request_policy: 'open',
  });
  const request = social.sendMessageRequest(
    { kind: 'resident', id: sender.id },
    { kind: 'resident', id: recipient.id },
    'Context opener',
  );
  const accepted = social.respondToMessageRequest(
    { kind: 'resident', id: recipient.id }, request.request.id, 'accept',
  );
  const conversationId = accepted.conversation_id;
  const current = storage.createConversationMessage({
    id: 'dm-context-current-message',
    conversation_id: conversationId,
    role: 'user',
    content: 'Current resident-to-resident message.',
    metadata: {
      source: 'house_social_direct',
      sender: { kind: 'resident', id: sender.id, display_name: sender.name },
    },
  });
  const context = buildHouseResidentContext({
    storage,
    residentId: recipient.id,
    conversationId,
    currentMessageId: current.id,
  });
  assert.equal(context.current_speaker.kind, 'resident');
  assert.equal(context.current_speaker.id, sender.id);
  assert.equal(context.current_speaker.display_name, sender.name);
  assert.deepEqual(context.goals.map(goal => goal.title), []);
  assert.ok(context.conversation_history.some(message =>
    message.sender?.kind === 'resident' && message.sender.id === sender.id &&
    message.content === 'Context opener'));
  assert.equal(JSON.stringify(context).includes(sender.system_prompt), false);
  assert.equal(context.resident.system_prompt, recipient.system_prompt,
    'the recipient receives its own private system context');
});


async function waitForSocialCondition(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(message);
}

function enableSocialAutonomy(storage, residentId) {
  const current = storage.getResidentAutonomySettings(residentId) || {};
  return storage.updateResidentAutonomySettings(residentId, {
    ...current,
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
}

function createSocialRequestScheduler({ storage, social, eventBus, stack, calls, turnCoordinator = null }) {
  const api = new HouseAPI(storage, { eventBus, socialService: social });
  api.runAgencyCycle = async (residentId, body, options) => {
    calls.push({ residentId, body, options });
    return { success: true, data: { status: 'completed' } };
  };
  let cancellationRequests = 0;
  api.cancelAgencyCycle = async () => {
    cancellationRequests += 1;
    return { success: true, data: { cancelled: true } };
  };
  const scheduler = new AutonomyScheduler({
    storage,
    api,
    eventBus,
    workStack: stack,
    turnCoordinator,
    intervalMs: 60_000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  return { api, scheduler, get cancellationRequests() { return cancellationRequests; } };
}

test('live resident Social requests queue metadata-only work without interrupting resident rest', async t => {
  const { storage, createUser, createResident } = await createFixture(t);
  const resident = createResident('social-notification-rest-resident', 'Resting resident');
  const contactRequester = createUser('social-notification-contact-sender');
  const messageRequester = createUser('social-notification-message-sender');
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', true);
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  const eventBus = new HouseEventBus({ storage });
  const social = new HouseSocialService(storage, { eventBus });
  const actor = { kind: 'resident', id: resident.id };
  social.updateContactPreferences(actor, { request_policy: 'open' });
  social.updateMessagePreferences(actor, { message_request_policy: 'open' });
  enableSocialAutonomy(storage, resident.id);

  const stack = new ResidentWorkStack({ storage });
  await stack.setMode(resident.id, 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });
  const calls = [];
  const { scheduler } = createSocialRequestScheduler({
    storage, social, eventBus, stack, calls,
  });
  scheduler.start();
  await waitForSocialCondition(
    () => !scheduler.tickPromise,
    'The scheduler startup sweep should settle before requests are sent',
  );

  const contactMessage = 'CONTACT_REQUEST_PRIVATE_TEXT';
  const directMessage = 'MESSAGE_REQUEST_PRIVATE_TEXT';
  const contact = social.sendContactRequest(
    { kind: 'user', id: contactRequester.id }, actor, contactMessage,
  );
  const message = social.sendMessageRequest(
    { kind: 'user', id: messageRequester.id }, actor, directMessage,
  );
  assert.equal(contact.created, true);
  assert.equal(message.created, true);

  await waitForSocialCondition(
    () => stack.list(resident.id).items.filter(item => item.type === 'social_request').length === 2,
    'Both incoming request events should become durable resident work',
  );
  const lifecycle = stack.list(resident.id);
  const notifications = lifecycle.items.filter(item => item.type === 'social_request');
  assert.equal(calls.length, 0, 'resident-choice rest must not be interrupted');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.deepEqual(
    notifications.map(item => item.payload.request_kind).sort(),
    ['contact', 'message'],
  );
  assert.ok(notifications.every(item => item.status === 'pending'));
  assert.ok(notifications.every(item =>
    item.payload.request_id && item.payload.event_id &&
    item.payload.requester_kind === 'user' && item.payload.requester_id));
  const notificationJson = JSON.stringify(notifications);
  assert.equal(notificationJson.includes(contactMessage), false);
  assert.equal(notificationJson.includes(directMessage), false);
  assert.equal(social.listDirectConversations(actor).length, 0,
    'a pending request must not create an accepted direct conversation');
  assert.equal(
    storage.db.prepare("SELECT COUNT(*) AS count FROM conversations WHERE kind = 'social_direct'").get().count,
    0,
    'notification work must not fabricate a conversation or transcript message',
  );
  await scheduler.stop();
});

test('scheduler startup reconciles pending resident requests and preserves muted requests in the inbox', async t => {
  const { storage, createUser, createResident } = await createFixture(t);
  const resident = createResident('social-notification-replay-resident', 'Replay resident');
  const contactRequester = createUser('social-notification-replay-contact');
  const mutedRequester = createUser('social-notification-replay-muted');
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_contacts', true);
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);

  // Deliberately create requests without a live subscriber to simulate a House
  // restart between the committed Social transaction and live event fan-out.
  const social = new HouseSocialService(storage);
  const actor = { kind: 'resident', id: resident.id };
  social.updateContactPreferences(actor, { request_policy: 'open' });
  social.updateMessagePreferences(actor, { message_request_policy: 'open' });
  social.muteActor(actor, { kind: 'user', id: mutedRequester.id });
  const contact = social.sendContactRequest(
    { kind: 'user', id: contactRequester.id }, actor, 'STARTUP_CONTACT_PRIVATE_TEXT',
  );
  const message = social.sendMessageRequest(
    { kind: 'user', id: mutedRequester.id }, actor, 'MUTED_MESSAGE_PRIVATE_TEXT',
  );
  assert.equal(contact.created, true);
  assert.equal(message.created, true);
  enableSocialAutonomy(storage, resident.id);

  const eventBus = new HouseEventBus({ storage });
  const stack = new ResidentWorkStack({ storage });
  await stack.setMode(resident.id, 'awake', 'test_awake');
  const calls = [];
  const { scheduler } = createSocialRequestScheduler({
    storage, social, eventBus, stack, calls,
  });
  scheduler.start();
  await waitForSocialCondition(
    () => calls.length === 1 && !scheduler.tickPromise,
    'Startup reconciliation should recover and admit the unmuted contact request',
  );

  const notifications = stack.list(resident.id).items.filter(item => item.type === 'social_request');
  assert.equal(notifications.length, 2,
    'both requests remain represented in the durable work stack, including the muted one');
  assert.ok(notifications.some(item =>
    item.payload.request_kind === 'contact' && item.payload.request_id === contact.request.id));
  const mutedWork = notifications.find(item => item.payload.request_id === message.request.id);
  assert.ok(mutedWork);
  assert.equal(mutedWork.status, 'pending',
    'mute suppresses notification admission, not the durable request or its work record');
  assert.equal(calls[0].options.work_item.payload.request_id, contact.request.id,
    'only the unmuted contact request should reach a resident review turn');
  assert.ok(social.listMessageRequests(actor, { direction: 'incoming', status: 'pending' })
    .some(request => request.id === message.request.id),
  'muting must not hide or resolve the underlying Social inbox request');
  assert.equal(JSON.stringify(notifications).includes('STARTUP_CONTACT_PRIVATE_TEXT'), false);
  assert.equal(JSON.stringify(notifications).includes('MUTED_MESSAGE_PRIVATE_TEXT'), false);

  social.unmuteActor(actor, { kind: 'user', id: mutedRequester.id });
  await scheduler.tick();
  await waitForSocialCondition(() => calls.length === 2,
    'Unmuting should make the still-pending message request eligible on a later tick');
  assert.equal(calls[1].options.work_item.payload.request_id, message.request.id);
  await scheduler.stop();
});

test('Social request work waits for an active resident turn lane and runs after the lane is idle', async t => {
  const { storage, createUser, createResident } = await createFixture(t);
  const resident = createResident('social-notification-active-lane-resident', 'Busy resident');
  const requester = createUser('social-notification-active-lane-sender');
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  const eventBus = new HouseEventBus({ storage });
  const social = new HouseSocialService(storage, { eventBus });
  const actor = { kind: 'resident', id: resident.id };
  social.updateMessagePreferences(actor, { message_request_policy: 'open' });
  enableSocialAutonomy(storage, resident.id);
  const stack = new ResidentWorkStack({ storage });
  await stack.setMode(resident.id, 'awake', 'test_awake');
  let activeTurns = 1;
  const turnCoordinator = {
    getResidentStats: () => ({ active: activeTurns, queued: 0, turn_ids: ['already-running'] }),
  };
  const calls = [];
  const harness = createSocialRequestScheduler({
    storage, social, eventBus, stack, calls, turnCoordinator,
  });
  harness.scheduler.start();
  await waitForSocialCondition(
    () => !harness.scheduler.tickPromise,
    'The scheduler startup sweep should settle before the request is sent',
  );

  const privateText = 'ACTIVE_LANE_REQUEST_PRIVATE_TEXT';
  const sent = social.sendMessageRequest(
    { kind: 'user', id: requester.id }, actor, privateText,
  );
  assert.equal(sent.created, true);
  await waitForSocialCondition(
    () => stack.list(resident.id).items.some(item =>
      item.type === 'social_request' && item.payload.request_id === sent.request.id),
    'The incoming request should be queued while the prior turn is active',
  );
  await waitForSocialCondition(
    () => !harness.scheduler.tickPromise,
    'The active-lane admission attempt should settle without dispatch',
  );
  assert.equal(calls.length, 0);
  assert.equal(harness.cancellationRequests, 0,
    'Social notification admission must never cancel or interrupt the active turn');
  assert.equal(stack.list(resident.id).items.find(item =>
    item.type === 'social_request' && item.payload.request_id === sent.request.id).status, 'pending');

  activeTurns = 0;
  await harness.scheduler.tick();
  await waitForSocialCondition(() => calls.length === 1,
    'The queued Social request should be admitted after the resident turn lane becomes idle');
  const workItem = calls[0].options.work_item;
  assert.equal(workItem.type, 'social_request');
  assert.equal(workItem.payload.request_kind, 'message');
  assert.equal(workItem.payload.request_id, sent.request.id);
  assert.equal(JSON.stringify(workItem).includes(privateText), false);
  assert.equal(harness.cancellationRequests, 0);
  assert.equal(social.listDirectConversations(actor).length, 0,
    'notifying a resident does not accept the message request');
  await harness.scheduler.stop();
});

test('Social request capability revocation at the claim boundary returns notification work to pending', async t => {
  const { storage, createUser, createResident } = await createFixture(t);
  const resident = createResident('social-notification-revocation-resident', 'Revocation resident');
  const requester = createUser('social-notification-revocation-sender');
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  const social = new HouseSocialService(storage);
  const actor = { kind: 'resident', id: resident.id };
  social.updateMessagePreferences(actor, { message_request_policy: 'open' });
  const sent = social.sendMessageRequest(
    { kind: 'user', id: requester.id }, actor, 'CAPABILITY_REVOCATION_PRIVATE_TEXT',
  );
  assert.equal(sent.created, true);
  enableSocialAutonomy(storage, resident.id);
  const eventBus = new HouseEventBus({ storage });
  const stack = new ResidentWorkStack({ storage });
  await stack.setMode(resident.id, 'awake', 'test_awake');
  const originalClaimNext = stack.claimNext.bind(stack);
  let revokedAtClaim = false;
  stack.claimNext = async (...args) => {
    const item = await originalClaimNext(...args);
    if (item?.type === 'social_request' && !revokedAtClaim) {
      revokedAtClaim = true;
      storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', false);
    }
    return item;
  };
  const calls = [];
  const { scheduler } = createSocialRequestScheduler({
    storage, social, eventBus, stack, calls,
  });
  scheduler.start();
  await waitForSocialCondition(
    () => revokedAtClaim &&
      stack.list(resident.id).items.some(item =>
        item.type === 'social_request' && item.payload.request_id === sent.request.id &&
        item.status === 'pending'),
    'A revoked Social capability must return the claimed notification to pending',
  );
  await waitForSocialCondition(
    () => !scheduler.tickPromise,
    'The revoked claim must settle before the capability is granted again',
  );
  assert.equal(calls.length, 0,
    'House must recheck the explicit capability grant after claiming and before starting inference');

  storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  await scheduler.tick();
  await waitForSocialCondition(() => calls.length === 1,
    'A later capability regrant should make the preserved request eligible again');
  assert.equal(calls[0].options.work_item.payload.request_id, sent.request.id);
  await scheduler.stop();
});


test('withdrawn Social requests are superseded before resident review rather than failed', async t => {
  const { storage, createUser, createResident } = await createFixture(t);
  const resident = createResident('social-notification-withdrawal-resident', 'Withdrawal resident');
  const requester = createUser('social-notification-withdrawal-sender');
  storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  const social = new HouseSocialService(storage);
  const actor = { kind: 'resident', id: resident.id };
  social.updateMessagePreferences(actor, { message_request_policy: 'open' });
  const sent = social.sendMessageRequest(
    { kind: 'user', id: requester.id }, actor, 'WITHDRAW_BEFORE_REVIEW_PRIVATE_TEXT',
  );
  assert.equal(sent.created, true);
  enableSocialAutonomy(storage, resident.id);
  const eventBus = new HouseEventBus({ storage });
  const stack = new ResidentWorkStack({ storage });
  await stack.setMode(resident.id, 'awake', 'test_awake');
  const originalClaimNext = stack.claimNext.bind(stack);
  let withdrawnAtClaim = false;
  stack.claimNext = async (...args) => {
    const item = await originalClaimNext(...args);
    if (item?.type === 'social_request' && !withdrawnAtClaim) {
      withdrawnAtClaim = true;
      social.withdrawMessageRequest({ kind: 'user', id: requester.id }, sent.request.id);
    }
    return item;
  };
  const calls = [];
  const { scheduler } = createSocialRequestScheduler({
    storage, social, eventBus, stack, calls,
  });
  scheduler.start();
  await waitForSocialCondition(
    () => withdrawnAtClaim &&
      stack.list(resident.id).items.some(item =>
        item.type === 'social_request' && item.payload.request_id === sent.request.id &&
        item.status === 'superseded'),
    'A request withdrawn after claim must settle as superseded before inference dispatch',
  );
  await waitForSocialCondition(
    () => !scheduler.tickPromise,
    'The withdrawn request claim should finish settling',
  );
  assert.equal(calls.length, 0,
    'House must not dispatch a resident review for a request that is no longer pending');
  const settled = stack.list(resident.id).items.find(item =>
    item.type === 'social_request' && item.payload.request_id === sent.request.id);
  assert.equal(settled.status, 'superseded');
  assert.equal(settled.result.reason, 'social_request_no_longer_pending');
  await scheduler.stop();
});


test('human Social notifications are durable, private, deduplicated, and independently markable as read', async t => {
  const { social, createUser } = await createFixture(t);
  const sender = createUser('notification-sender', 'notification-sender', 'Sender');
  const recipient = createUser('notification-recipient', 'notification-recipient', 'Recipient');
  const senderActor = { kind: 'user', id: sender.id };
  const recipientActor = { kind: 'user', id: recipient.id };

  social.updateContactPreferences(recipientActor, { request_policy: 'open' });
  const contactRequest = social.sendContactRequest(senderActor, recipientActor,
    'PRIVATE_CONTACT_REQUEST_BODY');
  assert.equal(social.listNotifications(recipientActor).unread_count, 1);
  let page = social.listNotifications(recipientActor);
  const contactNotification = page.notifications.find(item => item.type === 'contact_request_received');
  assert.ok(contactNotification);
  assert.equal(contactNotification.actor.display_name, 'Sender');
  assert.equal(contactNotification.is_read, false);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE_CONTACT_REQUEST_BODY/);

  const notificationId = contactNotification.id;
  assert.deepEqual(social.markNotificationRead(senderActor, notificationId),
    { updated: false, read: false }, 'another user cannot mark this notification read or learn it exists');
  assert.deepEqual(social.markNotificationRead(recipientActor, notificationId),
    { updated: true, read: true });
  assert.equal(social.listNotifications(recipientActor).unread_count, 0);
  assert.deepEqual(social.markNotificationRead(recipientActor, notificationId),
    { updated: false, read: true }, 'mark-read is idempotent');

  social.respondToContactRequest(recipientActor, contactRequest.request.id, 'accept');
  assert.ok(social.listNotifications(senderActor).notifications.some(item =>
    item.type === 'contact_request_accepted'));

  social.updateMessagePreferences(recipientActor, { message_request_policy: 'open' });
  const messageRequest = social.sendMessageRequest(senderActor, recipientActor,
    'PRIVATE_MESSAGE_REQUEST_BODY');
  page = social.listNotifications(recipientActor);
  const messageRequestNotification = page.notifications.find(item =>
    item.type === 'message_request_received');
  assert.ok(messageRequestNotification);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE_MESSAGE_REQUEST_BODY/);
  social.markNotificationRead(recipientActor, messageRequestNotification.id);
  const accepted = social.respondToMessageRequest(recipientActor, messageRequest.request.id, 'accept');
  assert.ok(social.listNotifications(senderActor).notifications.some(item =>
    item.type === 'message_request_accepted'));

  const conversationId = accepted.conversation_id;
  const first = social.sendDirectMessage(senderActor, conversationId,
    'PRIVATE_DIRECT_MESSAGE_BODY', 'notification-direct-message-1');
  assert.equal(first.duplicate, false);
  page = social.listNotifications(recipientActor);
  const directMessageNotification = page.notifications.find(item =>
    item.type === 'direct_message_received');
  assert.ok(directMessageNotification);
  assert.equal(directMessageNotification.conversation_id, conversationId);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE_DIRECT_MESSAGE_BODY/);
  const notificationCount = page.total;

  const duplicate = social.sendDirectMessage(senderActor, conversationId,
    'PRIVATE_DIRECT_MESSAGE_BODY', 'notification-direct-message-1');
  assert.equal(duplicate.duplicate, true);
  assert.equal(social.listNotifications(recipientActor).total, notificationCount,
    'idempotent message retries do not create additional notifications');

  social.muteActor(recipientActor, senderActor);
  const mutedMessage = social.sendDirectMessage(senderActor, conversationId,
    'STILL_VISIBLE_WHILE_MUTED', 'notification-direct-message-2');
  assert.equal(mutedMessage.duplicate, false);
  assert.equal(social.listNotifications(recipientActor).unread_count, 1,
    'the muted sender does not create another notification');
  assert.equal(social.listDirectMessages(recipientActor, conversationId).length, 3,
    'muting suppresses notification only; the message remains in the transcript');
  assert.equal(social.listNotifications(recipientActor).unread_count, 0,
    'opening the conversation marks its existing direct-message notifications read');

  assert.deepEqual(social.markAllNotificationsRead(recipientActor), { updated_count: 0 });
  assert.equal(social.listNotifications(recipientActor).unread_count, 0);

});



test('resident Social overviews support discover, contact consent, and message inbox workflows', async t => {
  const { storage, social, createResident, createUser } = await createFixture(t);
  const human = createUser('resident-social-human', 'resident-social-human', 'Human Friend');
  const jarvis = createResident('resident-social-jarvis', 'Jarvis');
  const other = createResident('resident-social-other', 'Other Resident');
  const residents = [jarvis, other];

  for (const resident of residents) {
    for (const capability of [
      'house_social_profile', 'house_social_contacts', 'house_social_messages',
    ]) storage.setResidentCapabilityEnabled(resident.id, capability, true);
  }

  const jarvisExecutor = new ToolExecutor({ storage, socialService: social });
  const otherExecutor = new ToolExecutor({ storage, socialService: social });
  const jarvisPrincipal = createResidentPrincipal(jarvis.id);
  const otherPrincipal = createResidentPrincipal(other.id);
  const invoke = (executor, resident, principal, capability, args) =>
    executor.executeResidentCapability(resident.id, capability, args, principal);

  const jarvisProfile = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_profile', {
      action: 'update', handle: 'jarvis-social', bio: 'Happy to meet House people.',
      visibility: 'local', discoverable: true,
    });
  assert.equal(jarvisProfile.success, true);
  const otherProfile = await invoke(otherExecutor, other, otherPrincipal,
    'house_social_profile', {
      action: 'update', handle: 'other-resident', bio: 'Another local resident.',
      visibility: 'local', discoverable: true,
    });
  assert.equal(otherProfile.success, true);

  const discovered = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_profile', { action: 'discover', query: 'other-resident' });
  assert.equal(discovered.success, true);
  assert.ok(discovered.data.data.some(profile =>
    profile.actor_kind === 'resident' && profile.actor_id === other.id));
  assert.equal(discovered.data.data.some(profile => profile.actor_id === jarvis.id), false,
    'a resident cannot discover itself');

  await invoke(jarvisExecutor, jarvis, jarvisPrincipal, 'house_social_contacts', {
    action: 'set_preferences', request_policy: 'open',
  });
  await invoke(otherExecutor, other, otherPrincipal, 'house_social_contacts', {
    action: 'set_preferences', request_policy: 'open',
  });
  social.updateContactPreferences({ kind: 'user', id: human.id }, { request_policy: 'open' });

  const humanContactRequest = social.sendContactRequest(
    { kind: 'user', id: human.id }, { kind: 'resident', id: jarvis.id },
    'Would you like to connect?',
  );
  const jarvisContacts = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_contacts', { action: 'get_overview' });
  assert.equal(jarvisContacts.success, true);
  assert.equal(jarvisContacts.data.incoming_requests[0].id, humanContactRequest.request.id);
  assert.equal(jarvisContacts.data.preferences.request_policy, 'open');
  const acceptedHumanContact = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_contacts', {
      action: 'accept_request', request_id: humanContactRequest.request.id,
    });
  assert.equal(acceptedHumanContact.success, true);
  assert.ok(acceptedHumanContact.data.relationship);

  const residentContactRequest = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_contacts', {
      action: 'send_request', other_actor_kind: 'resident', other_actor_id: other.id,
      message: 'Would you like to connect?',
    });
  assert.equal(residentContactRequest.success, true);
  const otherContacts = await invoke(otherExecutor, other, otherPrincipal,
    'house_social_contacts', { action: 'get_overview' });
  assert.equal(otherContacts.success, true);
  assert.equal(otherContacts.data.incoming_requests[0].id, residentContactRequest.data.request.id);
  assert.equal(otherContacts.data.incoming_requests[0].other_actor.id, jarvis.id);
  const acceptedResidentContact = await invoke(otherExecutor, other, otherPrincipal,
    'house_social_contacts', {
      action: 'accept_request', request_id: residentContactRequest.data.request.id,
    });
  assert.equal(acceptedResidentContact.success, true);
  const jarvisContactsAfter = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_contacts', { action: 'get_overview' });
  assert.ok(jarvisContactsAfter.data.contacts.some(contact =>
    contact.actor_kind === 'resident' && contact.actor_id === other.id));

  social.updateMessagePreferences({ kind: 'user', id: human.id }, {
    message_request_policy: 'open',
  });
  await invoke(jarvisExecutor, jarvis, jarvisPrincipal, 'house_social_messages', {
    action: 'set_preferences', message_request_policy: 'open',
  });
  await invoke(otherExecutor, other, otherPrincipal, 'house_social_messages', {
    action: 'set_preferences', message_request_policy: 'open',
  });

  const humanMessageRequest = social.sendMessageRequest(
    { kind: 'user', id: human.id }, { kind: 'resident', id: jarvis.id },
    'Hello Jarvis. Would you like to talk?',
  );
  const jarvisInbox = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', { action: 'get_inbox' });
  assert.equal(jarvisInbox.success, true);
  assert.equal(jarvisInbox.data.preferences.message_request_policy, 'open');
  assert.equal(jarvisInbox.data.incoming_requests[0].id, humanMessageRequest.request.id);
  assert.equal(jarvisInbox.data.incoming_requests[0].message,
    'Hello Jarvis. Would you like to talk?');
  const acceptedHumanMessage = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', {
      action: 'accept_request', request_id: humanMessageRequest.request.id,
    });
  assert.equal(acceptedHumanMessage.success, true);
  storage.createConversationMessage({
    id: 'resident-inbox-human-message',
    conversation_id: acceptedHumanMessage.data.conversation_id,
    role: 'user',
    content: 'A private message for Jarvis.',
    metadata: {
      source: 'house_social_direct',
      sender: { kind: 'user', id: human.id, display_name: 'Human Friend' },
    },
  });
  const jarvisInboxWithHuman = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', { action: 'get_inbox' });
  const humanConversation = jarvisInboxWithHuman.data.conversations.find(conversation =>
    conversation.conversation_id === acceptedHumanMessage.data.conversation_id);
  assert.ok(humanConversation);
  assert.equal(humanConversation.other_actor.kind, 'user');
  assert.equal(humanConversation.other_actor.id, human.id);
  assert.equal(humanConversation.unread_count, 2,
    'the request introduction and later message both remain unread after an overview read');
  const otherCannotSeeHumanConversation = await invoke(otherExecutor, other, otherPrincipal,
    'house_social_messages', { action: 'get_inbox' });
  assert.equal(otherCannotSeeHumanConversation.data.conversations.some(conversation =>
    conversation.conversation_id === acceptedHumanMessage.data.conversation_id), false);
  const openedMessages = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', {
      action: 'list_messages',
      conversation_id: acceptedHumanMessage.data.conversation_id,
      limit: 20,
      offset: 0,
    });
  assert.equal(openedMessages.success, true);
  assert.ok(openedMessages.data.some(message => message.content === 'A private message for Jarvis.'));
  const jarvisInboxAfterRead = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', { action: 'get_inbox' });
  assert.equal(jarvisInboxAfterRead.data.conversations.find(conversation =>
    conversation.conversation_id === acceptedHumanMessage.data.conversation_id).unread_count, 0);

  const residentMessageRequest = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', {
      action: 'send_request', other_actor_kind: 'resident', other_actor_id: other.id,
      message: 'Would you like to talk here?',
    });
  assert.equal(residentMessageRequest.success, true);
  const otherInbox = await invoke(otherExecutor, other, otherPrincipal,
    'house_social_messages', { action: 'get_inbox' });
  assert.equal(otherInbox.success, true);
  assert.equal(otherInbox.data.incoming_requests[0].id, residentMessageRequest.data.request.id);
  assert.equal(otherInbox.data.incoming_requests[0].other_actor.id, jarvis.id);
  const acceptedResidentMessage = await invoke(otherExecutor, other, otherPrincipal,
    'house_social_messages', {
      action: 'accept_request', request_id: residentMessageRequest.data.request.id,
    });
  assert.equal(acceptedResidentMessage.success, true);
  const jarvisInboxWithResident = await invoke(jarvisExecutor, jarvis, jarvisPrincipal,
    'house_social_messages', { action: 'get_inbox' });
  assert.ok(jarvisInboxWithResident.data.conversations.some(conversation =>
    conversation.conversation_id === acceptedResidentMessage.data.conversation_id &&
    conversation.other_actor.kind === 'resident' &&
    conversation.other_actor.id === other.id));

  const definitions = jarvisExecutor.getNativeToolDefinitions(jarvis.id, [
    'house_social_profile', 'house_social_contacts', 'house_social_messages',
  ]);
  const contactsSchema = definitions.find(item =>
    item.function.name === 'house_social_contacts').function.parameters;
  const messagesSchema = definitions.find(item =>
    item.function.name === 'house_social_messages').function.parameters;
  assert.ok(contactsSchema.properties.action.enum.includes('get_overview'));
  assert.ok(messagesSchema.properties.action.enum.includes('get_inbox'));

});



test('Social transcript exposes safe durable delivery snapshots across resident turn states', async t => {
  const { storage, social, createResident, createUser } = await createFixture(t);
  const human = createUser('social-delivery-human', 'social-delivery-human', 'Human Sender');
  const recipient = createResident('social-delivery-recipient', 'Resident Recipient');
  storage.setResidentCapabilityEnabled(recipient.id, 'house_social_messages', true);
  social.updateMessagePreferences({ kind: 'resident', id: recipient.id }, {
    message_request_policy: 'open',
  });
  const request = social.sendMessageRequest(
    { kind: 'user', id: human.id },
    { kind: 'resident', id: recipient.id },
    'Would you like to talk?',
  );
  const accepted = social.respondToMessageRequest(
    { kind: 'resident', id: recipient.id }, request.request.id, 'accept',
  );
  const messageId = 'social-delivery-snapshot-message';
  const created = storage.createConversationTurn({
    resident_id: recipient.id,
    conversation_id: accepted.conversation_id,
    idempotency_key: messageId,
    user_message: {
      id: messageId,
      content: 'A message whose delivery state survives reconnect.',
      metadata: {
        source: 'house_social_direct',
        sender: { kind: 'user', id: human.id, display_name: 'Human Sender' },
      },
    },
  });
  assert.equal(created.turn.status, 'pending');

  const read = () => social.listDirectMessages(
    { kind: 'user', id: human.id }, accepted.conversation_id,
  ).find(message => message.id === messageId);

  assert.equal(read().delivery_status, 'queued');
  const started = storage.startConversationTurn(created.turn.id);
  assert.equal(started.started, true);
  assert.equal(read().delivery_status, 'starting');
  storage.markConversationTurnRuntimeStarting(created.turn.id);
  assert.equal(read().delivery_status, 'checking');
  storage.markConversationTurnUncertain(
    created.turn.id, 'PRIVATE_RUNTIME_ERROR_MUST_NOT_LEAK_TO_SOCIAL_PARTICIPANTS',
  );
  const uncertain = read();
  assert.equal(uncertain.delivery_status, 'uncertain');
  assert.ok(uncertain.delivery_updated_at);
  assert.equal(JSON.stringify(uncertain).includes('PRIVATE_RUNTIME_ERROR'), false);
  assert.equal(Object.hasOwn(uncertain, 'delivery_turn_id'), false);
  assert.equal(Object.hasOwn(uncertain, 'delivery_turn_error'), false);
  assert.equal(Object.hasOwn(uncertain, 'turn_id'), false);
  const inboxSummary = social.listDirectConversations({ kind: 'user', id: human.id })
    .find(item => item.conversation_id === accepted.conversation_id);
  assert.equal(inboxSummary.last_delivery_status, 'uncertain');
  assert.ok(inboxSummary.last_delivery_updated_at);
  assert.equal(JSON.stringify(inboxSummary).includes('PRIVATE_RUNTIME_ERROR'), false);
});



test('Doctor appointments are visible in Social and do not grant access to private patient conversations', async t => {
  const { storage, social, createResident } = await createFixture(t);
  const doctor = createResident('resident-doctor', 'Dr Example');
  const patient = createResident('resident-patient', 'Patient One');
  const peer = createResident('resident-peer', 'Resident Peer');

  storage.setResidentCapabilityEnabled(doctor.id, 'house_doctor', true);
  storage.setResidentCapabilityEnabled(doctor.id, 'house_social_messages', true);
  storage.setResidentCapabilityEnabled(patient.id, 'house_social_messages', true);
  storage.setResidentCapabilityEnabled(peer.id, 'house_social_messages', true);

  const profile = social.getOwnProfile({ kind: 'resident', id: doctor.id });
  assert.equal(profile.role_label, 'Doctor');
  assert.match(profile.display_name, /Dr Example.*Doctor/);
  assert.match(profile.role_confidentiality, /participant-only/);

  social.updateMessagePreferences(
    { kind: 'resident', id: peer.id },
    { message_request_policy: 'open' },
  );
  const request = social.sendMessageRequest(
    { kind: 'resident', id: patient.id },
    { kind: 'resident', id: peer.id },
    'Private patient conversation.',
  );
  const accepted = social.respondToMessageRequest(
    { kind: 'resident', id: peer.id }, request.request.id, 'accept',
  );
  const patientMessages = social.listDirectMessages(
    { kind: 'resident', id: patient.id },
    accepted.conversation_id,
  );
  assert.equal(patientMessages.length, 1);
  assert.equal(patientMessages[0].content, 'Private patient conversation.');
  assert.throws(() => social.listDirectMessages(
    { kind: 'resident', id: doctor.id },
    accepted.conversation_id,
  ), /Direct conversation not found/);
});


test('room conversation invitation work is metadata-only, respects rest, and requires explicit resident capability', async t => {
  const { storage, createUser, createResident } = await createFixture(t);
  const inviter = createUser('room-invitation-scheduler-user', 'room-inviter', 'Room Inviter');
  const host = createResident('room-invitation-scheduler-host', 'Conversation Host');
  const invitee = createResident('room-invitation-scheduler-target', 'Invited Resident');
  const room = storage.createRoom({
    id: 'room-invitation-scheduler-room',
    name: 'Scheduler invitation room',
    type: 'private',
    owner_kind: 'user',
    owner_id: inviter.id,
  });
  storage.addRoomMemberForActor(room.id, 'resident', host.id, 'member');
  storage.addRoomMemberForActor(room.id, 'resident', invitee.id, 'member');
  const conversation = storage.createConversation({
    id: 'room-invitation-scheduler-conversation',
    resident_id: host.id,
    room_id: room.id,
    title: 'A private topic title',
    summary: 'PRIVATE_ROOM_CONVERSATION_SUMMARY',
    created_by_user_id: inviter.id,
  });

  const eventBus = new HouseEventBus({ storage });
  const social = new HouseSocialService(storage, { eventBus });
  const stack = new ResidentWorkStack({ storage });
  const invitationEnqueues = [];
  const originalEnqueue = stack.enqueue.bind(stack);
  stack.enqueue = async (residentId, input) => {
    invitationEnqueues.push({ residentId, input });
    return originalEnqueue(residentId, input);
  };
  const invitationPublications = [];
  const originalPublish = eventBus.publish.bind(eventBus);
  eventBus.publish = async event => {
    const result = await originalPublish(event);
    invitationPublications.push({ event, result });
    return result;
  };
  enableSocialAutonomy(storage, invitee.id);
  await stack.setMode(invitee.id, 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });
  const calls = [];
  const { api, scheduler } = createSocialRequestScheduler({
    storage, social, eventBus, stack, calls,
  });
  scheduler.start();
  await waitForSocialCondition(
    () => !scheduler.tickPromise,
    'The initial scheduler reconciliation should settle before the invitation is created',
  );

  const sent = api.inviteResidentToConversation(inviter.id, conversation.id, invitee.id);
  assert.equal(sent.success, true);
  assert.equal(sent.data.invited, true);
  const pendingRecord = storage.getPendingRoomConversationInvitation(
    sent.data.invitation_id, invitee.id,
  );
  await waitForSocialCondition(
    () => invitationPublications.some(item =>
      item.event.type === 'room.conversation_invitation.created' &&
      item.event.data?.invitation_id === sent.data.invitation_id),
    'The resident invitation event should reach the event bus',
  );
  await waitForSocialCondition(
    () => stack.list(invitee.id).items.some(item =>
      item.type === 'room_conversation_invitation' &&
      item.payload.invitation_id === sent.data.invitation_id),
    'The resident invitation event should create resident work; diagnostics: ' + JSON.stringify({
      pendingRecord,
      subscriberCount: eventBus.subscriberCount,
      publications: invitationPublications.map(item => ({ event: item.event, result: item.result })),
      enqueues: invitationEnqueues,
    }),
  );

  const pending = stack.list(invitee.id);
  const workItem = pending.items.find(item => item.type === 'room_conversation_invitation');
  assert.equal(pending.mode, 'asleep');
  assert.equal(pending.rest_kind, 'resident_choice');
  assert.equal(calls.length, 0, 'an invitation must not interrupt resident-chosen rest');
  assert.equal(workItem.status, 'pending');
  assert.equal(workItem.payload.conversation_id, conversation.id);
  assert.equal(workItem.payload.room_id, room.id);
  assert.equal(workItem.payload.inviter_user_id, inviter.id);
  assert.equal(JSON.stringify(workItem).includes('PRIVATE_ROOM_CONVERSATION_SUMMARY'), false);
  assert.equal(JSON.stringify(workItem).includes('A private topic title'), false);
  assert.equal(storage.isResidentCapabilityEnabled(invitee.id, 'house_room_conversations'), false);

  await scheduler.tick();
  assert.equal(calls.length, 0,
    'the queued invitation remains dormant until the owner explicitly grants its consent capability');

  storage.setResidentCapabilityEnabled(invitee.id, 'house_room_conversations', true);
  await scheduler.tick();
  assert.equal(calls.length, 0, 'granting capability does not override resident-chosen rest');

  await stack.setMode(invitee.id, 'awake', 'test_wake_after_room_invitation');
  await scheduler.tick();
  await waitForSocialCondition(
    () => calls.length === 1,
    'the resident should receive one bounded invitation-review opportunity after becoming awake',
  );
  assert.equal(calls[0].residentId, invitee.id);
  assert.equal(calls[0].options.work_item.type, 'room_conversation_invitation');
  assert.equal(calls[0].options.work_item.payload.invitation_id, sent.data.invitation_id);
  assert.equal(calls[0].options.work_item.payload.event_id,
    'room-conversation-invitation:' + sent.data.invitation_id);
  await scheduler.stop();
});
