import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseEventBus } from '../src/events/house-event-bus.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';
import { ResidentSnapshotCoordinator } from '../src/continuity/resident-snapshot-coordinator.js';

async function createFixture(t, {
  short = false,
  brokerMode = 'success',
  lifecycleReason = null,
  terminalEventType = 'turn.completed',
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'house-snapshot-coordinator-'));
  const databasePath = join(directory, 'house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const residentId = 'snapshot-resident';
  storage.createResident({
    id: residentId,
    name: 'Snapshot Resident',
    system_prompt: 'You are a careful House resident.',
    state: {},
  });
  if (lifecycleReason) {
    storage.updateResidentAutonomySettings(residentId, {
      lifecycle: { reason: lifecycleReason },
    });
  }
  const conversation = storage.createConversation({
    id: 'snapshot-owner-conversation',
    resident_id: residentId,
    summary: 'A private owner conversation.',
  });
  const otherConversation = storage.createConversation({
    id: 'snapshot-other-private-conversation',
    resident_id: residentId,
    summary: 'A different private thread belonging to the same resident.',
  });
  storage.createConversationMessage({
    id: 'snapshot-other-thread-message',
    conversation_id: otherConversation.id,
    role: 'assistant',
    content: 'OTHER_THREAD_PRIVATE_SENTINEL',
  });
  storage.addAgencyActivity({
    id: 'snapshot-safe-activity',
    resident_id: residentId,
    activity_type: 'note',
    status: 'recorded',
    summary: 'Verified a useful project result.',
    details: { raw_tool_output: 'SNAPSHOT_PRIVATE_RAW_DETAIL_SENTINEL' },
  });
  const turnId = 'snapshot-owner-message';
  const userMessageId = turnId;
  const assistantMessageId = 'snapshot-assistant-message';
  const userContent = short
    ? 'Hey there.'
    : 'We decided to preserve the verified project result and use the same approach in the next phase.';
  const assistantContent = short
    ? 'Hello.'
    : ('The implementation established a durable project boundary, preserved the current source records, and verified the expected behavior. '.repeat(9));
  storage.createConversationTurn({
    resident_id: residentId,
    conversation_id: conversation.id,
    idempotency_key: 'snapshot-owner-request',
    user_message: {
      id: userMessageId,
      content: userContent,
      metadata: { source: 'owner-chat' },
    },
  });
  assert.equal(storage.startConversationTurn(turnId).started, true);
  const completed = storage.completeConversationTurn(turnId, {
    id: assistantMessageId,
    content: assistantContent,
  });
  assert.equal(completed.turn.status, 'completed');
  // Simulate the durable journal left by the previous House process. The
  // startup-only coordinator consumes this record; it does not watch live turns.
  storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: 'snapshot-terminal-event',
    type: terminalEventType,
    turn_id: turnId,
    resident_id: residentId,
    conversation_id: conversation.id,
    occurred_at: new Date().toISOString(),
    source: { kind: 'house', adapter_id: 'test-previous-runtime' },
    data: {},
  });

  const inferenceScheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const turnCoordinator = new HouseTurnCoordinator({ inferenceScheduler });
  let brokerCalls = 0;
  const broker = {
    execute: async (request, options = {}) => {
      brokerCalls += 1;
      assert.equal(request.tools.length, 0, 'snapshot inference must not receive tools');
      assert.equal(options.lane, 'dreaming', 'snapshot inference must use the background lane');
      assert.equal(
        request.messages[1].content.includes('SNAPSHOT_PRIVATE_RAW_DETAIL_SENTINEL'),
        false,
        'arbitrary activity details must not enter the snapshot prompt',
      );
      assert.equal(
        request.messages[1].content.includes('OTHER_THREAD_PRIVATE_SENTINEL'),
        false,
        'a resident snapshot must not blend a different private conversation into this thread',
      );
      assert.equal(storage.getConversationTurn(request.turn_id)?.status, 'running');
      if (brokerMode === 'yield') {
        assert.equal(turnCoordinator.requestCooperativeYield(residentId, 'human_interaction'), true);
      }
      if (brokerMode === 'fail') throw new Error('snapshot inference test failure');
      options.onEvent?.({
        type: 'content.delta',
        data: {
          text: JSON.stringify({
            should_snapshot: true,
            evidence_ids: ['message:' + assistantMessageId],
            payload: {
              objective: 'Preserve the verified project result.',
              progress: 'The first implementation phase is complete.',
              milestones: ['The core storage path is durable.'],
              findings: ['Snapshot generation is independent of the owner turn.'],
              decisions: ['Continue with scoped context restoration.'],
              approach: 'Use a bounded, event-driven background operation.',
              unresolved_questions: ['Complete the migration and recovery tests.'],
              blockers: [],
              next_action: 'Finish serial CI validation.',
            },
          }),
        },
      });
      return { status: 'completed' };
    },
  };
  const eventBus = new HouseEventBus({ storage });
  const coordinator = new ResidentSnapshotCoordinator({
    storage,
    eventBus,
    broker,
    model: 'ollama/test-model',
    turnCoordinator,
    debounceMs: 0,
    retryMs: 60_000,
    getTemporalContext: () => ({ timestamp_utc: '2026-12-20T20:00:00.000Z' }),
  });
  await coordinator.start();
  assert.equal(eventBus.subscriberCount, 0,
    'semantic snapshots must not subscribe to live runtime activity');
  t.after(async () => {
    await coordinator.stop();
    turnCoordinator.close();
    if (storage.db) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    storage, eventBus, coordinator, turnCoordinator, residentId, conversation,
    turnId, assistantMessageId, brokerCalls: () => brokerCalls,
  };
}

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const details = typeof message === 'function' ? message() : message;
  assert.fail(details);
}

