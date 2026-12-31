import test from 'node:test';
import assert from 'node:assert/strict';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseInferenceBroker } from '../src/inference/inference-broker.js';
import { ModelResidencyManager } from '../src/inference/model-residency-manager.js';
import { INFERENCE_ADAPTER_CONTRACT_VERSION, INFERENCE_EVENT_SCHEMA_VERSION } from '../src/inference/contract.js';

function event(requestId, sequence, type, data) {
  return {
    schema_version: INFERENCE_EVENT_SCHEMA_VERSION,
    request_id: requestId,
    sequence,
    type,
    occurred_at: new Date().toISOString(),
    data,
  };
}

function request(overrides = {}) {
  return {
    request_id: 'req-1',
    turn_id: 'turn-1',
    resident_id: 'resident-1',
    model: { provider_id: 'fake', model_id: 'fake-model' },
    messages: [{ role: 'user', content: 'Hello' }],
    ...overrides,
  };
}


test('broker reports the effective per-invocation thinking override in lifecycle events', async () => {
  const observations = [];
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [fakeAdapter()],
  });

  for (const [requestId, override] of [
    ['req-thinking-default', undefined],
    ['req-thinking-disabled', false],
    ['req-thinking-enabled', true],
  ]) {
    const overrides = override === undefined ? {} : { thinking: override };
    await broker.execute(request({ request_id: requestId, ...overrides }), {
      onLifecycle: record => observations.push(record),
    });
  }

  for (const [requestId, expectedMode] of [
    ['req-thinking-default', 'model_default'],
    ['req-thinking-disabled', 'disabled'],
    ['req-thinking-enabled', 'enabled'],
  ]) {
    const accepted = observations.find(record =>
      record.request_id === requestId && record.phase === 'request.accepted'
    );
    const dispatched = observations.find(record =>
      record.request_id === requestId && record.phase === 'provider.dispatch_started'
    );
    assert.equal(accepted?.thinking_mode, expectedMode);
    assert.equal(dispatched?.thinking_mode, expectedMode);
  }
});

function fakeAdapter({ events, onStart, cancelResult = false, closeResult = true } = {}) {
  return {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(req) {
      onStart?.(req);
      return {
        events: (async function* () {
          for (const item of events ?? [
            event(req.request_id, 1, 'content.delta', { text: 'Hello' }),
            event(req.request_id, 2, 'completed', { finish_reason: 'stop' }),
          ]) yield item;
        })(),
        async cancel() { return cancelResult; },
        async close() { return closeResult; },
      };
    },
  };
}

