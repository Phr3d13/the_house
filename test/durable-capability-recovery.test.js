import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import {
  classifyCapabilityRecoveryAttempt,
  requiresCapabilityRecoveryReview,
  RECOVERY_ATTEMPT_CLASSIFICATIONS as CLASS,
} from '../src/tool/recovery-coordinator.js';
import { listResidentUnresolvedCapabilityOutcomes } from '../src/tool/capability-recovery.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

const turn = {
  id: 'turn-recovery-evidence',
  resident_id: 'resident-recovery-evidence',
  status: 'interrupted',
};

function mutation(capability, args, overrides = {}) {
  return {
    call_id: 'call-recovery-evidence',
    capability,
    arguments: args,
    status: 'uncertain',
    ...overrides,
  };
}

function storageWithLifecycle(lifecycle, extra = {}) {
  return {
    getResidentAutonomySettings: () => ({ lifecycle }),
    ...extra,
  };
}

test('social direct-message attempts missing a conversation ID are provably not executed', () => {
  const call = mutation('house_social_messages', {
    action: 'send_message',
    other_actor_kind: 'resident',
    other_actor_id: 'resident-social-recovery',
    content: 'This cannot be delivered without a conversation ID.',
  }, { error: 'A direct conversation ID is required' });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { turn }),
    CLASS.NOT_EXECUTED,
  );
  assert.equal(
    requiresCapabilityRecoveryReview(call, turn.status, null, { turn }),
    false,
  );
});

test('social message preflight and policy rejections do not require owner recovery review', () => {
  const missingConversation = mutation('house_social_messages', {
    action: 'send_message',
    other_actor_kind: 'resident',
    other_actor_id: 'resident-social-recovery',
    content: 'This cannot be delivered without a conversation ID.',
  }, { error: 'A direct conversation ID is required' });
  const rejectedRequest = mutation('house_social_messages', {
    action: 'send_request',
    other_actor_kind: 'resident',
    other_actor_id: 'resident-social-recovery',
    message: 'Would you like to connect?',
  }, { error: 'This message request is not available' });

  for (const call of [missingConversation, rejectedRequest]) {
    assert.equal(
      classifyCapabilityRecoveryAttempt(call, null, { turn }),
      CLASS.NOT_EXECUTED,
    );
    assert.equal(
      requiresCapabilityRecoveryReview(call, turn.status, null, { turn }),
      false,
    );
  }
});

test('intention mutations reconcile from the exact resident decision and turn identity', () => {
  const intention = {
    id: 'intention-1',
    status: 'active',
    title: 'Keep investigating',
    decisions: [
      { action: 'create', source: 'resident', turn_id: 'older-turn' },
      { action: 'update', source: 'resident', turn_id: turn.id },
    ],
  };
  const storage = storageWithLifecycle({ intentions: [intention] });
  const call = mutation('house_manage_intention', {
    action: 'update', intention_id: intention.id, next_action: 'Inspect the evidence',
  });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.COMPLETED,
  );
  assert.equal(
    requiresCapabilityRecoveryReview(call, turn.status, null, { storage, turn }),
    false,
  );
});

test('deduplicated intention creation is complete when the matching active intention exists', () => {
  const storage = storageWithLifecycle({
    intentions: [{
      id: 'intention-existing',
      title: 'Explore recovery evidence',
      status: 'active',
      decisions: [{ action: 'create', source: 'resident', turn_id: 'older-turn' }],
    }],
  });
  const call = mutation('house_manage_intention', {
    action: 'create', title: ' Explore Recovery Evidence ',
  });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.COMPLETED,
  );
});

test('matching intention fields without the exact turn-stamped decision remain unknown', () => {
  const storage = storageWithLifecycle({
    intentions: [{
      id: 'intention-1',
      title: 'Keep investigating',
      next_action: 'Inspect the evidence',
      status: 'active',
      decisions: [{ action: 'update', source: 'resident', turn_id: 'different-turn' }],
    }],
  });
  const call = mutation('house_manage_intention', {
    action: 'update', intention_id: 'intention-1', next_action: 'Inspect the evidence',
  });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.UNKNOWN,
  );
});

test('interrupted-work resume reconciles when its durable continuation marker exists', () => {
  const checkpoint = {
    id: 'checkpoint-1',
    resident_id: turn.resident_id,
    status: 'interrupted',
    recovery_continuation_id: 'resident-recovery:checkpoint-1',
  };
  const storage = storageWithLifecycle({
    items: [{
      id: 'resident-recovery:checkpoint-1',
      type: 'continuation',
      payload: { recovery_checkpoint_id: checkpoint.id },
    }],
    recovered_checkpoint_ids: [checkpoint.id],
  }, {
    getWorkCheckpoint: () => checkpoint,
  });
  const call = mutation('house_manage_interrupted_work', {
    action: 'resume', checkpoint_id: checkpoint.id,
  });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.COMPLETED,
  );
});