test('a meaningful completed turn generates a private, scoped snapshot without altering the owner turn', async t => {
  const fixture = await createFixture(t);
  await waitFor(
    () => fixture.storage.getLatestResidentSnapshot(fixture.residentId),
    () => 'snapshot worker did not persist the semantic snapshot: ' +
      JSON.stringify({
        stats: fixture.coordinator.getStats(),
        requests: fixture.storage.listResidentSnapshotRequests({ status: 'pending' }),
        failed: fixture.storage.listResidentSnapshotRequests({ status: 'failed' }),
        turns: fixture.storage.listConversations(fixture.residentId, { includeAutonomy: true })
          .map(item => ({ id: item.id, kind: item.kind })),
      }),
  );
  await fixture.coordinator.waitForIdle();

  const turn = fixture.storage.getConversationTurn(fixture.turnId);
  const snapshot = fixture.storage.getLatestResidentSnapshot(fixture.residentId);
  assert.equal(turn.status, 'completed');
  assert.equal(snapshot.payload.objective, 'Preserve the verified project result.');
  assert.equal(snapshot.trigger_type, 'discovery', 'House owns the trigger classification');
  assert.equal(snapshot.pinned, false, 'automatic model output cannot create pinned manual snapshots');
  assert.deepEqual(snapshot.source_refs.conversation_ids, [fixture.conversation.id]);
  assert.deepEqual(snapshot.source_refs.message_ids, [fixture.assistantMessageId]);
  assert.equal(snapshot.source_event_ids.length, 1);
  assert.equal(fixture.brokerCalls(), 1);

  const settings = fixture.storage.getResidentAutonomySettings(fixture.residentId);
  const internalConversation = fixture.storage.getConversation(settings.snapshot_conversation_id);
  const internalMessages = fixture.storage.listConversationMessages(internalConversation.id, { limit: 10 });
  assert.equal(internalMessages.length, 2);
  assert.equal(internalMessages[1].content.includes('Preserve the verified project result.'), false,
    'raw snapshot payload must not be copied into the lifecycle transcript');
  assert.equal(internalMessages[1].metadata.snapshot_lifecycle, true);
  assert.equal(fixture.storage.getApplicableResidentSnapshot(
    fixture.residentId, { conversation_id: fixture.conversation.id },
  )?.id, snapshot.id);
});

