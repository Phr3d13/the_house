import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { resolveCheckpointSourceTurn } from '../src/tool/interrupted-work-recovery.js';
import { DATABASE_MIGRATIONS } from '../src/storage/schema.js';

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
  assert.equal(checkpoint.origin, 'house_work_stack');
  assert.equal(checkpoint.created_by, 'house');
  assert.equal(checkpoint.associated_attempt_key,
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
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

  const residentCheckpoint = storage.createWorkCheckpoint({
    resident_id: 'checkpoint-resident',
    intent: 'Resident-authored findings for the same attempt',
    work_item_id: 'work-item-1',
    associated_attempt_key: 'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    session_id: 'session:one',
    attempt_number: 2,
    origin: 'resident_tool',
    created_by: 'resident',
    source_turn_id: 'turn-resident-checkpoint',
    source_event_ids: ['turn-resident-checkpoint'],
  });
  assert.equal(residentCheckpoint.active_attempt_key, null);
  assert.equal(residentCheckpoint.associated_attempt_key,
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(residentCheckpoint.source_turn_id, 'turn-resident-checkpoint');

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
  assert.equal(reopened.origin, 'house_work_stack');
  assert.equal(reopened.created_by, 'house');
  assert.equal(reopened.associated_attempt_key,
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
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


test('long-running work runs and linked attempt checkpoints persist across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-storage-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'work-run-resident',
    name: 'Work Run Resident',
    system_prompt: 'Long-running work run storage test',
    state: {},
  });
  const workRunConversation = storage.createConversation({
    id: 'work-run-storage-conversation',
    resident_id: 'work-run-resident',
  });
  const workRunTurn = storage.createConversationTurn({
    resident_id: 'work-run-resident',
    conversation_id: workRunConversation.id,
    idempotency_key: 'work-run-storage-turn-1',
    user_message: { id: 'work-run-storage-turn-1', content: 'Start a checkpointed work slice.' },
  }).turn;
  const run = storage.createWorkRun({
    resident_id: 'work-run-resident',
    title: 'Investigate long-running execution',
    objective: 'Investigate the full execution path, record findings, and propose a safe implementation.',
    max_duration_ms: 5 * 60 * 60 * 1000,
    next_action: 'Inspect the House work stack.',
  });
  assert.equal(run.status, 'queued');
  assert.equal(run.max_duration_ms, 5 * 60 * 60 * 1000);
  assert.equal(run.slice_timeout_ms, 30 * 60 * 1000);
  assert.equal(storage.getActiveWorkRunForResident('work-run-resident').id, run.id);

  const stack = new ResidentWorkStack({ storage });
  await stack.enqueue('work-run-resident', {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: {
      work_run_id: run.id,
      title: run.title,
      objective: run.objective,
      next_action: run.next_action,
      deadline_at: run.deadline_at,
    },
  });
  const item = await stack.claimNext('work-run-resident');
  const checkpoint = storage.getWorkCheckpoint(item.checkpoint_id);
  assert.equal(checkpoint.work_run_id, run.id);
  assert.equal(checkpoint.work_item_id, item.id);
  await stack.settle('work-run-resident', item.id, item.lease_id, 'completed', {
    turn_id: workRunTurn.id,
  });
  const completedCheckpoint = storage.getWorkCheckpoint(item.checkpoint_id);
  const updatedRun = storage.updateWorkRun(run.id, {
    status: 'running',
    started_at: new Date().toISOString(),
    completed_slices: 1,
    last_turn_id: workRunTurn.id,
    last_checkpoint_id: item.checkpoint_id,
    next_action: 'Review the findings and continue.',
  });
  assert.equal(updatedRun.completed_slices, 1);
  assert.equal(updatedRun.last_checkpoint_id, completedCheckpoint.id);
  assert.equal(updatedRun.next_action, 'Review the findings and continue.');

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const reopenedRun = storage.getWorkRun(run.id);
  assert.equal(reopenedRun.status, 'running');
  assert.equal(reopenedRun.last_turn_id, workRunTurn.id);
  assert.equal(reopenedRun.completed_slices, 1);
  assert.equal(storage.getWorkCheckpoint(item.checkpoint_id).work_run_id, run.id);
  assert.equal(storage.listWorkRuns('work-run-resident')[0].id, run.id);
});

test('work run storage enforces resident ownership and bounded duration settings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-validation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'run-owner-a', name: 'A', system_prompt: 'A', state: {} });
  storage.createResident({ id: 'run-owner-b', name: 'B', system_prompt: 'B', state: {} });
  const run = storage.createWorkRun({
    resident_id: 'run-owner-a',
    title: 'Bounded run',
    objective: 'Perform bounded work.',
    max_duration_ms: 60 * 60 * 1000,
  });
  assert.throws(() => storage.createWorkRun({
    resident_id: 'run-owner-a',
    title: 'Too short',
    objective: 'This run must not be shorter than one hour.',
    max_duration_ms: 999,
  }), /between 1 and 24 hours/);
  assert.throws(() => storage.createWorkCheckpoint({
    resident_id: 'run-owner-b',
    intent: 'Cross-resident checkpoint',
    work_run_id: run.id,
  }), /does not belong to this resident/);
  assert.throws(() => storage.updateWorkCheckpoint(
    storage.createWorkCheckpoint({
      resident_id: 'run-owner-b',
      intent: 'Unlinked checkpoint',
    }).id,
    { work_run_id: run.id },
  ), /does not belong to this resident/);
});


