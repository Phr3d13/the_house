import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseStorage } from '../src/storage/index.js';

function makeStorage(conversation, participantStatus = 'accepted') {
  const storage = Object.create(DatabaseStorage.prototype);
  storage.getConversation = id => id === conversation.id ? conversation : null;
  storage.getResident = id => id === 'resident-secondary' ? { id } : null;
  let participantLookups = 0;
  storage.db = {
    prepare(sql) {
      assert.match(sql, /house_conversation_participants/);
      return {
        get() {
          participantLookups += 1;
          return participantStatus === 'accepted' ? { accepted: 1 } : undefined;
        },
      };
    },
  };
  return {
    storage,
    participantLookups: () => participantLookups,
  };
}

test('accepted resident membership authorizes secondary participation in a chat', () => {
  const { storage, participantLookups } = makeStorage({
    id: 'chat-1',
    resident_id: 'resident-primary',
  });

  assert.equal(storage.isConversationParticipant('chat-1', 'resident', 'resident-secondary'), true);
  assert.equal(participantLookups(), 1);
});

test('autonomy conversations never authorize secondary participants, even with a stale accepted row', () => {
  const { storage, participantLookups } = makeStorage({
    id: 'autonomy-1',
    resident_id: 'resident-primary',
    kind: 'autonomy',
  });

  assert.equal(storage.isConversationParticipant('autonomy-1', 'resident', 'resident-secondary'), false);
  assert.equal(storage.isConversationParticipant('autonomy-1', 'user', 'user-1'), false);
  assert.equal(storage.isConversationParticipant('autonomy-1', 'resident', 'resident-primary'), true);
  assert.equal(participantLookups(), 0);
});

test('autonomy conversations reject attempts to add another participant', () => {
  const { storage } = makeStorage({
    id: 'autonomy-1',
    resident_id: 'resident-primary',
    kind: 'autonomy',
  });
  storage.db = {
    prepare() {
      throw new Error('Autonomy participant rejection must happen before database writes');
    },
  };

  assert.throws(() => storage.addConversationParticipant(
    'autonomy-1', 'resident', 'resident-secondary',
  ), /cannot have additional participants/i);
});


test('pending and declined resident invitations are not accepted chat membership', () => {
  for (const status of ['pending', 'declined']) {
    const { storage } = makeStorage({
      id: 'chat-1',
      resident_id: 'resident-primary',
    }, status);

    assert.equal(storage.isConversationParticipant(
      'chat-1', 'resident', 'resident-secondary',
    ), false, `Expected ${status} membership to be denied`);
  }
});

test('primary resident remains the participant for legacy chat conversations', () => {
  const { storage, participantLookups } = makeStorage({
    id: 'chat-1',
    resident_id: 'resident-secondary',
  }, 'declined');

  assert.equal(storage.isConversationParticipant(
    'chat-1', 'resident', 'resident-secondary',
  ), true);
  assert.equal(participantLookups(), 1);
});