test('provider preparation completes before the durable dispatch boundary', async () => {
  const order = [];
  const adapter = {
    ...fakeAdapter(),
    async prepareInference() { order.push('prepare'); },
    async startInference(req) {
      order.push('start');
      return {
        events: (async function* () {
          yield event(req.request_id, 1, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { return true; },
        async close() { return true; },
      };
    },
  };
  const storage = {
    beginProviderAttempt() { order.push('ledger-dispatch'); },
    markProviderAttemptRunning() {},
    finishProviderAttempt() {},
    recordInferenceInvocation() {},
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage,
  });
  await broker.execute(request(), { onDispatch() { order.push('turn-dispatch'); } });
  assert.deepEqual(order, ['prepare', 'ledger-dispatch', 'turn-dispatch', 'start']);
});

test('cancellation during provider preparation remains not_dispatched', async () => {
  const abort = new AbortController();
  let markPreparationStarted;
  const preparationStarted = new Promise(resolve => { markPreparationStarted = resolve; });
  let providerAttempts = 0;
  let providerStarts = 0;
  const invocations = [];
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async prepareInference(_req, { signal }) {
      markPreparationStarted();
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('preparation cancelled'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    },
    async startInference() {
      providerStarts += 1;
      throw new Error('provider dispatch must not occur');
    },
  };
  const storage = {
    beginProviderAttempt() { providerAttempts += 1; },
    recordInferenceInvocation(row) { invocations.push(row); },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage,
  });
  const execution = broker.execute(request({ signal: abort.signal }));
  await preparationStarted;
  abort.abort(new Error('owner cancelled during provider preparation'));
  await assert.rejects(execution, error => error.code === 'inference_cancelled_before_dispatch');
  assert.equal(providerAttempts, 0);
  assert.equal(providerStarts, 0);
  assert.equal(invocations[0]?.status, 'not_dispatched');
});

test('broker exposes the provider-reported active context window without requiring every adapter to support it', async () => {
  const adapter = fakeAdapter();
  adapter.getContextWindow = async modelId => modelId === 'fake-model' ? 16384 : null;
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  assert.equal(await broker.getModelContextWindow({ provider_id: 'fake', model_id: 'fake-model' }), 16384);
  assert.equal(await broker.getModelContextWindow({ provider_id: 'fake', model_id: 'other-model' }), null);
  assert.equal(await broker.getModelContextWindow({ provider_id: 'missing', model_id: 'model' }), null);
  assert.equal(await broker.getModelContextWindow(null), null);
});

test('late backend-idle observers are concurrency-bounded and queued requests are not lost', async () => {
  const attempts = new Map();
  let releaseFirstIdle;
  let markFirstWatcherStarted;
  let markSecondWatcherStarted;
  const firstIdle = new Promise(resolve => { releaseFirstIdle = resolve; });
  const firstWatcherStarted = new Promise(resolve => { markFirstWatcherStarted = resolve; });
  const secondWatcherStarted = new Promise(resolve => { markSecondWatcherStarted = resolve; });
  const secondAttempt = {
    request_id: 'preexisting-queued-uncertain',
    turn_id: 'preexisting-queued-turn',
    resident_id: 'resident-1',
    provider_id: 'fake',
    // Keep the queued recovery record on a separate model lane so it does not
    // correctly quarantine the fresh inference used to create the first watcher.
    model_id: 'other-model',
    status: 'uncertain',
  };
  attempts.set(secondAttempt.request_id, secondAttempt);

  const storage = {
    beginProviderAttempt(input) {
      attempts.set(input.request_id, { ...input, status: 'dispatching' });
    },
    markProviderAttemptRunning(requestId) { attempts.get(requestId).status = 'running'; },
    finishProviderAttempt(input) {
      Object.assign(attempts.get(input.request_id), input);
    },
    getProviderAttempt(requestId) { return attempts.get(requestId) || null; },
    recordInferenceInvocation() {},
    listUnresolvedProviderAttempts() { return [...attempts.values()].filter(row => row.status === 'uncertain'); },
    confirmProviderAttemptBackendIdle(requestId) {
      const attempt = attempts.get(requestId);
      if (!attempt || attempt.status !== 'uncertain') return null;
      Object.assign(attempt, { status: 'cancelled', error_code: 'backend_idle_confirmed' });
      return attempt;
    },
    countUnresolvedProviderModelAttempts({ provider_id, model_id }) {
      return [...attempts.values()].filter(row =>
        row.provider_id === provider_id && row.model_id === model_id && row.status === 'uncertain'
      ).length;
    },
  };
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(req) {
      return {
        events: (async function* () { await new Promise(() => {}); })(),
        async cancel() { return false; },
        async close() { return true; },
        async waitForBackendIdle({ signal } = {}) {
          if (req.request_id === 'first-uncertain') {
            markFirstWatcherStarted();
            return await new Promise(resolve => {
              const onAbort = () => resolve(false);
              if (signal?.aborted) onAbort();
              else signal?.addEventListener('abort', onAbort, { once: true });
              firstIdle.then(value => {
                signal?.removeEventListener('abort', onAbort);
                resolve(value);
              });
            });
          }
          markSecondWatcherStarted();
          return true;
        },
      };
    },
    async waitForBackendIdle(requestId, { signal } = {}) {
      if (requestId === 'first-uncertain') {
        markFirstWatcherStarted();
        return await new Promise(resolve => {
          const onAbort = () => resolve(false);
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
          firstIdle.then(value => {
            signal?.removeEventListener('abort', onAbort);
            resolve(value);
          });
        });
      }
      markSecondWatcherStarted();
      return true;
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage,
    idleTimeoutMs: 20,
  });
  broker.backendConfirmationMaxConcurrent = 1;

  await assert.rejects(
    broker.execute(request({ request_id: 'first-uncertain' })),
    error => error.code === 'inference_cancellation_unconfirmed',
  );
  await firstWatcherStarted;
  assert.equal(broker.getStats().pending_backend_confirmations, 1);

  assert.equal(broker.reconcileUncertainProviderAttempts(), 1);
  assert.equal(broker.getStats().pending_backend_confirmations, 1);
  assert.equal(broker.getStats().queued_backend_confirmations, 1);

  releaseFirstIdle(true);
  await secondWatcherStarted;
  for (let index = 0; index < 50 && attempts.get(secondAttempt.request_id)?.status !== 'cancelled'; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(attempts.get('first-uncertain')?.status, 'cancelled');
  assert.equal(attempts.get(secondAttempt.request_id)?.status, 'cancelled');
  assert.equal(broker.getStats().pending_backend_confirmations, 0);
  assert.equal(broker.getStats().queued_backend_confirmations, 0);
});

test('late exact backend-idle proof settles uncertainty and releases the provider/model lane', async () => {
  const attempts = new Map();
  const invocations = new Map();
  let resolveBackendIdle;
  let markWatcherStarted;
  let markRetryWatcherStarted;
  let waitCalls = 0;
  const watcherStarted = new Promise(resolve => { markWatcherStarted = resolve; });
  const retryWatcherStarted = new Promise(resolve => { markRetryWatcherStarted = resolve; });
  const backendIdle = new Promise(resolve => { resolveBackendIdle = resolve; });
  let confirmations = 0;
  let starts = 0;
  const storage = {
    beginProviderAttempt(input) {
      attempts.set(input.request_id, { ...input, status: 'dispatching', error_code: null });
    },
    markProviderAttemptRunning(requestId) {
      attempts.get(requestId).status = 'running';
    },
    finishProviderAttempt(input) {
      Object.assign(attempts.get(input.request_id), input);
      return attempts.get(input.request_id);
    },
    getProviderAttempt(requestId) { return attempts.get(requestId) || null; },
    recordInferenceInvocation(input) {
      invocations.set(input.request_id, { ...input });
      return invocations.get(input.request_id);
    },
    confirmProviderAttemptBackendIdle(requestId) {
      const attempt = attempts.get(requestId);
      if (!attempt || !['dispatching', 'running', 'uncertain'].includes(attempt.status)) return null;
      Object.assign(attempt, { status: 'cancelled', error_code: 'backend_idle_confirmed' });
      const invocation = invocations.get(requestId);
      if (invocation) Object.assign(invocation, { status: 'cancelled', error_code: 'backend_idle_confirmed' });
      return attempt;
    },
    countUnresolvedProviderModelAttempts({ provider_id, model_id }) {
      return [...attempts.values()].filter(attempt =>
        attempt.provider_id === provider_id && attempt.model_id === model_id &&
        attempt.status === 'uncertain').length;
    },
    listProviderAttempts() { return [...attempts.values()]; },
  };
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(req) {
      starts += 1;
      if (starts === 1) {
        return {
          events: (async function* () { await new Promise(() => {}); })(),
          async cancel() { return false; },
          async close() { return true; },
          async waitForBackendIdle() {
            waitCalls += 1;
            if (waitCalls === 1) {
              markWatcherStarted();
              return false;
            }
            if (waitCalls === 2) markRetryWatcherStarted();
            return backendIdle;
          },
        };
      }
      return {
        events: (async function* () {
          yield event(req.request_id, 1, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage,
    idleTimeoutMs: 20,
  });
  broker.backendConfirmationRetryDelayMs = 1;
  broker.setProviderIdleConfirmedHandler(async () => { confirmations += 1; });
  await assert.rejects(
    broker.execute(request({ request_id: 'late-broker-uncertain' })),
    error => error.code === 'inference_cancellation_unconfirmed',
  );
  await watcherStarted;
  await retryWatcherStarted;
  resolveBackendIdle(true);
  for (let attempt = 0; attempt < 50 && attempts.get('late-broker-uncertain')?.status !== 'cancelled'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(attempts.get('late-broker-uncertain').status, 'cancelled');
  assert.equal(invocations.get('late-broker-uncertain').status, 'cancelled');
  assert.equal(confirmations, 1);
  assert.ok(waitCalls >= 2, 'a negative observation must not permanently stop recovery');
  const next = await broker.execute(request({ request_id: 'late-broker-next' }));
  assert.equal(next.status, 'completed');
  assert.equal(starts, 2, 'the exact late idle proof permits a new request on the same provider/model lane');
});

test('broker persists content-free invocation metrics with turn, resident, provider, and model identity', async () => {
  const rows = [];
  const storage = { recordInferenceInvocation(row) { rows.push(row); } };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [fakeAdapter({ events: [
      event('req-telemetry', 1, 'content.delta', { text: 'Do not persist this response text.' }),
      event('req-telemetry', 2, 'usage', {
        input_tokens: 12, output_tokens: 3, total_tokens: 15,
        cached_input_tokens: 2, reasoning_tokens: 1, duration_ms: 420,
      }),
      event('req-telemetry', 3, 'completed', { finish_reason: 'stop' }),
    ] })],
    storage,
  });
  const result = await broker.execute(request({ request_id: 'req-telemetry' }));
  assert.equal(result.status, 'completed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].request_id, 'req-telemetry');
  assert.equal(rows[0].turn_id, 'turn-1');
  assert.equal(rows[0].resident_id, 'resident-1');
  assert.equal(rows[0].provider_id, 'fake');
  assert.equal(rows[0].model_id, 'fake-model');
  assert.equal(rows[0].status, 'completed');
  assert.equal(rows[0].input_tokens, 12);
  assert.equal(rows[0].output_tokens, 3);
  assert.equal(rows[0].total_tokens, 15);
  assert.equal(rows[0].cached_input_tokens, 2);
  assert.equal(rows[0].reasoning_tokens, 1);
  assert.equal(rows[0].provider_duration_ms, 420);
  assert.equal(Number.isFinite(rows[0].wall_duration_ms), true);
  assert.equal(Number.isFinite(rows[0].time_to_first_content_ms), true);
  assert.equal(rows[0].dispatched_at !== null, true);
  assert.equal(JSON.stringify(rows[0]).includes('Do not persist this response text.'), false);
});

test('broker records provider failures and telemetry storage failures do not alter inference outcomes', async () => {
  const rows = [];
  const storage = { recordInferenceInvocation(row) { rows.push(row); throw new Error('telemetry unavailable'); } };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [fakeAdapter({ events: [
      event('req-failed-telemetry', 1, 'failed', { code: 'backend_error', message: 'private provider detail', retryable: false }),
    ] })],
    storage,
  });
  await assert.rejects(broker.execute(request({ request_id: 'req-failed-telemetry' })), error => error.code === 'backend_error');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].error_code, 'backend_error');
  assert.equal(JSON.stringify(rows[0]).includes('private provider detail'), false);
});

