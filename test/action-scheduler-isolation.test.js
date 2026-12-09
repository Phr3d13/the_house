import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionScheduler } from '../src/action/scheduler.js';
import { ToolExecutor } from '../src/tool/executor.js';

function createRegistry() {
  const calls = [];
  let due = [];
  return {
    calls,
    isInitialized: true,
    setDue(schedules) { due = schedules; },
    getDueSchedules() {
      const result = due;
      due = [];
      return result;
    },
    async incrementTriggerCount(id) { calls.push(['incrementTriggerCount', id]); },
    async createSchedule(value) { calls.push(['createSchedule', value]); return value; },
    async updateSchedule(id, value) { calls.push(['updateSchedule', id, value]); return { id, ...value }; },
    async deleteSchedule(id) { calls.push(['deleteSchedule', id]); return true; },
    getAllSchedules() { calls.push(['getAllSchedules']); return []; },
    getSchedulesForResident(id) { calls.push(['getSchedulesForResident', id]); return []; },
    getStats() { calls.push(['getStats']); return { total: 0 }; },
  };
}

test('scheduler uses its injected registry for scheduled triggers and management', async (t) => {
  const registry = createRegistry();
  registry.setDue([{
    id: 'schedule-isolated',
    name: 'isolated',
    residentId: 'resident-a',
    action: { type: 'unknown', payload: {} },
  }]);
  const scheduler = new ActionScheduler({
    scheduleRegistry: registry,
    toolExecutor: { async executeTool() { throw new Error('not used'); } },
  });
  t.after(() => scheduler.stop());

  await scheduler.initialize({ checkIntervalMs: 100000 });
  // The initial due check is asynchronous; wait for its registry write.
  for (let i = 0; i < 20 && !registry.calls.length; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await scheduler.stop();

  assert.deepEqual(registry.calls, [['incrementTriggerCount', 'schedule-isolated']]);
  assert.deepEqual(await scheduler.createSchedule({ name: 'new' }), { name: 'new' });
  await scheduler.updateSchedule('s-1', { enabled: false });
  await scheduler.deleteSchedule('s-1');
  scheduler.getAllSchedules();
  scheduler.getSchedulesForResident('resident-a');
  scheduler.getStats();
  assert.deepEqual(registry.calls.slice(1).map(call => call[0]), [
    'createSchedule', 'updateSchedule', 'deleteSchedule',
    'getAllSchedules', 'getSchedulesForResident', 'getStats',
  ]);
});

test('custom JavaScript actions are refused without evaluating their payload', async () => {
  delete globalThis.__houseCustomActionExecuted;
  const scheduler = new ActionScheduler({ scheduleRegistry: createRegistry() });
  const result = await scheduler.triggerSchedule({
    id: 'schedule-custom',
    name: 'unsafe custom action',
    residentId: 'resident-a',
    action: {
      type: 'custom',
      payload: { code: 'globalThis.__houseCustomActionExecuted = true;' },
    },
  });

  assert.equal(result.success, false);
  assert.match(result.error, /disabled.*secure execution sandbox/i);
  assert.equal(globalThis.__houseCustomActionExecuted, undefined);
});


test('scheduled send-message actions cannot bypass canonical House conversation turns', async () => {
  let runtimeCalls = 0;
  const scheduler = new ActionScheduler({
    scheduleRegistry: createRegistry(),
    runtime: { async sendMessage() { runtimeCalls += 1; return { content: 'must not run' }; } },
  });
  const result = await scheduler.triggerSchedule({
    id: 'schedule-direct-runtime',
    name: 'direct runtime send',
    residentId: 'resident-a',
    action: { type: 'send-message', payload: { message: 'hello', role: 'user' } },
  });

  assert.equal(result.success, false);
  assert.match(result.error, /canonical House conversation pipeline/i);
  assert.equal(runtimeCalls, 0);
});

test('scheduled HTTP actions cannot make arbitrary network requests', async (t) => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('fetch must not be called');
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const scheduler = new ActionScheduler({ scheduleRegistry: createRegistry() });
  const result = await scheduler.triggerSchedule({
    id: 'schedule-http-ssrf',
    name: 'unsafe HTTP request',
    residentId: 'resident-a',
    action: {
      type: 'http-request',
      payload: { url: 'http://127.0.0.1:8080/internal', method: 'GET' },
    },
  });

  assert.equal(result.success, false);
  assert.match(result.error, /capability-scoped network policy/i);
  assert.equal(fetchCalls, 0);
});


test('scheduled tool calls use the schedule resident identity, not a payload override', async () => {
  let invokedResidentId = null;
  const scheduler = new ActionScheduler({
    scheduleRegistry: createRegistry(),
    toolExecutor: {
      async executeTool(toolId, args, residentId) {
        invokedResidentId = residentId;
        return { success: true, data: 'ok', toolId };
      },
    },
  });
  const result = await scheduler.triggerSchedule({
    id: 'schedule-resident-binding',
    name: 'resident-bound tool call',
    residentId: 'resident-owner',
    action: {
      type: 'call-tool',
      payload: {
        toolId: 'builtin-datetime',
        arguments: {},
        residentId: 'resident-spoof',
      },
    },
  });

  assert.equal(result.success, true);
  assert.equal(invokedResidentId, 'resident-owner');
});


test('scheduler shutdown waits for an already accepted manual action', async () => {
  const registry = createRegistry();
  let releaseAction;
  const actionGate = new Promise(resolve => { releaseAction = resolve; });
  let actionCompleted = false;
  const scheduler = new ActionScheduler({
    scheduleRegistry: registry,
    toolExecutor: {
      async executeTool() {
        await actionGate;
        actionCompleted = true;
        return { success: true, data: 'finished' };
      },
    },
  });

  const action = scheduler.triggerSchedule({
    id: 'schedule-drain',
    name: 'long-running action',
    residentId: 'resident-a',
    action: { type: 'call-tool', payload: { toolId: 'test-tool', arguments: {} } },
  });
  await new Promise(resolve => setImmediate(resolve));
  const stopping = scheduler.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actionCompleted, false);

  releaseAction();
  await Promise.all([action, stopping]);
  assert.equal(actionCompleted, true);
  assert.equal(scheduler.activeOperations.size, 0);
});


test('scheduled resident tool calls honor live House capability revocation', async () => {
  let enabled = true;
  const storage = {
    getResident: (id) => ({ id, status: 'active' }),
    isResidentCapabilityEnabled: (_residentId, capability) =>
      capability === 'house_datetime' && enabled,
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({ storage });
  const scheduler = new ActionScheduler({
    scheduleRegistry: createRegistry(),
    toolExecutor: executor,
  });
  const schedule = {
    id: 'schedule-revoked-capability',
    name: 'resident datetime',
    residentId: 'resident-alpha',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime', arguments: {} } },
  };

  const allowed = await scheduler.triggerSchedule(schedule);
  assert.equal(allowed.success, true);

  enabled = false;
  const denied = await scheduler.triggerSchedule(schedule);
  assert.equal(denied.success, false);
  assert.match(denied.error, /disabled or unavailable/);
});
