import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';
import { LettaExecutionHandle } from '../src/runtime/letta-execution-handle.js';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';

test('runtime cancellation is scoped to the active House turn ID', async () => {
  let streamStarted;
  const streamIsStarted = new Promise(resolve => { streamStarted = resolve; });
  let releaseStream;
  const streamGate = new Promise(resolve => { releaseStream = resolve; });
  let abortCalls = 0;
  const session = {
    agentId: 'agent-cancel-test',
    conversationId: 'runtime-conversation-cancel-test',
    async send() {},
    async sendCommand(command) {
      assert.equal(command.type, 'abort_message');
      abortCalls += 1;
      return { success: true, aborted: true };
    },
    async close() {},
    async *stream() {
      streamStarted();
      await streamGate;
      yield { type: 'error', message: 'SDK session aborted' };
    },
  };

  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-cancel-test', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-cancel-test', {
    agentId: 'agent-cancel-test',
    conversationId: 'runtime-conversation-cancel-test',
  });

  const turn = runtime.generateResponse(
    'resident-cancel-test',
    'Please review my current work.',
    'user',
    { requestId: 'house-turn-cancel-001' },
  ).then(
    () => ({ error: null }),
    error => ({ error }),
  );

  await streamIsStarted;
  const wrongTurn = await runtime.cancelResidentTurn('resident-cancel-test', 'different-turn');
  assert.equal(wrongTurn.cancelled, false);
  assert.equal(abortCalls, 0);

  const cancellation = await runtime.cancelResidentTurn(
    'resident-cancel-test',
    'house-turn-cancel-001',
    'House server shutdown',
  );
  assert.equal(cancellation.cancelled, true);
  assert.equal(abortCalls, 1);

  releaseStream();
  const outcome = await turn;
  assert.ok(outcome.error);
  assert.match(outcome.error.message, /cancelled by owner/i);
  assert.equal(outcome.error.houseRuntimeCancelled, true);
  assert.equal(outcome.error.houseRuntimeCancellationReason, 'House server shutdown');
  assert.equal(runtime.activeTurnSessions.has('resident-cancel-test'), false);
  assert.equal(runtime.activeTurnRequestIds.has('resident-cancel-test'), false);
});


test('resident turn waits for its asynchronous SDK session close before releasing the queue', async () => {
  let closeStarted;
  const closeIsStarted = new Promise(resolve => { closeStarted = resolve; });
  let finishClose;
  const closeGate = new Promise(resolve => { finishClose = resolve; });
  const session = {
    async send() {},
    async close() {
      closeStarted();
      await closeGate;
    },
    async *stream() {
      yield { type: 'assistant', content: 'Completed response' };
      yield { type: 'result', success: true };
    },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-close-test', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-close-test', {
    agentId: 'agent-close-test',
    conversationId: 'conversation-close-test',
  });

  const turn = runtime.generateResponse('resident-close-test', 'Finish and close', 'user', {
    requestId: 'house-turn-close-test',
  });
  await closeIsStarted;

  assert.equal(runtime.turnQueues.has('resident-close-test'), true);
  const activeHandle = runtime.activeTurnSessions.get('resident-close-test');
  assert.notEqual(activeHandle, session, 'runtime bookkeeping must retain the provider-neutral handle, not the raw SDK session');
  assert.equal(activeHandle.conversationId, undefined, 'provider conversation IDs must remain private');
  assert.equal(activeHandle.agentId, undefined, 'provider agent IDs must remain private');
  assert.equal(typeof activeHandle.getStatus, 'function');
  assert.equal(typeof activeHandle.cancel, 'function');

  finishClose();
  const result = await turn;
  assert.equal(result.content, 'Completed response');
  assert.equal(runtime.turnQueues.has('resident-close-test'), false);
  assert.equal(runtime.activeTurnSessions.has('resident-close-test'), false);
});

test('runtime cancellation fails closed when the SDK session has no abort operation', async () => {
  const runtime = new LettaRuntime();
  const session = { async send() {}, async close() {} };
  runtime.activeTurnSessions.set('resident-no-abort', session);
  runtime.activeTurnRequestIds.set('resident-no-abort', 'house-turn-no-abort');

  const result = await runtime.cancelResidentTurn('resident-no-abort', 'house-turn-no-abort');
  assert.equal(result.cancelled, false);
  assert.match(result.reason, /did not confirm backend cancellation/i);
  assert.equal(runtime.cancelledTurns.has('resident-no-abort'), false);
});


