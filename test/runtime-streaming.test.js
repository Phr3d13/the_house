import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';
import { LettaExecutionHandle } from '../src/runtime/letta-execution-handle.js';

function createRuntimeWithSession(sessionFactory) {
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.storage = {
    getResident: (id) => ({ id, status: 'active' }),
    isResidentCapabilityEnabled: () => true,
  };
  runtime.activeSessions.set('resident-house-1', {
    residentId: 'resident-house-1',
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
  });
  runtime.client = {
    resumeSession(conversationId, options) {
      assert.equal(conversationId, 'conv-test');
      runtime.lastSessionOptions = options;
      return sessionFactory();
    },
  };
  return runtime;
}

test('resident session approval callback allows enabled House tools and denies revoked or unknown tools', async () => {
  let capturedOptions;
  const enabled = new Set(['house_datetime']);
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield { type: 'result', success: true, result: 'done' };
    },
    close() {},
  }));
  runtime.storage.isResidentCapabilityEnabled = (residentId, capability) =>
    residentId === 'resident-house-1' && enabled.has(capability);
  runtime.toolExecutor = {
    getSDKTools: () => [{ name: 'house_datetime', execute: async () => 'date' }],
  };
  const originalResume = runtime.client.resumeSession;
  runtime.client.resumeSession = (conversationId, options) => {
    capturedOptions = options;
    return originalResume(conversationId, options);
  };

  await runtime.generateResponse('resident-house-1', 'What time is it?');
  assert.deepEqual(await capturedOptions.canUseTool('house_datetime', {}), { behavior: 'allow' });

  enabled.delete('house_datetime');
  const revoked = await capturedOptions.canUseTool('house_datetime', {});
  assert.equal(revoked.behavior, 'deny');
  assert.match(revoked.message, /has not enabled/);

  const unknown = await capturedOptions.canUseTool('Bash', { command: 'id' });
  assert.equal(unknown.behavior, 'deny');
  assert.match(unknown.message, /not registered/);
});

test('resident session approval callback fails closed when House capability storage is unavailable', async () => {
  let capturedOptions;
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() { yield { type: 'result', success: true, result: 'done' }; },
    close() {},
  }));
  runtime.storage.isResidentCapabilityEnabled = undefined;
  runtime.toolExecutor = { getSDKTools: () => [{ name: 'house_datetime' }] };
  const originalResume = runtime.client.resumeSession;
  runtime.client.resumeSession = (conversationId, options) => {
    capturedOptions = options;
    return originalResume(conversationId, options);
  };

  await runtime.generateResponse('resident-house-1', 'What time is it?');
  const decision = await capturedOptions.canUseTool('house_datetime', {});
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /controls are unavailable/);
});

test('resident turn refuses to dispatch when Letta reports an already-processing conversation', async () => {
  let sendCalls = 0;
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    async getDeviceStatus() {
      return {
        isOnline: true,
        isProcessing: true,
        raw: { active_run_ids: ['local-run-1'] },
      };
    },
    async send() {
      sendCalls += 1;
    },
    async *stream() {},
    close() {
      closed = true;
    },
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Do not overlap this turn'),
    /already processing.*local-run-1.*House did not dispatch turn/i,
  );
  assert.equal(sendCalls, 0, 'House must not dispatch while Letta reports an active run');
  assert.equal(closed, false, 'the recovery session must remain open for an explicit owner action');
  assert.equal(runtime.runtimeRecoverySessions.get('resident-house-1')?.activeRunIds[0], 'local-run-1');
  assert.equal(runtime.activeTurnSessions.has('resident-house-1'), false);
  assert.equal(runtime.activeTurnRequestIds.has('resident-house-1'), false);
  assert.equal(runtime.turnQueues.has('resident-house-1'), false);
});

test('resident resume restores the exact House-persisted Letta conversation', async () => {
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.runtimeId = 'runtime-resume-test';
  let listed = false;
  let retrievedConversationId = null;
  runtime.client = {
    conversations: {
      async retrieve(conversationId) {
        retrievedConversationId = conversationId;
        return { id: conversationId, agent_id: 'agent-resume-test' };
      },
      async list() {
        listed = true;
        return [{ id: 'different-first-conversation' }];
      },
    },
  };

  const resumed = await runtime.resumeResident(
    'resident-resume-test',
    'agent-resume-test',
    'house-owned-conversation',
  );

  assert.equal(retrievedConversationId, 'house-owned-conversation');
  assert.equal(listed, false, 'resume must not select an arbitrary first conversation');
  assert.equal(resumed.conversationId, 'house-owned-conversation');
  assert.equal(
    runtime.activeSessions.get('resident-resume-test').conversationId,
    'house-owned-conversation',
  );
});