test('work-run slice-timeout migration preserves existing checkpoints and upgrades the previous default', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-slice-migration-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'slice-migration-owner', name: 'Slice Migration', system_prompt: 'Test', state: {} });
  const run = storage.createWorkRun({
    resident_id: 'slice-migration-owner',
    title: 'Preserve an existing run',
    objective: 'The migration must keep the existing run and its checkpoint links intact.',
    max_duration_ms: 5 * 60 * 60 * 1000,
    slice_timeout_ms: 10 * 60 * 1000,
  });
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: 'slice-migration-owner',
    intent: 'Preserve the linked work checkpoint',
    work_run_id: run.id,
    next_action: 'Continue after migration',
  });
  storage.updateWorkRun(run.id, { last_checkpoint_id: checkpoint.id });

  // Rewind resident Reader lifecycle before replaying the older migration chain.
  const residentReaderLifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.77.0'
  );
  storage.db.exec(residentReaderLifecycleMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.77.0');
  // Rewind human-owned Library state before replaying earlier migrations.
  const humanLibraryStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.76.0'
  );
  storage.db.exec(humanLibraryStateMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.76.0');
  // Rewind the newest Steward scan migration before earlier durable migrations.
  const stewardIssueScanMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.75.0'
  );
  storage.db.exec(stewardIssueScanMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.75.0');
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.74.0');
  // Rewind the linked owner identity marker first. Its down migration retains
  // the reserved actor and guards; the migration can be replayed safely.
  const ownerParticipantMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.73.0'
  );
  storage.db.exec(ownerParticipantMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.73.0');

  // Rewind resident discussion and follow schemas before earlier migration fixtures.
  // Rewind the newest membership journal format before replaying earlier migrations.
  const stewardImprovementMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.72.0'
  );
  storage.db.exec(stewardImprovementMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.72.0');
  const stewardRetrospectiveMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.71.0'
  );
  storage.db.exec(stewardRetrospectiveMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.71.0');
  const residentDelegationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.70.0'
  );
  storage.db.exec(residentDelegationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.70.0');
  const roomDetailsJournalMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.69.0'
  );
  storage.db.exec(roomDetailsJournalMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.69.0');
  const roomRoleEventMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.68.0'
  );
  storage.db.exec(roomRoleEventMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.68.0');
  const libraryReadingStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.67.0'
  );
  storage.db.exec(libraryReadingStateMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.67.0');
  const librarianCurationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.66.0'
  );
  storage.db.exec(librarianCurationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.66.0');
  const libraryCatalogMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.65.0'
  );
  storage.db.exec(libraryCatalogMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.65.0');
  const ownerSummonsMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.64.0'
  );
  storage.db.exec(ownerSummonsMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.64.0');
  const stewardDoctorConsultationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.63.0'
  );
  storage.db.exec(stewardDoctorConsultationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.63.0');
  const stewardFollowThroughMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.62.0'
  );
  storage.db.exec(stewardFollowThroughMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.62.0');
  const stewardVerificationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.61.0'
  );
  storage.db.exec(stewardVerificationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.61.0');
  const stewardDecisionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.60.0'
  );
  storage.db.exec(stewardDecisionMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.60.0');
  const roleReviewCheckpointMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.59.0'
  );
  storage.db.exec(roleReviewCheckpointMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.59.0');
  const residentRoomDiscussionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.58.0'
  );
  storage.db.exec(residentRoomDiscussionMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.58.0');
  const roomConversationFollowMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.57.0'
  );
  storage.db.exec(roomConversationFollowMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.57.0');
  const residentInvitationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.56.0'
  );
  storage.db.exec(residentInvitationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.56.0');
  const lifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.55.0'
  );
  storage.db.exec(lifecycleMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.55.0');
  const primaryConversationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.54.0'
  );
  storage.db.exec(primaryConversationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.54.0');
  // Rewind durable roles before replaying earlier room and conversation migrations.
  const rolesMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.53.0');
  storage.db.exec(rolesMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.53.0');
  // Rewind the history cursor, canonical rooms, and invitations before typed ownership.
  const roomHistoryMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.52.0');
  storage.db.exec(roomHistoryMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.52.0');
  const canonicalRoomMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.51.0');
  storage.db.exec(canonicalRoomMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.51.0');
  const invitationMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.50.0');
  storage.db.exec(invitationMigration.down);
  storage.db.exec('ALTER TABLE house_room_members DROP COLUMN history_access;');
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.50.0');

  const typedRoomMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.49.0');
  storage.db.exec(typedRoomMigration.down);
  storage.db.exec('ALTER TABLE rooms DROP COLUMN owner_id; ALTER TABLE rooms DROP COLUMN owner_kind;');
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.49.0');

  // Recreate the 1.18 table shape to exercise the real forward migration path.
  // Foreign-key enforcement must be off for the parent-table rebuild itself.
  storage.db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN IMMEDIATE;
    DROP TABLE IF EXISTS house_work_run_recovery_reviews;
    CREATE TABLE house_work_runs_legacy (
      id TEXT PRIMARY KEY NOT NULL,
      resident_id TEXT NOT NULL,
      conversation_id TEXT,
      source_turn_id TEXT,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 240),
      objective TEXT NOT NULL CHECK(length(trim(objective)) BETWEEN 1 AND 6000),
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN (
        'queued','running','paused','completed','failed','cancelled','expired','blocked_uncertain'
      )),
      max_duration_ms INTEGER NOT NULL CHECK(max_duration_ms BETWEEN 3600000 AND 86400000),
      slice_timeout_ms INTEGER NOT NULL CHECK(slice_timeout_ms BETWEEN 1000 AND 600000),
      started_at TEXT,
      deadline_at TEXT NOT NULL,
      completed_slices INTEGER NOT NULL DEFAULT 0 CHECK(completed_slices >= 0),
      next_action TEXT,
      last_turn_id TEXT,
      last_checkpoint_id TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT,
      FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
      FOREIGN KEY (last_checkpoint_id) REFERENCES house_work_checkpoints(id) ON DELETE SET NULL
    );
    INSERT INTO house_work_runs_legacy
      SELECT id, resident_id, conversation_id, source_turn_id, title, objective, status,
             max_duration_ms, slice_timeout_ms, started_at, deadline_at, completed_slices,
             next_action, last_turn_id, last_checkpoint_id, error, created_at, updated_at, finished_at
      FROM house_work_runs;
    DROP TABLE house_work_runs;
    ALTER TABLE house_work_runs_legacy RENAME TO house_work_runs;
    CREATE INDEX idx_house_work_runs_resident_status
      ON house_work_runs(resident_id, status, created_at);
    CREATE INDEX idx_house_work_runs_deadline
      ON house_work_runs(status, deadline_at);
    CREATE UNIQUE INDEX idx_house_work_runs_one_active_per_resident
      ON house_work_runs(resident_id)
      WHERE status IN ('queued', 'running', 'paused', 'blocked_uncertain');
    -- Rewind migration bookkeeping and all post-1.18 schema additions so
    -- initialization replays the complete forward migration chain.
    DROP TABLE IF EXISTS inference_invocations;
    -- The current schema also includes the durable event journal migration.
    -- Remove it and its version marker so the full forward chain is replayed.
    DROP TABLE IF EXISTS house_runtime_events;
    -- Rewind the provider-attempt migration too; otherwise the migration
    -- runner correctly sees 1.25.0 as current and skips the 1.19 upgrade.
    DROP INDEX IF EXISTS idx_house_provider_reviews_request;
    DROP INDEX IF EXISTS idx_house_provider_reviews_turn;
    DROP TABLE IF EXISTS house_provider_recovery_reviews;
    DROP INDEX IF EXISTS idx_house_provider_attempts_resident;
    DROP INDEX IF EXISTS idx_house_provider_attempts_turn;
    DROP TABLE IF EXISTS house_provider_attempts;
    ALTER TABLE conversation_turns DROP COLUMN last_inference_request_id;
    ALTER TABLE conversation_turns DROP COLUMN dispatch_state;
    DROP INDEX IF EXISTS idx_conversation_turns_partial_stream;
    ALTER TABLE conversation_turns DROP COLUMN stream_sequence;
    ALTER TABLE conversation_turns DROP COLUMN stream_content;
    DROP INDEX IF EXISTS idx_house_work_run_interjections_pending;
    DROP TABLE IF EXISTS house_work_run_interjections;
    DROP INDEX IF EXISTS idx_house_checkpoints_source_turn;
    DROP INDEX IF EXISTS idx_house_checkpoints_associated_attempt;
    DROP TRIGGER IF EXISTS memories_create_revision;
    DROP TABLE IF EXISTS memory_dreaming_runs;
    DROP TABLE IF EXISTS memory_dreaming_cursors;
    DROP TABLE IF EXISTS memory_links;
    DROP TABLE IF EXISTS memory_tag_assignments;
    DROP TABLE IF EXISTS memory_tags;
    DROP TABLE IF EXISTS memory_revisions;
    ALTER TABLE memories DROP COLUMN updated_at;
    ALTER TABLE memories DROP COLUMN revision;
    ALTER TABLE memories DROP COLUMN status;
    -- Rewind the latest Model Space migration before replaying the migration chain.
    DROP INDEX IF EXISTS idx_model_space_enrollment_keys_active;
    DROP TABLE IF EXISTS model_space_enrollment_keys;
    DROP INDEX IF EXISTS idx_model_space_nodes_enabled_seen;
    DROP TABLE IF EXISTS model_space_nodes;
    -- Rewind the newest checkpoint marker and capability-effect receipt migrations as well.
    DROP INDEX IF EXISTS idx_house_checkpoints_recovery_queue;
    DROP INDEX IF EXISTS idx_house_memory_link_effect_receipts_resident;
    DROP TABLE IF EXISTS house_memory_link_effect_receipts;
    DROP INDEX IF EXISTS idx_house_capability_effect_receipts_resident;
    DROP TABLE IF EXISTS house_capability_effect_receipts;
    -- Rewind the human-user and typed-conversation migrations too. Keep the
    -- simulated schema at 1.18 so initialization replays 1.19 in version order.
    DROP INDEX IF EXISTS idx_house_conversation_participants_status;
    DROP INDEX IF EXISTS idx_house_conversation_participants_conversation;
    DROP INDEX IF EXISTS idx_house_conversation_participants_actor;
    DROP TABLE IF EXISTS house_conversation_participants;
    DROP INDEX IF EXISTS idx_house_user_resident_access_resident;
    DROP TABLE IF EXISTS house_user_resident_access;
    DROP INDEX IF EXISTS idx_house_user_api_keys_user;
    DROP TABLE IF EXISTS house_user_api_keys;
    DROP TABLE IF EXISTS house_users;
    ALTER TABLE conversations DROP COLUMN updated_at;
    ALTER TABLE conversations DROP COLUMN created_by_user_id;
    ALTER TABLE house_work_checkpoints DROP COLUMN recovered_at;
    ALTER TABLE house_work_checkpoints DROP COLUMN recovery_continuation_id;
    ALTER TABLE house_work_checkpoints DROP COLUMN associated_attempt_key;
    ALTER TABLE house_work_checkpoints DROP COLUMN source_turn_id;
    ALTER TABLE house_work_checkpoints DROP COLUMN created_by;
    ALTER TABLE house_work_checkpoints DROP COLUMN origin;
    -- Rewind all Social records and restore the pre-user conversation shape.
    DROP INDEX IF EXISTS idx_house_social_owner_inspections_created;
    DROP INDEX IF EXISTS idx_house_social_owner_inspections_conversation;
    DROP TABLE IF EXISTS house_social_owner_inspections;
    DROP INDEX IF EXISTS idx_house_social_direct_pairs_first;
    DROP INDEX IF EXISTS idx_house_social_direct_pairs_second;
    DROP TABLE IF EXISTS house_social_direct_pairs;
    DROP INDEX IF EXISTS idx_house_social_message_requests_requester;
    DROP INDEX IF EXISTS idx_house_social_message_requests_recipient;
    DROP INDEX IF EXISTS idx_house_social_message_requests_one_pending_pair;
    DROP TABLE IF EXISTS house_social_message_requests;
    DROP INDEX IF EXISTS idx_house_social_mutes_actor;
    DROP TABLE IF EXISTS house_social_mutes;
    DROP TABLE IF EXISTS house_social_message_preferences;
    DROP INDEX IF EXISTS idx_house_social_audit_created;
    DROP INDEX IF EXISTS idx_house_social_audit_actor;
    DROP TABLE IF EXISTS house_social_audit_events;
    DROP INDEX IF EXISTS idx_house_social_blocks_target;
    DROP TABLE IF EXISTS house_social_blocks;
    DROP INDEX IF EXISTS idx_house_social_relationships_first;
    DROP INDEX IF EXISTS idx_house_social_relationships_second;
    DROP INDEX IF EXISTS idx_house_social_relationships_one_active_pair;
    DROP TABLE IF EXISTS house_social_relationships;
    DROP INDEX IF EXISTS idx_house_social_requests_one_pending_pair;
    DROP INDEX IF EXISTS idx_house_social_requests_requester;
    DROP INDEX IF EXISTS idx_house_social_requests_recipient;
    DROP TABLE IF EXISTS house_social_contact_requests;
    DROP TABLE IF EXISTS house_social_contact_preferences;
    DROP INDEX IF EXISTS idx_house_social_profiles_discovery;
    DROP TABLE IF EXISTS house_social_profiles;
    DROP INDEX IF EXISTS idx_house_provider_attempts_lane_status;
    DROP TABLE IF EXISTS house_social_instance;
    DROP TABLE IF EXISTS house_social_notifications;
    -- Phase 1 directory-access tables must also be removed before replaying 1.43.0.
    DROP TABLE IF EXISTS house_directory_resident_grants;
    DROP TABLE IF EXISTS house_shared_directories;
    DROP INDEX IF EXISTS idx_conversations_resident_kind_created;
    DROP INDEX IF EXISTS idx_conversations_resident_id;
    CREATE TABLE conversations_legacy (
      id TEXT PRIMARY KEY NOT NULL, resident_id TEXT NOT NULL, room_id TEXT, summary TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','autonomy')),
      FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE SET NULL
    );
    INSERT INTO conversations_legacy (id,resident_id,room_id,summary,created_at,kind)
      SELECT id,resident_id,room_id,summary,created_at,kind FROM conversations;
    DROP TABLE conversations;
    ALTER TABLE conversations_legacy RENAME TO conversations;
    CREATE INDEX idx_conversations_resident_id ON conversations(resident_id);
    CREATE INDEX idx_conversations_resident_kind_created ON conversations(resident_id,kind,created_at);
    DROP TABLE IF EXISTS house_resident_snapshot_requests;
    DROP TABLE IF EXISTS house_resident_snapshot_state;
    DROP TABLE IF EXISTS conversation_turn_stream_chunks;
    DROP TABLE IF EXISTS house_resident_snapshots;
    DROP TABLE IF EXISTS house_resident_import_id_mappings;
    DROP TABLE IF EXISTS house_resident_import_receipts;
    DELETE FROM schema_version WHERE version IN ('1.19.0', '1.20.0', '1.21.0', '1.22.0', '1.23.0', '1.24.0', '1.25.0', '1.26.0', '1.27.0', '1.28.0', '1.29.0', '1.30.0', '1.31.0', '1.32.0', '1.33.0', '1.34.0', '1.35.0', '1.36.0', '1.37.0', '1.38.0', '1.39.0', '1.40.0', '1.41.0', '1.42.0', '1.43.0', '1.44.0', '1.45.0', '1.46.0', '1.47.0', '1.48.0');
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();

  const migratedRun = storage.getWorkRun(run.id);
  assert.equal(migratedRun.slice_timeout_ms, 30 * 60 * 1000);
  assert.ok(
    storage.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'house_capability_effect_receipts'",
    ).get(),
    'forward migration must also recreate the capability-effect receipt table',
  );
  assert.ok(
    storage.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'house_memory_link_effect_receipts'",
    ).get(),
    'forward migration must also recreate the memory-link effect receipt table',
  );
  assert.equal(migratedRun.last_checkpoint_id, checkpoint.id);
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).work_run_id, run.id);
  assert.deepEqual(storage.db.prepare('PRAGMA foreign_key_check').all(), []);

  storage.createResident({ id: 'slice-migration-new-owner', name: 'New Run', system_prompt: 'Test', state: {} });
  const newRun = storage.createWorkRun({
    resident_id: 'slice-migration-new-owner',
    title: 'Use the expanded slice budget',
    objective: 'A newly created run should accept the thirty-minute default.',
    max_duration_ms: 60 * 60 * 1000,
  });
  assert.equal(newRun.slice_timeout_ms, 30 * 60 * 1000);
  storage.updateWorkRun(newRun.id, { status: 'completed' });
  assert.throws(() => storage.createWorkRun({
    resident_id: 'slice-migration-new-owner',
    title: 'Over the slice maximum',
    objective: 'A slice must remain bounded at thirty minutes.',
    max_duration_ms: 60 * 60 * 1000,
    slice_timeout_ms: 30 * 60 * 1000 + 1,
  }), /between 1000 and 1800000 milliseconds/);
});