test('interrupted-work resume is not executed when all authoritative continuation markers are absent', () => {
  const checkpoint = {
    id: 'checkpoint-2',
    resident_id: turn.resident_id,
    status: 'interrupted',
    recovery_continuation_id: null,
  };
  const storage = storageWithLifecycle({
    items: [],
    recovered_checkpoint_ids: [],
  }, {
    getWorkCheckpoint: () => checkpoint,
  });
  const call = mutation('house_manage_interrupted_work', {
    action: 'resume', checkpoint_id: checkpoint.id,
  });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.NOT_EXECUTED,
  );
  assert.equal(
    requiresCapabilityRecoveryReview(call, turn.status, null, { storage, turn }),
    false,
  );
});

test('interrupted-work resume stays unknown when the authoritative lifecycle cannot be read', () => {
  const storage = {
    getWorkCheckpoint: () => ({
      id: 'checkpoint-3',
      resident_id: turn.resident_id,
      status: 'interrupted',
      recovery_continuation_id: null,
    }),
  };
  const call = mutation('house_manage_interrupted_work', {
    action: 'resume', checkpoint_id: 'checkpoint-3',
  });

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.UNKNOWN,
  );
});

test('resident-wide recovery listings omit operations proven by House-owned intention history', () => {
  const intention = {
    id: 'intention-listing',
    status: 'active',
    title: 'Keep investigating',
    decisions: [{ action: 'update', source: 'resident', turn_id: turn.id }],
  };
  const call = mutation('house_manage_intention', {
    action: 'update', intention_id: intention.id, next_action: 'Inspect findings',
  });
  const storage = storageWithLifecycle({ intentions: [intention] }, {
    listResidentConversationTurns: () => [turn],
    listConversationTurnToolCalls: () => [call],
    listConversationTurnToolCallReviews: () => [],
  });

  assert.deepEqual(listResidentUnresolvedCapabilityOutcomes(storage, turn.resident_id), []);
});

test('checkpoint update recovery requires a matching durable effect receipt', () => {
  const call = mutation('house_update_checkpoint', {
    checkpoint_id: 'checkpoint-4',
    next_action: 'Verify the transactional receipt',
  });
  const receipt = {
    turn_id: turn.id,
    call_id: call.call_id,
    resident_id: turn.resident_id,
    capability: 'house_update_checkpoint',
    effect_type: 'checkpoint_update',
    target_id: 'checkpoint-4',
  };
  const storage = {
    getConversationTurnToolCallEffectReceipt: () => receipt,
  };

  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, { storage, turn }),
    CLASS.COMPLETED,
  );
  assert.equal(
    classifyCapabilityRecoveryAttempt(call, null, {
      storage: { getConversationTurnToolCallEffectReceipt: () => ({ ...receipt, target_id: 'another-checkpoint' }) },
      turn,
    }),
    CLASS.UNKNOWN,
  );
});

test('checkpoint mutation and its receipt commit atomically against the exact executing tool call', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-effect-receipt-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: turn.resident_id,
    name: 'Receipt Test Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'receipt-test-conversation',
    resident_id: resident.id,
  });
  const createdTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'receipt-test-turn-key',
    user_message: { id: 'receipt-test-user-message', content: 'Update a checkpoint.' },
  });
  const currentTurn = createdTurn.turn;
  storage.startConversationTurn(currentTurn.id);
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Prove checkpoint receipt persistence',
    next_action: 'Original next action',
  });
  const call = {
    turn_id: currentTurn.id,
    call_id: 'receipt-test-call',
    capability: 'house_update_checkpoint',
    arguments: { checkpoint_id: checkpoint.id, next_action: 'Verified next action' },
  };
  storage.recordConversationTurnToolCall({ ...call, status: 'requested' });
  storage.recordConversationTurnToolCall({
    turn_id: call.turn_id,
    call_id: call.call_id,
    capability: call.capability,
    status: 'executing',
  });

  assert.throws(() => storage.updateWorkCheckpointWithEffectReceipt({
    turn_id: currentTurn.id,
    call_id: call.call_id,
    resident_id: resident.id,
    checkpoint_id: checkpoint.id,
    updates: { next_action: 'A value not present in the tool journal' },
  }), /do not match the exact journaled call arguments/);
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).next_action, 'Original next action');
  assert.equal(storage.getConversationTurnToolCallEffectReceipt(currentTurn.id, call.call_id), null);

  const updated = storage.updateWorkCheckpointWithEffectReceipt({
    turn_id: currentTurn.id,
    call_id: call.call_id,
    resident_id: resident.id,
    checkpoint_id: checkpoint.id,
    updates: { next_action: 'Verified next action' },
  });
  assert.equal(updated.checkpoint.next_action, 'Verified next action');
  assert.equal(updated.duplicate, false);
  assert.equal(updated.receipt.turn_id, currentTurn.id);
  assert.equal(updated.receipt.call_id, call.call_id);
  assert.equal(updated.receipt.target_id, checkpoint.id);
  assert.deepEqual(updated.receipt.effect.requested_updates, {
    next_action: 'Verified next action',
  });

  const recoveryCall = {
    ...call,
    status: 'uncertain',
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(recoveryCall, null, {
      storage,
      turn: { ...turn, id: currentTurn.id },
    }),
    CLASS.COMPLETED,
  );
});