test('resident resume rejects a persisted conversation belonging to another agent', async () => {
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.client = {
    conversations: {
      async retrieve(conversationId) {
        return { id: conversationId, agent_id: 'different-agent' };
      },
    },
  };

  await assert.rejects(
    runtime.resumeResident('resident-resume-test', 'agent-resume-test', 'wrong-conversation'),
    /belongs to agent different-agent, not agent-resume-test/,
  );
  assert.equal(runtime.activeSessions.has('resident-resume-test'), false);
});

test('resident turn collects streamed assistant text and closes its SDK session', async () => {
  let sentMessage;
  let sentOptions;
  let closed = false;

  const runtime = createRuntimeWithSession(() => ({
    async send(message, options) {
      sentMessage = message;
      sentOptions = options;
    },
    async *stream() {
      yield { type: 'reasoning', content: 'thinking' };
      yield { type: 'assistant', content: 'Hello ', uuid: 'runtime-msg-1', runId: 'local-run-test-1' };
      yield { type: 'assistant', content: 'from Jarvis.', uuid: 'runtime-msg-2' };
      yield { type: 'result', success: true, result: 'Hello from Jarvis.', durationMs: 12 };
    },
    close() { closed = true; },
  }));

  runtime.toolExecutor = { getSDKTools: (residentId) => [{ name: `tool-for-${residentId}` }] };

  const reply = await runtime.generateResponse(
    'resident-house-1',
    'Hello Jarvis',
    'user',
    { requestId: 'house-message-1' },
  );

  assert.equal(sentMessage, 'Hello Jarvis');
  assert.deepEqual(runtime.lastSessionOptions.tools, [{ name: 'tool-for-resident-house-1' }]);
  assert.equal(runtime.lastSessionOptions.permissionMode, 'standard');
  assert.equal(typeof runtime.lastSessionOptions.canUseTool, 'function');
  assert.deepEqual(sentOptions, { otid: 'house-message-1' });
  assert.equal(reply.content, 'Hello from Jarvis.');
  assert.deepEqual(reply.runtimeMessageIds, ['runtime-msg-1', 'runtime-msg-2']);
  assert.deepEqual(reply.runtimeRunIds, ['local-run-test-1']);
  assert.equal(reply.residentId, 'resident-house-1');
  assert.equal(closed, true);
});

test('resident turn recovers from approval_conflict and consumes the resumed stream', async () => {
  let streamCalls = 0;
  let abortCalls = 0;
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async abort() { abortCalls += 1; },
    async *stream() {
      streamCalls += 1;
      if (streamCalls === 1) {
        yield {
          type: 'result',
          success: false,
          errorCode: 'approval_conflict',
          error: 'approval_conflict',
          runIds: ['local-run-awaiting-approval'],
        };
        return;
      }
      yield {
        type: 'tool_result',
        toolCallId: 'approved-tool-call',
        content: 'Approval granted; tool completed.',
        runId: 'local-run-awaiting-approval',
      };
      yield {
        type: 'assistant',
        content: 'The approved action is complete.',
        uuid: 'runtime-msg-after-approval',
        runId: 'local-run-awaiting-approval',
      };
      yield {
        type: 'loop_status',
        status: 'WAITING_ON_INPUT',
        activeRunIds: [],
      };
    },
    close() { closed = true; },
  }));

  const reply = await runtime.generateResponse(
    'resident-house-1',
    'Please perform the approved action',
    'user',
    { requestId: 'house-approval-recovery-1' },
  );

  assert.equal(streamCalls, 2, 'House must resume consuming the SDK stream after approval_conflict');
  assert.equal(reply.content, 'The approved action is complete.');
  assert.deepEqual(reply.runtimeMessageIds, ['runtime-msg-after-approval']);
  assert.deepEqual(reply.runtimeRunIds, ['local-run-awaiting-approval']);
  assert.equal(abortCalls, 0, 'a recoverable approval conflict must not trigger cancellation');
  assert.equal(closed, true);
  assert.equal(runtime.turnQueues.has('resident-house-1'), false);
});