test('only one unfinished work run can exist per resident, including paused and uncertain runs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-single-active-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'one-run-resident', name: 'One Run', system_prompt: 'Test', state: {} });
  const first = storage.createWorkRun({
    resident_id: 'one-run-resident',
    title: 'First run',
    objective: 'The first unfinished objective.',
    max_duration_ms: 60 * 60 * 1000,
  });
  assert.throws(() => storage.createWorkRun({
    resident_id: 'one-run-resident',
    title: 'Second run',
    objective: 'A second objective must wait.',
    max_duration_ms: 60 * 60 * 1000,
  }));
  storage.updateWorkRun(first.id, { status: 'paused' });
  assert.throws(() => storage.createWorkRun({
    resident_id: 'one-run-resident',
    title: 'Third run',
    objective: 'Paused runs still reserve the work slot.',
    max_duration_ms: 60 * 60 * 1000,
  }));
  storage.updateWorkRun(first.id, { status: 'blocked_uncertain' });
  assert.throws(() => storage.createWorkRun({
    resident_id: 'one-run-resident',
    title: 'Fourth run',
    objective: 'Uncertain runs reserve the work slot too.',
    max_duration_ms: 60 * 60 * 1000,
  }));
  storage.updateWorkRun(first.id, { status: 'completed' });
  const next = storage.createWorkRun({
    resident_id: 'one-run-resident',
    title: 'Next run',
    objective: 'A new run is allowed after terminal completion.',
    max_duration_ms: 60 * 60 * 1000,
  });
  assert.equal(next.status, 'queued');

  const completed = storage.updateWorkRun(next.id, { status: 'completed' });
  assert.ok(completed.finished_at, 'terminal runs record when they finished');
  const reopened = storage.updateWorkRun(next.id, { status: 'running' });
  assert.equal(reopened.finished_at, null,
    'reopening a terminal run clears its previous finished_at timestamp');
});


