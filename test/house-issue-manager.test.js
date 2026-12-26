import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseIssueManager } from '../src/health/issue-manager.js';

class FakeEventBus {
  constructor() {
    this.events = [];
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async publish(event) {
    const durable = { ...structuredClone(event), stream_cursor: this.events.length + 1 };
    this.events.push(durable);
    await Promise.all([...this.listeners].map(listener => listener(durable)));
    return { stream_cursor: durable.stream_cursor };
  }

  replayAfter(cursor = 0, limit = 1000) {
    return {
      events: this.events.filter(event => event.stream_cursor > cursor).slice(0, limit),
      bounds: {
        oldest_cursor: this.events[0]?.stream_cursor ?? null,
        latest_cursor: this.events.at(-1)?.stream_cursor ?? 0,
      },
      reset_required: false,
    };
  }
}

function healthReport(overrides = {}) {
  return {
    schema_version: 1,
    captured_at: '2026-12-18T22:00:00.000Z',
    status: 'healthy',
    checks: {
      memory: { status: 'healthy', capacity: { status: 'healthy', available_bytes: 8_000, total_bytes: 16_000, available_ratio: 0.5 }, hardware_errors: { status: 'healthy', correctable: 0, uncorrectable: 0 } },
      storage: { status: 'healthy', filesystem: { status: 'healthy', available_bytes: 10_000, total_bytes: 20_000, available_ratio: 0.5 }, database_integrity: { status: 'healthy', foreign_key_violation_count: 0 }, database_files: { status: 'healthy', total_observed_bytes: 1024 } },
      gpu: { status: 'healthy', available: true, devices: [{ name: 'Test GPU', temperature_celsius: 55, memory_free_mib: 6000, memory_total_mib: 8000, utilization_percent: 20 }] },
      inference: { status: 'healthy', provider: { provider: 'ollama', available: true, installed_model_count: 2, loaded_model_count: 1 } },
      house: { status: 'healthy', problems: [], database_lease: { status: 'healthy' }, runtime: { status: 'healthy' }, inference_scheduler: { status: 'healthy' }, turn_coordinator: { status: 'healthy' }, autonomy_scheduler: { status: 'healthy' }, action_scheduler: { status: 'healthy' } },
    },
    ...overrides,
  };
}

test('HouseIssueManager opens and persists health issues, runs only the allowlisted storage cleanup, and verifies recovery', async () => {
  const eventBus = new FakeEventBus();
  let cleanupCalls = 0;
  const manager = new HouseIssueManager({
    eventBus,
    maintenanceRunbooks: {
      async run(id, options) {
        cleanupCalls += 1;
        assert.equal(id, 'prune_expired_disposable_space_scratch');
        assert.equal(options.source, 'issue_manager');
        return {
          success: true,
          status: 'completed',
          deleted_count: 2,
          bytes_reclaimed: 4096,
          review_required_count: 0,
          skipped_count: 0,
          failed_count: 0,
        };
      },
    },
  });
  await manager.start();

  const degraded = healthReport({
    status: 'degraded',
    checks: {
      ...healthReport().checks,
      storage: {
        status: 'degraded',
        filesystem: { status: 'degraded', available_bytes: 512, total_bytes: 20_000, available_ratio: 0.025 },
        database_integrity: { status: 'healthy', foreign_key_violation_count: 0 },
        database_files: { status: 'healthy', total_observed_bytes: 1024 },
      },
    },
  });
  const first = await manager.observeAssessment(degraded);
  assert.equal(first.status, 'managing');
  assert.equal(first.active_issue_count, 1);
  assert.equal(first.issues[0].issue_id, 'health:storage');
  assert.equal(first.issues[0].status, 'recovering');
  assert.equal(first.issues[0].remediation.deleted_count, 2);
  assert.equal(first.issues[0].remediation.bytes_reclaimed, 4096);
  assert.equal(first.issues[0].journal_state, 'durable');
  assert.equal(cleanupCalls, 1);

  const stillLow = await manager.observeAssessment({
    ...degraded,
    captured_at: '2026-12-18T22:01:00.000Z',
  });
  assert.equal(stillLow.status, 'owner_action_required',
    'a successful safe cleanup followed by a still-low filesystem is escalated to the physical storage boundary');
  assert.equal(stillLow.issues[0].owner_action_required, true);
  assert.equal(cleanupCalls, 1, 'the same incident must not run cleanup repeatedly');

  const recovered = await manager.observeAssessment(healthReport({
    captured_at: '2026-12-18T22:02:00.000Z',
  }));
  assert.equal(recovered.active_issue_count, 0);
  assert.equal(recovered.status, 'clear');
  assert.equal(recovered.recently_resolved[0].issue_id, 'health:storage');
  assert.ok(eventBus.events.some(event => event.type === 'house.issue.opened'));
  assert.ok(eventBus.events.some(event => event.type === 'house.issue.updated'));
  assert.ok(eventBus.events.some(event => event.type === 'house.issue.resolved'));
  assert.ok(eventBus.events.every(event => event.scope === 'owner' || !event.type.startsWith('house.issue.')));
  await manager.stop();
});

test('HouseIssueManager does not treat unknown health probes as recovery or create false hardware alarms', async () => {
  const eventBus = new FakeEventBus();
  const manager = new HouseIssueManager({ eventBus });
  await manager.start();
  await manager.observeAssessment(healthReport({
    status: 'degraded',
    checks: {
      ...healthReport().checks,
      storage: {
        status: 'degraded',
        filesystem: { status: 'degraded', available_bytes: 100, total_bytes: 1000, available_ratio: 0.1 },
        database_integrity: { status: 'healthy' },
      },
    },
  }));
  const unknown = await manager.observeAssessment({
    ...healthReport(),
    captured_at: '2026-12-18T22:01:00.000Z',
    checks: {
      ...healthReport().checks,
      storage: { status: 'unknown', filesystem: { status: 'unknown', reason: 'probe_missing' } },
      memory: { status: 'unknown', hardware_errors: { status: 'unknown', reason: 'edac_not_exposed' } },
    },
  });
  assert.equal(unknown.active_issue_count, 1);
  assert.equal(unknown.issues[0].last_observed_status, 'unknown');
  assert.notEqual(unknown.status, 'clear');
  await manager.stop();
});

test('database integrity and uncorrectable memory errors require owner intervention without destructive cleanup', async () => {
  const eventBus = new FakeEventBus();
  let cleanupCalls = 0;
  const manager = new HouseIssueManager({
    eventBus,
    maintenanceRunbooks: { async run() { cleanupCalls += 1; return { success: true }; } },
  });
  await manager.start();
  const report = healthReport({
    status: 'degraded',
    checks: {
      ...healthReport().checks,
      storage: {
        status: 'degraded',
        filesystem: { status: 'healthy', available_bytes: 5000, total_bytes: 10000, available_ratio: 0.5 },
        database_integrity: { status: 'degraded', quick_check: ['database disk image is malformed'], foreign_key_violation_count: 0 },
      },
      memory: {
        status: 'degraded',
        capacity: { status: 'healthy', available_bytes: 8000, total_bytes: 16000, available_ratio: 0.5 },
        hardware_errors: { status: 'degraded', correctable: 0, uncorrectable: 1 },
      },
    },
  });
  const snapshot = await manager.observeAssessment(report);
  assert.equal(snapshot.status, 'owner_action_required');
  assert.equal(snapshot.active_issue_count, 2);
  assert.equal(snapshot.issues.find(issue => issue.subsystem === 'storage').severity, 'critical');
  assert.equal(snapshot.issues.find(issue => issue.subsystem === 'memory').severity, 'critical');
  assert.equal(cleanupCalls, 0, 'database integrity and memory hardware faults must not trigger filesystem cleanup');
  await manager.stop();
});

test('runtime failure events are summarized without copying error text and reconstructed after restart', async () => {
  const eventBus = new FakeEventBus();
  // Keep the fixture inside the manager's 24-hour retention window regardless
  // of when CI happens to execute this test.
  const now = () => new Date('2026-12-18T22:03:00.000Z');
  const manager = new HouseIssueManager({ eventBus, now });
  await manager.start();
  await eventBus.publish({
    schema_version: 1,
    event_id: 'turn-a:1',
    turn_id: 'turn-a',
    resident_id: 'resident-a',
    type: 'turn.failed',
    occurred_at: '2026-12-18T22:00:00.000Z',
    data: {
      error: 'private raw stack trace and user content must not be copied',
      error_code: 'provider_unavailable',
      retryable: true,
      side_effects_possible: false,
    },
  });
  let snapshot = manager.getSnapshot();
  assert.equal(snapshot.recent_runtime_failures.length, 1);
  assert.equal(snapshot.recent_runtime_failures[0].error_code, 'provider_unavailable');
  assert.equal(snapshot.recent_runtime_failures[0].retryable, true);
  assert.equal(JSON.stringify(snapshot).includes('private raw stack trace'), false);

  await eventBus.publish({
    schema_version: 1,
    event_id: 'turn-b:1',
    turn_id: 'turn-b',
    resident_id: 'resident-a',
    type: 'turn.completed',
    occurred_at: '2026-12-18T22:01:00.000Z',
    data: {},
  });
  snapshot = manager.getSnapshot();
  assert.equal(snapshot.recent_runtime_failures[0].status, 'recovered_on_subsequent_success');

  await eventBus.publish({
    schema_version: 1,
    event_id: 'turn-c:1',
    turn_id: 'turn-c',
    resident_id: 'resident-a',
    type: 'turn.uncertain',
    occurred_at: '2026-12-18T22:02:00.000Z',
    data: { error: 'secret text', error_code: 'inference_cancellation_unconfirmed', outcome_uncertain: true },
  });
  snapshot = manager.getSnapshot();
  assert.equal(snapshot.recent_runtime_failures.at(-1).kind, 'outcome_uncertain');
  assert.equal(snapshot.recent_runtime_failures.at(-1).requires_owner_review, true);
  assert.equal(snapshot.recent_runtime_failures.at(-1).status, 'isolated');

  await manager.stop();
  const restarted = new HouseIssueManager({ eventBus, now });
  const restored = await restarted.start();
  assert.equal(restored.recent_runtime_failures.length, 2);
  assert.equal(restored.recent_runtime_failures[0].kind, 'turn_failure');
  assert.equal(restored.recent_runtime_failures[1].kind, 'outcome_uncertain');
  assert.equal(JSON.stringify(restored).includes('secret text'), false);
  await restarted.stop();
});

test('HouseIssueManager reports incomplete event history instead of claiming no open issues', async () => {
  const eventBus = {
    subscribe() { return () => {}; },
    async publish() {},
    replayAfter() {
      return {
        events: [],
        bounds: { oldest_cursor: 200_001, latest_cursor: 200_100 },
        reset_required: true,
      };
    },
  };
  const manager = new HouseIssueManager({ eventBus });
  const snapshot = await manager.start();
  assert.equal(snapshot.history_complete, false);
  assert.equal(snapshot.status, 'history_incomplete');
  await manager.stop();
});


test('HouseIssueManager marks journal history incomplete when startup replay reaches its page cap', async () => {
  const events = Array.from({ length: 5000 }, (_, index) => ({
    stream_cursor: index + 1,
    type: 'unrelated.event',
  }));
  const eventBus = {
    subscribe() { return () => {}; },
    async publish() {},
    replayAfter() {
      return {
        events,
        bounds: { oldest_cursor: 1, latest_cursor: 5001 },
        reset_required: false,
      };
    },
  };
  const manager = new HouseIssueManager({ eventBus, maxReplayPages: 1 });
  const snapshot = await manager.start();
  assert.equal(snapshot.history_complete, false);
  assert.equal(snapshot.status, 'history_incomplete');
  assert.match(snapshot.last_journal_error, /exceeded 1 pages/i);
  await manager.stop();
});

test('HouseIssueManager marks a short replay page incomplete when its cursor has not reached the journal head', async () => {
  const eventBus = {
    subscribe() { return () => {}; },
    async publish() {},
    replayAfter() {
      return {
        events: [{ stream_cursor: 10, type: 'unrelated.event' }],
        bounds: { oldest_cursor: 1, latest_cursor: 11 },
        reset_required: false,
      };
    },
  };
  const manager = new HouseIssueManager({ eventBus });
  const snapshot = await manager.start();
  assert.equal(snapshot.history_complete, false);
  assert.equal(snapshot.status, 'history_incomplete');
  assert.match(snapshot.last_journal_error, /short replay page/i);
  await manager.stop();
});


test('HouseIssueManager buffers events that arrive between startup replay and live subscription', async () => {
  const priorIssue = {
    issue_id: 'health:storage',
    status: 'open',
    revision: 1,
    title: 'Storage issue from replay',
  };
  const liveIssue = {
    issue_id: 'health:memory',
    status: 'open',
    revision: 1,
    title: 'Memory issue published during replay',
  };
  const listeners = new Set();
  let publishedDuringReplay = false;
  const eventBus = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async publish() {},
    replayAfter(cursor) {
      const events = cursor < 1 ? [{
        stream_cursor: 1,
        event_id: 'replay-storage',
        type: 'house.issue.opened',
        data: { issue: priorIssue },
      }] : [];
      if (!publishedDuringReplay) {
        publishedDuringReplay = true;
        const liveEvent = {
          stream_cursor: 2,
          event_id: 'live-memory',
          type: 'house.issue.opened',
          data: { issue: liveIssue },
        };
        for (const listener of listeners) listener(liveEvent);
      }
      return {
        events,
        bounds: { oldest_cursor: 1, latest_cursor: 1 },
        reset_required: false,
      };
    },
  };
  const manager = new HouseIssueManager({ eventBus });
  const snapshot = await manager.start();
  assert.equal(snapshot.history_complete, true);
  assert.deepEqual(
    snapshot.issues.map(issue => issue.issue_id).sort(),
    ['health:memory', 'health:storage'],
  );
  await manager.stop();
});
