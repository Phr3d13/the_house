import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import {
  classifyCapabilityRecoveryAttempt,
  RECOVERY_ATTEMPT_CLASSIFICATIONS,
} from '../src/tool/recovery-coordinator.js';

const RESIDENT_ID = 'resident-alpha';
const TURN_ID = 'turn-effect-boundary';
const CALL_ID = 'call-effect-boundary';

function makeStorage({ conversation, createWorkCheckpoint } = {}) {
  const activities = [];
  return {
    activities,
    getResident(id) {
      return id === RESIDENT_ID ? { id, name: 'Jarvis II', status: 'active' } : null;
    },
    isResidentCapabilityEnabled() { return true; },
    getConversation(id) { return id === conversation?.id ? conversation : null; },
    addAgencyActivity(activity) {
      activities.push(activity);
      return activity;
    },
    createWorkCheckpoint(input) {
      if (typeof createWorkCheckpoint === 'function') return createWorkCheckpoint(input);
      throw new Error('Unexpected checkpoint write');
    },
  };
}

async function invokeCreateCheckpoint(storage, args) {
  const executor = new ToolExecutor({ storage });
  return executor.executeResidentCapability(
    RESIDENT_ID,
    'house_create_checkpoint',
    args,
    createResidentPrincipal(RESIDENT_ID),
    null,
    {
      house_native_runtime: true,
      turn_id: TURN_ID,
      call_id: CALL_ID,
    },
  );
}

function classifyResult(storage, args, result) {
  const turn = {
    id: TURN_ID,
    resident_id: RESIDENT_ID,
    status: 'failed',
  };
  return classifyCapabilityRecoveryAttempt({
    call_id: CALL_ID,
    capability: 'house_create_checkpoint',
    status: 'failed',
    arguments: args,
    result,
  }, null, { storage, turn });
}

test('checkpoint validation rejection is durably classifiable as not executed', async () => {
  let writeCount = 0;
  const args = {
    intent: 'Preserve the investigation findings',
    conversation_id: 'foreign-conversation',
  };
  const storage = makeStorage({
    conversation: { id: 'foreign-conversation', resident_id: 'resident-beta' },
    createWorkCheckpoint() {
      writeCount += 1;
      throw new Error('Checkpoint write must not be reached');
    },
  });

  const result = await invokeCreateCheckpoint(storage, args);

  assert.equal(result.success, false);
  assert.match(result.error, /Conversation not found for this resident/);
  assert.equal(result.not_executed, true);
  assert.equal(writeCount, 0);
  assert.equal(
    classifyResult(storage, args, result),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED,
  );
});

test('failure after checkpoint side-effect boundary remains uncertain', async () => {
  let writeCount = 0;
  const args = { intent: 'Preserve the investigation findings' };
  const storage = makeStorage({
    createWorkCheckpoint() {
      writeCount += 1;
      // The storage operation was entered. House cannot infer whether it
      // committed merely because the adapter failed to return a result.
      throw new Error('Checkpoint storage outcome could not be confirmed');
    },
  });

  const result = await invokeCreateCheckpoint(storage, args);

  assert.equal(result.success, false);
  assert.match(result.error, /outcome could not be confirmed/);
  assert.equal(writeCount, 1);
  assert.equal(Object.hasOwn(result, 'not_executed'), false);
  assert.equal(
    classifyResult(storage, args, result),
    RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
  );
});
