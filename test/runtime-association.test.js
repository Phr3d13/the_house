import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getRuntimeAssociation,
  setRuntimeAssociation,
  provisionRuntimeResident,
  restoreRuntimeResident,
  configureRuntimeResident,
} from '../src/runtime/association.js';

test('runtime associations are namespaced by adapter without leaking across adapters', () => {
  const info = setRuntimeAssociation(null, 'house-native', {
    runtime_id: 'runtime-native-1',
    data: { conversation_key: 'house-session-1' },
  });

  assert.deepEqual(getRuntimeAssociation(info, 'house-native'), {
    adapter_id: 'house-native',
    runtime_id: 'runtime-native-1',
    data: { conversation_key: 'house-session-1' },
    legacy: false,
  });
  assert.equal(getRuntimeAssociation(info, 'letta'), null);
  assert.equal(info.agentId, undefined);
});

test('legacy Letta associations remain readable and are marked as legacy', () => {
  const association = getRuntimeAssociation({
    agentId: 'agent-old',
    conversationId: 'conversation-old',
    runtimeId: 'runtime-old',
  }, 'letta');

  assert.deepEqual(association, {
    adapter_id: 'letta',
    runtime_id: 'runtime-old',
    data: { agent_id: 'agent-old', conversation_id: 'conversation-old' },
    legacy: true,
  });
});

test('Letta associations are dual-written during migration for backward compatibility', () => {
  const info = setRuntimeAssociation({ other: 'preserved' }, 'letta', {
    runtime_id: 'runtime-letta',
    data: { agent_id: 'agent-1', conversation_id: 'conversation-1' },
  });

  assert.equal(info.other, 'preserved');
  assert.equal(info.agentId, 'agent-1');
  assert.equal(info.conversationId, 'conversation-1');
  assert.equal(info.runtimeId, 'runtime-letta');
  assert.deepEqual(info.adapters.letta.data, {
    agent_id: 'agent-1',
    conversation_id: 'conversation-1',
  });
  assert.equal(getRuntimeAssociation(info, 'letta').legacy, false);
});

test('runtime association writes reject malformed adapter IDs and data', () => {
  assert.throws(() => setRuntimeAssociation({}, '', { data: {} }), /adapter ID/);
  assert.throws(() => setRuntimeAssociation({}, 'house-native', { data: [] }), /must be an object/);
});


test('adapter-neutral lifecycle dispatch preserves opaque association payloads', async () => {
  const calls = [];
  const adapter = {
    adapterId: 'native-test',
    runtimeId: 'native-runtime',
    async provisionResident(resident) {
      calls.push(['provision', resident.id]);
      return { runtime_id: 'native-runtime', association: { session_key: 'opaque-session' } };
    },
    async restoreResident(residentId, association) {
      calls.push(['restore', residentId, association]);
      return { restored: true };
    },
    async configureResident(residentId, association, configuration) {
      calls.push(['configure', residentId, association, configuration]);
    },
  };

  const association = await provisionRuntimeResident(adapter, { id: 'resident-native' });
  assert.deepEqual(association, {
    runtime_id: 'native-runtime',
    data: { session_key: 'opaque-session' },
  });
  assert.deepEqual(await restoreRuntimeResident(adapter, 'resident-native', {
    ...association, adapter_id: 'native-test',
  }), { restored: true });
  await configureRuntimeResident(adapter, 'resident-native', association, { name: 'Native' });

  assert.deepEqual(calls, [
    ['provision', 'resident-native'],
    ['restore', 'resident-native', { session_key: 'opaque-session' }],
    ['configure', 'resident-native', { session_key: 'opaque-session' }, { name: 'Native' }],
  ]);
});

test('adapter-neutral lifecycle dispatch retains legacy adapter compatibility', async () => {
  const calls = [];
  const adapter = {
    runtimeId: 'legacy-runtime',
    async createResident() {
      return { agentId: 'legacy-agent', conversationId: 'legacy-conversation' };
    },
    async resumeResident(...args) { calls.push(['resume', ...args]); },
    async updateResidentConfiguration(...args) { calls.push(['configure', ...args]); },
  };

  const association = await provisionRuntimeResident(adapter, { id: 'resident-legacy' });
  assert.deepEqual(association, {
    runtime_id: 'legacy-runtime',
    data: { agent_id: 'legacy-agent', conversation_id: 'legacy-conversation' },
  });
  await restoreRuntimeResident(adapter, 'resident-legacy', association);
  await configureRuntimeResident(adapter, 'resident-legacy', association, { name: 'Legacy' });

  assert.deepEqual(calls, [
    ['resume', 'resident-legacy', 'legacy-agent', 'legacy-conversation'],
    ['configure', 'resident-legacy', 'legacy-agent', { name: 'Legacy' }],
  ]);
});
