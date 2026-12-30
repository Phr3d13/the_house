import test from 'node:test';
import assert from 'node:assert/strict';
import { ResidentWorkStack, getWorkItemPolicy, isResidentPaused } from '../src/agency/resident-work-stack.js';

function createStorage() {
  const settings = new Map();
  return {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        enabled: true,
        lifecycle: { mode: 'awake', reason: 'initial', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
  };
}

test('Doctor consultation pages interrupt rest while Steward response notices preserve it', () => {
  assert.equal(getWorkItemPolicy('doctor_consultation').priority, 92);
  assert.equal(getWorkItemPolicy('doctor_consultation').wake, 'interrupt_rest');
  assert.equal(getWorkItemPolicy('steward_doctor_response').priority, 78);
  assert.equal(getWorkItemPolicy('steward_doctor_response').wake, 'preserve_rest');
});

test('resident lifecycle observer receives a persisted snapshot after each work-stack write', async () => {
  const storage = createStorage();
  const observed = [];
  const stack = new ResidentWorkStack({
    storage,
    onChange: (residentId, lifecycle) => observed.push({ residentId, lifecycle }),
  });
  await stack.enqueue('resident-a', { id: 'activity-1', type: 'continuation', payload: { title: 'Review findings' } });
  const latest = observed.at(-1);
  assert.equal(latest.residentId, 'resident-a');
  assert.equal(latest.lifecycle.items[0].id, 'activity-1');
  assert.equal(storage.getResidentAutonomySettings('resident-a').lifecycle.items[0].id, 'activity-1');
  await stack.claimNext('resident-a');
  assert.equal(observed.at(-1).lifecycle.phase, 'acting');
  assert.equal(observed.at(-1).lifecycle.current_action.summary, 'Review findings');
});

test('resident work stack prioritizes owner messages while preserving FIFO within priority', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-a', { id: 'desire-1', type: 'desire', payload: { text: 'research' } });
  await stack.enqueue('resident-a', { id: 'owner-1', type: 'owner_message', payload: { text: 'first' } });
  await stack.enqueue('resident-a', { id: 'owner-2', type: 'owner_message', payload: { text: 'second' } });

  const first = await stack.claimNext('resident-a');
  assert.equal(first.id, 'owner-1');
  assert.equal(first.attempts, 1);
  assert.equal((await stack.settle('resident-a', first.id, first.lease_id)).success, true);

  const second = await stack.claimNext('resident-a');
  assert.equal(second.id, 'owner-2');
});

test('work stack deduplicates source events and rejects stale lease settlement', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const first = await stack.enqueue('resident-a', {
    id: 'tool-event-1', type: 'tool_result', source_id: 'tool-call-1',
  });
  const duplicate = await stack.enqueue('resident-a', {
    id: 'tool-event-2', type: 'tool_result', source_id: 'tool-call-1',
  });
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  const claimed = await stack.claimNext('resident-a');
  assert.deepEqual(
    await stack.settle('resident-a', claimed.id, 'expired-lease'),
    { success: false, code: 'STALE_WORK_LEASE' },
  );
  assert.equal((await stack.settle('resident-a', claimed.id, claimed.lease_id)).success, true);
});

test('active work-item leases can be renewed without changing the attempt identity', async () => {
  const storage = createStorage();
  let now = new Date('2026-12-11T07:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: () => now, leaseMs: 1000 });
  await stack.enqueue('resident-lease-renewal', { id: 'long-running-work', type: 'continuation' });
  const claimed = await stack.claimNext('resident-lease-renewal');
  const originalExpiry = Date.parse(claimed.lease_expires_at);
  now = new Date('2026-12-11T07:00:00.500Z');
  const renewed = await stack.renewClaim(
    'resident-lease-renewal', claimed.id, claimed.lease_id, { leaseMs: 2000 },
  );
  assert.equal(renewed.lease_id, claimed.lease_id);
  assert.equal(renewed.active_attempt_key, claimed.active_attempt_key);
  assert.equal(Date.parse(renewed.lease_expires_at), now.getTime() + 2000);
  assert.ok(Date.parse(renewed.lease_expires_at) > originalExpiry);
  now = new Date('2026-12-11T07:00:01.100Z');
  assert.equal(await stack.claimNext('resident-lease-renewal'), null,
    'a lease heartbeat prevents another worker from reclaiming a live multi-hour attempt');
  assert.equal((await stack.settle('resident-lease-renewal', claimed.id, claimed.lease_id)).success, true);
  assert.equal(await stack.renewClaim('resident-lease-renewal', claimed.id, claimed.lease_id), null,
    'a settled lease cannot be renewed');
});

test('expired work leases are recovered after a process interruption', async () => {
  const storage = createStorage();
  let now = new Date('2026-12-11T07:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: () => now, leaseMs: 1000 });
  await stack.enqueue('resident-a', { id: 'continuation-1', type: 'continuation' });
  const claimed = await stack.claimNext('resident-a');
  now = new Date('2026-12-11T07:00:02.000Z');
  const recovered = await stack.claimNext('resident-a');
  assert.equal(recovered.id, claimed.id);
  assert.equal(recovered.attempts, 2);
  assert.notEqual(recovered.lease_id, claimed.lease_id);
  assert.equal(recovered.active_attempt_key, claimed.active_attempt_key,
    'a recovered claim must not replay a turn under a new idempotency key');
  await stack.settle('resident-a', recovered.id, recovered.lease_id, 'pending', {
    retry_after_at: '2026-12-11T07:00:10.000Z',
  });
  now = new Date('2026-12-11T07:00:11.000Z');
  const safeRetry = await stack.claimNext('resident-a');
  assert.notEqual(safeRetry.active_attempt_key, claimed.active_attempt_key,
    'a confirmed safe retry must receive a new idempotency key');
});

test('claimed work with a missing or malformed lease expiry is recoverable', async () => {
  for (const leaseExpiry of [null, 'not-a-date']) {
    const storage = createStorage();
    let now = new Date('2026-12-11T07:00:00.000Z');
    const stack = new ResidentWorkStack({ storage, now: () => now, leaseMs: 1000 });
    await stack.enqueue('resident-a', { id: 'recover-corrupt-lease', type: 'continuation' });
    const claimed = await stack.claimNext('resident-a');

    const settings = storage.getResidentAutonomySettings('resident-a');
    const item = settings.lifecycle.items.find(entry => entry.id === claimed.id);
    item.lease_expires_at = leaseExpiry;
    storage.updateResidentAutonomySettings('resident-a', settings);

    now = new Date('2026-12-11T07:00:00.500Z');
    const recovered = await stack.claimNext('resident-a');
    assert.equal(recovered.id, claimed.id);
    assert.notEqual(recovered.lease_id, claimed.lease_id);
    assert.equal(recovered.active_attempt_key, claimed.active_attempt_key);
  }
});

test('desires wake a sleeping resident and prevent sleeping with pending work', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  assert.equal((await stack.setMode('resident-a', 'asleep', 'no worthwhile work')).success, true);
  const added = await stack.addDesire('resident-a', {
    content: 'Investigate a question from a past conversation',
    source_ids: ['experience-1'],
  });
  assert.equal(added.duplicate, false);
  assert.equal(stack.list('resident-a').mode, 'awake');
  assert.equal(stack.list('resident-a').reason, 'new_desire');
  const sleep = await stack.setMode('resident-a', 'asleep', 'should not sleep yet');
  assert.equal(sleep.success, false);
  assert.equal(sleep.code, 'WORK_REMAINS_PENDING');
});

test('completed work can be followed by sleep without losing desire history', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.addDesire('resident-a', { content: 'Explore a useful topic' });
  const item = await stack.claimNext('resident-a');
  await stack.settle('resident-a', item.id, item.lease_id);
  const sleeping = await stack.setMode('resident-a', 'asleep', 'no worthwhile work remains');
  assert.equal(sleeping.success, true);
  assert.equal(stack.list('resident-a').desires[0].content, 'Explore a useful topic');
});

test('a new owner event can interrupt a bounded rest without discarding queued work', async () => {
  const clock = () => new Date('2026-12-11T12:00:00.000Z');
  const stack = new ResidentWorkStack({ storage: createStorage(), now: clock });
  await stack.enqueue('resident-a', {
    id: 'deferred-work', type: 'continuation', payload: { reason: 'preserve this work' },
  });
  const rested = await stack.setMode('resident-a', 'asleep', 'session_slice_limit', {
    allowPending: true,
    restUntil: '2026-12-11T12:05:00.000Z',
  });
  assert.equal(rested.success, true);
  assert.equal(stack.list('resident-a').items[0].status, 'pending');

  await stack.enqueue('resident-a', {
    id: 'new-owner-event', type: 'owner_message', source_id: 'owner-turn-new',
    payload: { content: 'I have something new to ask.' },
  });
  const lifecycle = stack.list('resident-a');
  assert.equal(lifecycle.mode, 'awake');
  assert.equal(lifecycle.rest_until, null);
  assert.equal(lifecycle.session_slices, 0);
  assert.equal(lifecycle.items.find(item => item.id === 'deferred-work').status, 'pending');
  assert.equal(lifecycle.items.find(item => item.id === 'new-owner-event').status, 'pending');
});

test('memory review is a distinct work phase and deduplicates by experience source', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const first = await stack.enqueueMemoryReview('resident-a', {
    source_id: 'experience-42',
    reason: 'meaningful decision',
    payload: { summary: 'A durable project decision was made.' },
  });
  const duplicate = await stack.enqueueMemoryReview('resident-a', {
    source_id: 'experience-42',
    reason: 'retry after reconnect',
  });
  assert.equal(first.item.type, 'memory_review');
  assert.equal(first.item.priority, 78);
  assert.equal(duplicate.duplicate, true);
  const claimed = await stack.claimNext('resident-a');
  assert.equal(claimed.type, 'memory_review');
  assert.equal(claimed.payload.reason, 'meaningful decision');
});

test('directly handled owner events can be settled without acquiring a worker lease', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-a', {
    id: 'owner-message-turn-1',
    type: 'owner_message',
    source_id: 'turn-1',
    payload: { turn_id: 'turn-1' },
  });
  const settled = await stack.settlePending('resident-a', 'owner-message-turn-1', 'completed', {
    turn_id: 'turn-1',
  });
  assert.equal(settled.success, true);
  assert.equal(settled.item.status, 'completed');
  assert.deepEqual(settled.item.result, { turn_id: 'turn-1' });
  assert.equal(await stack.claimNext('resident-a'), null);
});