test('resident deactivation refuses to discard its runtime mapping when turn abort is unconfirmed', async () => {
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  const sessionData = { agentId: 'agent-active', conversationId: 'conversation-active' };
  runtime.activeSessions.set('resident-active-turn', sessionData);
  runtime.activeTurnSessions.set('resident-active-turn', {
    async send() {},
    async close() {},
  });

  await assert.rejects(
    runtime.deleteResident('resident-active-turn'),
    /Could not confirm runtime turn cancellation/,
  );
  assert.equal(runtime.activeSessions.get('resident-active-turn'), sessionData);
  assert.equal(runtime.activeTurnSessions.has('resident-active-turn'), true);
});


test('a failed owner cancellation does not disguise a concurrent stream failure as cancelled', async () => {
  let rejectAbort;
  let releaseStream;
  const streamGate = new Promise(resolve => { releaseStream = resolve; });
  const abortGate = new Promise(resolve => { rejectAbort = resolve; });
  const session = {
    async send() {},
    async sendCommand() { return abortGate; },
    async close() {},
    async *stream() {
      await streamGate;
      throw new Error('stream failed independently');
    },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-cancel-race', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-cancel-race', {
    agentId: 'agent-cancel-race', conversationId: 'conversation-cancel-race',
  });

  const turn = runtime.generateResponse('resident-cancel-race', 'Test cancellation race', 'user', {
    requestId: 'house-turn-cancel-race',
  });
  for (let attempt = 0; attempt < 20 && !runtime.activeTurnSessions.has('resident-cancel-race'); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  const cancellation = runtime.cancelResidentTurn('resident-cancel-race', 'house-turn-cancel-race');
  releaseStream();
  rejectAbort({ type: 'abort_message_response', success: true, aborted: false });

  const result = await cancellation;
  assert.equal(result.cancelled, false);
  await assert.rejects(turn, error =>
    error.message === 'stream failed independently' && error.houseRuntimeOutcomeUncertain === true,
  );
  assert.equal(runtime.cancelledTurns.has('resident-cancel-race'), false);
  assert.equal(runtime.turnCancellationAttempts.has('resident-cancel-race'), false);
});


test('a terminal turn retains a busy provider handle and automatically releases it once idle', async () => {
  let processing = false;
  let resumeCalls = 0;
  let firstSessionCloseCalls = 0;
  let abortCalls = 0;
  const firstSession = {
    agentId: 'agent-terminal-busy',
    conversationId: 'conversation-terminal-busy',
    async getDeviceStatus() {
      return {
        isProcessing: processing,
        raw: { active_run_ids: processing ? ['terminal-busy-run'] : [] },
      };
    },
    async send() {},
    async sendCommand() { abortCalls += 1; return { success: true, aborted: true }; },
    async close() { firstSessionCloseCalls += 1; },
    async *stream() {
      yield { type: 'assistant', content: 'The task is complete.' };
      processing = true;
      yield { type: 'result', success: true };
    },
  };
  const secondSession = {
    agentId: 'agent-terminal-busy',
    conversationId: 'conversation-terminal-busy',
    async getDeviceStatus() { return { isProcessing: false, raw: { active_run_ids: [] } }; },
    async send() {},
    async close() {},
    async *stream() {
      yield { type: 'assistant', content: 'The next task can proceed.' };
      yield { type: 'result', success: true };
    },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-terminal-busy', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession() {
      resumeCalls += 1;
      return resumeCalls === 1 ? firstSession : secondSession;
    },
  };
  runtime.activeSessions.set('resident-terminal-busy', {
    agentId: 'agent-terminal-busy',
    conversationId: 'conversation-terminal-busy',
  });

  const first = await runtime.generateResponse(
    'resident-terminal-busy',
    'Complete the first task',
    'user',
    { requestId: 'terminal-busy-first-turn' },
  );
  assert.equal(first.content, 'The task is complete.');
  assert.equal(runtime.runtimeRecoverySessions.get('resident-terminal-busy')?.session !== undefined, true);
  assert.equal(firstSessionCloseCalls, 0, 'the still-busy provider handle must remain open for recovery');
  assert.equal(abortCalls, 0, 'terminal busy detection must never cancel provider work automatically');

  processing = false;
  const second = await runtime.generateResponse(
    'resident-terminal-busy',
    'Start the next task',
    'user',
    { requestId: 'terminal-busy-second-turn' },
  );
  assert.equal(second.content, 'The next task can proceed.');
  assert.equal(resumeCalls, 2);
  assert.equal(firstSessionCloseCalls, 1, 'the prior recovery handle closes after provider confirms idle');
  assert.equal(runtime.runtimeRecoverySessions.has('resident-terminal-busy'), false);
  assert.equal(abortCalls, 0);
});

