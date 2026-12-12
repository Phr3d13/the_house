import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';

test('work checkpoints persist work-attempt and source-event provenance across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-checkpoint-provenance-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'checkpoint-resident',
    name: 'Checkpoint Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: 'checkpoint-resident',
    intent: 'Investigate durable attempt recovery',
    work_item_id: 'work-item-1',
    active_attempt_key: 'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    session_id: 'session:one',
    attempt_number: 2,
    source_event_ids: ['event-1', 'event-2'],
    next_action: 'Verify restart behavior',
  });

  assert.equal(checkpoint.work_item_id, 'work-item-1');
  assert.equal(checkpoint.attempt_number, 2);
  assert.equal(checkpoint.checkpoint_version, 1);
  assert.deepEqual(checkpoint.source_event_ids, ['event-1', 'event-2']);
  assert.equal(storage.getWorkCheckpointByAttempt(
    'checkpoint-resident',
    'work-item-1',
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ).id, checkpoint.id);
  assert.equal(storage.getLatestWorkCheckpointForWorkItem(
    'checkpoint-resident', 'work-item-1',
  ).id, checkpoint.id);

  assert.throws(() => storage.createWorkCheckpoint({
    resident_id: 'checkpoint-resident',
    intent: 'Duplicate attempt',
    work_item_id: 'work-item-1',
    active_attempt_key: 'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  }));

  storage.updateWorkCheckpoint(checkpoint.id, {
    status: 'interrupted',
    session_id: 'session:two',
    attempt_number: 3,
    source_event_ids: ['event-1', 'event-2', 'event-3'],
  });
  const updated = storage.getWorkCheckpoint(checkpoint.id);
  assert.equal(updated.status, 'interrupted');
  assert.equal(updated.session_id, 'session:two');
  assert.equal(updated.attempt_number, 3);
  assert.deepEqual(updated.source_event_ids, ['event-1', 'event-2', 'event-3']);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const reopened = storage.getWorkCheckpoint(checkpoint.id);
  assert.equal(reopened.work_item_id, 'work-item-1');
  assert.equal(reopened.active_attempt_key,
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(reopened.status, 'interrupted');
  assert.deepEqual(reopened.source_event_ids, ['event-1', 'event-2', 'event-3']);
});

test('simulated resident lifecycle preserves checkpoint continuity through intention, rest, and restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-checkpoint-lifecycle-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'lifecycle-resident',
    name: 'Lifecycle Resident',
    system_prompt: 'Deterministic lifecycle test resident',
    state: {},
  });
  let stack = new ResidentWorkStack({ storage });

  await stack.enqueue('lifecycle-resident', {
    id: 'owner-event-1',
    type: 'owner_message',
    source_id: 'owner-turn-1',
    payload: { turn_id: 'owner-turn-1', content: 'Please investigate a durable question.' },
  });
  const ownerWork = await stack.claimNext('lifecycle-resident');
  const ownerCheckpoint = storage.getWorkCheckpointByAttempt(
    'lifecycle-resident', ownerWork.id, ownerWork.active_attempt_key,
  );
  assert.ok(ownerCheckpoint);
  assert.deepEqual(ownerCheckpoint.source_event_ids, ['owner-turn-1']);
  await stack.settle('lifecycle-resident', ownerWork.id, ownerWork.lease_id, 'completed', {
    turn_id: 'owner-turn-1',
  });
  assert.equal(storage.getWorkCheckpoint(ownerCheckpoint.id).status, 'completed');
  assert.ok(storage.getWorkCheckpoint(ownerCheckpoint.id).source_event_ids.includes('owner-turn-1'));

  const desire = await stack.addDesire('lifecycle-resident', {
    content: 'Understand durable resident work recovery',
    source_ids: ['experience:lifecycle-1'],
  });
  const desireWork = await stack.claimNext('lifecycle-resident');
  await stack.settle('lifecycle-resident', desireWork.id, desireWork.lease_id, 'completed');
  assert.equal(stack.list('lifecycle-resident').desires.find(item =>
    item.id === desire.desire.id).status, 'considered');

  const intention = await stack.manageIntention('lifecycle-resident', {
    action: 'create',
    title: 'Verify durable work recovery',
    source_desire_id: desire.desire.id,
    next_action: 'Check the checkpoint after a restart.',
  });
  const intentionWork = await stack.claimNext('lifecycle-resident');
  const intentionCheckpoint = storage.getWorkCheckpointByAttempt(
    'lifecycle-resident', intentionWork.id, intentionWork.active_attempt_key,
  );
  assert.ok(intentionCheckpoint);
  assert.equal(intentionCheckpoint.intent, 'Verify durable work recovery');
  assert.equal(stack.list('lifecycle-resident').desires.find(item =>
    item.id === desire.desire.id).status, 'pursued');

  await stack.manageIntention('lifecycle-resident', {
    action: 'update',
    intention_id: intention.intention.id,
    next_action: 'Confirm the updated action survives recovery.',
  });
  assert.equal(storage.getWorkCheckpoint(intentionCheckpoint.id).next_action,
    'Confirm the updated action survives recovery.');
  await stack.manageIntention('lifecycle-resident', {
    action: 'complete',
    intention_id: intention.intention.id,
  });
  assert.equal(storage.getWorkCheckpoint(intentionCheckpoint.id).status, 'completed');
  await stack.settle('lifecycle-resident', intentionWork.id, intentionWork.lease_id, 'completed', {
    turn_id: 'intention-turn-1',
  });

  await stack.enqueue('lifecycle-resident', {
    id: 'rest-work-1',
    type: 'continuation',
    source_id: 'rest-source-1',
    payload: { title: 'Work retained for the next session' },
  });
  const restWork = await stack.claimNext('lifecycle-resident');
  const restCheckpoint = storage.getWorkCheckpointByAttempt(
    'lifecycle-resident', restWork.id, restWork.active_attempt_key,
  );
  const sessionId = stack.list('lifecycle-resident').session_id;
  await stack.setMode('lifecycle-resident', 'asleep', 'simulated_session_rest', {
    allowPending: true,
    restUntil: '2026-12-11T09:05:00.000Z',
  });
  assert.equal(storage.getWorkCheckpoint(restCheckpoint.id).status, 'interrupted');
  assert.equal(stack.list('lifecycle-resident').last_session_id, sessionId);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  stack = new ResidentWorkStack({ storage });
  await stack.reconcileCheckpoints('lifecycle-resident');

  const restored = stack.list('lifecycle-resident');
  assert.equal(restored.mode, 'asleep');
  assert.equal(restored.items.find(item => item.id === 'rest-work-1').status, 'claimed');
  assert.equal(storage.getWorkCheckpoint(restCheckpoint.id).status, 'interrupted');
  assert.equal(storage.getWorkCheckpoint(intentionCheckpoint.id).status, 'completed');

  // A later wake recovers the interrupted claim under the same attempt key and
  // checkpoint, but starts a new bounded session.
  await stack.setMode('lifecycle-resident', 'awake', 'simulated_later_wake');
  const oldAttemptKey = restored.items.find(item => item.id === 'rest-work-1').active_attempt_key;
  const oldLeaseExpiry = Date.parse(
    restored.items.find(item => item.id === 'rest-work-1').lease_expires_at,
  );
  const priorCheckpoint = storage.getWorkCheckpoint(restCheckpoint.id);
  stack = new ResidentWorkStack({
    storage,
    now: () => new Date(oldLeaseExpiry + 1000),
  });
  const resumed = await stack.claimNext('lifecycle-resident');
  assert.equal(resumed.id, 'rest-work-1');
  assert.equal(resumed.active_attempt_key, oldAttemptKey);
  assert.equal(resumed.attempts, 2);
  assert.equal(resumed.checkpoint_id, restCheckpoint.id);
  const resumedCheckpoint = storage.getWorkCheckpoint(restCheckpoint.id);
  assert.equal(resumedCheckpoint.status, 'active');
  assert.notEqual(resumedCheckpoint.session_id, sessionId);
  assert.equal(resumedCheckpoint.attempt_number, 2);
  assert.equal(priorCheckpoint.id, resumedCheckpoint.id);

  await stack.settle('lifecycle-resident', resumed.id, resumed.lease_id, 'completed', {
    turn_id: 'resumed-autonomy-turn-1',
  });
  assert.equal(storage.getWorkCheckpoint(restCheckpoint.id).status, 'completed');
  assert.ok(storage.getWorkCheckpoint(restCheckpoint.id).source_event_ids.includes(
    'resumed-autonomy-turn-1',
  ));
  assert.equal(storage.listWorkCheckpoints('lifecycle-resident', { limit: 100 }).length, 4);
});