test('completing a desire work item records consideration, not an assumed pursuit decision', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const added = await stack.addDesire('resident-a', { content: 'Investigate a useful open question' });
  const item = await stack.claimNext('resident-a');
  await stack.settle('resident-a', item.id, item.lease_id, 'completed', { note: 'One useful step taken' });
  const desire = stack.list('resident-a').desires.find(entry => entry.id === added.desire.id);
  assert.equal(desire.status, 'considered');
  assert.ok(desire.considered_at);
  assert.equal(desire.settled_at, undefined);
});

test('cancelling a desire work item does not record a resident decline', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const added = await stack.addDesire('resident-a', { content: 'Explore an open question' });
  const item = await stack.claimNext('resident-a');
  await stack.settle('resident-a', item.id, item.lease_id, 'cancelled', {
    reason: 'House server shutdown',
  });
  const desire = stack.list('resident-a').desires.find(entry => entry.id === added.desire.id);
  assert.equal(desire.status, 'active');
  assert.ok(desire.last_attempt_cancelled_at);
  assert.equal(desire.settled_at, undefined);
});

test('creating an intention from a desire records an explicit pursuit decision', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const added = await stack.addDesire('resident-a', { content: 'Understand a difficult topic' });
  const intention = await stack.manageIntention('resident-a', {
    action: 'create',
    title: 'Study the difficult topic',
    source_desire_id: added.desire.id,
    next_action: 'Find a reliable introduction.',
  });
  const desire = stack.list('resident-a').desires.find(entry => entry.id === added.desire.id);
  assert.equal(desire.status, 'pursued');
  assert.equal(desire.intention_id, intention.intention.id);
  assert.ok(desire.pursued_at);
});

test('pending continuation requests coalesce to one next slice', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-a', {
    id: 'continuation-first',
    type: 'continuation',
    source_id: 'continuation:first',
    payload: { reason: 'finish the research', previous_item_id: 'first' },
  });
  const merged = await stack.enqueue('resident-a', {
    id: 'continuation-second',
    type: 'continuation',
    source_id: 'continuation:second',
    payload: { reason: 'include the new owner question', previous_item_id: 'second' },
  });
  assert.equal(merged.coalesced, true);
  const pending = stack.list('resident-a').items.filter(item =>
    item.type === 'continuation' && item.status === 'pending',
  );
  assert.equal(pending.length, 1);
  assert.equal(pending[0].payload.reason, 'include the new owner question');
  assert.equal(pending[0].payload.previous_item_id, 'second');
});

test('durable intentions persist across bounded slices and can be updated or completed', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const created = await stack.manageIntention('resident-a', {
    action: 'create',
    title: 'Understand the new autonomy lifecycle',
    description: 'Trace the scheduler and runtime context end to end.',
    next_action: 'Inspect the first autonomous continuation.',
    source_context: {
      turn_id: 'owner-turn-1',
      conversation_id: 'owner-conversation-1',
      message_id: 'owner-message-1',
      owner_message: 'Please follow up on this.',
      origin_kind: 'accepted_owner_request',
      accepted_at: '2026-12-29T16:10:00.000Z',
      source_message_created_at: '2026-12-29T16:00:00.000Z',
      source_speaker_kind: 'owner',
    },
  });
  assert.equal(created.intention.status, 'active');
  assert.equal(created.intention.source_context.origin_kind, 'accepted_owner_request');
  assert.equal(created.intention.source_context.accepted_at, '2026-12-29T16:10:00.000Z');
  assert.equal(created.intention.source_context.source_message_created_at, '2026-12-29T16:00:00.000Z');
  assert.equal(created.intention.source_context.source_speaker_kind, 'owner');
  assert.equal(stack.list('resident-a').phase, 'considering');

  const first = await stack.claimNext('resident-a');
  assert.equal(first.type, 'intention');
  assert.equal(first.payload.intention_id, created.intention.id);
  assert.equal(first.payload.turn_id, 'owner-turn-1');
  assert.equal(first.payload.owner_message, 'Please follow up on this.');
  assert.equal(first.payload.origin_kind, 'accepted_owner_request');
  assert.equal(first.payload.accepted_at, '2026-12-29T16:10:00.000Z');
  assert.equal(first.payload.source_message_created_at, '2026-12-29T16:00:00.000Z');
  assert.equal(first.payload.source_speaker_kind, 'owner');
  assert.equal(stack.list('resident-a').phase, 'acting');
  await stack.settle('resident-a', first.id, first.lease_id, 'completed');
  assert.equal(stack.list('resident-a').phase, 'reviewing');

  await stack.manageIntention('resident-a', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Compare the next autonomous turn with the original owner interaction.',
  });
  const updatedWork = stack.list('resident-a').items.find(item =>
    item.type === 'intention' && item.status === 'pending');
  assert.equal(updatedWork.payload.next_action,
    'Compare the next autonomous turn with the original owner interaction.');

  await stack.manageIntention('resident-a', {
    action: 'complete',
    intention_id: created.intention.id,
  });
  const final = stack.list('resident-a');
  assert.equal(final.intentions[0].status, 'completed');
  assert.equal(final.items.find(item => item.id === updatedWork.id).status, 'superseded');
});

test('intention listing defaults to compact active records and supports explicit history, status, and pagination', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const active = await stack.manageIntention('resident-a', {
    action: 'create',
    title: 'Active intention',
    description: 'A current objective worth pursuing.',
    next_action: 'Take the next useful step.',
    source_context: {
      turn_id: 'owner-turn-active',
      owner_message: 'A historical owner message that should not be included by default.',
    },
  });
  const completed = await stack.manageIntention('resident-a', {
    action: 'create',
    title: 'Completed intention',
  });
  await stack.manageIntention('resident-a', {
    action: 'complete',
    intention_id: completed.intention.id,
  });
  const abandoned = await stack.manageIntention('resident-a', {
    action: 'create',
    title: 'Abandoned intention',
  });
  await stack.manageIntention('resident-a', {
    action: 'abandon',
    intention_id: abandoned.intention.id,
  });

  const defaults = await stack.manageIntention('resident-a', { action: 'list' });
  assert.equal(defaults.status_filter, 'active');
  assert.equal(defaults.total, 1);
  assert.equal(defaults.intentions.length, 1);
  assert.equal(defaults.intentions[0].id, active.intention.id);
  assert.equal(defaults.intentions[0].next_action, 'Take the next useful step.');
  assert.equal(defaults.intentions[0].status, 'active');
  assert.equal(Object.hasOwn(defaults.intentions[0], 'source_context'), false);
  assert.equal(Object.hasOwn(defaults.intentions[0], 'decisions'), false);

  const firstPage = await stack.manageIntention('resident-a', {
    action: 'list',
    status: 'all',
    limit: 2,
  });
  assert.deepEqual(firstPage.intentions.map(item => item.status), ['active', 'completed']);
  assert.equal(firstPage.total, 3);
  assert.equal(firstPage.has_more, true);
  assert.equal(firstPage.next_offset, 2);

  const secondPage = await stack.manageIntention('resident-a', {
    action: 'list',
    status: 'all',
    limit: 2,
    offset: firstPage.next_offset,
  });
  assert.deepEqual(secondPage.intentions.map(item => item.status), ['abandoned']);
  assert.equal(secondPage.has_more, false);
  assert.equal(secondPage.next_offset, null);

  const abandonedOnly = await stack.manageIntention('resident-a', {
    action: 'list',
    status: 'abandoned',
  });
  assert.deepEqual(abandonedOnly.intentions.map(item => item.id), [abandoned.intention.id]);

  const withHistory = await stack.manageIntention('resident-a', {
    action: 'list',
    status: 'all',
    include_history: true,
  });
  const activeWithHistory = withHistory.intentions.find(item => item.id === active.intention.id);
  assert.equal(activeWithHistory.source_context.owner_message,
    'A historical owner message that should not be included by default.');
  assert.deepEqual(activeWithHistory.decisions.map(item => item.action), ['create']);
  assert.deepEqual(
    withHistory.intentions.find(item => item.id === completed.intention.id).decisions.map(item => item.action),
    ['create', 'complete'],
  );

  await assert.rejects(
    stack.manageIntention('resident-a', { action: 'list', status: 'pending' }),
    /status must be active, completed, abandoned, or all/,
  );
  await assert.rejects(
    stack.manageIntention('resident-a', { action: 'list', limit: 0 }),
    /limit must be an integer between 1 and 50/,
  );
});

test('dreaming is visible as a phase without waking the sleeping resident', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.setMode('resident-a', 'asleep', 'no worthwhile work');
  const dreaming = await stack.setPhase('resident-a', 'dreaming', { reason: 'scheduled_dreaming' });
  assert.equal(dreaming.mode, 'asleep');
  assert.equal(dreaming.phase, 'dreaming');
  const saving = await stack.setPhase('resident-a', 'saving_memory', { reason: 'memory_checkpoint' });
  assert.equal(saving.mode, 'awake');
  assert.equal(saving.phase, 'saving_memory');
  const sleeping = await stack.setPhase('resident-a', 'asleep', { reason: 'dreaming_complete_no_desire' });
  assert.equal(sleeping.mode, 'asleep');
  assert.equal(sleeping.phase, 'asleep');
});

test('a full work stack never evicts pending work and prunes terminal history first', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  for (let index = 0; index < 500; index += 1) {
    await stack.enqueue('resident-capacity', {
      id: `pending-${index}`,
      type: 'owner_message',
      payload: { index },
    });
  }
  await assert.rejects(
    stack.enqueue('resident-capacity', { id: 'must-not-evict', type: 'owner_message' }),
    /will not discard pending or claimed work/,
  );
  assert.equal(stack.list('resident-capacity').items.length, 500);
  assert.equal(stack.list('resident-capacity').items[0].id, 'pending-0');

  const first = await stack.claimNext('resident-capacity');
  await stack.settle('resident-capacity', first.id, first.lease_id, 'completed');
  await stack.enqueue('resident-capacity', { id: 'new-work', type: 'owner_message' });
  const afterPrune = stack.list('resident-capacity').items;
  assert.equal(afterPrune.length, 500);
  assert.ok(!afterPrune.some(item => item.id === 'pending-0'));
  assert.ok(afterPrune.some(item => item.id === 'new-work'));
  assert.equal(afterPrune.filter(item => item.status === 'pending').length, 500);
});

test('owner work arriving during a claimed slice does not replace its session identity', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-session-owner', {
    id: 'active-self-work', type: 'continuation',
  });
  await stack.claimNext('resident-session-owner');
  const before = stack.list('resident-session-owner');

  await stack.enqueue('resident-session-owner', {
    id: 'arriving-owner-work',
    type: 'owner_message',
    payload: { content: 'A new owner message arrived.' },
  });
  const after = stack.list('resident-session-owner');
  assert.equal(after.session_id, before.session_id);
  assert.equal(after.session_started_at, before.session_started_at);
  assert.equal(after.session_slices, before.session_slices);
  assert.equal(after.phase, 'acting');
  assert.deepEqual(after.current_action, before.current_action);
});