test('broker invokes the House dispatch marker exactly once after validation and before provider start', async () => {
  const scheduler = new InferenceScheduler();
  let marked = false;
  let starts = 0;
  const adapter = fakeAdapter({
    onStart: () => {
      starts++;
      assert.equal(marked, true, 'House dispatch marker must precede provider start');
    },
  });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const result = await broker.execute(request(), {
    onDispatch() {
      assert.equal(marked, false);
      marked = true;
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(marked, true);
  assert.equal(starts, 1);
});

test('broker does not mark dispatch when validation or the dispatch gate fails', async () => {
  const scheduler = new InferenceScheduler();
  let starts = 0;
  let dispatches = 0;
  const broker = new HouseInferenceBroker({
    scheduler,
    adapters: [fakeAdapter({ onStart: () => starts++ })],
  });
  await assert.rejects(
    broker.execute(request({ model: { provider_id: 'missing', model_id: 'x' } }), {
      onDispatch() { dispatches++; },
    }),
    /No inference adapter/,
  );
  await assert.rejects(
    broker.execute(request(), {
      onDispatch() {
        dispatches++;
        throw new Error('House dispatch gate rejected the turn');
      },
    }),
    /House dispatch gate rejected/,
  );
  assert.equal(dispatches, 1);
  assert.equal(starts, 0);
  assert.equal(scheduler.getStats().active, 0);
});

test('broker admits through the shared scheduler and forwards normalized fake events', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [fakeAdapter()] });
  const received = [];
  const result = await broker.execute(request(), { onEvent: event => received.push(event) });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.events.map(item => item.type), ['content.delta', 'completed']);
  assert.deepEqual(received, result.events);
  assert.deepEqual(scheduler.getStats(), { maxConcurrent: 1, active: 0, queued: 0, closed: false });
});

test('broker serializes requests through the same scheduler and releases permits', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  let active = 0;
  let maximum = 0;
  const adapter = fakeAdapter({
    onStart: () => { active++; maximum = Math.max(maximum, active); },
  });
  const original = adapter.startInference.bind(adapter);
  adapter.startInference = async req => {
    const handle = await original(req);
    const source = handle.events;
    return {
      ...handle,
      events: (async function* () {
        await new Promise(resolve => setTimeout(resolve, 15));
        try { yield* source; } finally { active--; }
      })(),
    };
  };
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const [a, b] = await Promise.all([
    broker.execute(request({ request_id: 'req-a' })),
    broker.execute(request({ request_id: 'req-b' })),
  ]);
  assert.equal(a.status, 'completed');
  assert.equal(b.status, 'completed');
  assert.equal(maximum, 1);
  assert.equal(scheduler.getStats().active, 0);
});

test('broker rejects expired requests before admission and never dispatches them', async () => {
  const scheduler = new InferenceScheduler();
  let starts = 0;
  const broker = new HouseInferenceBroker({ scheduler, adapters: [fakeAdapter({ onStart: () => starts++ })] });
  await assert.rejects(
    broker.execute(request({ deadline_at: new Date(Date.now() - 1000).toISOString() })),
    error => error.code === 'inference_cancelled_before_dispatch',
  );
  assert.equal(starts, 0);
  assert.equal(scheduler.getStats().active, 0);
});

test('broker rejects queued requests when their caller cancels before dispatch', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const blocker = await scheduler.acquire();
  let starts = 0;
  const broker = new HouseInferenceBroker({ scheduler, adapters: [fakeAdapter({ onStart: () => starts++ })] });
  const controller = new AbortController();
  const pending = broker.execute(request({ signal: controller.signal }));
  controller.abort(new Error('owner cancelled'));
  await assert.rejects(pending, error => error.code === 'inference_cancelled_before_dispatch');
  blocker();
  assert.equal(starts, 0);
  assert.equal(scheduler.getStats().active, 0);
});

