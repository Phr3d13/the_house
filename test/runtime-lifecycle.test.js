import test from 'node:test';
import assert from 'node:assert/strict';
import { LettaRuntime } from '../src/runtime/index.js';
import { LettaExecutionHandle } from '../src/runtime/letta-execution-handle.js';
import { HouseAPI } from '../src/api/v1.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';

test('runtime stop releases a partially initialized SDK client after confirmed turn cancellation', async () => {
  let closeCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = {
    async close() { closeCalls += 1; },
  };
  runtime.activeTurnRequestIds.set('resident-a', 'turn-a');
  runtime.cancelledTurns.set('resident-a', 'turn-a');
  runtime.turnQueues.set('resident-a', Promise.resolve());

  assert.equal(runtime.isInitialized, false);
  await runtime.stop();

  assert.equal(closeCalls, 1);
  assert.equal(runtime.client, null);
  assert.equal(runtime.isInitialized, false);
  assert.equal(runtime.activeTurnSessions.size, 0);
  assert.equal(runtime.activeTurnRequestIds.size, 0);
  assert.equal(runtime.cancelledTurns.size, 0);
  assert.equal(runtime.turnQueues.size, 0);
});


test('runtime stop preserves live resources when a resident turn cannot be cancelled', async () => {
  let closeCalls = 0;
  let processStopCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = { async close() { closeCalls += 1; } };
  runtime.serverProcessInfo = { process: {}, pid: 1234 };
  runtime.activeSessions.set('resident-a', { agentId: 'agent-a' });
  runtime.activeTurnSessions.set('resident-a', {
    async send() {},
    async close() {},
  });
  runtime.activeTurnRequestIds.set('resident-a', 'turn-a');
  runtime.cancelledTurns.set('resident-a', 'turn-a');
  runtime.turnQueues.set('resident-a', Promise.resolve());
  runtime.isInitialized = true;

  await assert.rejects(runtime.stop(), /did not confirm backend cancellation/i);
  assert.equal(closeCalls, 0);
  assert.notEqual(runtime.client, null);
  assert.notEqual(runtime.serverProcessInfo, null);
  assert.equal(runtime.activeTurnSessions.has('resident-a'), true);
  assert.equal(runtime.activeSessions.has('resident-a'), true);
  assert.equal(runtime.turnQueues.has('resident-a'), true);
  assert.equal(runtime.shutdownInProgress, true);
  assert.equal(processStopCalls, 0);
});

test('concurrent runtime stop calls share the same shutdown attempt', async () => {
  let closeCalls = 0;
  let releaseClose;
  const closeGate = new Promise(resolve => { releaseClose = resolve; });
  const runtime = new LettaRuntime();
  runtime.client = {
    async close() {
      closeCalls += 1;
      await closeGate;
    },
  };

  const first = runtime.stop();
  const second = runtime.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeCalls, 1);
  releaseClose();
  await Promise.all([first, second]);
  assert.equal(closeCalls, 1);
  assert.equal(runtime.client, null);
});


test('runtime shutdown can be retried after an unresolved turn later confirms cancellation', async () => {
  let closeCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = { async close() { closeCalls += 1; } };
  runtime.isInitialized = true;
  let abortAttempts = 0;
  const session = {
    agentId: 'agent-retry',
    conversationId: 'conversation-retry',
    async send() {},
    async sendCommand() {
      abortAttempts += 1;
      if (abortAttempts === 1) {
        return { type: 'abort_message_response', success: true, aborted: false };
      }
      runtime.activeTurnSessions.delete('resident-retry');
      return { type: 'abort_message_response', success: true, aborted: true };
    },
    async close() {},
  };
  runtime.activeTurnSessions.set('resident-retry', new LettaExecutionHandle(session));
  runtime.activeSessions.set('resident-retry', { agentId: 'agent-retry' });
  runtime.turnQueues.set('resident-retry', Promise.resolve());

  await assert.rejects(runtime.stop(), /did not confirm backend cancellation/i);
  assert.notEqual(runtime.client, null);
  assert.equal(runtime.activeSessions.has('resident-retry'), true);
  assert.equal(closeCalls, 0);

  await runtime.stop();
  assert.equal(abortAttempts, 2, 'shutdown retry must request and verify cancellation again');

  assert.equal(closeCalls, 1);
  assert.equal(runtime.client, null);
  assert.equal(runtime.activeSessions.size, 0);
  assert.equal(runtime.shutdownInProgress, true);
});


test('deactivation cannot detach a resident mapping while a durable uncertain turn remains', async () => {
  const runtime = new LettaRuntime();
  runtime.isInitialized = true;
  runtime.client = {};
  runtime.activeSessions.set('resident-durable-active', {
    residentId: 'resident-durable-active',
    agentId: 'agent-durable-active',
    conversationId: 'conversation-durable-active',
  });
  runtime.storage = {
    listActiveConversationTurns(conversationId) {
      assert.equal(conversationId, 'conversation-durable-active');
      return [{ id: 'house-turn-uncertain', status: 'running', error: 'backend cancellation unconfirmed' }];
    },
  };

  await assert.rejects(
    runtime.deleteResident('resident-durable-active'),
    /unresolved House conversation turn.*house-turn-uncertain/,
  );
  assert.equal(runtime.activeSessions.has('resident-durable-active'), true);
});