test('resident turn propagates genuine failures after approval recovery', async () => {
  let streamCalls = 0;
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      streamCalls += 1;
      if (streamCalls === 1) {
        yield { type: 'result', success: false, errorCode: 'approval_conflict', error: 'approval_conflict' };
        return;
      }
      yield {
        type: 'result',
        success: false,
        errorCode: 'llm_api_error',
        errorDetail: 'Ollama failed after approval',
      };
    },
    close() {},
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Run the approved action'),
    /Ollama failed after approval/,
  );
  assert.equal(streamCalls, 2);
});

test('resident turn aborts its correlated Letta run when the stream fails before a terminal result', async () => {
  let abortCalls = 0;
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    async send() {},
    async sendCommand() {
      abortCalls += 1;
      return { type: 'abort_message_response', success: true, aborted: true };
    },
    async *stream() {
      yield { type: 'reasoning', content: 'working', runId: 'local-run-owned-by-turn' };
      throw new Error('stream transport dropped');
    },
    close() {
      closed = true;
    },
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Continue the task'),
    /stream transport dropped/,
  );
  assert.equal(abortCalls, 1, 'the correlated run should be cancelled before the queue is released');
  assert.equal(closed, true);
  assert.equal(runtime.turnQueues.has('resident-house-1'), false);
});


test('resident turn captures active run IDs from loop status before stream failure', async () => {
  let abortCalls = 0;
  const runtime = createRuntimeWithSession(() => ({
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    async send() {},
    async sendCommand() {
      abortCalls += 1;
      return { type: 'abort_message_response', success: true, aborted: true };
    },
    async *stream() {
      yield {
        type: 'loop_status',
        status: 'RUNNING',
        activeRunIds: ['local-run-from-loop-status'],
      };
      throw new Error('stream transport dropped after loop status');
    },
    close() {},
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Continue after status event'),
    /stream transport dropped after loop status/,
  );
  assert.equal(
    abortCalls,
    1,
    'House should attempt to cancel the run whose ID arrived in the SDK loop-status event',
  );
});


test('resident turn verifies the app-server abort response before treating cancellation as confirmed', async () => {
  let abortCommand;
  const runtime = createRuntimeWithSession(() => ({
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    async send() {},
    async sendCommand(command, options) {
      abortCommand = { command, options };
      return {
        type: 'abort_message_response',
        success: true,
        aborted: true,
      };
    },
    async *stream() {
      yield {
        type: 'loop_status',
        status: 'RUNNING',
        activeRunIds: ['local-run-verified'],
      };
      throw new Error('stream transport dropped');
    },
    close() {},
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Continue after a run starts'),
    /stream transport dropped/,
  );
  assert.deepEqual(abortCommand, {
    command: {
      type: 'abort_message',
      runtime: {
        agent_id: 'agent-local-test',
        conversation_id: 'conv-test',
      },
    },
    options: {
      responseType: 'abort_message_response',
      timeoutMs: 5000,
    },
  });
});


test('owner cancellation is not reported as successful when the app-server declines to abort', async () => {
  const runtime = new LettaRuntime();
  let abortCommandCount = 0;
  const session = {
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    async sendCommand() {
      abortCommandCount += 1;
      return {
        type: 'abort_message_response',
        success: true,
        aborted: false,
      };
    },
  };
  runtime.activeTurnSessions.set('resident-house-1', new LettaExecutionHandle(session));
  runtime.activeTurnRequestIds.set('resident-house-1', 'house-turn-1');

  const result = await runtime.cancelResidentTurn('resident-house-1', 'house-turn-1');

  assert.equal(abortCommandCount, 1);
  assert.deepEqual(result, {
    cancelled: false,
    reason: 'Runtime did not confirm backend cancellation within 5000ms',
  });
  assert.equal(runtime.cancelledTurns.has('resident-house-1'), false);
});

test('resident turn does not abort an unrelated run reported by a busy-conflict error', async () => {
  let abortCalls = 0;
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async abort() {
      abortCalls += 1;
    },
    async *stream() {
      yield {
        type: 'error',
        message: 'Conversation conv-test already has an active run (local-run-1)',
        runId: 'local-run-1',
      };
    },
    close() {},
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Do not cancel the blocker'),
    /already has an active run/,
  );
  assert.equal(abortCalls, 0, 'a busy blocker may belong to an earlier or external turn');
});

test('resident turn surfaces unsuccessful runtime terminal results', async () => {
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield { type: 'result', success: false, error: 'llm_api_error', errorDetail: 'Ollama returned an error', durationMs: 8 };
    },
    close() { closed = true; },
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Test'),
    /Ollama returned an error/,
  );
  assert.equal(closed, true);
});

test('bounded resident turn aborts its session and releases the resident queue on timeout', async () => {
  let releaseSend;
  let aborted = false;
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    send() {
      return new Promise(resolve => { releaseSend = resolve; });
    },
    async *stream() {},
    async abort() {
      aborted = true;
      releaseSend?.();
    },
    close() { closed = true; },
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'This should time out', 'user', { timeout: 1 }),
    /exceeded its 1000ms timeout/,
  );
  assert.equal(aborted, true);
  assert.equal(closed, true);
  assert.equal(runtime.turnQueues.has('resident-house-1'), false);
});


