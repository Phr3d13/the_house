import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESIDENT_CAPABILITY_EXECUTION_POLICIES,
  getCapabilityExecutionIdentity,
  getCapabilityExecutionPolicy,
  isReadOnlyCapabilityAction,
} from '../src/tool/idempotency.js';
import { RESIDENT_CAPABILITIES } from '../src/security/resident-capabilities.js';

test('every resident capability has an explicit conservative idempotency policy', () => {
  assert.deepEqual(
    Object.keys(RESIDENT_CAPABILITY_EXECUTION_POLICIES).sort(),
    [...RESIDENT_CAPABILITIES].sort(),
  );

  for (const capability of RESIDENT_CAPABILITIES) {
    const policy = getCapabilityExecutionPolicy(capability);
    assert.ok(policy, `missing policy for ${capability}`);
    assert.equal(policy.automatic_retry, false);
    assert.ok(['read_only', 'house_mutation'].includes(policy.effect_class));
  }
});

test('House catalog is idempotent configuration, not a resident-grantable capability policy', () => {
  assert.equal(RESIDENT_CAPABILITIES.includes('house_tool_catalog'), false);
  assert.equal(Object.hasOwn(RESIDENT_CAPABILITY_EXECUTION_POLICIES, 'house_tool_catalog'), false);
  const policy = getCapabilityExecutionPolicy('house_tool_catalog');
  assert.equal(policy.effect_class, 'house_configuration');
  assert.equal(policy.repeatability, 'idempotent_configuration');
  assert.equal(policy.retry_requires_owner_review, false);
  assert.equal(policy.automatic_retry, false);
});

test('read-only capabilities are classified as repeatable without enabling automatic retry', () => {
  for (const capability of [
    'house_datetime',
    'house_system_info',
    'house_system_resources',
    'house_model_inventory',
    'house_model_store_triage',
    'house_process_snapshot',
    'house_list_recent_changes',
    'house_list_goals',
    'house_item_history',
    'house_list_tasks',
    'house_list_checkpoints',
    'house_inspect_work_run',
    'house_list_capabilities',
    'house_search_memories',
    'house_search_experiences',
    'house_list_autonomy_sessions', 'house_read_autonomy_session',
    'house_list_dreaming_sessions', 'house_read_dreaming_session',
    'house_read_memory_history', 'house_list_memory_links',
    'house_web_search', 'house_web_read', 'house_knowyourmeme',
  ]) {
    assert.equal(getCapabilityExecutionPolicy(capability).effect_class, 'read_only');
    assert.equal(getCapabilityExecutionPolicy(capability).repeatability, 'safe_to_repeat');
    assert.equal(getCapabilityExecutionPolicy(capability).retry_requires_owner_review, false);
    assert.equal(getCapabilityExecutionPolicy(capability).automatic_retry, false);
  }
});

test('a private Reader read is journaled as a mutation because it advances the cursor', () => {
  assert.equal(isReadOnlyCapabilityAction('house_library_reader', { action: 'browse' }), true);
  assert.equal(isReadOnlyCapabilityAction('house_library_reader', { action: 'read' }), false);
  assert.equal(isReadOnlyCapabilityAction('house_library_reader', { action: 'list_chapters' }), true);
});

test('House mutations require future idempotency support and owner review before retry', () => {
  for (const capability of [
    'house_create_goal',
    'house_create_task',
    'house_update_task',
    'house_manage_work_run',
    'house_create_checkpoint',
    'house_update_checkpoint',
    'house_manage_desire',
    'house_rest',
    'house_workspace_write',
    'house_propose_tool',
    'house_save_memory',
    'house_dream',
    'house_save_scratch', 'house_update_scratch', 'house_delete_scratch', 'house_create_document',
    'house_update_document', 'house_delete_document', 'house_publish_to_house_space',
    'house_restore_item_version',
    'house_update_memory', 'house_dispute_memory', 'house_archive_memory', 'house_delete_memory',
    'house_restore_memory', 'house_link_memories', 'house_retract_memory_link', 'house_manage_memory_tags',
  ]) {
    const policy = getCapabilityExecutionPolicy(capability);
    assert.equal(policy.effect_class, 'house_mutation');
    assert.equal(policy.repeatability, 'not_assumed');
    assert.equal(policy.idempotency_key_required_for_future_retry, true);
    assert.equal(policy.retry_requires_owner_review, true);
    assert.equal(policy.automatic_retry, false);
  }
});

test('unknown capabilities have no retry policy', () => {
  assert.equal(getCapabilityExecutionPolicy('house_unknown'), null);
  assert.equal(getCapabilityExecutionPolicy('toString'), null);
  assert.equal(getCapabilityExecutionPolicy('constructor'), null);
  assert.equal(getCapabilityExecutionPolicy(null), null);
});

test('capability execution identity is the canonical turn and call pair', () => {
  const first = getCapabilityExecutionIdentity({
    turn_id: 'turn-123',
    call_id: 'call-456',
  });
  const repeated = getCapabilityExecutionIdentity({
    turn_id: 'turn-123',
    call_id: 'call-456',
  });
  assert.deepEqual(first, { turn_id: 'turn-123', call_id: 'call-456' });
  assert.deepEqual(repeated, first);
  assert.ok(Object.isFrozen(first));
  assert.throws(() => getCapabilityExecutionIdentity({ turn_id: 'turn-123' }), /required/);
  assert.throws(() => getCapabilityExecutionIdentity({ turn_id: ' ', call_id: 'call-456' }), /required/);
});