test('work attempts create one provenance-linked checkpoint and recover it idempotently', async () => {
  const settings = new Map();
  const checkpoints = new Map();
  let nextCheckpointId = 1;
  const storage = {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        enabled: true,
        lifecycle: { mode: 'awake', reason: 'initial', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, activeAttemptKey) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId &&
        checkpoint.work_item_id === workItemId &&
        checkpoint.active_attempt_key === activeAttemptKey) || null;
    },
    getLatestWorkCheckpointForWorkItem(residentId, workItemId) {
      return [...checkpoints.values()].filter(checkpoint =>
        checkpoint.resident_id === residentId && checkpoint.work_item_id === workItemId)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] || null;
    },
    createWorkCheckpoint(input) {
      const checkpoint = {
        id: `checkpoint-${nextCheckpointId++}`,
        completed_steps: [], findings: [], unresolved_questions: [],
        created_at: '2026-12-11T00:00:00.000Z',
        updated_at: '2026-12-11T00:00:00.000Z',
        ...structuredClone(input),
      };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    updateWorkCheckpoint(id, updates) {
      const checkpoint = checkpoints.get(id);
      if (!checkpoint) return null;
      Object.assign(checkpoint, structuredClone(updates), {
        updated_at: '2026-12-11T00:00:01.000Z',
      });
      return structuredClone(checkpoint);
    },
    listWorkCheckpoints(residentId, { status } = {}) {
      return [...checkpoints.values()].filter(checkpoint =>
        checkpoint.resident_id === residentId && (!status || checkpoint.status === status))
        .map(checkpoint => structuredClone(checkpoint));
    },
  };
  let now = new Date('2026-12-11T07:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: () => now, leaseMs: 1000 });
  await stack.enqueue('resident-a', {
    id: 'checkpointed-work',
    type: 'continuation',
    source_id: 'source-event-a',
    payload: {
      title: 'Trace the durable work lifecycle',
      source_ids: ['source-event-b'],
      next_action: 'Inspect the persistence boundary.',
    },
  });

  const first = await stack.claimNext('resident-a');
  const firstCheckpoint = storage.getWorkCheckpointByAttempt(
    'resident-a', first.id, first.active_attempt_key,
  );
  assert.ok(firstCheckpoint);
  assert.equal(firstCheckpoint.work_item_id, first.id);
  assert.equal(firstCheckpoint.active_attempt_key, first.active_attempt_key);
  assert.equal(firstCheckpoint.attempt_number, 1);
  assert.ok(firstCheckpoint.session_id);
  assert.deepEqual(firstCheckpoint.source_event_ids, ['source-event-a', 'source-event-b']);
  assert.equal(firstCheckpoint.intent, 'Trace the durable work lifecycle');
  assert.equal(firstCheckpoint.next_action, 'Inspect the persistence boundary.');

  now = new Date('2026-12-11T07:00:02.000Z');
  const recovered = await stack.claimNext('resident-a');
  const recoveredCheckpoint = storage.getWorkCheckpointByAttempt(
    'resident-a', recovered.id, recovered.active_attempt_key,
  );
  assert.equal(recoveredCheckpoint.id, firstCheckpoint.id,
    'crash recovery must reuse the checkpoint for the same active attempt');
  assert.equal(recoveredCheckpoint.attempt_number, 2);
  assert.equal(recovered.active_attempt_key, first.active_attempt_key);
  assert.equal(recoveredCheckpoint.session_id, firstCheckpoint.session_id);

  const safeRetry = await stack.settle('resident-a', recovered.id, recovered.lease_id, 'pending', {
    retry_after_at: '2026-12-11T07:00:10.000Z',
  });
  assert.equal(safeRetry.success, true);
  const priorAttempt = storage.getWorkCheckpointByAttempt(
    'resident-a', recovered.id, recovered.active_attempt_key,
  );
  assert.equal(priorAttempt.status, 'interrupted',
    'a known-safe retry closes the prior attempt checkpoint without calling the work completed');

  now = new Date('2026-12-11T07:00:11.000Z');
  const nextAttempt = await stack.claimNext('resident-a');
  assert.notEqual(nextAttempt.active_attempt_key, recovered.active_attempt_key);
  const nextCheckpoint = storage.getWorkCheckpointByAttempt(
    'resident-a', nextAttempt.id, nextAttempt.active_attempt_key,
  );
  assert.notEqual(nextCheckpoint.id, priorAttempt.id);
  assert.equal(nextAttempt.checkpoint_id, nextCheckpoint.id);

  const settled = await stack.settle('resident-a', nextAttempt.id, nextAttempt.lease_id, 'completed', {
    turn_id: 'autonomy-turn-3',
  });
  assert.equal(settled.success, true);
  const completed = storage.getWorkCheckpointByAttempt(
    'resident-a', nextAttempt.id, nextAttempt.active_attempt_key,
  );
  assert.equal(completed.status, 'completed');
  assert.equal(completed.next_action, null);
  assert.ok(completed.source_event_ids.includes('autonomy-turn-3'));
  assert.equal(completed.completed_steps.includes(
    `House recorded work item ${nextAttempt.id} as completed.`,
  ), true);
});

test('rest interrupts active session checkpoints and preserves the session identity', async () => {
  const settings = new Map();
  const checkpoints = new Map();
  const storage = {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        lifecycle: { mode: 'awake', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId &&
        checkpoint.work_item_id === workItemId &&
        checkpoint.active_attempt_key === attemptKey) || null;
    },
    createWorkCheckpoint(input) {
      const checkpoint = { id: 'rest-checkpoint', ...structuredClone(input) };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    updateWorkCheckpoint(id, updates) {
      const checkpoint = checkpoints.get(id);
      Object.assign(checkpoint, structuredClone(updates));
      return structuredClone(checkpoint);
    },
    listWorkCheckpoints(_residentId, { status } = {}) {
      return [...checkpoints.values()].filter(checkpoint => !status || checkpoint.status === status);
    },
  };
  const stack = new ResidentWorkStack({ storage });
  await stack.enqueue('resident-a', { id: 'rest-work', type: 'continuation' });
  await stack.claimNext('resident-a');
  const sessionId = stack.list('resident-a').session_id;
  assert.ok(sessionId);
  assert.equal(checkpoints.get('rest-checkpoint').status, 'active');

  const rested = await stack.setMode('resident-a', 'asleep', 'session_limit', {
    allowPending: true,
    restUntil: '2026-12-11T07:05:00.000Z',
  });
  assert.equal(rested.success, true);
  assert.equal(checkpoints.get('rest-checkpoint').status, 'interrupted');
  assert.equal(rested.state.last_session_id, sessionId);
  assert.equal(rested.state.session_id, null);
  await stack.reconcileCheckpoints('resident-a');
  assert.equal(checkpoints.get('rest-checkpoint').status, 'interrupted',
    'scheduler reconciliation must not reactivate a checkpoint during rest');
});

test('intention changes update or close its active work checkpoint', async () => {
  const settings = new Map();
  const checkpoints = new Map();
  const storage = {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        lifecycle: { mode: 'awake', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId &&
        checkpoint.work_item_id === workItemId &&
        checkpoint.active_attempt_key === attemptKey) || null;
    },
    getLatestWorkCheckpointForWorkItem(residentId, workItemId) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId && checkpoint.work_item_id === workItemId) || null;
    },
    createWorkCheckpoint(input) {
      const checkpoint = { id: 'intention-checkpoint', ...structuredClone(input) };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    updateWorkCheckpoint(id, updates) {
      const checkpoint = checkpoints.get(id);
      Object.assign(checkpoint, structuredClone(updates));
      return structuredClone(checkpoint);
    },
  };
  const stack = new ResidentWorkStack({ storage });
  const created = await stack.manageIntention('resident-a', {
    action: 'create',
    title: 'Study durable execution',
    next_action: 'Map the lifecycle.',
  });
  const item = await stack.claimNext('resident-a');
  assert.equal(item.type, 'intention');
  const checkpoint = [...checkpoints.values()][0];
  assert.equal(checkpoint.work_item_id, item.id);

  await stack.manageIntention('resident-a', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Inspect restart recovery.',
  });
  assert.equal(checkpoint.intent, 'Study durable execution');
  assert.equal(checkpoint.next_action, 'Inspect restart recovery.');

  await stack.manageIntention('resident-a', {
    action: 'complete',
    intention_id: created.intention.id,
  });
  assert.equal(checkpoint.status, 'completed');
  assert.equal(checkpoint.next_action, null);
  await stack.reconcileCheckpoints('resident-a');
  assert.equal(checkpoint.status, 'completed',
    'reconciliation must not reopen work after the resident completes its intention');
});

test('checkpoint persistence failures recover without duplicating or replaying work', async () => {
  const settings = new Map();
  const checkpoints = new Map();
  let createFailures = 1;
  // One update fails during settlement; the next fails during reconciliation.
  let updateFailures = 2;
  const storage = {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        lifecycle: { mode: 'awake', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId &&
        checkpoint.work_item_id === workItemId &&
        checkpoint.active_attempt_key === attemptKey) || null;
    },
    createWorkCheckpoint(input) {
      if (createFailures-- > 0) throw new Error('simulated checkpoint insert failure');
      const checkpoint = {
        id: 'failure-injection-checkpoint',
        completed_steps: [], findings: [], unresolved_questions: [],
        ...structuredClone(input),
      };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    updateWorkCheckpoint(id, updates) {
      if (updateFailures-- > 0) throw new Error('simulated checkpoint update failure');
      const checkpoint = checkpoints.get(id);
      Object.assign(checkpoint, structuredClone(updates));
      return structuredClone(checkpoint);
    },
    listWorkCheckpoints(_residentId, { status } = {}) {
      return [...checkpoints.values()].filter(checkpoint => !status || checkpoint.status === status)
        .map(checkpoint => structuredClone(checkpoint));
    },
  };
  let now = new Date('2026-12-11T08:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: () => now, leaseMs: 1000 });
  await stack.enqueue('resident-a', {
    id: 'failure-injection-work',
    type: 'continuation',
    payload: { title: 'Recover checkpoint persistence' },
  });

  await assert.rejects(stack.claimNext('resident-a'), /simulated checkpoint insert failure/);
  const persistedClaim = stack.list('resident-a').items.find(item => item.id === 'failure-injection-work');
  const activeAttemptKey = persistedClaim.active_attempt_key;
  assert.equal(persistedClaim.status, 'claimed');

  now = new Date('2026-12-11T08:00:02.000Z');
  const recovered = await stack.claimNext('resident-a');
  assert.equal(recovered.active_attempt_key, activeAttemptKey);
  assert.equal(checkpoints.size, 1);

  await assert.rejects(
    stack.settle('resident-a', recovered.id, recovered.lease_id, 'completed'),
    /simulated checkpoint update failure/,
  );
  assert.equal(stack.list('resident-a').items.find(item => item.id === recovered.id).status, 'completed');

  await assert.rejects(
    stack.reconcileCheckpoints('resident-a'),
    /simulated checkpoint update failure/,
  );
  const reconciled = await stack.reconcileCheckpoints('resident-a');
  assert.equal(reconciled, 1);
  const checkpoint = storage.getWorkCheckpointByAttempt(
    'resident-a', recovered.id, activeAttemptKey,
  );
  assert.equal(checkpoint.status, 'completed');
  assert.equal(checkpoint.completed_steps.includes(
    `House recorded work item ${recovered.id} as completed.`,
  ), true);
});

test('work item payloads are bounded before they enter durable lifecycle state', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await assert.rejects(
    stack.enqueue('resident-payload-limit', {
      type: 'continuation',
      payload: { content: 'x'.repeat(16001) },
    }),
    /payload exceeds the 16000-character limit/,
  );
  assert.equal(stack.list('resident-payload-limit').items.length, 0);
});