test('a new turn does not open another SDK session while a retained provider run remains busy', async () => {
  let resumeCalls = 0;
  let processing = false;
  let firstSessionCloseCalls = 0;
  let abortCalls = 0;
  const firstSession = {
    agentId: 'agent-terminal-still-busy',
    conversationId: 'conversation-terminal-still-busy',
    async getDeviceStatus() {
      return {
        isProcessing: processing,
        raw: { active_run_ids: processing ? ['still-busy-run'] : [] },
      };
    },
    async send() {},
    async sendCommand() { abortCalls += 1; return { success: true, aborted: true }; },
    async close() { firstSessionCloseCalls += 1; },
    async *stream() {
      yield { type: 'assistant', content: 'The turn returned, but provider state is busy.' };
      processing = true;
      yield { type: 'result', success: true };
    },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-terminal-still-busy', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession() {
      resumeCalls += 1;
      return firstSession;
    },
  };
  runtime.activeSessions.set('resident-terminal-still-busy', {
    agentId: 'agent-terminal-still-busy',
    conversationId: 'conversation-terminal-still-busy',
  });

  await runtime.generateResponse(
    'resident-terminal-still-busy',
    'Complete this task',
    'user',
    { requestId: 'terminal-still-busy-first-turn' },
  );
  await assert.rejects(
    runtime.generateResponse(
      'resident-terminal-still-busy',
      'Do not overlap provider work',
      'user',
      { requestId: 'terminal-still-busy-second-turn' },
    ),
    error => error.houseRuntimeBusyRecovery === true &&
      error.houseRuntimeRecoveryStatus === 'busy' &&
      /already processing work/i.test(error.message),
  );

  assert.equal(resumeCalls, 1, 'the busy recovery handle is checked before creating another SDK session');
  assert.equal(firstSessionCloseCalls, 0);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-terminal-still-busy'), true);
  assert.equal(abortCalls, 0, 'House must not cancel the retained run automatically');
});

test('pre-existing busy runtime work is retained for explicit owner recovery without automatic abort', async () => {
  let processing = true;
  let sendCalls = 0;
  let abortCalls = 0;
  let closeCalls = 0;
  const session = {
    agentId: 'agent-busy-recovery',
    conversationId: 'conversation-busy-recovery',
    async getDeviceStatus() {
      return {
        isProcessing: processing,
        raw: { active_run_ids: processing ? ['letta-run-existing'] : [] },
      };
    },
    async send() { sendCalls += 1; },
    async sendCommand(command) {
      assert.equal(command.type, 'abort_message');
      abortCalls += 1;
      processing = false;
      return { success: true, aborted: true };
    },
    close() { closeCalls += 1; },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-busy-recovery', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-busy-recovery', {
    agentId: 'agent-busy-recovery',
    conversationId: 'conversation-busy-recovery',
  });

  await assert.rejects(
    runtime.generateResponse('resident-busy-recovery', 'Do not dispatch over existing work', 'user', {
      requestId: 'house-turn-blocked',
    }),
    error => error.houseRuntimeBusyRecovery === true && /already processing work/i.test(error.message),
  );

  assert.equal(sendCalls, 0);
  assert.equal(abortCalls, 0, 'busy detection must never cancel automatically');
  assert.equal(closeCalls, 0, 'the recovery session must remain open');
  assert.equal(runtime.runtimeRecoverySessions.has('resident-busy-recovery'), true);
  assert.equal(runtime.activeTurnSessions.has('resident-busy-recovery'), false);

  const state = await runtime.getResidentRuntimeRecovery('resident-busy-recovery');
  assert.deepEqual(state, {
    available: true,
    status: 'busy',
    observedAt: runtime.runtimeRecoverySessions.get('resident-busy-recovery').observedAt,
  });

  const recovered = await runtime.cancelResidentRuntimeRecovery('resident-busy-recovery');
  assert.equal(recovered.cancelled, true);
  assert.equal(abortCalls, 1);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-busy-recovery'), false);
  assert.equal(closeCalls, 1);
});

