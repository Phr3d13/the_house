import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';

async function createFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'house-turns-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  storage.createResident({ id: 'resident-turn-test', name: 'Turn Test', system_prompt: 'Test resident', state: {} });
  storage.createConversation({ id: 'conversation-turn-test', resident_id: 'resident-turn-test' });
  t.after(async () => { await storage.close(); await rm(dir, { recursive: true, force: true }); });
  return storage;
}

test('conversation turn persistence is atomic, idempotent, and terminally recorded', async (t) => {
  const storage = await createFixture(t);
  const input = {
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'client-turn-001',
    user_message: { id: 'user-turn-001', content: 'Hello', metadata: { source: 'test' } },
  };
  const first = storage.createConversationTurn(input);
  assert.equal(first.created, true);
  assert.equal(first.turn.status, 'pending');
  assert.equal(first.user_message.content, 'Hello');

  const retry = storage.createConversationTurn({
    ...input,
    user_message: { id: 'different-retry-id', content: 'Hello', metadata: { source: 'retry' } },
  });
  assert.equal(retry.created, false);
  assert.equal(retry.turn.id, first.turn.id);
  assert.equal(storage.listConversationMessages('conversation-turn-test').length, 1);

  assert.throws(() => storage.createConversationTurn({
    ...input, user_message: { id: 'different-content-id', content: 'Different payload' },
  }), /Idempotency key was already used/);

  const started = storage.startConversationTurn(first.turn.id);
  assert.equal(started.started, true);
  assert.equal(storage.startConversationTurn(first.turn.id).started, false);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 1);
  assert.deepEqual(
    storage.listActiveConversationTurns('conversation-turn-test').map(turn => turn.id),
    [first.turn.id],
  );

  const completed = storage.completeConversationTurn(first.turn.id, {
    id: 'assistant-turn-001', content: 'Hello back', metadata: { reply_to_message_id: 'user-turn-001' },
  });
  assert.equal(completed.turn.status, 'completed');
  assert.equal(completed.turn.assistant_message_id, 'assistant-turn-001');
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 0);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 2);
  assert.equal(storage.listConversationMessages('conversation-turn-test').length, 2);
  assert.equal(storage.getConversationTurn(first.turn.id).status, 'completed');
});

test('pending and running turns can be explicitly recovered as interrupted', async (t) => {
  const storage = await createFixture(t);
  const pending = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'pending-turn',
    user_message: { id: 'pending-user-message', content: 'Not started' },
  });
  const running = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'running-turn',
    user_message: { id: 'running-user-message', content: 'Interrupted while running' },
  });
  storage.startConversationTurn(running.turn.id);
  assert.equal(storage.recoverInterruptedConversationTurns(), 2);
  assert.equal(storage.getConversationTurn(pending.turn.id).status, 'interrupted');
  assert.equal(storage.getConversationTurn(running.turn.id).status, 'interrupted');
  assert.match(storage.getConversationTurn(running.turn.id).error, /Server restarted/);
  assert.equal(storage.recoverInterruptedConversationTurns(), 0);
});

test('a failed turn remains durable and cannot be restarted by a retry', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'failed-turn',
    user_message: { id: 'failed-user-message', content: 'Fail safely' },
  });
  storage.startConversationTurn(created.turn.id);
  const failed = storage.failConversationTurn(created.turn.id, 'Runtime unavailable');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Runtime unavailable');
  assert.equal(storage.startConversationTurn(created.turn.id).started, false);
});

test('uncertain running turns retain their evidence and record restart reconciliation', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'uncertain-restart-turn',
    user_message: { id: 'uncertain-restart-user', content: 'Runtime may still be processing' },
  });
  storage.startConversationTurn(created.turn.id);
  const uncertain = storage.markConversationTurnUncertain(
    created.turn.id,
    'Stream disconnected; cancellation was not confirmed. Observed runtime run IDs: run-123.',
  );
  assert.equal(uncertain.status, 'running');
  assert.match(uncertain.error, /run-123/);
  assert.match(storage.listActiveConversationTurns('conversation-turn-test')[0].error, /run-123/);
  assert.equal(storage.recoverInterruptedConversationTurns(), 1);
  const recovered = storage.getConversationTurn(created.turn.id);
  assert.equal(recovered.status, 'interrupted');
  assert.match(recovered.error, /run-123/);
  assert.match(recovered.error, /server restarted before runtime outcome was reconciled/i);
});


test('resident-scoped active turn lookup includes uncertain running turns', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'resident-active-uncertain',
    user_message: { id: 'resident-active-uncertain-message', content: 'Keep resident history' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.markConversationTurnUncertain(created.turn.id, 'Backend cancellation was not confirmed');
  const active = storage.listActiveConversationTurnsForResident('resident-turn-test');
  assert.equal(active.length, 1);
  assert.equal(active[0].id, created.turn.id);
  assert.equal(active[0].status, 'running');
  assert.match(active[0].error, /not confirmed/);
});
