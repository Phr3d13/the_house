import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { AutonomyScheduler as BaseAutonomyScheduler } from '../src/agency/autonomy-scheduler.js';
import { ResidentWorkStack, getWorkItemPolicy } from '../src/agency/resident-work-stack.js';

// Keep scheduler intervals from leaking when an assertion fails before a test's
// explicit stop(). A leaked interval otherwise makes node --test appear hung.
const schedulers = new Set();
class AutonomyScheduler extends BaseAutonomyScheduler {
  constructor(options) {
    super(options);
    schedulers.add(this);
  }
}
after(async () => {
  await Promise.allSettled([...schedulers].map(scheduler => scheduler.stop()));
});

test('resident autonomy settings are owner-controlled, durable, bounded, and OFF by default', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-autonomy-settings-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-autonomy', name: 'Autonomy', system_prompt: 'Test', state: {} });
  const api = new HouseAPI(storage);

  const defaults = api.getResidentAutonomy('resident-autonomy');
  assert.equal(defaults.success, true);
  assert.equal(defaults.data.enabled, false);
  const listedDefaults = api.listResidents();
  assert.equal(listedDefaults.data.data[0].autonomy.enabled, false);
  assert.equal(defaults.data.interval_minutes, 360);
  assert.equal(defaults.data.timeout_ms, 1800000);
  assert.equal(defaults.data.extended_timeout_ms, 3600000);
  assert.equal(defaults.data.hard_timeout_ms, 7200000);
  assert.equal(defaults.data.timeout_policy_version, 5);
  assert.equal(defaults.data.next_wake_at, null);

  assert.equal(api.updateResidentAutonomy('resident-autonomy', { interval_minutes: 30 }).success, false);
  assert.equal(api.updateResidentAutonomy('resident-autonomy', { enabled: 'yes' }).success, false);
  assert.equal(api.updateResidentAutonomy('resident-autonomy', { arbitrary: true }).success, false);
  assert.equal(api.updateResidentAutonomy('resident-autonomy', { timeout_ms: 43200001 }).success, false);
  assert.equal(api.updateResidentAutonomy('resident-autonomy', { timeout_ms: 3600001 }).success, false,
    'the soft cap cannot exceed the configured extended checkpoint');
  assert.equal(api.updateResidentAutonomy('resident-autonomy', { hard_timeout_ms: 1800000 }).success, false,
    'the hard ceiling cannot be below the extended checkpoint');

  const enabled = api.updateResidentAutonomy('resident-autonomy', {
    enabled: true, interval_minutes: 120, timeout_ms: 1800000,
    extended_timeout_ms: 3600000, hard_timeout_ms: 7200000,
  });
  assert.equal(enabled.success, true);
  assert.equal(enabled.data.enabled, true);
  assert.equal(enabled.data.interval_minutes, 120);
  assert.equal(enabled.data.timeout_ms, 1800000);
  assert.equal(enabled.data.extended_timeout_ms, 3600000);
  assert.equal(enabled.data.hard_timeout_ms, 7200000);
  assert.equal(enabled.data.timeout_policy_version, 5);
  assert.ok(Math.abs(Date.parse(enabled.data.next_wake_at) - Date.now()) < 1000, 'enabling autonomy wakes the resident immediately');
  const listedEnabled = api.listResidents();
  assert.equal(listedEnabled.data.data[0].autonomy.enabled, true);
  assert.equal(listedEnabled.data.data[0].autonomy.next_wake_at, enabled.data.next_wake_at);

  const tooLongCycle = await new HouseAPI(storage, {
    runtime: { isInitialized: true },
  }).runAgencyCycle('resident-autonomy', { timeout: 43200001 });
  assert.equal(tooLongCycle.success, false);
  assert.match(tooLongCycle.error, /43200000 milliseconds/,
    'the cycle API accepts no deadline beyond twelve hours');

  const reopened = new DatabaseStorage(join(directory, 'house.db'));
  await storage.close();
  await reopened.initialize();
  assert.deepEqual(reopened.getResidentAutonomySettings('resident-autonomy'), enabled.data);
  const reopenedApi = new HouseAPI(reopened);
  const disabled = reopenedApi.updateResidentAutonomy('resident-autonomy', { enabled: false });
  assert.equal(disabled.data.enabled, false);
  assert.equal(disabled.data.next_wake_at, null);
  await reopened.close();
});


test('legacy autonomy timeout settings receive soft, extended, and hard defaults without a schema migration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-autonomy-timeout-migration-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-legacy-timeouts', name: 'Legacy', system_prompt: 'Test', state: {} });
  storage.db.prepare('INSERT INTO house_settings (key, value, updated_at) VALUES (:key, :value, CURRENT_TIMESTAMP)')
    .run({
      ':key': 'resident_autonomy:resident-legacy-timeouts',
      ':value': JSON.stringify({ enabled: true, timeout_ms: 1800000, timeout_policy_version: 4 }),
    });

  const settings = storage.getResidentAutonomySettings('resident-legacy-timeouts');
  assert.equal(settings.timeout_ms, 1800000);
  assert.equal(settings.extended_timeout_ms, 3600000);
  assert.equal(settings.hard_timeout_ms, 7200000);
  assert.equal(settings.timeout_policy_version, 5);
  const persisted = JSON.parse(storage.db.prepare(
    'SELECT value FROM house_settings WHERE key = :key',
  ).get({ ':key': 'resident_autonomy:resident-legacy-timeouts' }).value);
  assert.equal(persisted.extended_timeout_ms, 3600000);
  assert.equal(persisted.hard_timeout_ms, 7200000);
  assert.equal(persisted.timeout_policy_version, 5);
});

function waitForSignal(promise, description, timeoutMs = 5000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(
        `Timed out after ${timeoutMs}ms waiting for ${description}`,
      )), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function fakeClock(iso) {
  let current = new Date(iso);
  return {
    now: () => new Date(current),
    advance(ms) { current = new Date(current.getTime() + ms); },
  };
}

test('resource pressure defers a scheduled wake before creating a durable work item', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-resource-deferred-wake', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    api: {
      async runAgencyCycle() {
        calls += 1;
        return { success: true, data: { status: 'completed' } };
      },
    },
    workStack: stack,
    resourceGovernor: {
      getDecision: () => ({ mode: 'critical', reasons: ['memory_capacity_critical'] }),
      shouldDeferWorkItem: () => true,
      shouldDeferDreaming: () => true,
    },
    now: clock.now,
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(calls, 0);
  assert.equal(stack.list('resident-resource-deferred-wake').items.length, 0);
  assert.equal(settings.last_status, 'deferred_resource_pressure');
  assert.equal(settings.next_wake_at, '2026-12-09T11:59:00.000Z');
});

test('resource governor claims the selected eligible item rather than a deferred higher-priority item', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-resource-admission', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-resource-admission', {
    id: 'deferred-high-priority',
    type: 'intention',
    priority: 99,
    payload: { title: 'Optional resident initiative' },
  });
  await stack.enqueue('resident-resource-admission', {
    id: 'eligible-request',
    type: 'resident_message',
    priority: 60,
    payload: { content: 'A new resident message' },
  });

  const governor = {
    getDecision: () => ({ mode: 'constrained', reasons: ['memory_capacity_constrained'] }),
    shouldDeferWorkItem: item => item?.type === 'intention',
    shouldDeferDreaming: () => true,
  };
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options.work_item);
        return { success: true, data: { status: 'completed' } };
      },
    },
    workStack: stack,
    resourceGovernor: governor,
    now: clock.now,
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].id, 'eligible-request');
  const lifecycle = stack.list('resident-resource-admission');
  assert.equal(lifecycle.items.find(item => item.id === 'deferred-high-priority').status, 'pending');
  assert.equal(lifecycle.items.find(item => item.id === 'eligible-request').status, 'completed');
  assert.equal(settings.last_status, 'deferred_resource_pressure',
    'the remaining high-priority intention is still deferred by the governor');
});

test('autonomy scheduler dispatches only enabled, active residents whose durable wake is due', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const residents = [
    { id: 'due', status: 'active' },
    { id: 'future', status: 'active' },
    { id: 'disabled', status: 'active' },
    { id: 'inactive', status: 'deactivated' },
  ];
  const settings = new Map([
    ['due', { enabled: true, interval_minutes: 60, timeout_ms: 60000, extended_timeout_ms: 120000, hard_timeout_ms: 180000, next_wake_at: '2026-12-09T11:59:00.000Z' }],
    ['future', { enabled: true, interval_minutes: 60, timeout_ms: 60000, last_wake_at: '2026-12-09T10:00:00.000Z', next_wake_at: '2026-12-09T12:01:00.000Z' }],
    ['disabled', { enabled: false, interval_minutes: 60, timeout_ms: 60000, next_wake_at: '2026-12-09T11:00:00.000Z' }],
    ['inactive', { enabled: true, interval_minutes: 60, timeout_ms: 60000, next_wake_at: '2026-12-09T11:00:00.000Z' }],
  ]);
  const storage = {
    listResidents: () => residents,
    getResidentAutonomySettings: id => ({ ...settings.get(id) }),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, { ...value }); },
  };
  const calls = [];
  const api = {
    async runAgencyCycle(id, body, options) {
      calls.push({ id, body, options });
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'due');
  assert.equal(calls[0].body.timeout, 180000, 'the actual turn deadline is the hard ceiling');
  assert.equal(calls[0].options.soft_timeout_ms, 60000);
  assert.equal(calls[0].options.extended_timeout_ms, 120000);
  assert.equal(calls[0].options.source, 'autonomy');
  assert.equal(calls[0].options.wake_reason, 'scheduled');
  assert.equal(calls[0].options.work_item.type, 'self_directed');
  assert.equal(settings.get('due').last_status, 'completed');
  assert.equal(settings.get('due').last_error, null);
  assert.equal(settings.get('due').next_wake_at, null, 'a resident with no remaining work sleeps until a new event or dream');
});

test('autonomy scheduler resumes deferred work immediately when the resident turn lane becomes idle', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const originalWake = '2026-12-09T11:59:00.000Z';
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: originalWake,
  };
  let turnStats = { active: 1, queued: 0, turn_ids: ['owner-turn'] };
  let resolveIdle;
  let idleWaits = 0;
  let calls = 0;
  let signalDispatch;
  const dispatched = new Promise(resolve => { signalDispatch = resolve; });
  const storage = {
    listResidents: () => [{ id: 'resident-busy', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      calls += 1;
      signalDispatch();
      return { success: true, data: { status: 'completed' } };
    },
  };
  const turnCoordinator = {
    getResidentStats: () => ({ ...turnStats }),
    waitForResidentIdle() {
      idleWaits += 1;
      return new Promise(resolve => { resolveIdle = resolve; });
    },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, turnCoordinator, now: clock.now,
  });

  scheduler.start();
  await scheduler.tick();
  assert.equal(calls, 0);
  assert.equal(settings.last_status, 'deferred_busy');
  assert.equal(settings.next_wake_at, originalWake,
    'deferral must not consume or reschedule the durable wake');
  assert.equal(idleWaits, 1);

  // The turn lane becoming idle should trigger a fresh scheduler tick without
  // waiting for the 30-second polling interval or an external owner action.
  turnStats = { active: 0, queued: 0, turn_ids: [] };
  resolveIdle();
  await waitForSignal(dispatched, 'deferred lifecycle work to dispatch after the owner turn settles');
  await scheduler.stop();

  assert.equal(calls, 1);
  assert.equal(settings.last_status, 'completed');
  assert.notEqual(settings.next_wake_at, originalWake);
  assert.deepEqual(scheduler.getStats().deferred_busy_residents, []);
});

test('autonomy scheduler enforces a slice limit, preserves queued work, and resumes after rest', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-session-bound', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-session-bound', {
    id: 'session-work-1', type: 'continuation',
    payload: { reason: 'first bounded step' },
  });
  await stack.enqueue('resident-session-bound', {
    id: 'session-work-2', type: 'self_directed',
    payload: { reason: 'second bounded step' },
  });
  let calls = 0;
  const api = {
    async runAgencyCycle() {
      calls += 1;
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    maxSessionSlices: 1, maxSessionDurationMs: 30 * 60_000,
    sessionRestMs: 5 * 60_000,
  });
  scheduler.start();
  await scheduler.tick();
  assert.equal(calls, 1);
  assert.equal(stack.list('resident-session-bound').session_slices, 1);

  await scheduler.tick();
  let lifecycle = stack.list('resident-session-bound');
  assert.equal(calls, 1, 'the second slice must not start before the session rest');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.reason, 'session_slice_limit');
  assert.equal(lifecycle.last_session_slices, 1);
  assert.equal(lifecycle.rest_until, '2026-12-09T12:05:00.000Z');
  assert.equal(lifecycle.items.find(item => item.id === 'session-work-2').status, 'pending');

  clock.advance(5 * 60_000);
  await scheduler.tick();
  lifecycle = stack.list('resident-session-bound');
  await scheduler.stop();
  assert.equal(calls, 2, 'queued work resumes after the durable rest window');
  assert.equal(lifecycle.last_session_slices, 1);
  assert.equal(lifecycle.items.find(item => item.id === 'session-work-2').status, 'completed');
});

test('autonomy scheduler records failures and does not retry before the next interval', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const resident = { id: 'resident-fail', status: 'active' };
  let settings = {
    enabled: true, interval_minutes: 15, timeout_ms: 30000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  let calls = 0;
  const storage = {
    listResidents: () => [resident],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      calls += 1;
      return { success: false, error: 'runtime unavailable' };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(calls, 1);
  assert.equal(settings.last_status, 'failed');
  assert.equal(settings.last_error, 'runtime unavailable');
  assert.equal(Date.parse(settings.next_wake_at), Date.parse('2026-12-09T12:15:00.000Z'));
});

test('autonomy scheduler retries only safe transient failures with a fresh idempotency key', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 120, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-safe-retry', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-safe-retry', {
    id: 'continuation-retry',
    type: 'continuation',
    payload: { reason: 'continue a bounded investigation' },
  });
  const idempotencyKeys = [];
  const timeoutSources = [];
  let calls = 0;
  const api = {
    async runAgencyCycle(_id, _body, options) {
      calls += 1;
      idempotencyKeys.push(options.idempotency_key);
      timeoutSources.push(options.timeout_source);
      if (calls === 1) {
        return {
          success: true,
          data: {
            status: 'failed',
            error: 'House turn exceeded its execution deadline',
            error_code: 'house_turn_timeout',
            retryable: true,
            safe_to_retry: true,
            timeout: {
              timeout_ms: 60000,
              timeout_source: 'resident_autonomy_setting',
              cancellation_confirmed: true,
            },
          },
        };
      }
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();

  let state = stack.list('resident-safe-retry');
  const pending = state.items.find(item => item.id === 'continuation-retry');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.attempts, 1);
  assert.equal(timeoutSources[0], 'resident_autonomy_setting');
  assert.equal(settings.last_status, 'retry_scheduled');
  assert.equal(Date.parse(pending.available_at), Date.parse('2026-12-09T12:00:05.000Z'));

  clock.advance(5000);
  await scheduler.tick();
  await scheduler.stop();

  state = stack.list('resident-safe-retry');
  const completed = state.items.find(item => item.id === 'continuation-retry');
  assert.equal(calls, 2);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attempts, 2);
  assert.notEqual(idempotencyKeys[0], idempotencyKeys[1]);
  assert.equal(settings.last_status, 'completed');
});

test('autonomy scheduler preserves delayed retries while processing other pending work', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 120, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-delayed-work', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-delayed-work', { id: 'first-retry', type: 'intention' });
  await stack.enqueue('resident-delayed-work', { id: 'second-work', type: 'intention' });
  let calls = 0;
  const api = {
    async runAgencyCycle() {
      calls += 1;
      return calls === 1
        ? { success: true, data: { status: 'failed', error: 'temporary transport failure',
            retryable: true, safe_to_retry: true } }
        : { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  for (let i = 0; i < 100 && settings.last_status !== 'work_waiting'; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.equal(calls, 2, 'the second pending item should run before the delayed retry');
  assert.equal(Date.parse(settings.next_wake_at), Date.parse('2026-12-09T12:00:05.000Z'));
  assert.equal(settings.last_status, 'work_waiting');
  assert.equal(stack.list('resident-delayed-work').items.find(item => item.id === 'first-retry').status, 'pending');

  clock.advance(5000);
  await scheduler.tick();
  for (let i = 0; i < 50 && calls < 3; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  await scheduler.stop();
  assert.equal(calls, 3);
  assert.equal(stack.list('resident-delayed-work').items.find(item => item.id === 'first-retry').status, 'completed');
});

test('autonomy scheduler reconstructs a missing wake from durable delayed work', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 120, timeout_ms: 60000,
    next_wake_at: null,
  };
  const storage = {
    listResidents: () => [{ id: 'resident-recovered-wake', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-recovered-wake', { id: 'delayed-after-crash', type: 'continuation' });
  const claimed = await stack.claimNext('resident-recovered-wake');
  await stack.settle('resident-recovered-wake', claimed.id, claimed.lease_id, 'pending', {
    retry_after_at: '2026-12-09T12:00:05.000Z',
  });
  let calls = 0;
  const api = {
    async runAgencyCycle() {
      calls += 1;
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  assert.equal(calls, 0, 'future work must not be claimed early');
  assert.equal(Date.parse(settings.next_wake_at), Date.parse('2026-12-09T12:00:05.000Z'));

  clock.advance(5000);
  await scheduler.tick();
  await scheduler.stop();
  assert.equal(calls, 1);
  assert.equal(stack.list('resident-recovered-wake').items.find(item => item.id === 'delayed-after-crash').status, 'completed');
});

test('autonomy scheduler does not replay work after a transient failure with possible side effects', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 30, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-unsafe-retry', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-unsafe-retry', { id: 'possibly-mutated', type: 'continuation' });
  let calls = 0;
  const api = {
    async runAgencyCycle() {
      calls += 1;
      return {
        success: true,
        data: {
          status: 'failed', error: 'transport failed after tool success',
          retryable: true, safe_to_retry: false,
        },
      };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  await scheduler.tick();
  await scheduler.stop();
  const item = stack.list('resident-unsafe-retry').items.find(entry => entry.id === 'possibly-mutated');
  assert.equal(calls, 1);
  assert.equal(item.status, 'failed');
  assert.equal(settings.last_status, 'failed');
});

test('autonomy scheduler keeps pre-dispatch provider-lane quarantine pending until the lane is available', async () => {
  const clock = fakeClock('2026-12-21T12:00:00.000Z');
  const residentId = 'resident-lane-quarantine';
  const workItemId = 'resume-awake:resident-lane-quarantine:2026-12-21T12:00:00.000Z';
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      version: 1,
      mode: 'awake',
      phase: 'considering',
      reason: 'startup',
      owner_paused: false,
      system_paused: false,
      desires: [],
      intentions: [],
      items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: residentId, status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue(residentId, {
    id: workItemId,
    type: 'self_directed',
    source_id: workItemId,
    payload: { reason: 'resume_awake_lifecycle' },
  });

  let laneQuarantined = true;
  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    api: {
      async runAgencyCycle() {
        calls += 1;
        if (laneQuarantined) {
          return {
            success: true,
            data: {
              status: 'failed',
              error: 'This provider/model lane is isolated because a previous inference outcome is uncertain.',
              error_code: 'inference_provider_model_quarantined',
              dispatch_state: 'not_dispatched',
            },
          };
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await scheduler.tick();
  let item = stack.list(residentId).items.find(entry => entry.id === workItemId);
  assert.equal(calls, 1);
  assert.equal(item.status, 'pending');
  assert.equal(item.attempts, 1);
  assert.equal(item.result.error_code, 'inference_provider_model_quarantined');
  assert.equal(item.result.dispatch_state, 'not_dispatched');
  assert.equal(settings.last_status, 'deferred_provider_lane');
  assert.match(settings.last_error, /provider\/model lane is isolated/);
  assert.equal(Date.parse(item.available_at), clock.now().getTime() + 5 * 60_000);

  // A known no-dispatch refusal is a durable deferral, not failed work.
  // Repeated refusal must stay pending beyond the generic safe-retry limit.
  for (let attempt = 2; attempt <= 5; attempt += 1) {
    clock.advance(5 * 60_000);
    await scheduler.tick();
    item = stack.list(residentId).items.find(entry => entry.id === workItemId);
    assert.equal(item.status, 'pending');
    assert.equal(item.attempts, attempt);
    assert.equal(settings.last_status, 'deferred_provider_lane');
  }
  assert.equal(stack.list(residentId).items.filter(entry => entry.id.startsWith('resume-awake:')).length, 1,
    'a pending wake item prevents duplicate resume-awake work from being generated');

  laneQuarantined = false;
  clock.advance(5 * 60_000);
  await scheduler.tick();
  await scheduler.stop();

  item = stack.list(residentId).items.find(entry => entry.id === workItemId);
  assert.equal(calls, 6);
  assert.equal(item.status, 'completed');
  assert.equal(item.attempts, 6);
  assert.equal(settings.last_status, 'completed');
});




test('restart requeues an ordinary stale claim when its House turn was never created', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 30, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-pre-dispatch-recovery', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return structuredClone(settings); },
    getConversationTurnByIdempotencyKey: () => null,
    listConversationTurnToolCalls: () => [],
    listConversationTurnToolCallReviews: () => [],
    listProviderAttempts: () => [],
    listProviderRecoveryReviews: () => [],
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now, leaseMs: 1000 });
  await stack.enqueue('resident-pre-dispatch-recovery', {
    id: 'ordinary-pre-dispatch-work', type: 'continuation',
  });
  const claimed = await stack.claimNext('resident-pre-dispatch-recovery');
  const originalAttemptKey = claimed.active_attempt_key;
  clock.advance(1001);

  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options);
        return { success: true, data: { status: 'completed', turn: { id: 'recovered-before-dispatch-turn' } } };
      },
    },
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].work_item.id, 'ordinary-pre-dispatch-work');
  assert.equal(dispatched[0].idempotency_key, originalAttemptKey,
    'pre-dispatch recovery must preserve the original attempt identity');
  assert.equal(stack.list('resident-pre-dispatch-recovery').items.find(
    item => item.id === 'ordinary-pre-dispatch-work',
  ).status, 'completed');
});

test('restart reconciliation holds ordinary resident work with unresolved capability side effects', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 30, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const turns = new Map();
  const storage = {
    listResidents: () => [{ id: 'resident-stale-capability', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return structuredClone(settings); },
    getConversationTurnByIdempotencyKey: (residentId, key) => structuredClone(
      [...turns.values()].find(turn => turn.resident_id === residentId && turn.idempotency_key === key) || null,
    ),
    listConversationTurnToolCalls: turnId => turnId === 'stale-capability-turn'
      ? [{ call_id: 'uncertain-write', capability: 'house_workspace_write', status: 'uncertain' }]
      : [],
    listConversationTurnToolCallReviews: () => [],
    listProviderAttempts: () => [],
    listProviderRecoveryReviews: () => [],
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now, leaseMs: 1000 });
  await stack.enqueue('resident-stale-capability', { id: 'stale-capability-work', type: 'continuation' });
  const claimed = await stack.claimNext('resident-stale-capability');
  turns.set('stale-capability-turn', {
    id: 'stale-capability-turn',
    resident_id: 'resident-stale-capability',
    idempotency_key: claimed.active_attempt_key,
    status: 'interrupted',
    dispatch_state: 'settled',
    error: 'The provider stopped before interruption was recorded.',
  });
  await stack.enqueue('resident-stale-capability', {
    id: 'queued-behind-stale-capability',
    type: 'intention',
    payload: { title: 'Do not dispatch while the prior effect is unresolved.' },
  });
  clock.advance(1001);

  let dispatches = 0;
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: { async runAgencyCycle() { dispatches += 1; return { success: true, data: { status: 'completed' } }; } },
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list('resident-stale-capability');
  assert.equal(dispatches, 0, 'unresolved side effects must block every subsequent inference');
  assert.equal(lifecycle.reason, 'capability_outcome_uncertain');
  assert.equal(lifecycle.items.find(item => item.id === 'stale-capability-work').status, 'failed');
  assert.equal(lifecycle.items.find(item => item.id === 'queued-behind-stale-capability').status, 'pending');
  assert.equal(settings.last_status, 'blocked_uncertain');
  assert.equal(settings.next_wake_at, null);
});

