import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { isResidentCapability } from '../src/security/resident-capabilities.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';

function createHarness() {
  const settings = new Map();
  const activities = [];
  const storage = {
    getResident: id => ({ id, status: 'active' }),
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
