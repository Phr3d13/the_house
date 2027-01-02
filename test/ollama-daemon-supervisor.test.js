import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  LINUX_DAEMON_GUARD_SCRIPT,
  OllamaDaemonSupervisor,
} from '../src/inference/ollama-daemon-supervisor.js';

function response(body, ok = true, status = 200) {
  return {
    ok,
    status,
    async json() { return body; },
    body: null,
  };
}

function makeChild({ exitOnTerm = true, exitOnKill = true } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdio = [
    null,
    child.stdout,
    child.stderr,
    Object.assign(new EventEmitter(), { pause() { this.paused = true; }, destroy() { this.destroyed = true; } }),
    Object.assign(new EventEmitter(), { setEncoding() {} }),
  ];
  child.signals = [];
  child.kill = signal => {
    child.signals.push(signal);
    if ((signal === 'SIGTERM' && exitOnTerm) || (signal === 'SIGKILL' && exitOnKill)) {
      queueMicrotask(() => child.emit('exit', 0, signal));
    }
    return true;
  };
  return child;
}

test('House daemon supervisor starts the bundled child and waits for its version endpoint', async () => {
  const child = makeChild();
  const spawnCalls = [];
  const createdDirectories = [];
  const healthRequests = [];
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/inference/daemon/ollama',
    dataDir: '/tmp/the-house-data',
    env: {
      HOUSE_INFERENCE_MODELS: '/tmp/house-owned-models',
      HOUSE_INFERENCE_PORT: '0',
      HOUSE_INFERENCE_CONTEXT_LENGTH: '65536',
      HOUSE_INFERENCE_FLASH_ATTENTION: 'true',
      HOUSE_INFERENCE_KV_CACHE_TYPE: 'q8_0',
      HOUSE_INFERENCE_NUM_PARALLEL: '4',
      OLLAMA_NUM_PARALLEL: '2',
      LD_LIBRARY_PATH: '/existing/libraries',
    },
    platform: 'linux',
    accessImpl: async () => {},
    mkdirImpl: async (directory, options) => createdDirectories.push({ directory, options }),
    selectPort: async () => 41237,
    spawnImpl: (...args) => {
      spawnCalls.push(args);
      queueMicrotask(() => child.stdio[4].emit('data', '5151\n'));
      return child;
    },
    fetchImpl: async (url, options) => {
      healthRequests.push({ url, options });
      return response({ version: '0.40.22' });
    },
  });

  const started = await supervisor.start();
  assert.equal(started.state, 'running');
  assert.equal(started.managed, true);
  assert.equal(started.pid, 5151, 'status reports the managed Ollama PID, not the shell guardian');
  assert.equal(started.supervisor_pid, 4242);
  assert.equal(started.version, '0.40.22');
  assert.equal(started.base_url, 'http://127.0.0.1:41237');
  assert.equal(started.models_directory, '/tmp/house-owned-models');
  assert.equal(createdDirectories.length, 1);
  assert.equal(createdDirectories[0].directory, '/tmp/house-owned-models');
  assert.equal(spawnCalls.length, 1);

  const [binary, args, options] = spawnCalls[0];
  assert.equal(binary, '/bin/sh');
  assert.equal(args[0], '-c');
  assert.match(args[1], /guardian_pid=\$\$/);
  assert.match(args[1], /read -r _ <&3/);
  assert.match(args[1], /kill -TERM -"\$guardian_pid"/);
  assert.match(args[1], /attempts.*-lt 10/);
  assert.match(args[1], /sleep 1/);
  assert.match(args[1], /kill -KILL "\$daemon_pid"/);
  assert.match(args[1], /kill -TERM "\$daemon_pid"/);
  assert.equal(args[2], 'house-inference-daemon-guardian');
  assert.equal(args[3], '/opt/the-house/inference/daemon/ollama');
  assert.equal(args[4], 'serve');
  assert.equal(options.cwd, '/opt/the-house/inference/daemon');
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']);
  assert.equal(child.stdio[3].paused, true, 'House retains the guardian control pipe until Core exits');
  assert.equal(options.env.OLLAMA_HOST, '127.0.0.1:41237');
  assert.equal(options.env.OLLAMA_MODELS, '/tmp/house-owned-models');
  assert.equal(options.env.OLLAMA_NUM_PARALLEL, '4');
  assert.equal(options.env.OLLAMA_CONTEXT_LENGTH, '65536');
  assert.equal(options.env.OLLAMA_FLASH_ATTENTION, 'true');
  assert.equal(options.env.OLLAMA_KV_CACHE_TYPE, 'q8_0');
  assert.match(options.env.LD_LIBRARY_PATH, /build\/lib\/ollama/);
  assert.match(options.env.LD_LIBRARY_PATH, /cuda_v13/);
  assert.equal(healthRequests[0].url, 'http://127.0.0.1:41237/api/version');

  await supervisor.stop();
  assert.deepEqual(child.signals, ['SIGTERM']);
  assert.equal(supervisor.getStatus().state, 'stopped');
});