test('restart reconciliation holds ordinary resident work with an unresolved provider attempt', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 30, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const turns = new Map();
  const storage = {
    listResidents: () => [{ id: 'resident-stale-provider', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return structuredClone(settings); },
    getConversationTurnByIdempotencyKey: (residentId, key) => structuredClone(
      [...turns.values()].find(turn => turn.resident_id === residentId && turn.idempotency_key === key) || null,
    ),
    listConversationTurnToolCalls: () => [],
    listConversationTurnToolCallReviews: () => [],
    listProviderAttempts: () => [{ request_id: 'provider-request-1', status: 'uncertain' }],
    listProviderRecoveryReviews: () => [],
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now, leaseMs: 1000 });
  await stack.enqueue('resident-stale-provider', { id: 'stale-provider-work', type: 'continuation' });
  const claimed = await stack.claimNext('resident-stale-provider');
  turns.set('stale-provider-turn', {
    id: 'stale-provider-turn',
    resident_id: 'resident-stale-provider',
    idempotency_key: claimed.active_attempt_key,
    status: 'interrupted',
    dispatch_state: 'settled',
    error: 'Transport ended before provider outcome was confirmed.',
  });
  await stack.enqueue('resident-stale-provider', {
    id: 'queued-behind-stale-provider',
    type: 'intention',
    payload: { title: 'Preserve queued work during provider reconciliation.' },
  });
  clock.advance(1001);

  let dispatches = 0;
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: { async runAgencyCycle() { dispatches += 1; return { success: true, data: { status: 'completed' } }; } },
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list('resident-stale-provider');
  assert.equal(dispatches, 0, 'an unresolved provider attempt must block every subsequent inference');
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(lifecycle.items.find(item => item.id === 'stale-provider-work').status, 'failed');
  assert.equal(lifecycle.items.find(item => item.id === 'queued-behind-stale-provider').status, 'pending');
  assert.equal(settings.last_status, 'blocked_uncertain');
});

test('restart reconciliation completes an ordinary claim from its exact completed House turn without replay', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 30, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const turns = new Map();
  const dispatched = [];
  const storage = {
    listResidents: () => [{ id: 'resident-stale-completed', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return structuredClone(settings); },
    getConversationTurnByIdempotencyKey: (residentId, key) => structuredClone(
      [...turns.values()].find(turn => turn.resident_id === residentId && turn.idempotency_key === key) || null,
    ),
    listConversationTurnToolCalls: () => [],
    listConversationTurnToolCallReviews: () => [],
    listProviderAttempts: () => [],
    listProviderRecoveryReviews: () => [],
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now, leaseMs: 1000 });
  await stack.enqueue('resident-stale-completed', { id: 'already-completed-work', type: 'continuation' });
  const claimed = await stack.claimNext('resident-stale-completed');
  turns.set('completed-stale-turn', {
    id: 'completed-stale-turn',
    resident_id: 'resident-stale-completed',
    idempotency_key: claimed.active_attempt_key,
    status: 'completed',
    dispatch_state: 'settled',
    error: null,
  });
  await stack.enqueue('resident-stale-completed', {
    id: 'next-resident-work',
    type: 'intention',
    payload: { title: 'Continue with the next durable work item.' },
  });
  clock.advance(1001);

  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options);
        return { success: true, data: { status: 'completed', turn: { id: 'new-resident-turn' } } };
      },
    },
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(stack.list('resident-stale-completed').items.find(
    item => item.id === 'already-completed-work',
  ).status, 'completed');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].work_item.id, 'next-resident-work');
  assert.notEqual(dispatched[0].idempotency_key, claimed.active_attempt_key,
    'the completed attempt must not be replayed as a fresh cycle');
});

test('autonomy scheduler rests after uncertain provider outcome and preserves queued work', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 30, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-provider-uncertain', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-provider-uncertain', { id: 'uncertain-work', type: 'continuation' });
  // Use a different work type: pending continuations are intentionally coalesced.
  // This separate intention lets the test verify that unrelated queued work
  // remains pending while the uncertain provider outcome blocks dispatch.
  await stack.enqueue('resident-provider-uncertain', {
    id: 'queued-behind-uncertain-work',
    type: 'intention',
    payload: { title: 'Preserved queued intention' },
  });
  let calls = 0;
  const api = {
    async runAgencyCycle() {
      calls += 1;
      return {
        // Mirrors addConversationMessage: the House turn stays unresolved
        // because provider-side cancellation remains unconfirmed.
        success: true,
        data: {
          status: 'running',
          turn: { id: 'uncertain-provider-turn', status: 'running' },
          error: 'Inference was interrupted, but backend cancellation could not be confirmed',
          outcome_uncertain: true,
          dispatch_state: 'uncertain',
        },
      };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  const pausedLifecycle = stack.list('resident-provider-uncertain');
  assert.equal(pausedLifecycle.mode, 'asleep');
  assert.equal(pausedLifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(settings.last_status, 'blocked_uncertain');
  assert.equal(settings.next_wake_at, null);
  assert.equal(
    stack.list('resident-provider-uncertain').items.find(item => item.id === 'queued-behind-uncertain-work').status,
    'pending',
    'queued work must remain preserved while provider outcome is uncertain',
  );
  await scheduler.tick();
  assert.equal(calls, 1, 'a follow-up tick must not dispatch another inference');

  // Even after the ordinary autonomy interval elapses, the uncertain provider
  // outcome must not be retried automatically. Session-duration reconciliation
  // may update the sleep reason, so assert the original reason before advancing.
  clock.advance(31 * 60_000);
  await scheduler.tick();
  await scheduler.stop();
  const lifecycle = stack.list('resident-provider-uncertain');
  assert.equal(calls, 1, 'uncertain backend outcome blocks further autonomous inference');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.items.find(item => item.id === 'uncertain-work').status, 'failed');
  assert.equal(lifecycle.items.find(item => item.id === 'queued-behind-uncertain-work').status, 'pending');
  assert.equal(settings.last_status, 'blocked_uncertain');
  assert.equal(settings.next_wake_at, null);
});

test('autonomy scheduler reserves enough session time for the configured inference deadline', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 180000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-session-reserve', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.setMode('resident-session-reserve', 'awake', 'test_session');
  const lifecycle = stack.list('resident-session-reserve');
  // Leave less than the configured 180-second inference deadline.
  lifecycle.session_started_at = new Date(clock.now().getTime() - (30 * 60_000 - 120000)).toISOString();
  storage.updateResidentAutonomySettings('resident-session-reserve', {
    ...settings, lifecycle,
  });
  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage, api: { async runAgencyCycle() { calls += 1; return { success: true, data: { status: 'completed' } }; } },
    workStack: stack, now: clock.now, maxSessionDurationMs: 30 * 60_000,
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();
  assert.equal(calls, 0, 'scheduler rests instead of shortening the inference deadline');
  assert.equal(stack.list('resident-session-reserve').reason, 'session_inference_budget_reserve');
  assert.equal(settings.last_status, 'resting_session_limit');
});

test('autonomy scheduler preserves nested conversation-turn errors', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:00:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-turn-failed', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      return {
        success: true,
        data: { status: 'failed', error: 'Runtime completed without producing assistant text' },
      };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(settings.last_status, 'failed');
  assert.equal(settings.last_error, 'Runtime completed without producing assistant text');
});

test('agency activity history hydrates existing conversation-turn failure details', () => {
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    listAgencyActivity: () => [{
      id: 'activity-old-failure',
      resident_id: 'resident-old-failure',
      details: { conversation_id: 'conversation-old', turn_id: 'turn-old-failure' },
    }],
    getConversationTurn: id => id === 'turn-old-failure'
      ? { id, status: 'failed', error: 'Resident runtime is already processing work' }
      : null,
  };
  const api = new HouseAPI(storage);
  const result = api.listAgencyActivity('resident-old-failure');

  assert.equal(result.success, true);
  assert.equal(result.data[0].details.turn_status, 'failed');
  assert.equal(result.data[0].details.turn_error, 'Resident runtime is already processing work');
});

test('agency activity retains the underlying failed conversation-turn error', async () => {
  const activities = [];
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getConversationTurnByIdempotencyKey: () => null,
    listConversations: () => [{ id: 'conversation-failed', resident_id: 'resident-failed' }],
    addAgencyActivity: value => activities.push(value),
  };
  const api = new HouseAPI(storage, { runtime: { isInitialized: true } });
  api.addConversationMessage = async () => ({
    success: true,
    data: {
      status: 'failed',
      error: 'Runtime turn exceeded its 60000ms timeout',
      turn: { id: 'turn-failed', status: 'failed', error: 'Runtime turn exceeded its 60000ms timeout' },
    },
  });

  const result = await api.runAgencyCycle('resident-failed', {}, {
    idempotency_key: 'autonomy-failed-test',
    source: 'autonomy',
    wake_reason: 'scheduled',
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'failed');
  assert.equal(activities[0].status, 'failed');
  assert.equal(activities[0].details.error, 'Runtime turn exceeded its 60000ms timeout');
});

test('autonomy scheduler serializes ticks and drains an accepted cycle on stop', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:00:00.000Z',
  };
  let release;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const storage = {
    listResidents: () => [{ id: 'resident-blocked', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      calls += 1;
      started();
      await gate;
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await waitForSignal(startedPromise, 'the scheduler to dispatch its accepted cycle');
  const concurrentTick = scheduler.tick();
  const stopping = scheduler.stop();
  release();
  await Promise.all([concurrentTick, stopping]);

  assert.equal(calls, 1);
  assert.equal(scheduler.getStats().running, false);
  assert.deepEqual(scheduler.getStats().active_residents, []);
});

test('agency-cycle cancellation preserves the shutdown reason through runtime and House state', async () => {
  const calls = [];
  let storedCancellationReason = null;
  const turn = { id: 'turn-shutdown-reason', status: 'running' };
  const storage = {
    getConversationTurnByIdempotencyKey: () => turn,
    cancelConversationTurn: (turnId, reason) => {
      storedCancellationReason = reason;
      return {
        ...turn,
        id: turnId,
        status: 'cancelled',
        error: reason,
      };
    },
  };
  const runtime = {
    async cancelResidentTurn(residentId, turnId, reason) {
      calls.push({ residentId, turnId, reason });
      return { cancelled: true, requestId: turnId };
    },
  };
  const api = new HouseAPI(storage, { runtime });
  api.agencyCyclesInFlight.add('resident-shutdown-reason');
  api.activeAgencyCycleKeys.set('resident-shutdown-reason', 'autonomy-shutdown-key');

  const result = await api.cancelAgencyCycle('resident-shutdown-reason', {
    reason: 'House server shutdown',
  });

  assert.deepEqual(calls, [{
    residentId: 'resident-shutdown-reason',
    turnId: 'turn-shutdown-reason',
    reason: 'House server shutdown',
  }]);
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'cancelled');
  assert.equal(storedCancellationReason, 'House server shutdown');
});

test('agency-cycle cancellation refuses to report success when backend cancellation is uncertain', async () => {
  let markedUncertain = null;
  let cancelledDurably = false;
  const turn = { id: 'turn-uncertain-shutdown', status: 'running' };
  const storage = {
    getConversationTurnByIdempotencyKey: () => turn,
    markConversationTurnUncertain: (turnId, reason) => {
      markedUncertain = { turnId, reason };
      return { ...turn, status: 'uncertain', error: reason };
    },
    cancelConversationTurn: () => {
      cancelledDurably = true;
      return { ...turn, status: 'cancelled' };
    },
  };
  const runtime = {
    async cancelResidentTurn() {
      return {
        cancelled: true,
        backend_confirmed: false,
        outcome_uncertain: true,
      };
    },
  };
  const api = new HouseAPI(storage, { runtime });
  api.agencyCyclesInFlight.add('resident-uncertain-shutdown');
  api.activeAgencyCycleKeys.set('resident-uncertain-shutdown', 'uncertain-key');

  const result = await api.cancelAgencyCycle('resident-uncertain-shutdown', {
    reason: 'House server shutdown',
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'AGENCY_CYCLE_CANCELLATION_UNCONFIRMED');
  assert.equal(result.outcome_uncertain, true);
  assert.equal(markedUncertain.turnId, turn.id);
  assert.equal(cancelledDurably, false);
});

test('autonomy scheduler cancels an active cycle before draining on shutdown', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:00:00.000Z',
  };
  let releaseCycle;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const cycleGate = new Promise(resolve => { releaseCycle = resolve; });
  const cancellations = [];
  const storage = {
    listResidents: () => [{ id: 'resident-shutdown', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      markStarted();
      await cycleGate;
      return { success: true, data: { status: 'cancelled', error: 'House server shutdown' } };
    },
    async cancelAgencyCycle(residentId, options) {
      cancellations.push({ residentId, options });
      releaseCycle();
      return {
        success: true,
        data: { turn_id: 'shutdown-turn', status: 'cancelled' },
      };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await waitForSignal(started, 'the scheduler to dispatch its shutdown-test cycle');
  await scheduler.stop();

  assert.deepEqual(cancellations, [{
    residentId: 'resident-shutdown',
    options: { reason: 'House server shutdown' },
  }]);
  assert.equal(settings.last_status, 'cancelled');
  assert.equal(scheduler.getStats().running, false);
  assert.deepEqual(scheduler.getStats().active_residents, []);
});

test('autonomy shutdown retries the brief gap before the durable turn is registered', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:00:00.000Z',
  };
  let releaseCycle;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const cycleGate = new Promise(resolve => { releaseCycle = resolve; });
  let cancellationAttempts = 0;
  const storage = {
    listResidents: () => [{ id: 'resident-shutdown-race', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      markStarted();
      await cycleGate;
      return { success: true, data: { status: 'cancelled', error: 'House server shutdown' } };
    },
    async cancelAgencyCycle() {
      cancellationAttempts += 1;
      if (cancellationAttempts === 1) {
        return {
          success: false,
          code: 'AGENCY_CYCLE_NOT_CANCELLABLE',
          error: 'The agency cycle has not persisted its House turn yet',
        };
      }
      releaseCycle();
      return { success: true, data: { status: 'cancelled' } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await started;
  await scheduler.stop();

  assert.equal(cancellationAttempts, 2);
  assert.equal(settings.last_status, 'cancelled');
  assert.equal(scheduler.getStats().running, false);
  assert.deepEqual(scheduler.getStats().active_residents, []);
});

test('autonomy scheduler refuses shutdown when active-cycle cancellation is unconfirmed', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:00:00.000Z',
  };
  let releaseCycle;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const cycleGate = new Promise(resolve => { releaseCycle = resolve; });
  const storage = {
    listResidents: () => [{ id: 'resident-uncertain-shutdown', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const api = {
    async runAgencyCycle() {
      markStarted();
      await cycleGate;
      return { success: true, data: { status: 'completed' } };
    },
    async cancelAgencyCycle() {
      return {
        success: false,
        code: 'AGENCY_CYCLE_NOT_CANCELLED',
        error: 'Backend cancellation was not confirmed',
      };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, now: clock.now });
  scheduler.start();
  await started;
  const pendingTick = scheduler.tickPromise;

  await assert.rejects(
    scheduler.stop(),
    /Autonomy scheduler could not confirm cancellation/i,
  );
  assert.deepEqual(scheduler.getStats().active_residents, ['resident-uncertain-shutdown']);

  releaseCycle();
  await pendingTick;
  await scheduler.stop();
  assert.deepEqual(scheduler.getStats().active_residents, []);
});

test('autonomy cycles are labeled as House-scheduled rather than owner-triggered', async () => {
  const activities = [];
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getConversationTurnByIdempotencyKey: () => null,
    listConversations: () => [],
    createConversation: value => ({ id: 'conversation-autonomy', ...value }),
    addAgencyActivity: value => activities.push(value),
  };
  const api = new HouseAPI(storage, {
    runtime: { isInitialized: true },
  });
  let submitted;
  api.addConversationMessage = async (conversationId, message, options) => {
    submitted = { conversationId, message, options };
    return {
      success: true,
      data: { status: 'completed', turn: { id: 'turn-autonomy' } },
    };
  };

  const result = await api.runAgencyCycle('resident-scheduled', {}, {
    idempotency_key: 'autonomy-test-001',
    source: 'autonomy',
    wake_reason: 'scheduled',
  });

  assert.equal(result.success, true);
  assert.equal(result.data.owner_triggered, false);
  assert.equal(submitted.message.metadata.source, 'house-autonomy-cycle');
  assert.equal(submitted.message.metadata.owner_triggered, false);
  assert.equal(submitted.message.metadata.wake_reason, 'scheduled');
  assert.match(submitted.message.content, /SCHEDULED RESIDENT REVIEW/);
  assert.match(submitted.message.content, /Response format \(do not repeat or quote these instructions\)/);
  assert.match(submitted.message.content, /DECISION:/);
  assert.match(submitted.message.content, /One mutating tool-call attempt maximum/);
  assert.equal(submitted.options.runtime_options.agencyCycle, true);
  assert.equal(submitted.options.runtime_options.maxToolMutations, 1);
  assert.equal(activities[0].summary, 'Resident autonomy cycle completed');
  assert.equal(activities[0].details.source, 'house-autonomy-cycle');
});

test('agency cycles use a separate hidden House conversation from owner chat', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-autonomy-isolation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'resident-isolation', name: 'Isolation', system_prompt: 'Test', state: {} });
  const ownerConversation = storage.createConversation({
    resident_id: 'resident-isolation',
    summary: 'Owner chat',
  });
  const api = new HouseAPI(storage, { runtime: { isInitialized: true } });
  let captured = null;
  api.addConversationMessage = async (conversationId, message, options) => {
    captured = { conversationId, message, options };
    return {
      success: true,
      data: {
        status: 'completed',
        turn: { id: 'autonomy-turn', status: 'completed' },
      },
    };
  };

  const result = await api.runAgencyCycle('resident-isolation', {}, {
    idempotency_key: 'autonomy-isolation-test',
    source: 'autonomy',
    wake_reason: 'scheduled',
  });

  assert.equal(result.success, true);
  assert.ok(captured);
  assert.notEqual(captured.conversationId, ownerConversation.id);
  assert.equal(captured.options.runtime_options.isolatedConversation, true);
  assert.equal(captured.options.runtime_options.agencyCycle, true);
  assert.equal(captured.options.runtime_options.maxToolMutations, 1);

  const autonomyConversation = storage.getConversation(captured.conversationId);
  assert.equal(autonomyConversation.kind, 'autonomy');
  assert.equal(storage.getResidentAutonomySettings('resident-isolation').conversation_id, captured.conversationId);
  assert.deepEqual(storage.listConversations('resident-isolation').map(item => item.id), [ownerConversation.id]);
  assert.deepEqual(
    storage.listConversations('resident-isolation', { includeAutonomy: true }).map(item => item.kind || 'chat').sort(),
    ['autonomy', 'chat'],
  );
});


test('legacy autonomy turns are excluded when House restores a clean owner chat context', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-legacy-autonomy-recovery-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'resident-legacy', name: 'Jarvis', system_prompt: 'Test', state: {} });
  const conversation = storage.createConversation({
    resident_id: 'resident-legacy',
    summary: 'Existing owner chat',
  });
  const separateOwnerConversation = storage.createConversation({
    resident_id: 'resident-legacy',
    summary: 'Another owner chat',
  });
  storage.createConversationMessage({
    id: 'owner-before-cycle',
    conversation_id: conversation.id,
    role: 'user',
    content: 'We were discussing the House roadmap.',
    metadata: { source: 'house_api' },
  });
  storage.createConversationMessage({
    id: 'resident-before-cycle',
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'We were prioritizing reliable autonomy.',
    metadata: { source: 'house_runtime', reply_to_message_id: 'owner-before-cycle' },
  });
  storage.createConversationMessage({
    id: 'legacy-autonomy-prompt',
    conversation_id: conversation.id,
    role: 'user',
    content: 'SCHEDULED AUTONOMY CYCLE: respond in DECISION/REVIEW/CHANGE/NEXT format.',
    metadata: { source: 'house-autonomy-cycle' },
  });
  storage.createConversationMessage({
    id: 'legacy-autonomy-reply',
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'DECISION: Waiting. REVIEW: Reviewed goals. CHANGE: None. NEXT: Await owner.',
    metadata: { source: 'house_runtime', reply_to_message_id: 'legacy-autonomy-prompt' },
  });

  const capturedTurns = [];
  const runtime = {
    adapterId: 'house-text',
    requiresHouseContext: true,
    isInitialized: true,
    activeSessions: new Map([['resident-legacy', { resident_id: 'resident-legacy' }]]),
    async executeTurn(request) {
      capturedTurns.push(request);
      request.options.onRuntimeDispatchStarted?.();
      request.options.onRuntimeDispatchAccepted?.();
      return { content: 'I am here. What would you like to work on?' };
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'Can you reply normally now?',
  });

  assert.equal(result.success, true);
  assert.equal(capturedTurns.length, 1);
  const recoveredTurn = capturedTurns[0];
  assert.equal(recoveredTurn.input.content, 'Can you reply normally now?');
  assert.equal(recoveredTurn.house_context.conversation.id, conversation.id);
  const recoveredHistory = recoveredTurn.house_context.conversation_history
    .map(message => message.content).join('\n');
  assert.match(recoveredHistory, /We were discussing the House roadmap/);
  assert.match(recoveredHistory, /We were prioritizing reliable autonomy/);
  assert.doesNotMatch(recoveredHistory, /SCHEDULED AUTONOMY CYCLE/);
  assert.doesNotMatch(recoveredHistory, /DECISION: Waiting/);

  const second = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'And what should we do next?',
  });
  assert.equal(second.success, true);
  assert.equal(capturedTurns.length, 2);
  assert.equal(capturedTurns[1].house_context.conversation.id, conversation.id);
  const secondHistory = capturedTurns[1].house_context.conversation_history
    .map(message => message.content).join('\n');
  assert.match(secondHistory, /Can you reply normally now\?/);
  assert.match(secondHistory, /I am here. What would you like to work on\?/);
  assert.doesNotMatch(secondHistory, /SCHEDULED AUTONOMY CYCLE|DECISION: Waiting/);

  const third = await api.addConversationMessage(separateOwnerConversation.id, {
    role: 'user',
    content: 'This is a separate House chat.',
  });
  assert.equal(third.success, true);
  assert.equal(capturedTurns.length, 3);
  assert.equal(capturedTurns[2].house_context.conversation.id, separateOwnerConversation.id);
  assert.deepEqual(capturedTurns[2].house_context.conversation_history, [],
    'a separate owner chat must not inherit another conversation history');
});