test('broker cooperative yield cancels queued admission but never an active provider request', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const blocker = await scheduler.acquire();
  let starts = 0;
  const broker = new HouseInferenceBroker({
    scheduler,
    adapters: [fakeAdapter({ onStart: () => starts++ })],
  });
  const queuedYield = new AbortController();
  const yielded = new Error('owner interaction requested a safe Dreaming yield');
  yielded.code = 'house_cooperative_yield';
  yielded.houseCooperativeYield = true;
  const pending = broker.execute(request({ request_id: 'queued-dream-yield' }), {
    queueSignal: queuedYield.signal,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduler.getStats().queued, 1);
  queuedYield.abort(yielded);
  await assert.rejects(pending, error => error === yielded);
  assert.equal(starts, 0, 'a yielded queued request must never reach the provider');
  blocker();
  assert.deepEqual(scheduler.getStats(), {
    maxConcurrent: 1, active: 0, queued: 0, closed: false,
  });

  const activeYield = new AbortController();
  const activeBroker = new HouseInferenceBroker({
    scheduler,
    adapters: [fakeAdapter({
      onStart: () => activeYield.abort(yielded),
    })],
  });
  const activeResult = await activeBroker.execute(
    request({ request_id: 'active-dream-yield' }),
    { queueSignal: activeYield.signal },
  );
  assert.equal(activeResult.status, 'completed',
    'a yield arriving after provider dispatch must not abort the active request');
  assert.equal(scheduler.getStats().active, 0);
  scheduler.close();
});

test('broker requires a terminal event and propagates normalized backend failures', async () => {
  const scheduler = new InferenceScheduler();
  const noTerminal = new HouseInferenceBroker({
    scheduler,
    adapters: [fakeAdapter({ events: [event('req-1', 1, 'content.delta', { text: 'partial' })] })],
  });
  await assert.rejects(noTerminal.execute(request()), /without a terminal event/);

  const failed = new HouseInferenceBroker({
    scheduler,
    adapters: [fakeAdapter({ events: [event('req-1', 1, 'failed', {
      code: 'backend_error', message: 'Model failed', retryable: true,
    })] })],
  });
  await assert.rejects(failed.execute(request()), error =>
    error.code === 'backend_error' && error.retryable === true &&
    error.inferenceResult.status === 'failed',
  );
  assert.equal(scheduler.getStats().active, 0);
});

