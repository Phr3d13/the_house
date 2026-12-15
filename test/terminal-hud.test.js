import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TerminalHud, DEFAULT_TERMINAL_HUD_SETTINGS } from '../src/terminal/hud.js';

class FakeOutput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.columns = 100;
    this.rows = 28;
    this.output = '';
  }
  write(value) {
    this.output += String(value);
    return true;
  }
}

class FakeInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.isRaw = false;
    this.paused = false;
  }
  setRawMode(enabled) { this.isRaw = Boolean(enabled); }
  setEncoding() {}
  isPaused() { return this.paused; }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
}

function createTimerHarness() {
  const timers = [];
  const setIntervalFn = (callback, intervalMs) => {
    const timer = { callback, intervalMs, unref() { this.unreferenced = true; } };
    timers.push(timer);
    return timer;
  };
  const clearIntervalFn = timer => {
    timer.cleared = true;
  };
  return { timers, setIntervalFn, clearIntervalFn };
}

function createConsoleTarget() {
  const calls = [];
  const target = Object.fromEntries(
    ['log', 'info', 'warn', 'error', 'debug'].map(method => [
      method,
      (...args) => calls.push({ method, args }),
    ]),
  );
  return { target, calls };
}

function createHud(options = {}) {
  const stdout = options.stdout || new FakeOutput();
  const stdin = options.stdin || new FakeInput();
  const { target: consoleTarget, calls } = createConsoleTarget();
  const originalLog = consoleTarget.log;
  const timers = createTimerHarness();
  const hud = new TerminalHud({
    stdout,
    stdin,
    consoleTarget,
    onInterrupt: options.onInterrupt,
    settings: { ...DEFAULT_TERMINAL_HUD_SETTINGS, terminal_hud_enabled: true, ...options.settings },
    getMetrics: options.getMetrics || (async () => ({
      memory: { total_bytes: 16 * 1024 ** 3, used_bytes: 8 * 1024 ** 3 },
      disk: { house_data_directory: { available: true, total_bytes: 100 * 1024 ** 3, used_bytes: 40 * 1024 ** 3 } },
      gpu: { available: true, devices: [{
        memory_total_mib: 8192,
        memory_used_mib: 4096,
        utilization_percent: 70,
        temperature_celsius: 58,
      }] },
    })),
    getStatus: options.getStatus || (() => ({
      health: 'healthy',
      inference: 'ready',
      resident: 'Jarvis',
      model: 'qwen3',
      runtime: 'house-text',
      uptime_seconds: 3661,
    })),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  return { hud, stdout, stdin, consoleTarget, calls, originalLog, timers: timers.timers };
}

test('Terminal HUD captures server and inference output in separate stacked panes', () => {
  const { hud, stdout, stdin, consoleTarget, originalLog, timers } = createHud();
  assert.equal(hud.start(), true);
  assert.equal(stdin.isRaw, true);
  assert.notEqual(consoleTarget.log, originalLog);

  consoleTarget.log('House HTTP listener ready');
  consoleTarget.warn('[House inference daemon] model loaded');
  consoleTarget.log('safe log \u001b]0;ATTACK_TITLE\u0007 remains');
  timers.find(timer => timer.intervalMs === 1000).callback();

  assert.match(stdout.output, /HOUSE SERVER LOG/);
  assert.match(stdout.output, /INFERENCE LOG/);
  assert.match(stdout.output, /House HTTP listener ready/);
  assert.match(stdout.output, /model loaded/);
  assert.match(stdout.output, /safe log  remains/);
  assert.doesNotMatch(stdout.output, /ATTACK_TITLE/);
  assert.match(stdout.output, /HOUSE HEALTHY/);
  assert.match(stdout.output, /Q exit/i);

  assert.equal(hud.stop(), true);
  assert.equal(stdin.isRaw, false);
  assert.equal(consoleTarget.log, originalLog);
  assert.match(stdout.output, /\u001b\[\?1049l/);
});

test('Terminal HUD persists captured output even when its display log level filters it', () => {
  const persisted = [];
  const { hud, consoleTarget } = createHud({ settings: { terminal_hud_log_level: 'error' } });
  hud.onLog = record => persisted.push(record);
  assert.equal(hud.start(), true);
  consoleTarget.log('an informational line');
  consoleTarget.error('a terminal error');
  assert.equal(hud.logs.server.length, 1);
  assert.deepEqual(persisted.map(record => record.message), ['an informational line', 'a terminal error']);
  hud.stop();
});

test('Terminal HUD formats structured model selections as provider/model identifiers', () => {
  const { hud, stdout } = createHud({
    getStatus: () => ({
      health: 'healthy',
      inference: 'ready',
      resident: 'Jarvis',
      model: { provider_id: 'ollama', model_id: 'qwen3-coder-next:latest' },
      runtime: 'house-text',
      uptime_seconds: 10,
    }),
  });
  assert.equal(hud.start(), true);
  assert.ok(stdout.output.includes('MODEL ollama/qwen3-coder-next:latest'));
  assert.ok(!stdout.output.includes('[object Object]'));
  hud.stop();
});

test('Terminal HUD honors side-by-side layout, log levels, and bounded scrollback', () => {
  const { hud, stdout, timers } = createHud({
    settings: {
      terminal_hud_layout: 'side_by_side',
      terminal_hud_log_level: 'warn',
      terminal_hud_scrollback_lines: 50,
    },
  });
  assert.equal(hud.start(), true);
  assert.equal(hud.addLog('server', 'filtered information', 'info'), false);
  for (let index = 0; index < 70; index++) {
    hud.addLog('server', 'warning ' + index, 'warn');
  }
  assert.equal(hud.logs.server.length, 50);
  timers.find(timer => timer.intervalMs === 1000).callback();
  assert.match(stdout.output, /SIDE BY SIDE/);
  assert.match(stdout.output, /warning 69/);
  assert.doesNotMatch(stdout.output, /filtered information/);
  hud.stop();
});

test('Terminal HUD pauses screen redraws while continuing to capture output', () => {
  const { hud, stdout, stdin, consoleTarget, timers } = createHud();
  assert.equal(hud.start(), true);

  stdin.emit('data', 'p');
  assert.equal(hud.paused, true);
  assert.match(stdout.output, /DISPLAY PAUSED/);

  const before = stdout.output.length;
  consoleTarget.log('captured while display is paused');
  timers.find(timer => timer.intervalMs === 1000).callback();
  assert.equal(stdout.output.length, before);
  assert.ok(hud.logs.server.some(record => record.message.includes('captured while display is paused')));

  stdin.emit('data', 'p');
  assert.equal(hud.paused, false);
  assert.match(stdout.output, /captured while display is paused/);
  hud.stop();
});

test('Terminal HUD leaves ordinary console output untouched without an interactive TTY', () => {
  const stdout = new FakeOutput();
  stdout.isTTY = false;
  const { hud, stdin, consoleTarget, originalLog } = createHud({ stdout });
  assert.equal(hud.start(), false);
  assert.equal(consoleTarget.log, originalLog);
  assert.equal(stdin.isRaw, false);
  hud.addLog('server', 'buffered before a terminal is attached');
  assert.equal(hud.logs.server.length, 1);
});

test('Terminal HUD setting updates can disable a live HUD and restore console state', () => {
  const { hud, stdin, consoleTarget, originalLog } = createHud();
  assert.equal(hud.start(), true);
  assert.equal(hud.updateSettings({ terminal_hud_enabled: false }), false);
  assert.equal(hud.active, false);
  assert.equal(stdin.isRaw, false);
  assert.equal(consoleTarget.log, originalLog);
});


test('Terminal HUD configuration changes do not start it before House startup', () => {
  const { hud, stdin } = createHud({ settings: { terminal_hud_enabled: false } });
  assert.equal(hud.active, false);
  assert.equal(hud.updateSettings({ terminal_hud_enabled: true }), false);
  assert.equal(hud.active, false);
  assert.equal(stdin.isRaw, false);
  assert.equal(hud.start(), true);
  assert.equal(hud.active, true);
  hud.stop();
});

test('Terminal HUD restores terminal input and console when output becomes unavailable', () => {
  class BrokenOutput extends FakeOutput {
    write() { throw new Error('terminal output closed'); }
  }
  const stdout = new BrokenOutput();
  const { hud, stdin, consoleTarget, originalLog } = createHud({ stdout });
  assert.doesNotThrow(() => hud.start());
  assert.equal(hud.active, false);
  assert.equal(stdin.isRaw, false);
  assert.equal(consoleTarget.log, originalLog);
});


test('Terminal HUD bounds retained log line length', () => {
  const { hud } = createHud();
  hud.addLog('server', 'x'.repeat(5000));
  assert.equal(hud.logs.server[0].message.length, 4096);
  assert.match(hud.logs.server[0].message, /\[truncated\]$/);
});


test('Terminal HUD restores cooked TTY mode before directly invoking House shutdown on Ctrl+C', () => {
  let interruptCalls = 0;
  let terminalWasRestoredAtInterrupt = false;
  const { hud, stdin, consoleTarget, originalLog } = createHud({
    onInterrupt: () => {
      interruptCalls += 1;
      terminalWasRestoredAtInterrupt = !hud.active && stdin.isRaw === false &&
        consoleTarget.log === originalLog && stdin.listenerCount('data') === 0;
    },
  });

  assert.equal(hud.start(), true);
  assert.equal(stdin.isRaw, true);
  stdin.emit('data', '\u0003');

  assert.equal(interruptCalls, 1);
  assert.equal(terminalWasRestoredAtInterrupt, true);
  assert.equal(hud.active, false);
  assert.equal(stdin.isRaw, false);
});


test('Terminal HUD accepts historical log replay without writing duplicate file records', () => {
  const { hud } = createHud();
  const persisted = [];
  hud.onLog = record => persisted.push(record);
  const timestamp = '2026-12-15T12:00:00.000Z';

  assert.equal(hud.addLog('server', 'startup message', 'info', {
    persist: false,
    timestamp,
  }), true);
  assert.equal(hud.logs.server[0].at.toISOString(), timestamp);
  assert.deepEqual(persisted, []);
});