test('each clean House owner chat receives an isolated runtime context', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-clean-owner-isolation-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({ id: 'resident-clean', name: 'Jarvis', system_prompt: 'Test', state: {} });
  const conversation = storage.createConversation({
    resident_id: 'resident-clean',
    summary: 'Clean owner chat',
  });
  storage.createConversationMessage({
    id: 'clean-owner-history',
    conversation_id: conversation.id,
    role: 'user',
    content: 'We were discussing the House architecture.',
    metadata: { source: 'house_api' },
  });

  const capturedTurns = [];
  const runtime = {
    adapterId: 'house-text',
    requiresHouseContext: true,
    isInitialized: true,
    activeSessions: new Map([['resident-clean', { resident_id: 'resident-clean' }]]),
    async executeTurn(request) {
      capturedTurns.push(request);
      request.options.onRuntimeDispatchStarted?.();
      request.options.onRuntimeDispatchAccepted?.();
      return { content: 'I am ready to continue our discussion.' };
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.addConversationMessage(conversation.id, {
    role: 'user',
    content: 'How are things going?',
  });

  assert.equal(result.success, true);
  assert.equal(capturedTurns.length, 1);
  assert.equal(capturedTurns[0].house_context.conversation.id, conversation.id);
  assert.match(
    capturedTurns[0].house_context.conversation_history.map(message => message.content).join('\n'),
    /We were discussing the House architecture/,
  );
  assert.equal(capturedTurns[0].house_context.resident.id, 'resident-clean');
});



test('scheduled Dreaming defers while a resident has human attention or another House turn', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const ids = ['resident-human-attention', 'resident-busy-turn'];
  const settings = new Map(ids.map(id => [id, {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      version: 1, mode: 'asleep', reason: 'no_pending_work',
      desires: [], intentions: [], items: [],
    },
  }]));
  const storage = {
    listResidents: () => ids.map(id => ({ id, status: 'active' })),
    getResidentAutonomySettings: id => structuredClone(settings.get(id)),
    updateResidentAutonomySettings: (id, value) => settings.set(id, structuredClone(value)),
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const workStack = new ResidentWorkStack({ storage, now: clock.now });
  const dreamCalls = [];
  const dreamingCoordinator = {
    async runIfDue(id) { dreamCalls.push(id); return { status: 'completed' }; },
  };
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { assert.fail('No autonomous work should be dispatched'); } },
    workStack,
    dreamingCoordinator,
    humanInteractionRegistry: {
      hasActiveForResident: id => id === 'resident-human-attention',
    },
    turnCoordinator: {
      getResidentStats: id => id === 'resident-busy-turn'
        ? { active: 1, queued: 0 } : { active: 0, queued: 0 },
    },
    now: clock.now,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.deepEqual(dreamCalls, [], 'Dreaming must not jump ahead of human attention or an active/queued House turn');
  assert.equal(settings.get('resident-human-attention').last_status, 'deferred_human_interaction');
  assert.equal(settings.get('resident-busy-turn').last_status, 'deferred_busy');
  assert.equal(workStack.list('resident-human-attention').mode, 'asleep');
  assert.equal(workStack.list('resident-busy-turn').mode, 'asleep');
});

test('autonomy scheduler invokes the separate dreaming coordinator after a completed cycle', async () => {
  const now = new Date('2026-12-10T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-10T11:00:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-dreaming', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  let resolveDream;
  const dreamInvoked = new Promise(resolve => { resolveDream = resolve; });
  const dreamCalls = [];
  const dreamingCoordinator = {
    async runIfDue(residentId) {
      dreamCalls.push(residentId);
      resolveDream();
      return { status: 'skipped', reason: 'not_enough_new_experience' };
    },
  };
  const api = {
    async runAgencyCycle() {
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage,
    api,
    dreamingCoordinator,
    now: () => now,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await waitForSignal(dreamInvoked, 'the scheduler to invoke the dreaming coordinator');
  await scheduler.tickPromise;
  await scheduler.stop();

  assert.deepEqual(dreamCalls, ['resident-dreaming']);
  assert.equal(settings.last_status, 'completed');
});

test('autonomy scheduler immediately resumes pending resident work before the scheduled wake', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    last_wake_at: '2026-12-09T10:00:00.000Z',
    next_wake_at: '2026-12-09T18:00:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-continuation', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-continuation', {
    id: 'continuation-after-owner',
    type: 'continuation',
    source_id: 'owner-turn:completed-1',
    payload: { reason: 'owner_turn_completed' },
  });
  const calls = [];
  const api = {
    async runAgencyCycle(id, body, options) {
      calls.push({ id, body, options });
      return { success: true, data: { status: 'completed', turn: { id: 'internal-turn-1' } } };
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.work_item.type, 'continuation');
  assert.equal(calls[0].options.wake_reason, 'work:continuation');
  assert.equal(stack.list('resident-continuation').mode, 'asleep');
  assert.equal(stack.list('resident-continuation').items.find(item => item.id === 'continuation-after-owner').status, 'completed');
  assert.equal(settings.next_wake_at, null, 'a completed continuation sleeps instead of scheduling another routine turn');
});

test('evidence-only work does not wake a resting resident or dispatch autonomously', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T18:00:00.000Z',
    lifecycle: {
      version: 1, mode: 'asleep', reason: 'no_pending_work',
      desires: [], intentions: [], items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: 'resident-event-wake', status: 'active' }],
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const calls = [];
  const api = {
    async runAgencyCycle(id, body, options) {
      calls.push(options.work_item.type);
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await stack.enqueue('resident-event-wake', {
    id: 'tool-result-wake',
    type: 'tool_result',
    source_id: 'tool-call:event-wake',
    payload: { capability: 'house_web_search', status: 'succeeded' },
  });
  assert.equal(scheduler.wakeResident('resident-event-wake'), false,
    'evidence-only tool results must not wake a resting resident');
  await new Promise(resolve => setTimeout(resolve, 0));
  await scheduler.stop();

  assert.deepEqual(calls, [],
    'evidence-only tool results remain queued until the resident is otherwise awake');
  assert.equal(stack.list('resident-event-wake').mode, 'asleep');
  assert.equal(stack.list('resident-event-wake').items.find(item => item.id === 'tool-result-wake').status, 'pending');
});

test('a long sleeping-resident Dreaming run does not block admission for other residents', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const ids = ['resident-dreaming-slow', 'resident-dreaming-next'];
  const settings = new Map(ids.map(id => [id, {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      version: 1, mode: 'asleep', reason: 'no_pending_work',
      desires: [], intentions: [], items: [],
    },
  }]));
  const storage = {
    listResidents: () => ids.map(id => ({ id, status: 'active' })),
    getResidentAutonomySettings: id => structuredClone(settings.get(id)),
    updateResidentAutonomySettings: (id, value) => settings.set(id, structuredClone(value)),
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const workStack = new ResidentWorkStack({ storage, now: clock.now });
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  let resolveSlowStarted;
  let resolveNextStarted;
  const slowStarted = new Promise(resolve => { resolveSlowStarted = resolve; });
  const nextStarted = new Promise(resolve => { resolveNextStarted = resolve; });
  const dreamCalls = [];
  const dreamingCoordinator = {
    async runIfDue(id) {
      dreamCalls.push(id);
      if (id === 'resident-dreaming-slow') {
        resolveSlowStarted();
        return slowGate;
      }
      resolveNextStarted();
      return { status: 'skipped', reason: 'not_enough_new_experience' };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { assert.fail('Sleeping Dreaming must not dispatch ordinary work'); } },
    workStack,
    dreamingCoordinator,
    now: clock.now,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await scheduler.tick();
  await waitForSignal(slowStarted, 'the first resident Dreaming run to start');
  await waitForSignal(nextStarted, 'the second resident to receive its Dreaming admission');
  assert.deepEqual(dreamCalls, ids,
    'a slow Dreaming run for one sleeping resident must not hold the fleet scan');

  releaseSlow({ status: 'skipped', reason: 'not_enough_new_experience' });
  await scheduler.stop();
});


test('scheduled Dreaming settles its lifecycle without referencing scheduler-local predicates', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      version: 1,
      mode: 'asleep',
      phase: 'asleep',
      reason: 'no_pending_work',
      desires: [],
      intentions: [],
      items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: 'resident-dream-post-settle', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return settings;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    dreamingCoordinator: {
      async runIfDue() {
        return { status: 'skipped', reason: 'not_enough_new_experience' };
      },
    },
    api: { async runAgencyCycle() { throw new Error('No work should be dispatched.'); } },
  });

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.map(String).join(' '));
  try {
    scheduler.start();
    await scheduler.tick();
    for (let index = 0; index < 50 && scheduler.dreamingRuns.size > 0; index += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    await scheduler.stop();
  } finally {
    console.error = originalError;
  }

  assert.equal(settings.lifecycle.phase, 'asleep');
  assert.equal(settings.lifecycle.reason, 'dreaming_complete_no_desire');
  assert.equal(errors.length, 0, 'post-Dreaming lifecycle settlement should not fail');
});

test('a dream-created desire wakes a sleeping resident into one bounded work turn', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: { version: 1, mode: 'asleep', reason: 'no_pending_work', desires: [], intentions: [], items: [] },
  };
  const storage = {
    listResidents: () => [{ id: 'resident-dream-wake', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  let dreams = 0;
  const dreamingCoordinator = {
    async runIfDue() {
      dreams += 1;
      if (dreams > 1) return { status: 'skipped', reason: 'minimum_interval_not_elapsed' };
      const result = await stack.addDesire('resident-dream-wake', {
        content: 'Investigate a question that surfaced in a recent experience',
        source_ids: ['experience-dream-1'],
      });
      return { status: 'completed', ...result };
    },
  };
  const calls = [];
  let resolveWorkStarted;
  const workStarted = new Promise(resolve => { resolveWorkStarted = resolve; });
  const api = {
    async runAgencyCycle(id, body, options) {
      calls.push(options.work_item);
      resolveWorkStarted();
      return { success: true, data: { status: 'completed' } };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, dreamingCoordinator, now: clock.now,
  });
  scheduler.start();
  await scheduler.tick();
  await waitForSignal(workStarted, 'the Dreaming-created desire to be admitted as one bounded work turn');
  await scheduler.stop();

  assert.equal(dreams, 2, 'one sleeping dream pass and one post-work throttled check');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'desire');
  assert.equal(stack.list('resident-dream-wake').mode, 'asleep');
  assert.equal(stack.list('resident-dream-wake').desires[0].status, 'considered');
  assert.equal(settings.next_wake_at, null);
});

test('active durable intentions resume beyond six slices and permit rest without scheduler markers', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-09T12:00:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-continuous', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const calls = [];
  let intentionId = null;
  const api = {
    async runAgencyCycle(_id, _body, options) {
      calls.push(options.work_item.type);
      if (calls.length === 1) {
        const created = await stack.manageIntention('resident-continuous', {
          action: 'create',
          title: 'Verify the useful lead',
          description: 'Follow up on the research lead from the previous work slice.',
          next_action: 'Check the source and confirm whether the lead is reliable.',
        });
        intentionId = created.intention.id;
      } else if (calls.length < 8) {
        // Rewording the next action is not progress. Attach a genuinely new
        // source event to the active intention so this fixture exercises the
        // supported path for continuing work across multiple slices.
        await stack.manageIntention('resident-continuous', {
          action: 'update',
          intention_id: intentionId,
          next_action: `Advance to the next verified research step (${calls.length}).`,
        });
        await stack.addDesire('resident-continuous', {
          content: 'Verify the useful lead',
          source_ids: [`research-observation-${calls.length}`],
        });
      } else if (calls.length === 8) {
        await stack.manageIntention('resident-continuous', {
          action: 'complete', intention_id: intentionId,
        });
      }
      return {
        success: true,
        data: { status: 'completed', assistant_message: { content: 'Work checkpoint complete.' } },
      };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now, maxSessionSlices: 8,
  });
  scheduler.start();
  await scheduler.tick();
  for (let attempt = 0; attempt < 200 && (calls.length < 8 || stack.list('resident-continuous').mode !== 'asleep'); attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  await scheduler.stop();

  assert.deepEqual(calls, ['self_directed', ...Array(7).fill('intention')]);
  assert.equal(stack.list('resident-continuous').mode, 'asleep');
  assert.equal(stack.list('resident-continuous').session_slices, 0);
  assert.equal(stack.list('resident-continuous').last_session_slices, 8);
});
test('scheduler holds the resident model while awake and releases it on sleep', async () => {
  const clock = fakeClock('2026-12-11T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: clock.now().toISOString(),
    lifecycle: {
      version: 1, mode: 'awake', phase: 'considering', reason: 'startup',
      desires: [], intentions: [], items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: 'resident-warmth', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
  };
  const residencyEvents = [];
  const residencyBroker = {
    async setResidentAwake(input) {
      residencyEvents.push({ type: 'awake', ...input });
      return { retained: true };
    },
    setResidentAsleep(residentId) {
      residencyEvents.push({ type: 'asleep', residentId });
      return true;
    },
  };
  const api = {
    async runAgencyCycle() {
      return {
        success: true,
        data: {
          status: 'completed',
          assistant_message: { content: 'Nothing else worthwhile remains; I am resting.' },
        },
      };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, now: clock.now, residencyBroker,
    resolveModelKey: () => 'ollama/qwen3:4b',
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  for (let attempt = 0; attempt < 20 && settings.lifecycle?.mode !== 'asleep'; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  await scheduler.stop();

  assert.ok(residencyEvents.some(event => event.type === 'awake' &&
    event.modelKey === 'ollama/qwen3:4b'));
  assert.ok(residencyEvents.some(event => event.type === 'asleep' &&
    event.residentId === 'resident-warmth'));
  assert.equal(settings.lifecycle.mode, 'asleep');
});


test('autonomy scheduler honors resident rest without resuming intentions or running routine dreams', async () => {
  const clock = fakeClock('2026-12-11T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-11T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-explicit-rest', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const intention = await stack.manageIntention('resident-explicit-rest', {
    action: 'create', title: 'Long-running resident interest',
    next_action: 'Continue exploring',
  });
  await stack.enqueue('resident-explicit-rest', {
    id: 'queued-during-rest', type: 'self_directed', payload: { reason: 'preserve this work' },
  });
  let calls = 0;
  let dreams = 0;
  const api = {
    async runAgencyCycle() {
      calls += 1;
      const rest = await stack.setMode('resident-explicit-rest', 'asleep', 'resident_rest', {
        allowPending: true, residentChoice: true,
      });
      assert.equal(rest.success, true);
      return { success: true, data: { status: 'completed' } };
    },
  };
  const dreamingCoordinator = {
    async runIfDue() { dreams += 1; return { status: 'completed' }; },
  };
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, dreamingCoordinator, now: clock.now,
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.tick();

  let lifecycle = stack.list('resident-explicit-rest');
  assert.equal(calls, 1, 'rest must prevent the scheduler from starting another slice');
  assert.equal(dreams, 0, 'routine dreaming must not override explicit rest');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.phase, 'asleep');
  assert.equal(lifecycle.current_intention_id, null);
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.session_slices, 0);
  assert.equal(lifecycle.last_session_slices, 1,
    'the slice that invoked rest belongs to the session that just ended');
  assert.equal(lifecycle.intentions.find(item => item.id === intention.intention.id).status, 'active');
  assert.equal(lifecycle.items.find(item => item.id === 'queued-during-rest').status, 'pending');
  assert.equal(settings.next_wake_at, null);
  assert.equal(settings.last_status, 'resident_resting');

  await stack.enqueue('resident-explicit-rest', {
    id: 'owner-wake-event', type: 'owner_message', source_id: 'owner-wake:1',
    payload: { content: 'A new owner message' },
  });
  lifecycle = stack.list('resident-explicit-rest');
  assert.equal(lifecycle.mode, 'awake', 'a new external event explicitly wakes the resident');
  assert.equal(lifecycle.rest_kind, null);
  assert.equal(lifecycle.items.find(item => item.id === 'queued-during-rest').status, 'pending');
  await scheduler.stop();
});


test('a runtime failure after an explicit rest decision cannot wake the resident again', async () => {
  const clock = fakeClock('2026-12-11T13:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-11T12:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-rest-then-error', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-rest-then-error', {
    id: 'rest-then-error-work', type: 'self_directed',
  });
  const api = {
    async runAgencyCycle() {
      await stack.setMode('resident-rest-then-error', 'asleep', 'resident_rest', {
        allowPending: true, residentChoice: true,
      });
      throw new Error('Provider failed after the rest tool completed');
    },
  };
  const scheduler = new AutonomyScheduler({ storage, api, workStack: stack, now: clock.now });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list('resident-rest-then-error');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.phase, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.session_slices, 0);
  assert.equal(lifecycle.last_session_slices, 1);
  assert.equal(lifecycle.items.find(item => item.id === 'rest-then-error-work').status, 'failed');
  assert.equal(settings.last_status, 'resident_resting');
  assert.equal(settings.last_error, 'Provider failed after the rest tool completed');
  assert.equal(settings.next_wake_at, null);
});


test('scheduler wake admission ignores a same-turn continuation but accepts a later owner turn', async () => {
  const settings = new Map();
  const storage = {
    listResidents: () => [],
    getResidentAutonomySettings(id) {
      return settings.get(id) || { lifecycle: { mode: 'awake', desires: [], intentions: [], items: [] } };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage });
  const residencyEvents = [];
  const residencyBroker = {
    async setResidentAwake(input) {
      residencyEvents.push({ type: 'awake', ...input });
      return { retained: true };
    },
    async setResidentAsleep(residentId) {
      residencyEvents.push({ type: 'asleep', residentId });
      return true;
    },
  };
  await stack.setMode('resident-wake-admission', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true, restSourceTurnId: 'owner-turn-rested',
  });
  const scheduler = new AutonomyScheduler({
    storage, api: {}, workStack: stack, residencyBroker,
    resolveModelKey: () => 'ollama/test-model',
  });
  scheduler.start();

  assert.equal(scheduler.wakeResident('resident-wake-admission', {
    sourceTurnId: 'owner-turn-rested', turnCompleted: true,
  }), false);
  for (let attempt = 0; attempt < 20 && !residencyEvents.some(event => event.type === 'asleep'); attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(residencyEvents.some(event => event.type === 'asleep'), true,
    'the model is released after the owner turn that requested rest completes');
  assert.equal(stack.list('resident-wake-admission').mode, 'asleep');

  assert.equal(scheduler.wakeResident('resident-wake-admission', {
    sourceTurnId: 'owner-turn-later',
    externalEvent: true,
  }), true);
  for (let attempt = 0; attempt < 20 && stack.list('resident-wake-admission').mode !== 'awake'; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(stack.list('resident-wake-admission').mode, 'awake');
  assert.equal(stack.list('resident-wake-admission').rest_kind, null);
  assert.equal(residencyEvents.some(event => event.type === 'awake'), true,
    'a genuinely new event restores model residency');
  await scheduler.stop();
});



test('runAgencyCycle reports a proven pre-turn exception as safe to retry, not interrupted work', async () => {
  const activities = [];
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getResidentAutonomySettings: () => ({}),
    getConversationTurnByIdempotencyKey: () => null,
    createConversation() {
      throw new Error('Simulated conversation setup failure before turn creation.');
    },
    addAgencyActivity: activity => {
      activities.push(activity);
      return activity;
    },
  };
  const api = new HouseAPI(storage, { runtime: { isInitialized: true } });
  const result = await api.runAgencyCycle('resident-pre-turn-failure', { timeout: 60000 }, {
    idempotency_key: 'pre-turn-failure-attempt',
    source: 'autonomy',
    work_item: { id: 'pre-turn-failure-work', type: 'continuation', payload: {} },
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'AGENCY_CYCLE_NOT_DISPATCHED');
  assert.equal(result.data.dispatch_state, 'not_dispatched');
  assert.equal(result.data.safe_to_retry, true);
  assert.equal(activities.length, 1);
});

test('runAgencyCycle fails closed when its initial exact idempotency lookup is unavailable', async () => {
  let conversationCreates = 0;
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getResidentAutonomySettings: () => ({}),
    getConversationTurnByIdempotencyKey() {
      throw new Error('Simulated exact attempt lookup outage.');
    },
    createConversation() {
      conversationCreates += 1;
      throw new Error('House must not create a conversation after an inconclusive idempotency lookup.');
    },
    addAgencyActivity: activity => activity,
  };
  const api = new HouseAPI(storage, { runtime: { isInitialized: true } });
  const result = await api.runAgencyCycle('resident-unknown-pre-turn-failure', { timeout: 60000 }, {
    idempotency_key: 'unknown-pre-turn-failure-attempt',
    source: 'autonomy',
    work_item: { id: 'unknown-pre-turn-failure-work', type: 'continuation', payload: {} },
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'AGENCY_CYCLE_OUTCOME_UNKNOWN');
  assert.equal(result.data.outcome_uncertain, true);
  assert.equal(result.data.dispatch_state, 'uncertain');
  assert.notEqual(result.data.safe_to_retry, true);
  assert.equal(conversationCreates, 0, 'an inconclusive lookup must not create a second attempt');
});


test('runAgencyCycle fails closed when a terminal turn recovery journal cannot be inspected', async () => {
  let lookups = 0;
  const terminalTurn = {
    id: 'agency-cycle-journal-unreadable-turn',
    resident_id: 'resident-journal-unreadable',
    conversation_id: 'agency-cycle-journal-unreadable-conversation',
    idempotency_key: 'journal-unreadable-attempt',
    status: 'failed',
    error: 'A setup step failed after the House turn was created.',
  };
  let settings = {};
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getResidentAutonomySettings: () => ({ ...settings }),
    updateResidentAutonomySettings: (_id, value) => { settings = { ...value }; },
    getConversationTurnByIdempotencyKey() {
      lookups += 1;
      return lookups === 1 ? null : terminalTurn;
    },
    createConversation: input => ({
      id: 'agency-cycle-journal-unreadable-conversation',
      resident_id: input.resident_id,
      kind: input.kind,
    }),
    listConversationTurnToolCalls() {
      throw new Error('Simulated capability journal read failure.');
    },
    addAgencyActivity: activity => activity,
  };
  const api = new HouseAPI(storage, { runtime: { isInitialized: true } });
  api.addConversationMessage = async () => {
    throw new Error('Simulated post-turn setup failure.');
  };
  const result = await api.runAgencyCycle('resident-journal-unreadable', { timeout: 60000 }, {
    idempotency_key: 'journal-unreadable-attempt',
    source: 'autonomy',
    work_item: { id: 'journal-unreadable-work', type: 'continuation', payload: {} },
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'AGENCY_CYCLE_OUTCOME_UNKNOWN');
  assert.equal(result.data.outcome_uncertain, true);
  assert.equal(result.data.dispatch_state, 'uncertain');
  assert.match(result.data.recovery_inspection_error, /capability journal read failure/);
});

test('runAgencyCycle keeps an exception outcome uncertain when the catch-path exact lookup fails', async () => {
  let lookups = 0;
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getResidentAutonomySettings: () => ({}),
    getConversationTurnByIdempotencyKey() {
      lookups += 1;
      if (lookups === 1) return null;
      throw new Error('Exact attempt lookup failed while reconciling the setup exception.');
    },
    createConversation() {
      throw new Error('Simulated conversation setup failure.');
    },
    addAgencyActivity: activity => activity,
  };
  const api = new HouseAPI(storage, { runtime: { isInitialized: true } });
  const result = await api.runAgencyCycle('resident-unknown-catch-failure', { timeout: 60000 }, {
    idempotency_key: 'unknown-catch-failure-attempt',
    source: 'autonomy',
    work_item: { id: 'unknown-catch-failure-work', type: 'continuation', payload: {} },
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'AGENCY_CYCLE_OUTCOME_UNKNOWN');
  assert.equal(result.data.outcome_uncertain, true);
  assert.equal(result.data.dispatch_state, 'uncertain');
});

test('owner pause prevents scheduler admission and preserves queued work until resume', async () => {
  const clock = fakeClock('2026-12-11T20:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 60000,
    next_wake_at: '2026-12-11T19:59:00.000Z',
    lifecycle: {
      version: 1, mode: 'awake', phase: 'considering', reason: 'startup',
      owner_paused: true, owner_pause_reason: 'owner maintenance',
      desires: [], intentions: [], items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: 'resident-paused', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-paused', {
    id: 'paused-work', type: 'continuation', source_id: 'event:paused',
    payload: { reason: 'must remain queued' },
  });
  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage, api: { async runAgencyCycle() { calls += 1; return { success: true, data: { status: 'completed' } }; } },
    workStack: stack, now: clock.now,
  });
  scheduler.start();
  await scheduler.tick();
  assert.equal(calls, 0);
  assert.equal(stack.list('resident-paused').items.find(item => item.id === 'paused-work').status, 'pending');
  assert.equal(scheduler.wakeResident('resident-paused'), false);

  await stack.setOwnerPaused('resident-paused', false);
  scheduler.wakeResident('resident-paused');
  await scheduler.tick();
  await scheduler.stop();
  assert.equal(calls, 1);
  assert.equal(stack.list('resident-paused').items.find(item => item.id === 'paused-work').status, 'completed');
});