test('authoritative work lifecycle writes recover cleanly when persistence fails before checkpoint mirroring', async () => {
  const settings = new Map();
  const checkpoints = new Map();
  let nextCheckpointId = 1;
  let lifecycleWriteCount = 0;
  let failOnLifecycleWrite = 0;
  const storage = {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        lifecycle: { mode: 'awake', reason: 'initial', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      lifecycleWriteCount += 1;
      if (lifecycleWriteCount === failOnLifecycleWrite) {
        failOnLifecycleWrite = 0;
        throw new Error('simulated lifecycle persistence failure');
      }
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId &&
        checkpoint.work_item_id === workItemId &&
        checkpoint.active_attempt_key === attemptKey) || null;
    },
    createWorkCheckpoint(input) {
      const checkpoint = {
        id: `fault-checkpoint-${nextCheckpointId++}`,
        completed_steps: [], findings: [], unresolved_questions: [],
        ...structuredClone(input),
      };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    updateWorkCheckpoint(id, updates) {
      const checkpoint = checkpoints.get(id);
      Object.assign(checkpoint, structuredClone(updates));
      return structuredClone(checkpoint);
    },
    listWorkCheckpoints(residentId, { status } = {}) {
      return [...checkpoints.values()].filter(checkpoint =>
        checkpoint.resident_id === residentId && (!status || checkpoint.status === status))
        .map(checkpoint => structuredClone(checkpoint));
    },
  };
  const stack = new ResidentWorkStack({ storage });
  await stack.enqueue('resident-fault', {
    id: 'lifecycle-write-fault-work',
    type: 'continuation',
    payload: { title: 'Verify authoritative write ordering' },
  });

  failOnLifecycleWrite = lifecycleWriteCount + 1;
  await assert.rejects(stack.claimNext('resident-fault'), /simulated lifecycle persistence failure/);
  assert.equal(stack.list('resident-fault').items[0].status, 'pending');
  assert.equal(checkpoints.size, 0, 'a checkpoint must not be created for an uncommitted claim');

  const claimed = await stack.claimNext('resident-fault');
  const checkpoint = storage.getWorkCheckpointByAttempt(
    'resident-fault', claimed.id, claimed.active_attempt_key,
  );
  assert.ok(checkpoint);
  assert.equal(checkpoint.status, 'active');

  failOnLifecycleWrite = lifecycleWriteCount + 1;
  await assert.rejects(
    stack.settle('resident-fault', claimed.id, claimed.lease_id, 'completed'),
    /simulated lifecycle persistence failure/,
  );
  assert.equal(stack.list('resident-fault').items[0].status, 'claimed');
  assert.equal(checkpoint.status, 'active');

  const settled = await stack.settle('resident-fault', claimed.id, claimed.lease_id, 'completed', {
    turn_id: 'lifecycle-write-fault-turn',
  });
  assert.equal(settled.success, true);
  assert.equal(stack.list('resident-fault').items[0].status, 'completed');
  assert.equal(storage.getWorkCheckpointByAttempt(
    'resident-fault', claimed.id, claimed.active_attempt_key,
  ).status, 'completed');

  await stack.enqueue('resident-fault', {
    id: 'checkpoint-attachment-fault-work',
    type: 'continuation',
    payload: { title: 'Recover checkpoint ID attachment' },
  });
  failOnLifecycleWrite = lifecycleWriteCount + 2;
  await assert.rejects(stack.claimNext('resident-fault'), /simulated lifecycle persistence failure/);
  const attachmentItem = stack.list('resident-fault').items.find(item =>
    item.id === 'checkpoint-attachment-fault-work');
  assert.equal(attachmentItem.status, 'claimed');
  assert.equal(attachmentItem.checkpoint_id, undefined);
  const attachmentCheckpoint = storage.getWorkCheckpointByAttempt(
    'resident-fault', attachmentItem.id, attachmentItem.active_attempt_key,
  );
  assert.ok(attachmentCheckpoint);
  await stack.reconcileCheckpoints('resident-fault');
  assert.equal(stack.list('resident-fault').items.find(item =>
    item.id === attachmentItem.id).checkpoint_id, attachmentCheckpoint.id,
  'reconciliation must repair a failed checkpoint ID attachment write');
});

test('intention and rest checkpoint failures reconcile from already committed lifecycle state', async () => {
  const settings = new Map();
  const checkpoints = new Map();
  let failCheckpointUpdates = 0;
  const storage = {
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        lifecycle: { mode: 'awake', reason: 'initial', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId &&
        checkpoint.work_item_id === workItemId &&
        checkpoint.active_attempt_key === attemptKey) || null;
    },
    getLatestWorkCheckpointForWorkItem(residentId, workItemId) {
      return [...checkpoints.values()].find(checkpoint =>
        checkpoint.resident_id === residentId && checkpoint.work_item_id === workItemId) || null;
    },
    createWorkCheckpoint(input) {
      const checkpoint = {
        id: `intention-fault-${checkpoints.size + 1}`,
        completed_steps: [], findings: [], unresolved_questions: [],
        ...structuredClone(input),
      };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    updateWorkCheckpoint(id, updates) {
      if (failCheckpointUpdates > 0) {
        failCheckpointUpdates -= 1;
        throw new Error('simulated checkpoint mirror failure');
      }
      const checkpoint = checkpoints.get(id);
      Object.assign(checkpoint, structuredClone(updates));
      return structuredClone(checkpoint);
    },
    listWorkCheckpoints(residentId, { status } = {}) {
      return [...checkpoints.values()].filter(checkpoint =>
        checkpoint.resident_id === residentId && (!status || checkpoint.status === status))
        .map(checkpoint => structuredClone(checkpoint));
    },
  };
  const stack = new ResidentWorkStack({ storage });
  const created = await stack.manageIntention('resident-intention-fault', {
    action: 'create',
    title: 'Validate intention persistence ordering',
    next_action: 'Inspect the checkpoint mirror.',
  });
  const intentionWork = await stack.claimNext('resident-intention-fault');
  const checkpoint = storage.getWorkCheckpointByAttempt(
    'resident-intention-fault', intentionWork.id, intentionWork.active_attempt_key,
  );

  failCheckpointUpdates = 1;
  await assert.rejects(stack.manageIntention('resident-intention-fault', {
    action: 'update',
    intention_id: created.intention.id,
    title: 'Updated intention title after a persistence fault',
    next_action: 'Verify reconciliation after a failed mirror.',
  }), /simulated checkpoint mirror failure/);
  assert.equal(stack.list('resident-intention-fault').intentions[0].title,
    'Updated intention title after a persistence fault');
  assert.equal(stack.list('resident-intention-fault').intentions[0].next_action,
    'Verify reconciliation after a failed mirror.');
  assert.notEqual(checkpoint.intent, 'Updated intention title after a persistence fault');
  assert.notEqual(checkpoint.next_action, 'Verify reconciliation after a failed mirror.');
  await stack.reconcileCheckpoints('resident-intention-fault');
  assert.equal(checkpoint.intent, 'Updated intention title after a persistence fault');
  assert.equal(checkpoint.next_action, 'Verify reconciliation after a failed mirror.');

  failCheckpointUpdates = 1;
  await assert.rejects(stack.manageIntention('resident-intention-fault', {
    action: 'complete',
    intention_id: created.intention.id,
  }), /simulated checkpoint mirror failure/);
  assert.equal(stack.list('resident-intention-fault').intentions[0].status, 'completed');
  assert.equal(checkpoint.status, 'active');
  await stack.reconcileCheckpoints('resident-intention-fault');
  assert.equal(checkpoint.status, 'completed');
  assert.equal(checkpoint.next_action, null);

  await stack.enqueue('resident-intention-fault', {
    id: 'rest-checkpoint-fault-work',
    type: 'continuation',
    payload: { title: 'Preserve the rest transition' },
  });
  const restWork = await stack.claimNext('resident-intention-fault');
  const restCheckpoint = storage.getWorkCheckpointByAttempt(
    'resident-intention-fault', restWork.id, restWork.active_attempt_key,
  );
  failCheckpointUpdates = 1;
  await assert.rejects(stack.setMode('resident-intention-fault', 'asleep', 'test_rest', {
    allowPending: true,
    restUntil: '2026-12-11T09:05:00.000Z',
  }), /simulated checkpoint mirror failure/);
  assert.equal(stack.list('resident-intention-fault').mode, 'asleep');
  assert.equal(restCheckpoint.status, 'active');
  await stack.reconcileCheckpoints('resident-intention-fault');
  assert.equal(restCheckpoint.status, 'interrupted');
});