test('broker awaits adapter cleanup and retries adapters that fail to close', async () => {
  let closeCalls = 0;
  let shouldFail = true;
  const adapter = fakeAdapter();
  adapter.close = async () => {
    closeCalls += 1;
    if (shouldFail) throw new Error('dispatcher close failed');
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  await assert.rejects(broker.close(), /One or more inference adapters failed to close/);
  assert.equal(broker.closed, true);
  assert.equal(broker.getStats().registered_providers, 1);

  shouldFail = false;
  assert.equal(await broker.close(), true);
  assert.equal(closeCalls, 2);
  assert.equal(broker.getStats().registered_providers, 0);
});

test('broker rejects unknown providers, duplicate adapters and registration after close', async () => {
  const scheduler = new InferenceScheduler();
  const adapter = fakeAdapter();
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  assert.throws(() => broker.registerAdapter(adapter), /already registered/);
  await assert.rejects(broker.execute(request({ model: { provider_id: 'missing', model_id: 'x' } })), /No inference adapter/);
  await broker.close();
  assert.throws(() => broker.registerAdapter(fakeAdapter()), /closed/);
  assert.equal(broker.getStats().registered_providers, 0);
});


test('broker enforces a deadline during streaming and requires confirmed backend cancellation', async () => {
  const scheduler = new InferenceScheduler();
  let cancelled = 0;
  let closed = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference() {
      return {
        events: (async function* () {
          await new Promise(() => {});
        })(),
        async cancel() { cancelled++; return true; },
        async close() { closed++; return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  const result = await broker.execute(request({
    deadline_at: new Date(Date.now() + 20).toISOString(),
  }));
  assert.equal(result.status, 'cancelled');
  assert.equal(result.terminal.data.confirmed, true);
  assert.equal(cancelled, 1);
  assert.equal(closed, 1);
  assert.equal(scheduler.getStats().active, 0);
});

test('broker reports dispatched cancellation as uncertain when backend does not confirm', async () => {
  const scheduler = new InferenceScheduler();
  let closed = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference() {
      return {
        events: (async function* () { await new Promise(() => {}); })(),
        async cancel() { return false; },
        async close() { closed++; return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter] });
  await assert.rejects(
    broker.execute(request({ deadline_at: new Date(Date.now() + 20).toISOString() })),
    error => error.code === 'inference_cancellation_unconfirmed' && error.cancellationConfirmed === false,
  );
  assert.equal(closed, 1);
  assert.equal(scheduler.getStats().active, 0);
});

test('broker quarantines only the uncertain provider/model lane until exact owner idle review', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 2 });
  const attempts = new Map();
  const reviews = new Map();
  const invocationRows = [];
  let starts = 0;
  const storage = {
    beginProviderAttempt(row) {
      attempts.set(row.request_id, { ...row, status: 'dispatching' });
    },
    markProviderAttemptRunning(requestId) {
      const row = attempts.get(requestId);
      if (row) row.status = 'running';
    },
    finishProviderAttempt(row) {
      const attempt = attempts.get(row.request_id);
      if (!attempt) throw new Error('missing provider attempt');
      attempt.status = row.status;
      attempt.error_code = row.error_code;
    },
    countUnresolvedProviderModelAttempts({ provider_id, model_id }) {
      return [...attempts.values()].filter(attempt =>
        attempt.provider_id === provider_id &&
        attempt.model_id === model_id &&
        attempt.status === 'uncertain' &&
        reviews.get(attempt.request_id) !== 'confirmed_provider_idle'
      ).length;
    },
    recordInferenceInvocation(row) {
      invocationRows.push(row);
    },
  };
  const residencyManager = new ModelResidencyManager();
  let modelRetentionCalls = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async retainModel() {
      modelRetentionCalls++;
      return { retained: true };
    },
    async startInference(req) {
      starts++;
      if (req.request_id === 'uncertain-lane-request') {
        return {
          events: (async function* () { await new Promise(() => {}); })(),
          async cancel() { return false; },
          async close() { return true; },
        };
      }
      return {
        events: (async function* () {
          yield event(req.request_id, 1, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler, adapters: [adapter], storage, residencyManager, idleTimeoutMs: 20,
  });

  await assert.rejects(
    broker.execute(request({ request_id: 'uncertain-lane-request' })),
    error => error.code === 'inference_cancellation_unconfirmed',
  );
  assert.equal(attempts.get('uncertain-lane-request')?.status, 'uncertain');
  assert.equal(
    residencyManager.isModelActive('fake/fake-model'),
    true,
    'uncertain backend execution remains active in House residency accounting',
  );

  const deferredLease = await broker.requestResidencyLease({
    modelKey: 'fake/fake-model',
    residentId: 'another-resident',
    reason: 'Must not mutate a model whose prior provider request is uncertain',
    expectedReturnMs: 5000,
  });
  assert.equal(deferredLease.granted, false);
  assert.equal(deferredLease.reason, 'provider_outcome_uncertain');
  assert.equal(modelRetentionCalls, 0, 'an uncertain model must not receive keep-alive/load/unload requests or a warm lease');

  // Simulate a House process restart: in-memory active state is gone, but the
  // durable provider attempt still prevents a keep-alive or unload operation.
  const restartedBroker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage,
    residencyManager: new ModelResidencyManager(),
  });
  const restartLease = await restartedBroker.requestResidencyLease({
    modelKey: 'fake/fake-model',
    residentId: 'resident-after-restart',
    reason: 'Provider activity remains uncertain after House restart',
    expectedReturnMs: 5000,
  });
  assert.equal(restartLease.granted, false);
  assert.equal(restartLease.reason, 'provider_outcome_uncertain');
  assert.equal(modelRetentionCalls, 0, 'durable quarantine must also block provider lifecycle operations after restart');

  await assert.rejects(
    broker.execute(request({ request_id: 'blocked-same-lane' })),
    error => error.code === 'inference_provider_model_quarantined',
  );
  assert.equal(starts, 1, 'a quarantined lane must not reach the provider');
  assert.equal(
    invocationRows.find(row => row.request_id === 'blocked-same-lane')?.status,
    'not_dispatched',
  );

  reviews.set('uncertain-lane-request', 'confirmed_provider_idle');
  const warmAfterReview = await broker.requestResidencyLease({
    modelKey: 'fake/fake-model',
    residentId: 'resident-after-review',
    reason: 'Warm the model after exact idle confirmation',
    expectedReturnMs: 5000,
  });
  assert.equal(warmAfterReview.granted, true);
  assert.equal(warmAfterReview.retention, 'provider_confirmed');
  assert.equal(modelRetentionCalls, 1,
    'the owner review should release the retained active marker and permit warm residency without another inference');

  const otherModel = await broker.execute(request({
    request_id: 'other-model-remains-available',
    model: { provider_id: 'fake', model_id: 'other-model' },
  }));
  assert.equal(otherModel.status, 'completed');
  assert.equal(starts, 2, 'a different model lane remains eligible');

  const resumed = await broker.execute(request({ request_id: 'same-lane-after-review' }));
  assert.equal(resumed.status, 'completed');
  assert.equal(starts, 3, 'the exact provider/model lane reopens after owner confirmation');
  assert.equal(scheduler.getStats().active, 0);
  assert.equal(residencyManager.isModelActive('fake/fake-model'), false,
    'the retained residency marker clears after exact idle confirmation and a new terminal request');
});

test('queued model retention rechecks quarantine before calling the provider', async () => {
  let unresolvedAttempts = 0;
  let retentionCalls = 0;
  let releaseFirstRetention;
  let notifyFirstRetentionStarted;
  const firstRetentionStarted = new Promise(resolve => { notifyFirstRetentionStarted = resolve; });
  const firstRetentionGate = new Promise(resolve => { releaseFirstRetention = resolve; });
  const storage = {
    countUnresolvedProviderModelAttempts() { return unresolvedAttempts; },
    recordInferenceInvocation() {},
  };
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference() {
      throw new Error('Inference is not part of the retention-queue test');
    },
    async retainModel() {
      retentionCalls++;
      if (retentionCalls === 1) {
        notifyFirstRetentionStarted();
        await firstRetentionGate;
      }
      return { retained: true };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    storage,
    residencyManager: new ModelResidencyManager(),
  });

  const first = broker.setResidentAwake({
    residentId: 'resident-a', modelKey: 'fake/model-a',
  });
  await firstRetentionStarted;
  const queued = broker.setResidentAwake({
    residentId: 'resident-b', modelKey: 'fake/model-a',
  });

  // The second retain passed its initial safety check but is waiting behind
  // the first provider operation. A new uncertainty must stop it at execution.
  unresolvedAttempts = 1;
  releaseFirstRetention();
  const [firstResult, queuedResult] = await Promise.all([first, queued]);

  assert.equal(firstResult.retained, true);
  assert.equal(queuedResult.retained, false);
  assert.equal(retentionCalls, 1, 'the queued provider retain must be suppressed by the recheck');
});

test('broker rechecks provider/model quarantine after an awaited dispatch observer', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 2 });
  const attempts = new Map();
  let starts = 0;
  const storage = {
    beginProviderAttempt(row) {
      attempts.set(row.request_id, { ...row, status: 'dispatching' });
    },
    markProviderAttemptRunning(requestId) {
      const row = attempts.get(requestId);
      if (row) row.status = 'running';
    },
    finishProviderAttempt(row) {
      const attempt = attempts.get(row.request_id);
      if (!attempt) throw new Error('missing provider attempt');
      attempt.status = row.status;
      attempt.error_code = row.error_code;
    },
    countUnresolvedProviderModelAttempts({ provider_id, model_id }) {
      return [...attempts.values()].filter(attempt =>
        attempt.provider_id === provider_id &&
        attempt.model_id === model_id &&
        attempt.status === 'uncertain'
      ).length;
    },
    recordInferenceInvocation() {},
  };
  let releaseObserver;
  let notifyObserverStarted;
  const observerStarted = new Promise(resolve => { notifyObserverStarted = resolve; });
  const observerGate = new Promise(resolve => { releaseObserver = resolve; });
  let notifyFirstStarted;
  const firstStarted = new Promise(resolve => { notifyFirstStarted = resolve; });

  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(req) {
      starts++;
      if (req.request_id === 'first-uncertain-request') {
        notifyFirstStarted();
        return {
          events: (async function* () { await new Promise(() => {}); })(),
          async cancel() { return false; },
          async close() { return true; },
        };
      }
      return {
        events: (async function* () {
          yield event(req.request_id, 1, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler, adapters: [adapter], storage, idleTimeoutMs: 30,
  });

  const first = broker.execute(request({ request_id: 'first-uncertain-request' }));
  await firstStarted;
  const racing = broker.execute(request({ request_id: 'waiting-at-dispatch-observer' }), {
    onDispatch: async () => {
      notifyObserverStarted();
      await observerGate;
    },
  });
  await observerStarted;

  await assert.rejects(first, error =>
    error.code === 'inference_cancellation_unconfirmed');
  releaseObserver();
  await assert.rejects(racing, error =>
    error.code === 'inference_provider_model_quarantined');

  assert.equal(starts, 1, 'the waiting request must be stopped before provider dispatch');
  assert.equal(attempts.get('waiting-at-dispatch-observer')?.status, 'not_dispatched');
  assert.equal(scheduler.getStats().active, 0);
});

test('broker borrows coordinator admission without acquiring a second scheduler permit', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new (await import('../src/turn/turn-coordinator.js')).HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [fakeAdapter()] });
  await coordinator.runTurn({ turnId: 'borrow-turn', residentId: 'resident-1' }, async context => {
    assert.equal(scheduler.getStats().active, 1);
    const result = await broker.execute(request(), {
      admissionLease: context.inferenceAdmission,
      onEvent: () => assert.equal(scheduler.getStats().active, 1),
    });
    assert.equal(result.status, 'completed');
    assert.equal(scheduler.getStats().active, 0, 'broker releases the transferred permit');
  });
  assert.equal(scheduler.getStats().active, 0, 'coordinator fallback release is idempotent');
});