test('resident timeout releases the queue even when the SDK send never settles', async () => {
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    send() {
      return new Promise(() => {});
    },
    async sendCommand() {
      return { type: 'abort_message_response', success: true, aborted: false };
    },
    async *stream() {},
    close() { closed = true; },
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'This send never settles', 'user', { timeout: 1 }),
    error => error.message.includes('exceeded its 1000ms timeout') &&
      error.houseRuntimeOutcomeUncertain === true &&
      error.runtimeCancellationConfirmed === false,
  );
  assert.equal(closed, true, 'local SDK transport is cleaned up after the bounded wait');
  assert.equal(runtime.turnQueues.has('resident-house-1'), false, 'the expired turn cannot pin the resident queue');
});

test('timeout remains the reported error when SDK abort rejects the pending send', async () => {
  let rejectSend;
  let aborted = false;
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    send() {
      return new Promise((resolve, reject) => { rejectSend = reject; });
    },
    async *stream() {},
    async abort() {
      aborted = true;
      rejectSend?.(new Error('SDK session cancelled'));
    },
    close() { closed = true; },
  }));

  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'This send will be aborted', 'user', { timeout: 1 }),
    /exceeded its 1000ms timeout/,
  );
  assert.equal(aborted, true);
  assert.equal(closed, true);
  assert.equal(runtime.turnQueues.has('resident-house-1'), false);
});


test('deleting a resident aborts its active turn and clears the runtime mapping', async () => {
  let rejectSend;
  let abortCalls = 0;
  let closed = false;
  const runtime = createRuntimeWithSession(() => ({
    send() {
      return new Promise((resolve, reject) => { rejectSend = reject; });
    },
    async *stream() {},
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    async sendCommand() {
      abortCalls += 1;
      rejectSend?.(new Error('SDK session aborted by resident deactivation'));
      return { type: 'abort_message_response', success: true, aborted: true };
    },
    close() { closed = true; },
  }));

  const turn = runtime.generateResponse('resident-house-1', 'A turn that must stop');
  for (let attempt = 0; attempt < 20 && !runtime.activeTurnSessions.has('resident-house-1'); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.equal(runtime.activeTurnSessions.has('resident-house-1'), true);

  await runtime.deleteResident('resident-house-1');
  await assert.rejects(turn, /SDK session aborted by resident deactivation/);
  assert.equal(abortCalls, 1);
  assert.equal(closed, true);
  assert.equal(runtime.activeSessions.has('resident-house-1'), false);
  assert.equal(runtime.activeTurnSessions.has('resident-house-1'), false);
});


test('resident turn marks an accepted stream failure uncertain when backend abort is not confirmed', async () => {
  const runtime = createRuntimeWithSession(() => ({
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    async send() {},
    async sendCommand() { return { type: 'abort_message_response', success: true, aborted: false }; },
    async *stream() {
      yield { type: 'loop_status', status: 'RUNNING', activeRunIds: ['run-maybe-still-active'] };
      throw new Error('stream connection lost');
    },
    close() {},
  }));
  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Continue safely', 'user', { requestId: 'house-turn-uncertain' }),
    error => error.message === 'stream connection lost' &&
      error.houseRuntimeOutcomeUncertain === true &&
      error.runtimeCancellationConfirmed === false &&
      error.runtimeRunIds.includes('run-maybe-still-active'),
  );
});

