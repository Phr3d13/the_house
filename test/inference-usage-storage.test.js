import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';

async function createStorage(t) {
  const dir = await mkdtemp(join(tmpdir(), 'house-inference-usage-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return storage;
}

test('inference invocation telemetry persists bounded metrics and supports resident/turn/model queries', async t => {
  const storage = await createStorage(t);
  storage.createResident({ id: 'usage-resident', name: 'Usage Resident', system_prompt: 'Test', state: {} });
  const input = {
    request_id: 'usage-request-1',
    turn_id: 'usage-turn-1',
    resident_id: 'usage-resident',
    provider_id: 'ollama',
    model_id: 'qwen3:4b',
    status: 'completed',
    finish_reason: 'stop',
    input_tokens: 120,
    output_tokens: 30,
    total_tokens: 150,
    cached_input_tokens: 10,
    cache_write_tokens: 5,
    reasoning_tokens: 4,
    provider_duration_ms: 9000,
    wall_duration_ms: 9050,
    time_to_first_content_ms: 3500,
    started_at: '2026-12-12T20:00:00.000Z',
    dispatched_at: '2026-12-12T20:00:00.010Z',
    first_content_at: '2026-12-12T20:00:03.510Z',
    finished_at: '2026-12-12T20:00:09.050Z',
  };
  const stored = storage.recordInferenceInvocation(input);
  assert.equal(stored.request_id, input.request_id);
  assert.equal(stored.input_tokens, 120);
  assert.equal(stored.provider_duration_ms, 9000);
  assert.deepEqual(storage.listInferenceInvocations({ resident_id: 'usage-resident' }).map(row => row.turn_id), ['usage-turn-1']);
  assert.equal(storage.listInferenceInvocations({ turn_id: 'usage-turn-1', provider_id: 'ollama', model_id: 'qwen3:4b' }).length, 1);
  const summary = storage.getInferenceUsageSummary({ resident_id: 'usage-resident', provider_id: 'ollama' });
  assert.equal(summary.invocation_count, 1);
  assert.equal(summary.completed_count, 1);
  assert.equal(summary.input_tokens, 120);
  assert.equal(summary.output_tokens, 30);
  assert.equal(summary.total_tokens, 150);
  assert.equal(summary.cached_input_tokens, 10);
  assert.equal(summary.cache_write_tokens, 5);
  assert.equal(summary.average_provider_duration_ms, 9000);
  assert.equal(summary.average_time_to_first_content_ms, 3500);
  const columns = storage.getDatabase().prepare('PRAGMA table_info(inference_invocations)').all().map(row => row.name);
  assert.equal(columns.includes('prompt'), false);
  assert.equal(columns.includes('content'), false);
  assert.equal(columns.includes('messages'), false);
});


test('unresolved provider-attempt listing filters completed history and pages by durable rowid', async t => {
  const storage = await createStorage(t);
  const residentId = 'paged-provider-resident';
  const conversationId = 'paged-provider-conversation';
  storage.createResident({ id: residentId, name: 'Paged Provider Resident', system_prompt: 'Test', state: {} });
  storage.createConversation({ id: conversationId, resident_id: residentId, kind: 'chat' });

  const createAttempt = requestId => {
    const created = storage.createConversationTurn({
      resident_id: residentId,
      conversation_id: conversationId,
      idempotency_key: requestId,
      user_message: { id: requestId, content: requestId },
    });
    storage.startConversationTurn(created.turn.id);
    storage.beginProviderAttempt({
      request_id: requestId,
      turn_id: created.turn.id,
      resident_id: residentId,
      provider_id: 'ollama',
      model_id: 'qwen3:4b',
    });
    storage.finishProviderAttempt({
      request_id: requestId,
      status: 'uncertain',
      error_code: 'inference_cancellation_unconfirmed',
    });
    return created.turn;
  };

  const reviewedTurn = createAttempt('paged-reviewed');
  createAttempt('paged-unresolved-1');
  createAttempt('paged-unresolved-2');
  storage.recordProviderRecoveryReview({
    resident_id: residentId,
    turn_id: reviewedTurn.id,
    request_id: 'paged-reviewed',
    decision: 'confirmed_provider_idle',
    evidence_note: 'Exact provider request was independently confirmed idle.',
  });

  const first = storage.listUnresolvedProviderAttempts({ after_rowid: 0, limit: 1 });
  assert.equal(first.length, 1);
  assert.equal(first[0].request_id, 'paged-unresolved-1');
  assert.ok(Number.isSafeInteger(first[0].journal_rowid));

  const second = storage.listUnresolvedProviderAttempts({
    after_rowid: first[0].journal_rowid,
    limit: 1,
  });
  assert.equal(second.length, 1);
  assert.equal(second[0].request_id, 'paged-unresolved-2');
  assert.ok(second[0].journal_rowid > first[0].journal_rowid);
  assert.deepEqual(
    storage.listUnresolvedProviderAttempts({ after_rowid: second[0].journal_rowid, limit: 1 }),
    [],
  );
});

test('late exact backend-idle confirmation durably settles an uncertain provider attempt', async t => {
  const storage = await createStorage(t);
  const residentId = 'late-idle-resident';
  const conversationId = 'late-idle-conversation';
  const requestId = 'late-idle-request';
  storage.createResident({ id: residentId, name: 'Late Idle Resident', system_prompt: 'Test', state: {} });
  storage.createConversation({ id: conversationId, resident_id: residentId, kind: 'chat' });
  const created = storage.createConversationTurn({
    resident_id: residentId,
    conversation_id: conversationId,
    idempotency_key: requestId,
    user_message: { id: requestId, content: 'Run a long task.' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.beginProviderAttempt({
    request_id: requestId,
    turn_id: created.turn.id,
    resident_id: residentId,
    provider_id: 'ollama',
    model_id: 'qwen4:35b-a3b-bf16',
  });
  storage.markProviderAttemptRunning(requestId);
  storage.finishProviderAttempt({
    request_id: requestId,
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
    wall_duration_ms: 600000,
  });
  storage.recordInferenceInvocation({
    request_id: requestId,
    turn_id: created.turn.id,
    resident_id: residentId,
    provider_id: 'ollama',
    model_id: 'qwen4:35b-a3b-bf16',
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
    wall_duration_ms: 600000,
    started_at: '2026-12-18T21:00:00.000Z',
    dispatched_at: '2026-12-18T21:00:00.010Z',
    finished_at: '2026-12-18T21:10:00.000Z',
  });

  const confirmed = storage.confirmProviderAttemptBackendIdle(requestId);
  assert.equal(confirmed.status, 'cancelled');
  assert.equal(confirmed.error_code, 'backend_idle_confirmed');
  assert.equal(storage.getConversationTurn(created.turn.id).dispatch_state, 'settled');
  const invocation = storage.getInferenceInvocation(requestId);
  assert.equal(invocation.status, 'cancelled');
  assert.equal(invocation.error_code, 'backend_idle_confirmed');
  assert.equal(storage.countUnresolvedProviderModelAttempts({
    provider_id: 'ollama', model_id: 'qwen4:35b-a3b-bf16',
  }), 0);
  assert.equal(storage.confirmProviderAttemptBackendIdle(requestId).status, 'cancelled',
    'late confirmation is idempotent');
});

test('provider/model lane quarantine survives database restart and clears only after exact owner idle reviews', async t => {
  const storage = await createStorage(t);
  const residentId = 'provider-lane-resident';
  const conversationId = 'provider-lane-conversation';
  storage.createResident({ id: residentId, name: 'Provider Lane Resident', system_prompt: 'Test', state: {} });
  storage.createConversation({ id: conversationId, resident_id: residentId, kind: 'chat' });

  const createUncertainAttempt = (requestId, providerId, modelId) => {
    const created = storage.createConversationTurn({
      resident_id: residentId,
      conversation_id: conversationId,
      idempotency_key: requestId,
      user_message: { id: requestId, content: `test request ${requestId}` },
    });
    storage.startConversationTurn(created.turn.id);
    storage.beginProviderAttempt({
      request_id: requestId,
      turn_id: created.turn.id,
      resident_id: residentId,
      provider_id: providerId,
      model_id: modelId,
    });
    storage.markProviderAttemptRunning(requestId);
    storage.finishProviderAttempt({
      request_id: requestId,
      status: 'uncertain',
      error_code: 'inference_cancellation_unconfirmed',
    });
    return created.turn;
  };

  const firstTurn = createUncertainAttempt('lane-uncertain-1', 'ollama', 'qwen3:4b');
  const secondTurn = createUncertainAttempt('lane-uncertain-2', 'ollama', 'qwen3:4b');
  createUncertainAttempt('lane-uncertain-other-model', 'ollama', 'gemma3:4b');
  createUncertainAttempt('lane-uncertain-other-provider', 'worker', 'qwen3:4b');

  const databasePath = storage.databasePath;
  assert.equal(storage.countUnresolvedProviderModelAttempts({
    provider_id: 'ollama', model_id: 'qwen3:4b',
  }), 2);
  await storage.close();

  const restartedStorage = new DatabaseStorage(databasePath);
  await restartedStorage.initialize();
  try {
    assert.equal(restartedStorage.countUnresolvedProviderModelAttempts({
      provider_id: 'ollama', model_id: 'qwen3:4b',
    }), 2, 'unresolved provider/model holds survive a House database reopen');
    assert.equal(restartedStorage.countUnresolvedProviderModelAttempts({
      provider_id: 'ollama', model_id: 'gemma3:4b',
    }), 1);
    assert.equal(restartedStorage.countUnresolvedProviderModelAttempts({
      provider_id: 'worker', model_id: 'qwen3:4b',
    }), 1);

    restartedStorage.recordProviderRecoveryReview({
      resident_id: residentId,
      turn_id: firstTurn.id,
      request_id: 'lane-uncertain-1',
      decision: 'confirmed_provider_idle',
      evidence_note: 'Verified the exact provider request is no longer active.',
    });
    assert.equal(restartedStorage.countUnresolvedProviderModelAttempts({
      provider_id: 'ollama', model_id: 'qwen3:4b',
    }), 1, 'confirming one request must not clear another request on the same lane');

    restartedStorage.recordProviderRecoveryReview({
      resident_id: residentId,
      turn_id: secondTurn.id,
      request_id: 'lane-uncertain-2',
      decision: 'confirmed_provider_idle',
      evidence_note: 'Verified the second exact provider request is no longer active.',
    });
    assert.equal(restartedStorage.countUnresolvedProviderModelAttempts({
      provider_id: 'ollama', model_id: 'qwen3:4b',
    }), 0);
  } finally {
    await restartedStorage.close();
  }
});

test('inference invocation telemetry validates metrics and cascades with resident deletion', async t => {
  const storage = await createStorage(t);
  storage.createResident({ id: 'usage-resident-delete', name: 'Usage Resident', system_prompt: 'Test', state: {} });
  const input = {
    request_id: 'usage-request-delete',
    turn_id: 'usage-turn-delete',
    resident_id: 'usage-resident-delete',
    provider_id: 'ollama',
    model_id: 'qwen3:4b',
    status: 'failed',
    wall_duration_ms: 12,
    started_at: '2026-12-12T20:00:00.000Z',
    finished_at: '2026-12-12T20:00:00.012Z',
  };
  assert.throws(() => storage.recordInferenceInvocation({ ...input, input_tokens: -1 }), /non-negative safe integer/);
  assert.throws(() => storage.recordInferenceInvocation({ ...input, provider_duration_ms: Infinity }), /non-negative finite number/);
  storage.recordInferenceInvocation(input);
  storage.deleteResident('usage-resident-delete');
  assert.equal(storage.getInferenceInvocation('usage-request-delete'), null);
});
