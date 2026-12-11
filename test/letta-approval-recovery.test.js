import test from 'node:test';
import assert from 'node:assert/strict';
import { createLettaApprovalRecoveryState } from '../src/runtime/letta-approval-recovery.js';

test('approval conflict opens recovery without completing the turn', () => {
  const state = createLettaApprovalRecoveryState();
  assert.equal(state.observeTerminalOutcome({ kind: 'approval_recovery' }), 'recover');
  assert.equal(state.recovering, true);
  assert.equal(state.complete, false);
  assert.equal(state.finishStreamRound({ approvalConflictSeenThisRound: true }), 'continue');
});

test('recovery waits through one stale idle status but completes after activity and idle', () => {
  const state = createLettaApprovalRecoveryState();
  state.observeTerminalOutcome({ kind: 'approval_recovery' });
  assert.equal(state.observeEvent({ type: 'loop_status', status: 'WAITING_ON_INPUT' }), false);
  assert.equal(state.observeEvent({ type: 'tool_result' }), false);
  assert.equal(state.observeEvent({ type: 'loop_status', status: 'WAITING_ON_INPUT' }), true);
  assert.equal(state.complete, true);
  assert.equal(state.finishStreamRound(), 'complete');
});

test('recovery completes after two idle statuses when no activity arrives', () => {
  const state = createLettaApprovalRecoveryState();
  state.observeTerminalOutcome({ kind: 'approval_recovery' });
  assert.equal(state.observeEvent({ type: 'loop_status', status: 'WAITING_ON_INPUT' }), false);
  assert.equal(state.observeEvent({ type: 'loop_status', status: 'WAITING_ON_INPUT' }), true);
});

test('recovery stream ending without terminal status completes under the adapter contract', () => {
  const state = createLettaApprovalRecoveryState();
  state.observeTerminalOutcome({ kind: 'approval_recovery' });
  assert.equal(state.finishStreamRound(), 'complete');
  assert.equal(state.complete, true);
});

test('ordinary stream ending does not invent an approval recovery outcome', () => {
  const state = createLettaApprovalRecoveryState();
  assert.equal(state.finishStreamRound(), 'stop');
  assert.equal(state.complete, false);
});

test('a genuine terminal result completes recovery without being rewritten', () => {
  const state = createLettaApprovalRecoveryState();
  state.observeTerminalOutcome({ kind: 'approval_recovery' });
  assert.equal(state.observeTerminalOutcome({ kind: 'failed', error: 'provider failed' }), 'terminal');
  assert.equal(state.complete, true);
});