test('resident timeout is marked uncertain when backend cancellation is not confirmed', async () => {
  let rejectSend;
  const runtime = createRuntimeWithSession(() => ({
    agentId: 'agent-local-test',
    conversationId: 'conv-test',
    send() {
      return new Promise((resolve, reject) => { rejectSend = reject; });
    },
    async sendCommand() {
      rejectSend?.(new Error('local stream transport closed'));
      return { type: 'abort_message_response', success: true, aborted: false };
    },
    async *stream() {},
    close() {},
  }));
  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'This will time out', 'user', { timeout: 1, requestId: 'house-timeout-uncertain' }),
    error => error.message.includes('exceeded its 1000ms timeout') && error.houseRuntimeOutcomeUncertain === true,
  );
});


test('resident turn does not abort an uncorrelated run when the stream fails before exposing a run ID', async () => {
  let abortCalls = 0;
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async sendCommand() { abortCalls += 1; return { type: 'abort_message_response', success: true, aborted: true }; },
    async *stream() { throw new Error('stream dropped before run correlation'); },
    close() {},
  }));
  await assert.rejects(
    runtime.generateResponse('resident-house-1', 'Do not cancel an unknown run', 'user', { requestId: 'house-turn-no-run-id' }),
    error => error.houseRuntimeOutcomeUncertain === true && error.runtimeRunIds.length === 0,
  );
  assert.equal(abortCalls, 0, 'conversation-wide abort is unsafe without run correlation');
});


test('resident turn ignores byte-identical replayed assistant events with the same runtime message ID', async () => {
  const repeated = {
    type: 'assistant',
    content: 'DECISION: Wait.\nREVIEW: No useful task was ready.',
    uuid: 'runtime-message-replayed',
    otid: 'runtime-message-replayed-slice',
    seqId: 1,
    runId: 'runtime-replay-run',
  };
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield repeated;
      yield { ...repeated };
      yield {
        type: 'assistant',
        content: ' CHANGE: None.\nNEXT: Review again at the next opportunity.',
        uuid: 'runtime-message-followup',
        seqId: 2,
        runId: 'runtime-replay-run',
      };
      yield { type: 'result', success: true, result: 'ignored when streamed text exists' };
    },
    close() {},
  }));

  const reply = await runtime.generateResponse(
    'resident-house-1',
    'Run one bounded autonomy review',
    'user',
    { agencyCycle: true, requestId: 'house-autonomy-replay-test' },
  );

  assert.equal(
    reply.content,
    'DECISION: Wait.\nREVIEW: No useful task was ready. CHANGE: None.\nNEXT: Review again at the next opportunity.',
  );
  assert.deepEqual(reply.runtimeMessageIds, [
    'runtime-message-replayed',
    'runtime-message-followup',
  ]);
});


test('resident turn preserves identical text from distinct typed slices sharing one UUID', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield {
        type: 'assistant',
        content: 'l',
        uuid: 'shared-message',
        otid: 'assistant-slice-1',
        seqId: 41,
        runId: 'typed-slice-run',
      };
      yield {
        type: 'assistant',
        content: 'l',
        uuid: 'shared-message',
        otid: 'assistant-slice-2',
        seqId: 42,
        runId: 'typed-slice-run',
      };
      yield { type: 'result', success: true, result: 'll' };
    },
    close() {},
  }));

  const reply = await runtime.generateResponse('resident-house-1', 'Repeat the character');
  assert.equal(reply.content, 'll');
  assert.deepEqual(reply.runtimeMessageIds, ['shared-message']);
});

test('resident turn preserves repeated chunks within one typed slice and suppresses only replayed sequence positions', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      const first = {
        type: 'assistant',
        content: 'l',
        uuid: 'shared-message',
        otid: 'assistant-slice',
        seqId: 7,
        runId: 'same-slice-run',
      };
      yield first;
      yield { ...first };
      yield { ...first, content: 'l', seqId: 8 };
      yield { type: 'result', success: true, result: 'll' };
    },
    close() {},
  }));

  const reply = await runtime.generateResponse('resident-house-1', 'Repeat the character');
  assert.equal(reply.content, 'll');
});

