import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';

async function createFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-shared-conversations-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  for (const [id, name] of [
    ['resident-a', 'Resident A'],
    ['resident-b', 'Resident B'],
    ['resident-outsider', 'Outsider'],
  ]) {
    storage.createResident({ id, name, system_prompt: 'Test resident', state: {} });
  }
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { storage, api: new HouseAPI(storage) };
}

test('residents can create and list House-owned relationships without exposing private memory', async (t) => {
  const { api, storage } = await createFixture(t);

  const created = api.createRelationship('resident-a', {
    other_resident_id: 'resident-b',
    relationship_type: 'collaborator',
  });
  assert.equal(created.success, true);
  assert.equal(created.data.relationship_type, 'collaborator');
  assert.equal(created.data.resident_a_id, 'resident-a');
  assert.equal(created.data.resident_b_id, 'resident-b');

  const fromA = api.listRelationships('resident-a');
  const fromB = api.listRelationships('resident-b');
  assert.equal(fromA.data.length, 1);
  assert.equal(fromB.data.length, 1);
  assert.equal(fromA.data[0].other_resident_id, 'resident-b');
  assert.equal(fromB.data[0].other_resident_id, 'resident-a');

  assert.equal(api.createRelationship('resident-a', { other_resident_id: 'resident-a' }).success, false);
  assert.equal(api.createRelationship('resident-a', { other_resident_id: 'missing-resident' }).success, false);

  storage.createMemory({
    id: 'private-memory-a',
    resident_id: 'resident-a',
    type: 'fact',
    content: 'A private resident fact',
    metadata: {},
  });
  assert.equal(storage.listMemories('resident-b').length, 0);
});

test('shared conversations enforce membership for reads and writes', async (t) => {
  const { api, storage } = await createFixture(t);

  const created = api.createSharedConversation('resident-a', {
    title: 'Project discussion',
    member_resident_ids: ['resident-b'],
  });
  assert.equal(created.success, true);
  const conversationId = created.data.id;
  assert.deepEqual(
    created.data.members.map(member => member.resident_id).sort(),
    ['resident-a', 'resident-b'],
  );

  const posted = api.addSharedMessage('resident-a', conversationId, { content: 'A shared opening message.' });
  assert.equal(posted.success, true);
  assert.equal(posted.data.sender_resident_id, 'resident-a');

  const reply = api.addSharedMessage('resident-b', conversationId, { content: 'A reply from B.' });
  assert.equal(reply.success, true);

  const historyA = api.listSharedMessages('resident-a', conversationId);
  const historyB = api.listSharedMessages('resident-b', conversationId);
  assert.equal(historyA.success, true);
  assert.equal(historyB.success, true);
  assert.deepEqual(historyA.data.map(message => message.content), [
    'A shared opening message.',
    'A reply from B.',
  ]);

  assert.equal(api.getSharedConversation('resident-outsider', conversationId).success, false);
  assert.equal(api.listSharedMessages('resident-outsider', conversationId).success, false);
  assert.equal(api.addSharedMessage('resident-outsider', conversationId, {
    content: 'This must not enter the conversation.',
  }).success, false);
  assert.equal(storage.listSharedMessages(conversationId, 'resident-outsider'), null);

  const outsiderList = api.listSharedConversations('resident-outsider');
  assert.equal(outsiderList.success, true);
  assert.equal(outsiderList.data.length, 0);
});

test('shared conversation creation rejects unknown members before creating a record', async (t) => {
  const { api, storage } = await createFixture(t);

  const result = api.createSharedConversation('resident-a', {
    title: 'Invalid membership',
    member_resident_ids: ['resident-b', 'not-a-resident'],
  });
  assert.equal(result.success, false);
  assert.equal(api.listSharedConversations('resident-a').data.length, 0);
  assert.equal(api.listSharedConversations('resident-b').data.length, 0);
});

test('only the shared conversation owner can archive it, and archived conversations reject new messages', async (t) => {
  const { api, storage } = await createFixture(t);
  const created = api.createSharedConversation('resident-a', {
    title: 'Release planning',
    member_resident_ids: ['resident-b'],
  });
  assert.equal(created.success, true);
  const conversationId = created.data.id;

  const denied = api.archiveSharedConversation('resident-b', conversationId);
  assert.equal(denied.success, false);
  assert.equal(storage.getSharedConversation(conversationId).status, 'active');

  const archived = api.archiveSharedConversation('resident-a', conversationId);
  assert.equal(archived.success, true);
  assert.equal(archived.data.status, 'archived');

  const post = api.addSharedMessage('resident-b', conversationId, {
    content: 'This must be rejected after archival.',
  });
  assert.equal(post.success, false);
  assert.equal(storage.listSharedMessages(conversationId, 'resident-b').length, 0);

  const repeat = api.archiveSharedConversation('resident-a', conversationId);
  assert.equal(repeat.success, false);
});


test('conversation owner can revoke a member without deleting shared history', async (t) => {
  const { api, storage } = await createFixture(t);
  const created = api.createSharedConversation('resident-a', {
    title: 'Private project room',
    member_resident_ids: ['resident-b'],
  });
  assert.equal(created.success, true);
  const conversationId = created.data.id;

  api.addSharedMessage('resident-a', conversationId, { content: 'Original shared context.' });
  api.addSharedMessage('resident-b', conversationId, { content: 'Member contribution.' });

  const denied = api.removeSharedConversationMember('resident-b', conversationId, 'resident-a');
  assert.equal(denied.success, false);
  assert.equal(storage.isSharedConversationMember(conversationId, 'resident-b'), true);

  const selfRemoval = api.removeSharedConversationMember('resident-a', conversationId, 'resident-a');
  assert.equal(selfRemoval.success, false);
  assert.equal(storage.isSharedConversationMember(conversationId, 'resident-a'), true);

  const removed = api.removeSharedConversationMember('resident-a', conversationId, 'resident-b');
  assert.equal(removed.success, true);
  assert.deepEqual(
    removed.data.members.map(member => member.resident_id),
    ['resident-a'],
  );

  assert.equal(api.getSharedConversation('resident-b', conversationId).success, false);
  assert.equal(api.listSharedMessages('resident-b', conversationId).success, false);
  assert.equal(api.addSharedMessage('resident-b', conversationId, {
    content: 'A revoked member cannot write.',
  }).success, false);
  assert.equal(storage.listSharedMessages(conversationId, 'resident-b'), null);

  // Revocation removes access, not the historical contribution or message.
  const remainingHistory = api.listSharedMessages('resident-a', conversationId);
  assert.equal(remainingHistory.success, true);
  assert.deepEqual(remainingHistory.data.map(message => message.content), [
    'Original shared context.',
    'Member contribution.',
  ]);
  assert.equal(storage.getSharedMessage(remainingHistory.data[1].id).sender_resident_id, 'resident-b');

  const repeat = api.removeSharedConversationMember('resident-a', conversationId, 'resident-b');
  assert.equal(repeat.success, false);
});