test('desire decisions distinguish consideration, deferral, pursuit, abandonment, fulfillment, and decline', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const added = await stack.addDesire('resident-decisions', { content: 'Explore a difficult question' });
  const deferred = await stack.manageDesire('resident-decisions', {
    action: 'defer', desire_id: added.desire.id, note: 'Not now',
    defer_until: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(deferred.desire.status, 'deferred');
  assert.equal(deferred.desire.defer_until, '2027-01-01T00:00:00.000Z');
  assert.deepEqual(deferred.desire.decisions.at(-1), {
    action: 'defer', source: 'resident', at: deferred.desire.decisions.at(-1).at,
    turn_id: null, note: 'Not now',
  });
  assert.equal(stack.list('resident-decisions').items.find(item =>
    item.type === 'desire' && item.payload?.desire_id === added.desire.id).status, 'superseded');
  const considered = await stack.manageDesire('resident-decisions', {
    action: 'consider', desire_id: added.desire.id, note: 'Keep this in mind without pursuing it yet',
  });
  assert.equal(considered.desire.status, 'considered');
  assert.equal(considered.desire.defer_until, null);
  assert.equal(considered.desire.decisions.at(-1).action, 'consider');

  const intention = await stack.manageIntention('resident-decisions', {
    action: 'create', title: 'Investigate the question',
    source_desire_id: added.desire.id, next_action: 'Find a starting point',
  });
  assert.equal(stack.list('resident-decisions').desires[0].status, 'pursued');
  assert.equal(stack.list('resident-decisions').desires[0].decisions.at(-1).action, 'pursue');
  assert.equal(stack.list('resident-decisions').desires[0].decisions.at(-1).intention_id, intention.intention.id);
  assert.equal(intention.intention.decisions.at(-1).source, 'resident');
  await assert.rejects(
    stack.manageDesire('resident-decisions', { action: 'decline', desire_id: added.desire.id }),
    /Abandon or complete the active intention/,
  );

  await stack.manageIntention('resident-decisions', {
    action: 'abandon', intention_id: intention.intention.id,
  });
  let desire = stack.list('resident-decisions').desires[0];
  assert.equal(desire.status, 'considered');
  assert.ok(desire.considered_at);
  assert.equal(desire.intention_id, null);
  assert.equal(desire.last_intention_id, intention.intention.id);
  assert.equal(desire.decisions.at(-1).action, 'pursuit_abandoned');

  const declined = await stack.manageDesire('resident-decisions', {
    action: 'decline', desire_id: added.desire.id, note: 'No longer interested',
  });
  assert.equal(declined.desire.status, 'declined');
  assert.equal(declined.desire.decisions.at(-1).action, 'decline');
  assert.equal(declined.desire.decisions.at(-1).source, 'resident');
  assert.ok(declined.desire.decisions.at(-1).at);
  await assert.rejects(
    stack.manageIntention('resident-decisions', {
      action: 'create', title: 'Revive declined interest', source_desire_id: added.desire.id,
    }),
    /unavailable or was explicitly declined/,
  );

  const second = await stack.addDesire('resident-decisions', { content: 'Finish a useful project' });
  const pursuit = await stack.manageIntention('resident-decisions', {
    action: 'create', title: 'Finish the project', source_desire_id: second.desire.id,
  });
  assert.equal(stack.list('resident-decisions').items.find(item =>
    item.type === 'desire' && item.payload?.desire_id === second.desire.id).status, 'superseded');
  await stack.manageIntention('resident-decisions', {
    action: 'complete', intention_id: pursuit.intention.id,
  });
  desire = stack.list('resident-decisions').desires.find(item => item.id === second.desire.id);
  assert.equal(desire.status, 'fulfilled');
  assert.equal(desire.fulfilled_at, stack.list('resident-decisions').intentions.find(
    item => item.id === pursuit.intention.id).completed_at);
});

test('resident-initiated rest is open-ended, preserves queued work, and only an external event wakes it', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-rest-choice', {
    id: 'preserved-work', type: 'self_directed', payload: { reason: 'something worthwhile' },
  });
  const rested = await stack.setMode('resident-rest-choice', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });
  assert.equal(rested.success, true);
  assert.equal(rested.state.mode, 'asleep');
  assert.equal(rested.state.rest_kind, 'resident_choice');
  assert.equal(rested.state.items.find(item => item.id === 'preserved-work').status, 'pending');

  await stack.enqueue('resident-rest-choice', {
    id: 'new-owner-event', type: 'owner_message', source_id: 'owner-event:1',
    payload: { content: 'A new external event' },
  });
  const awake = stack.list('resident-rest-choice');
  assert.equal(awake.mode, 'awake');
  assert.equal(awake.rest_kind, null);
  assert.equal(awake.items.find(item => item.id === 'preserved-work').status, 'pending');
});

test('continuation coalescing retains all source event IDs and deduplicates merged provenance', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-coalesced-provenance', {
    id: 'continuation-a', type: 'continuation', source_id: 'event:a',
    payload: { reason: 'first' },
  });
  const merged = await stack.enqueue('resident-coalesced-provenance', {
    id: 'continuation-b', type: 'continuation', source_id: 'event:b',
    payload: { reason: 'second' },
  });
  assert.equal(merged.coalesced, true);
  assert.equal(merged.item.classification, 'continuation');
  assert.equal(merged.item.source_id, 'event:a');
  assert.deepEqual(merged.item.payload.source_ids, ['event:a', 'event:b']);

  const replay = await stack.enqueue('resident-coalesced-provenance', {
    id: 'continuation-b-replay', type: 'continuation', source_id: 'event:b',
    payload: { reason: 'replayed event' },
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.coalesced, undefined);
  assert.deepEqual(stack.list('resident-coalesced-provenance').items
    .filter(item => item.type === 'continuation' && item.status === 'pending').map(item => item.id),
  ['continuation-a']);
});


test('a coalesced internal continuation preserves an explicitly resting resident', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-rest-coalesce', {
    id: 'existing-continuation', type: 'continuation', source_id: 'source:old',
    payload: { reason: 'previous work' },
  });
  await stack.setMode('resident-rest-coalesce', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });
  const result = await stack.enqueue('resident-rest-coalesce', {
    id: 'new-continuation', type: 'continuation', source_id: 'source:new',
    payload: { reason: 'new owner follow-up' },
  });
  assert.equal(result.coalesced, true);
  assert.equal(result.state.mode, 'asleep');
  assert.equal(result.state.rest_kind, 'resident_choice');
  assert.equal(result.state.session_slices, 0);
  assert.deepEqual(result.item.payload.source_ids, ['source:old', 'source:new']);
});


test('the continuation from the same owner turn does not undo the rest it just requested', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-rest-owner-turn', {
    id: 'prior-pending-continuation', type: 'continuation', source_id: 'owner-turn:prior',
    payload: { turn_id: 'prior', reason: 'prior owner follow-up' },
  });
  await stack.setMode('resident-rest-owner-turn', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true, restSourceTurnId: 'owner-turn-1',
  });
  await stack.enqueue('resident-rest-owner-turn', {
    id: 'continuation-for-resting-turn', type: 'continuation',
    source_id: 'owner-turn:owner-turn-1',
    payload: { turn_id: 'owner-turn-1', reason: 'owner_turn_completed' },
  });
  let lifecycle = stack.list('resident-rest-owner-turn');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  const preservedContinuation = lifecycle.items.find(item => item.id === 'prior-pending-continuation');
  assert.equal(preservedContinuation.status, 'pending');
  assert.deepEqual(preservedContinuation.payload.source_ids, ['owner-turn:prior', 'owner-turn:owner-turn-1']);

  await stack.enqueue('resident-rest-owner-turn', {
    id: 'later-owner-message', type: 'owner_message', source_id: 'owner-turn-2',
    payload: { turn_id: 'owner-turn-2', content: 'A genuinely new owner message' },
  });
  lifecycle = stack.list('resident-rest-owner-turn');
  assert.equal(lifecycle.mode, 'awake');
  assert.equal(lifecycle.rest_kind, null);
  assert.equal(lifecycle.rest_source_turn_id, null);
});


test('work item classifications are derived from their authoritative work types', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const expected = [
    ['owner_message', 'external_request'],
    ['safety_event', 'external_signal'],
    ['resident_message', 'external_request'],
    ['continuation', 'continuation'],
    ['intention', 'resident_intention'],
    ['desire', 'desire_review'],
    ['memory_review', 'evidence_review'],
    ['tool_result', 'evidence_only'],
    ['self_directed', 'resident_initiated'],
  ];
  for (const [type] of expected) {
    await stack.enqueue('resident-classification', { id: `classification:${type}`, type });
  }
  const items = stack.list('resident-classification').items;
  for (const [type, classification] of expected) {
    assert.equal(items.find(item => item.type === type).classification, classification);
  }
});


test('owner pause blocks work admission without discarding queued work and resume restores claims', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.enqueue('resident-owner-pause', {
    id: 'existing-work', type: 'self_directed', payload: { next_action: 'Continue safely' },
  });

  const paused = await stack.setOwnerPaused('resident-owner-pause', true, 'owner maintenance');
  assert.equal(paused.success, true);
  assert.equal(paused.state.owner_paused, true);
  assert.equal(paused.state.owner_pause_reason, 'owner maintenance');

  const queued = await stack.enqueue('resident-owner-pause', {
    id: 'new-owner-event', type: 'owner_message', source_id: 'owner-event:pause',
    payload: { content: 'Please handle this after resume' },
  });
  assert.equal(queued.item.status, 'pending');
  assert.equal(queued.state.owner_paused, true);
  assert.equal(queued.state.mode, paused.state.mode);
  assert.equal(await stack.claimNext('resident-owner-pause'), null);

  const resumed = await stack.setOwnerPaused('resident-owner-pause', false);
  assert.equal(resumed.success, true);
  assert.equal(resumed.state.owner_paused, false);
  assert.equal(resumed.state.owner_pause_reason, null);
  const claimed = await stack.claimNext('resident-owner-pause');
  assert.equal(claimed.id, 'new-owner-event');
  assert.equal(claimed.status, 'claimed');
});

test('system safety holds are separate from owner pauses and require an explicit resume after reconciliation', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const pages = [];
  stack.setSystemPauseHandler(async (residentId, pause) => pages.push({ residentId, ...pause }));
  await stack.enqueue('resident-system-pause', {
    id: 'pending-work', type: 'self_directed', payload: { next_action: 'Continue safely' },
  });

  const held = await stack.setMode('resident-system-pause', 'asleep', 'provider_outcome_uncertain', {
    allowPending: true,
  });
  assert.equal(held.success, true);
  assert.equal(held.state.owner_paused, false);
  assert.equal(held.state.system_paused, true);
  assert.equal(isResidentPaused(held.state), true);
  assert.equal(held.state.system_pause_reason, 'provider_outcome_uncertain');
  assert.equal(pages.length, 1);
  assert.equal(await stack.claimNext('resident-system-pause'), null);
  const cannotWakeYet = await stack.setMode('resident-system-pause', 'awake', 'event_wake');
  assert.equal(cannotWakeYet.success, false);
  assert.equal(cannotWakeYet.code, 'PROVIDER_OUTCOME_UNCERTAIN');

  await stack.setMode('resident-system-pause', 'asleep', 'owner_reconciled_interrupted_work', {
    allowPending: true,
  });
  const stillHeld = stack.list('resident-system-pause');
  assert.equal(stillHeld.system_paused, true);
  assert.equal(stillHeld.owner_paused, false);
  assert.equal(pages.length, 1, 'repeated safety reconciliation does not generate a new Doctor page');

  const cleared = await stack.setSystemPaused('resident-system-pause', false);
  assert.equal(cleared.success, true);
  assert.equal(stack.list('resident-system-pause').system_paused, false);
  assert.equal(isResidentPaused(stack.list('resident-system-pause')), false);
  const awake = await stack.setMode('resident-system-pause', 'awake', 'owner_resumed');
  assert.equal(awake.success, true);
});