test('resident turn reconciles raw and cooked assistant events through one replay cursor', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield {
        type: 'stream_event',
        uuid: 'shared-message',
        otid: 'assistant-slice',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'hello' },
          id: 'shared-message',
          otid: 'assistant-slice',
          run_id: 'cross-path-run',
          seq_id: 12,
        },
      };
      yield {
        type: 'assistant',
        content: 'hello',
        uuid: 'shared-message',
        otid: 'assistant-slice',
        runId: 'cross-path-run',
        seqId: 12,
      };
      yield { type: 'result', success: true, result: 'hello' };
    },
    close() {},
  }));

  const reply = await runtime.generateResponse('resident-house-1', 'Say hello');
  assert.equal(reply.content, 'hello');
});

test('resident turn treats sequence cursors independently across distinct runs', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield {
        type: 'assistant',
        content: 'a',
        uuid: 'shared-message',
        otid: 'assistant-slice',
        runId: 'first-run',
        seqId: 41,
      };
      yield {
        type: 'assistant',
        content: 'b',
        uuid: 'shared-message',
        otid: 'assistant-slice',
        runId: 'second-run',
        seqId: 1,
      };
      yield { type: 'result', success: true, result: 'ab' };
    },
    close() {},
  }));

  const reply = await runtime.generateResponse('resident-house-1', 'Continue across runs');
  assert.equal(reply.content, 'ab');
});

test('resident autonomy cycle fails closed when the model returns its instructions verbatim three times', async () => {
  const prompt = 'SCHEDULED AUTONOMY CYCLE: inspect your own goals. DECISION: state act or wait.';
  const echoed = [prompt, prompt, prompt].join('\n\n');
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield { type: 'assistant', content: echoed, uuid: 'runtime-echoed-instructions' };
      yield { type: 'result', success: true, result: echoed };
    },
    close() {},
  }));

  await assert.rejects(
    runtime.generateResponse(
      'resident-house-1',
      prompt,
      'user',
      { agencyCycle: true, requestId: 'house-autonomy-echo-test' },
    ),
    /instruction echo instead of a resident decision/,
  );
});


test('resident turn reports stream event counts and timing without logging message content', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield { type: 'reasoning', content: 'private reasoning text' };
      yield { type: 'tool_call', name: 'house_datetime', arguments: '{}' };
      yield { type: 'assistant', content: 'The time is noon.', uuid: 'diagnostic-assistant-message' };
      yield { type: 'result', success: true, result: 'The time is noon.' };
    },
    close() {},
  }));

  const captured = [];
  const originalLog = console.log;
  console.log = (...args) => captured.push(args.join(' '));
  try {
    await runtime.generateResponse('resident-house-1', 'What time is it?');
  } finally {
    console.log = originalLog;
  }

  const line = captured.find(entry => entry.includes('stream diagnostics:'));
  assert.ok(line, 'completed turns should emit a stream diagnostics summary');
  const diagnostics = JSON.parse(line.slice(line.indexOf('stream diagnostics:') + 'stream diagnostics:'.length).trim());

  assert.equal(diagnostics.stream_rounds, 1);
  assert.equal(diagnostics.event_count, 4);
  assert.deepEqual(diagnostics.event_types, {
    reasoning: 1,
    tool_call: 1,
    assistant: 1,
    result: 1,
  });
  assert.equal(diagnostics.first_event_type, 'reasoning');
  assert.equal(diagnostics.first_non_content_event_type, 'reasoning');
  assert.equal(typeof diagnostics.first_assistant_content_after_send_ms, 'number');
  assert.equal(typeof diagnostics.send_duration_ms, 'number');
  for (const field of ['turn_started_at', 'send_started_at', 'send_accepted_at', 'first_stream_event_at', 'first_assistant_content_at', 'diagnostics_captured_at']) {
    assert.equal(typeof diagnostics[field], 'string', `${field} should be an absolute timestamp`);
    assert.ok(Number.isFinite(Date.parse(diagnostics[field])), `${field} should be a valid ISO timestamp`);
  }
  assert.equal(line.includes('private reasoning text'), false, 'diagnostics must not log private event content');
});