test('broker rejects a reused coordinator admission lease', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new (await import('../src/turn/turn-coordinator.js')).HouseTurnCoordinator({ inferenceScheduler: scheduler });
  const broker = new HouseInferenceBroker({ scheduler, adapters: [fakeAdapter()] });
  await coordinator.runTurn({ turnId: 'reuse-turn', residentId: 'resident-1' }, async context => {
    await broker.execute(request(), { admissionLease: context.inferenceAdmission });
    await assert.rejects(
      broker.execute(request({ request_id: 'second' }), { admissionLease: context.inferenceAdmission }),
      /already been claimed/,
    );
  });
  assert.equal(scheduler.getStats().active, 0);
});

test('broker reports scheduler waiting, admission, and dispatch boundaries', async () => {
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [fakeAdapter()],
  });
  const phases = [];
  await broker.execute(request(), {
    onAdmissionState: state => phases.push(state),
    onDispatch: () => phases.push('dispatch'),
  });
  assert.deepEqual(phases, ['waiting', 'admitted', 'dispatch']);
});

test('broker detects an inactive provider stream and preserves cancellation uncertainty', async () => {
  let cancelled = 0;
  let closed = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference() {
      return {
        events: (async function* () { await new Promise(() => {}); })(),
        async cancel() { cancelled++; return false; },
        async close() { closed++; return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    idleTimeoutMs: 20,
  });
  await assert.rejects(
    broker.execute(request()),
    error => error.code === 'inference_cancellation_unconfirmed' &&
      error.cancellationConfirmed === false &&
      /no provider activity for 20ms/.test(error.message),
  );
  assert.equal(cancelled, 1);
  assert.equal(closed, 1);
  assert.equal(broker.getStats().scheduler.active, 0);
});

test('broker treats private thinking tokens as provider activity before visible content', async () => {
  const requestId = 'thinking-activity-keeps-provider-request-alive';
  let cancelled = 0;
  let closed = 0;
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference() {
      return {
        events: (async function* () {
          for (let sequence = 1; sequence <= 5; sequence++) {
            await new Promise(resolve => setTimeout(resolve, 8));
            yield event(requestId, sequence, 'activity', { kind: 'thinking' });
          }
          yield event(requestId, 6, 'content.delta', { text: 'Eventually finished.' });
          yield event(requestId, 7, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { cancelled++; return false; },
        async close() { closed++; return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    idleTimeoutMs: 25,
  });
  const result = await broker.execute(request({ request_id: requestId }));
  assert.equal(result.status, 'completed');
  assert.equal(result.events.filter(item => item.type === 'activity').length, 5);
  assert.equal(result.events.filter(item => item.type === 'content.delta').length, 1);
  assert.equal(cancelled, 0);
  assert.equal(closed, 1);
});

test('broker resets provider inactivity timeout when content arrives', async () => {
  const requestId = 'content-resets-progress-timeout';
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference() {
      return {
        events: (async function* () {
          for (let sequence = 1; sequence <= 3; sequence++) {
            await new Promise(resolve => setTimeout(resolve, 10));
            yield event(requestId, sequence, 'content.delta', { text: `Part ${sequence}. ` });
          }
          yield event(requestId, 4, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { return false; },
        async close() { return true; },
      };
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    idleTimeoutMs: 20,
  });
  const result = await broker.execute(request({ request_id: requestId }));
  assert.equal(result.status, 'completed');
  assert.equal(result.events.filter(item => item.type === 'content.delta').length, 3);
});


test('resident rest reconciliation suppresses repeated releases for a model confirmed unloaded', async () => {
  const residencyManager = {
    beginInference() {},
    endInference() {},
    requestLease() { return { granted: false }; },
    getKeepAlive() { return '0'; },
    getResidentHolds() { return []; },
    setResidentAsleep() { return true; },
    isModelActive() { return false; },
  };
  let releaseCalls = 0;
  const adapter = fakeAdapter();
  adapter.retainModel = async () => {
    releaseCalls += 1;
    return { retained: false, reason: 'model_not_loaded' };
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    residencyManager,
  });

  await broker.setResidentAsleep('resident-a', 'fake/fake-model');
  await broker.setResidentAsleep('resident-b', 'fake/fake-model');
  assert.equal(releaseCalls, 1, 'one cold-model check should cover residents sharing the same model');
});


test('cold-model observation expires and permits a fresh provider release check', async () => {
  const residencyManager = {
    beginInference() {}, endInference() {}, requestLease() { return { granted: false }; },
    getKeepAlive() { return '0'; }, getResidentHolds() { return []; },
    setResidentAsleep() { return true; }, isModelActive() { return false; },
  };
  let releaseCalls = 0;
  const adapter = fakeAdapter();
  adapter.retainModel = async () => {
    releaseCalls++;
    return { retained: false, reason: 'model_not_loaded' };
  };
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter], residencyManager });
  broker.knownUnloadedModels.set('fake/fake-model', Date.now() - 1);

  await broker.setResidentAsleep('resident-a', 'fake/fake-model');
  assert.equal(releaseCalls, 1);
});

test('GPU OOM defers model discard until other same-model inferences are idle', async () => {
  const scheduler = new InferenceScheduler({ maxConcurrent: 2 });
  const residencyManager = new ModelResidencyManager();
  residencyManager.setResidentAwake('resident-1', 'fake/fake-model');
  let markLiveStarted;
  const liveStarted = new Promise(resolve => { markLiveStarted = resolve; });
  let finishLive;
  const liveGate = new Promise(resolve => { finishLive = resolve; });
  const retentionCalls = [];
  const adapter = {
    providerId: 'fake',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async startInference(req) {
      if (req.request_id === 'req-oom') {
        return {
          events: (async function* () {
            yield event(req.request_id, 1, 'failed', {
              code: 'inference_gpu_out_of_memory',
              message: 'GPU memory exhausted',
              retryable: false,
            });
          })(),
          async cancel() { return true; },
          async close() { return true; },
        };
      }
      markLiveStarted();
      return {
        events: (async function* () {
          await liveGate;
          yield event(req.request_id, 1, 'content.delta', { text: 'Still running.' });
          yield event(req.request_id, 2, 'completed', { finish_reason: 'stop' });
        })(),
        async cancel() { return true; },
        async close() { return true; },
      };
    },
    async retainModel(_modelId, keepAlive) {
      retentionCalls.push(keepAlive);
      return { retained: true, keep_alive: keepAlive };
    },
  };
  const broker = new HouseInferenceBroker({ scheduler, adapters: [adapter], residencyManager });

  const liveRequest = broker.execute(request({ request_id: 'req-live' }));
  await liveStarted;
  await assert.rejects(
    broker.execute(request({ request_id: 'req-oom' })),
    error => error.code === 'inference_gpu_out_of_memory',
  );
  assert.deepEqual(retentionCalls, [],
    'the OOM cannot unload a model while another inference is actively using it');

  finishLive();
  const liveResult = await liveRequest;
  assert.equal(liveResult.status, 'completed');
  assert.deepEqual(retentionCalls, [0],
    'the pending OOM discard runs before ordinary awake-resident retention');
  assert.equal(residencyManager.getResidentHolds().length, 1,
    'the resident assignment remains intact after the provider allocation is discarded');
});

test('inference dispatch invalidates a cached cold-model observation', async () => {
  const residencyManager = {
    beginInference() {}, endInference() {}, requestLease() { return { granted: false }; },
    getKeepAlive() { return '0'; }, getResidentHolds() { return []; },
    setResidentAsleep() { return true; }, isModelActive() { return false; },
  };
  let releaseCalls = 0;
  const adapter = fakeAdapter();
  adapter.retainModel = async (_model, keepAlive) => {
    if (keepAlive === 0) releaseCalls++;
    return keepAlive === 0
      ? { retained: false, reason: 'model_not_loaded' }
      : { retained: true };
  };
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter], residencyManager });
  broker.knownUnloadedModels.set('fake/fake-model', Date.now() + 30_000);

  const result = await broker.execute(request());
  assert.equal(result.status, 'completed');
  await broker.setResidentAsleep('resident-a', 'fake/fake-model');
  assert.equal(releaseCalls, 1, 'rest reconciliation should re-check after inference loaded the model');
});