test('House daemon supervisor escalates only against its owned child after graceful shutdown times out', async () => {
  const child = makeChild({ exitOnTerm: false, exitOnKill: true });
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: {},
    platform: 'darwin',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    selectPort: async () => 41238,
    spawnImpl: () => child,
    fetchImpl: async () => response({ version: '0.40.22' }),
    shutdownTimeoutMs: 5,
    forceShutdownTimeoutMs: 100,
    pollIntervalMs: 1,
  });

  await supervisor.start();
  await supervisor.stop();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(supervisor.getStatus().state, 'stopped');
});

test('House daemon supervisor refuses a fixed port already serving a local service', async () => {
  let spawnCalls = 0;
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: { HOUSE_INFERENCE_PORT: '11435' },
    platform: 'linux',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    spawnImpl: () => { spawnCalls += 1; return makeChild(); },
    fetchImpl: async () => response({ version: '0.40.19' }),
  });

  await assert.rejects(supervisor.start(), /already has a service/);
  assert.equal(spawnCalls, 0);
  assert.equal(supervisor.getStatus().state, 'stopped');
});

test('House daemon supervisor cleans up its child when the daemon exits before readiness', async () => {
  const child = makeChild();
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: {},
    platform: 'linux',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    selectPort: async () => 41239,
    spawnImpl: () => {
      setTimeout(() => child.emit('exit', 1, null), 5);
      return child;
    },
    fetchImpl: async () => response({ error: 'starting' }, false, 503),
    startupTimeoutMs: 500,
    pollIntervalMs: 1,
  });

  await assert.rejects(supervisor.start(), /exited before its health endpoint became ready/);
  assert.equal(supervisor.getStatus().state, 'stopped');
  assert.deepEqual(child.signals, []);
});


test('House daemon supervisor does not treat a child kill error as confirmed process exit', async () => {
  const child = makeChild({ exitOnTerm: false, exitOnKill: true });
  child.kill = signal => {
    child.signals.push(signal);
    if (signal === 'SIGTERM') {
      queueMicrotask(() => child.emit('error', Object.assign(new Error('signal delivery failed'), { code: 'EPERM' })));
    }
    if (signal === 'SIGKILL') {
      queueMicrotask(() => child.emit('exit', 0, signal));
    }
    return signal !== 'SIGTERM';
  };
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: {},
    platform: 'darwin',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    selectPort: async () => 41240,
    spawnImpl: () => child,
    fetchImpl: async () => response({ version: '0.40.22' }),
    shutdownTimeoutMs: 5,
    forceShutdownTimeoutMs: 100,
    pollIntervalMs: 1,
  });

  await supervisor.start();
  await supervisor.stop();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(supervisor.getStatus().state, 'stopped');
});


test('House daemon supervisor does not report a stale PID after an unexpected daemon exit', async () => {
  const child = makeChild();
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: {},
    platform: 'darwin',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    selectPort: async () => 41242,
    spawnImpl: () => child,
    fetchImpl: async () => response({ version: '0.40.22' }),
  });

  await supervisor.start();
  child.emit('exit', 1, null);
  const status = supervisor.getStatus();
  assert.equal(status.state, 'failed');
  assert.equal(status.pid, null);
  assert.deepEqual(status.last_exit, { code: 1, signal: null });
  await supervisor.stop();
  assert.equal(supervisor.getStatus().state, 'stopped');
});


test('House daemon supervisor retains and reports the PID when forced exit cannot be confirmed', async () => {
  const child = makeChild({ exitOnTerm: false, exitOnKill: false });
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: {},
    platform: 'darwin',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    selectPort: async () => 41243,
    spawnImpl: () => child,
    fetchImpl: async () => response({ version: '0.40.22' }),
    shutdownTimeoutMs: 1,
    forceShutdownTimeoutMs: 1,
    pollIntervalMs: 1,
  });

  await supervisor.start();
  await assert.rejects(supervisor.stop(), /supervisor PID 4242/i);
  assert.equal(supervisor.getStatus().state, 'failed');
  assert.equal(supervisor.getStatus().pid, 4242, 'the direct Ollama child PID remains available');
  assert.equal(supervisor.getStatus().supervisor_pid, 4242,
    'the direct process is also its own supervisor');

  // Once the operating system reports exit, a retry can release ownership.
  child.emit('exit', 137, 'SIGKILL');
  await supervisor.stop();
  assert.equal(supervisor.getStatus().state, 'stopped');
  assert.equal(supervisor.getStatus().pid, null);
});


