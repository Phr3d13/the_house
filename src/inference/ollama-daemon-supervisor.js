/**
 * House-owned lifecycle supervision for the bundled Ollama-derived daemon.
 *
 * Only the child process spawned by this instance is ever signalled. The
 * daemon binds to loopback, receives a House-owned model directory, and must
 * answer its local version endpoint before House routes inference to it.
 */
import { constants } from 'node:fs';
import { access, mkdir, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_FORCE_SHUTDOWN_TIMEOUT_MS = 3_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_REQUEST_TIMEOUT_MS = 1_500;
const MAX_CAPTURED_STDERR_CHARS = 8_000;

// On Linux, run the daemon under a tiny shell guardian. Its fd 3 is a pipe
// held open only by House Core. If Core exits for any reason (including a
// fatal native crash), the guardian observes EOF and terminates Ollama. The
// daemon's stdout/stderr remain attached to House's normal log capture.
export const LINUX_DAEMON_GUARD_SCRIPT = [
  'set -u',
  'guardian_pid=$$',
  'daemon_pid=""',
  'watchdog_pid=""',
  'stop_children() {',
  '  if [ -n "$daemon_pid" ]; then',
  '    kill -TERM "$daemon_pid" 2>/dev/null || true',
  '    attempts=0',
  '    while kill -0 "$daemon_pid" 2>/dev/null && [ "$attempts" -lt 10 ]; do',
  '      sleep 1',
  '      attempts=$((attempts + 1))',
  '    done',
  '    if kill -0 "$daemon_pid" 2>/dev/null; then',
  '      kill -KILL "$daemon_pid" 2>/dev/null || true',
  '    fi',
  '    wait "$daemon_pid" 2>/dev/null || true',
  '  fi',
  '  if [ -n "$watchdog_pid" ]; then',
  '    kill -TERM "$watchdog_pid" 2>/dev/null || true',
  '    wait "$watchdog_pid" 2>/dev/null || true',
  '  fi',
  '}',
  "trap 'stop_children; exit 143' TERM INT HUP",
  '"$@" 3<&- 4>&- &',
  'daemon_pid=$!',
  'printf "%s\\n" "$daemon_pid" >&4',
  'exec 4>&-',
  '(',
  '  if ! IFS= read -r _ <&3; then',
  '    kill -TERM -"$guardian_pid" 2>/dev/null ||',
  '      kill -TERM "$daemon_pid" 2>/dev/null || true',
  '  fi',
  ') &',
  'watchdog_pid=$!',
  'wait "$daemon_pid"',
  'daemon_status=$?',
  'kill -TERM "$watchdog_pid" 2>/dev/null || true',
  'wait "$watchdog_pid" 2>/dev/null || true',
  'exit "$daemon_status"',
].join('\n');

const INFERENCE_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const HOUSE_ROOT = resolve(INFERENCE_SOURCE_DIR, '../..');

export function defaultOllamaDaemonPath(platform = process.platform) {
  return resolve(
    HOUSE_ROOT,
    'inference',
    'daemon',
    platform === 'win32' ? 'ollama.exe' : 'ollama',
  );
}

export async function isExecutableOllamaDaemon(binaryPath = defaultOllamaDaemonPath()) {
  try {
    await access(binaryPath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizePort(value) {
  if (value === undefined || value === null || value === '') return 0;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError('HOUSE_INFERENCE_PORT must be an integer between 0 and 65535');
  }
  return port;
}

function delay(ms) {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

async function reserveLoopbackPort() {
  const server = createNetServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  await new Promise((resolveClose, rejectClose) => {
    server.close(error => error ? rejectClose(error) : resolveClose());
  });
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Operating system did not assign a valid loopback port for the House inference daemon');
  }
  return port;
}

function appendLibraryEnvironment(env, platform, directories) {
  const existing = platform === 'win32'
    ? env.PATH
    : platform === 'darwin'
      ? env.DYLD_LIBRARY_PATH
      : env.LD_LIBRARY_PATH;
  const values = [...directories, ...(typeof existing === 'string' ? existing.split(delimiter) : [])]
    .filter(Boolean);
  const unique = [...new Set(values)];
  if (platform === 'win32') env.PATH = unique.join(delimiter);
  else if (platform === 'darwin') env.DYLD_LIBRARY_PATH = unique.join(delimiter);
  else env.LD_LIBRARY_PATH = unique.join(delimiter);
}

export class OllamaDaemonSupervisor {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.env = options.env || process.env;
    this.binaryPath = resolve(
      options.binaryPath || this.env.HOUSE_INFERENCE_DAEMON_PATH || defaultOllamaDaemonPath(this.platform),
    );
    this.daemonDirectory = dirname(this.binaryPath);
    this.dataDir = resolve(options.dataDir || './data');
    this.modelsDirectory = resolve(
      options.modelsDirectory ||
      this.env.HOUSE_INFERENCE_MODELS ||
      resolve(this.dataDir, 'inference', 'models'),
    );
    this.configuredPort = normalizePort(options.port ?? this.env.HOUSE_INFERENCE_PORT);
    this.port = null;
    this.baseUrl = null;
    this.version = null;
    this.state = 'stopped';
    this.child = null;
    this.daemonPid = null;
    this.ownerPipe = null;
    this.usesLinuxGuardian = false;
    this.exitPromise = null;
    this.exitResult = null;
    this.spawnError = null;
    this.childError = null;
    this.stderrTail = '';
    this.lastStartupStage = null;
    this.startedAt = null;
    this.startPromise = null;
    this.stopPromise = null;

    this.spawnImpl = options.spawnImpl || spawn;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.accessImpl = options.accessImpl || access;
    this.mkdirImpl = options.mkdirImpl || mkdir;
    this.selectPort = options.selectPort || reserveLoopbackPort;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.forceShutdownTimeoutMs = options.forceShutdownTimeoutMs ?? DEFAULT_FORCE_SHUTDOWN_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    for (const [name, value] of Object.entries({
      startupTimeoutMs: this.startupTimeoutMs,
      shutdownTimeoutMs: this.shutdownTimeoutMs,
      forceShutdownTimeoutMs: this.forceShutdownTimeoutMs,
      pollIntervalMs: this.pollIntervalMs,
      requestTimeoutMs: this.requestTimeoutMs,
    })) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(name + ' must be a positive safe integer');
      }
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new TypeError('House inference daemon supervision requires fetch');
    }
  }

  getStatus() {
    return Object.freeze({
      managed: true,
      state: this.state,
      pid: this.child && !this.exitResult && !this.spawnError
        ? (this.usesLinuxGuardian
          ? (Number.isInteger(this.daemonPid) ? this.daemonPid : null)
          : Number.isInteger(this.child.pid) ? this.child.pid : null)
        : null,
      supervisor_pid: this.child && !this.exitResult && !this.spawnError &&
        Number.isInteger(this.child.pid) ? this.child.pid : null,
      base_url: this.baseUrl,
      version: this.version,
      models_directory: this.modelsDirectory,
      last_exit: this.exitResult ? { ...this.exitResult } : null,
    });
  }

  start() {
    if (this.state === 'running') return Promise.resolve(this.getStatus());
    if (this.startPromise) return this.startPromise;
    const operation = this.#start();
    this.startPromise = operation;
    return operation.finally(() => {
      if (this.startPromise === operation) this.startPromise = null;
    });
  }

  async #portHasListener(baseUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.requestTimeoutMs, 500));
    try {
      const response = await this.fetchImpl(baseUrl + '/api/version', { signal: controller.signal });
      try { await response.body?.cancel?.(); } catch { /* the response body is intentionally unused */ }
      return true;
    } catch (error) {
      // A timeout is ambiguous: a service may be listening but not responding.
      // Treat ambiguity as occupied instead of risking adoption of another daemon.
      return error?.name === 'AbortError' || error?.name === 'TimeoutError';
    } finally {
      clearTimeout(timer);
    }
  }

  async #childEnvironment() {
    const childEnv = { ...this.env };
    childEnv.OLLAMA_HOST = '127.0.0.1:' + this.port;
    childEnv.OLLAMA_MODELS = this.modelsDirectory;
    childEnv.OLLAMA_NUM_PARALLEL =
      this.env.HOUSE_INFERENCE_NUM_PARALLEL ||
      this.env.OLLAMA_NUM_PARALLEL ||
      '1';
    if (this.env.HOUSE_INFERENCE_CONTEXT_LENGTH !== undefined) {
      childEnv.OLLAMA_CONTEXT_LENGTH = String(this.env.HOUSE_INFERENCE_CONTEXT_LENGTH);
    }
    if (this.env.HOUSE_INFERENCE_FLASH_ATTENTION !== undefined) {
      const enabled = this.env.HOUSE_INFERENCE_FLASH_ATTENTION === true ||
        ['true', '1', 'yes', 'on'].includes(String(this.env.HOUSE_INFERENCE_FLASH_ATTENTION).trim().toLowerCase());
      childEnv.OLLAMA_FLASH_ATTENTION = String(enabled);
    }
    if (this.env.HOUSE_INFERENCE_KV_CACHE_TYPE !== undefined) {
      childEnv.OLLAMA_KV_CACHE_TYPE = String(this.env.HOUSE_INFERENCE_KV_CACHE_TYPE);
    }

    const libraryRoots = [
      resolve(this.daemonDirectory, 'build', 'lib', 'ollama'),
      resolve(this.daemonDirectory, 'lib', 'ollama'),
    ];
    const availableDirectories = new Set();
    const knownBackendDirectories = [
      'cuda_v12', 'cuda_v13', 'cuda_jetpack6',
      'rocm_v7_1', 'rocm_v7_2', 'vulkan', 'metal',
    ];
    for (const root of libraryRoots) {
      try {
        await this.accessImpl(root, constants.F_OK);
        availableDirectories.add(root);
      } catch {
        continue;
      }
      // Probe known backend folder names explicitly. The injected access
      // function also keeps this deterministic in supervisor unit tests.
      for (const name of knownBackendDirectories) {
        const directory = resolve(root, name);
        try {
          await this.accessImpl(directory, constants.F_OK);
          availableDirectories.add(directory);
        } catch {
          // This runtime build does not ship that backend.
        }
      }
      // Include newly added backend folders without needing another House
      // release just to teach the supervisor their directory name.
      try {
        const entries = await readdir(root, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.isSymbolicLink()) {
            availableDirectories.add(resolve(root, entry.name));
          }
        }
      } catch {
        // A runtime may use a flat library layout with no backend subfolders.
      }
    }
    appendLibraryEnvironment(childEnv, this.platform, [...availableDirectories]);
    return childEnv;
  }

  #captureOutput(stream, label) {
    if (!stream || typeof stream.on !== 'function') return;
    let pending = '';
    stream.on('data', chunk => {
      pending += String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) this.#writeDaemonLine(label, line);
    });
    stream.on('end', () => {
      if (pending) this.#writeDaemonLine(label, pending);
      pending = '';
    });
  }

  #writeDaemonLine(label, rawLine) {
    const line = String(rawLine).trim();
    if (!line) return;
    const stageMatch = line.match(/startup stage (?:started|completed|skipped|progress|summary).*?stage[=:]"?([a-z0-9_]+)/i);
    if (stageMatch) this.lastStartupStage = stageMatch[1];
    if (label === 'stderr') {
      this.stderrTail = (this.stderrTail + line + '\n').slice(-MAX_CAPTURED_STDERR_CHARS);
      console.warn('[House inference daemon] ' + line);
    } else {
      console.log('[House inference daemon] ' + line);
    }
  }

  #attachChild(child) {
    this.child = child;
    this.daemonPid = null;
    this.ownerPipe = null;
    this.exitResult = null;
    this.spawnError = null;
    this.childError = null;
    this.#captureOutput(child.stdout, 'stdout');
    this.#captureOutput(child.stderr, 'stderr');
    if (this.usesLinuxGuardian) {
      this.ownerPipe = child.stdio?.[3] || null;
      // Keep the write end open without flowing data. EOF is the parent-death signal.
      this.ownerPipe?.pause?.();
      const pidStream = child.stdio?.[4];
      if (pidStream) {
        let pendingPid = '';
        pidStream.setEncoding?.('utf8');
        pidStream.on('data', chunk => {
          pendingPid += String(chunk);
          const newline = pendingPid.indexOf('\n');
          if (newline < 0) return;
          const candidate = Number(pendingPid.slice(0, newline).trim());
          if (Number.isSafeInteger(candidate) && candidate > 0) this.daemonPid = candidate;
          pendingPid = '';
        });
        pidStream.on('error', error => {
          console.warn('[House inference] Could not read managed daemon PID from its guardian:', error.message);
        });
      }
    }
    this.exitPromise = new Promise(resolveExit => {
      child.once('error', error => {
        // ChildProcess emits `error` both when spawn fails and when a signal
        // cannot be delivered. Only a failed spawn (no PID was ever assigned)
        // proves that there is no child to wait for; a kill error is not proof
        // that an already-running daemon exited.
        if (!Number.isInteger(child.pid)) {
          this.spawnError = error;
          resolveExit({ error, spawn_failed: true });
          return;
        }
        this.childError = error;
        console.warn('[House inference] Child-process operation reported an error; waiting for its actual exit event:', error.message);
      });
      child.once('exit', (code, signal) => {
        this.exitResult = { code, signal };
        this.daemonPid = null;
        try { this.ownerPipe?.destroy?.(); } catch {}
        this.ownerPipe = null;
        if (this.state !== 'stopping') this.state = 'failed';
        resolveExit(this.exitResult);
      });
    });
  }

  #formatEarlyExit() {
    if (this.spawnError) {
      return new Error('Could not start the House inference daemon: ' + this.spawnError.message);
    }
    const code = this.exitResult?.code;
    const signal = this.exitResult?.signal;
    const details = this.stderrTail ? '\nDaemon stderr:\n' + this.stderrTail : '';
    return new Error(
      'The House inference daemon exited before its health endpoint became ready ' +
      '(exit code ' + String(code) + ', signal ' + String(signal) + ').' + details,
    );
  }

  async #waitUntilReady() {
    const deadline = Date.now() + this.startupTimeoutMs;
    let lastFailure = 'health endpoint did not respond';
    while (Date.now() < deadline) {
      if (this.spawnError || this.exitResult) throw this.#formatEarlyExit();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const response = await this.fetchImpl(this.baseUrl + '/api/version', {
          signal: controller.signal,
        });
        if (response.ok) {
          const payload = await response.json();
          if (payload && typeof payload.version === 'string' && payload.version.trim()) {
            this.version = payload.version.trim();
            return;
          }
          lastFailure = 'version endpoint returned an invalid payload';
        } else {
          lastFailure = 'version endpoint returned HTTP ' + response.status;
        }
      } catch (error) {
        lastFailure = error?.name === 'AbortError'
          ? 'version endpoint request timed out'
          : String(error?.message || error);
      } finally {
        clearTimeout(timer);
      }
      if (Date.now() >= deadline) break;
      await Promise.race([
        delay(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now()))),
        this.exitPromise,
      ]);
    }
    const elapsed = this.startedAt ? Date.now() - this.startedAt : this.startupTimeoutMs;
    const pid = Number.isInteger(this.child?.pid) ? this.child.pid : 'unknown';
    const stage = this.lastStartupStage || 'no startup stage reported';
    const alive = !this.exitResult && !this.spawnError;
    throw new Error(
      'The House inference daemon did not become healthy within ' +
      this.startupTimeoutMs + 'ms (' + lastFailure + '). ' +
      'Startup diagnostics: elapsed=' + elapsed + 'ms, pid=' + pid +
      ', child_alive=' + alive + ', last_stage=' + stage + '.',
    );
  }

  async #waitForExit(timeoutMs) {
    if (this.exitResult) return this.exitResult;
    if (this.spawnError) return { error: this.spawnError };
    if (!this.exitPromise) return null;
    return Promise.race([
      this.exitPromise,
      delay(timeoutMs).then(() => null),
    ]);
  }

  async #waitForManagedDaemonPid() {
    if (!this.usesLinuxGuardian) return;
    const deadline = Date.now() + 1_000;
    while (!Number.isSafeInteger(this.daemonPid) && !this.exitResult &&
        !this.spawnError && Date.now() < deadline) {
      await delay(10);
    }
    if (!Number.isSafeInteger(this.daemonPid)) {
      throw new Error('House inference guardian did not report the managed daemon PID');
    }
  }

  async #start() {
    this.state = 'starting';
    this.stderrTail = '';
    this.lastStartupStage = null;
    this.startedAt = Date.now();
    try {
      const accessMode = this.platform === 'win32' ? constants.F_OK : constants.X_OK;
      try {
        await this.accessImpl(this.binaryPath, accessMode);
      } catch (error) {
        throw new Error(
          'House bundled inference daemon executable is missing or not executable: ' + this.binaryPath,
          { cause: error },
        );
      }
      await this.mkdirImpl(this.modelsDirectory, { recursive: true });

      this.port = this.configuredPort || await this.selectPort();
      if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65_535) {
        throw new Error('House inference daemon port allocation returned an invalid port');
      }
      this.baseUrl = 'http://127.0.0.1:' + this.port;

      if (this.configuredPort && await this.#portHasListener(this.baseUrl)) {
        throw new Error(
          'House cannot start its inference daemon because port ' + this.port +
          ' already has a service. Refusing to attach to or stop a daemon House did not launch.',
        );
      }

      const env = await this.#childEnvironment();
      let child;
      if (this.platform === 'linux') {
        this.usesLinuxGuardian = true;
        child = this.spawnImpl('/bin/sh', [
          '-c',
          LINUX_DAEMON_GUARD_SCRIPT,
          'house-inference-daemon-guardian',
          this.binaryPath,
          'serve',
        ], {
          cwd: this.daemonDirectory,
          env,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          // A dedicated process group lets confirmed House shutdown terminate
          // the guardian, Ollama, and any same-group runner descendants together.
          detached: true,
        });
      } else {
        child = this.spawnImpl(this.binaryPath, ['serve'], {
          cwd: this.daemonDirectory,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: false,
        });
      }
      this.#attachChild(child);

      await this.#waitUntilReady();
      await this.#waitForManagedDaemonPid();
      this.state = 'running';
      console.log(
        '[House inference] Managed daemon ready at ' + this.baseUrl +
        ' (version ' + this.version + ', pid ' + String(
          this.usesLinuxGuardian ? this.daemonPid ?? 'pending' : child.pid ?? 'unknown',
        ) + ')',
      );
      return this.getStatus();
    } catch (error) {
      let cleanupError = null;
      try {
        await this.stop();
      } catch (stopError) {
        cleanupError = stopError;
      }
      this.state = cleanupError ? 'failed' : 'stopped';
      if (cleanupError) {
        const combined = new AggregateError(
          [error, cleanupError],
          'House inference daemon startup failed and its child process could not be confirmed stopped',
        );
        // Never attach the live supervisor: it owns the full child environment,
        // which may contain API keys and other credentials.
        combined.diagnostics = Object.freeze({
          state: this.state,
          pid: Number.isInteger(this.daemonPid) ? this.daemonPid : null,
          supervisorPid: Number.isInteger(this.child?.pid) ? this.child.pid : null,
          lastStartupStage: this.lastStartupStage,
          elapsedMs: this.startedAt ? Date.now() - this.startedAt : null,
          childAlive: Boolean(this.child && !this.exitResult && !this.spawnError),
        });
        throw combined;
      }
      throw error;
    }
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    const operation = this.#stop();
    this.stopPromise = operation;
    return operation.finally(() => {
      if (this.stopPromise === operation) this.stopPromise = null;
    });
  }

  async #stop() {
    const child = this.child;
    if (!child) {
      this.daemonPid = null;
      try { this.ownerPipe?.destroy?.(); } catch {}
      this.ownerPipe = null;
      this.usesLinuxGuardian = false;
      this.state = 'stopped';
      return this.getStatus();
    }
    this.state = 'stopping';

    if (!this.exitResult && !this.spawnError) {
      try {
        if (this.usesLinuxGuardian && Number.isInteger(child.pid)) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch (error) {
            if (error?.code !== 'ESRCH') throw error;
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
      } catch { /* wait for the owned child and escalate below if needed */ }
      let outcome = await this.#waitForExit(this.shutdownTimeoutMs);
      let forceSignalError = null;
      if (!outcome) {
        console.warn('[House inference] Managed inference daemon did not exit after SIGTERM; terminating its owned process group.');
        try {
          let delivered;
          if (this.usesLinuxGuardian && Number.isInteger(child.pid)) {
            try {
              process.kill(-child.pid, 'SIGKILL');
              delivered = true;
            } catch (error) {
              if (error?.code !== 'ESRCH') throw error;
              delivered = child.kill('SIGKILL');
            }
          } else {
            delivered = child.kill('SIGKILL');
          }
          if (delivered === false) {
            forceSignalError = new Error('Owned process or process group did not accept SIGKILL');
          }
        } catch (error) {
          forceSignalError = error;
        }
        outcome = await this.#waitForExit(this.forceShutdownTimeoutMs);
      }
      if (!outcome) {
        this.state = 'failed';
        const daemonPid = Number.isInteger(this.daemonPid) ? String(this.daemonPid) : 'unknown';
        const supervisorPid = Number.isInteger(child.pid) ? String(child.pid) : 'unknown';
        const diagnostic = this.childError?.message || forceSignalError?.message;
        const detail = diagnostic ? ' Last child-process error: ' + diagnostic : '';
        throw new Error(
          'House could not confirm that its managed inference daemon stopped (daemon PID ' + daemonPid +
          ', supervisor PID ' + supervisorPid + ').' +
          detail +
          ' The process handle is retained; retry House shutdown rather than starting another daemon.',
          { cause: this.childError || forceSignalError || undefined },
        );
      }
    }

    this.child = null;
    this.daemonPid = null;
    try { this.ownerPipe?.destroy?.(); } catch {}
    this.ownerPipe = null;
    this.usesLinuxGuardian = false;
    this.exitPromise = null;
    this.state = 'stopped';
    console.log('[House inference] Managed daemon stopped.');
    return this.getStatus();
  }
}