test('startup interrupts only checkpoints linked to the exact interrupted turn', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-checkpoint-exact-recovery-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: 'exact-recovery-resident',
    name: 'Exact Recovery Resident',
    system_prompt: 'Test exact checkpoint recovery provenance',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'exact-recovery-conversation',
    resident_id: resident.id,
  });
  const running = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'exact-running-turn-attempt',
    user_message: { id: 'exact-running-turn-user', content: 'A turn interrupted by restart.' },
  }).turn;
  storage.startConversationTurn(running.id);
  const completed = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'exact-completed-turn-attempt',
    user_message: { id: 'exact-completed-turn-user', content: 'An unrelated completed turn.' },
  }).turn;
  storage.startConversationTurn(completed.id);
  storage.completeConversationTurn(completed.id, {
    id: 'exact-completed-turn-assistant',
    content: 'This turn completed normally.',
  });

  const checkpoint = input => storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: input.intent,
    ...input,
  });
  const exactSourceTurn = checkpoint({
    intent: 'Checkpoint linked by source_turn_id',
    source_turn_id: running.id,
  });
  const exactActiveAttempt = checkpoint({
    intent: 'Checkpoint linked by active attempt key',
    work_item_id: 'exact-active-attempt-work',
    active_attempt_key: running.idempotency_key,
  });
  const exactAssociatedAttempt = checkpoint({
    intent: 'Checkpoint linked by associated attempt key',
    work_item_id: 'exact-associated-attempt-work',
    associated_attempt_key: running.idempotency_key,
  });
  const legacySourceEvent = checkpoint({
    intent: 'Legacy checkpoint linked by exact source event',
    source_event_ids: [running.id],
  });
  const unrelatedSameConversation = checkpoint({
    intent: 'Unrelated checkpoint in the same conversation',
  });
  const alreadyCompleted = checkpoint({
    intent: 'Checkpoint linked to a completed turn',
    source_turn_id: completed.id,
  });

  const interruptedCount = storage.recoverInterruptedConversationTurns();
  assert.equal(interruptedCount, 1);
  assert.equal(storage.getConversationTurn(running.id).status, 'interrupted');
  assert.equal(storage.getConversationTurn(completed.id).status, 'completed');

  for (const expected of [
    exactSourceTurn, exactActiveAttempt, exactAssociatedAttempt, legacySourceEvent,
  ]) {
    assert.equal(
      storage.getWorkCheckpoint(expected.id).status,
      'interrupted',
      expected.intent,
    );
  }
  for (const expected of [unrelatedSameConversation, alreadyCompleted]) {
    assert.equal(
      storage.getWorkCheckpoint(expected.id).status,
      'active',
      expected.intent,
    );
  }
});