test('House daemon startup timeout reports the last daemon startup stage without exposing its environment', async () => {
  const child = makeChild({ exitOnTerm: false, exitOnKill: true });
  const secret = 'sentinel-secret-do-not-leak';
  const supervisor = new OllamaDaemonSupervisor({
    binaryPath: '/opt/the-house/ollama',
    dataDir: '/tmp/house-data',
    env: { HOUSE_OWNER_API_KEY: secret, HOUSE_OLLAMADB_API_KEY: secret },
    platform: 'linux',
    accessImpl: async () => {},
    mkdirImpl: async () => {},
    selectPort: async () => 41244,
    spawnImpl: () => {
      setImmediate(() => child.stderr.emit('data',
        Buffer.from('time=... level=INFO msg="startup stage started" stage="fix_blobs"\n')));
      return child;
    },
    fetchImpl: async () => { throw Object.assign(new Error('request timed out'), { name: 'AbortError' }); },
    startupTimeoutMs: 20,
    requestTimeoutMs: 2,
    shutdownTimeoutMs: 1,
    forceShutdownTimeoutMs: 100,
    pollIntervalMs: 1,
  });

  await assert.rejects(supervisor.start(), error => {
    const rendered = error.stack + JSON.stringify(error);
    assert.match(error.message, /last_stage=fix_blobs/);
    assert.match(error.message, /child_alive=true/);
    assert.equal(rendered.includes(secret), false);
    assert.equal(Object.hasOwn(error, 'houseInferenceSupervisor'), false);
    return true;
  });
});


test('Linux Ollama guardian terminates its daemon when the House owner pipe closes', async t => {
  if (process.platform !== 'linux') {
    t.skip('the parent-exit guardian is Linux-specific');
    return;
  }

  const guardian = spawn('/bin/sh', [
    '-c',
    LINUX_DAEMON_GUARD_SCRIPT,
    'house-inference-daemon-guardian-test',
    '/bin/sleep',
    '60',
  ], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let daemonPid = null;
  try {
    daemonPid = await new Promise((resolve, reject) => {
      let pending = '';
      guardian.stdio[4].setEncoding('utf8');
      guardian.stdio[4].on('data', chunk => {
        pending += chunk;
        const newline = pending.indexOf('\n');
        if (newline < 0) return;
        resolve(Number(pending.slice(0, newline).trim()));
      });
      guardian.once('error', reject);
    });

    assert.ok(Number.isSafeInteger(daemonPid) && daemonPid > 0);
    const guardianExit = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('guardian did not exit after owner pipe EOF')), 5_000);
      guardian.once('exit', (...args) => {
        clearTimeout(timer);
        resolve(args);
      });
    });
    // Closing the control pipe simulates House Core disappearing without
    // running its JavaScript shutdown hook (for example after SIGSEGV).
    guardian.stdio[3].end();
    const [exitCode] = await guardianExit;
    assert.notEqual(exitCode, null);
    assert.throws(() => process.kill(daemonPid, 0), error => error?.code === 'ESRCH',
      'the Ollama child must be gone before its guardian exits');
  } finally {
    try { guardian.stdio[3]?.destroy(); } catch {}
    if (guardian.exitCode === null && guardian.signalCode === null && Number.isInteger(guardian.pid)) {
      try { process.kill(-guardian.pid, 'SIGKILL'); } catch {}
      await new Promise(resolve => guardian.once('exit', resolve));
    }
  }
});


test('Linux Ollama guardian escalates when its daemon ignores SIGTERM after owner exit', async t => {
  if (process.platform !== 'linux') {
    t.skip('the parent-exit guardian is Linux-specific');
    return;
  }

  const daemonSource = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
  const guardian = spawn('/bin/sh', [
    '-c',
    LINUX_DAEMON_GUARD_SCRIPT,
    'house-inference-daemon-guardian-escalation-test',
    process.execPath,
    '-e',
    daemonSource,
  ], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let daemonPid = null;
  try {
    daemonPid = await new Promise((resolve, reject) => {
      let pending = '';
      guardian.stdio[4].setEncoding('utf8');
      guardian.stdio[4].on('data', chunk => {
        pending += chunk;
        const newline = pending.indexOf('\n');
        if (newline < 0) return;
        resolve(Number(pending.slice(0, newline).trim()));
      });
      guardian.once('error', reject);
    });

    assert.ok(Number.isSafeInteger(daemonPid) && daemonPid > 0);
    const guardianExit = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('guardian did not escalate after daemon ignored SIGTERM')), 15_000);
      guardian.once('exit', (...args) => {
        clearTimeout(timer);
        resolve(args);
      });
    });
    guardian.stdio[3].end();
    const [exitCode] = await guardianExit;
    assert.notEqual(exitCode, null);
    assert.throws(() => process.kill(daemonPid, 0), error => error?.code === 'ESRCH',
      'the daemon that ignored SIGTERM must be forcefully reaped');
  } finally {
    try { guardian.stdio[3]?.destroy(); } catch {}
    if (guardian.exitCode === null && guardian.signalCode === null && Number.isInteger(guardian.pid)) {
      try { process.kill(-guardian.pid, 'SIGKILL'); } catch {}
      await new Promise(resolve => guardian.once('exit', resolve));
    }
  }
});
