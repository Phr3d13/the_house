import test from 'node:test';
import assert from 'node:assert/strict';
import {
    readActiveResidentId,
    writeActiveResidentId,
    readActiveConversationId,
    writeActiveConversationId,
} from '../src/ui/active-workspace.js';

class MemoryStorage {
    #values = new Map();

    getItem(key) { return this.#values.get(key) ?? null; }
    setItem(key, value) { this.#values.set(key, String(value)); }
    removeItem(key) { this.#values.delete(key); }
}

test('remembers the last resident independently for owner and user sessions', () => {
    const persistent = new MemoryStorage();
    const fallback = new MemoryStorage();

    writeActiveResidentId(persistent, fallback, 'owner', 'resident-a');
    writeActiveResidentId(persistent, fallback, 'user', 'resident-b');

    assert.equal(readActiveResidentId(persistent, fallback, 'owner'), 'resident-a');
    assert.equal(readActiveResidentId(persistent, fallback, 'user'), 'resident-b');
});

test('keeps the legacy null-role storage namespace for local bootstrap sessions', () => {
    const persistent = new MemoryStorage();
    const fallback = new MemoryStorage();

    writeActiveConversationId(persistent, fallback, null, 'resident-a', 'local-conversation');
    assert.equal(persistent.getItem('house.activeConversation.null.resident-a'), 'local-conversation');
    assert.equal(readActiveConversationId(persistent, fallback, null, 'resident-a'), 'local-conversation');
});
test('remembers a separate conversation for each resident and access role', () => {
    const persistent = new MemoryStorage();
    const fallback = new MemoryStorage();

    writeActiveConversationId(persistent, fallback, 'owner', 'resident-a', 'conversation-a');
    writeActiveConversationId(persistent, fallback, 'owner', 'resident-b', 'conversation-b');
    writeActiveConversationId(persistent, fallback, 'user', 'resident-a', 'user-conversation');

    assert.equal(readActiveConversationId(persistent, fallback, 'owner', 'resident-a'), 'conversation-a');
    assert.equal(readActiveConversationId(persistent, fallback, 'owner', 'resident-b'), 'conversation-b');
    assert.equal(readActiveConversationId(persistent, fallback, 'user', 'resident-a'), 'user-conversation');
});

test('migrates an existing session-scoped conversation choice into persistent storage', () => {
    const persistent = new MemoryStorage();
    const session = new MemoryStorage();
    session.setItem('house.activeConversation.owner.resident-a', 'old-conversation');
    session.setItem('house.activeResident.owner', 'resident-a');

    assert.equal(readActiveConversationId(persistent, session, 'owner', 'resident-a'), 'old-conversation');
    assert.equal(readActiveResidentId(persistent, session, 'owner'), 'resident-a');
    assert.equal(persistent.getItem('house.activeConversation.owner.resident-a'), 'old-conversation');
    assert.equal(session.getItem('house.activeConversation.owner.resident-a'), null);
    assert.equal(persistent.getItem('house.activeResident.owner'), 'resident-a');
});

test('falls back to session storage when persistent storage is unavailable', () => {
    const unavailable = {
        getItem() { throw new Error('storage blocked'); },
        setItem() { throw new Error('storage blocked'); },
        removeItem() { throw new Error('storage blocked'); },
    };
    const session = new MemoryStorage();

    writeActiveResidentId(unavailable, session, 'owner', 'resident-a');
    writeActiveConversationId(unavailable, session, 'owner', 'resident-a', 'conversation-a');

    assert.equal(readActiveResidentId(unavailable, session, 'owner'), 'resident-a');
    assert.equal(readActiveConversationId(unavailable, session, 'owner', 'resident-a'), 'conversation-a');
});

test('clears a remembered conversation when a resident has no active thread', () => {
    const persistent = new MemoryStorage();
    const session = new MemoryStorage();

    writeActiveConversationId(persistent, session, 'owner', 'resident-a', 'conversation-a');
    writeActiveConversationId(persistent, session, 'owner', 'resident-a', null);

    assert.equal(readActiveConversationId(persistent, session, 'owner', 'resident-a'), null);
});

test('restores the remembered resident when it still exists, otherwise uses the first available resident', async () => {
    const { resolveResidentSelection } = await import('../src/ui/active-workspace.js');
    const residents = [{ id: 'resident-a' }, { id: 'resident-b' }];

    assert.equal(resolveResidentSelection(residents, 'resident-b').id, 'resident-b');
    assert.equal(resolveResidentSelection(residents, 'deleted-resident').id, 'resident-a');
    assert.equal(resolveResidentSelection([], 'resident-b'), null);
});

test('restores the remembered conversation only while it is still available', async () => {
    const { resolveConversationSelection } = await import('../src/ui/active-workspace.js');
    const conversations = [{ id: 'conversation-a' }, { id: 'conversation-b' }];

    assert.equal(resolveConversationSelection(conversations, 'conversation-b').id, 'conversation-b');
    assert.equal(resolveConversationSelection(conversations, 'deleted-conversation').id, 'conversation-a');
    assert.equal(resolveConversationSelection(conversations, null, 'conversation-b').id, 'conversation-b');
    assert.equal(resolveConversationSelection([], 'conversation-b'), null);
});