test('database-backed scheduler rests at its slice limit without losing queued checkpoint work', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-scheduler-checkpoint-rest-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'scheduler-checkpoint-resident',
    name: 'Scheduler Checkpoint Resident',
    system_prompt: 'Deterministic scheduler integration resident',
    state: {},
  });
  let current = new Date('2026-12-11T12:00:00.000Z');
  const now = () => new Date(current);
  storage.updateResidentAutonomySettings('scheduler-checkpoint-resident', {
    ...storage.getResidentAutonomySettings('scheduler-checkpoint-resident'),
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-11T11:59:00.000Z',
  });
  const stack = new ResidentWorkStack({ storage, now });
  await stack.enqueue('scheduler-checkpoint-resident', {
    id: 'scheduler-slice-1',
    type: 'continuation',
    payload: { title: 'Complete the first bounded slice' },
  });
  await stack.enqueue('scheduler-checkpoint-resident', {
    id: 'scheduler-slice-2',
    type: 'self_directed',
    payload: { title: 'Preserve the next bounded slice' },
  });
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now,
    maxSessionSlices: 1,
    maxSessionDurationMs: 30 * 60_000,
    sessionRestMs: 5_000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options.work_item.id);
        return {
          success: true,
          data: {
            status: 'completed',
            turn: { id: `turn:${options.work_item.id}` },
          },
        };
      },
    },
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.tick();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list('scheduler-checkpoint-resident');
  assert.deepEqual(dispatched, ['scheduler-slice-1']);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.reason, 'session_slice_limit');
  assert.equal(lifecycle.rest_until, '2026-12-11T12:00:05.000Z');
  assert.equal(lifecycle.items.find(item => item.id === 'scheduler-slice-1').status, 'completed');
  assert.equal(lifecycle.items.find(item => item.id === 'scheduler-slice-2').status, 'pending');

  const firstCheckpoint = storage.getLatestWorkCheckpointForWorkItem(
    'scheduler-checkpoint-resident', 'scheduler-slice-1',
  );
  assert.ok(firstCheckpoint);
  assert.equal(firstCheckpoint.status, 'completed');
  assert.ok(firstCheckpoint.source_event_ids.includes('turn:scheduler-slice-1'));
  assert.equal(storage.getLatestWorkCheckpointForWorkItem(
    'scheduler-checkpoint-resident', 'scheduler-slice-2',
  ), null);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const restoredStack = new ResidentWorkStack({ storage, now });
  await restoredStack.reconcileCheckpoints('scheduler-checkpoint-resident');
  const restored = restoredStack.list('scheduler-checkpoint-resident');
  assert.equal(restored.mode, 'asleep');
  assert.equal(restored.items.find(item => item.id === 'scheduler-slice-2').status, 'pending');
  assert.equal(storage.getLatestWorkCheckpointForWorkItem(
    'scheduler-checkpoint-resident', 'scheduler-slice-1',
  ).status, 'completed');
});



