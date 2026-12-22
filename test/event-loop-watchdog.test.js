import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLoopWatchdog } from '../src/diagnostics/event-loop-watchdog.js';
import {
  calculateLinuxStallResourceDelta,
  parseLinuxMainThreadStat,
  parseLinuxProcessIo,
} from '../src/diagnostics/event-loop-watchdog-linux-metrics.js';

test('Linux main-thread stat parser handles spaces and parentheses in the command name', () => {
  const fields = ['R', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '123', '45'];
  assert.deepEqual(
    parseLinuxMainThreadStat(`77 (node (watchdog) worker) ${fields.join(' ')}`),
    { user_ticks: 123, system_ticks: 45 },
  );
  assert.equal(parseLinuxMainThreadStat('not a proc stat record'), null);
  assert.equal(parseLinuxMainThreadStat(null), null);
});

test('Linux process I/O parser keeps only supported numeric counters', () => {
  assert.deepEqual(parseLinuxProcessIo([
    'rchar: 100',
    'wchar: 80',
    'syscr: 10',
    'syscw: 8',
    'read_bytes: 4096',
    'write_bytes: 8192',
    'cancelled_write_bytes: 0',
    'unexpected: 999',
  ].join('\n')), {
    rchar: 100,
    wchar: 80,
    syscr: 10,
    syscw: 8,
    read_bytes: 4096,
    write_bytes: 8192,
    cancelled_write_bytes: 0,
  });
  assert.equal(parseLinuxProcessIo('no counters here'), null);
});

test('Linux watchdog resource deltas compare stall detection and recovery snapshots', () => {
  const delta = calculateLinuxStallResourceDelta({
    main_thread_cpu_ticks: { user_ticks: 100, system_ticks: 30 },
    process_io_counters: { read_bytes: 400, write_bytes: 1000, syscw: 10 },
  }, {
    main_thread_cpu_ticks: { user_ticks: 107, system_ticks: 34 },
    process_io_counters: { read_bytes: 900, write_bytes: 2600, syscw: 14 },
  });
  assert.deepEqual(delta, {
    main_thread_cpu_ticks: { user_ticks: 7, system_ticks: 4 },
    process_io_counters: { syscw: 4, read_bytes: 500, write_bytes: 1600 },
  });
  assert.deepEqual(calculateLinuxStallResourceDelta(null, null), {
    main_thread_cpu_ticks: null,
    process_io_counters: null,
  });
});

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
  const detected = records.find(record => record.event === 'core_event_loop_stall_detected');
  const recovered = records.find(record => record.event === 'core_event_loop_stall_recovered');
  assert.ok(detected);
  assert.ok(recovered);
  assert.ok(detected.main_thread_unresponsive_ms >= 100);
  assert.ok(detected.host && Array.isArray(detected.host.load_average));

  if (process.platform === 'linux') {
    assert.ok(detected.host.main_thread_cpu_ticks);
    assert.ok(detected.host.process_io_counters);
    assert.ok(recovered.host.main_thread_cpu_ticks);
    assert.ok(recovered.host.process_io_counters);
    assert.ok(recovered.stall_resource_delta.main_thread_cpu_ticks);
    assert.ok(recovered.stall_resource_delta.process_io_counters);
  }
});
