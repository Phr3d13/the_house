import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';

test('runtime cancellation is scoped to the active House turn ID', async () => {
  let streamStarted;
  const streamIsStarted = new Promise(resolve => { streamStarted = resolve; });
  let releaseStream;
  const streamGate = new Promise(resolve => { releaseStream = resolve; });
  let abortCalls = 0;
  const session = {
    async send() {},
    async abort() { abortCalls += 1; },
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

  const cancellation = await runtime.cancelResidentTurn('resident-cancel-test', 'house-turn-cancel-001');
  assert.equal(cancellation.cancelled, true);
  assert.equal(abortCalls, 1);

  releaseStream();
  const outcome = await turn;
  assert.ok(outcome.error);
  assert.match(outcome.error.message, /cancelled by owner/i);
  assert.equal(outcome.error.houseRuntimeCancelled, true);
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
  assert.equal(runtime.activeTurnSessions.get('resident-close-test'), session);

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