test('memory-link mutations reconcile from an exact atomic native-call receipt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-memory-link-recovery-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const resident = storage.createResident({
    id: 'memory-link-recovery-resident',
    name: 'Memory Link Recovery Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'memory-link-recovery-conversation',
    resident_id: resident.id,
  });
  const source = storage.createMemory({
    id: 'memory-link-source', resident_id: resident.id, type: 'fact',
    content: 'The source memory.', metadata: { source: 'resident-directed' },
  });
  const target = storage.createMemory({
    id: 'memory-link-target', resident_id: resident.id, type: 'fact',
    content: 'The target memory.', metadata: { source: 'resident-directed' },
  });
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'memory-link-recovery-attempt',
    user_message: { id: 'memory-link-recovery-message', content: 'Link these two memories.' },
  });
  const sourceTurn = created.turn;
  storage.startConversationTurn(sourceTurn.id);
  const args = {
    source_memory_id: source.id,
    target_memory_id: target.id,
    relation: 'related_to',
    notes: 'A verified relationship.',
  };
  const call = {
    turn_id: sourceTurn.id,
    call_id: 'memory-link-call',
    capability: 'house_link_memories',
    arguments: args,
  };
  storage.recordConversationTurnToolCall({ ...call, status: 'requested' });
  storage.recordConversationTurnToolCall({
    turn_id: call.turn_id, call_id: call.call_id,
    capability: call.capability, status: 'executing',
  });

  const executor = new ToolExecutor({ storage });
  const executed = await executor.executeResidentCapability(
    resident.id,
    'house_link_memories',
    args,
    createResidentPrincipal(resident.id),
    null,
    {
      house_native_runtime: true,
      turn_id: sourceTurn.id,
      call_id: call.call_id,
    },
  );
  assert.equal(executed.success, true);
  assert.ok(executed.data.some(link =>
    link.source_memory_id === source.id &&
    link.target_memory_id === target.id &&
    link.relation === 'related_to'
  ));

  const receipt = storage.getMemoryLinkToolCallEffectReceipt(sourceTurn.id, call.call_id);
  assert.ok(receipt);
  assert.equal(receipt.capability, 'house_link_memories');
  assert.equal(receipt.resident_id, resident.id);
  assert.deepEqual(receipt.effect.requested_arguments, args);

  storage.recordConversationTurnToolCall({
    turn_id: call.turn_id, call_id: call.call_id,
    capability: call.capability,
    status: 'uncertain', error: 'Simulated lost final tool result',
  });
  storage.failConversationTurn(sourceTurn.id, 'Simulated interrupted memory-link turn');
  const terminalTurn = storage.getConversationTurn(sourceTurn.id);
  const uncertainCall = storage.getConversationTurnToolCall(sourceTurn.id, call.call_id);

  assert.equal(
    classifyCapabilityRecoveryAttempt(uncertainCall, null, { storage, turn: terminalTurn }),
    CLASS.COMPLETED,
  );
  assert.equal(
    requiresCapabilityRecoveryReview(uncertainCall, terminalTurn.status, null, {
      storage, turn: terminalTurn,
    }),
    false,
  );
  assert.equal(
    classifyCapabilityRecoveryAttempt(
      uncertainCall, { decision: 'confirmed_not_applied' }, { storage, turn: terminalTurn },
    ),
    CLASS.COMPLETED,
    'an exact atomic House receipt takes precedence over contradictory owner metadata',
  );
  assert.deepEqual(listResidentUnresolvedCapabilityOutcomes(storage, resident.id), []);

  const mismatchedCall = {
    ...uncertainCall,
    arguments: { ...args, relation: 'contradicts' },
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(mismatchedCall, null, { storage, turn: terminalTurn }),
    CLASS.UNKNOWN,
    'a receipt for different arguments must never resolve this call',
  );
  assert.equal(
    classifyCapabilityRecoveryAttempt({
      ...uncertainCall,
      call_id: 'pre-receipt-legacy-call',
    }, null, { storage, turn: terminalTurn }),
    CLASS.UNKNOWN,
    'pre-receipt memory links without durable provenance remain owner-reviewable',
  );
});