test('a Letta busy race during send retains an explicit recovery handle', async () => {
  let statusCalls = 0;
  let sendCalls = 0;
  let abortCalls = 0;
  let closeCalls = 0;
  let processing = true;
  const session = {
    agentId: 'agent-send-race',
    conversationId: 'conversation-send-race',
    async getDeviceStatus() {
      statusCalls += 1;
      // The preflight sees idle; another client starts work before send().
      if (statusCalls === 1) {
        return { isProcessing: false, raw: { active_run_ids: [] } };
      }
      return {
        isProcessing: processing,
        raw: { active_run_ids: processing ? ['raced-run'] : [] },
      };
    },
    async send() {
      sendCalls += 1;
      throw new Error('Letta conversation conversation-send-race is already processing');
    },
    async sendCommand(command) {
      assert.equal(command.type, 'abort_message');
      abortCalls += 1;
      processing = false;
      return { success: true, aborted: true };
    },
    close() { closeCalls += 1; },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-send-race', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-send-race', {
    agentId: 'agent-send-race',
    conversationId: 'conversation-send-race',
  });

  await assert.rejects(
    runtime.generateResponse('resident-send-race', 'Race the preflight', 'user', {
      requestId: 'house-turn-send-race',
    }),
    error => /already processing/i.test(error.message) &&
      error.houseRuntimeOutcomeUncertain !== true,
  );

  assert.equal(sendCalls, 1);
  assert.equal(abortCalls, 0, 'busy race detection must not cancel automatically');
  assert.equal(closeCalls, 0, 'the recovery session must remain open');
  assert.equal(runtime.runtimeRecoverySessions.has('resident-send-race'), true);
  assert.equal(runtime.activeTurnSessions.has('resident-send-race'), false);

  const state = await runtime.getResidentRuntimeRecovery('resident-send-race');
  assert.equal(state.available, true);
  assert.equal(state.status, 'busy');

  const recovered = await runtime.cancelResidentRuntimeRecovery('resident-send-race');
  assert.deepEqual(recovered, { cancelled: true, status: 'recovered' });
  assert.equal(abortCalls, 1, 'only the explicit owner recovery action may abort');
  assert.equal(runtime.runtimeRecoverySessions.has('resident-send-race'), false);
  assert.equal(closeCalls, 1);
});

test('runtime recovery refuses cancellation when the active run identity changed', async () => {
  let abortCalls = 0;
  const session = {
    async getDeviceStatus() {
      return { isProcessing: true, raw: { active_run_ids: ['different-run'] } };
    },
    async sendCommand() { abortCalls += 1; return { success: true, aborted: true }; },
    async close() {},
  };
  const runtime = new LettaRuntime();
  const handle = new LettaExecutionHandle(session);
  runtime.runtimeRecoverySessions.set('resident-run-changed', {
    session: handle,
    conversationId: 'conversation-run-changed',
    activeRunIds: ['original-run'],
    observedAt: new Date().toISOString(),
    status: 'busy',
  });

  const result = await runtime.cancelResidentRuntimeRecovery('resident-run-changed');
  assert.equal(result.cancelled, false);
  assert.match(result.reason, /no longer matches/i);
  assert.equal(abortCalls, 0);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-run-changed'), true);
});


test('concurrent owner recovery requests share one backend abort', async () => {
  let abortCalls = 0;
  let processing = true;
  let releaseAbort;
  const abortGate = new Promise(resolve => { releaseAbort = resolve; });
  const session = {
    agentId: 'agent-recovery-single-flight',
    conversationId: 'conversation-recovery-single-flight',
    async getDeviceStatus() {
      return { isProcessing: processing, raw: { active_run_ids: ['single-flight-run'] } };
    },
    async sendCommand(command) {
      assert.equal(command.type, 'abort_message');
      abortCalls += 1;
      await abortGate;
      processing = false;
      return { success: true, aborted: true };
    },
    async close() {},
  };
  const runtime = new LettaRuntime();
  const handle = new LettaExecutionHandle(session);
  runtime.runtimeRecoverySessions.set('resident-recovery-single-flight', {
    session: handle,
    conversationId: 'conversation-recovery-single-flight',
    activeRunIds: ['single-flight-run'],
    observedAt: new Date().toISOString(),
    status: 'busy',
  });

  const first = runtime.cancelResidentRuntimeRecovery('resident-recovery-single-flight');
  const second = runtime.cancelResidentRuntimeRecovery('resident-recovery-single-flight');
  assert.equal(runtime.runtimeRecoveryCancellationPromises.has('resident-recovery-single-flight'), true);
  releaseAbort();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, { cancelled: true, status: 'recovered' });
  assert.deepEqual(secondResult, firstResult);
  assert.equal(abortCalls, 1);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-recovery-single-flight'), false);
  assert.equal(runtime.runtimeRecoveryCancellationPromises.has('resident-recovery-single-flight'), false);
});