test('a changed House safety-hold reason creates a new Doctor page without duplicating repeat sweeps', async () => {
  const storage = createStorage();
  let nowMs = Date.parse('2026-12-18T12:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: () => new Date(nowMs += 1000) });
  const pages = [];
  stack.setSystemPauseHandler(async (residentId, pause) => pages.push({ residentId, ...pause }));

  await stack.setMode('resident-system-reason-change', 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  await stack.setMode('resident-system-reason-change', 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  assert.equal(pages.length, 1);

  await stack.setMode('resident-system-reason-change', 'asleep', 'capability_outcome_uncertain', { allowPending: true });
  assert.equal(pages.length, 2);
  assert.equal(pages[1].pause_reason, 'capability_outcome_uncertain');
  assert.notEqual(pages[1].incident_id, pages[0].incident_id);
  await stack.setMode('resident-system-reason-change', 'asleep', 'capability_outcome_uncertain', { allowPending: true });
  assert.equal(pages.length, 2);
});

test('legacy system holds stored in the owner-pause field migrate to the system-pause field', async () => {
  const storage = createStorage();
  storage.updateResidentAutonomySettings('legacy-system-hold', {
    enabled: true,
    lifecycle: {
      mode: 'asleep',
      reason: 'provider_outcome_uncertain',
      owner_paused: true,
      owner_pause_reason: 'provider_outcome_uncertain',
      owner_paused_at: '2026-12-17T10:00:00.000Z',
      items: [], desires: [], intentions: [],
    },
  });
  const stack = new ResidentWorkStack({ storage });
  const state = stack.list('legacy-system-hold');
  assert.equal(state.owner_paused, false);
  assert.equal(state.owner_pause_reason, null);
  assert.equal(state.system_paused, true);
  assert.equal(state.system_pause_reason, 'provider_outcome_uncertain');
  assert.equal(isResidentPaused(state), true);
});

test('owner pause and resume do not override resident-chosen rest', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.setMode('resident-owner-pause-rest', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });
  await stack.setOwnerPaused('resident-owner-pause-rest', true, 'owner maintenance');
  let state = stack.list('resident-owner-pause-rest');
  assert.equal(state.mode, 'asleep');
  assert.equal(state.rest_kind, 'resident_choice');
  assert.equal(state.owner_paused, true);

  await stack.setOwnerPaused('resident-owner-pause-rest', false);
  state = stack.list('resident-owner-pause-rest');
  assert.equal(state.mode, 'asleep');
  assert.equal(state.rest_kind, 'resident_choice');
  assert.equal(state.owner_paused, false);
});

test('evidence-only work preserves resident rest while external requests may interrupt it', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.setMode('resident-evidence-rest', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true, restSourceTurnId: 'owner-turn-rest',
  });

  const evidence = await stack.enqueue('resident-evidence-rest', {
    id: 'tool-result-evidence', type: 'tool_result', source_id: 'tool-call-1',
    payload: { status: 'succeeded' },
  });
  assert.equal(evidence.item.classification, 'evidence_only');
  assert.equal(evidence.item.wake_policy, 'preserve_rest');
  assert.equal(evidence.item.priority, 80);
  assert.equal(evidence.item.status, 'pending');
  assert.equal(stack.list('resident-evidence-rest').mode, 'asleep');
  assert.equal(stack.list('resident-evidence-rest').rest_kind, 'resident_choice');

  await stack.enqueue('resident-evidence-rest', {
    id: 'owner-request-after-rest', type: 'owner_message', source_id: 'owner-turn-new',
    payload: { content: 'A new request.' },
  });
  assert.equal(stack.list('resident-evidence-rest').mode, 'awake');
  assert.equal(stack.list('resident-evidence-rest').rest_kind, null);
  assert.equal(stack.getAdmissionPriority('resident-evidence-rest'), 100);
});

test('admission priority ignores delayed work and respects owner pause', async () => {
  let now = new Date('2026-12-11T20:00:00.000Z');
  const stack = new ResidentWorkStack({ storage: createStorage(), now: () => now });
  await stack.enqueue('resident-priority', {
    id: 'delayed-safety-event', type: 'safety_event',
  });
  const claim = await stack.claimNext('resident-priority');
  await stack.settle('resident-priority', claim.id, claim.lease_id, 'pending', {
    retry_after_at: '2026-12-11T20:05:00.000Z',
  });
  await stack.enqueue('resident-priority', {
    id: 'routine-continuation', type: 'continuation',
  });
  assert.equal(stack.getAdmissionPriority('resident-priority'), 60);
  await stack.setOwnerPaused('resident-priority', true, 'maintenance');
  assert.equal(stack.getAdmissionPriority('resident-priority'), -1);
});


test('safety signals and resident messages are external wake classes', async () => {
  for (const type of ['safety_event', 'resident_message']) {
    const stack = new ResidentWorkStack({ storage: createStorage() });
    await stack.setMode(`resident-${type}`, 'asleep', 'resident_rest', {
      allowPending: true, residentChoice: true,
    });
    const queued = await stack.enqueue(`resident-${type}`, {
      id: `external-${type}`, type, source_id: `source-${type}`,
      payload: { summary: 'A new external event.' },
    });
    assert.equal(queued.item.wake_policy, 'interrupt_rest');
    assert.equal(queued.state.mode, 'awake');
    assert.equal(queued.state.rest_kind, null);
  }
});



test('cooperative yield retains a resumable checkpoint without entering interrupted recovery', async () => {
  const storage = createStorage();
  const checkpoints = new Map();
  let checkpointNumber = 0;
  storage.getWorkCheckpointByAttempt = (residentId, workItemId, attemptKey) =>
    [...checkpoints.values()].find(item =>
      item.resident_id === residentId &&
      item.work_item_id === workItemId &&
      item.active_attempt_key === attemptKey,
    ) || null;
  storage.createWorkCheckpoint = record => {
    const checkpoint = { id: `checkpoint-${++checkpointNumber}`, ...structuredClone(record) };
    checkpoints.set(checkpoint.id, checkpoint);
    return checkpoint;
  };
  storage.updateWorkCheckpoint = (id, updates) => {
    const current = checkpoints.get(id);
    if (!current) return null;
    const updated = { ...current, ...structuredClone(updates) };
    checkpoints.set(id, updated);
    return updated;
  };

  let now = new Date('2026-12-14T16:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: () => now });
  await stack.enqueue('resident-a', {
    id: 'yielded-research',
    type: 'continuation',
    payload: { title: 'Continue the autonomy research', next_action: 'Compare orchestration models.' },
  });
  const first = await stack.claimNext('resident-a');
  const yielded = await stack.settle('resident-a', first.id, first.lease_id, 'pending', {
    retry_after_at: new Date(now.getTime() + 1).toISOString(),
    checkpoint_status: 'yielded',
    status: 'yielded',
    next_action: 'Resume by comparing the orchestration models.',
    completed_steps: ['House capability completed: house_web_search (call search-1)'],
    turn_id: 'autonomy-turn-1',
  });

  assert.equal(yielded.success, true);
  assert.equal(yielded.item.status, 'pending');
  assert.equal(yielded.item.active_attempt_key, null);
  assert.equal(yielded.item.last_attempt_key, first.active_attempt_key);
  const checkpoint = checkpoints.get(yielded.item.checkpoint_id);
  assert.equal(checkpoint.status, 'yielded');
  assert.equal(checkpoint.next_action, 'Resume by comparing the orchestration models.');
  assert.deepEqual(checkpoint.completed_steps, [
    'House capability completed: house_web_search (call search-1)',
  ]);
  assert.equal(checkpoint.source_turn_id, 'autonomy-turn-1');

  now = new Date(now.getTime() + 2);
  const resumed = await stack.claimNext('resident-a');
  assert.equal(resumed.id, first.id);
  assert.notEqual(resumed.active_attempt_key, first.active_attempt_key);
  assert.equal(checkpoints.get(resumed.checkpoint_id).status, 'active');
});


test('work stack refuses queue overflow without dropping durable pending items', async () => {
  const storage = createStorage();
  const residentId = 'resident-queue-capacity';
  const pending = Array.from({ length: 500 }, (_, index) => ({
    id: `pending-${String(index + 1).padStart(3, '0')}`,
    type: 'owner_message',
    classification: 'external_request',
    wake_policy: 'interrupt_rest',
    priority: 100,
    status: 'pending',
    payload: { sequence: index + 1 },
    created_at: new Date(1_000 + index).toISOString(),
    updated_at: new Date(1_000 + index).toISOString(),
    attempts: 0,
    active_attempt_key: null,
    last_attempt_key: null,
    available_at: null,
    lease_id: null,
    lease_expires_at: null,
    source_id: null,
  }));
  storage.updateResidentAutonomySettings(residentId, {
    enabled: true,
    lifecycle: {
      version: 1, mode: 'awake', phase: 'considering', reason: 'load_test',
      session_slices: 0, desires: [], intentions: [], items: pending,
    },
  });
  const stack = new ResidentWorkStack({ storage });
  await assert.rejects(
    stack.enqueue(residentId, {
      id: 'overflow-item', type: 'owner_message', payload: { title: 'Must remain queued outside the full stack.' },
    }),
    /work stack is full \(500 non-terminal items\)/,
  );

  const after = stack.list(residentId);
  assert.equal(after.items.length, 500);
  assert.equal(after.items.every(item => item.status === 'pending'), true);
  assert.equal(after.items.some(item => item.id === 'overflow-item'), false);
  assert.equal(after.items[0].id, 'pending-001');
  assert.equal(after.items.at(-1).id, 'pending-500');
});

 
test('resident tool inventory persists across stack instances until tools are explicitly put down', async () => {
  const storage = createStorage();
  const first = new ResidentWorkStack({ storage });
  const pickedUp = await first.updateToolBench('resident-tool-bench', {
    action: 'pick_up',
    tools: ['house_workspace_read', 'house_workspace_search'],
  });
  assert.deepEqual(pickedUp.added, ['house_workspace_read', 'house_workspace_search']);
  assert.deepEqual(first.getToolBench('resident-tool-bench').tools, [
    'house_workspace_read', 'house_workspace_search',
  ]);

  // A fresh stack instance represents a House process restart.
  const restarted = new ResidentWorkStack({ storage });
  assert.deepEqual(restarted.getToolBench('resident-tool-bench').tools, [
    'house_workspace_read', 'house_workspace_search',
  ]);

  const released = await restarted.updateToolBench('resident-tool-bench', {
    action: 'put_down',
    tools: ['house_workspace_read'],
  });
  assert.deepEqual(released.removed, ['house_workspace_read']);
  assert.deepEqual(restarted.getToolBench('resident-tool-bench').tools, [
    'house_workspace_search',
  ]);

  await restarted.updateToolBench('resident-tool-bench', { action: 'put_down_all' });
  assert.deepEqual(restarted.getToolBench('resident-tool-bench').tools, []);
});

test('resident tool inventory reserves one provider schema slot for the catalog', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const residentId = 'resident-tool-bench-capacity';
  const names = Array.from({ length: 63 }, (_value, index) => `house_test_tool_${index}`);
  const pickedUp = await stack.updateToolBench(residentId, { action: 'pick_up', tools: names });
  assert.equal(pickedUp.tool_count, 63);
  assert.throws(
    () => stack.updateToolBench(residentId, { action: 'pick_up', tools: [...names, 'house_one_too_many'] }),
    /up to 63 exact House capability names/,
  );
  await assert.rejects(
    stack.updateToolBench(residentId, { action: 'pick_up', tools: ['house_one_too_many'] }),
    error => error.message.includes('inventory is full (63 tools)'),
  );
  assert.equal(stack.getToolBench(residentId).tools.length, 63);
  const cleared = await stack.updateToolBench(residentId, { action: 'put_down_all' });
  assert.equal(cleared.tool_count, 0);
});

