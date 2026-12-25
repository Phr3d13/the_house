import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import {
  AGENCY_ACTION_LIMIT_CODE,
  AGENCY_ACTION_LIMIT_MESSAGE,
  AGENCY_ACTION_LIMIT_REASON,
  createAgencyActionLimitRejection,
  isMutatingResidentCapabilityInvocation,
} from '../src/tool/action-limit.js';
import {
  classifyCapabilityRecoveryAttempt,
  RECOVERY_ATTEMPT_CLASSIFICATIONS,
  requiresCapabilityRecoveryReview,
} from '../src/tool/recovery-coordinator.js';

test('agency action-limit rejection explicitly proves the capability was not executed', () => {
  assert.deepEqual(createAgencyActionLimitRejection(), {
    success: false,
    code: AGENCY_ACTION_LIMIT_CODE,
    reason: AGENCY_ACTION_LIMIT_REASON,
    error: AGENCY_ACTION_LIMIT_MESSAGE,
    not_executed: true,
  });
});

test('read-only management listing actions do not consume the mutation budget', () => {
  assert.equal(isMutatingResidentCapabilityInvocation(
    'house_manage_interrupted_work', { action: 'list' },
  ), false);
  assert.equal(isMutatingResidentCapabilityInvocation(
    'house_manage_interrupted_work', { action: 'resume' },
  ), true);
  assert.equal(isMutatingResidentCapabilityInvocation(
    'house_manage_intention', { action: 'list' },
  ), false);
  for (const action of ['get_preferences', 'list_requests', 'list_conversations', 'list_messages']) {
    assert.equal(isMutatingResidentCapabilityInvocation(
      'house_social_messages', { action },
    ), false, action + ' is a read action');
  }
  assert.equal(isMutatingResidentCapabilityInvocation(
    'house_social_messages', { action: 'send_message' },
  ), true);
  assert.equal(isMutatingResidentCapabilityInvocation(
    'house_social_messages', { action: 'send_request' },
  ), true);
  assert.equal(isMutatingResidentCapabilityInvocation(
    'house_save_memory', {},
  ), true);
});

test('all Social read actions are excluded from mutation budgets and recovery warnings', () => {
  const readActions = [
    ['house_social_profile', ['get', 'discover']],
    ['house_social_contacts', ['get_overview', 'list_contacts', 'list_requests', 'list_blocks']],
    ['house_social_messages', [
      'get_inbox', 'get_preferences', 'list_mutes', 'list_requests',
      'list_conversations', 'list_messages',
    ]],
    ['house_room_conversations', [
      'list_invitations', 'list_conversations', 'list_follows', 'read_conversation',
    ]],
  ];

  for (const [capability, actions] of readActions) {
    for (const action of actions) {
      const call = { capability, arguments: { action }, status: 'uncertain' };
      assert.equal(
        isMutatingResidentCapabilityInvocation(capability, call.arguments),
        false,
        capability + '.' + action + ' must not consume the mutation budget',
      );
      assert.equal(
        classifyCapabilityRecoveryAttempt(call),
        RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT,
        capability + '.' + action + ' is a read and cannot have changed House data',
      );
      assert.equal(
        requiresCapabilityRecoveryReview(call, 'interrupted'),
        false,
        capability + '.' + action + ' must not create an admin recovery warning',
      );
    }
  }
});

test('uncertain Social writes remain visible for owner recovery review', () => {
  const mutations = [
    ['house_social_profile', 'update'],
    ['house_social_contacts', 'send_request'],
    ['house_social_contacts', 'accept_request'],
    ['house_social_contacts', 'set_preferences'],
    ['house_social_messages', 'send_request'],
    ['house_social_messages', 'send_message'],
    ['house_social_messages', 'mute_actor'],
    ['house_social_messages', 'set_preferences'],
    ['house_room_conversations', 'accept_invitation'],
    ['house_room_conversations', 'follow_conversation'],
    ['house_room_conversations', 'unfollow_conversation'],
  ];

  for (const [capability, action] of mutations) {
    const call = { capability, arguments: { action }, status: 'uncertain' };
    assert.equal(
      isMutatingResidentCapabilityInvocation(capability, call.arguments),
      true,
      capability + '.' + action + ' must consume the mutation budget',
    );
    assert.equal(
      classifyCapabilityRecoveryAttempt(call),
      RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
      capability + '.' + action + ' must remain conservative when its outcome is uncertain',
    );
    assert.equal(
      requiresCapabilityRecoveryReview(call, 'interrupted'),
      true,
      capability + '.' + action + ' may need owner review',
    );
  }
});

test('recovery classifies the new structured action-limit result as not executed', () => {
  const rejected = createAgencyActionLimitRejection();
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_save_memory',
    status: 'not_executed',
    result: rejected,
    error: rejected.error,
  }), RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED);
  assert.equal(requiresCapabilityRecoveryReview({
    capability: 'house_save_memory',
    status: 'not_executed',
    result: rejected,
    error: rejected.error,
  }, 'interrupted'), false);
});

test('recovery recognizes the exact legacy action-limit error without owner review', () => {
  const legacy = {
    capability: 'house_update_checkpoint',
    status: 'uncertain',
    result: JSON.stringify({ success: false, error: AGENCY_ACTION_LIMIT_MESSAGE }),
    error: AGENCY_ACTION_LIMIT_MESSAGE,
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(legacy),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED,
  );
  assert.equal(requiresCapabilityRecoveryReview(legacy, 'interrupted'), false);
});

test('unrelated failed mutations remain uncertain and require review', () => {
  const failedMutation = {
    capability: 'house_update_checkpoint',
    status: 'uncertain',
    result: JSON.stringify({ success: false, error: 'Storage failed during checkpoint update' }),
    error: 'Storage failed during checkpoint update',
  };
  assert.equal(
    classifyCapabilityRecoveryAttempt(failedMutation),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
  );
  assert.equal(requiresCapabilityRecoveryReview(failedMutation, 'interrupted'), true);
});

test('SDK action-limit rejection returns the same explicit not-executed envelope', async () => {
  const createdGoals = [];
  const storage = {
    getResident: id => ({ id, name: 'Test Resident', status: 'active' }),
    isResidentCapabilityEnabled: (_residentId, capability) => capability === 'house_create_goal',
    addAgencyActivity: () => {},
    createGoal(input) {
      const goal = { id: `goal-${createdGoals.length + 1}`, ...structuredClone(input) };
      createdGoals.push(goal);
      return goal;
    },
  };
  const executor = new ToolExecutor({ storage });
  const tool = executor.getSDKTools('resident-action-limit', {
    agencyCycle: true,
    maxMutations: 1,
  }).find(entry => entry.name === 'house_create_goal');
  assert.ok(tool, 'the enabled goal capability is exposed');

  const first = await tool.execute('call-first', { title: 'First allowed mutation' });
  assert.equal(JSON.parse(first.content[0].text).success, true);

  const second = await tool.execute('call-second', { title: 'Rejected second mutation' });
  const result = JSON.parse(second.content[0].text);
  assert.equal(second.isError, true);
  assert.equal(result.success, false);
  assert.equal(result.code, AGENCY_ACTION_LIMIT_CODE);
  assert.equal(result.reason, AGENCY_ACTION_LIMIT_REASON);
  assert.equal(result.not_executed, true);
  assert.equal(result.error, AGENCY_ACTION_LIMIT_MESSAGE);
  assert.equal(createdGoals.length, 1, 'the rejected mutation never entered the capability executor');
});
