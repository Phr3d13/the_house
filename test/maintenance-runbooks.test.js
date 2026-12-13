import test from 'node:test';
import assert from 'node:assert/strict';
import { MaintenanceRunbooks, HOUSE_MAINTENANCE_RUNBOOKS } from '../src/maintenance/runbooks.js';

const RUNBOOK_ID = 'prune_expired_disposable_space_scratch';

function cleanOutcome(overrides = {}) {
  return {
    status: 'ready',
    captured_at: '2026-12-13T18:00:00.000Z',
    policy: { grace_ms: 86400000, max_items: 50, max_bytes: 5242880, max_scan_bytes: 10485760, max_scan_entries: 2000 },
    entries_scanned: 3,
    eligible_count: 0,
    selected_count: 0,
    deleted_count: 0,
    bytes_reclaimed: 0,
    skipped_count: 0,
    failed_count: 0,
    review_required_count: 0,
    bounded: false,
    deleted_items: [],
    ...overrides,
  };
}

test('maintenance runbooks enforce the allowlist and journal intent before bounded cleanup', async () => {
  const events = [];
  let releaseCleanup;
  let cleanupStarted = false;
  const cleanupPromise = new Promise(resolve => { releaseCleanup = resolve; });
  const spaces = {
    async inspectDisposableScratch(policy) {
      return { status: 'ready', policy, candidates: [] };
    },
    async cleanupDisposableScratch(policy) {
      cleanupStarted = true;
      assert.equal(events.at(-1)?.type, 'maintenance.runbook.started',
        'durable intent is published before any cleanup mutation');
      assert.equal(policy.graceMs, 24 * 60 * 60 * 1000);
      return cleanupPromise;
    },
  };
  const runner = new MaintenanceRunbooks({
    spaces,
    eventBus: { async publish(event) { events.push(event); return { stream_cursor: events.length }; } },
    now: () => new Date('2026-12-13T18:00:00.000Z'),
  });

  assert.deepEqual(runner.listRunbooks().map(item => item.id), HOUSE_MAINTENANCE_RUNBOOKS.map(item => item.id));
  const preview = await runner.inspect(RUNBOOK_ID);
  assert.equal(preview.status, 'ready');
  assert.equal(preview.policy.maxItems, 50);
  await assert.rejects(runner.inspect('delete_arbitrary_path'), /allowlist/);

  const firstRun = runner.run(RUNBOOK_ID, { source: 'test' });
  const overlap = await runner.run(RUNBOOK_ID, { source: 'overlap' });
  assert.equal(cleanupStarted, true);
  assert.equal(overlap.code, 'MAINTENANCE_RUN_IN_PROGRESS');

  releaseCleanup(cleanOutcome({
    eligible_count: 2,
    selected_count: 2,
    deleted_count: 2,
    bytes_reclaimed: 4096,
    deleted_items: [{ resident_id: 'resident-a', item_id: 'item-a' }],
  }));
  const completed = await firstRun;
  assert.equal(completed.success, true);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.deleted_count, 2);
  assert.deepEqual(events.map(event => event.type), [
    'maintenance.runbook.started',
    'maintenance.runbook.completed',
  ]);
  assert.equal(events[0].turn_id, events[1].turn_id);
  assert.equal(runner.getSnapshot().latest_run.run_id, completed.run_id);
  assert.equal(runner.getSnapshot().run_count, 1);

  let cleanupAfterJournalFailure = false;
  const failClosed = new MaintenanceRunbooks({
    spaces: {
      async inspectDisposableScratch() { return { status: 'ready' }; },
      async cleanupDisposableScratch() {
        cleanupAfterJournalFailure = true;
        return cleanOutcome();
      },
    },
    eventBus: { async publish() { throw new Error('House event journal unavailable'); } },
  });
  const journalFailure = await failClosed.run(RUNBOOK_ID, { source: 'journal-failure-test' });
  assert.equal(journalFailure.success, false);
  assert.equal(journalFailure.status, 'failed');
  assert.equal(cleanupAfterJournalFailure, false,
    'no cleanup mutation occurs without a durable started event');
});

test('maintenance start performs an initial pass and stop drains a scheduled pass', async () => {
  let intervalCallback = null;
  let intervalCleared = false;
  let cleanupCalls = 0;
  let releaseScheduled;
  let scheduledCleanupStarted = false;
  const scheduledCleanup = new Promise(resolve => { releaseScheduled = resolve; });
  const spaces = {
    async inspectDisposableScratch() { return { status: 'ready' }; },
    async cleanupDisposableScratch() {
      cleanupCalls += 1;
      if (cleanupCalls === 2) {
        scheduledCleanupStarted = true;
        return scheduledCleanup;
      }
      return cleanOutcome();
    },
  };
  const runner = new MaintenanceRunbooks({
    spaces,
    intervalMs: 10_000,
    setIntervalFn(callback, milliseconds) {
      assert.equal(milliseconds, 10_000);
      intervalCallback = callback;
      return { unref() {} };
    },
    clearIntervalFn() { intervalCleared = true; },
  });

  const started = await runner.start();
  assert.equal(started.is_started, true);
  assert.equal(started.run_count, 1);
  assert.equal(typeof intervalCallback, 'function');

  intervalCallback();
  assert.equal(scheduledCleanupStarted, true);
  let stopSettled = false;
  const stopping = runner.stop().then(() => { stopSettled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopSettled, false, 'shutdown waits for an active maintenance pass');
  releaseScheduled(cleanOutcome({ deleted_count: 1, bytes_reclaimed: 128 }));
  await stopping;

  assert.equal(intervalCleared, true);
  assert.equal(runner.getSnapshot().is_started, false);
  assert.equal(runner.getSnapshot().run_count, 2);
  assert.equal(runner.getSnapshot().latest_run.deleted_count, 1);
});
