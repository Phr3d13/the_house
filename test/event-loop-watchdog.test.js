import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Atomics, SharedArrayBuffer, Int32Array } from 'node:worker_threads';
import { EventLoopWatchdog } from '../src/diagnostics/event-loop-watchdog.js';

test('event-loop watchdog records a main-thread stall from its independent worker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'house-event-loop-watchdog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logPath = join(root, 'event-loop-watchdog.log');
  const watchdog = new EventLoopWatchdog({
    logPath,
    intervalMs: 25,
    stallThresholdMs: 100,
  });

  assert.equal(watchdog.start(), true);
  // Let the first heartbeat complete before deliberately blocking this thread.
  await new Promise(resolve => setTimeout(resolve, 100));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  await new Promise(resolve => setTimeout(resolve, 100));
  await watchdog.stop();

  const records = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(records.some(record => record.event === 'core_event_loop_stall_detected'));
  assert.ok(records.some(record => record.event === 'core_event_loop_stall_recovered'));
  const detected = records.find(record => record.event === 'core_event_loop_stall_detected');
  assert.ok(detected.main_thread_unresponsive_ms >= 100);
  assert.ok(detected.host && Array.isArray(detected.host.load_average));
});