test('owner pause racing with autonomy dispatch preserves the claimed work for resume', async () => {
  const clock = fakeClock('2026-12-11T20:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-11T19:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-pause-race', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return settings;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-pause-race', {
    id: 'pause-race-work',
    type: 'continuation',
    source_id: 'event:pause-race',
    payload: { reason: 'preserve this task through an owner pause' },
  });

  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    api: {
      async runAgencyCycle() {
        calls += 1;
        if (calls === 1) {
          // Simulate the owner pausing after the scheduler's final pre-dispatch
          // check but before the API admits the cycle.
          await stack.setOwnerPaused(
            'resident-pause-race', true, 'owner pause raced with dispatch',
          );
          return {
            success: false,
            code: 'RESIDENT_PAUSED',
            error: 'Resident autonomy is paused by the owner.',
          };
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await scheduler.tick();
  let lifecycle = stack.list('resident-pause-race');
  assert.equal(calls, 1);
  assert.equal(lifecycle.owner_paused, true);
  assert.equal(
    lifecycle.items.find(item => item.id === 'pause-race-work').status,
    'pending',
    'a cycle refused by the pause gate never started and must not create an interrupted checkpoint',
  );
  assert.equal(settings.last_status, 'owner_paused');

  await stack.setOwnerPaused('resident-pause-race', false);
  await scheduler.tick();
  await scheduler.stop();

  lifecycle = stack.list('resident-pause-race');
  assert.equal(calls, 2, 'the original task should resume after the owner clears the pause');
  assert.equal(
    lifecycle.items.find(item => item.id === 'pause-race-work').status,
    'completed',
  );
});


test('autonomy defers a cycle already in progress without failing the work item', async () => {
  const clock = fakeClock('2026-12-11T20:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-11T19:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-cycle-busy', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return settings;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-cycle-busy', {
    id: 'cycle-busy-work',
    type: 'continuation',
    source_id: 'event:cycle-busy',
    payload: { reason: 'preserve work while another cycle owns admission' },
  });
  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    api: {
      async runAgencyCycle() {
        calls += 1;
        if (calls === 1) {
          return {
            success: false,
            code: 'AGENCY_CYCLE_IN_PROGRESS',
            error: 'A planning cycle is already running for this resident.',
          };
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await scheduler.tick();
  let item = stack.list('resident-cycle-busy').items.find(entry => entry.id === 'cycle-busy-work');
  assert.equal(calls, 1);
  assert.equal(item.status, 'pending');
  assert.equal(settings.last_status, 'retry_scheduled');
  assert.equal(settings.last_error, null);
  assert.equal(Date.parse(item.available_at), Date.parse('2026-12-11T20:00:05.000Z'));

  clock.advance(5000);
  await scheduler.tick();
  await scheduler.stop();
  item = stack.list('resident-cycle-busy').items.find(entry => entry.id === 'cycle-busy-work');
  assert.equal(calls, 2);
  assert.equal(item.status, 'completed');
});

test('owner lifecycle pause and resume are durable and do not override resident rest', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-owner-lifecycle-control-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({ id: 'resident-owner-control', name: 'Owner Control', system_prompt: 'Test', state: {} });
  const api = new HouseAPI(storage);
  assert.equal((await api.controlResidentLifecycle('resident-owner-control', { action: 'pause', reason: 'maintenance' })).success, true);
  let lifecycle = api.getResidentLifecycle('resident-owner-control').data;
  assert.equal(lifecycle.owner_paused, true);
  assert.equal(lifecycle.owner_pause_reason, 'maintenance');

  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage });
  await stack.setMode('resident-owner-control', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });
  assert.equal((await api.controlResidentLifecycle('resident-owner-control', { action: 'resume' })).success, true);
  lifecycle = api.getResidentLifecycle('resident-owner-control').data;
  assert.equal(lifecycle.owner_paused, false);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal((await api.controlResidentLifecycle('resident-owner-control', { action: 'restart' })).success, false);
});

test('cross-resident admission serves higher-priority queued events before routine work', async () => {
  const clock = fakeClock('2026-12-11T20:00:00.000Z');
  const residents = [
    { id: 'resident-routine-first', status: 'active' },
    { id: 'resident-urgent-second', status: 'active' },
  ];
  const settings = new Map(residents.map(resident => [resident.id, {
    enabled: true, interval_minutes: 60, timeout_ms: 60000, next_wake_at: null,
  }]));
  const storage = {
    listResidents: () => residents,
    getResidentAutonomySettings: id => structuredClone(settings.get(id)),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, structuredClone(value)); return value; },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue('resident-routine-first', {
    id: 'routine-continuation', type: 'continuation',
  });
  await stack.enqueue('resident-urgent-second', {
    id: 'urgent-owner-message', type: 'owner_message',
    payload: { content: 'Please handle this first.' },
  });
  const calls = [];
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(id, _body, options) {
        calls.push({ id, type: options.work_item.type });
        return { success: true, data: { status: 'completed' } };
      },
    },
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.deepEqual(calls.map(call => call.id), [
    'resident-urgent-second',
    'resident-routine-first',
  ]);
  assert.deepEqual(calls.map(call => call.type), ['owner_message', 'continuation']);
});


test('owner activation wakes an idle resident but does not override a timed rest', async () => {
  const clock = fakeClock('2026-12-11T20:00:00.000Z');
  const storageSettings = new Map([
    ['idle', { enabled: true, next_wake_at: '2026-12-11T20:10:00.000Z',
      lifecycle: { mode: 'asleep', phase: 'asleep', items: [], desires: [], intentions: [] } }],
    ['resting', { enabled: true, next_wake_at: '2026-12-11T20:10:00.000Z', lifecycle: {
      mode: 'asleep', phase: 'asleep', rest_kind: 'session_limit',
      rest_until: '2026-12-11T20:05:00.000Z', items: [], desires: [], intentions: [],
    } }],
  ]);
  const storage = {
    listResidents: () => [
      { id: 'idle', status: 'active' },
      { id: 'resting', status: 'active' },
    ],
    getResidentAutonomySettings: id => structuredClone(storageSettings.get(id)),
    updateResidentAutonomySettings: (id, value) => { storageSettings.set(id, structuredClone(value)); return value; },
  };
  const scheduler = new AutonomyScheduler({ storage, api: {}, now: clock.now });
  // Avoid the startup sweep: this test isolates explicit activation from
  // ordinary due-work polling. The idle resident is woken by the request;
  // the timed-rest resident is deliberately not due.
  scheduler.isRunning = true;

  assert.equal(scheduler.wakeResident('idle', { ownerActivation: true }), true);
  assert.equal(scheduler.wakeResident('resting', { ownerActivation: true }), false);
  for (let attempt = 0; attempt < 20 && storageSettings.get('idle').lifecycle.mode !== 'awake'; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  await scheduler.stop();
  assert.equal(storageSettings.get('idle').lifecycle.mode, 'awake');
  assert.equal(storageSettings.get('resting').lifecycle.mode, 'asleep');
});



test('owner-approved work runs execute bounded slices while scheduled autonomy is disabled', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-scheduler-'));
  const databasePath = join(directory, 'house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'work-run-scheduler-resident',
    name: 'Work Run Scheduler Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const workRunConversation = storage.createConversation({
    id: 'work-run-scheduler-conversation',
    resident_id: 'work-run-scheduler-resident',
  });
  const workRunTurn = storage.createConversationTurn({
    resident_id: 'work-run-scheduler-resident',
    conversation_id: workRunConversation.id,
    idempotency_key: 'work-run-scheduler-turn-1',
    user_message: { id: 'work-run-scheduler-turn-1', content: 'Execute one bounded work slice.' },
  }).turn;
  storage.updateResidentAutonomySettings('work-run-scheduler-resident', {
    ...storage.getResidentAutonomySettings('work-run-scheduler-resident'),
    enabled: false,
    interval_minutes: 360,
    timeout_ms: 600000,
    next_wake_at: null,
  });

  const run = storage.createWorkRun({
    resident_id: 'work-run-scheduler-resident',
    title: 'Long-running test objective',
    objective: 'Complete a durable objective over independently bounded slices.',
    max_duration_ms: 5 * 60 * 60 * 1000,
  });
  const stack = new ResidentWorkStack({ storage });
  await stack.enqueue('work-run-scheduler-resident', {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    priority: 85,
    payload: {
      work_run_id: run.id,
      title: run.title,
      objective: run.objective,
      deadline_at: run.deadline_at,
      slice_timeout_ms: run.slice_timeout_ms,
      next_action: 'Start the first bounded step.',
    },
  });
  // An unrelated queued item must not be consumed just because this run is
  // allowed to execute while ordinary autonomy is disabled.
  await stack.enqueue('work-run-scheduler-resident', {
    id: 'unrelated-resident-work',
    type: 'continuation',
    payload: { title: 'Unrelated resident work' },
  });

  // An explicitly approved work run is classified to interrupt resident rest.
  await stack.setMode('work-run-scheduler-resident', 'asleep', 'resident_rest', {
    allowPending: true, residentChoice: true,
  });

  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle(_residentId, body, options) {
        dispatched.push({ body, options });
        return {
          success: true,
          data: {
            status: 'completed',
            turn: { id: workRunTurn.id },
          },
        };
      },
    },
    now: () => new Date(),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    maxSessionSlices: 1,
    maxSessionDurationMs: 60_000,
    sessionRestMs: 60_000,
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].body.timeout, 30 * 60 * 1000);
  assert.equal(dispatched[0].options.source, 'work_run');
  assert.equal(dispatched[0].options.work_item.payload.work_run_id, run.id);
  assert.equal(dispatched[0].options.work_item.id, `${run.id}:slice:1`);
  const completed = storage.getWorkRun(run.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.completed_slices, 1);
  assert.equal(completed.last_turn_id, workRunTurn.id);
  const lifecycle = stack.list('work-run-scheduler-resident');
  assert.equal(lifecycle.rest_kind, null, 'the admitted work run clears the interrupted rest state');
  assert.equal(lifecycle.items.find(item => item.id === `${run.id}:slice:1`).status, 'completed');
  assert.equal(lifecycle.items.find(item => item.id === 'unrelated-resident-work').status, 'pending');
  assert.equal(lifecycle.session_slices, 0,
    'explicit work runs have their own budget and do not consume autonomy-session slices');
});


test('expired work runs are settled even when their lifecycle item is still pending', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-expiry-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'expired-work-run-resident',
    name: 'Expired Work Run Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  storage.updateResidentAutonomySettings('expired-work-run-resident', {
    ...storage.getResidentAutonomySettings('expired-work-run-resident'),
    enabled: false,
    next_wake_at: null,
  });
  const run = storage.createWorkRun({
    resident_id: 'expired-work-run-resident',
    title: 'Expired queued objective',
    objective: 'This run must expire before any queued slice can dispatch.',
    max_duration_ms: 60 * 60 * 1000,
  });
  const stack = new ResidentWorkStack({ storage });
  const queued = await stack.enqueue('expired-work-run-resident', {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title },
  });
  assert.equal(queued.item.status, 'pending');

  let dispatches = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: { async runAgencyCycle() { dispatches += 1; return { success: true, data: { status: 'completed' } }; } },
    now: () => new Date('2099-01-01T00:00:00.000Z'),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatches, 0);
  assert.equal(storage.getWorkRun(run.id).status, 'expired');
  assert.equal(stack.list('expired-work-run-resident').items.find(item => item.id === queued.item.id).status, 'failed');
});


test('a structural work-run hold blocks all resident inference until owner review', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-structural-admission-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const resident = storage.createResident({
    id: 'structural-admission-resident',
    name: 'Structural Admission Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'structural-admission-conversation',
    resident_id: resident.id,
  });
  storage.updateResidentAutonomySettings(resident.id, {
    ...storage.getResidentAutonomySettings(resident.id),
    enabled: true,
    next_wake_at: new Date().toISOString(),
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Do not bypass the structural hold',
    objective: 'No unrelated resident inference may start before owner review.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'blocked_uncertain',
    recovery_requires_owner_attestation: true,
    error: 'The original work lease could not be tied to an exact turn.',
  });
  let dispatches = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { dispatches += 1; return { success: true }; } },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatches, 0);
  assert.equal(scheduler.workStack.list(resident.id).mode, 'asleep');
  assert.equal(scheduler.workStack.list(resident.id).reason, 'provider_outcome_uncertain');
  assert.equal(storage.getResidentAutonomySettings(resident.id).last_status, 'blocked_uncertain');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
});


test('a work run with an expired lease and no attempt identity requires run-level owner attestation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-structural-recovery-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const resident = storage.createResident({
    id: 'structural-work-run-resident',
    name: 'Structural Work Run Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'structural-work-run-conversation',
    resident_id: resident.id,
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Recover a missing attempt identity',
    objective: 'Do not guess which provider attempt owns an expired lease.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, { status: 'running' });
  const stack = new ResidentWorkStack({ storage });
  const queued = await stack.enqueue(resident.id, {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const claimed = await stack.claimNext(resident.id);
  assert.equal(claimed.id, queued.item.id);
  const settings = storage.getResidentAutonomySettings(resident.id);
  const lifecycle = stack.list(resident.id);
  const claim = lifecycle.items.find(item => item.id === claimed.id);
  claim.active_attempt_key = null;
  claim.lease_expires_at = new Date(Date.now() - 1000).toISOString();
  storage.updateResidentAutonomySettings(resident.id, { ...settings, lifecycle });

  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: { async runAgencyCycle() { throw new Error('An uncertain work run must not dispatch.'); } },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const blocked = storage.getWorkRun(run.id);
  assert.equal(blocked.status, 'blocked_uncertain');
  assert.equal(blocked.recovery_requires_owner_attestation, true);
  assert.equal(stack.list(resident.id).reason, 'provider_outcome_uncertain');
  assert.equal(stack.list(resident.id).items.find(item => item.id === claimed.id).status, 'claimed');
});


test('resuming a reconciled work run dispatches a fresh slice when its prior House turn completed but its slice was blocked', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-reconciled-completed-turn-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const resident = storage.createResident({
    id: 'work-run-reconciled-completed-resident',
    name: 'Reconciled Completed Turn Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'work-run-reconciled-completed-conversation',
    resident_id: resident.id,
  });
  storage.updateResidentAutonomySettings(resident.id, {
    ...storage.getResidentAutonomySettings(resident.id),
    enabled: false,
    next_wake_at: null,
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Continue after provider reconciliation',
    objective: 'Complete the approved objective in bounded slices.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, { status: 'running' });
  const stack = new ResidentWorkStack({ storage });
  const queued = await stack.enqueue(resident.id, {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const claimed = await stack.claimNext(resident.id);
  assert.equal(claimed.id, queued.item.id);

  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'work-run-reconciled-completed-user', content: 'First bounded slice.' },
  }).turn;
  storage.startConversationTurn(turn.id);
  const timestamp = new Date().toISOString();
  const attempt = storage.beginProviderAttempt({
    request_id: 'work-run-reconciled-completed-provider',
    turn_id: turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: timestamp,
    dispatched_at: timestamp,
  });
  storage.markProviderAttemptRunning(attempt.request_id);
  storage.finishProviderAttempt({
    request_id: attempt.request_id,
    status: 'uncertain',
    error_code: 'transport_outcome_uncertain',
    finished_at: timestamp,
  });
  const completedTurn = storage.completeConversationTurn(turn.id, {
    id: 'work-run-reconciled-completed-assistant',
    content: 'House turn completed, but the provider outcome still required review.',
  }).turn;
  assert.equal(completedTurn.status, 'completed');

  const failedSlice = await stack.settle(resident.id, claimed.id, claimed.lease_id, 'failed', {
    turn_id: turn.id,
    status: 'completed',
    error: 'The slice was held for provider reconciliation.',
    recovered_after_restart: true,
    work_run_id: run.id,
  });
  assert.equal(failedSlice.success, true);
  storage.updateWorkRun(run.id, {
    status: 'blocked_uncertain',
    last_turn_id: turn.id,
    completed_slices: 0,
    error: 'The previous slice has an unresolved provider outcome.',
  });
  await stack.setMode(resident.id, 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  await stack.setOwnerPaused(resident.id, true, 'owner_review');

  let scheduler;
  const dispatched = [];
  scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle(residentId, _body, options) {
        dispatched.push(options);
        const suffix = options.idempotency_key.replace(/[^a-zA-Z0-9_-]/g, '_');
        const nextTurn = storage.createConversationTurn({
          resident_id: residentId,
          conversation_id: conversation.id,
          idempotency_key: options.idempotency_key,
          user_message: { id: `work-run-reconciled-next-user:${suffix}`, content: 'Continue the work run.' },
        }).turn;
        storage.startConversationTurn(nextTurn.id);
        const completed = storage.completeConversationTurn(nextTurn.id, {
          id: `work-run-reconciled-next-assistant:${suffix}`,
          content: 'The fresh bounded continuation completed.',
        });
        return { success: true, data: { status: 'completed', turn: completed.turn } };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const api = new HouseAPI(storage, { workStack: stack, autonomyScheduler: scheduler });

  const reconciled = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: turn.id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'I verified that the local provider was no longer processing this request.',
  });
  assert.equal(reconciled.success, true);
  assert.equal(storage.getWorkRun(run.id).status, 'paused');
  assert.equal(storage.getConversationTurn(turn.id).status, 'completed',
    'owner reconciliation must not rewrite the already-completed House turn');

  const residentResume = await api.controlResidentLifecycle(resident.id, { action: 'resume' });
  assert.equal(residentResume.success, true,
    'owner resume clears the reconciled House safety hold explicitly');
  const resumed = await api.controlResidentWorkRun(resident.id, run.id, { action: 'resume' });
  assert.equal(resumed.success, true);
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1,
    'the completed House turn must not cause the blocked work-run slice to be silently skipped');
  assert.equal(dispatched[0].work_item.type, 'work_run');
  assert.match(dispatched[0].work_item.id, new RegExp(`^${run.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:resume:1:`));
  assert.equal(storage.getConversationTurnByIdempotencyKey(resident.id, dispatched[0].idempotency_key).status, 'completed');
  assert.equal(storage.getWorkRun(run.id).completed_slices, 1);
  assert.equal(storage.getWorkRun(run.id).last_turn_id,
    storage.getConversationTurnByIdempotencyKey(resident.id, dispatched[0].idempotency_key).id);
});

