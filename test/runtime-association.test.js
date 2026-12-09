import test from 'node:test';
import assert from 'node:assert/strict';
import { getRuntimeAssociation, setRuntimeAssociation } from '../src/runtime/association.js';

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
