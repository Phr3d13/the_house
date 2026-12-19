import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { AutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';

test('a pre-turn work-run requeue cannot bypass uncertainty from the previous slice', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-prior-outcome-hold-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: 'work-run-prior-outcome-resident',
    name: 'Prior Outcome Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'work-run-prior-outcome-conversation',
    resident_id: resident.id,
  });
  const prior = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'prior-work-run-slice-attempt',
    user_message: { id: 'prior-work-run-slice-user', content: 'Prior slice.' },
  }).turn;
  storage.startConversationTurn(prior.id);
  const providerAttempt = storage.beginProviderAttempt({
    request_id: 'prior-work-run-provider-request',
    turn_id: prior.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: new Date().toISOString(),
    dispatched_at: new Date().toISOString(),
  });
  storage.finishProviderAttempt({
    request_id: providerAttempt.request_id,
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
    finished_at: new Date().toISOString(),
  });
  storage.completeConversationTurn(prior.id, {
    id: 'prior-work-run-slice-assistant',
    content: 'The House turn settled, but provider idleness remains unconfirmed.',
  });

  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Recover the next slice safely',
    objective: 'Do not dispatch while the previous slice remains uncertain.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'running',
    last_turn_id: prior.id,
    completed_slices: 1,
  });
  storage.updateResidentAutonomySettings(resident.id, {
    ...storage.getResidentAutonomySettings(resident.id),
    enabled: false,
    next_wake_at: null,
  });

  const stack = new ResidentWorkStack({ storage, leaseMs: 1000 });
  const queued = await stack.enqueue(resident.id, {
    id: `${run.id}:slice:2`,
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const claimed = await stack.claimNext(resident.id);
  assert.equal(claimed.id, queued.item.id);

  // Simulate a crash after claim but before the next slice's House turn exists.
  const settings = storage.getResidentAutonomySettings(resident.id);
  const lifecycle = stack.list(resident.id);
  lifecycle.items.find(item => item.id === claimed.id).lease_expires_at =
    new Date(Date.now() - 1000).toISOString();
  storage.updateResidentAutonomySettings(resident.id, { ...settings, lifecycle });

  let dispatches = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle() {
        dispatches += 1;
        throw new Error('The previous slice outcome must block the next slice.');
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatches, 0);
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
  assert.notEqual(storage.getWorkRun(run.id).recovery_requires_owner_attestation, true,
    'provider uncertainty must stay in the ordinary provider-review workflow');
  assert.equal(stack.list(resident.id).reason, 'provider_outcome_uncertain');
  assert.equal(
    stack.list(resident.id).items.find(item => item.id === claimed.id).status,
    'pending',
    'the unstarted next slice remains queued after its pre-turn claim is safely returned',
  );
});


test('an expired work-run deadline cannot bypass an unresolved prior provider outcome', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-expiry-outcome-hold-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: 'expired-work-run-outcome-resident',
    name: 'Expired Work Run Outcome Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'expired-work-run-outcome-conversation',
    resident_id: resident.id,
  });
  const prior = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'expired-work-run-prior-slice',
    user_message: { id: 'expired-work-run-prior-user', content: 'Prior slice.' },
  }).turn;
  storage.startConversationTurn(prior.id);
  const providerAttempt = storage.beginProviderAttempt({
    request_id: 'expired-work-run-provider-request',
    turn_id: prior.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: new Date().toISOString(),
    dispatched_at: new Date().toISOString(),
  });
  storage.finishProviderAttempt({
    request_id: providerAttempt.request_id,
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
    finished_at: new Date().toISOString(),
  });
  storage.completeConversationTurn(prior.id, {
    id: 'expired-work-run-prior-assistant',
    content: 'The House turn settled, but provider idleness remains unconfirmed.',
  });

  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Do not erase unresolved outcomes at expiry',
    objective: 'Keep the resident paused until the previous provider outcome is reviewed.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'running',
    last_turn_id: prior.id,
    deadline_at: new Date(Date.now() - 1000).toISOString(),
  });
  storage.updateResidentAutonomySettings(resident.id, {
    ...storage.getResidentAutonomySettings(resident.id),
    enabled: false,
    next_wake_at: null,
  });

  const stack = new ResidentWorkStack({ storage });
  const queued = await stack.enqueue(resident.id, {
    id: run.id + ':slice:2',
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  let dispatches = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle() {
        dispatches += 1;
        throw new Error('An unresolved prior provider outcome must block dispatch.');
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list(resident.id);
  assert.equal(dispatches, 0);
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
  assert.notEqual(
    storage.getWorkRun(run.id).recovery_requires_owner_attestation,
    true,
    'provider uncertainty belongs in the existing provider-review workflow, not structural owner attestation',
  );
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(lifecycle.items.find(item => item.id === queued.item.id).status, 'pending',
    'the unstarted next slice must remain queued behind the safety hold');
});