test('owner work run controls pause, resume, cancel, and block uncertain outcomes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-controls-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'work-run-controls-resident',
    name: 'Work Run Controls Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const wakes = [];
  const settledItems = [];
  const pendingRunItem = {
    id: 'cancelled-run-pending-slice',
    type: 'work_run',
    source_id: 'pending-cancel-run',
    status: 'pending',
    payload: { work_run_id: 'pending-cancel-run' },
  };
  const workStack = {
    list: () => ({ items: [pendingRunItem] }),
    async settlePending(_residentId, itemId, outcome, details) {
      settledItems.push({ itemId, outcome, details });
      pendingRunItem.status = outcome;
      return { success: true };
    },
  };
  const api = new HouseAPI(storage, {
    workStack,
    autonomyScheduler: {
      wakeResident: (residentId, options) => wakes.push({ residentId, options }),
    },
  });
  const run = storage.createWorkRun({
    resident_id: 'work-run-controls-resident',
    title: 'Controllable run',
    objective: 'Exercise pause, resume, cancel, and uncertain-state protection.',
    max_duration_ms: 5 * 60 * 60 * 1000,
    slice_timeout_ms: 600000,
  });
  assert.equal(api.listResidentWorkRuns('work-run-controls-resident').data.runs[0].id, run.id);
  const paused = await api.controlResidentWorkRun('work-run-controls-resident', run.id, { action: 'pause' });
  assert.equal(paused.success, true);
  assert.equal(paused.data.run.status, 'paused');
  assert.equal(paused.data.current_slice, 'allowed_to_finish');

  const resumed = await api.controlResidentWorkRun('work-run-controls-resident', run.id, { action: 'resume' });
  assert.equal(resumed.success, true);
  assert.equal(resumed.data.run.status, 'running');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].options.externalEvent, true);

  storage.updateWorkRun(run.id, { status: 'blocked_uncertain', error: 'Unresolved tool operation.' });
  const blocked = await api.controlResidentWorkRun('work-run-controls-resident', run.id, { action: 'resume' });
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, 'WORK_RUN_BLOCKED_UNCERTAIN');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
  const blockedCancel = await api.controlResidentWorkRun(
    'work-run-controls-resident', run.id, { action: 'cancel' },
  );
  assert.equal(blockedCancel.success, false);
  assert.equal(blockedCancel.code, 'WORK_RUN_BLOCKED_UNCERTAIN');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');

  storage.createResident({
    id: 'work-run-cancellable-resident',
    name: 'Cancellable Work Run Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const cancelledRun = storage.createWorkRun({
    resident_id: 'work-run-cancellable-resident',
    title: 'Cancellable run',
    objective: 'Cancel without an active provider turn.',
    max_duration_ms: 60 * 60 * 1000,
    slice_timeout_ms: 600000,
  });
  pendingRunItem.source_id = cancelledRun.id;
  pendingRunItem.payload.work_run_id = cancelledRun.id;
  const cancelled = await api.controlResidentWorkRun('work-run-cancellable-resident', cancelledRun.id, { action: 'cancel' });
  assert.equal(cancelled.success, true);
  assert.equal(cancelled.data.run.status, 'cancelled');
  assert.equal(pendingRunItem.status, 'cancelled');
  assert.equal(settledItems.at(-1).outcome, 'cancelled');
  const afterCancelResume = await api.controlResidentWorkRun('work-run-cancellable-resident', cancelledRun.id, { action: 'resume' });
  assert.equal(afterCancelResume.success, false);
});


test('work run cancellation blocks when House cannot confirm the active slice stopped', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-cancel-uncertain-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'work-run-cancel-resident',
    name: 'Work Run Cancel Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'work-run-cancel-conversation',
    resident_id: 'work-run-cancel-resident',
  });
  const turn = storage.createConversationTurn({
    resident_id: 'work-run-cancel-resident',
    conversation_id: conversation.id,
    idempotency_key: 'work-run-active-turn',
    user_message: { id: 'work-run-active-turn', content: 'A slice that is still active.' },
  });
  storage.startConversationTurn(turn.turn.id);
  const run = storage.createWorkRun({
    resident_id: 'work-run-cancel-resident',
    conversation_id: conversation.id,
    source_turn_id: turn.turn.id,
    title: 'Cancel an active run',
    objective: 'Verify cancellation remains blocked when the provider state cannot be confirmed.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'running',
    started_at: new Date().toISOString(),
    last_turn_id: turn.turn.id,
  });
  const api = new HouseAPI(storage, {
    turnCoordinator: {
      getResidentStats: () => ({ active: 1, queued: 0, turn_ids: [turn.turn.id] }),
    },
  });
  api.cancelAgencyCycle = async () => ({
    success: false,
    code: 'AGENCY_CYCLE_NOT_CANCELLED',
    error: 'The active runtime turn could not be cancelled.',
  });

  const result = await api.controlResidentWorkRun(
    'work-run-cancel-resident',
    run.id,
    { action: 'cancel' },
  );
  assert.equal(result.success, false);
  assert.equal(result.code, 'WORK_RUN_BLOCKED_UNCERTAIN');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
  assert.equal(storage.getConversationTurn(turn.turn.id).status, 'running');
});


test('slice settlement never overwrites a concurrent owner work run cancellation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-cancel-race-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  storage.createResident({
    id: 'work-run-race-resident',
    name: 'Work Run Race Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const raceConversation = storage.createConversation({
    id: 'work-run-race-conversation',
    resident_id: 'work-run-race-resident',
  });
  const raceTurn = storage.createConversationTurn({
    resident_id: 'work-run-race-resident',
    conversation_id: raceConversation.id,
    idempotency_key: 'work-run-race-turn-1',
    user_message: { id: 'work-run-race-turn-1', content: 'Run one slice that races owner cancellation.' },
  }).turn;
  storage.updateResidentAutonomySettings('work-run-race-resident', {
    ...storage.getResidentAutonomySettings('work-run-race-resident'),
    enabled: false,
    interval_minutes: 360,
    timeout_ms: 600000,
    next_wake_at: null,
  });
  const run = storage.createWorkRun({
    resident_id: 'work-run-race-resident',
    title: 'Cancellation race',
    objective: 'Owner cancellation must remain durable when the current slice settles.',
    max_duration_ms: 60 * 60 * 1000,
    slice_timeout_ms: 600000,
  });
  const stack = new ResidentWorkStack({ storage });
  await stack.enqueue('work-run-race-resident', {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    priority: 85,
    payload: {
      work_run_id: run.id,
      title: run.title,
      objective: run.objective,
      deadline_at: run.deadline_at,
      slice_timeout_ms: run.slice_timeout_ms,
    },
  });
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle() {
        // Simulate the owner action winning the race immediately before the
        // bounded turn reports its terminal result to the scheduler.
        storage.updateWorkRun(run.id, {
          status: 'cancelled',
          error: 'Cancelled by House owner.',
        });
        return {
          success: true,
          data: { status: 'completed', turn: { id: raceTurn.id } },
        };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(storage.getWorkRun(run.id).status, 'cancelled');
  assert.equal(storage.getWorkRun(run.id).last_turn_id, raceTurn.id);
  assert.equal(stack.list('work-run-race-resident').items.find(
    item => item.id === `${run.id}:slice:1`,
  ).status, 'completed');
});



test('restart places a resident-wide safety hold when a completed work-run turn has unresolved outcomes', async t => {
  for (const scenario of ['capability', 'provider']) {
    await t.test(scenario, async () => {
      const residentId = `work-run-${scenario}-uncertain-resident`;
      const clock = fakeClock('2026-12-09T12:00:00.000Z');
      let settings = {
        enabled: true, interval_minutes: 30, timeout_ms: 60000,
        next_wake_at: '2026-12-09T11:59:00.000Z',
      };
      const run = {
        id: `work-run-${scenario}-uncertain`,
        resident_id: residentId,
        status: 'running',
        deadline_at: '2026-12-09T14:00:00.000Z',
        conversation_id: 'work-run-uncertain-conversation',
        last_turn_id: null,
        completed_slices: 0,
        slice_timeout_ms: 60000,
        title: 'Recover an interrupted slice',
        objective: 'Do not start another slice while a previous side effect is unresolved.',
        next_action: 'Reconcile the prior slice.',
      };
      let turn = null;
      const storage = {
        listResidents: () => [{ id: residentId, status: 'active' }],
        getResidentAutonomySettings: () => structuredClone(settings),
        updateResidentAutonomySettings: (_id, value) => {
          settings = structuredClone(value);
          return structuredClone(settings);
        },
        listWorkRuns: () => [structuredClone(run)],
        getWorkRun: id => id === run.id ? structuredClone(run) : null,
        updateWorkRun: (id, updates) => {
          if (id !== run.id) return null;
          Object.assign(run, structuredClone(updates));
          return structuredClone(run);
        },
        getConversationTurn: id => id === turn?.id ? structuredClone(turn) : null,
        getConversationTurnByIdempotencyKey: (id, key) =>
          id === residentId && turn?.idempotency_key === key ? structuredClone(turn) : null,
        listConversationTurnToolCalls: id => scenario === 'capability' && id === turn?.id
          ? [{ call_id: 'uncertain-write', capability: 'house_workspace_write', status: 'uncertain', awaiting_approval: false }]
          : [],
        listConversationTurnToolCallReviews: () => [],
        listProviderAttempts: ({ turn_id } = {}) => scenario === 'provider' && turn_id === turn?.id
          ? [{ request_id: 'provider-request-1', status: 'uncertain' }]
          : [],
        listProviderRecoveryReviews: () => [],
      };
      const stack = new ResidentWorkStack({ storage, now: clock.now, leaseMs: 1000 });
      await stack.enqueue(residentId, {
        id: `${run.id}:slice:1`,
        type: 'work_run',
        source_id: run.id,
        payload: { work_run_id: run.id, title: run.title, objective: run.objective },
      });
      const claimed = await stack.claimNext(residentId);
      turn = {
        id: `turn-${scenario}-uncertain`,
        resident_id: residentId,
        conversation_id: run.conversation_id,
        idempotency_key: claimed.active_attempt_key,
        status: 'completed',
        dispatch_state: 'settled',
        error: null,
      };
      run.last_turn_id = turn.id;
      await stack.enqueue(residentId, {
        id: 'unrelated-background-work',
        type: 'continuation',
        payload: { title: 'This work must remain queued during safety review.' },
      });
      clock.advance(1001);

      let dispatches = 0;
      const scheduler = new AutonomyScheduler({
        storage,
        workStack: stack,
        now: clock.now,
        api: {
          async runAgencyCycle() {
            dispatches += 1;
            return { success: true, data: { status: 'completed' } };
          },
        },
        setIntervalFn: () => 1,
        clearIntervalFn: () => {},
      });
      scheduler.start();
      await scheduler.tick();
      await scheduler.stop();

      const lifecycle = stack.list(residentId);
      assert.equal(dispatches, 0, 'no resident inference may start while the prior side effect is unresolved');
      assert.equal(run.status, 'blocked_uncertain');
      assert.notEqual(run.recovery_requires_owner_attestation, true,
        'provider and capability evidence must use their ordinary outcome-review workflows');
      assert.equal(lifecycle.reason, scenario === 'provider'
        ? 'provider_outcome_uncertain' : 'capability_outcome_uncertain');
      assert.equal(lifecycle.mode, 'asleep');
      assert.equal(lifecycle.items.find(item => item.id === claimed.id).status, 'failed');
      assert.equal(lifecycle.items.find(item => item.id === 'unrelated-background-work').status, 'pending');
      assert.equal(settings.last_status, 'blocked_uncertain');
      assert.equal(settings.next_wake_at, null);
    });
  }
});

test('restart requeues a claimed work-run slice when its own turn was never created', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-pre-dispatch-restart-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const resident = storage.createResident({
    id: 'work-run-pre-dispatch-resident',
    name: 'Pre-dispatch Recovery Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'work-run-pre-dispatch-conversation',
    resident_id: resident.id,
  });
  storage.updateResidentAutonomySettings(resident.id, {
    ...storage.getResidentAutonomySettings(resident.id),
    enabled: false,
    next_wake_at: null,
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Preserve a claimed slice',
    objective: 'Do not mistake a newly claimed slice for the previous completed slice.',
    max_duration_ms: 4 * 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, { status: 'running' });

  const stack = new ResidentWorkStack({ storage });
  const first = await stack.enqueue(resident.id, {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const firstClaim = await stack.claimNext(resident.id);
  const completedTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: firstClaim.active_attempt_key,
    user_message: { id: 'work-run-prior-turn-user', content: 'Prior completed slice.' },
  }).turn;
  storage.startConversationTurn(completedTurn.id);
  storage.completeConversationTurn(completedTurn.id, {
    id: 'work-run-prior-turn-assistant',
    content: 'The prior slice completed.',
  });
  await stack.settle(resident.id, firstClaim.id, firstClaim.lease_id, 'completed', {
    turn_id: completedTurn.id, status: 'completed',
  });
  storage.updateWorkRun(run.id, {
    status: 'running', last_turn_id: completedTurn.id, completed_slices: 1,
  });

  const second = await stack.enqueue(resident.id, {
    id: `${run.id}:slice:2`,
    type: 'work_run',
    source_id: run.id,
    priority: 85,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const secondClaim = await stack.claimNext(resident.id);
  assert.equal(secondClaim.id, second.item.id);
  const originalAttemptKey = secondClaim.active_attempt_key;
  await stack.enqueue(resident.id, {
    id: `${run.id}:slice:3`,
    type: 'work_run',
    source_id: run.id,
    priority: 1,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const settings = storage.getResidentAutonomySettings(resident.id);
  const lifecycle = stack.list(resident.id);
  lifecycle.items.find(item => item.id === secondClaim.id).lease_expires_at =
    new Date(Date.now() - 1000).toISOString();
  storage.updateResidentAutonomySettings(resident.id, { ...settings, lifecycle });

  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle(residentId, _body, options) {
        dispatched.push(options);
        // Mirror the real API contract: the scheduler may persist this turn as
        // the work run's last_turn_id, so it must exist and belong to the run.
        const attemptSuffix = options.idempotency_key.replace(/[^a-zA-Z0-9_-]/g, '_');
        const turn = storage.createConversationTurn({
          resident_id: residentId,
          conversation_id: conversation.id,
          idempotency_key: options.idempotency_key,
          user_message: {
            id: `work-run-pre-dispatch-next-user:${attemptSuffix}`,
            content: 'Resume the recovered work-run slice.',
          },
        }).turn;
        storage.startConversationTurn(turn.id);
        const completed = storage.completeConversationTurn(turn.id, {
          id: `work-run-pre-dispatch-next-assistant:${attemptSuffix}`,
          content: 'The recovered work-run slice completed.',
        });
        return {
          success: true,
          data: { status: 'completed', turn: completed.turn },
        };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1, 'the unstarted slice must be returned to the scheduler');
  assert.equal(dispatched[0].work_item.id, secondClaim.id);
  assert.equal(dispatched[0].idempotency_key, originalAttemptKey,
    'pre-dispatch recovery must preserve the attempt key rather than mint a duplicate attempt');
  assert.equal(storage.getWorkRun(run.id).completed_slices, 2);
  assert.equal(
    storage.getWorkRun(run.id).last_turn_id,
    storage.getConversationTurnByIdempotencyKey(resident.id, originalAttemptKey).id,
  );
  assert.equal(storage.getWorkRun(run.id).status, 'running',
    'another pending slice keeps the run open after the recovered attempt completes');
  assert.equal(stack.list(resident.id).items.find(item => item.id === secondClaim.id).status, 'completed');
  assert.equal(stack.list(resident.id).items.find(item => item.id === `${run.id}:slice:3`).status, 'pending');
});

test('restart reconciliation keeps a work run open when an owner interjection is pending', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-run-interjection-restart-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const resident = storage.createResident({
    id: 'interjection-restart-resident',
    name: 'Interjection Restart Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'interjection-restart-conversation',
    resident_id: resident.id,
  });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Continue after owner guidance',
    objective: 'Preserve and deliver pending owner guidance after restart.',
    max_duration_ms: 2 * 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, { status: 'running' });
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'interjection-restart-completed-turn',
    user_message: { id: 'interjection-restart-user', content: 'Previous bounded slice.' },
  }).turn;
  storage.startConversationTurn(turn.id);
  storage.completeConversationTurn(turn.id, {
    id: 'interjection-restart-assistant',
    content: 'The previous slice completed before restart.',
  });
  storage.updateWorkRun(run.id, { last_turn_id: turn.id, completed_slices: 1 });

  const api = new HouseAPI(storage);
  const accepted = await api.interjectResidentWorkRun(resident.id, run.id, {
    content: 'Before finishing, verify the recovery behavior and report what changed.',
  });
  assert.equal(accepted.success, true);
  const [pending] = storage.listPendingWorkRunInterjections(run.id);
  assert.ok(pending);

  const dispatched = [];
  const stack = new ResidentWorkStack({ storage });
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options.work_item);
        return {
          success: true,
          data: { status: 'completed', turn: { id: 'interjection-restart-next-turn' } },
        };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1, 'restart recovery must dispatch a continuation slice');
  assert.equal(dispatched[0].payload.work_run_id, run.id);
  assert.ok(
    dispatched[0].payload.owner_interjections.some(item => item.id === pending.id),
    'the pending owner interjection must be attached to the resumed slice',
  );
  assert.notEqual(storage.getWorkRun(run.id).status, 'completed',
    'the old completed turn must not finish the run before the interjection is processed');
  assert.equal(storage.listPendingWorkRunInterjections(run.id)[0].id, pending.id,
    'the scheduler must not consume the interjection before the turn dispatch path handles it');
});