test('resident tool inventory rejects unknown actions and malformed capability names without changing state', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  assert.throws(
    () => stack.updateToolBench('resident-tool-bench-validation', {
      action: 'pick_up', tools: ['house_workspace_read', 'not-a-house-tool'],
    }),
    /exact House capability names/,
  );
  assert.throws(
    () => stack.updateToolBench('resident-tool-bench-validation', {
      action: 'clear_everything',
    }),
    /Tool bench action/,
  );
  assert.deepEqual(stack.getToolBench('resident-tool-bench-validation').tools, []);
});


test('dream-created desires preserve session accounting and mandatory rest', async () => {
  const storage = createStorage();
  storage.updateResidentAutonomySettings('resident-resting-desire', {
    enabled: true,
    lifecycle: {
      version: 1, mode: 'asleep', phase: 'asleep', reason: 'session_limit',
      session_slices: 2, session_started_at: '2026-12-11T11:00:00.000Z',
      session_id: 'session-preserved', rest_until: '2026-12-11T12:10:00.000Z',
      rest_kind: 'session_limit', rest_source_turn_id: null,
      desires: [], intentions: [], items: [],
    },
  });
  const stack = new ResidentWorkStack({
    storage, now: () => new Date('2026-12-11T12:00:00.000Z'),
  });
  const first = await stack.addDesire('resident-resting-desire', {
    content: 'Investigate the repeated autonomy learning cycle',
    source_ids: ['experience-1'],
  });
  const duplicate = await stack.addDesire('resident-resting-desire', {
    content: 'Investigate the repeated autonomy learning cycle in more depth',
    source_ids: ['experience-2'],
  });
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true,
    'a near-duplicate should enrich the existing interest rather than create another work item');
  assert.equal(duplicate.desire.id, first.desire.id);
  let lifecycle = stack.list('resident-resting-desire');
  assert.equal(lifecycle.items.filter(item => item.type === 'desire').length, 1);
  assert.deepEqual(lifecycle.desires[0].source_ids, ['experience-1', 'experience-2']);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'session_limit');
  assert.equal(lifecycle.rest_until, '2026-12-11T12:10:00.000Z');
  assert.equal(lifecycle.session_slices, 2);
  assert.equal(lifecycle.session_started_at, '2026-12-11T11:00:00.000Z');
  assert.equal(lifecycle.session_id, 'session-preserved');

  storage.updateResidentAutonomySettings('resident-idle-desire', {
    enabled: true,
    lifecycle: {
      version: 1, mode: 'asleep', phase: 'asleep', reason: 'no_pending_work',
      session_slices: 2, session_started_at: '2026-12-11T11:00:00.000Z',
      session_id: 'idle-session-preserved',
      rest_until: null, rest_kind: null, rest_source_turn_id: null,
      desires: [], intentions: [], items: [],
    },
  });
  await stack.addDesire('resident-idle-desire', {
    content: 'Explore ways to improve resident collaboration',
    source_ids: ['experience-3'],
  });
  lifecycle = stack.list('resident-idle-desire');
  assert.equal(lifecycle.mode, 'awake',
    'a genuinely new interest can wake a resident who is simply idle');
  assert.equal(lifecycle.reason, 'new_desire');
  assert.equal(lifecycle.session_slices, 2);
  assert.equal(lifecycle.session_started_at, '2026-12-11T11:00:00.000Z');
  assert.equal(lifecycle.session_id, 'idle-session-preserved');
});


test('intention continuation pauses after repeated slices without progress and ignores superficial rewording', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const created = await stack.manageIntention('resident-stagnant', {
    action: 'create',
    title: 'Investigate the same unresolved question',
    next_action: 'Look for an independent source.',
  });
  const first = await stack.claimNext('resident-stagnant');
  await stack.settle('resident-stagnant', first.id, first.lease_id, 'completed');
  let outcome = await stack.recordIntentionSliceOutcome(
    'resident-stagnant', created.intention.id, { progressed: false, workItemId: first.id },
  );
  assert.equal(outcome.paused, false);
  assert.equal(outcome.intention.stagnant_slices, 1);

  const materialEdit = await stack.manageIntention('resident-stagnant', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Check another source and compare its provenance.',
  });
  assert.equal(materialEdit.duplicate, false);
  assert.equal(materialEdit.intention.stagnant_slices, 1,
    'a wording change during active continuation cannot erase prior stagnation');
  const superficialEdit = await stack.manageIntention('resident-stagnant', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Check another source and compare its provenance carefully.',
  });
  assert.equal(superficialEdit.duplicate, true);
  assert.equal(superficialEdit.unchanged, true);
  assert.equal(superficialEdit.semantic_noop, true);

  const pending = stack.list('resident-stagnant').items.find(item =>
    item.type === 'intention' && item.payload?.intention_id === created.intention.id &&
    item.status === 'pending',
  );
  assert.ok(pending);
  outcome = await stack.recordIntentionSliceOutcome(
    'resident-stagnant', created.intention.id, { progressed: false, workItemId: pending.id },
  );
  assert.equal(outcome.paused, true);
  let lifecycle = stack.list('resident-stagnant');
  assert.equal(lifecycle.intentions[0].continuation_pause_reason, 'no_verified_progress');
  assert.equal(lifecycle.intentions[0].stagnant_slices, 2);
  assert.equal(lifecycle.items.find(item => item.id === pending.id).status, 'superseded');

  const pausedParaphrase = await stack.manageIntention('resident-stagnant', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Check another source and compare its provenance carefully.',
  });
  assert.equal(pausedParaphrase.duplicate, true);
  assert.equal(pausedParaphrase.unchanged, true);
  lifecycle = stack.list('resident-stagnant');
  assert.equal(lifecycle.intentions[0].stagnant_slices, 2);
  assert.equal(lifecycle.intentions[0].continuation_paused_at !== undefined, true);

  await stack.manageIntention('resident-stagnant', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Use a separate dataset and cross-check its provenance.',
  });
  lifecycle = stack.list('resident-stagnant');
  assert.equal(lifecycle.intentions[0].continuation_paused_at, undefined);
  assert.equal(lifecycle.intentions[0].continuation_pause_reason, undefined);
  assert.equal(lifecycle.intentions[0].stagnant_slices, 0);
  assert.ok(lifecycle.items.some(item =>
    item.type === 'intention' && item.payload?.intention_id === created.intention.id &&
    item.status === 'pending',
  ), 'a deliberate material re-plan permits one bounded continuation');
});


test('paraphrasing a declined or fulfilled interest does not resurrect it as new work', async () => {
  const storage = createStorage();
  storage.updateResidentAutonomySettings('resident-closed-interests', {
    enabled: true,
    lifecycle: {
      version: 1, mode: 'asleep', reason: 'no_pending_work',
      desires: [{
        id: 'fulfilled-autonomy-interest',
        content: 'Investigate how resident autonomy can maintain continuity.',
        status: 'fulfilled',
        source_ids: ['older-source'],
      }],
      intentions: [],
      items: [],
    },
  });
  const stack = new ResidentWorkStack({ storage });
  const repeated = await stack.addDesire('resident-closed-interests', {
    content: 'Investigate resident autonomy continuity and maintain context.',
    source_ids: ['new-source'],
  });
  const lifecycle = stack.list('resident-closed-interests');

  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.duplicate_reason, 'closed_interest');
  assert.equal(repeated.desire.id, 'fulfilled-autonomy-interest');
  assert.equal(repeated.desire.status, 'fulfilled');
  assert.deepEqual(repeated.desire.source_ids, ['older-source', 'new-source']);
  assert.equal(lifecycle.items.length, 0);
  assert.equal(lifecycle.mode, 'asleep');
});


test('a desire already represented by an active intention enriches that intention instead of creating parallel work', async () => {
  const storage = createStorage();
  storage.updateResidentAutonomySettings('resident-active-intention', {
    enabled: true,
    lifecycle: {
      version: 1,
      mode: 'awake',
      phase: 'acting',
      desires: [],
      intentions: [{
        id: 'intention-autonomy-feedback',
        title: 'Investigate resident autonomy feedback loops',
        description: '',
        next_action: 'Compare the last two verified reflection cycles.',
        status: 'active',
      }],
      items: [],
    },
  });
  const stack = new ResidentWorkStack({ storage });
  const repeated = await stack.addDesire('resident-active-intention', {
    content: 'Investigate resident autonomy feedback loops in depth',
    source_ids: ['new-reflection-evidence'],
  });
  const lifecycle = stack.list('resident-active-intention');

  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.duplicate_reason, 'active_intention');
  assert.equal(repeated.intention.id, 'intention-autonomy-feedback');
  assert.deepEqual(lifecycle.intentions[0].related_experience_ids, ['new-reflection-evidence']);
  assert.equal(lifecycle.items.length, 0);
  assert.equal(lifecycle.intentions[0].stagnant_slices, 0);
});