test('a granted residency lease invalidates a cached cold-model observation', async () => {
  const residencyManager = {
    beginInference() {}, endInference() {},
    requestLease() { return { granted: true, lease: { id: 'lease-1', remaining_ms: 30_000 } }; },
    releaseLease() {},
    getKeepAlive() { return '0'; }, getResidentHolds() { return []; },
    setResidentAsleep() { return true; }, isModelActive() { return false; },
  };
  const retentionCalls = [];
  const adapter = fakeAdapter();
  adapter.retainModel = async (_model, keepAlive) => {
    retentionCalls.push(keepAlive);
    return keepAlive === 0
      ? { retained: false, reason: 'model_not_loaded' }
      : { retained: true };
  };
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter], residencyManager });
  broker.knownUnloadedModels.set('fake/fake-model', Date.now() + 30_000);

  const lease = await broker.requestResidencyLease({
    modelKey: 'fake/fake-model', residentId: 'resident-a', reason: 'test lease',
  });
  assert.equal(lease.granted, true);
  await broker.setResidentAsleep('resident-a', 'fake/fake-model');
  assert.deepEqual(retentionCalls, ['30s', 0]);
});


test('waking a resident invalidates a cached cold-model observation', async () => {
  // Use the real policy so waking a resident produces the normal-mode -1 hold.
  const residencyManager = new ModelResidencyManager();
  const retentionCalls = [];
  const adapter = fakeAdapter();
  adapter.retainModel = async (_model, keepAlive) => {
    retentionCalls.push(keepAlive);
    return { retained: true };
  };
  const broker = new HouseInferenceBroker({ scheduler: new InferenceScheduler(), adapters: [adapter], residencyManager });
  broker.knownUnloadedModels.set('fake/fake-model', Date.now() + 30_000);

  await broker.setResidentAwake({ residentId: 'resident-a', modelKey: 'fake/fake-model' });
  await broker.setResidentAsleep('resident-a', 'fake/fake-model');
  assert.deepEqual(retentionCalls, [-1, 0]);
});