test('restart reconciliation ignores read-only failures and approvals that never executed', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: false,
    interval_minutes: 30,
    timeout_ms: 60000,
    next_wake_at: null,
  };
  const turns = new Map();
  const storage = {
    listResidents: () => [{ id: 'resident-read-only-recovery', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    getConversationTurnByIdempotencyKey: (residentId, key) => structuredClone(
      [...turns.values()].find(turn =>
        turn.resident_id === residentId && turn.idempotency_key === key) || null,
    ),
    listConversationTurnToolCalls: turnId => turnId === 'read-only-recovery-turn'
      ? [
          {
            call_id: 'failed-read',
            capability: 'house_search_memories',
            status: 'failed',
            awaiting_approval: false,
          },
          {
            call_id: 'approval-not-run',
            capability: 'house_create_goal',
            status: 'awaiting_approval',
            awaiting_approval: true,
          },
        ]
      : [],
    listConversationTurnToolCallReviews: () => [],
    listProviderAttempts: () => [],
    listProviderRecoveryReviews: () => [],
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now, leaseMs: 1000 });
  await stack.enqueue('resident-read-only-recovery', {
    id: 'read-only-recovery-work',
    type: 'continuation',
  });
  const claimed = await stack.claimNext('resident-read-only-recovery');
  turns.set('read-only-recovery-turn', {
    id: 'read-only-recovery-turn',
    resident_id: 'resident-read-only-recovery',
    idempotency_key: claimed.active_attempt_key,
    status: 'interrupted',
    dispatch_state: 'settled',
    error: 'The turn stopped after a read-only failure and an unapproved request.',
  });
  clock.advance(1001);

  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    api: {
      async runAgencyCycle() {
        throw new Error('A disabled resident must not dispatch during recovery.');
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list('resident-read-only-recovery');
  assert.notEqual(lifecycle.reason, 'capability_outcome_uncertain');
  assert.equal(
    lifecycle.items.find(item => item.id === 'read-only-recovery-work').status,
    'failed',
    'the exact terminal turn can settle without a false resident-wide capability hold',
  );
  assert.notEqual(settings.last_status, 'blocked_uncertain');
});


test('autonomy timeout policy migrates old defaults but preserves custom values', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-autonomy-timeout-migration-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  const legacySettings = [
    ['legacy-sixty-seconds', { timeout_ms: 60000, timeout_policy_version: 1 }],
    ['previous-default', { timeout_ms: 180000, timeout_policy_version: 2 }],
    ['custom-timeout', { timeout_ms: 300000, timeout_policy_version: 2 }],
    ['explicit-three-minute-timeout', { timeout_ms: 180000, timeout_policy_version: 3 }],
  ];
  for (const [residentId, value] of legacySettings) {
    storage.db.prepare(`
      INSERT INTO house_settings (key, value, updated_at)
      VALUES (:key, :value, CURRENT_TIMESTAMP)
    `).run({
      ':key': 'resident_autonomy:' + residentId,
      ':value': JSON.stringify(value),
    });
  }

  const legacy = storage.getResidentAutonomySettings('legacy-sixty-seconds');
  const previousDefault = storage.getResidentAutonomySettings('previous-default');
  const custom = storage.getResidentAutonomySettings('custom-timeout');
  const explicitThreeMinute = storage.getResidentAutonomySettings('explicit-three-minute-timeout');
  assert.equal(legacy.timeout_ms, 1800000);
  assert.equal(previousDefault.timeout_ms, 1800000);
  assert.equal(custom.timeout_ms, 300000);
  assert.equal(explicitThreeMinute.timeout_ms, 180000,
    'an explicitly selected value under the previous policy is not mistaken for the old default');
  assert.equal(legacy.timeout_policy_version, 5);
  assert.equal(previousDefault.timeout_policy_version, 5);
  assert.equal(custom.timeout_policy_version, 5);
  assert.equal(explicitThreeMinute.timeout_policy_version, 5);
  for (const settings of [legacy, previousDefault, custom, explicitThreeMinute]) {
    assert.equal(settings.extended_timeout_ms, 3600000);
    assert.equal(settings.hard_timeout_ms, 7200000);
  }

  const persisted = JSON.parse(storage.db.prepare(
    'SELECT value FROM house_settings WHERE key = :key',
  ).get({ ':key': 'resident_autonomy:previous-default' }).value);
  assert.equal(persisted.timeout_ms, 1800000,
    'the upgraded policy is persisted instead of being recomputed on every read');
  assert.equal(persisted.extended_timeout_ms, 3600000);
  assert.equal(persisted.hard_timeout_ms, 7200000);
  assert.equal(persisted.timeout_policy_version, 5);
});


test('a thirty-minute autonomy slice fits inside a fresh sixty-minute session budget', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  let settings = {
    enabled: true, interval_minutes: 60, timeout_ms: 1800000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  };
  const storage = {
    listResidents: () => [{ id: 'resident-thirty-minute-slice', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.setMode('resident-thirty-minute-slice', 'awake', 'test_session');
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(_id, body) {
        dispatched.push(body.timeout);
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();
  assert.deepEqual(dispatched, [1800000]);
});

test('owner-approved recovery runs exactly one bounded slice while general autonomy remains paused', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-owner-recovery-once-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const residentId = 'resident-recovery-once';
  storage.createResident({
    id: residentId,
    name: 'Recovery Once',
    system_prompt: 'Test resident',
    state: {},
  });
  storage.updateResidentAutonomySettings(residentId, {
    ...storage.getResidentAutonomySettings(residentId),
    enabled: false,
    next_wake_at: null,
  });

  const clock = fakeClock('2026-12-14T15:00:00.000Z');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue(residentId, {
    id: 'approved-recovery-once',
    type: 'continuation',
    payload: {
      title: 'Continue one reviewed checkpoint',
      next_action: 'Take one bounded step.',
      recovery_checkpoint_id: 'checkpoint-recovery-once',
    },
  });
  await stack.enqueue(residentId, {
    id: 'unrelated-pending-work',
    type: 'self_directed',
    payload: { next_action: 'Do unrelated autonomous work.' },
  });
  await stack.setOwnerPaused(residentId, true, 'owner_review');

  const settings = storage.getResidentAutonomySettings(residentId);
  storage.updateResidentAutonomySettings(residentId, {
    ...settings,
    lifecycle: {
      ...settings.lifecycle,
      owner_approved_work_item_id: 'approved-recovery-once',
    },
  });

  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options.work_item.id);
        if (options.work_item.type === 'doctor_page') {
          activities.push({
            resident_id: _residentId,
            details: {
              doctor_record_type: 'report',
              doctor_resident_id: _residentId,
              report_id: 'doctor-report:grant-check',
              page_id: options.work_item.id,
              patient_resident_id: options.work_item.payload.patient_resident_id,
              inspection_id: 'inspection:grant-check',
              inspection_turn_id: 'turn:grant-check',
              inspection_snapshot_hash: 'snapshot-hash',
              severity: 'issue',
              confidence: 'medium',
              diagnosis: 'The private operational inspection completed.',
              evidence: ['House inspection receipt verified.'],
              recommendation: 'No further action is required.',
            },
          });
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list(residentId);
  assert.deepEqual(dispatched, ['approved-recovery-once']);
  assert.equal(lifecycle.owner_paused, true,
    'the owner pause remains active after the explicitly approved slice');
  assert.equal(lifecycle.owner_approved_work_item_id, null,
    'the one-shot authorization is consumed when the slice settles');
  assert.equal(lifecycle.items.find(item => item.id === 'approved-recovery-once').status, 'completed');
  assert.equal(lifecycle.items.find(item => item.id === 'unrelated-pending-work').status, 'pending',
    'unrelated resident work remains untouched');
});


test('human interaction leases defer autonomy and the final release resumes queued work', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const settings = new Map([['resident-attended', {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-09T11:59:00.000Z',
  }]]);
  const storage = {
    listResidents: () => [{ id: 'resident-attended', status: 'active' }],
    getResidentAutonomySettings: id => structuredClone(settings.get(id)),
    updateResidentAutonomySettings: (id, value) => { settings.set(id, structuredClone(value)); },
  };
  let leaseActive = true;
  const calls = [];
  const scheduler = new AutonomyScheduler({
    storage,
    api: {
      async runAgencyCycle(id, body, options) {
        calls.push({ id, body, options });
        return { success: true, data: { status: 'completed' } };
      },
    },
    humanInteractionRegistry: { hasActiveForResident: id => id === 'resident-attended' && leaseActive },
    now: clock.now,
  });

  scheduler.start();
  await scheduler.tick();
  assert.equal(calls.length, 0);
  assert.equal(settings.get('resident-attended').last_status, 'deferred_human_interaction');

  leaseActive = false;
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'resident-attended');
  assert.equal(settings.get('resident-attended').last_status, 'completed');
});