test('paraphrased checkpoint notes do not repeatedly reset intention stagnation', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const created = await stack.manageIntention('resident-evidence-progress', {
    action: 'create',
    title: 'Verify an unresolved research finding',
    next_action: 'Compare the independent source.',
  });

  let outcome = await stack.recordIntentionSliceOutcome(
    'resident-evidence-progress',
    created.intention.id,
    { progressEvidence: ['Found the same result from source A.'], workItemId: 'slice-1' },
  );
  assert.equal(outcome.progressed, true);
  assert.equal(outcome.intention.stagnant_slices, 0);
  assert.equal(outcome.intention.progress_evidence.length, 1);

  outcome = await stack.recordIntentionSliceOutcome(
    'resident-evidence-progress',
    created.intention.id,
    { progressEvidence: ['Found the same result using source A.'], workItemId: 'slice-2' },
  );
  assert.equal(outcome.progressed, false,
    'a close paraphrase of previously recorded evidence is not new progress');
  assert.equal(outcome.intention.stagnant_slices, 1);

  outcome = await stack.recordIntentionSliceOutcome(
    'resident-evidence-progress',
    created.intention.id,
    { progressEvidence: ['Found the same result from source A.'], workItemId: 'slice-3' },
  );
  assert.equal(outcome.progressed, false);
  assert.equal(outcome.paused, true);
  assert.equal(outcome.intention.stagnant_slices, 2);
});

test('fresh source evidence reopens a paused intention without reviving duplicate evidence', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const desire = await stack.addDesire('resident-new-evidence', {
    content: 'Investigate resident autonomy feedback loops',
    source_ids: ['message:original-evidence'],
  });
  const created = await stack.manageIntention('resident-new-evidence', {
    action: 'create',
    title: 'Investigate resident autonomy feedback loops',
    source_desire_id: desire.desire.id,
    next_action: 'Compare the last two reflection cycles.',
  });

  const first = await stack.claimNext('resident-new-evidence');
  await stack.settle('resident-new-evidence', first.id, first.lease_id, 'completed');
  await stack.recordIntentionSliceOutcome(
    'resident-new-evidence', created.intention.id, { progressed: false, workItemId: first.id },
  );
  await stack.enqueue('resident-new-evidence', {
    id: 'resident-new-evidence-second-slice',
    type: 'intention',
    payload: { intention_id: created.intention.id, next_action: 'Compare the last two reflection cycles.' },
  });
  await stack.recordIntentionSliceOutcome(
    'resident-new-evidence', created.intention.id,
    { progressed: false, workItemId: 'resident-new-evidence-second-slice' },
  );
  let lifecycle = stack.list('resident-new-evidence');
  assert.equal(lifecycle.intentions[0].continuation_paused_at !== undefined, true);

  await stack.setMode('resident-new-evidence', 'asleep', 'no_pending_work');
  const replay = await stack.addDesire('resident-new-evidence', {
    content: 'Investigate resident autonomy feedback loops',
    source_ids: ['message:original-evidence'],
  });
  lifecycle = stack.list('resident-new-evidence');
  assert.equal(replay.duplicate, true);
  assert.equal(lifecycle.intentions[0].continuation_paused_at !== undefined, true);
  assert.equal(lifecycle.items.filter(item => item.type === 'intention' && item.status === 'pending').length, 0);

  const updated = await stack.addDesire('resident-new-evidence', {
    content: 'Investigate resident autonomy feedback loops',
    source_ids: ['message:new-independent-evidence'],
  });
  lifecycle = stack.list('resident-new-evidence');
  assert.equal(updated.duplicate, true);
  assert.equal(lifecycle.intentions[0].continuation_paused_at, undefined);
  assert.equal(lifecycle.intentions[0].stagnant_slices, 0);
  assert.deepEqual(lifecycle.intentions[0].related_experience_ids, [
    'message:original-evidence', 'message:new-independent-evidence',
  ]);
  assert.equal(lifecycle.mode, 'awake',
    'new evidence may wake an otherwise idle resident');
  assert.equal(lifecycle.items.filter(item => item.type === 'intention' && item.status === 'pending').length, 1);

  await stack.manageIntention('resident-new-evidence', {
    action: 'update',
    intention_id: created.intention.id,
    next_action: 'Check a second independent input for the same effect.',
  });
  lifecycle = stack.list('resident-new-evidence');
  const queuedEvidence = lifecycle.items.find(item =>
    item.type === 'intention' && item.status === 'pending' &&
    item.payload?.intention_id === created.intention.id,
  );
  assert.deepEqual(queuedEvidence.payload.source_ids, [
    'message:original-evidence', 'message:new-independent-evidence',
  ], 'a material edit must preserve the fresh evidence attached to the queued intention');

  await stack.addDesire('resident-new-evidence', {
    content: 'Investigate resident autonomy feedback loops',
    source_ids: ['message:new-independent-evidence'],
  });
  lifecycle = stack.list('resident-new-evidence');
  assert.equal(lifecycle.items.filter(item => item.type === 'intention' && item.status === 'pending').length, 1,
    'replaying the same source event cannot enqueue another continuation');
});

test('fresh intention evidence is queued during timed rest without shortening the rest', async () => {
  const storage = createStorage();
  storage.updateResidentAutonomySettings('resident-evidence-rest', {
    enabled: true,
    lifecycle: {
      version: 1,
      mode: 'asleep',
      phase: 'asleep',
      reason: 'session_slice_limit',
      session_slices: 2,
      session_started_at: '2026-12-11T11:00:00.000Z',
      session_id: 'session-evidence-rest',
      rest_until: '2026-12-11T12:10:00.000Z',
      rest_kind: 'session_limit',
      desires: [{
        id: 'desire-evidence-rest',
        content: 'Investigate resident autonomy feedback loops',
        status: 'pursued',
        intention_id: 'intention-evidence-rest',
        source_ids: ['message:rest-before'],
      }],
      intentions: [{
        id: 'intention-evidence-rest',
        title: 'Investigate resident autonomy feedback loops',
        description: '',
        next_action: 'Compare the last two reflection cycles.',
        source_desire_id: 'desire-evidence-rest',
        status: 'active',
        stagnant_slices: 2,
        continuation_paused_at: '2026-12-11T11:55:00.000Z',
        continuation_pause_reason: 'no_verified_progress',
        related_experience_ids: ['message:rest-before'],
      }],
      items: [],
    },
  });
  const stack = new ResidentWorkStack({
    storage,
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  });

  const replay = await stack.addDesire('resident-evidence-rest', {
    content: 'Investigate resident autonomy feedback loops',
    source_ids: ['message:rest-before'],
  });
  assert.equal(replay.duplicate, true);
  assert.equal(stack.list('resident-evidence-rest').intentions[0].continuation_paused_at !== undefined, true);

  const fresh = await stack.addDesire('resident-evidence-rest', {
    content: 'Investigate resident autonomy feedback loops',
    source_ids: ['message:rest-after'],
  });
  const lifecycle = stack.list('resident-evidence-rest');
  assert.equal(fresh.duplicate, true);
  assert.equal(lifecycle.intentions[0].continuation_paused_at, undefined);
  assert.equal(lifecycle.items.filter(item => item.type === 'intention' && item.status === 'pending').length, 1);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.phase, 'asleep');
  assert.equal(lifecycle.rest_kind, 'session_limit');
  assert.equal(lifecycle.rest_until, '2026-12-11T12:10:00.000Z');
  assert.equal(lifecycle.session_slices, 2);
  assert.equal(lifecycle.session_started_at, '2026-12-11T11:00:00.000Z');
  assert.equal(lifecycle.session_id, 'session-evidence-rest');
});


test('Steward incident work is prioritized as evidence review without overriding resident rest', () => {
  assert.equal(getWorkItemPolicy('steward_issue_review').priority, 88);
  assert.equal(getWorkItemPolicy('steward_issue_review').wake, 'preserve_rest');
  assert.equal(getWorkItemPolicy('steward_issue_decision').priority, 82);
  assert.equal(getWorkItemPolicy('steward_issue_decision').wake, 'preserve_rest');
});

test('pending or claimed Steward issue reviews coalesce their cursor and issue references', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  const first = await stack.enqueue('resident-steward', {
    id: 'steward-review-event-1',
    type: 'steward_issue_review',
    source_id: 'steward-issue-review:role-steward',
    payload: {
      role_id: 'role-steward',
      through_cursor: 12,
      through_event_id: 'issue-event-12',
      issue_refs: [{ issue_id: 'health:storage', issue_revision: 1, event_cursor: 12 }],
    },
  });
  assert.equal(first.duplicate, false);
  const claimed = await stack.claimNext('resident-steward');
  const coalesced = await stack.enqueue('resident-steward', {
    id: 'steward-review-event-2',
    type: 'steward_issue_review',
    source_id: 'steward-issue-review:role-steward',
    payload: {
      role_id: 'role-steward',
      through_cursor: 20,
      through_event_id: 'issue-event-20',
      issue_refs: [
        { issue_id: 'health:storage', issue_revision: 2, event_cursor: 20 },
        { issue_id: 'health:gpu', issue_revision: 1, event_cursor: 18 },
      ],
    },
  });
  assert.equal(coalesced.duplicate, true);
  assert.equal(coalesced.coalesced, true);
  assert.equal(coalesced.item.id, claimed.id);
  assert.equal(coalesced.item.lease_id, claimed.lease_id);
  assert.equal(coalesced.item.payload.through_cursor, 20);
  assert.equal(coalesced.item.payload.through_event_id, 'issue-event-20');
  assert.deepEqual(
    coalesced.item.payload.issue_refs.map(ref => ref.issue_id).sort(),
    ['health:gpu', 'health:storage'],
  );
  assert.equal(
    coalesced.item.payload.issue_refs.find(ref => ref.issue_id === 'health:storage').issue_revision,
    2,
  );
});


test('Steward incident review work preserves a resident-chosen rest decision', async () => {
  const stack = new ResidentWorkStack({ storage: createStorage() });
  await stack.setMode('resident-a', 'asleep', 'resident_rest', { residentChoice: true });
  await stack.enqueue('resident-a', {
    id: 'steward-issue-review-rest',
    type: 'steward_issue_review',
    source_id: 'steward-issue-review:role-a',
    payload: { role_id: 'role-a', through_cursor: 12, through_event_id: 'issue-12' },
  });
  const lifecycle = stack.list('resident-a');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.reason, 'resident_rest');
  assert.equal(lifecycle.items[0].status, 'pending');
});