test('resident stream diagnostics classify protocol subtypes and per-type timing without recording payload content', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield {
        type: 'stream_event',
        event: {
          message_type: 'usage_statistics',
          completion_tokens: 123,
          private_payload: 'must-not-be-logged',
        },
      };
      yield { type: 'tool_call', toolName: 'house_datetime', toolInput: { secret: 'private' } };
      yield { type: 'tool_result', content: 'private tool output' };
      yield { type: 'assistant', content: 'Done.', uuid: 'diagnostic-timing-assistant' };
      yield { type: 'result', success: true, result: 'Done.' };
    },
    close() {},
  }));

  const captured = [];
  const originalLog = console.log;
  console.log = (...args) => captured.push(args.join(' '));
  try {
    await runtime.generateResponse('resident-house-1', 'Run diagnostics');
  } finally {
    console.log = originalLog;
  }

  const line = captured.find(entry => entry.includes('stream diagnostics:'));
  assert.ok(line, 'completed turns should emit detailed stream diagnostics');
  const diagnostics = JSON.parse(line.slice(line.indexOf('stream diagnostics:') + 'stream diagnostics:'.length).trim());

  assert.deepEqual(diagnostics.stream_event_subtypes, { usage_statistics: 1 });
  assert.equal(diagnostics.event_type_timing_ms.stream_event.count, 1);
  assert.equal(diagnostics.event_type_timing_ms.tool_call.count, 1);
  assert.equal(diagnostics.event_type_timing_ms.tool_result.count, 1);
  assert.equal(typeof diagnostics.event_type_timing_ms.stream_event.first, 'number');
  assert.equal(typeof diagnostics.event_type_timing_ms.stream_event.last, 'number');
  assert.equal(line.includes('must-not-be-logged'), false);
  assert.equal(line.includes('private tool output'), false);
  assert.equal(line.includes('secret'), false);
});


test('resident turn surfaces raw SDK assistant text deltas carried as stream_event messages', async () => {
  const runtime = createRuntimeWithSession(() => ({
    async send() {},
    async *stream() {
      yield {
        type: 'stream_event',
        uuid: 'raw-assistant-message',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Hello ' },
          run_id: 'raw-delta-run',
          seq_id: 1,
        },
      };
      yield {
        type: 'stream_event',
        uuid: 'raw-assistant-message',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'world.' },
          run_id: 'raw-delta-run',
          seq_id: 2,
        },
      };
      // A replay of the same run-scoped sequence position must not duplicate text.
      yield {
        type: 'stream_event',
        uuid: 'raw-assistant-message',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'world.' },
          run_id: 'raw-delta-run',
          seq_id: 2,
        },
      };
      yield { type: 'result', success: true, result: 'Hello world.' };
    },
    close() {},
  }));

  const reply = await runtime.generateResponse(
    'resident-house-1',
    'Say hello',
    'user',
    { requestId: 'house-raw-stream-delta-test' },
  );

  assert.equal(reply.content, 'Hello world.');
  assert.deepEqual(reply.runtimeMessageIds, ['raw-assistant-message']);
});

