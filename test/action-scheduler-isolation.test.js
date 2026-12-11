import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionScheduler } from '../src/action/scheduler.js';
import { ScheduleRegistry } from '../src/action/registry.js';
import { validateSchedule } from '../src/action/schemas.js';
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
    async beginTrigger(id, triggerId) {
      calls.push(['beginTrigger', id, triggerId]);
      return { accepted: true };
    },
    async completeTrigger(id, triggerId, result) {
      calls.push(['completeTrigger', id, triggerId, result]);
      return { id, lastTriggerStatus: result?.success === false ? 'failed' : 'completed' };
    },
    async failTrigger(id, triggerId, error) {
      calls.push(['failTrigger', id, triggerId, error]);
      return { id, lastTriggerStatus: 'failed' };
    },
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

  assert.deepEqual(registry.calls.map(call => call[0]), ['beginTrigger', 'completeTrigger']);
  assert.equal(registry.calls[0][1], 'schedule-isolated');
  assert.equal(registry.calls[1][1], 'schedule-isolated');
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


test('recurring schedules follow five-field UTC cron timing instead of firing every check', () => {
  const registry = new ScheduleRegistry();
  const schedule = {
    id: 'schedule-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    residentId: 'resident-a',
    name: 'weekday morning',
    triggerType: 'recurring',
    trigger: '*/15 9-10 * * 1-5',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime', arguments: {} } },
    enabled: true,
    triggerCount: 0,
  };

  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-07T09:15:00.000Z')), true);
  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-07T09:16:00.000Z')), false);
  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-06T09:15:00.000Z')), false);
  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-07T11:15:00.000Z')), false);

  const alreadyTriggered = {
    ...schedule,
    lastTriggeredAt: '2026-12-07T09:15:12.000Z',
  };
  assert.equal(registry.isScheduleDue(alreadyTriggered, new Date('2026-12-07T09:15:59.000Z')), false);
  assert.equal(registry.isScheduleDue(alreadyTriggered, new Date('2026-12-07T09:30:00.000Z')), true);
});

test('recurring schedule validation rejects malformed cron expressions', () => {
  const base = {
    id: 'schedule-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    residentId: 'resident-a',
    name: 'invalid cron',
    triggerType: 'recurring',
    trigger: 'every minute',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime' } },
  };
  assert.throws(() => validateSchedule(base), /valid five-field UTC cron expression/);
  assert.throws(() => validateSchedule({ ...base, trigger: '61 * * * *' }), /valid five-field UTC cron expression/);
  assert.doesNotThrow(() => validateSchedule({ ...base, trigger: '0 9 * * 1-5' }));
});

test('cron day-of-month and day-of-week restrictions use standard OR matching', () => {
  const registry = new ScheduleRegistry();
  const schedule = {
    id: 'schedule-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    residentId: 'resident-a',
    name: 'first or monday',
    triggerType: 'recurring',
    trigger: '0 12 1 * 1',
    action: { type: 'call-tool', payload: { toolId: 'builtin-datetime' } },
    enabled: true,
    triggerCount: 0,
  };
  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-01T12:00:00.000Z')), true);
  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-07T12:00:00.000Z')), true);
  assert.equal(registry.isScheduleDue(schedule, new Date('2026-12-08T12:00:00.000Z')), false);
});

test('manual and scheduled triggers cannot execute the same schedule concurrently', async () => {
  const registry = createRegistry();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let executions = 0;
  const scheduler = new ActionScheduler({
    scheduleRegistry: registry,
    toolExecutor: { async executeTool() { return { success: true }; } },
  });
  scheduler._testOnly = true;
  const schedule = {
    id: 'schedule-concurrent',
    name: 'concurrent',
    residentId: 'resident-a',
    action: { type: 'blocked-test', payload: {} },
  };
  // The unknown action path is fast, so hold the registry increment to keep
  // the first trigger inside the in-flight guard.
  const originalComplete = registry.completeTrigger.bind(registry);
  registry.completeTrigger = async (id, triggerId, result) => {
    executions += 1;
    await gate;
    return originalComplete(id, triggerId, result);
  };
  const first = scheduler.triggerSchedule(schedule);
  await Promise.resolve();
  await Promise.resolve();
  const second = await scheduler.triggerSchedule(schedule);
  assert.equal(second.code, 'SCHEDULE_ALREADY_RUNNING');
  release();
  const firstResult = await first;
  assert.equal(firstResult.success, false);
  assert.equal(executions, 1);
});