test('a new retry checkpoint never inherits the previous attempt turn ID', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-checkpoint-retry-provenance-'));
  const databasePath = join(directory, 'house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: 'retry-provenance-resident',
    name: 'Retry Provenance Resident',
    system_prompt: 'Test exact attempt-to-turn association',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'retry-provenance-conversation',
    resident_id: resident.id,
  });
  let now = new Date('2026-12-13T12:00:00.000Z');
  const stack = new ResidentWorkStack({
    storage,
    now: () => new Date(now),
    leaseMs: 1000,
  });
  await stack.enqueue(resident.id, {
    id: 'retry-provenance-work-item',
    type: 'continuation',
    payload: {
      title: 'Retry provenance test',
      conversation_id: conversation.id,
    },
  });

  const firstClaim = await stack.claimNext(resident.id);
  const firstTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: firstClaim.active_attempt_key,
    user_message: { id: 'retry-provenance-first-user', content: 'First attempt.' },
  }).turn;
  storage.startConversationTurn(firstTurn.id);
  storage.failConversationTurn(firstTurn.id, 'A known-safe failure before retry.');
  const retryAt = new Date(now.getTime() + 5000).toISOString();
  const scheduled = await stack.settle(
    resident.id,
    firstClaim.id,
    firstClaim.lease_id,
    'pending',
    { turn_id: firstTurn.id, retry_after_at: retryAt, error: 'Safe retry scheduled.' },
  );
  assert.equal(scheduled.success, true);
  const firstCheckpoint = storage.getWorkCheckpointByAttempt(
    resident.id, firstClaim.id, firstClaim.active_attempt_key,
  );
  assert.equal(firstCheckpoint.source_turn_id, firstTurn.id);
  assert.equal(firstCheckpoint.status, 'interrupted');

  now = new Date(retryAt);
  const secondClaim = await stack.claimNext(resident.id, { workItemId: firstClaim.id });
  assert.ok(secondClaim);
  assert.notEqual(secondClaim.active_attempt_key, firstClaim.active_attempt_key);
  const secondCheckpoint = storage.getWorkCheckpointByAttempt(
    resident.id, secondClaim.id, secondClaim.active_attempt_key,
  );
  assert.ok(secondCheckpoint);
  assert.equal(
    secondCheckpoint.source_turn_id,
    null,
    'a freshly claimed checkpoint must not inherit the prior item.result turn ID',
  );

  const secondTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: secondClaim.active_attempt_key,
    user_message: { id: 'retry-provenance-second-user', content: 'Second attempt.' },
  }).turn;
  storage.startConversationTurn(secondTurn.id);
  // Reproduce a checkpoint written by the old claim-time logic: it carries
  // the previous result's turn ID even though its attempt key is current.
  storage.updateWorkCheckpoint(secondCheckpoint.id, {
    source_turn_id: firstTurn.id,
    source_event_ids: [firstTurn.id],
  });
  storage.recoverInterruptedConversationTurns();

  const recoveredSecondCheckpoint = storage.getWorkCheckpoint(secondCheckpoint.id);
  assert.equal(recoveredSecondCheckpoint.status, 'interrupted');
  const currentItem = stack.list(resident.id).items.find(item => item.id === secondClaim.id);
  assert.equal(
    resolveCheckpointSourceTurn(storage, resident.id, recoveredSecondCheckpoint, currentItem)?.id,
    secondTurn.id,
    'the exact attempt key must resolve to the second turn, not the first attempt stored on the work item',
  );
});