test('autonomy uses a durable isolated Letta conversation while owner chat stays on its own thread', async () => {
  const resident = {
    id: 'resident-house-1',
    status: 'active',
    runtime_info: {
      adapters: {
        letta: {
          runtime_id: 'runtime-test',
          data: {
            agent_id: 'agent-local-test',
            conversation_id: 'conv-owner',
          },
        },
      },
    },
  };
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.storage = {
    getResident: () => resident,
    updateResident: (_id, updates) => {
      resident.runtime_info = updates.runtime_info;
      return resident;
    },
    isResidentCapabilityEnabled: () => true,
  };
  runtime.activeSessions.set('resident-house-1', {
    residentId: 'resident-house-1',
    agentId: 'agent-local-test',
    conversationId: 'conv-owner',
  });

  const resumed = [];
  let created = 0;
  const makeSession = conversationId => ({
    conversationId,
    async ready() {},
    async send() {},
    async *stream() {
      yield { type: 'result', success: true, result: 'A short response.' };
    },
    async close() {},
  });
  runtime.client = {
    async createSession(agentId) {
      assert.equal(agentId, 'agent-local-test');
      created += 1;
      return makeSession('conv-autonomy');
    },
    resumeSession(conversationId) {
      resumed.push(conversationId);
      return makeSession(conversationId);
    },
  };

  const autonomyOptions = {
    isolatedConversation: true,
    houseConversationId: 'house-autonomy-thread',
    agencyCycle: true,
    requestId: 'autonomy-turn-1',
  };
  const autonomyFirst = await runtime.generateResponse(
    'resident-house-1', 'Review your House work.', 'user', autonomyOptions,
  );
  assert.equal(autonomyFirst.conversationId, 'conv-autonomy');
  assert.equal(created, 1);
  assert.equal(
    resident.runtime_info.adapters.letta.data.conversations['house-autonomy-thread'],
    'conv-autonomy',
  );

  const ownerReply = await runtime.generateResponse(
    'resident-house-1', 'Please answer normally.', 'user', { requestId: 'owner-turn-1' },
  );
  assert.equal(ownerReply.conversationId, 'conv-owner');
  assert.ok(resumed.includes('conv-owner'));

  const autonomySecond = await runtime.generateResponse(
    'resident-house-1', 'Review your House work again.', 'user',
    { ...autonomyOptions, requestId: 'autonomy-turn-2' },
  );
  assert.equal(autonomySecond.conversationId, 'conv-autonomy');
  assert.equal(created, 1, 'the durable House-to-runtime mapping must prevent a new thread per cycle');
  assert.ok(resumed.includes('conv-autonomy'));
});



test('Letta runtime sends bounded House memories and episodic context with the owner message', async () => {
  let sentMessage;
  const runtime = createRuntimeWithSession(() => ({
    async send(message) { sentMessage = message; },
    async *stream() {
      yield { type: 'result', success: true, result: 'I remember.' };
    },
    close() {},
  }));

  await runtime.generateResponse('resident-house-1', 'What were we working on?', 'user', {
    houseContext: {
      conversation: { summary: 'A continuing project.' },
      memories: [{ type: 'fact', content: 'The project is called The House.' }],
      goals: [{ title: 'Improve resident continuity' }],
      tasks: [{ title: 'Integrate House context into Letta' }],
      recent_experiences: [{
        kind: 'work_checkpoint',
        source_id: 'checkpoint-123',
        occurred_at: '2026-12-09T18:00:00.000Z',
        content: 'Completed the episodic context integration tests.',
      }],
      // The House conversation history is deliberately not replayed into
      // Letta: Letta already owns the active provider conversation transcript.
      conversation_history: [{ role: 'user', content: 'Do not duplicate this.' }],
    },
  });

  assert.ok(sentMessage.startsWith('HOUSE-PROVIDED RESIDENT CONTEXT'));
  assert.ok(sentMessage.includes('The House'));
  assert.ok(sentMessage.includes('Improve resident continuity'));
  assert.ok(sentMessage.includes('Integrate House context into Letta'));
  assert.ok(sentMessage.includes('checkpoint-123'));
  assert.ok(sentMessage.includes('Completed the episodic context integration tests.'));
  assert.ok(sentMessage.includes('What were we working on?'));
  assert.ok(!sentMessage.includes('Do not duplicate this.'));
});

test('Letta executeTurn forwards House context into its adapter-owned turn options', async () => {
  const runtime = new LettaRuntime();
  let capturedOptions;
  runtime.generateResponse = async (_residentId, _content, _role, options) => {
    capturedOptions = options;
    return { content: 'Recovered context.', agentId: 'agent-test', conversationId: 'conversation-test' };
  };
  const houseContext = {
    conversation: { summary: 'Earlier work.' },
    memories: [],
    goals: [],
    tasks: [],
    recent_experiences: [{ kind: 'conversation_summary', source_id: 'summary-1', content: 'A prior decision.' }],
  };

  const result = await runtime.executeTurn({
    turn_id: 'turn-context-forwarding',
    resident_id: 'resident-house-1',
    conversation_id: 'house-conversation-1',
    input: { role: 'user', content: 'Continue.' },
    house_context: houseContext,
    event_reporter: async () => {},
  });

  assert.equal(result.content, 'Recovered context.');
  assert.equal(capturedOptions.houseContext, houseContext);
});