test('shutdown preflight preserves owner recovery access while a pre-existing run remains active', async () => {
  let processing = true;
  let abortCalls = 0;
  let closeCalls = 0;
  const session = {
    async getDeviceStatus() {
      return { isProcessing: processing, raw: { active_run_ids: ['shutdown-preflight-run'] } };
    },
    async sendCommand() { abortCalls += 1; return { success: true, aborted: true }; },
    close() { closeCalls += 1; },
  };
  const runtime = new LettaRuntime();
  const handle = new LettaExecutionHandle(session);
  runtime.runtimeRecoverySessions.set('resident-shutdown-preflight', {
    session: handle,
    conversationId: 'conversation-shutdown-preflight',
    activeRunIds: ['shutdown-preflight-run'],
    observedAt: new Date().toISOString(),
    status: 'busy',
  });

  await assert.rejects(
    runtime.assertShutdownReady(),
    /shutdown blocked.*unresolved runtime recovery state/i,
  );
  assert.equal(abortCalls, 0, 'shutdown preflight must not cancel the existing run');
  assert.equal(closeCalls, 0, 'shutdown preflight must retain the recovery session');

  processing = false;
  assert.equal(await runtime.assertShutdownReady(), true);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-shutdown-preflight'), false);
  assert.equal(closeCalls, 1, 'an already-idle recovery session can be safely released');
});

test('SDK abort without an App Server acknowledgement is not treated as confirmed cancellation', async () => {
  let sdkAbortCalls = 0;
  const runtime = new LettaRuntime();
  const session = {
    async abort() { sdkAbortCalls += 1; },
    async close() {},
  };
  runtime.activeTurnSessions.set('resident-unconfirmed-abort', session);
  runtime.activeTurnRequestIds.set('resident-unconfirmed-abort', 'house-turn-unconfirmed-abort');

  const result = await runtime.cancelResidentTurn(
    'resident-unconfirmed-abort',
    'house-turn-unconfirmed-abort',
  );
  assert.equal(result.cancelled, false);
  assert.match(result.reason, /did not confirm backend cancellation/i);
  assert.equal(sdkAbortCalls, 0, 'void-returning SDK abort must not be mistaken for backend confirmation');
  assert.equal(runtime.cancelledTurns.has('resident-unconfirmed-abort'), false);
});

test('a pre-existing run that finishes naturally is released and the next House turn can proceed', async () => {
  let processing = true;
  let sendCalls = 0;
  let closeCalls = 0;
  const recoverySession = {
    async getDeviceStatus() {
      return { isProcessing: processing, raw: { active_run_ids: processing ? ['natural-finish-run'] : [] } };
    },
    async send() { sendCalls += 1; },
    close() { closeCalls += 1; },
  };
  const nextTurnSession = {
    async getDeviceStatus() { return { isProcessing: false, raw: { active_run_ids: [] } }; },
    async send() { sendCalls += 1; },
    close() { closeCalls += 1; },
    async *stream() {
      yield { type: 'assistant', content: 'I have finished.' };
      yield { type: 'result', success: true };
    },
  };
  let resumeCalls = 0;
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-natural-finish', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession() {
      resumeCalls += 1;
      return resumeCalls === 1 ? recoverySession : nextTurnSession;
    },
  };
  runtime.activeSessions.set('resident-natural-finish', {
    agentId: 'agent-natural-finish',
    conversationId: 'conversation-natural-finish',
  });

  await assert.rejects(
    runtime.generateResponse('resident-natural-finish', 'First attempt', 'user', {
      requestId: 'house-turn-before-natural-finish',
    }),
    error => error.houseRuntimeBusyRecovery === true,
  );
  assert.equal(sendCalls, 0);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-natural-finish'), true);

  const observedAt = runtime.runtimeRecoverySessions.get('resident-natural-finish').observedAt;
  processing = false;
  const recovered = await runtime.getResidentRuntimeRecovery('resident-natural-finish');
  assert.deepEqual(recovered, {
    available: false,
    status: 'recovered',
    observedAt,
  });
  assert.equal(runtime.runtimeRecoverySessions.has('resident-natural-finish'), false);
  assert.equal(closeCalls, 1);

  const result = await runtime.generateResponse(
    'resident-natural-finish',
    'Second attempt',
    'user',
    { requestId: 'house-turn-after-natural-finish' },
  );
  assert.equal(result.content, 'I have finished.');
  assert.equal(sendCalls, 1);
  assert.equal(runtime.runtimeRecoverySessions.has('resident-natural-finish'), false);
  assert.equal(closeCalls, 2);
});

test('recovery ownership is retained when synchronous session cleanup fails', async () => {
  const session = {
    async getDeviceStatus() { return { isProcessing: false, raw: { active_run_ids: [] } }; },
    close() { throw new Error('session close failed'); },
  };
  const runtime = new LettaRuntime();
  const handle = new LettaExecutionHandle(session);
  runtime.runtimeRecoverySessions.set('resident-close-failure', {
    session: handle,
    conversationId: 'conversation-close-failure',
    activeRunIds: ['finished-run'],
    observedAt: new Date().toISOString(),
    status: 'busy',
  });

  const result = await runtime.getResidentRuntimeRecovery('resident-close-failure');
  assert.equal(result.available, true);
  assert.equal(result.status, 'unknown');
  assert.equal(runtime.runtimeRecoverySessions.get('resident-close-failure').session, handle);
});