test('checkpoint schema migration preserves work-run links and adds the yielded status', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-yielded-checkpoint-migration-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: 'yielded-migration-resident',
    name: 'Yielded Migration Resident',
    system_prompt: 'Test checkpoint schema migration',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'yielded-migration-conversation',
    resident_id: resident.id,
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Preserve the linked run',
    objective: 'Keep this run linked to its checkpoint through the table rebuild.',
    max_duration_ms: 60 * 60 * 1000,
  });
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    work_run_id: run.id,
    intent: 'Preserve a checkpoint from the pre-yielded schema',
    next_action: 'Continue after the schema migration.',
    status: 'interrupted',
  });
  storage.updateWorkRun(run.id, { last_checkpoint_id: checkpoint.id });

  // Rewind resident Reader lifecycle before replaying the older migration chain.
  const residentReaderLifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.77.0'
  );
  storage.db.exec(residentReaderLifecycleMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.77.0');
  // Rewind human-owned Library state before replaying earlier migrations.
  const humanLibraryStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.76.0'
  );
  storage.db.exec(humanLibraryStateMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.76.0');
  // Rewind the newest Steward scan migration before earlier durable migrations.
  const stewardIssueScanMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.75.0'
  );
  storage.db.exec(stewardIssueScanMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.75.0');
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.74.0');
  // Rewind the linked owner identity marker first. Its down migration retains
  // the reserved actor and guards; the migration can be replayed safely.
  const ownerParticipantMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.73.0'
  );
  storage.db.exec(ownerParticipantMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.73.0');

  // Rewind the newest role-owned review checkpoint before replaying the
  // historical migration chain below.
  // Rewind the newest membership journal format before replaying earlier migrations.
  const stewardImprovementMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.72.0'
  );
  storage.db.exec(stewardImprovementMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.72.0');
  const stewardRetrospectiveMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.71.0'
  );
  storage.db.exec(stewardRetrospectiveMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.71.0');
  const residentDelegationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.70.0'
  );
  storage.db.exec(residentDelegationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.70.0');
  const roomDetailsJournalMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.69.0'
  );
  storage.db.exec(roomDetailsJournalMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.69.0');
  const roomRoleEventMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.68.0'
  );
  storage.db.exec(roomRoleEventMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.68.0');
  const libraryReadingStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.67.0'
  );
  storage.db.exec(libraryReadingStateMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.67.0');
  const librarianCurationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.66.0'
  );
  storage.db.exec(librarianCurationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.66.0');
  const libraryCatalogMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.65.0'
  );
  storage.db.exec(libraryCatalogMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.65.0');
  const ownerSummonsMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.64.0'
  );
  storage.db.exec(ownerSummonsMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.64.0');
  const stewardDoctorConsultationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.63.0'
  );
  storage.db.exec(stewardDoctorConsultationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.63.0');
  const stewardFollowThroughMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.62.0'
  );
  storage.db.exec(stewardFollowThroughMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.62.0');
  const stewardVerificationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.61.0'
  );
  storage.db.exec(stewardVerificationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.61.0');
  const stewardDecisionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.60.0'
  );
  storage.db.exec(stewardDecisionMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.60.0');
  const roleReviewCheckpointMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.59.0'
  );
  storage.db.exec(roleReviewCheckpointMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.59.0');

  // Rewind resident discussion and follow schemas before earlier migration fixtures.
  const residentRoomDiscussionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.58.0'
  );
  storage.db.exec(residentRoomDiscussionMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.58.0');
  const roomConversationFollowMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.57.0'
  );
  storage.db.exec(roomConversationFollowMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.57.0');
  const residentInvitationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.56.0'
  );
  storage.db.exec(residentInvitationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.56.0');
  const lifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.55.0'
  );
  storage.db.exec(lifecycleMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.55.0');
  const primaryConversationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.54.0'
  );
  storage.db.exec(primaryConversationMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.54.0');
  // Rewind durable roles before replaying earlier room and conversation migrations.
  const rolesMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.53.0');
  storage.db.exec(rolesMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.53.0');
  // Rewind the history cursor, canonical rooms, and invitations before typed ownership.
  const roomHistoryMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.52.0');
  storage.db.exec(roomHistoryMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.52.0');
  const canonicalRoomMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.51.0');
  storage.db.exec(canonicalRoomMigration.down);
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.51.0');
  const invitationMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.50.0');
  storage.db.exec(invitationMigration.down);
  storage.db.exec('ALTER TABLE house_room_members DROP COLUMN history_access;');
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.50.0');

  const typedRoomMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.49.0');
  storage.db.exec(typedRoomMigration.down);
  storage.db.exec('ALTER TABLE rooms DROP COLUMN owner_id; ALTER TABLE rooms DROP COLUMN owner_kind;');
  storage.db.prepare('DELETE FROM schema_version WHERE version = ?').run('1.49.0');

  // Recreate the 1.31 checkpoint constraint and rewind only the migration
  // marker. This exercises the actual forward migration on the next startup.
  storage.db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN IMMEDIATE;
    CREATE TABLE house_work_checkpoints_legacy (
      id TEXT PRIMARY KEY NOT NULL,
      resident_id TEXT NOT NULL,
      goal_id TEXT,
      task_id TEXT,
      conversation_id TEXT,
      intent TEXT NOT NULL,
      completed_steps TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(completed_steps)),
      findings TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(findings)),
      unresolved_questions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(unresolved_questions)),
      next_action TEXT,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active','interrupted','completed','abandoned')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      work_item_id TEXT,
      active_attempt_key TEXT,
      session_id TEXT,
      attempt_number INTEGER,
      checkpoint_version INTEGER NOT NULL DEFAULT 1 CHECK(checkpoint_version >= 1),
      source_event_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_event_ids)),
      work_run_id TEXT,
      origin TEXT NOT NULL DEFAULT 'resident_tool'
        CHECK(origin IN ('house_work_stack','resident_tool','owner_api','recovery')),
      created_by TEXT NOT NULL DEFAULT 'resident'
        CHECK(created_by IN ('house','resident','owner')),
      source_turn_id TEXT,
      associated_attempt_key TEXT,
      recovery_continuation_id TEXT,
      recovered_at TEXT,
      FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
      FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL,
      FOREIGN KEY (task_id) REFERENCES house_tasks(id) ON DELETE SET NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
      FOREIGN KEY (work_run_id) REFERENCES house_work_runs(id) ON DELETE SET NULL
    );
    INSERT INTO house_work_checkpoints_legacy (
      id, resident_id, goal_id, task_id, conversation_id, intent,
      completed_steps, findings, unresolved_questions, next_action, status,
      created_at, updated_at, work_item_id, active_attempt_key, session_id,
      attempt_number, checkpoint_version, source_event_ids, work_run_id,
      origin, created_by, source_turn_id, associated_attempt_key,
      recovery_continuation_id, recovered_at
    )
    SELECT
      id, resident_id, goal_id, task_id, conversation_id, intent,
      completed_steps, findings, unresolved_questions, next_action, status,
      created_at, updated_at, work_item_id, active_attempt_key, session_id,
      attempt_number, checkpoint_version, source_event_ids, work_run_id,
      origin, created_by, source_turn_id, associated_attempt_key,
      recovery_continuation_id, recovered_at
    FROM house_work_checkpoints;
    DROP TABLE house_work_checkpoints;
    ALTER TABLE house_work_checkpoints_legacy RENAME TO house_work_checkpoints;
    CREATE INDEX idx_house_checkpoints_resident_status
      ON house_work_checkpoints(resident_id, status);
    CREATE UNIQUE INDEX idx_house_checkpoint_work_attempt
      ON house_work_checkpoints(resident_id, work_item_id, active_attempt_key)
      WHERE work_item_id IS NOT NULL AND active_attempt_key IS NOT NULL;
    CREATE INDEX idx_house_checkpoint_work_item
      ON house_work_checkpoints(resident_id, work_item_id, updated_at);
    CREATE INDEX idx_house_checkpoint_work_run
      ON house_work_checkpoints(resident_id, work_run_id, updated_at);
    CREATE INDEX idx_house_checkpoints_source_turn
      ON house_work_checkpoints(resident_id, source_turn_id);
    CREATE INDEX idx_house_checkpoints_associated_attempt
      ON house_work_checkpoints(resident_id, work_item_id, associated_attempt_key);
    CREATE INDEX idx_house_checkpoints_recovery_queue
      ON house_work_checkpoints(
        resident_id, status, recovery_continuation_id, work_run_id, updated_at
      );
    DROP TRIGGER IF EXISTS memories_create_revision;
    DROP TABLE IF EXISTS memory_dreaming_runs;
    DROP TABLE IF EXISTS memory_dreaming_cursors;
    DROP TABLE IF EXISTS memory_links;
    DROP TABLE IF EXISTS memory_tag_assignments;
    DROP TABLE IF EXISTS memory_tags;
    DROP TABLE IF EXISTS memory_revisions;
    ALTER TABLE memories DROP COLUMN updated_at;
    ALTER TABLE memories DROP COLUMN revision;
    ALTER TABLE memories DROP COLUMN status;
    -- Rewind Model Space tables too; their migration marker is removed below.
    DROP INDEX IF EXISTS idx_model_space_enrollment_keys_active;
    DROP TABLE IF EXISTS model_space_enrollment_keys;
    DROP INDEX IF EXISTS idx_model_space_nodes_enabled_seen;
    DROP TABLE IF EXISTS model_space_nodes;
    DROP INDEX IF EXISTS idx_house_memory_link_effect_receipts_resident;
    DROP TABLE IF EXISTS house_memory_link_effect_receipts;
    -- Rewind all Social records while retaining the 1.30 typed participant columns.
    DROP INDEX IF EXISTS idx_house_social_owner_inspections_created;
    DROP INDEX IF EXISTS idx_house_social_owner_inspections_conversation;
    DROP TABLE IF EXISTS house_social_owner_inspections;
    DROP INDEX IF EXISTS idx_house_social_direct_pairs_first;
    DROP INDEX IF EXISTS idx_house_social_direct_pairs_second;
    DROP TABLE IF EXISTS house_social_direct_pairs;
    DROP INDEX IF EXISTS idx_house_social_message_requests_requester;
    DROP INDEX IF EXISTS idx_house_social_message_requests_recipient;
    DROP INDEX IF EXISTS idx_house_social_message_requests_one_pending_pair;
    DROP TABLE IF EXISTS house_social_message_requests;
    DROP INDEX IF EXISTS idx_house_social_mutes_actor;
    DROP TABLE IF EXISTS house_social_mutes;
    DROP TABLE IF EXISTS house_social_message_preferences;
    DROP INDEX IF EXISTS idx_house_social_audit_created;
    DROP INDEX IF EXISTS idx_house_social_audit_actor;
    DROP TABLE IF EXISTS house_social_audit_events;
    DROP INDEX IF EXISTS idx_house_social_blocks_target;
    DROP TABLE IF EXISTS house_social_blocks;
    DROP INDEX IF EXISTS idx_house_social_relationships_first;
    DROP INDEX IF EXISTS idx_house_social_relationships_second;
    DROP INDEX IF EXISTS idx_house_social_relationships_one_active_pair;
    DROP TABLE IF EXISTS house_social_relationships;
    DROP INDEX IF EXISTS idx_house_social_requests_one_pending_pair;
    DROP INDEX IF EXISTS idx_house_social_requests_requester;
    DROP INDEX IF EXISTS idx_house_social_requests_recipient;
    DROP TABLE IF EXISTS house_social_contact_requests;
    DROP TABLE IF EXISTS house_social_contact_preferences;
    DROP INDEX IF EXISTS idx_house_social_profiles_discovery;
    DROP TABLE IF EXISTS house_social_profiles;
    DROP INDEX IF EXISTS idx_house_provider_attempts_lane_status;
    DROP TABLE IF EXISTS house_social_instance;
    DROP TABLE IF EXISTS house_social_notifications;
    -- Rewind the 1.44 human account preferences along with the migration marker.
    ALTER TABLE house_users DROP COLUMN time_zone_mode;
    ALTER TABLE house_users DROP COLUMN time_zone;
    -- Phase 1 directory-access tables must also be removed before replaying 1.43.0.
    DROP TABLE IF EXISTS house_directory_resident_grants;
    DROP TABLE IF EXISTS house_shared_directories;
    -- Rewind the work-run archive migration using the portable parent-table
    -- rebuild strategy. House deliberately retains these columns in its real
    -- migration down path because SQLite column removal is not portable.
    DROP INDEX IF EXISTS idx_house_work_runs_resident_archive;
    CREATE TABLE house_work_runs_pre_archive (
      id TEXT PRIMARY KEY NOT NULL,
      resident_id TEXT NOT NULL,
      conversation_id TEXT,
      source_turn_id TEXT,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 240),
      objective TEXT NOT NULL CHECK(length(trim(objective)) BETWEEN 1 AND 6000),
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN (
        'queued','running','paused','completed','failed','cancelled','expired','blocked_uncertain'
      )),
      max_duration_ms INTEGER NOT NULL CHECK(max_duration_ms BETWEEN 3600000 AND 86400000),
      slice_timeout_ms INTEGER NOT NULL CHECK(slice_timeout_ms BETWEEN 1000 AND 1800000),
      started_at TEXT,
      deadline_at TEXT NOT NULL,
      completed_slices INTEGER NOT NULL DEFAULT 0 CHECK(completed_slices >= 0),
      next_action TEXT,
      last_turn_id TEXT,
      last_checkpoint_id TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT,
      FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
      FOREIGN KEY (last_checkpoint_id) REFERENCES house_work_checkpoints(id) ON DELETE SET NULL
    );
    INSERT INTO house_work_runs_pre_archive (
      id, resident_id, conversation_id, source_turn_id, title, objective, status,
      max_duration_ms, slice_timeout_ms, started_at, deadline_at, completed_slices,
      next_action, last_turn_id, last_checkpoint_id, error, created_at, updated_at, finished_at
    )
    SELECT
      id, resident_id, conversation_id, source_turn_id, title, objective, status,
      max_duration_ms, slice_timeout_ms, started_at, deadline_at, completed_slices,
      next_action, last_turn_id, last_checkpoint_id, error, created_at, updated_at, finished_at
    FROM house_work_runs;
    DROP TABLE house_work_runs;
    ALTER TABLE house_work_runs_pre_archive RENAME TO house_work_runs;
    CREATE INDEX idx_house_work_runs_resident_status
      ON house_work_runs(resident_id, status, created_at);
    CREATE INDEX idx_house_work_runs_deadline
      ON house_work_runs(status, deadline_at);
    CREATE UNIQUE INDEX idx_house_work_runs_one_active_per_resident
      ON house_work_runs(resident_id)
      WHERE status IN ('queued', 'running', 'paused', 'blocked_uncertain');
    DROP INDEX IF EXISTS idx_conversations_resident_kind_created;
    DROP INDEX IF EXISTS idx_conversations_resident_id;
    CREATE TABLE conversations_legacy (
      id TEXT PRIMARY KEY NOT NULL, resident_id TEXT NOT NULL, room_id TEXT, summary TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','autonomy')),
      created_by_user_id TEXT, updated_at TEXT,
      FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE SET NULL
    );
    INSERT INTO conversations_legacy (id,resident_id,room_id,summary,created_at,kind,created_by_user_id,updated_at)
      SELECT id,resident_id,room_id,summary,created_at,kind,created_by_user_id,updated_at FROM conversations;
    DROP TABLE conversations;
    ALTER TABLE conversations_legacy RENAME TO conversations;
    CREATE INDEX idx_conversations_resident_id ON conversations(resident_id);
    CREATE INDEX idx_conversations_resident_kind_created ON conversations(resident_id,kind,created_at);
    DROP TABLE IF EXISTS house_resident_snapshot_requests;
    DROP TABLE IF EXISTS house_resident_snapshot_state;
    DROP TABLE IF EXISTS conversation_turn_stream_chunks;
    DROP TABLE IF EXISTS house_resident_snapshots;
    DROP TABLE IF EXISTS house_resident_import_id_mappings;
    DROP TABLE IF EXISTS house_resident_import_receipts;
    DELETE FROM schema_version WHERE version IN ('1.32.0', '1.33.0', '1.34.0', '1.35.0', '1.36.0', '1.37.0', '1.38.0', '1.39.0', '1.40.0', '1.41.0', '1.42.0', '1.43.0', '1.44.0', '1.45.0', '1.46.0', '1.47.0', '1.48.0');
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();

  assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'interrupted');
  assert.equal(storage.getWorkRun(run.id).last_checkpoint_id, checkpoint.id);
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).work_run_id, run.id);
  assert.deepEqual(storage.db.prepare('PRAGMA foreign_key_check').all(), []);

  const yielded = storage.updateWorkCheckpoint(checkpoint.id, {
    status: 'yielded',
    next_action: 'Resume from the saved work checkpoint.',
    completed_steps: ['Completed a safely settled capability call.'],
  });
  assert.equal(yielded.status, 'yielded');
  assert.equal(yielded.next_action, 'Resume from the saved work checkpoint.');
  assert.deepEqual(yielded.completed_steps, ['Completed a safely settled capability call.']);
  assert.ok(
    storage.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'house_work_checkpoints'",
    ).get(),
  );
  assert.deepEqual(storage.db.prepare('PRAGMA foreign_key_check').all(), []);
});