test('broker reconciles only idle unleased resident holds and refuses new leases under pressure', async () => {
  const retentionCalls = [];
  const adapter = {
    ...fakeAdapter(),
    providerId: 'ollama',
    async retainModel(modelId, keepAlive) {
      retentionCalls.push({ modelId, keepAlive });
      return { retained: true, model: modelId, keep_alive: keepAlive };
    },
  };
  const residencyManager = new ModelResidencyManager();
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
    residencyManager,
  });

  residencyManager.setResidentAwake('resident-a', 'ollama/model-a');
  residencyManager.setResidentAwake('resident-b', 'ollama/model-b');
  residencyManager.setResidentAwake('resident-c', 'ollama/model-c');
  const existingLease = residencyManager.requestLease({
    modelKey: 'ollama/model-b',
    residentId: 'handoff-owner',
    reason: 'Preserve this model until handoff returns',
    expectedReturnMs: 60_000,
  });
  assert.equal(existingLease.granted, true);
  residencyManager.beginInference('ollama/model-c', 'active-model-c');

  const constrained = await broker.applyResourceDecision({ mode: 'constrained' });
  assert.equal(constrained.mode, 'constrained');
  assert.equal(constrained.reconciled_models, 1);
  assert.equal(constrained.protected_lease_models, 1);
  assert.equal(constrained.deferred_active_models, 1);
  assert.deepEqual(retentionCalls, [{ modelId: 'model-a', keepAlive: '30s' }]);

  const denied = await broker.requestResidencyLease({
    modelKey: 'ollama/model-d',
    residentId: 'resident-d',
    reason: 'Additional temporary model',
    expectedReturnMs: 30_000,
  });
  assert.equal(denied.granted, false);
  assert.equal(denied.reason, 'resource_pressure_constrained');
  assert.equal(retentionCalls.length, 1, 'denied leases do not call provider retention');

  residencyManager.endInference('active-model-c');
  const critical = await broker.applyResourceDecision({ mode: 'critical' });
  assert.equal(critical.reconciled_models, 2);
  assert.equal(critical.protected_lease_models, 1);
  assert.deepEqual(retentionCalls.slice(1), [
    { modelId: 'model-a', keepAlive: 0 },
    { modelId: 'model-c', keepAlive: 0 },
  ]);
  assert.ok(!retentionCalls.some(call => call.modelId === 'model-b' && call.keepAlive === 0),
    'an unexpired temporary lease is never unloaded by pressure reconciliation');

  let releaseConstrained;
  const constrainedGate = new Promise(resolve => { releaseConstrained = resolve; });
  let markConstrainedStarted;
  const constrainedStarted = new Promise(resolve => { markConstrainedStarted = resolve; });
  const orderedCalls = [];
  const orderedAdapter = {
    ...fakeAdapter(),
    providerId: 'ollama',
    async retainModel(modelId, keepAlive) {
      orderedCalls.push(keepAlive);
      if (keepAlive === '30s') {
        markConstrainedStarted();
        await constrainedGate;
      }
      return { retained: true };
    },
  };
  const orderedManager = new ModelResidencyManager();
  orderedManager.setResidentAwake('resident-order', 'ollama/model-order');
  const orderedBroker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [orderedAdapter],
    residencyManager: orderedManager,
  });
  const constrainedPass = orderedBroker.applyResourceDecision({ mode: 'constrained' });
  await constrainedStarted;
  assert.deepEqual(orderedCalls, ['30s']);
  const criticalPass = orderedBroker.applyResourceDecision({ mode: 'critical' });
  releaseConstrained();
  await Promise.all([constrainedPass, criticalPass]);
  assert.deepEqual(orderedCalls, ['30s', 0],
    'a delayed constrained keep-alive update cannot overwrite a newer critical unload');
});



test('resident model handoff selects a different model and honors excluded capabilities', async () => {
  const adapter = {
    providerId: 'ollama',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async listModels() {
      return [
        {
          provider_id: 'ollama', model_id: 'qwen3-coder-next:latest',
          capabilities: ['completion', 'tools', 'thinking'], loaded: true, size_bytes: 8_000,
        },
        {
          provider_id: 'ollama', model_id: 'gemma3:4b',
          capabilities: ['completion', 'vision'], loaded: true, size_bytes: 4_000,
        },
        {
          provider_id: 'ollama', model_id: 'qwen3:0.6b',
          capabilities: ['completion', 'tools', 'thinking'], loaded: false, size_bytes: 750,
        },
      ];
    },
    async retainModel() {
      return { retained: true };
    },
    async startInference() {
      throw new Error('This test exercises model selection only.');
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  const result = await broker.prepareResidentModelHandoff({
    residentId: 'jarvis',
    fromModel: 'ollama/qwen3-coder-next:latest',
    requiredCapabilities: ['completion'],
    excludedCapabilities: ['vision'],
    reason: 'Test a different non-vision text model.',
  });

  assert.equal(result.switched, true);
  assert.equal(result.selected_model.model_id, 'qwen3:0.6b');
  assert.deepEqual(result.selected_capabilities, ['completion', 'tools', 'thinking']);
  assert.deepEqual(result.excluded_capabilities, ['vision']);
  assert.notEqual(result.selected_model.model_id, 'qwen3-coder-next:latest');
});

test('resident model handoff rejects an explicitly selected model with an excluded capability', async () => {
  const adapter = {
    providerId: 'ollama',
    contractVersion: INFERENCE_ADAPTER_CONTRACT_VERSION,
    async listModels() {
      return [{
        provider_id: 'ollama', model_id: 'gemma3:4b',
        capabilities: ['completion', 'vision'], loaded: true, size_bytes: 4_000,
      }];
    },
    async startInference() {
      throw new Error('This test exercises model selection only.');
    },
  };
  const broker = new HouseInferenceBroker({
    scheduler: new InferenceScheduler(),
    adapters: [adapter],
  });

  await assert.rejects(
    broker.prepareResidentModelHandoff({
      residentId: 'jarvis',
      fromModel: 'ollama/qwen3-coder-next:latest',
      model: 'ollama/gemma3:4b',
      excludedCapabilities: ['vision'],
    }),
    /Selected model declares excluded capabilities: vision/,
  );
});