test('autonomy scheduler scans residents beyond the first thousand', async () => {
  const residents = Array.from({ length: 1003 }, (_, index) => ({
    id: `fleet-resident-${String(index + 1).padStart(4, '0')}`,
    status: index === 1002 ? 'active' : 'deactivated',
  }));
  const requestedPages = [];
  const evaluatedResidents = [];
  const storage = {
    listResidents({ page = 1, perPage = 20 } = {}) {
      requestedPages.push(page);
      const totalPages = Math.ceil(residents.length / perPage);
      return {
        data: residents.slice((page - 1) * perPage, page * perPage),
        pagination: { page, per_page: perPage, total: residents.length, total_pages: totalPages },
      };
    },
    getResidentAutonomySettings() {
      return { enabled: false };
    },
  };
  const workStack = {
    getAdmissionPriority() { return 0; },
    list(residentId) {
      evaluatedResidents.push(residentId);
      return { mode: 'asleep', reason: 'idle', items: [], owner_paused: false };
    },
  };
  const scheduler = new AutonomyScheduler({
    storage,
    workStack,
    api: {},
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.ok(requestedPages.includes(2), 'the scheduler must fetch the second resident page');
  assert.ok(evaluatedResidents.includes('fleet-resident-1003'),
    'an active resident beyond the first 1,000 records must be evaluated');
});


test('cross-resident equal-priority admission rotates its first resident across complete sweeps', async () => {
  const clock = fakeClock('2026-12-17T12:00:00.000Z');
  const residents = ['resident-fair-a', 'resident-fair-b', 'resident-fair-c']
    .map(id => ({ id, status: 'active' }));
  const settings = new Map(residents.map(resident => [resident.id, {
    enabled: true, interval_minutes: 60, timeout_ms: 60000, next_wake_at: null,
  }]));
  const storage = {
    listResidents: () => residents,
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return value;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const calls = [];
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(id, _body, options) {
        calls.push({ resident_id: id, work_item_id: options.work_item.id });
        return { success: true, data: { status: 'completed' } };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.isRunning = true;

  for (let pass = 0; pass < 3; pass += 1) {
    for (const resident of residents) {
      await stack.enqueue(resident.id, {
        id: `owner-message-${pass}-${resident.id}`,
        type: 'owner_message',
        payload: { content: `Message for pass ${pass}` },
      });
    }
    await scheduler.tick();
  }
  await scheduler.stop();

  assert.deepEqual(calls.map(call => call.resident_id), [
    'resident-fair-a', 'resident-fair-b', 'resident-fair-c',
    'resident-fair-b', 'resident-fair-c', 'resident-fair-a',
    'resident-fair-c', 'resident-fair-a', 'resident-fair-b',
  ]);
});

test('autonomy scheduler drains a simultaneous 128-resident work burst exactly once', async () => {
  const clock = fakeClock('2026-12-17T12:00:00.000Z');
  const residents = Array.from({ length: 128 }, (_, index) => ({
    id: `burst-resident-${String(index + 1).padStart(3, '0')}`,
    status: 'active',
  }));
  const settings = new Map(residents.map(resident => [resident.id, {
    enabled: true, interval_minutes: 60, timeout_ms: 60000, next_wake_at: null,
  }]));
  const storage = {
    listResidents: () => residents,
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return value;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  for (const resident of residents) {
    await stack.enqueue(resident.id, {
      id: `burst-message-${resident.id}`,
      type: 'owner_message',
      payload: { content: 'Process this wake once.' },
    });
  }

  let active = 0;
  let peakActive = 0;
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(id, _body, options) {
        active += 1;
        peakActive = Math.max(peakActive, active);
        dispatched.push({ resident_id: id, work_item_id: options.work_item.id });
        await Promise.resolve();
        active -= 1;
        return { success: true, data: { status: 'completed' } };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.isRunning = true;
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 128);
  assert.equal(new Set(dispatched.map(entry => entry.resident_id)).size, 128);
  assert.equal(new Set(dispatched.map(entry => entry.work_item_id)).size, 128);
  assert.equal(peakActive, 1, 'autonomy slices remain serialized by the scheduler');
  assert.equal(active, 0);
  for (const resident of residents) {
    const lifecycle = stack.list(resident.id);
    assert.equal(
      lifecycle.items.find(item => item.id === `burst-message-${resident.id}`).status,
      'completed',
    );
  }
});

test('Doctor pages and actions remain pending while the explicit Doctor capability is revoked', async () => {
  const clock = fakeClock('2026-12-17T12:00:00.000Z');
  let capabilityEnabled = false;
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      mode: 'asleep', phase: 'asleep', reason: 'no_work',
      owner_paused: false, items: [], desires: [], intentions: [],
    },
  };
  const residents = [{ id: 'doctor-grant-check', status: 'active' }];
  const activities = [];
  const storage = {
    listResidents: () => residents,
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    listAgencyActivity: (residentId, { limit = 500, offset = 0 } = {}) =>
      activities.filter(activity => activity.resident_id === residentId).slice(offset, offset + limit),
    isResidentCapabilityEnabled: (_id, capability) =>
      capability === 'house_doctor' && capabilityEnabled,
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  let revokeDuringClaim = false;
  const originalClaimNext = stack.claimNext.bind(stack);
  stack.claimNext = async (residentId, options) => {
    const item = await originalClaimNext(residentId, options);
    if (item && revokeDuringClaim && ['doctor_page', 'doctor_action'].includes(item.type)) {
      capabilityEnabled = false;
      revokeDuringClaim = false;
    }
    return item;
  };
  await stack.enqueue('doctor-grant-check', {
    id: 'doctor-page-grant-check',
    type: 'doctor_page',
    source_id: 'owner-pause:patient:one',
    payload: { page_kind: 'owner_pause_review', patient_resident_id: 'patient' },
  });
  await stack.enqueue('doctor-grant-check', {
    id: 'doctor-action-grant-check',
    type: 'doctor_action',
    source_id: 'doctor-report:one',
    payload: { report_id: 'doctor-report:one', patient_resident_id: 'patient', work_item_id: 'patient-work' },
  });

  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options.work_item.id);
        if (options.work_item.type === 'doctor_page') {
          activities.push({
            resident_id: _residentId,
            details: {
              doctor_record_type: 'report',
              doctor_resident_id: _residentId,
              report_id: 'doctor-report:grant-check',
              page_id: options.work_item.id,
              patient_resident_id: options.work_item.payload.patient_resident_id,
              inspection_id: 'doctor-inspection:grant-check',
              inspection_turn_id: 'doctor-turn:grant-check',
              inspection_snapshot_hash: 'verified-snapshot-hash',
              severity: 'issue',
              confidence: 'medium',
              diagnosis: 'The bounded operational inspection completed.',
              evidence: ['House inspection receipt is durable.'],
              recommendation: 'No additional recovery action is required.',
            },
          });
        } else if (options.work_item.type === 'doctor_action') {
          activities.push({
            resident_id: _residentId,
            details: {
              doctor_record_type: 'action_result',
              doctor_resident_id: _residentId,
              report_id: options.work_item.payload.report_id,
              action_work_item_id: options.work_item.id,
              patient_resident_id: options.work_item.payload.patient_resident_id,
              target_work_item_id: options.work_item.payload.work_item_id,
              recovery_action: 'requeued',
              recovery_classification: 'not_executed',
            },
          });
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  assert.deepEqual(dispatched, []);
  assert.equal(stack.list('doctor-grant-check').items.find(item => item.id === 'doctor-page-grant-check').status, 'pending');
  assert.equal(stack.list('doctor-grant-check').items.find(item => item.id === 'doctor-action-grant-check').status, 'pending');

  capabilityEnabled = true;
  revokeDuringClaim = true;
  await scheduler.tick();
  assert.deepEqual(dispatched, [], 'revocation during claim must stop dispatch');
  assert.equal(stack.list('doctor-grant-check').items.find(item => item.status === 'pending').type, 'doctor_page');

  capabilityEnabled = true;
  await scheduler.tick();
  await scheduler.tick();
  await scheduler.stop();
  assert.deepEqual(dispatched, ['doctor-page-grant-check', 'doctor-action-grant-check']);
  const items = stack.list('doctor-grant-check').items;
  assert.equal(items.find(item => item.id === 'doctor-page-grant-check').status, 'completed');
  assert.equal(items.find(item => item.id === 'doctor-action-grant-check').status, 'completed');
});

test('Doctor review page remains open until its exact patient and page have a verified durable report', async () => {
  const clock = fakeClock('2026-12-17T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      mode: 'asleep', phase: 'asleep', reason: 'no_work',
      owner_paused: false, items: [], desires: [], intentions: [],
    },
  };
  const doctorId = 'doctor-report-gate';
  const patientId = 'patient-report-gate';
  const pageId = 'doctor-page-report-gate';
  const activities = [];
  const storage = {
    listResidents: () => [{ id: doctorId, status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_doctor',
    listAgencyActivity: residentId => activities.filter(activity => activity.resident_id === residentId),
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue(doctorId, {
    id: pageId,
    type: 'doctor_page',
    source_id: 'owner-pause:patient-report-gate:one',
    payload: { page_kind: 'owner_pause_review', patient_resident_id: patientId },
  });

  let cycles = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    api: {
      async runAgencyCycle() {
        cycles += 1;
        if (cycles === 2 || cycles === 3) {
          if (cycles === 3) {
            for (let index = 0; index < 500; index += 1) {
              activities.push({
                id: `doctor-report-gate-noise:${index}`,
                resident_id: doctorId,
                details: { doctor_record_type: 'unrelated_activity', index },
              });
            }
          }
          activities.push({
            resident_id: doctorId,
            details: {
              doctor_record_type: 'report',
              doctor_resident_id: doctorId,
              report_id: `doctor-report-gate:${cycles}`,
              page_id: cycles === 2 ? 'a-different-page' : pageId,
              patient_resident_id: patientId,
              inspection_id: 'inspection:report-gate',
              inspection_turn_id: 'turn:report-gate',
              inspection_snapshot_hash: 'snapshot-hash',
              severity: 'issue',
              confidence: 'high',
              diagnosis: 'The operational review completed.',
              evidence: ['The inspection receipt is durable.'],
              recommendation: 'No additional action is required.',
            },
          });
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await scheduler.tick();
  let page = stack.list(doctorId).items.find(item => item.id === pageId);
  assert.equal(page.status, 'pending', 'a successful narrative-only cycle must not close the review');
  assert.equal(page.result?.error, 'Doctor review remains open because no durable, evidence-verified report exists for this exact page and patient.');
  assert.equal(Date.parse(page.available_at), clock.now().getTime() + 30_000);

  clock.advance(30_000);
  await scheduler.tick();
  page = stack.list(doctorId).items.find(item => item.id === pageId);
  assert.equal(page.status, 'pending', 'a report for a different page must not close this review');
  assert.equal(Date.parse(page.available_at), clock.now().getTime() + 60_000);

  clock.advance(60_000);
  await scheduler.tick();
  await scheduler.stop();
  page = stack.list(doctorId).items.find(item => item.id === pageId);
  assert.equal(cycles, 3);
  assert.equal(page.status, 'completed', 'only the exact same-page, same-patient report with inspection provenance closes the review');
});

test('Doctor review page survives cancellation and provider uncertainty without being marked complete', async () => {
  async function runScenario(scenario, result) {
    const clock = fakeClock('2026-12-17T12:00:00.000Z');
    let settings = {
      enabled: true,
      interval_minutes: 60,
      timeout_ms: 60000,
      next_wake_at: null,
      lifecycle: {
        mode: 'asleep', phase: 'asleep', reason: 'no_work',
        owner_paused: false, items: [], desires: [], intentions: [],
      },
    };
    const doctorId = `doctor-${scenario}`;
    const storage = {
      listResidents: () => [{ id: doctorId, status: 'active' }],
      getResidentAutonomySettings: () => structuredClone(settings),
      updateResidentAutonomySettings: (_id, value) => {
        settings = structuredClone(value);
        return structuredClone(settings);
      },
      isResidentCapabilityEnabled: (_id, capability) => capability === 'house_doctor',
      listAgencyActivity: () => [],
    };
    const stack = new ResidentWorkStack({ storage, now: clock.now });
    await stack.enqueue(doctorId, {
      id: `doctor-page-${scenario}`,
      type: 'doctor_page',
      source_id: `owner-pause:patient-${scenario}:one`,
      payload: { page_kind: 'owner_pause_review', patient_resident_id: `patient-${scenario}` },
    });
    let dispatched = 0;
    const scheduler = new AutonomyScheduler({
      storage,
      workStack: stack,
      now: clock.now,
      api: { async runAgencyCycle() { dispatched += 1; return result; } },
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
    });
    scheduler.start();
    await scheduler.tick();
    await scheduler.stop();
    const lifecycle = stack.list(doctorId);
    const page = lifecycle.items.find(item => item.id === `doctor-page-${scenario}`);
    assert.equal(dispatched, 1);
    assert.equal(page.status, 'pending', `${scenario} must not consume an unreported review page`);
    return { page, lifecycle, clock };
  }

  const cancelled = await runScenario('cancelled', {
    success: true, data: { status: 'cancelled' },
  });
  assert.ok(Date.parse(cancelled.page.available_at) > cancelled.clock.now().getTime(),
    'a known interruption is retried after a delay');

  const uncertain = await runScenario('uncertain', {
    success: false,
    backend_confirmed: false,
    outcome_uncertain: true,
    data: { dispatch_state: 'uncertain' },
  });
  assert.equal(uncertain.page.available_at, null,
    'an uncertain provider attempt remains queued without an automatic retry deadline');
  assert.equal(uncertain.lifecycle.reason, 'provider_outcome_uncertain',
    'the existing House uncertainty gate still blocks inference');
});

test('Doctor follow-up remains open until the exact report, patient, and work item have a durable action outcome', async () => {
  const clock = fakeClock('2026-12-17T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      mode: 'asleep', phase: 'asleep', reason: 'no_work',
      owner_paused: false, items: [], desires: [], intentions: [],
    },
  };
  const doctorId = 'doctor-action-proof';
  const pageId = 'doctor-action-proof-page';
  const payload = {
    report_id: 'doctor-action-proof-report',
    patient_resident_id: 'patient-action-proof',
    work_item_id: 'patient-action-proof-work',
  };
  const activities = [];
  const storage = {
    listResidents: () => [{ id: doctorId, status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_doctor',
    listAgencyActivity: residentId => activities.filter(activity => activity.resident_id === residentId),
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue(doctorId, {
    id: pageId, type: 'doctor_action', source_id: payload.report_id, payload,
  });
  let cycles = 0;
  const scheduler = new AutonomyScheduler({
    storage, workStack: stack, now: clock.now,
    api: {
      async runAgencyCycle() {
        cycles += 1;
        if (cycles === 2) {
          activities.push({
            resident_id: doctorId,
            details: {
              doctor_record_type: 'action_result',
              doctor_resident_id: doctorId,
              report_id: 'different-report',
              action_work_item_id: pageId,
              patient_resident_id: payload.patient_resident_id,
              target_work_item_id: payload.work_item_id,
              recovery_action: 'requeued',
            },
          });
        } else if (cycles === 3) {
          activities.push({
            resident_id: doctorId,
            details: {
              doctor_record_type: 'action_result',
              doctor_resident_id: doctorId,
              report_id: payload.report_id,
              action_work_item_id: pageId,
              patient_resident_id: payload.patient_resident_id,
              target_work_item_id: payload.work_item_id,
              recovery_action: 'requeued',
              recovery_classification: 'not_executed',
            },
          });
        }
        return { success: true, data: { status: 'completed' } };
      },
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await scheduler.tick();
  let item = stack.list(doctorId).items.find(entry => entry.id === pageId);
  assert.equal(item.status, 'pending', 'a narrative-only cycle must not consume an action page');
  assert.equal(Date.parse(item.available_at), clock.now().getTime() + 30_000);

  clock.advance(30_000);
  await scheduler.tick();
  item = stack.list(doctorId).items.find(entry => entry.id === pageId);
  assert.equal(item.status, 'pending', 'an outcome for another report must not close this action page');
  assert.equal(Date.parse(item.available_at), clock.now().getTime() + 60_000);

  clock.advance(60_000);
  await scheduler.tick();
  await scheduler.stop();
  item = stack.list(doctorId).items.find(entry => entry.id === pageId);
  assert.equal(cycles, 3);
  assert.equal(item.status, 'completed', 'only an exact durable action outcome closes the follow-up');
});

test('an explicit owner denial or expired Doctor action approval resolves the follow-up without mutation', async () => {
  for (const approvalStatus of ['denied', 'expired']) {
    const clock = fakeClock('2026-12-17T12:00:00.000Z');
    let settings = {
      enabled: true,
      interval_minutes: 60,
      timeout_ms: 60000,
      next_wake_at: null,
      lifecycle: {
        mode: 'asleep', phase: 'asleep', reason: 'no_work',
        owner_paused: false, items: [], desires: [], intentions: [],
      },
    };
    const doctorId = `doctor-action-${approvalStatus}`;
    const pageId = `doctor-action-${approvalStatus}-page`;
    const payload = {
      report_id: `doctor-report-${approvalStatus}`,
      patient_resident_id: `patient-${approvalStatus}`,
      work_item_id: `patient-work-${approvalStatus}`,
    };
    const activities = [{
      resident_id: doctorId,
      status: approvalStatus,
      details: {
        doctor_record_type: 'action_approval',
        doctor_resident_id: doctorId,
        report_id: payload.report_id,
        action_work_item_id: pageId,
        patient_resident_id: payload.patient_resident_id,
        target_work_item_id: payload.work_item_id,
      },
    }];
    const storage = {
      listResidents: () => [{ id: doctorId, status: 'active' }],
      getResidentAutonomySettings: () => structuredClone(settings),
      updateResidentAutonomySettings: (_id, value) => {
        settings = structuredClone(value);
        return structuredClone(settings);
      },
      isResidentCapabilityEnabled: (_id, capability) => capability === 'house_doctor',
      listAgencyActivity: residentId => activities.filter(activity => activity.resident_id === residentId),
    };
    const stack = new ResidentWorkStack({ storage, now: clock.now });
    await stack.enqueue(doctorId, {
      id: pageId, type: 'doctor_action', source_id: payload.report_id, payload,
    });
    const scheduler = new AutonomyScheduler({
      storage, workStack: stack, now: clock.now,
      api: { async runAgencyCycle() {
        return { success: false, error: `Owner approval ${approvalStatus}` };
      } },
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
    });
    scheduler.start();
    await scheduler.tick();
    await scheduler.stop();
    const item = stack.list(doctorId).items.find(entry => entry.id === pageId);
    assert.equal(item.status, 'completed', `${approvalStatus} is a terminal owner decision, not a safe action`);
  }
});



test('autonomy scheduler clears a stale busy deferral when the turn lane is idle and no work is due', async () => {
  const clock = fakeClock('2026-12-09T12:00:00.000Z');
  const residentId = 'resident-idle-no-work';
  const settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-09T12:30:00.000Z',
    lifecycle: {
      version: 1,
      mode: 'asleep',
      phase: 'asleep',
      reason: 'no_work',
      desires: [],
      intentions: [],
      items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: residentId, status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: () => structuredClone(settings),
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { throw new Error('No work is due in this regression test'); } },
    workStack: stack,
    turnCoordinator: { getResidentStats: () => ({ active: 0, queued: 0, turn_ids: [] }) },
    now: clock.now,
  });

  scheduler.deferredResidents.add(residentId);
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.deepEqual(scheduler.getStats().deferred_busy_residents, [],
    'the idle resident must not retain a stale Waiting for active turn marker');
});


test('Dreaming-created desire remains queued and asleep during timed session rest', async () => {
  const clock = fakeClock('2026-12-11T12:00:00.000Z');
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: {
      version: 1,
      mode: 'asleep',
      phase: 'asleep',
      reason: 'session_limit',
      session_slices: 2,
      session_started_at: '2026-12-11T11:00:00.000Z',
      session_id: 'session-resting-dream',
      rest_until: '2026-12-11T12:10:00.000Z',
      rest_kind: 'session_limit',
      rest_source_turn_id: null,
      desires: [],
      intentions: [],
      items: [],
    },
  };
  const storage = {
    listResidents: () => [{ id: 'resident-resting-dream', status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
  };
  const { ResidentWorkStack } = await import('../src/agency/resident-work-stack.js');
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  let dreams = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { assert.fail('Timed rest must block the queued desire'); } },
    workStack: stack,
    dreamingCoordinator: {
      async runIfDue() {
        dreams += 1;
        await stack.addDesire('resident-resting-dream', {
          content: 'Explore a genuinely new question about resident collaboration patterns.',
          source_ids: ['new-experience-during-rest'],
        });
        return { status: 'completed', desire_count: 1, memory_count: 0 };
      },
    },
    now: clock.now,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  scheduler.start();
  await scheduler.tick();
  for (let attempt = 0; attempt < 100 &&
      (dreams === 0 || scheduler.dreamingRuns.size > 0); attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  await scheduler.tick();
  await scheduler.stop();

  const lifecycle = stack.list('resident-resting-dream');
  assert.equal(dreams, 1);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.phase, 'asleep');
  assert.equal(lifecycle.rest_kind, 'session_limit');
  assert.equal(lifecycle.rest_until, '2026-12-11T12:10:00.000Z');
  assert.equal(lifecycle.session_slices, 2);
  assert.equal(lifecycle.session_started_at, '2026-12-11T11:00:00.000Z');
  assert.equal(lifecycle.session_id, 'session-resting-dream');
  assert.equal(lifecycle.items.filter(item => item.type === 'desire' && item.status === 'pending').length, 1);
});


test('followed conversation attention is queued only at awake autonomy opportunities and preserves resident rest', async () => {
  const clock = fakeClock('2026-12-25T12:00:00.000Z');
  const residents = [
    { id: 'attention-awake', status: 'active' },
    { id: 'attention-resting', status: 'active' },
  ];
  const settings = new Map(residents.map(resident => [resident.id, {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    extended_timeout_ms: 120000,
    hard_timeout_ms: 180000,
    next_wake_at: '2026-12-25T11:59:00.000Z',
    lifecycle: {
      mode: 'awake', phase: 'considering', reason: 'initial',
      items: [], session_slices: 0, owner_paused: false, system_paused: false,
    },
  }]));
  const candidates = new Map(residents.map(resident => [resident.id, {
    follow_id: 'follow-' + resident.id,
    conversation_id: 'conversation-' + resident.id,
    room_id: 'room-' + resident.id,
    latest_message_id: 'message-' + resident.id,
    latest_message_sequence: 9,
    generation: 1,
    queued_generation: 0,
    message_count: 3,
  }]));
  const capabilityEnabled = new Map(residents.map(resident => [resident.id, true]));
  const storage = {
    listResidents: () => residents,
    getResident: id => residents.find(resident => resident.id === id) || null,
    getResidentAutonomySettings: id => structuredClone(settings.get(id) || {}),
    updateResidentAutonomySettings: (id, value) => {
      settings.set(id, structuredClone(value));
      return structuredClone(value);
    },
    isResidentCapabilityEnabled: (id, capability) =>
      capability === 'house_room_conversations' && capabilityEnabled.get(id) === true,
    listPendingRoomConversationAttention: id => {
      const candidate = candidates.get(id);
      return candidate && candidate.generation > candidate.queued_generation
        ? [structuredClone(candidate)] : [];
    },
    getRoomConversationAttentionCandidate: (id, followId, generation) => {
      const candidate = candidates.get(id);
      return candidate && candidate.follow_id === followId &&
        candidate.generation === generation && candidate.queued_generation >= generation
        ? structuredClone(candidate) : null;
    },
    markRoomConversationAttentionQueued: (followId, generation) => {
      const candidate = [...candidates.values()].find(item => item.follow_id === followId);
      if (!candidate || candidate.generation !== generation || candidate.queued_generation >= generation) return false;
      candidate.queued_generation = generation;
      candidate.message_count = 0;
      return true;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.setMode('attention-resting', 'asleep', 'resident_rest', { residentChoice: true });
  const timers = [];
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    api: {
      async runAgencyCycle(_residentId, _body, options) {
        dispatched.push(options.work_item);
        return { success: true, data: { status: 'completed' } };
      },
    },
    workStack: stack,
    now: clock.now,
    intervalMs: 600000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    setTimeoutFn: (callback, delay) => {
      const timer = { callback, delay, unref() {}, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: timer => { if (timer) timer.cleared = true; },
  });

  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  await scheduler.tick();

  assert.deepEqual(dispatched, [],
    'awake residents receive the attention in their durable queue but not an immediate inference');
  const queued = stack.list('attention-awake').items.find(item =>
    item.type === 'room_conversation_attention');
  assert.ok(queued);
  assert.equal(queued.status, 'pending');
  assert.equal(queued.available_at, '2026-12-25T12:00:30.000Z');
  assert.equal(candidates.get('attention-awake').queued_generation, 1);
  assert.equal(candidates.get('attention-resting').queued_generation, 0);
  assert.equal(stack.list('attention-resting').mode, 'asleep');
  assert.equal(stack.list('attention-resting').rest_kind, 'resident_choice');

  clock.advance(30_000);
  const reviewTimer = timers.find(timer => !timer.cleared && timer.delay === 30_000);
  assert.ok(reviewTimer);
  await reviewTimer.callback();
  await scheduler.tick();
  await scheduler.stop();
  assert.deepEqual(dispatched.map(item => item.id), [
    'room-conversation-attention:follow-attention-awake:1',
  ]);
  assert.equal(stack.list('attention-resting').mode, 'asleep',
    'the delayed review never overrides resident-choice rest');
});


test('canonical Steward verifications queue low-priority immutable retrospective work only after review', async () => {
  const resident = { id: 'retrospective-steward', status: 'active' };
  const role = {
    id: 'role-retrospective-steward',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let capabilityEnabled = false;
  let retrospectiveCandidateLookups = 0;
  let autonomySettings = {
    enabled: false,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const candidate = {
    role_id: role.id,
    decision_id: 'decision-storage-previous',
    verification_id: 'verification-storage-previous',
    outcome: 'verified',
    issue_source: 'host_health',
    issue_subsystem: 'storage',
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) =>
      capability === 'house_steward' && capabilityEnabled,
    listRoleStewardRetrospectiveCandidates: id => {
      retrospectiveCandidateLookups += 1;
      return id === role.id && capabilityEnabled ? [candidate] : [];
    },
    getResidentAutonomySettings: () => autonomySettings,
    updateResidentAutonomySettings: (_id, value) => {
      autonomySettings = value;
      return autonomySettings;
    },
  };
  const stack = new ResidentWorkStack({ storage });
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { throw new Error('disabled autonomy must not dispatch retrospective work'); } },
    workStack: stack,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  // Let start() finish its queued startup reconciliation before the first
  // assertion; otherwise the explicit tick can race the startup sweep.
  await new Promise(resolve => setImmediate(resolve));
  await scheduler.tick();
  assert.equal(stack.list(resident.id).items.filter(item =>
    item.type === 'steward_retrospective'
  ).length, 0, 'the work item is not delivered without an explicit Steward grant');

  capabilityEnabled = true;
  await scheduler.tick();
  assert.equal(retrospectiveCandidateLookups, 1,
    'scheduler queries retrospective candidates only after the Steward capability is granted');
  const items = stack.list(resident.id).items.filter(item =>
    item.type === 'steward_retrospective'
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'pending');
  assert.deepEqual(items[0].payload, {
    role_id: role.id,
    decision_id: candidate.decision_id,
    verification_id: candidate.verification_id,
  }, 'the work queue carries identifiers only, not issue history or lessons');
  assert.equal(getWorkItemPolicy('steward_retrospective')?.priority, 76);
  assert.equal(
    getWorkItemPolicy('steward_retrospective')?.priority <
      getWorkItemPolicy('steward_issue_decision')?.priority,
    true,
    'retrospectives rank below active incident decisions',
  );
  assert.equal(stack.list(resident.id).mode, 'asleep',
    'retrospective work preserves resident-chosen rest');
  await scheduler.stop();
});

test('resident room-membership invitations reconcile into a rest-preserving capability-gated work item', async () => {
  const resident = { id: 'resident-room-membership-invite', status: 'active' };
  const invitation = {
    id: 'room-membership-invitation-1',
    room_id: 'user-private-room-1',
    inviter_kind: 'user',
    inviter_id: 'human-room-owner',
    invitee_kind: 'resident',
    invitee_id: resident.id,
    created_at: '2026-12-26T12:00:00.000Z',
  };
  let capabilityEnabled = false;
  let pending = true;
  const settings = {
    enabled: false,
    lifecycle: {
      mode: 'asleep',
      phase: 'asleep',
      reason: 'resident_rest',
      rest_kind: 'resident_choice',
      items: [],
    },
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    getRoom: id => id === invitation.room_id
      ? { id, owner_kind: 'user', type: 'private', canonical_purpose: null }
      : null,
    isRoleOfficeRoom: () => false,
    listRoomInvitationsForActor: (kind, id) =>
      kind === 'resident' && id === resident.id && pending ? [invitation] : [],
    isResidentCapabilityEnabled: (_id, capability) =>
      capability === 'house_room_conversations' && capabilityEnabled,
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => Object.assign(settings, structuredClone(value)),
  };
  const listeners = new Set();
  const eventBus = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async publish(event) {
      await Promise.all([...listeners].map(listener => listener(event)));
    },
  };
  let cycles = 0;
  const stack = new ResidentWorkStack({ storage });
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { cycles += 1; throw new Error('A membership invitation must not force a resident turn'); } },
    workStack: stack,
    eventBus,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));

  let items = stack.list(resident.id).items.filter(item => item.type === 'room_membership_invitation');
  assert.equal(items.length, 1,
    'startup reconciliation recovers the durable pending invitation if its live event was missed');
  assert.equal(items[0].status, 'pending');
  assert.deepEqual(items[0].payload, {
    invitation_id: invitation.id,
    room_id: invitation.room_id,
    inviter_id: invitation.inviter_id,
    event_id: 'room-membership-invitation:' + invitation.id,
  });
  assert.equal(stack.list(resident.id).mode, 'asleep',
    'membership invitations preserve resident-chosen rest');
  assert.equal(getWorkItemPolicy('room_membership_invitation')?.priority, 65);

  await eventBus.publish({
    schema_version: 1,
    scope: 'runtime',
    event_id: 'room-membership-invitation:' + invitation.id,
    turn_id: null,
    resident_id: resident.id,
    type: 'room.membership_invitation.created',
    occurred_at: invitation.created_at,
    source: { kind: 'house', adapter_id: 'room-membership-invitations' },
    data: {
      invitation_id: invitation.id,
      room_id: invitation.room_id,
      actor: { kind: 'user', id: invitation.inviter_id },
      target: { kind: 'resident', id: resident.id },
    },
  });
  items = stack.list(resident.id).items.filter(item => item.type === 'room_membership_invitation');
  assert.equal(items.length, 1, 'live delivery and startup reconciliation share one stable work-item identity');
  assert.equal(cycles, 0, 'the invitation never wakes a resting resident on its own');
  await scheduler.stop();
});


test('House issue transitions queue one coalesced, role-bound Steward review item', async () => {
  const resident = { id: 'steward-resident', status: 'active' };
  const role = {
    id: 'role-steward',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let capabilityEnabled = true;
  let settings = {
    enabled: false,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward' && capabilityEnabled,
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
  };
  const listeners = new Set();
  const eventBus = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async publish(event) {
      await Promise.all([...listeners].map(listener => listener(event)));
    },
  };
  const stack = new ResidentWorkStack({ storage });
  const scheduler = new AutonomyScheduler({
    storage,
    api: { async runAgencyCycle() { return { success: true, data: { status: 'completed' } }; } },
    workStack: stack,
    eventBus,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  const opened = {
    schema_version: 1,
    event_id: 'house-issue:health:storage:1',
    type: 'house.issue.opened',
    turn_id: 'health:storage',
    resident_id: 'house',
    timestamp: '2026-12-25T12:00:00.000Z',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    stream_cursor: 12,
    data: {
      issue: {
        issue_id: 'health:storage',
        revision: 1,
        first_seen_at: '2026-12-25T12:00:00.000Z',
        status: 'open',
        severity: 'warning',
        owner_action_required: false,
      },
    },
  };
  await eventBus.publish(opened);
  let items = stack.list(resident.id).items.filter(item => item.type === 'steward_issue_review');
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'pending',
    'issue work is persisted even when autonomy is currently disabled; it does not bypass the setting');
  assert.equal(items[0].payload.issue_refs[0].issue_id, 'health:storage');
  await eventBus.publish({
    ...opened,
    event_id: 'house-issue:health:gpu:1',
    turn_id: 'health:gpu',
    stream_cursor: 18,
    data: { issue: { ...opened.data.issue, issue_id: 'health:gpu' } },
  });
  items = stack.list(resident.id).items.filter(item => item.type === 'steward_issue_review');
  assert.equal(items.length, 1, 'one active Steward item coalesces multiple House incidents');
  assert.equal(items[0].payload.through_cursor, 18);
  assert.deepEqual(items[0].payload.issue_refs.map(ref => ref.issue_id).sort(),
    ['health:gpu', 'health:storage']);

  capabilityEnabled = false;
  await eventBus.publish({
    ...opened,
    event_id: 'house-issue:health:memory:1',
    turn_id: 'health:memory',
    stream_cursor: 22,
    data: { issue: { ...opened.data.issue, issue_id: 'health:memory' } },
  });
  assert.equal(
    stack.list(resident.id).items.find(item => item.type === 'steward_issue_review').payload.issue_refs
      .some(ref => ref.issue_id === 'health:memory'),
    false,
    'House does not dispatch incident content to a resident without the explicit Steward capability',
  );
  await scheduler.stop();
});


test('a successful Steward incident-review turn stays pending until the canonical role checkpoint advances', async () => {
  const clock = fakeClock('2026-12-25T12:30:00.000Z');
  const resident = { id: 'steward-review-proof', status: 'active' };
  const role = {
    id: 'role-steward-review-proof',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-25T12:29:00.000Z',
  };
  let checkpoint = {
    role_id: role.id,
    reviewed_through_cursor: 0,
    reviewed_through_event_id: null,
    revision: 0,
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => structuredClone(checkpoint),
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue(resident.id, {
    id: 'steward-review-exact-event',
    type: 'steward_issue_review',
    source_id: 'steward-issue-review:' + role.id,
    payload: {
      role_id: role.id,
      through_cursor: 12,
      through_event_id: 'house-issue:health:storage:1',
      issue_refs: [{
        issue_id: 'health:storage',
        issue_revision: 1,
        event_id: 'house-issue:health:storage:1',
        event_cursor: 12,
      }],
    },
  });
  let calls = 0;
  const scheduler = new AutonomyScheduler({
    storage,
    api: {
      async runAgencyCycle() {
        calls += 1;
        // A completed model response is deliberately not accompanied by
        // house_steward action=complete_review or a durable checkpoint update.
        return { success: true, data: { status: 'completed', content: 'I reviewed the incident.' } };
      },
    },
    workStack: stack,
    now: clock.now,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(calls, 1);
  const item = stack.list(resident.id).items.find(entry => entry.id === 'steward-review-exact-event');
  assert.equal(item.status, 'pending');
  assert.match(item.result?.error || '', /canonical review checkpoint/i);
  assert.equal(checkpoint.reviewed_through_cursor, 0);
});


test('a successful Steward incident-decision turn stays pending until the exact revision is durably recorded', async () => {
  const clock = fakeClock('2026-12-25T13:00:00.000Z');
  const resident = { id: 'steward-decision-proof', status: 'active' };
  const role = {
    id: 'role-steward-decision-proof',
    slug: 'steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-25T12:59:00.000Z',
    lifecycle: { mode: 'awake', phase: 'considering', reason: 'work_enqueued', items: [] },
  };
  const issue = {
    issue_id: 'health:storage',
    revision: 4,
    status: 'open',
    severity: 'warning',
    owner_action_required: false,
  };
  const checkpoint = {
    role_id: role.id,
    reviewed_through_cursor: 18,
    reviewed_through_event_id: 'house-issue:health:storage:4',
    revision: 1,
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => structuredClone(checkpoint),
    getLatestHouseIssueTransition: () => ({
      cursor: 18,
      event_id: checkpoint.reviewed_through_event_id,
      issue_revision: issue.revision,
      event_type: 'house.issue.updated',
    }),
    listRoleStewardDecisions: () => [],
  };
  const api = {
    issueManager: {
      getSnapshot: () => ({
        status: 'managing',
        journal_available: true,
        history_complete: true,
        issues: [issue],
        recently_resolved: [],
      }),
    },
    async runAgencyCycle() {
      // The model says it recorded a decision, but no House mutation occurs.
      return { success: true, data: { status: 'completed', content: 'I recorded the safe-hold decision.' } };
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  await stack.enqueue(resident.id, {
    id: 'steward-decision-exact-revision',
    type: 'steward_issue_decision',
    source_id: 'steward-issue-decision:' + role.id + ':health:storage:4',
    payload: { role_id: role.id, issue_id: issue.issue_id, issue_revision: issue.revision },
  });
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => null, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(stack.list(resident.id).items.find(item =>
    item.id === 'steward-decision-exact-revision',
  ).status, 'pending');
  assert.deepEqual(storage.listRoleStewardDecisions(role.id, {
    limit: 100, offset: 0, issueId: issue.issue_id,
  }), []);
});


test('a newly eligible Steward catches up on an existing issue from the canonical journal', async () => {
  const clock = fakeClock('2026-12-25T14:00:00.000Z');
  const resident = { id: 'steward-catchup-resident', status: 'active' };
  const role = {
    id: 'role-steward-catchup',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let capabilityEnabled = false;
  let settings = {
    enabled: false,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const issue = {
    issue_id: 'health:storage',
    revision: 2,
    first_seen_at: '2026-12-25T13:00:00.000Z',
    status: 'open',
    severity: 'warning',
    owner_action_required: false,
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) =>
      capability === 'house_steward' && capabilityEnabled,
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => ({
      role_id: role.id,
      reviewed_through_cursor: 0,
      reviewed_through_event_id: null,
      revision: 0,
    }),
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 1, latest_cursor: 24 }),
    listHouseRuntimeEventsAfter: cursor => cursor < 24 ? [{
      schema_version: 1,
      event_id: 'house-issue:health:storage:1',
      type: 'house.issue.opened',
      scope: 'owner',
      source: { kind: 'house', component: 'issue_manager' },
      stream_cursor: 24,
      data: { issue: { ...issue, revision: 1 } },
    }] : [],
  };
  const api = {
    issueManager: {
      getSnapshot: () => ({
        status: 'managing',
        journal_available: true,
        history_complete: true,
        issues: [issue],
        recently_resolved: [],
      }),
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => null, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();
  assert.equal(stack.list(resident.id).items.some(item => item.type === 'steward_issue_review'), false,
    'without an explicit Steward grant, canonical incident history is not delivered to the resident');

  capabilityEnabled = true;
  await scheduler.tick();
  const review = stack.list(resident.id).items.find(item => item.type === 'steward_issue_review');
  assert.ok(review, 'the newly eligible Steward receives a catch-up review item');
  assert.equal(review.payload.trigger, 'catchup');
  assert.equal(review.payload.issue_refs[0].issue_id, issue.issue_id);
  assert.equal(review.payload.through_cursor, 24);
  assert.equal(review.status, 'pending',
    'the issue is queued durably but autonomy remains off, so no inference is dispatched');
  await scheduler.stop();
});


test('Steward catch-up finds resolved incidents beyond the bounded recent-issue projection', async () => {
  const clock = fakeClock('2026-12-25T15:00:00.000Z');
  const resident = { id: 'steward-resolved-catchup', status: 'active' };
  const role = {
    id: 'role-steward-resolved-catchup',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  const resolvedIssue = {
    issue_id: 'health:legacy-storage',
    revision: 2,
    first_seen_at: '2026-12-24T09:00:00.000Z',
    status: 'resolved',
    severity: 'warning',
    owner_action_required: false,
  };
  let settings = {
    enabled: false,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const resolvedEvent = {
    schema_version: 1,
    event_id: 'house-issue:health:legacy-storage:2',
    type: 'house.issue.resolved',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    stream_cursor: 42,
    data: { issue: resolvedIssue },
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => ({
      role_id: role.id,
      reviewed_through_cursor: 0,
      reviewed_through_event_id: null,
      revision: 0,
    }),
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 1, latest_cursor: 42 }),
    listHouseRuntimeEventsAfter: cursor => cursor < 42 ? [resolvedEvent] : [],
  };
  const api = {
    issueManager: {
      getSnapshot: () => ({
        status: 'clear',
        journal_available: true,
        history_complete: true,
        issues: [],
        recently_resolved: [],
      }),
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => null, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();

  const review = stack.list(resident.id).items.find(item => item.type === 'steward_issue_review');
  assert.ok(review,
    'a resolved issue is recovered from the canonical journal even when absent from the bounded recent projection');
  assert.equal(review.payload.trigger, 'catchup');
  assert.equal(review.payload.issue_refs[0].issue_id, resolvedIssue.issue_id);
  assert.equal(review.payload.through_cursor, resolvedEvent.stream_cursor);
  assert.equal(review.status, 'pending',
    'catch-up creates durable work but does not bypass disabled autonomy');
  await scheduler.stop();
});


test('Steward catch-up reviews benign issue updates even when no escalation transition occurred', async () => {
  const clock = fakeClock('2026-12-25T16:00:00.000Z');
  const resident = { id: 'steward-benign-update', status: 'active' };
  const role = {
    id: 'role-steward-benign-update',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let settings = {
    enabled: false,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const issue = {
    issue_id: 'health:gpu',
    revision: 3,
    first_seen_at: '2026-12-25T15:30:00.000Z',
    status: 'open',
    severity: 'warning',
    owner_action_required: false,
  };
  const updateEvent = {
    schema_version: 1,
    event_id: 'house-issue:health:gpu:3',
    type: 'house.issue.updated',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    stream_cursor: 33,
    data: { issue },
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => ({
      role_id: role.id, reviewed_through_cursor: 0,
      reviewed_through_event_id: null, revision: 0,
    }),
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 1, latest_cursor: 33 }),
    listHouseRuntimeEventsAfter: cursor => cursor < 33 ? [updateEvent] : [],
  };
  const api = {
    issueManager: {
      getSnapshot: () => ({
        status: 'managing', journal_available: true, history_complete: true,
        issues: [issue], recently_resolved: [],
      }),
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => null, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();

  const review = stack.list(resident.id).items.find(item => item.type === 'steward_issue_review');
  assert.ok(review, 'every unreviewed canonical issue transition is covered by catch-up');
  assert.equal(review.payload.trigger, 'catchup');
  assert.equal(review.payload.issue_refs[0].issue_id, issue.issue_id);
  assert.equal(review.payload.through_cursor, updateEvent.stream_cursor);
  assert.equal(review.status, 'pending');
  await scheduler.stop();
});


test('Steward decision work is recreated when a crash occurs after review checkpoint commit', async () => {
  const clock = fakeClock('2026-12-25T17:00:00.000Z');
  const resident = { id: 'steward-decision-handoff', status: 'active' };
  const role = {
    id: 'role-steward-decision-handoff',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let settings = {
    enabled: false,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const issue = {
    issue_id: 'health:storage',
    revision: 5,
    status: 'open',
    severity: 'warning',
    owner_action_required: false,
  };
  const checkpoint = {
    role_id: role.id,
    reviewed_through_cursor: 50,
    reviewed_through_event_id: 'house-issue:health:storage:5',
    revision: 4,
  };
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => structuredClone(checkpoint),
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 1, latest_cursor: 50 }),
    listHouseRuntimeEventsAfter: () => [],
    getLatestHouseIssueTransition: () => ({
      cursor: 50,
      event_id: checkpoint.reviewed_through_event_id,
      issue_revision: issue.revision,
      event_type: 'house.issue.updated',
    }),
    listRoleStewardDecisions: () => [],
  };
  const api = {
    issueManager: {
      getSnapshot: () => ({
        status: 'managing', journal_available: true, history_complete: true,
        issues: [issue], recently_resolved: [],
      }),
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => null, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();

  const decision = stack.list(resident.id).items.find(item => item.type === 'steward_issue_decision');
  assert.ok(decision,
    'startup reconciliation recreates the missing decision task from the durable reviewed checkpoint');
  assert.equal(decision.payload.role_id, role.id);
  assert.equal(decision.payload.issue_id, issue.issue_id);
  assert.equal(decision.payload.issue_revision, issue.revision);
  assert.equal(decision.status, 'pending',
    'decision work remains durable and respects disabled autonomy');
  await scheduler.stop();
});


test('Steward catch-up pages past unrelated runtime events to find older issue transitions', async () => {
  const clock = fakeClock('2026-12-25T18:00:00.000Z');
  const resident = { id: 'steward-noisy-journal', status: 'active' };
  const role = {
    id: 'role-steward-noisy-journal',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let settings = {
    enabled: false,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: null,
    lifecycle: { mode: 'asleep', phase: 'asleep', reason: 'no_pending_work', items: [] },
  };
  const issue = {
    issue_id: 'health:storage',
    revision: 1,
    first_seen_at: '2026-12-25T17:30:00.000Z',
    status: 'open',
    severity: 'warning',
    owner_action_required: false,
  };
  const issueEvent = {
    schema_version: 1,
    event_id: 'house-issue:health:storage:1',
    type: 'house.issue.opened',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    stream_cursor: 5001,
    data: { issue },
  };
  const unrelatedPage = Array.from({ length: 5000 }, (_, index) => ({
    schema_version: 1,
    event_id: 'turn-event:' + (index + 1),
    type: 'turn.completed',
    scope: 'runtime',
    source: { kind: 'house', component: 'turn_coordinator' },
    stream_cursor: index + 1,
  }));
  const storage = {
    listResidents: () => [resident],
    getResident: id => id === resident.id ? resident : null,
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => { settings = structuredClone(value); return settings; },
    listWorkRuns: () => [],
    getRoleReviewCheckpoint: () => ({
      role_id: role.id, reviewed_through_cursor: 0,
      reviewed_through_event_id: null, revision: 0,
    }),
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 1, latest_cursor: 5001 }),
    listHouseRuntimeEventsAfter: cursor => cursor === 0
      ? unrelatedPage
      : cursor === 5000 ? [issueEvent] : [],
  };
  const api = {
    issueManager: {
      getSnapshot: () => ({
        status: 'managing', journal_available: true, history_complete: true,
        issues: [issue], recently_resolved: [],
      }),
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const scheduler = new AutonomyScheduler({
    storage, api, workStack: stack, now: clock.now,
    setIntervalFn: () => null, clearIntervalFn: () => {},
  });
  scheduler.start();
  await scheduler.tick();

  const review = stack.list(resident.id).items.find(item => item.type === 'steward_issue_review');
  assert.ok(review, 'the issue event on the second journal page is not hidden by unrelated runtime events');
  assert.equal(review.payload.issue_refs[0].issue_id, issue.issue_id);
  assert.equal(review.payload.through_cursor, issueEvent.stream_cursor);
  assert.equal(review.status, 'pending');
  await scheduler.stop();
});


test('followed room attention remains pending while owner-paused and dispatches through normal autonomy after resume', async () => {
  const clock = fakeClock('2026-12-28T12:00:00.000Z');
  const residentId = 'resident-room-attention-pause';
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    next_wake_at: '2026-12-28T11:59:00.000Z',
    lifecycle: {
      version: 1,
      mode: 'awake',
      phase: 'considering',
      reason: 'startup',
      owner_paused: true,
      system_paused: false,
      desires: [],
      intentions: [],
      items: [],
    },
  };
  const candidate = {
    follow_id: 'follow-room-attention-pause',
    conversation_id: 'conversation-room-attention-pause',
    room_id: 'room-room-attention-pause',
    generation: 1,
    queued_generation: 0,
    latest_message_id: 'message-room-attention-pause',
    latest_message_sequence: 1,
    message_count: 1,
  };
  const storage = {
    listResidents: () => [{ id: residentId, status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_room_conversations',
    listPendingRoomConversationAttention: () =>
      candidate.generation > candidate.queued_generation ? [structuredClone(candidate)] : [],
    getRoomConversationAttentionCandidate: (_id, followId, generation) =>
      candidate.follow_id === followId &&
      candidate.generation === generation &&
      candidate.queued_generation >= generation
        ? structuredClone(candidate) : null,
    markRoomConversationAttentionQueued: (followId, generation) => {
      if (candidate.follow_id !== followId || candidate.generation !== generation ||
          candidate.queued_generation >= generation) return false;
      candidate.queued_generation = generation;
      candidate.message_count = 0;
      return true;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    api: {
      async runAgencyCycle(_id, _body, options) {
        dispatched.push(options.work_item);
        return { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  await scheduler.tick();
  assert.equal(dispatched.length, 0,
    'room messages must not bypass the owner pause or start inference');
  assert.equal(candidate.queued_generation, 0,
    'attention remains durable and unqueued while the resident is paused');
  assert.equal(stack.list(residentId).items.length, 0);

  await stack.setOwnerPaused(residentId, false);
  assert.equal(scheduler.wakeResident(residentId, { externalEvent: true }), true);
  await scheduler.tick();
  assert.equal(dispatched.length, 0,
    'resuming does not turn the preserved room post into an immediate interruption');
  assert.equal(candidate.queued_generation, 1);
  assert.equal(settings.next_wake_at, '2026-12-28T12:00:30.000Z',
    'the due wake is deferred until the coalesced attention review becomes available');
  clock.advance(30_000);
  await scheduler.tick();
  await scheduler.stop();

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'room_conversation_attention');
  assert.equal(dispatched[0].payload.conversation_id, candidate.conversation_id);
  assert.equal(candidate.queued_generation, 1);
  assert.equal(
    stack.list(residentId).items.find(item => item.type === 'room_conversation_attention')?.status,
    'completed',
  );
});


test('room attention queues during active autonomy and is reviewed after a coalescing window', async () => {
  const clock = fakeClock('2026-12-28T12:00:00.000Z');
  const residentId = 'resident-room-attention-active';
  let settings = {
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 60000,
    last_status: 'running',
    lifecycle: {
      version: 1,
      mode: 'awake',
      phase: 'considering',
      reason: 'startup',
      owner_paused: false,
      system_paused: false,
      desires: [],
      intentions: [],
      items: [],
    },
  };
  const candidate = {
    follow_id: 'follow-room-attention-active',
    conversation_id: 'conversation-room-attention-active',
    room_id: 'room-room-attention-active',
    generation: 1,
    queued_generation: 0,
    latest_message_id: 'message-room-attention-active',
    latest_message_sequence: 1,
    message_count: 1,
  };
  let attentionAvailable = false;
  const storage = {
    listResidents: () => [{ id: residentId, status: 'active' }],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      settings = structuredClone(value);
      return structuredClone(settings);
    },
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_room_conversations',
    listConversationTurnToolCalls: turnId => turnId === 'room-attention-reviewed-turn'
      ? [{
          capability: 'house_room_conversations',
          arguments: {
            action: 'read_conversation',
            conversation_id: candidate.conversation_id,
            latest_message_id: candidate.latest_message_id,
          },
          status: 'succeeded',
          result: {
            success: true,
            data: {
              conversation_id: candidate.conversation_id,
              latest_message_id: candidate.latest_message_id,
              messages: [{ id: candidate.latest_message_id, role: 'user', content: 'The triggering message.' }],
            },
          },
        }, {
          capability: 'house_room_conversations',
          arguments: {
            action: 'record_attention_review',
            conversation_id: candidate.conversation_id,
            latest_message_id: candidate.latest_message_id,
            audience: 'group',
            response_decision: 'no_response',
          },
          status: 'succeeded',
          result: { success: true, data: { reviewed: true } },
        }]
      : [],
    listPendingRoomConversationAttention: () => attentionAvailable &&
      candidate.generation > candidate.queued_generation ? [structuredClone(candidate)] : [],
    getRoomConversationAttentionCandidate: (_id, followId, generation) =>
      candidate.follow_id === followId && candidate.generation === generation &&
      candidate.queued_generation >= generation ? structuredClone(candidate) : null,
    markRoomConversationAttentionQueued: (followId, generation) => {
      if (candidate.follow_id !== followId || candidate.generation !== generation ||
          candidate.queued_generation >= generation) return false;
      candidate.queued_generation = generation;
      candidate.message_count = 0;
      return true;
    },
  };
  const stack = new ResidentWorkStack({ storage, now: clock.now });
  const timers = [];
  let releaseActiveSlice;
  let signalActiveSlice;
  const activeSliceStarted = new Promise(resolve => { signalActiveSlice = resolve; });
  const activeSliceGate = new Promise(resolve => { releaseActiveSlice = resolve; });
  const dispatched = [];
  const scheduler = new AutonomyScheduler({
    storage,
    workStack: stack,
    now: clock.now,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    setTimeoutFn: (callback, delay) => {
      const timer = { callback, delay, unref() {}, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: timer => { if (timer) timer.cleared = true; },
    api: {
      async runAgencyCycle(_id, _body, options) {
        dispatched.push(options.work_item);
        if (dispatched.length === 1) {
          signalActiveSlice();
          await activeSliceGate;
        }
        return options.work_item.type === 'room_conversation_attention'
          ? {
              success: true,
              data: { status: 'completed', turn: { id: 'room-attention-reviewed-turn' } },
            }
          : { success: true, data: { status: 'completed' } };
      },
    },
  });

  scheduler.start();
  await activeSliceStarted;
  assert.equal(dispatched.length, 1, 'an ordinary autonomous slice is already in flight');

  // Simulate a newly committed human room post arriving during that slice.
  attentionAvailable = true;
  const queuedCount = await scheduler.notifyRoomConversationMessage(candidate.conversation_id);
  assert.equal(queuedCount, 1);
  const attentionItem = stack.list(residentId).items.find(item =>
    item.type === 'room_conversation_attention');
  assert.ok(attentionItem, 'room attention is written to the durable work stack immediately');
  assert.equal(attentionItem.status, 'pending');
  assert.equal(attentionItem.available_at, '2026-12-28T12:00:30.000Z');
  assert.equal(dispatched.length, 1, 'queuing attention does not interrupt the active slice');
  assert.equal(candidate.queued_generation, 1);

  clock.advance(30_000);
  const reviewTimer = timers.find(timer => !timer.cleared && timer.delay === 30_000);
  assert.ok(reviewTimer, 'a bounded review timer is installed');
  await reviewTimer.callback();
  assert.equal(dispatched.length, 1, 'the timer does not pre-empt an active inference');

  releaseActiveSlice();
  const currentSweep = scheduler.tickPromise;
  if (currentSweep) await currentSweep;
  for (let attempt = 0; attempt < 5 && dispatched.length < 2; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
    if (scheduler.tickPromise) await scheduler.tickPromise;
  }
  await scheduler.stop();

  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].type, 'self_directed');
  assert.equal(dispatched[1].type, 'room_conversation_attention');
  assert.equal(dispatched[1].payload.conversation_id, candidate.conversation_id);
  const settledAttention = stack.list(residentId).items.find(item =>
    item.type === 'room_conversation_attention');
  assert.equal(settledAttention?.status, 'completed');
  assert.deepEqual(settledAttention?.result?.room_attention_review, {
    outcome: 'reviewed_no_contribution',
    transcript_read: true,
    transcript_reviewed: true,
    contribution_recorded: false,
    audience: 'group',
    response_decision: 'no_response',
    cycle_status: 'completed',
    turn_id: 'room-attention-reviewed-turn',
    tool_journal_available: true,
    conversation_id: candidate.conversation_id,
  }, 'completed attention records the resident’s explicit review decision separately from a room reply');
});

test('Steward catch-up remembers a scan through a journal with no issue events', async () => {
  const clock = fakeClock('2026-12-28T12:00:00.000Z');
  const resident = { id: 'steward-empty-scan-resident', status: 'active' };
  const role = {
    id: 'steward-empty-scan-role',
    slug: 'house-steward',
    status: 'active',
    current_assignment: { resident_id: resident.id },
  };
  let checkpoint = {
    role_id: role.id,
    reviewed_through_cursor: 0,
    reviewed_through_event_id: null,
    scan_through_cursor: 0,
    revision: 0,
  };
  const queryCursors = [];
  const advancedCursors = [];
  const latestCursor = 50_000;
  const storage = {
    listResidents: () => [],
    getResidentAutonomySettings: () => ({ enabled: false, lifecycle: { mode: 'asleep', items: [] } }),
    updateResidentAutonomySettings: () => ({ enabled: false, lifecycle: { mode: 'asleep', items: [] } }),
    listRoles: () => [role],
    getRole: id => id === role.id ? role : null,
    getResident: id => id === resident.id ? resident : null,
    isResidentCapabilityEnabled: (_id, capability) => capability === 'house_steward',
    getRoleReviewCheckpoint: () => structuredClone(checkpoint),
    getHouseRuntimeEventBounds: () => ({ oldest_cursor: 1, latest_cursor: latestCursor }),
    listHouseIssueRuntimeEventsAfter: cursor => {
      queryCursors.push(cursor);
      return [];
    },
    advanceRoleReviewScanCursor: (_roleId, cursor) => {
      advancedCursors.push(cursor);
      checkpoint = { ...checkpoint, scan_through_cursor: Math.max(checkpoint.scan_through_cursor, cursor) };
      return structuredClone(checkpoint);
    },
  };
  const scheduler = new AutonomyScheduler({
    storage,
    api: {
      issueManager: {
        getSnapshot: () => ({
          status: 'managing',
          journal_available: true,
          history_complete: true,
          issues: [],
          recently_resolved: [],
        }),
      },
    },
    now: clock.now,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });

  // Test two periodic sweeps in isolation. start() also schedules its own
  // startup reconciliation and initial tick, which are separate from this
  // persisted-cursor behavior.
  scheduler.isRunning = true;
  await scheduler.tick();
  await scheduler.tick();
  await scheduler.stop();

  assert.deepEqual(queryCursors, [0, latestCursor],
    'the second scheduler sweep starts at the persisted scan position');
  assert.deepEqual(advancedCursors, [latestCursor],
    'the scan position is written once and never changes the reviewed checkpoint');
  assert.equal(checkpoint.reviewed_through_cursor, 0);
  assert.equal(checkpoint.scan_through_cursor, latestCursor);
});