test('runtime detach awaits cleanup and retains the persisted association when cleanup fails', async () => {
  let runtimeInfo = { agentId: 'agent-detach-test', conversationId: 'conversation-detach-test' };
  let failCleanup = true;
  let unresolved = true;
  let deleteCalls = 0;
  const runtime = {
    async deleteResident() {
      deleteCalls += 1;
      if (failCleanup) throw new Error('unresolved runtime work');
    },
  };
  const storage = {
    getResident: id => ({ id, runtime_info: runtimeInfo }),
    getServerInstance: () => ({ runtime }),
    listActiveConversationTurnsForResident: () => unresolved
      ? [{ id: 'house-turn-detach-pending', status: 'running' }]
      : [],
    updateResident(id, updates) { runtimeInfo = updates.runtime_info; },
  };
  const api = new HouseAPI(storage);

  const blocked = await api.detachRuntime('resident-detach-test');
  assert.equal(blocked.success, false);
  assert.match(blocked.error, /unresolved House conversation turn/);
  assert.equal(deleteCalls, 0, 'runtime cleanup must not bypass a durable active turn');
  assert.equal(runtimeInfo.agentId, 'agent-detach-test');

  unresolved = false;
  const failed = await api.detachRuntime('resident-detach-test');
  assert.equal(failed.success, false);
  assert.match(failed.error, /unresolved runtime work/);
  assert.equal(runtimeInfo.agentId, 'agent-detach-test');

  failCleanup = false;
  const detached = await api.detachRuntime('resident-detach-test');
  assert.equal(detached.success, true);
  assert.equal(runtimeInfo, null);
});

test('runtime shutdown preserves the backend when a durable turn remains uncertain after session cleanup', async () => {
  let closeCalls = 0;
  const processInfo = { process: {}, pid: 4321 };
  const runtime = new LettaRuntime();
  runtime.client = { async close() { closeCalls += 1; } };
  runtime.serverProcessInfo = processInfo;
  runtime.isInitialized = true;
  runtime.activeSessions.set('resident-uncertain-shutdown', {
    residentId: 'resident-uncertain-shutdown',
    agentId: 'agent-uncertain-shutdown',
    conversationId: 'conversation-uncertain-shutdown',
  });
  runtime.storage = {
    listActiveConversationTurnsForResident(residentId) {
      assert.equal(residentId, 'resident-uncertain-shutdown');
      return [{
        id: 'house-turn-outcome-uncertain',
        status: 'running',
        error: 'backend cancellation was not confirmed',
      }];
    },
  };

  await assert.rejects(runtime.stop(), /unresolved House conversation turn.*house-turn-outcome-uncertain/i);
  assert.equal(closeCalls, 0, 'do not close the shared SDK client');
  assert.equal(runtime.client !== null, true);
  assert.equal(runtime.serverProcessInfo, processInfo, 'retain the owned app-server process handle');
  assert.equal(runtime.activeSessions.has('resident-uncertain-shutdown'), true);
  assert.equal(runtime.isInitialized, true);
  assert.equal(runtime.shutdownInProgress, true);
});


test('runtime shutdown checks House durable turns even when a resident runtime mapping is missing', async () => {
  let closeCalls = 0;
  const runtime = new LettaRuntime();
  runtime.client = { async close() { closeCalls += 1; } };
  runtime.isInitialized = true;
  runtime.storage = {
    listAllActiveConversationTurns() {
      return [{
        id: 'house-turn-without-runtime-map',
        resident_id: 'resident-missing-runtime-map',
        conversation_id: 'conversation-orphaned-map',
        status: 'running',
        error: 'backend cancellation was not confirmed',
      }];
    },
  };

  assert.equal(runtime.activeSessions.size, 0);
  await assert.rejects(
    runtime.stop(),
    /unresolved House conversation turn.*house-turn-without-runtime-map/i,
  );
  assert.equal(closeCalls, 0, 'do not close the client while any House turn remains unresolved');
  assert.notEqual(runtime.client, null);
  assert.equal(runtime.isInitialized, true);
});


test('Letta adapter consumes but does not close an injected House inference scheduler', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 2 });
  const runtime = new LettaRuntime({ inferenceScheduler: scheduler });
  assert.equal(runtime.inferenceScheduler, scheduler);
  assert.equal(runtime.ownsInferenceScheduler, false);
  await runtime.stop();
  assert.equal(scheduler.closed, false, 'only HouseServer owns scheduler shutdown');
  scheduler.close();
});

test('Letta adapter accepts the House scheduler only before initialization', async () => {
  const runtime = new LettaRuntime();
  const fallbackScheduler = runtime.inferenceScheduler;
  const scheduler = new InferenceScheduler({ maxConcurrent: 3 });
  runtime.setInferenceScheduler(scheduler);
  assert.equal(fallbackScheduler.closed, true, 'unused private fallback is closed when House takes ownership');
  assert.equal(runtime.inferenceScheduler, scheduler);
  assert.equal(runtime.maxConcurrentInference, 3);
  runtime.isInitialized = true;
  assert.throws(() => runtime.setInferenceScheduler(new InferenceScheduler()), /after runtime initialization/);
});


test('Letta executeTurn forwards House admission context without acquiring a second permit', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const runtime = new LettaRuntime({ inferenceScheduler: scheduler });
  runtime.isInitialized = true;
  const executionContext = {
    signal: new AbortController().signal,
    inferenceAdmitted: true,
    markDispatched() {},
    cancelBeforeDispatch() { return true; },
  };
  let receivedOptions;
  runtime.generateResponse = async (_residentId, _content, _role, options) => {
    receivedOptions = options;
    return { content: 'Adapter response' };
  };

  const result = await runtime.executeTurn({
    turn_id: 'house-turn-id',
    resident_id: 'house-resident-id',
    input: { role: 'user', content: 'Hello' },
    execution_context: executionContext,
  });

  assert.equal(result.content, 'Adapter response');
  assert.equal(receivedOptions.houseAdmission, true);
  assert.equal(receivedOptions.executionContext, executionContext);
  assert.equal(scheduler.getStats().active, 0, 'the adapter must not acquire a second inference permit');
  scheduler.close();
});