test('a turn can be cancelled after acquiring a slot but before session.send dispatches it', async () => {
  let statusStarted;
  const statusIsStarted = new Promise(resolve => { statusStarted = resolve; });
  let finishStatus;
  const statusGate = new Promise(resolve => { finishStatus = resolve; });
  let sendCalls = 0;
  let abortCalls = 0;
  let closeCalls = 0;
  const session = {
    async getDeviceStatus() {
      statusStarted();
      await statusGate;
      return { isProcessing: false };
    },
    async send() { sendCalls += 1; },
    async sendCommand() { abortCalls += 1; return { success: true, aborted: true }; },
    async close() { closeCalls += 1; },
    async *stream() {
      yield { type: 'assistant', content: 'This must not be reached' };
      yield { type: 'result', success: true };
    },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: () => ({ id: 'resident-pre-dispatch', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-pre-dispatch', {
    agentId: 'agent-pre-dispatch',
    conversationId: 'conversation-pre-dispatch',
  });

  const turn = runtime.generateResponse('resident-pre-dispatch', 'Wait for status', 'user', {
    requestId: 'house-turn-pre-dispatch',
  }).then(value => ({ value }), error => ({ error }));
  await statusIsStarted;

  const cancellation = await runtime.cancelResidentTurn('resident-pre-dispatch', 'house-turn-pre-dispatch');
  assert.deepEqual(cancellation, {
    cancelled: true,
    requestId: 'house-turn-pre-dispatch',
    dispatched: false,
  });

  finishStatus();
  const outcome = await turn;
  assert.equal(outcome.error?.houseRuntimeCancelled, true);
  assert.equal(sendCalls, 0, 'pre-dispatch cancellation must not call session.send()');
  assert.equal(abortCalls, 0, 'pre-dispatch cancellation must not send abort_message');
  assert.equal(closeCalls, 1);
  assert.equal(runtime.inferenceScheduler.getStats().active, 0);
  assert.equal(runtime.pendingTurnRequests.has('resident-pre-dispatch'), false);
});


test('shutdown cancels a session still in preflight without aborting the conversation', async () => {
  let statusStarted;
  const statusIsStarted = new Promise(resolve => { statusStarted = resolve; });
  let finishStatus;
  const statusGate = new Promise(resolve => { finishStatus = resolve; });
  let sendCalls = 0;
  let abortCalls = 0;
  let sessionCloseCalls = 0;
  let clientCloseCalls = 0;
  const session = {
    agentId: 'agent-shutdown-preflight-turn',
    conversationId: 'conversation-shutdown-preflight-turn',
    async getDeviceStatus() {
      statusStarted();
      await statusGate;
      return { isProcessing: false };
    },
    async send() { sendCalls += 1; },
    async sendCommand() { abortCalls += 1; return { success: true, aborted: true }; },
    async close() { sessionCloseCalls += 1; },
    async *stream() {
      yield { type: 'assistant', content: 'Must not run' };
      yield { type: 'result', success: true };
    },
  };
  const runtime = new LettaRuntime({
    storage: { getResident: id => ({ id, status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession: () => session,
    async close() { clientCloseCalls += 1; },
  };
  runtime.activeSessions.set('resident-shutdown-preflight-turn', {
    agentId: session.agentId,
    conversationId: session.conversationId,
  });

  const turn = runtime.generateResponse(
    'resident-shutdown-preflight-turn',
    'Wait for preflight',
    'user',
    { requestId: 'house-shutdown-preflight-turn' },
  ).then(value => ({ value }), error => ({ error }));
  await statusIsStarted;

  const shutdown = runtime.stop();
  while (!runtime.shutdownInProgress) {
    await new Promise(resolve => setImmediate(resolve));
  }
  finishStatus();

  const [turnOutcome] = await Promise.all([turn, shutdown.then(
    value => ({ value }),
    error => ({ error }),
  )]);
  assert.equal(turnOutcome.error?.houseRuntimeCancelled, true);
  assert.equal(sendCalls, 0, 'shutdown must prevent an undispatched turn from reaching send()');
  assert.equal(abortCalls, 0, 'shutdown must not abort a conversation before this turn dispatches');
  assert.equal(sessionCloseCalls, 1);
  assert.equal(clientCloseCalls, 1);
  assert.equal(runtime.pendingTurnRequests.size, 0);
  assert.equal(runtime.inferenceScheduler.getStats().active, 0);
  assert.equal(runtime.inferenceScheduler.getStats().closed, true);
  assert.equal(runtime.isInitialized, false);
});


test('a turn queued behind another turn for the same resident can be cancelled without dispatch', async () => {
  let streamStarted;
  const started = new Promise(resolve => { streamStarted = resolve; });
  let finishFirst;
  const firstGate = new Promise(resolve => { finishFirst = resolve; });
  let sendCalls = 0;
  let sessionCount = 0;
  const runtime = new LettaRuntime({
    storage: { getResident: id => ({ id, status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession() {
      sessionCount += 1;
      const isFirst = sessionCount === 1;
      return {
        async send() { sendCalls += 1; },
        async close() {},
        async *stream() {
          if (isFirst) {
            streamStarted();
            await firstGate;
          }
          yield { type: 'assistant', content: isFirst ? 'First response' : 'SHOULD NOT RUN' };
          yield { type: 'result', success: true };
        },
      };
    },
  };
  runtime.activeSessions.set('resident-queue-cancel', {
    agentId: 'agent-queue-cancel', conversationId: 'conversation-queue-cancel',
  });

  const first = runtime.generateResponse('resident-queue-cancel', 'First', 'user', {
    requestId: 'house-turn-first-queued-test',
  });
  await started;
  const second = runtime.generateResponse('resident-queue-cancel', 'Second', 'user', {
    requestId: 'house-turn-second-queued-test',
  }).then(value => ({ value }), error => ({ error }));

  const cancellation = await runtime.cancelResidentTurn('resident-queue-cancel', 'house-turn-second-queued-test');
  assert.deepEqual(cancellation, {
    cancelled: true, requestId: 'house-turn-second-queued-test', dispatched: false,
  });
  finishFirst();
  assert.equal((await first).content, 'First response');
  const secondOutcome = await second;
  assert.equal(secondOutcome.error?.houseRuntimeCancelled, true);
  assert.equal(sendCalls, 1, 'the cancelled queued turn must never reach session.send()');
  assert.equal(runtime.pendingTurnRequests.has('resident-queue-cancel'), false);
  assert.equal(runtime.inferenceScheduler.getStats().active, 0);
});

test('a resident turn queued for the global inference slot can be cancelled without blocking the next resident', async () => {
  let firstStarted;
  const firstIsStarted = new Promise(resolve => { firstStarted = resolve; });
  let finishFirst;
  const firstGate = new Promise(resolve => { finishFirst = resolve; });
  const sendCalls = [];
  const runtime = new LettaRuntime({
    storage: { getResident: id => ({ id, status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession(conversationId) {
      const residentId = conversationId.replace('conversation-', '');
      return {
        async getDeviceStatus() { return { isProcessing: false }; },
        async send() { sendCalls.push(residentId); },
        async close() {},
        async *stream() {
          if (residentId === 'resident-a') {
            firstStarted();
            await firstGate;
          }
          yield { type: 'assistant', content: residentId };
          yield { type: 'result', success: true };
        },
      };
    },
  };
  for (const id of ['resident-a', 'resident-b', 'resident-c']) {
    runtime.activeSessions.set(id, {
      agentId: `agent-${id}`,
      conversationId: `conversation-${id}`,
    });
  }

  const first = runtime.generateResponse('resident-a', 'First', 'user', { requestId: 'turn-a' });
  await firstIsStarted;
  const second = runtime.generateResponse('resident-b', 'Second', 'user', { requestId: 'turn-b' })
    .then(value => ({ value }), error => ({ error }));
  const third = runtime.generateResponse('resident-c', 'Third', 'user', { requestId: 'turn-c' });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sendCalls, ['resident-a']);
  assert.deepEqual(runtime.inferenceScheduler.getStats(), {
    maxConcurrent: 1, active: 1, queued: 2, closed: false,
  });

  const cancellation = await runtime.cancelResidentTurn('resident-b', 'turn-b');
  assert.deepEqual(cancellation, { cancelled: true, requestId: 'turn-b', dispatched: false });
  const secondOutcome = await second;
  assert.equal(secondOutcome.error?.houseRuntimeCancelled, true);
  assert.equal(sendCalls.includes('resident-b'), false);

  finishFirst();
  assert.equal((await first).content, 'resident-a');
  assert.equal((await third).content, 'resident-c');
  assert.deepEqual(sendCalls, ['resident-a', 'resident-c']);
  assert.equal(runtime.inferenceScheduler.getStats().active, 0);
  assert.equal(runtime.inferenceScheduler.getStats().queued, 0);
});


test('the House inference scheduler admits only one resident turn at a time by default', async () => {
  let firstStreamStarted;
  const firstStarted = new Promise(resolve => { firstStreamStarted = resolve; });
  let finishFirst;
  const firstGate = new Promise(resolve => { finishFirst = resolve; });
  const sendCalls = [];
  const runtime = new LettaRuntime({
    storage: { getResident: id => ({ id, status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = {
    resumeSession(conversationId) {
      const residentId = conversationId === 'conversation-resident-scheduler-a' ? 'resident-scheduler-a' : 'resident-scheduler-b';
      return {
        async send() { sendCalls.push(residentId); },
        async close() {},
        async *stream() {
          if (residentId === 'resident-scheduler-a') {
            firstStreamStarted();
            await firstGate;
          }
          yield { type: 'assistant', content: residentId };
          yield { type: 'result', success: true };
        },
      };
    },
  };
  for (const id of ['resident-scheduler-a', 'resident-scheduler-b']) {
    runtime.activeSessions.set(id, {
      agentId: `agent-${id}`, conversationId: `conversation-${id}`,
    });
  }

  const first = runtime.generateResponse('resident-scheduler-a', 'First', 'user', {
    requestId: 'house-scheduler-a',
  });
  await firstStarted;
  const second = runtime.generateResponse('resident-scheduler-b', 'Second', 'user', {
    requestId: 'house-scheduler-b',
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(sendCalls, ['resident-scheduler-a']);
  assert.deepEqual(runtime.inferenceScheduler.getStats(), {
    maxConcurrent: 1, active: 1, queued: 1, closed: false,
  });

  finishFirst();
  assert.equal((await first).content, 'resident-scheduler-a');
  assert.equal((await second).content, 'resident-scheduler-b');
  assert.deepEqual(sendCalls, ['resident-scheduler-a', 'resident-scheduler-b']);
  assert.equal(runtime.inferenceScheduler.getStats().active, 0);
});


test('House-admitted turns do not enter the adapter pending-request registry', async () => {
  let streamStarted;
  const streamIsStarted = new Promise(resolve => { streamStarted = resolve; });
  let releaseStream;
  const streamGate = new Promise(resolve => { releaseStream = resolve; });
  let abortCalls = 0;
  const session = {
    agentId: 'agent-house-owned-turn',
    conversationId: 'conversation-house-owned-turn',
    async send() {},
    async sendCommand(command) {
      assert.equal(command.type, 'abort_message');
      abortCalls += 1;
      return { success: true, aborted: true };
    },
    async close() {},
    async *stream() {
      streamStarted();
      await streamGate;
      yield { type: 'error', message: 'SDK session aborted' };
    },
  };
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const runtime = new LettaRuntime({
    inferenceScheduler: scheduler,
    storage: { getResident: () => ({ id: 'resident-house-owned-turn', status: 'active' }) },
  });
  runtime.isInitialized = true;
  runtime.client = { resumeSession: () => session };
  runtime.activeSessions.set('resident-house-owned-turn', {
    agentId: 'agent-house-owned-turn',
    conversationId: 'conversation-house-owned-turn',
  });

  const turn = coordinator.runTurn(
    { turnId: 'house-owned-turn-001', residentId: 'resident-house-owned-turn' },
    executionContext => runtime.generateResponse(
      'resident-house-owned-turn',
      'A House-coordinated turn',
      'user',
      {
        requestId: executionContext.turnId,
        houseAdmission: true,
        executionContext,
      },
    ),
  ).then(value => ({ value }), error => ({ error }));

  await streamIsStarted;
  assert.equal(
    runtime.pendingTurnRequests.has('resident-house-owned-turn'),
    false,
    'House owns pending/admission state; the adapter tracks only the active provider session',
  );
  assert.equal(runtime.activeTurnRequestIds.get('resident-house-owned-turn'), 'house-owned-turn-001');

  const cancellation = await runtime.cancelResidentTurn(
    'resident-house-owned-turn',
    'house-owned-turn-001',
    'House server shutdown',
  );
  assert.equal(cancellation.cancelled, true);
  assert.equal(abortCalls, 1);

  releaseStream();
  const outcome = await turn;
  assert.ok(outcome.error);
  assert.equal(outcome.error.houseRuntimeCancelled, true);
  assert.equal(outcome.error.houseRuntimeCancellationReason, 'House server shutdown');
  assert.equal(runtime.activeTurnSessions.has('resident-house-owned-turn'), false);
  assert.equal(runtime.activeTurnRequestIds.has('resident-house-owned-turn'), false);
  assert.equal(runtime.pendingTurnRequests.has('resident-house-owned-turn'), false);
  assert.deepEqual(scheduler.getStats(), { closed: false, active: 0, queued: 0, maxConcurrent: 1 });
  scheduler.close();
});