test('resident decisions and explicit rest provenance survive a database restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-decisions-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'decision-persistence-resident',
    name: 'Decision Persistence Resident',
    system_prompt: 'Deterministic resident decision persistence test',
    state: {},
  });
  let stack = new ResidentWorkStack({ storage });

  const desire = await stack.addDesire('decision-persistence-resident', {
    content: 'Explore an idea worth revisiting',
  });
  await stack.manageDesire('decision-persistence-resident', {
    action: 'defer', desire_id: desire.desire.id, note: 'Return to this later',
    defer_until: '2027-01-01T00:00:00.000Z',
  });
  const intention = await stack.manageIntention('decision-persistence-resident', {
    action: 'create', title: 'Investigate the idea', source_desire_id: desire.desire.id,
  });
  await stack.manageIntention('decision-persistence-resident', {
    action: 'abandon', intention_id: intention.intention.id,
  });
  await stack.manageDesire('decision-persistence-resident', {
    action: 'decline', desire_id: desire.desire.id, note: 'I no longer want to pursue this',
  });

  await stack.enqueue('decision-persistence-resident', {
    id: 'owner-turn-work', type: 'owner_message', source_id: 'owner-turn-rest',
    payload: { turn_id: 'owner-turn-rest', content: 'A message whose response requests rest.' },
  });
  const ownerWork = await stack.claimNext('decision-persistence-resident');
  await stack.setMode('decision-persistence-resident', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true, restSourceTurnId: 'owner-turn-rest',
  });
  await stack.settle('decision-persistence-resident', ownerWork.id, ownerWork.lease_id, 'completed');
  await stack.enqueue('decision-persistence-resident', {
    id: 'same-turn-continuation', type: 'continuation',
    source_id: 'owner-turn:owner-turn-rest',
    payload: { turn_id: 'owner-turn-rest', reason: 'owner_turn_completed' },
  });

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  stack = new ResidentWorkStack({ storage });

  let lifecycle = stack.list('decision-persistence-resident');
  const restoredDesire = lifecycle.desires.find(item => item.id === desire.desire.id);
  assert.equal(restoredDesire.status, 'declined');
  assert.deepEqual(restoredDesire.decisions.map(item => item.action), [
    'defer', 'pursue', 'pursuit_abandoned', 'decline',
  ]);
  assert.ok(restoredDesire.decisions.every(item => item.source === 'resident' && Number.isFinite(Date.parse(item.at))));
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.phase, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.rest_source_turn_id, 'owner-turn-rest');
  assert.equal(lifecycle.items.find(item => item.id === 'same-turn-continuation').status, 'pending');

  await stack.enqueue('decision-persistence-resident', {
    id: 'later-owner-turn', type: 'owner_message', source_id: 'owner-turn-new',
    payload: { turn_id: 'owner-turn-new', content: 'A genuinely new message.' },
  });
  lifecycle = stack.list('decision-persistence-resident');
  assert.equal(lifecycle.mode, 'awake');
  assert.equal(lifecycle.rest_kind, null);
  assert.equal(lifecycle.rest_source_turn_id, null);
});