test('a human interaction safely yields background snapshot inference and leaves its request pending', async t => {
  const fixture = await createFixture(t, { brokerMode: 'yield' });
  await publishTerminal(fixture);
  await waitFor(
    () => fixture.coordinator.getStats().yielded === 1,
    () => 'snapshot worker did not yield to the human interaction: ' +
      JSON.stringify({
        stats: fixture.coordinator.getStats(),
        requests: fixture.storage.listResidentSnapshotRequests({ status: 'pending' }),
        failed: fixture.storage.listResidentSnapshotRequests({ status: 'failed' }),
      }),
  );
  await fixture.coordinator.waitForIdle();

  assert.equal(fixture.storage.getConversationTurn(fixture.turnId).status, 'completed');
  assert.equal(fixture.storage.getLatestResidentSnapshot(fixture.residentId), null);
  const pending = fixture.storage.listResidentSnapshotRequests({ status: 'pending' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempt_count, 0, 'a cooperative yield does not consume a generation retry');
  const settings = fixture.storage.getResidentAutonomySettings(fixture.residentId);
  const internalConversation = fixture.storage.getConversation(settings.snapshot_conversation_id);
  const internalMessages = fixture.storage.listConversationMessages(internalConversation.id, { limit: 10 });
  assert.equal(internalMessages[1].metadata.snapshot_yielded, true);
});

test('routine short conversation endings do not invoke background inference', async t => {
  const fixture = await createFixture(t, { short: true });
  await publishTerminal(fixture);
  await fixture.coordinator.waitForIdle();
  assert.equal(fixture.brokerCalls(), 0);
  assert.equal(fixture.storage.listResidentSnapshotRequests({ status: 'pending' }).length, 0);
  assert.equal(fixture.coordinator.getStats().snapshots_created, 0);
});

test('uncertain snapshots resume only after reconciliation and wake their deferred timer', async t => {
  const fixture = await createFixture(t, {
    lifecycleReason: 'provider_outcome_uncertain',
    terminalEventType: 'turn.uncertain',
  });
  await waitFor(
    () => fixture.storage.listResidentSnapshotRequests({ status: 'pending' })
      .some(request => request.trigger_type === 'recovery' &&
        String(request.last_error || '').includes('reconciliation')),
    () => 'uncertain snapshot request was not held for reconciliation: ' +
      JSON.stringify({
        stats: fixture.coordinator.getStats(),
        pending: fixture.storage.listResidentSnapshotRequests({ status: 'pending' }),
        failed: fixture.storage.listResidentSnapshotRequests({ status: 'failed' }),
      }),
  );
  await fixture.coordinator.waitForIdle();
  assert.equal(fixture.brokerCalls(), 0, 'uncertain outcomes must not be summarized as settled work');
  assert.equal(fixture.storage.getLatestResidentSnapshot(fixture.residentId), null);
  const [request] = fixture.storage.listResidentSnapshotRequests({ status: 'pending' });
  assert.equal(request.trigger_type, 'recovery');
  assert.equal(request.attempt_count, 0, 'a recovery hold does not consume a generation retry');

  const autonomy = fixture.storage.getResidentAutonomySettings(fixture.residentId);
  fixture.storage.updateResidentAutonomySettings(fixture.residentId, {
    ...autonomy,
    lifecycle: { ...autonomy.lifecycle, reason: 'provider_outcome_reconciled' },
  });
  await fixture.eventBus.publish({
    schema_version: 1,
    event_id: 'snapshot-recovery-resolved',
    type: 'resident.lifecycle.changed',
    turn_id: null,
    resident_id: fixture.residentId,
    occurred_at: new Date().toISOString(),
    source: { kind: 'house', adapter_id: 'test-recovery' },
    data: { lifecycle: { mode: 'awake', phase: 'idle', reason: 'provider_outcome_reconciled' } },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fixture.brokerCalls(), 0,
    'a live lifecycle event must not trigger semantic snapshot inference');
  assert.equal(fixture.storage.listResidentSnapshotRequests({ status: 'pending' }).length, 1,
    'the deferred snapshot remains durable until the next restart catch-up');

  // A subsequent start represents the next House process. It recovers and
  // consumes the durable gap once the provider uncertainty has been resolved.
  await fixture.coordinator.stop();
  await fixture.coordinator.start();
  await waitFor(
    () => fixture.storage.getLatestResidentSnapshot(fixture.residentId),
    'the next restart did not resume the deferred continuity snapshot',
  );
  await fixture.coordinator.waitForIdle();
  assert.equal(fixture.brokerCalls(), 1);
  assert.equal(fixture.storage.getLatestResidentSnapshot(fixture.residentId).trigger_type, 'recovery');
});
