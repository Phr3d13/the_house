import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { isResidentCapability } from '../src/security/resident-capabilities.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';

function createHarness() {
  const settings = new Map();
  const activities = [];
  const checkpoints = new Map();
  let checkpointSequence = 0;
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getWorkRun: id => ({ id, resident_id: 'resident-checkpoint-provenance' }),
    createWorkCheckpoint(input) {
      const checkpoint = { id: `checkpoint-${++checkpointSequence}`, ...structuredClone(input) };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    getWorkCheckpoint(id) { return structuredClone(checkpoints.get(id) || null); },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return structuredClone([...checkpoints.values()].find(item =>
        item.resident_id === residentId && item.work_item_id === workItemId &&
        item.active_attempt_key === attemptKey) || null);
    },
    updateWorkCheckpoint(id, updates) {
      const existing = checkpoints.get(id);
      if (!existing) return null;
      Object.assign(existing, structuredClone(updates));
      return structuredClone(existing);
    },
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
    isResidentCapabilityEnabled: () => true,
    addAgencyActivity: value => activities.push(value),
  };
  const workStack = new ResidentWorkStack({ storage });
  const executor = new ToolExecutor({ storage });
  executor.workStack = workStack;
  return { storage, workStack, executor, activities };
}

test('resident decision and rest capabilities are registered and exposed through native tool definitions', () => {
  const { executor } = createHarness();
  assert.equal(isResidentCapability('house_manage_desire'), true);
  assert.equal(isResidentCapability('house_rest'), true);
  const definitions = executor.getNativeToolDefinitions('resident-tools', [
    'house_manage_desire', 'house_rest',
  ]);
  assert.deepEqual(definitions.map(item => item.function.name), [
    'house_manage_desire', 'house_rest',
  ]);
  assert.deepEqual(definitions[0].function.parameters.properties.action.enum, [
    'list', 'consider', 'decline', 'defer',
  ]);
});

test('resident rest is recorded against its turn and blocks further same-turn capabilities', async () => {
  const { workStack, executor, activities } = createHarness();
  const residentId = 'resident-rest-tool';
  const principal = createResidentPrincipal(residentId);

  const result = await executor.executeResidentCapability(
    residentId, 'house_rest', { reason: 'Nothing worthwhile remains right now.' },
    principal, null, { turn_id: 'turn-rest-tool' },
  );
  assert.equal(result.success, true);
  const lifecycle = workStack.list(residentId);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.rest_source_turn_id, 'turn-rest-tool');
  assert.equal(activities.some(item => item.summary === 'Resident chose to rest'), true);

  await assert.rejects(
    executor.executeResidentCapability(
      residentId, 'house_manage_desire', { action: 'list' },
      principal, null, { turn_id: 'turn-rest-tool' },
    ),
    /already recorded an explicit rest choice/,
  );

  const laterTurn = await executor.executeResidentCapability(
    residentId, 'house_manage_desire', { action: 'list' },
    principal, null, { turn_id: 'turn-later' },
  );
  assert.equal(laterTurn.success, true);
  assert.deepEqual(laterTurn.data.desires, []);
});


test('resident desire capability records explicit decisions and permits read-only listing', async () => {
  const { workStack, executor } = createHarness();
  const residentId = 'resident-desire-tool';
  const principal = createResidentPrincipal(residentId);
  const added = await workStack.addDesire(residentId, { content: 'Explore a possible new interest' });

  const decision = await executor.executeResidentCapability(
    residentId, 'house_manage_desire', {
      action: 'defer', desire_id: added.desire.id, note: 'Revisit when there is time',
    }, principal, null, { turn_id: 'turn-desire-decision' },
  );
  assert.equal(decision.success, true);
  assert.equal(decision.data.desire.status, 'deferred');
  assert.equal(decision.data.desire.decisions.at(-1).source, 'resident');
  assert.equal(decision.data.desire.decisions.at(-1).turn_id, 'turn-desire-decision');

  const listing = await executor.executeResidentCapability(
    residentId, 'house_manage_desire', { action: 'list' },
    principal, null, { turn_id: 'turn-desire-list' },
  );
  assert.equal(listing.success, true);
  assert.equal(listing.data.desires[0].id, added.desire.id);
});


test('resident-created checkpoints inherit only the exact active lifecycle attempt provenance', async () => {
  const { workStack, executor } = createHarness();
  const residentId = 'resident-checkpoint-provenance';
  const principal = createResidentPrincipal(residentId);
  await workStack.enqueue(residentId, {
    id: 'work-item-provenance',
    type: 'work_run',
    source_id: 'work-run-source',
    payload: { work_run_id: 'work-run-provenance', objective: 'Investigate provenance' },
  });
  const claimed = await workStack.claimNext(residentId);
  assert.equal(claimed.status, 'claimed');
  const result = await executor.executeResidentCapability(
    residentId, 'house_create_checkpoint',
    { intent: 'Resident findings from this slice', findings: ['A verified finding'] },
    principal, null,
    { turn_id: 'turn-provenance', conversation_id: 'conversation-provenance', lifecycle_work_item: claimed },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.origin, 'resident_tool');
  assert.equal(result.data.created_by, 'resident');
  assert.equal(result.data.source_turn_id, 'turn-provenance');
  assert.equal(result.data.conversation_id, 'conversation-provenance');
  assert.equal(result.data.work_item_id, claimed.id);
  assert.equal(result.data.work_run_id, 'work-run-provenance');
  assert.equal(result.data.associated_attempt_key, claimed.active_attempt_key);
  assert.equal(result.data.active_attempt_key, undefined);
  assert.equal(result.data.attempt_number, claimed.attempts);
  assert.equal(result.data.session_id, workStack.list(residentId).session_id);
  assert.deepEqual(result.data.source_event_ids, ['turn-provenance']);
});

test('resident-created checkpoints outside lifecycle work remain independent but retain source turn', async () => {
  const { executor } = createHarness();
  const residentId = 'resident-independent-checkpoint';
  const result = await executor.executeResidentCapability(
    residentId, 'house_create_checkpoint', { intent: 'Independent owner-chat note' },
    createResidentPrincipal(residentId), null,
    { turn_id: 'turn-independent', conversation_id: 'conversation-independent' },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.origin, 'resident_tool');
  assert.equal(result.data.created_by, 'resident');
  assert.equal(result.data.source_turn_id, 'turn-independent');
  assert.equal(result.data.conversation_id, 'conversation-independent');
  assert.equal(result.data.work_item_id, undefined);
  assert.equal(result.data.work_run_id, undefined);
});
