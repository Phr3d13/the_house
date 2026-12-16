/**
 * House Core Server
 * REST API server for resident identity and persistence
 */

import { createServer } from 'http';
import { createReadStream } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { watch } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { lstat, readFile, readdir } from 'fs/promises';
import { Readable } from 'node:stream';
import { loadHouseConfiguration } from './config/environment.js';
import { OllamaModelDiscovery } from './providers/ollama-model-discovery.js';
import { ManagedModelPullManager } from './inference/managed-model-pull-manager.js';
import { OllamaDbCatalog } from './providers/ollamadb-catalog.js';
import { DatabaseStorage } from './storage/index.js';
import { HouseAPI } from './api/v1.js';
import { HouseEventBus } from './events/house-event-bus.js';
import { attachHouseEventStream } from './events/sse-stream.js';
import { createDefaultRuntimeAdapter } from './runtime/default-adapter.js';
import { assertRuntimeAdapter } from './runtime/contract.js';
import { getRuntimeAssociation, setRuntimeAssociation, restoreRuntimeResident } from './runtime/association.js';
import { ToolRegistry } from './tool/registry.js';
import { ToolExecutor } from './tool/executor.js';
import { ToolApprovalManager } from './tool/tool-approval-manager.js';
import { createDiagnosticTools } from './tool/diagnostics.js';
import { HostHealthMonitor } from './health/host-health-monitor.js';
import { ResourceGovernor } from './health/resource-governor.js';
import { MaintenanceRunbooks } from './maintenance/runbooks.js';
import { createWorkspaceTools } from './tool/workspace.js';
import { ResidentSpaces } from './spaces/resident-spaces.js';
import { ScheduleRegistry } from './action/registry.js';
import { ActionScheduler } from './action/scheduler.js';
import { AutonomyScheduler } from './agency/autonomy-scheduler.js';
import { DreamingCoordinator } from './agency/dreaming-coordinator.js';
import { InferenceScheduler } from './inference/inference-scheduler.js';
import { resolveResidentModelSelection } from './inference/resident-model-selection.js';
import { HouseTurnCoordinator } from './turn/turn-coordinator.js';
import { HumanInteractionRegistry } from './turn/human-interaction-registry.js';
import { ownerApiAuthentication } from './security/owner-api-key.js';
import { OwnerSessionStore } from './security/owner-session-store.js';
import { UserSessionStore } from './security/user-session-store.js';
import { createUserApiKey } from './security/user-api-key.js';
import { createOwnerPrincipal, createUserPrincipal, authorize } from './security/authorization.js';
import { isAllowedRequestOrigin } from './security/request-origin.js';
import { LoginRateLimiter } from './security/login-rate-limiter.js';
import { ModelSpaceRegistry } from './model-space/registry.js';
import { ModelSpaceWorkerSession } from './model-space/worker-session.js';
import { getModelSpaceRuntimeBackendPreferences, selectModelSpaceRuntimeBackend } from './model-space/runtime-selection.js';
import { validateRuntimeCatalog } from './model-space/runtime-catalog.js';
import { parseRequestTarget } from './http/request-url.js';
import { houseDebug } from './diagnostics/debug-logger.js';
import { TerminalHud } from './terminal/hud.js';
import { HouseFileLogger, shouldEnableHouseFileLogging } from './diagnostics/file-logger.js';

function isLoopbackBindHost(host) {
  const value = typeof host === 'string' ? host.toLowerCase().replace(/^\[|\]$/g, '') : '';
  if (value === 'localhost') return true;
  if (isIP(value) === 4) return Number(value.split('.')[0]) === 127;
  return isIP(value) === 6 && value === '::1';
}

// Resolve source assets relative to this module, independently of the
// installation's writable data directory.
const SERVER_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));

// Fingerprint the exact browser-facing source served by this process. The
// endpoint recomputes it so an updated source tree is detected without relying
// on a manually maintained build number.
async function getUiClientVersion() {
  const files = [
    resolve(SERVER_SOURCE_DIR, '..', 'index.html'),
    resolve(SERVER_SOURCE_DIR, 'ui/client.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/active-workspace.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/model-catalog.js'),
    resolve(SERVER_SOURCE_DIR, 'model-catalog-search.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/work-recovery-counts.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/host-resource-status.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/human-interaction-lease.js'),
  ];
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update(await readFile(file));
  }
  return hash.digest('hex');
}

function normalizeWorkerBearer(headers) {
  const authorization = typeof headers?.authorization === 'string' ? headers.authorization : '';
  return /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(authorization)?.[1] || '';
}

function workerNodeIdFromPath(pathname, suffix) {
  const marker = '/api/v1/model-space/nodes/';
  const prefix = pathname.indexOf(marker);
  if (prefix !== 0) return null;
  const remainder = pathname.slice(marker.length);
  const suffixMarker = '/' + suffix;
  if (!remainder.endsWith(suffixMarker)) return null;
  const encodedId = remainder.slice(0, -suffixMarker.length);
  if (!encodedId || encodedId.includes('/')) return null;
  try { return decodeURIComponent(encodedId); } catch { return null; }
}

function houseRuntimePlatform() {
  return process.platform === 'win32' ? 'windows' : process.platform;
}

function houseRuntimeArchitecture() {
  if (process.arch === 'x64') return 'amd64';
  if (process.arch === 'arm64') return 'arm64';
  if (process.arch === 'ia32') return '386';
  return process.arch;
}

function runtimeBackendFromDirectoryName(name) {
  const value = String(name || '').toLowerCase();
  if (/^cuda(?:_|$)/.test(value)) return 'cuda';
  if (/^rocm(?:_|$)/.test(value)) return 'rocm';
  if (/^vulkan(?:_|$)/.test(value)) return 'vulkan';
  if (/^metal(?:_|$)/.test(value)) return 'metal';
  if (/^cpu(?:_|$)/.test(value)) return 'cpu';
  return null;
}

async function detectRuntimeBundleBackends(root) {
  const backends = new Set();
  const rootBackend = runtimeBackendFromDirectoryName(basename(root));
  if (rootBackend) backends.add(rootBackend);
  const visited = new Set();
  const inspect = async (directory, depth) => {
    if (depth > 2 || visited.has(directory)) return;
    visited.add(directory);
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const backend = runtimeBackendFromDirectoryName(entry.name);
      if (backend) backends.add(backend);
      if (depth < 2) await inspect(resolve(directory, entry.name), depth + 1);
    }
  };
  await inspect(root, 0);
  await inspect(resolve(root, 'build', 'lib', 'ollama'), 0);
  await inspect(resolve(root, 'lib', 'ollama'), 0);
  if (backends.size === 0) backends.add('cpu');
  return backends;
}

function watchUiAssets(onChange) {
  const directories = [
    resolve(SERVER_SOURCE_DIR, '..'),
    SERVER_SOURCE_DIR,
    resolve(SERVER_SOURCE_DIR, 'ui'),
  ];
  let lastVersion = null;
  let debounce = null;
  let closed = false;
  const watchers = directories.map(directory => watch(directory, { persistent: false }, () => {
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
      if (closed) return;
      try {
        const nextVersion = await getUiClientVersion();
        if (lastVersion && nextVersion !== lastVersion) onChange(nextVersion);
        lastVersion = nextVersion;
      } catch (error) {
        console.warn('[House UI updates] Could not refresh asset fingerprint:', error.message);
      }
    }, 180);
    debounce.unref?.();
  }));
  void getUiClientVersion().then(version => { lastVersion = version; }).catch(error => {
    console.warn('[House UI updates] Initial asset fingerprint unavailable:', error.message);
  });
  return () => {
    closed = true;
    clearTimeout(debounce);
    for (const watcher of watchers) watcher.close();
  };
}

// Load ~/.config/the-house/server.env before the exported singleton or any
// subsequently constructed server reads process.env.
const houseConfiguration = loadHouseConfiguration();
const houseFileLogger = new HouseFileLogger({ directoryPath: houseConfiguration.directoryPath });
// Apply HOUSE_DEBUG after server.env has been loaded.
houseDebug.configure(process.env.HOUSE_DEBUG);

export class HouseServer {
  /**
   * @param {Object} options - Server options
   * @param {number} options.port - Port to listen on
   * @param {string} options.dataDir - Data directory for database
   * @param {string} options.databasePath - Full path to database file (overrides dataDir)
   * @param {Object} options.runtime - Runtime integration options
   * @param {string} options.runtime.model - Model to use for House-native runtime agents
   * @param {number} options.maxConcurrentInference - Maximum whole resident turns admitted at once (default: 1)
   * @param {string} options.workspaceRoot - Resident workspace root for bounded inspection and owner-approved file changes (default: HOUSE_WORKSPACE_ROOT or the House repository root)
   */
  constructor(options = {}) {
    if (options.debugCategories !== undefined) houseDebug.setCategories(options.debugCategories);
    else if (options.debug !== undefined) houseDebug.configure(options.debug);
    houseDebug.log('server', 'constructed', { port: options.port ?? 8000, runtime_profile: options.runtimeProfile ?? 'house-text' });
    this.fileLogger = options.fileLogger || houseFileLogger;
    this.fileLoggingEnabled = options.fileLoggingEnabled === undefined
      ? shouldEnableHouseFileLogging()
      : options.fileLoggingEnabled === true;
    this.port = options.port ?? Number(process.env.HOUSE_PORT || 8000);
    this.host = options.host || process.env.HOUSE_HOST || '127.0.0.1';
    this.tlsKeyFile = options.tlsKeyFile || process.env.HOUSE_TLS_KEY_FILE || null;
    this.tlsCertFile = options.tlsCertFile || process.env.HOUSE_TLS_CERT_FILE || null;
    // Explicit constructor options let isolated tests and embedded callers
    // opt out of environment-level TLS without mutating process.env.
    this.tlsEnabled = options.tlsEnabled ?? (process.env.HOUSE_TLS_ENABLED === 'true');
    if (this.tlsEnabled && (!this.tlsKeyFile || !this.tlsCertFile)) {
      throw new Error('HTTPS requires both HOUSE_TLS_KEY_FILE and HOUSE_TLS_CERT_FILE.');
    }
    this.allowInsecureRemote = options.allowInsecureRemote ??
      process.env.HOUSE_ALLOW_INSECURE_REMOTE === 'true';
    if (!isLoopbackBindHost(this.host) && !this.tlsEnabled && !this.allowInsecureRemote) {
      throw new Error(
        'House refuses a non-loopback HTTP bind by default because owner credentials and session traffic would be unencrypted. ' +
        'Configure HOUSE_TLS_KEY_FILE and HOUSE_TLS_CERT_FILE, bind behind a trusted HTTPS reverse proxy, or explicitly set HOUSE_ALLOW_INSECURE_REMOTE=true only on a trusted network.'
      );
    }
    if (!isLoopbackBindHost(this.host)) {
      console.warn(this.tlsEnabled
        ? '[House security] HTTPS listener enabled on a non-loopback interface.'
        : '[House security] Non-loopback HTTP binding explicitly enabled without TLS; protect this interface with a trusted network boundary.');
    }
    this.secureCookies = options.secureCookies ?? process.env.HOUSE_COOKIE_SECURE === 'true';
    this.ownerApiKey = options.ownerApiKey ?? process.env.HOUSE_OWNER_API_KEY ?? null;
    this.ownerSessions = new OwnerSessionStore();
    this.userSessions = new UserSessionStore();
    this.loginRateLimiter = new LoginRateLimiter();
    this.modelSpaceEnrollmentRateLimiter = new LoginRateLimiter({ maxFailures: 8 });
    this.dataDir = options.dataDir || './data';
    // Use explicit databasePath if provided, otherwise construct from dataDir
    const databasePath = options.databasePath || resolve(this.dataDir, 'house.db');
    this.storage = new DatabaseStorage(databasePath);
    this.modelSpaceRegistry = new ModelSpaceRegistry({ storage: this.storage });
    this.residentSpaces = new ResidentSpaces({ dataDir: this.dataDir });
    this.eventBus = options.eventBus || new HouseEventBus({ storage: this.storage });
    this.eventStreams = new Set();
    this.uiAssetWatcher = null;
    this.modelSpaceRuntimeManifest = new Map();
    this.modelSpaceRuntimeRoot = options.modelSpaceRuntimeRoot ||
      process.env.HOUSE_MODEL_SPACE_RUNTIME_ROOT ||
      resolve(this.dataDir, 'model-space', 'runtimes');
    this.humanInteractionRegistry = new HumanInteractionRegistry();
    this.api = new HouseAPI(this.storage, {
      runtime: null,
      eventBus: this.eventBus,
      humanInteractionRegistry: this.humanInteractionRegistry,
      operationalSettings: houseConfiguration.settingsStore,
      secretSettings: houseConfiguration.secretStore,
    }); // Runtime will be set in initialize()
    this.server = null;
    this.listenerClosePromise = null;
    this.isInitialized = false;
    this.isRunning = false;
    this.activeRequests = 0;
    this.shuttingDown = false;
    this.shutdownIncomplete = false;
    this.signalHandlers = null;
    this.startPromise = null;
    this.shutdownRequested = false;
    this.shutdownSignalCount = 0;
    this.forceExitImpl = options.forceExitImpl || (code => process.exit(code));
    this.exitImpl = options.exitImpl || (code => process.exit(code));
    this.shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 30_000;

    // Runtime integration (House-native runtime)
    this.runtimeAdapter = options.runtimeAdapter || null;
    // A supplied adapter is not considered an owned runtime until its
    // House contract has been validated during initialize().
    this.runtime = null;
    this.orphanedInferenceSupervisor = null;
    this.runtimeFactory = options.runtimeFactory || createDefaultRuntimeAdapter;
    this.runtimeProfile = options.runtimeProfile ?? 'house-text';
    // An explicit native-model override wins; otherwise the persisted House default model is authoritative.
    // Leave this null so createDefaultRuntimeAdapter can fall back to runtimeModel.
    this.nativeModel = options.nativeModel ?? process.env.HOUSE_NATIVE_MODEL ?? null;
    this.runtimeModel = options.runtime?.model || 'ollama/qwen3:0.6b';
    // Whole-turn inference admission limit; default remains conservative until
    // resource measurements justify allowing multiple resident turns at once.
    this.maxConcurrentInference = options.maxConcurrentInference ?? Number(process.env.HOUSE_MAX_CONCURRENT_INFERENCE ?? 1);
    this.inferenceIdleTimeoutMs = options.inferenceIdleTimeoutMs ?? Number(process.env.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000);
    this.inferenceScheduler = new InferenceScheduler({ maxConcurrent: this.maxConcurrentInference });
    this.turnCoordinator = new HouseTurnCoordinator({ inferenceScheduler: this.inferenceScheduler });
    this.api.turnCoordinator = this.turnCoordinator;
    this.api.inferenceScheduler = this.inferenceScheduler;
    this.api.onOperationalSettingsUpdated = (settings, updates = {}) => {
      this.maxConcurrentInference = settings.max_concurrent_inference;
      this.inferenceIdleTimeoutMs = settings.inference_idle_timeout_ms;
      try {
        const wasHudActive = this.terminalHud?.active === true;
        this.terminalHud?.updateSettings?.(settings);
        if (!wasHudActive && updates.terminal_hud_enabled === true) this.terminalHud?.start?.();
      } catch (error) {
        try { this.terminalHud?.stop?.(); } catch {}
        console.warn('[House terminal HUD] Could not apply updated settings:', error?.message || error);
      }
    };
    this.ollamaDiscoveryOptions = options.ollama || {};
    this.ollamaDiscoveryInjected = Boolean(options.ollamaDiscovery);
    this.ollamaDiscovery = options.ollamaDiscovery || new OllamaModelDiscovery(this.ollamaDiscoveryOptions);
    this.managedInferenceFetch = options.managedInferenceFetch || globalThis.fetch;
    this.managedModelPullManager = options.managedModelPullManager || new ManagedModelPullManager({
      persistencePath: resolve(this.dataDir, 'inference', 'managed-model-pulls.json'),
      fetchImpl: (...args) => this.managedInferenceFetch(...args),
      getEndpoint: () => this.#getManagedInferenceEndpoint(),
      onError: error => console.warn('[House model manager] Could not persist pull state:', error.message),
      progressStallTimeoutMs: Number(process.env.HOUSE_MODEL_PULL_STALL_TIMEOUT_MS || 180_000),
      onEvent: event => {
        const job = event?.job || {};
        const progress = job.progress || {};
        const total = Number(progress.total);
        const completed = Number(progress.completed);
        const percent = Number.isFinite(total) && total > 0 && Number.isFinite(completed)
          ? ` (${(completed / total * 100).toFixed(1)}%)`
          : '';
        const status = String(progress.status || job.status || event?.type || 'unknown');
        const messages = {
          started: `Starting Ollama pull for ${job.model || 'unknown model'}.`,
          progress: `Ollama pull ${job.model || 'unknown model'}: ${status}${percent}.`,
          succeeded: `Ollama pull completed for ${job.model || 'unknown model'}.`,
          cancelled: `Ollama pull cancelled for ${job.model || 'unknown model'}.`,
          failed: `Ollama pull failed for ${job.model || 'unknown model'}: ${job.error || 'No error details reported.'}`,
        };
        const message = '[House model manager] ' + (messages[event?.type] || `Ollama pull event: ${status}.`);
        const level = event?.type === 'failed' ? 'error' : event?.type === 'cancelled' ? 'warn' : 'info';
        if (this.terminalHud?.active) {
          this.terminalHud.addLog('server', message, level);
        } else {
          const output = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
          output(message);
        }
      },
    });
    this.ollamaDbCatalog = options.ollamaDbCatalog || new OllamaDbCatalog({
      apiKeyProvider: () => this.api.secretSettings?.getOllamaDbApiKey?.() || '',
      cachePath: options.ollamaDbCatalogCachePath || resolve(this.dataDir, 'cache', 'ollamadb-catalog.json'),
      fetchImpl: options.ollamaDbFetch || globalThis.fetch,
    });
    this.ollamaDbCatalogAutoRefresh = options.ollamaDbCatalogAutoRefresh !== false;
    
    // Tool and action system integration
    // Every HouseServer owns its registries and executors. Module singletons
    // allowed separate server instances (and isolated tests) to share mutable
    // state and even overwrite each other's storage references.
    this.toolRegistry = new ToolRegistry();
    this.toolApprovalManager = new ToolApprovalManager({ storage: this.storage });
    this.diagnostics = createDiagnosticTools({
      dataDir: this.dataDir,
      ollamaBaseUrl: process.env.HOUSE_OLLAMA_BASE_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      getOllamaBaseUrl: () => this.runtime?.inferenceBaseUrl || process.env.HOUSE_OLLAMA_BASE_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      getRuntimeStatus: () => this.runtime?.getStats?.() || { initialized: false },
      getResidencyStatus: () => this.runtime?.broker?.getResidencyStatus?.() || { available: false },
      modelStoreTriageDirectory: options.modelStoreTriageDirectory || process.env.HOUSE_MODEL_STORE_TRIAGE_DIRECTORY || null,
      modelPullHistoryPath: resolve(this.dataDir, 'inference', 'managed-model-pulls.json'),
      houseLogDirectory: resolve(houseConfiguration.directoryPath, 'logs'),
    });
    this.toolExecutor = new ToolExecutor({
      spaces: this.residentSpaces,
      toolRegistry: this.toolRegistry,
      approvalManager: this.toolApprovalManager,
      diagnostics: this.diagnostics,
      workspace: createWorkspaceTools({
        rootDir: options.workspaceRoot || process.env.HOUSE_WORKSPACE_ROOT || resolve(SERVER_SOURCE_DIR, '..'),
      }),
      providerRecoveryInspector: (residentId, sourceTurnId) => this.api.getResidentRuntimeRecovery(
        residentId, { source_turn_id: sourceTurnId },
      ),
      providerRecoveryResolver: (residentId, input) => {
        const { source_turn_id: sourceTurnId, ...review } = input;
        return this.api.reconcileResidentRuntimeRecovery(
          residentId, review, { sourceTurnId },
        );
      },
    });
    this.api.toolExecutor = this.toolExecutor;
    this.scheduleRegistry = new ScheduleRegistry();
    this.actionScheduler = new ActionScheduler({
      toolExecutor: this.toolExecutor,
      scheduleRegistry: this.scheduleRegistry,
    });
    // Autonomy is a separate House-owned wake loop. All residents remain
    // opted out until the owner explicitly enables it per resident.
    this.dreamingCoordinator = null;
    this.autonomyScheduler = new AutonomyScheduler({
      storage: this.storage,
      api: this.api,
      turnCoordinator: this.turnCoordinator,
      humanInteractionRegistry: this.humanInteractionRegistry,
      eventBus: this.eventBus,
    });
    this.api.autonomyScheduler = this.autonomyScheduler;
    this.api.workStack = this.autonomyScheduler.workStack;
    this.toolExecutor.workStack = this.autonomyScheduler.workStack;

    // Host health observation is read-only. It runs once before autonomous
    // work admission, then periodically while House is active.
    this.hostHealthMonitor = options.hostHealthMonitor || new HostHealthMonitor({
      diagnostics: this.diagnostics,
      storage: this.storage,
      getRuntime: () => this.runtime,
      getInferenceScheduler: () => this.inferenceScheduler,
      getTurnCoordinator: () => this.turnCoordinator,
      getAutonomyScheduler: () => this.autonomyScheduler,
      getActionScheduler: () => this.actionScheduler,
      onAssessment: async () => {
        const decision = this.resourceGovernor?.getDecision?.();
        try {
          await this.runtime?.broker?.applyResourceDecision?.(decision);
        } catch (error) {
          console.warn('[House residency] Resource reconciliation failed:', error?.message || error);
        }
      },
      intervalMs: options.hostHealthIntervalMs ??
        Number(process.env.HOUSE_HOST_HEALTH_INTERVAL_MS ?? 60_000),
      integrityCheckIntervalMs: options.hostHealthIntegrityCheckIntervalMs ??
        Number(process.env.HOUSE_HOST_HEALTH_INTEGRITY_INTERVAL_MS ?? 15 * 60_000),
    });
    // Resource policy consumes the health snapshot and gates only new optional
    // work. Active turns, incoming events, and durable work records are untouched.
    this.resourceGovernor = options.resourceGovernor || new ResourceGovernor({
      healthMonitor: this.hostHealthMonitor,
      maxReportAgeMs: options.resourceHealthMaxAgeMs,
    });
    this.autonomyScheduler.setResourceGovernor(this.resourceGovernor);

    // Fixed House-owned maintenance procedures have no resident-supplied
    // paths or commands. The first bounded pass occurs after initial health
    // observation and before autonomous work is admitted.
    this.maintenanceRunbooks = options.maintenanceRunbooks || new MaintenanceRunbooks({
      spaces: this.residentSpaces,
      eventBus: this.eventBus,
      intervalMs: options.maintenanceIntervalMs ??
        Number(process.env.HOUSE_MAINTENANCE_INTERVAL_MS ?? 30 * 60_000),
    });
    // The HUD is a read-only view over existing diagnostics and runtime state.
    // It never starts, stops, or otherwise owns either House or inference.
    this.terminalHud = options.terminalHud || new TerminalHud({
      // The HUD runs stdin in raw mode, so it receives Ctrl+C as ETX rather
      // than a kernel SIGINT. Route that keypress to the exact same House
      // shutdown handler used by real process signals.
      onInterrupt: () => {
        const handler = this.signalHandlers?.SIGINT;
        if (typeof handler === 'function') handler();
        else process.emit('SIGINT');
      },
      onLog: record => {
        if (this.fileLoggingEnabled) this.fileLogger.write(record.channel, record.message, record.level);
      },
      getMetrics: () => this.diagnostics?.systemResources?.() || Promise.resolve({}),
      getStatus: () => {
        const report = this.hostHealthMonitor?.getLatest?.();
        // House's persisted turn lifecycle is authoritative. The runtime may
        // finish its adapter call a moment before House commits the assistant
        // message and emits turn.completed; do not show the idle default in
        // that finalization window just because runtime.activeTurns cleared.
        let activeIds = [];
        try {
          if (typeof this.storage.listAllActiveConversationTurns === 'function') {
            activeIds = [...new Set(this.storage.listAllActiveConversationTurns()
              .map(turn => turn.resident_id)
              .filter(id => typeof id === 'string' && id.trim()))];
          } else if (this.runtime?.activeTurns instanceof Map) {
            activeIds = [...this.runtime.activeTurns.keys()];
          }
        } catch {
          activeIds = this.runtime?.activeTurns instanceof Map
            ? [...this.runtime.activeTurns.keys()] : [];
        }
        const activeResidents = activeIds
          .map(id => this.storage.getResident(id))
          .filter(Boolean);
        const residentNames = activeResidents
          .map(resident => resident.name)
          .filter(name => typeof name === 'string' && name.trim());
        const assignedModels = [...new Set(activeResidents
          .map(resident => resolveResidentModelSelection(resident, this.runtime?.model))
          .filter(model => typeof model === 'string' && model.trim()))];
        const defaultModel = resolveResidentModelSelection(null, this.runtime?.model) ||
          this.runtimeModel || 'unknown';
        // The broker's active list is the actual provider inference model,
        // which may be a temporary vision/model-fluidity specialist. The
        // resident assignment is distinct and remains useful between
        // inference invocations while a House turn is still processing.
        let activeInferenceModels = [];
        try {
          const residency = this.runtime?.broker?.getResidencyStatus?.();
          activeInferenceModels = [...new Set((residency?.active || [])
            .map(item => item?.model)
            .filter(model => typeof model === 'string' && model.trim()))];
        } catch { /* HUD status must remain available if telemetry is unavailable. */ }
        const modelStatus = activeInferenceModels.length
          ? `active: ${activeInferenceModels.join(', ')}`
          : activeIds.length
            ? `assigned: ${assignedModels.join(', ') || defaultModel}`
            : `idle · House default: ${defaultModel}`;
        const daemonState = this.runtime?.inferenceDaemonSupervisor?.getStatus?.()?.state;
        return {
          health: report?.checks?.house?.status || report?.status || 'unknown',
          inference: daemonState || (this.runtime?.isInitialized ? 'ready' : 'offline'),
          resident: residentNames.join(', ') || 'idle',
          model: modelStatus,
          runtime: this.runtimeProfile,
          uptime_seconds: process.uptime(),
        };
      },
    });
    this.terminalHud.updateSettings?.(houseConfiguration.settingsStore.get());
    this.terminalHudLogsReplayed = false;
    this.startLogCaptureSince = null;
  }

  /**
   * Initialize the server
   */
  async initialize() {
    houseDebug.log('server', 'initialize_started', { data_dir: this.dataDir, runtime_profile: this.runtimeProfile });
    if (this.isInitialized) {
      console.log('Server is already initialized');
      return;
    }
    
    await this.storage.initialize();
    // Load the persistent catalog cache synchronously, but let any upstream
    // refresh continue in the background. A catalog outage never blocks House.
    if (this.ollamaDbCatalogAutoRefresh) {
      try {
        await this.ollamaDbCatalog?.initialize?.();
      } catch (error) {
        console.warn('[House model catalog] Cache initialization failed:', error?.message || error);
      }
    }
    try {
      // The House owns global inference admission. A stopped HouseServer gets
      // a fresh scheduler; adapters may consume it but must not close it.
      if (this.inferenceScheduler.closed) {
        this.inferenceScheduler = new InferenceScheduler({ maxConcurrent: this.maxConcurrentInference });
      }
      // A graceful stop closes House turn admission. Recreate the coordinator
      // on a later start so the same HouseServer instance remains restartable.
      if (this.turnCoordinator.closed) {
        this.turnCoordinator = new HouseTurnCoordinator({
          inferenceScheduler: this.inferenceScheduler,
        });
      } else {
        this.turnCoordinator.inferenceScheduler = this.inferenceScheduler;
      }
      this.api.turnCoordinator = this.turnCoordinator;
      this.api.inferenceScheduler = this.inferenceScheduler;
      this.autonomyScheduler.turnCoordinator = this.turnCoordinator;
      this.toolExecutor.setStorage(this.storage);
      this.runtimeModel = this.storage.getHouseSettings().default_model || this.runtimeModel;
      console.log(`House Core server initialized with data directory: ${this.dataDir}`);
      houseDebug.log('server', 'storage_initialized', { data_dir: this.dataDir });

      // Set server instance reference for runtime access.
      this.storage.setServerInstance(this);

      // Initialize the replaceable runtime integration (only once).
      const runtime = this.runtime || this.runtimeAdapter || await this.runtimeFactory({
        model: this.runtimeModel,
        nativeModel: this.nativeModel,
        runtimeProfile: this.runtimeProfile,
        storage: this.storage,
        dataDir: this.dataDir,
        toolExecutor: this.toolExecutor,
        maxConcurrentInference: this.maxConcurrentInference,
        inferenceIdleTimeoutMs: this.inferenceIdleTimeoutMs,
        inferenceScheduler: this.inferenceScheduler,
        modelSpaceRegistry: this.modelSpaceRegistry,
      });
      // Validate before claiming ownership. An invalid adapter has never
      // been initialized and cannot own runtime resources that need stopping.
      assertRuntimeAdapter(runtime);
      if (typeof runtime.setInferenceScheduler === 'function') {
        runtime.setInferenceScheduler(this.inferenceScheduler);
      }
      this.runtime = runtime;
      await this.runtime.initialize();
      assertRuntimeAdapter(this.runtime, { initialized: true });
      if (!this.ollamaDiscoveryInjected && this.runtime.inferenceBaseUrl) {
        this.ollamaDiscovery = new OllamaModelDiscovery({
          ...this.ollamaDiscoveryOptions,
          baseUrl: this.runtime.inferenceBaseUrl,
        });
      }
      houseDebug.log('server', 'runtime_initialized', { runtime_profile: this.runtimeProfile, runtime_type: this.runtime.constructor?.name || 'unknown' });

      // Only reconcile durable pending/running turns after this House has
      // successfully established its runtime. A stale House-owned House-native runtime
      // process makes runtime initialization fail closed; in that case the
      // previous turn records must remain untouched and visibly unresolved.
      const interruptedTurns = this.storage.recoverInterruptedConversationTurns();
      if (interruptedTurns > 0) {
        console.warn(`Marked ${interruptedTurns} unfinished conversation turn(s) as interrupted after runtime recovery`);
      }
      // Re-evaluate persisted resident-wide holds against the current
      // side-effect classification. This also clears stale holds created by
      // older versions that counted read-only calls or unexecuted approvals.
      await this.api.refreshResidentOutcomeHolds();

      // Pass runtime to API for attach/detach operations.
      this.api.runtime = this.runtime;
      this.toolExecutor.setResidencyBroker?.(this.runtime?.broker || null);

      // The native runtime exposes House's shared inference broker and selected
      // model. Keep reflection provider-independent at the coordinator boundary;
      // legacy adapters without this broker do not expose resident dreaming.
      this.dreamingCoordinator = this.runtime?.broker && this.runtime?.model
        ? new DreamingCoordinator({
            storage: this.storage,
            broker: this.runtime.broker,
            model: this.runtime.model,
            workStack: this.autonomyScheduler.workStack,
          })
        : null;
      this.autonomyScheduler.setDreamingCoordinator(this.dreamingCoordinator);
      const residencyBroker = this.runtime?.broker &&
        typeof this.runtime.broker.setResidentAwake === 'function' &&
        typeof this.runtime.broker.setResidentAsleep === 'function'
        ? this.runtime.broker : null;
      residencyBroker?.setResourceGovernor?.(this.resourceGovernor);
      this.autonomyScheduler.setResidencyBroker(residencyBroker, residentId => {
        const resident = this.storage.getResident(residentId);
        // Resident capability execution treats state.configuration.model as
        // the authoritative assignment. Resolve residency from that same
        // source before falling back to legacy/top-level runtime settings.
        return resolveResidentModelSelection(resident, this.runtime?.model);
      });
      this.toolExecutor.setDreamingCoordinator(this.dreamingCoordinator);
      if (!this.dreamingCoordinator) {
        console.warn(`[House dreaming] Dreaming unavailable for runtime adapter: ${this.runtime?.adapterId || 'unknown'}`);
      }

      // Resume residents with existing runtime_info (restart scenario).
      await this.#resumeResidents();

      // Initialize tool and action registries.
      await this.toolRegistry.initialize(this.dataDir);
      await this.scheduleRegistry.initialize(this.dataDir);

      this.isInitialized = true;
    } catch (error) {
      // Initialization owns the database lease from storage.initialize().
      // Release every resource acquired during this attempt before surfacing
      // the error, so a failed startup cannot strand a live database lease.
      this.api.runtime = null;
      this.storage.setServerInstance(null);
      let runtimeStopped = !this.runtime && !error?.houseInferenceSupervisor;
      if (!this.runtime && error?.houseInferenceSupervisor) {
        this.orphanedInferenceSupervisor = error.houseInferenceSupervisor;
        try {
          await this.orphanedInferenceSupervisor.stop();
          this.orphanedInferenceSupervisor = null;
          runtimeStopped = true;
        } catch (stopError) {
          console.error('[House server] Inference daemon cleanup after startup failure failed:', stopError);
        }
      }
      if (this.runtime && typeof this.runtime.stop === 'function') {
        try {
          await this.runtime.stop();
          runtimeStopped = true;
        } catch (stopError) {
          console.error('[House server] Runtime cleanup after initialization failure failed:', stopError);
        }
      }
      if (runtimeStopped) {
        this.inferenceScheduler.close(new Error('House initialization failed'));
        this.runtime = null;
        try {
          await this.storage.close();
        } catch (closeError) {
          console.error('[House server] Storage cleanup after initialization failure failed:', closeError);
        }
      } else {
        // Keep the database lease and storage connection alive when runtime
        // cleanup is ambiguous. Closing storage here could let another House
        // instance claim the installation while its House-native runtime process is active.
        console.error('[House server] Storage lease retained because runtime cleanup could not be confirmed');
      }
      throw error;
    }
  }
  
  /**
   * Resume residents that have existing runtime_info (restart scenario)
   */
  async #resumeResidents() {
    console.log('Checking for residents to resume...');
    
    // Get all residents
    const residents = this.storage.listResidents({ perPage: 1000 });
    
    for (const resident of residents.data || residents) {
      // Deactivated residents retain their House records but must not have
      // runtime sessions resumed automatically.
      if (resident.status && resident.status !== 'active') continue;

      const adapterId = this.runtime.adapterId;
      const association = getRuntimeAssociation(resident.runtime_info, adapterId);
      if (association) {
        try {
          console.log(`Resuming resident ${resident.id} through ${adapterId}`);
          
          // Runtime session data is House-native and remains opaque at this boundary.
          const resumed = await restoreRuntimeResident(this.runtime, resident.id, association);
          const nextAssociation = {
            runtime_id: this.runtime.runtimeId || association.runtime_id,
            data: association.data,
          };
          // Persist any updated House-native session association returned by restore.
          if (resumed?.association && typeof resumed.association === 'object') {
            nextAssociation.data = resumed.association;
          }
          this.storage.updateResident(resident.id, {
            runtime_info: setRuntimeAssociation(resident.runtime_info, adapterId, nextAssociation),
          });
          console.log(`  Resumed resident ${resident.id} through ${adapterId}`);
        } catch (error) {
          console.error(`Failed to resume resident ${resident.id}:`, error.message);
        }
      }
    }
    
    console.log('Resident resume check complete');
  }

  /**
   * Start the server
   */
  #installSignalHandlers() {
    if (this.signalHandlers) return;
    this.shutdownSignalCount = 0;
    const handleSignal = async signal => {
      this.shutdownSignalCount += 1;
      console.log(`[House server] Received ${signal} at ${new Date().toISOString()}`);

      // A repeated interrupt is an explicit request to stop waiting. Graceful
      // shutdown keeps the database open when an owned process cannot be
      // confirmed stopped; the owner still needs a reliable way to exit.
      if (this.shutdownSignalCount > 1) {
        const exitCode = signal === 'SIGTERM' ? 143 : 130;
        const daemonStatus =
          this.runtime?.inferenceDaemonSupervisor?.getStatus?.() ||
          this.orphanedInferenceSupervisor?.getStatus?.();
        console.error(
          `[House server] Received a second interrupt; forcing process exit (${exitCode}). ` +
          (Number.isInteger(daemonStatus?.pid)
            ? `The managed inference daemon's last known PID is ${daemonStatus.pid} and may remain running.`
            : 'An owned child process or unfinished operation may remain.'),
        );
        try { this.terminalHud?.stop?.(); } catch {}
        this.forceExitImpl(exitCode);
        return;
      }

      this.shutdownRequested = true;
      try {
        // A signal can arrive while storage/runtime initialization is still
        // in progress. Wait for startup to reach its safe boundary before
        // teardown so shutdown never closes resources underneath initialize().
        const startup = this.startPromise;
        if (startup) {
          try {
            await startup;
          } catch (startupError) {
            console.error('[House server] Startup did not complete before shutdown:', startupError);
          }
        }
        await this.stop();
        // A successful signal-driven stop is terminal for this server process.
        // Keep stop() itself reusable by embedded callers and in-process tests.
        this.exitImpl(process.exitCode ?? 0);
      } catch (error) {
        console.error(`[House server] Error during ${signal} shutdown:`, error);
        process.exitCode = 1;
      }
    };
    this.signalHandlers = {
      SIGTERM: () => { void handleSignal('SIGTERM'); },
      SIGINT: () => { void handleSignal('SIGINT'); },
    };
    process.on('SIGTERM', this.signalHandlers.SIGTERM);
    process.on('SIGINT', this.signalHandlers.SIGINT);
  }

  async start() {
    if (this.isRunning) {
      console.log('Server is already running');
      return;
    }
    if (this.shutdownIncomplete) {
      throw new Error('House shutdown is incomplete; retry stop() before restarting the server');
    }
    if (this.startPromise) return this.startPromise;
    if (this.shutdownRequested) {
      throw new Error('House startup is waiting for graceful shutdown to finish');
    }

    this.shutdownRequested = false;
    this.startLogCaptureSince = Date.now();
    if (this.fileLoggingEnabled) {
      this.fileLogger?.install?.();
      const logPaths = this.fileLogger?.getPaths?.();
      if (logPaths) console.info(`[House logging] Persistent logs: ${logPaths.server} and ${logPaths.inference}`);
    }
    this.#installSignalHandlers();
    const operation = this.#startServer();
    this.startPromise = operation;
    try {
      return await operation;
    } catch (error) {
      try {
        this.terminalHud?.stop?.();
      } catch (hudError) {
        console.error('[House server] Terminal HUD cleanup after startup failure failed:', hudError);
      }
      try {
        await this.maintenanceRunbooks?.stop?.();
      } catch (maintenanceError) {
        console.error('[House server] Maintenance cleanup after startup failure failed:', maintenanceError);
      }
      try {
        await this.hostHealthMonitor?.stop?.();
      } catch (monitorError) {
        console.error('[House server] Health monitor cleanup after startup failure failed:', monitorError);
      }
      if (!this.isRunning && !this.isInitialized && !this.storage.db && !this.runtime) {
        if (this.signalHandlers) {
          process.off('SIGTERM', this.signalHandlers.SIGTERM);
          process.off('SIGINT', this.signalHandlers.SIGINT);
          this.signalHandlers = null;
        }
      }
      throw error;
    } finally {
      if (this.startPromise === operation) this.startPromise = null;
    }
  }

  async #startServer() {
    await this.initialize();
    // If Ctrl+C arrived during initialization, the signal handler will run
    // stop() after this promise settles. Do not briefly open the HTTP listener.
    if (this.shutdownRequested) return;

    // Initial assessment must finish before the autonomy scheduler can admit
    // resident work. Probe failures are reported as unknown/degraded and do
    // not block startup.
    await this.hostHealthMonitor.start();
    // Apply the initial snapshot even when a host-health monitor was injected
    // by an embedding application without the optional assessment observer.
    try {
      await this.runtime?.broker?.applyResourceDecision?.(this.resourceGovernor.getDecision());
    } catch (error) {
      console.warn('[House residency] Initial resource reconciliation failed:', error?.message || error);
    }
    if (this.shutdownRequested) return;
    await this.maintenanceRunbooks.start();
    if (this.shutdownRequested) return;

    const requestHandler = async (req, res) => {
      // Increment active request counter
      this.activeRequests++;

      // Handle request
      try {
        res.setHeader('Content-Type', 'application/json');
        // Resident memories, conversations, and owner settings are private
        // House data. Prevent browser and intermediary caches from retaining
        // authenticated API responses, and apply baseline browser hardening.
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Frame-Options', 'DENY');

        // Handle preflight requests
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const requestPath = new URL(req.url, 'http://localhost').pathname;

        // Both owner and human-user key exchanges share one bounded per-address
        // failure window. Account status and resident grants are checked again
        // when each authenticated request is authorized.
        const loginAddress = req.socket.remoteAddress || 'unknown';
        const loginPaths = ['/api/auth/login', '/api/auth/user/login'];
        const isLoginRequest = req.method === 'POST' && loginPaths.includes(requestPath);
        const isModelSpaceEnrollmentRequest =
          req.method === 'POST' && requestPath === '/api/v1/model-space/enroll';
        const isModelSpaceHeartbeatRequest =
          req.method === 'POST' && /^\/api\/v1\/model-space\/nodes\/[^/]+\/heartbeat$/.test(requestPath);
        const isModelSpaceConnectionRequest =
          req.method === 'POST' && /^\/api\/v1\/model-space\/nodes\/[^/]+\/connect$/.test(requestPath);
        const isModelSpaceRuntimeManifestRequest =
          req.method === 'GET' && /^\/api\/v1\/model-space\/nodes\/[^/]+\/runtime$/.test(requestPath);
        const isModelSpaceRuntimeFileRequest =
          req.method === 'GET' && /^\/api\/v1\/model-space\/nodes\/[^/]+\/runtime\/file$/.test(requestPath);
        const isModelSpaceNodeRequest =
          isModelSpaceConnectionRequest || isModelSpaceRuntimeManifestRequest || isModelSpaceRuntimeFileRequest;
        if (isLoginRequest) {
          const loginStatus = this.loginRateLimiter.getStatus(loginAddress);
          if (!loginStatus.allowed) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': String(Math.max(1, Math.ceil(loginStatus.retry_after_ms / 1000))),
            });
            res.end(JSON.stringify({ success: false, error: 'Too many unsuccessful sign-in attempts. Try again later.' }));
            return;
          }
        }

        if (isModelSpaceConnectionRequest) {
          const nodeId = workerNodeIdFromPath(requestPath, 'connect');
          const bearer = normalizeWorkerBearer(req.headers);
          await this.#handleModelSpaceConnection(req, res, nodeId, bearer);
          return;
        }

        if (isModelSpaceEnrollmentRequest) {
          const enrollmentStatus = this.modelSpaceEnrollmentRateLimiter.getStatus(loginAddress);
          if (!enrollmentStatus.allowed) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': String(Math.max(1, Math.ceil(enrollmentStatus.retry_after_ms / 1000))),
            });
            res.end(JSON.stringify({ success: false, error: 'Too many unsuccessful Model Space enrollment attempts. Try again later.' }));
            return;
          }
        }

        let body = null;
        let bodyRead = false;
        if (isLoginRequest) {
          body = await this.readRequestBody(req);
          bodyRead = true;
        }

        if (requestPath === '/api/auth/login' && req.method === 'POST') {
          const loginOriginAllowed = isAllowedRequestOrigin(
            req.headers.origin,
            req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!loginOriginAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const authentication = ownerApiAuthentication(this.ownerApiKey, body?.api_key);
          if (!authentication.authenticated) {
            if (authentication.statusCode === 401) this.loginRateLimiter.recordFailure(loginAddress);
            res.writeHead(authentication.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: authentication.error }));
            return;
          }
          this.loginRateLimiter.reset(loginAddress);
          const previousUserToken = this.#userSessionFromRequest(req);
          if (previousUserToken) this.userSessions.revoke(previousUserToken);
          const token = this.ownerSessions.create();
          const secureCookie = req.socket.encrypted || this.secureCookies ? '; Secure' : '';
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': [
              `house_owner_session=${token}; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=28800`,
              `house_user_session=; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=0`,
            ]
          });
          res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'owner' } }));
          return;
        }

        if (requestPath === '/api/auth/user/login' && req.method === 'POST') {
          const loginOriginAllowed = isAllowedRequestOrigin(
            req.headers.origin,
            req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!loginOriginAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const user = this.storage.authenticateHouseUserApiKey(body?.api_key);
          if (!user) {
            this.loginRateLimiter.recordFailure(loginAddress);
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Invalid or revoked user key' }));
            return;
          }
          this.loginRateLimiter.reset(loginAddress);
          const previousOwnerToken = this.#ownerSessionFromRequest(req);
          if (previousOwnerToken) this.ownerSessions.revoke(previousOwnerToken);
          const token = this.userSessions.create(user.id);
          const secureCookie = req.socket.encrypted || this.secureCookies ? '; Secure' : '';
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': [
              `house_user_session=${token}; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=28800`,
              `house_owner_session=; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=0`,
            ]
          });
          res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'user', user_id: user.id } }));
          return;
        }

        if (requestPath === '/api/auth/logout' && req.method === 'POST') {
          const originAllowed = isAllowedRequestOrigin(
            req.headers.origin, req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!originAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const token = this.#ownerSessionFromRequest(req);
          if (token) this.ownerSessions.revoke(token);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': `house_owner_session=; HttpOnly; SameSite=Strict; Path=/${req.socket.encrypted || this.secureCookies ? '; Secure' : ''}; Max-Age=0`
          });
          res.end(JSON.stringify({ success: true }));
          return;
        }

        if (requestPath === '/api/auth/user/logout' && req.method === 'POST') {
          const originAllowed = isAllowedRequestOrigin(
            req.headers.origin, req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!originAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const token = this.#userSessionFromRequest(req);
          if (token) this.userSessions.revoke(token);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': `house_user_session=; HttpOnly; SameSite=Strict; Path=/${req.socket.encrypted || this.secureCookies ? '; Secure' : ''}; Max-Age=0`
          });
          res.end(JSON.stringify({ success: true }));
          return;
        }

        if (requestPath === '/api/auth/session' && req.method === 'GET') {
          const ownerToken = this.#ownerSessionFromRequest(req);
          if (this.ownerSessions.isValid(ownerToken)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'owner' } }));
            return;
          }
          const userToken = this.#userSessionFromRequest(req);
          const userSession = this.userSessions.get(userToken);
          const user = userSession ? this.storage.getHouseUser(userSession.userId) : null;
          const authenticatedUser = Boolean(user && user.status === 'active');
          if (!authenticatedUser && userSession) this.userSessions.revoke(userToken);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            data: authenticatedUser
              ? { authenticated: true, role: 'user', user_id: user.id, display_name: user.display_name }
              : { authenticated: false, role: null },
          }));
          return;
        }

        if (requestPath.startsWith('/api/') &&
            !isModelSpaceEnrollmentRequest &&
            !isModelSpaceHeartbeatRequest &&
            !isModelSpaceNodeRequest) {
          const ownerToken = this.#ownerSessionFromRequest(req);
          const ownerSessionValid = this.ownerSessions.isValid(ownerToken);
          const userToken = this.#userSessionFromRequest(req);
          const userSession = this.userSessions.get(userToken);
          const sessionUser = userSession ? this.storage.getHouseUser(userSession.userId) : null;
          const userSessionValid = Boolean(sessionUser && sessionUser.status === 'active');
          if (!userSessionValid && userSession) this.userSessions.revoke(userToken);

          const hasCookieSession = ownerSessionValid || userSessionValid;
          if (hasCookieSession && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
            const origin = req.headers.origin;
            if (origin && !isAllowedRequestOrigin(
              origin, req.headers.host,
              Boolean(req.socket.encrypted || this.secureCookies)
            )) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
              return;
            }
          }

          const authorizationHeader = req.headers.authorization;
          const bearerKey = typeof authorizationHeader === 'string' && authorizationHeader.startsWith('Bearer ')
            ? authorizationHeader.slice(7) : null;
          const suppliedKey = req.headers['x-api-key'] || bearerKey;
          let principal = null;
          if (ownerSessionValid) {
            principal = createOwnerPrincipal();
          } else if (userSessionValid) {
            principal = createUserPrincipal(sessionUser.id);
          } else if (suppliedKey) {
            const user = this.storage.authenticateHouseUserApiKey(suppliedKey);
            if (user) {
              principal = createUserPrincipal(user.id);
            } else {
              const ownerAuthentication = ownerApiAuthentication(this.ownerApiKey, suppliedKey);
              if (ownerAuthentication.authenticated) principal = createOwnerPrincipal();
              else {
                const statusCode = ownerAuthentication.statusCode === 503 && !String(suppliedKey).startsWith('house_user_')
                  ? 503 : 401;
                res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  success: false,
                  error: statusCode === 503 ? ownerAuthentication.error : 'Authentication required',
                }));
                return;
              }
            }
          } else {
            const ownerAuthentication = ownerApiAuthentication(this.ownerApiKey, null);
            const statusCode = ownerAuthentication.statusCode === 503 ? 503 : 401;
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: false,
              error: statusCode === 503 ? ownerAuthentication.error : 'Authentication required',
            }));
            return;
          }

          if (principal.kind === 'owner') {
            const decision = authorize(principal, 'house:admin');
            if (!decision.allowed) {
              res.writeHead(decision.statusCode, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Forbidden' }));
              return;
            }
          } else if (principal.kind === 'user') {
            // A human account has no administrative capabilities. Keep its HTTP
            // surface to chat, invitations, self-profile, and granted residents.
            const path = requestPath.replace(/^\/api\/v1\//, '');
            const allowed =
              (path === 'residents' && req.method === 'GET') ||
              (path === 'conversations' && req.method === 'POST') ||
              (path === 'users/me' && req.method === 'GET') ||
              (path === 'users/available' && req.method === 'GET') ||
              (path === 'conversations/invitations' && req.method === 'GET') ||
              (path === 'events' && req.method === 'GET') ||
              (path === 'human-interaction' && req.method === 'POST') ||
              /^residents\/[^/]+\/visual-identity$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/visual-identity\/proposals\/[^/]+\/decision$/.test(path) && req.method === 'POST' ||
              /^residents\/[^/]+\/visual-identity\/library\/[^/]+\/(activate|favorite|duplicate|update)$/.test(path) && req.method === 'POST' ||
              /^residents\/[^/]+\/conversations$/.test(path) && req.method === 'GET' ||
              /^conversations\/[^/]+\/(messages|state|participants)$/.test(path) && ['GET', 'POST'].includes(req.method) ||
              /^conversations\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+$/.test(path) && req.method === 'GET' ||
              /^conversations\/[^/]+\/turns\/[^/]+\/cancel$/.test(path) && req.method === 'POST' ||
              /^conversations\/[^/]+\/invitations\/(accept|decline)$/.test(path) && req.method === 'POST' ||
              /^conversations\/[^/]+\/invitations$/.test(path) && req.method === 'POST';
            if (!allowed) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'This action is not available to a user account' }));
              return;
            }
          }
          req.housePrincipal = principal;
        }

        // Parse request
        const { pathname, query } = parseRequestTarget(req.url);
        const method = req.method;

        // The health report is owner-authenticated by the /api boundary above.
        // It returns the latest read-only snapshot and never runs probes per request.
        if (pathname === '/api/v1/health' && method === 'GET') {
          const report = this.hostHealthMonitor?.getLatest?.() || null;
          res.writeHead(report ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            success: Boolean(report),
            data: report,
            resource_governor: this.resourceGovernor?.getDecision?.() || null,
            model_residency: this.runtime?.broker?.getResidencyStatus?.() || null,
            maintenance: this.maintenanceRunbooks?.getSnapshot?.() || null,
            timestamp: new Date().toISOString(),
          }));
          return;
        }

        // Authenticated, role-scoped stream of normalized House runtime events.
        // Human users receive only safe turn events for conversations in which
        // they are currently accepted members and still hold every resident grant.
        if (pathname === '/api/v1/events' && method === 'GET') {
          const principal = req.housePrincipal || null;
          const userVisibleEventTypes = new Set([
            'turn.started',
            'turn.progress',
            'assistant.content.delta',
            'turn.completed',
            'turn.failed',
            'turn.cancelled',
            'turn.uncertain',
          ]);
          const filterEvent = principal?.kind === 'user'
            ? event => this.storage.getHouseUser(principal.subjectId)?.status === 'active' &&
              userVisibleEventTypes.has(event.type) &&
              typeof event.conversation_id === 'string' &&
              this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, event.conversation_id)
            : null;
          let closeStream;
          closeStream = attachHouseEventStream({
            req,
            res,
            eventBus: this.eventBus,
            filterEvent,
            onClose: () => this.eventStreams.delete(closeStream),
          });
          this.eventStreams.add(closeStream);
          return;
        }

        // Read each request stream at most once.
        if (!bodyRead && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
          body = await this.readRequestBody(req);
          bodyRead = true;
        }

        // Route request
        const response = await this.#routeRequest(method, pathname, query, body, req.headers, req.housePrincipal || null);

        if (isModelSpaceEnrollmentRequest) {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            this.modelSpaceEnrollmentRateLimiter.reset(loginAddress);
          } else if (response.statusCode === 401) {
            this.modelSpaceEnrollmentRateLimiter.recordFailure(loginAddress);
          }
        }

        // Send response
        const headers = {
          'Content-Type': response.headers?.['Content-Type'] || 'application/json',
          ...response.headers
        };
        res.writeHead(response.statusCode || 200, headers);
        if (response.stream && typeof response.stream.getReader === 'function') {
          const reader = response.stream.getReader();
          const cancelUpstream = () => { void reader.cancel().catch(() => {}); };
          const handleClose = () => cancelUpstream();
          res.once('close', handleClose);
          try {
            while (!res.destroyed) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!res.write(Buffer.from(value))) {
                if (res.destroyed) break;
                await new Promise(resolveDrain => {
                  if (res.destroyed) {
                    resolveDrain();
                    return;
                  }
                  const finish = () => {
                    res.off('drain', finish);
                    res.off('close', finish);
                    resolveDrain();
                  };
                  res.once('drain', finish);
                  res.once('close', finish);
                  // Close can race event-listener registration. Recheck after
                  // subscribing so a dropped client cannot strand the handler.
                  if (res.destroyed) finish();
                });
              }
            }
          } catch (error) {
            if (!res.destroyed) console.warn('[House model manager] Download stream ended:', error.message);
          } finally {
            res.off('close', handleClose);
            try { reader.releaseLock(); } catch {}
            try { response.onStreamComplete?.(); } catch {}
          }
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        const contentType = response.headers?.['Content-Type'] || 'application/json';
        if (Buffer.isBuffer(response.body) || contentType.includes('text/html') || contentType.includes('javascript')) {
          res.end(response.body);
        } else {
          res.end(JSON.stringify(response.body));
        }
      } catch (error) {
        // A disconnected client can abort a body read or close its response
        // socket. Still release active-request accounting, but do not attempt
        // to write an error response to a dead connection.
        if (res.destroyed || res.writableEnded) return;
        if (error.statusCode >= 400 && error.statusCode < 500) {
          res.writeHead(error.statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: error.publicMessage || 'Invalid request' }));
          return;
        }
        console.error('Request error:', error);
        res.writeHead(500, {
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      } finally {
        // Decrement active request counter
        this.activeRequests--;
      }
    };

    if (this.tlsEnabled) {
      const [key, cert] = await Promise.all([
        readFile(this.tlsKeyFile),
        readFile(this.tlsCertFile),
      ]);
      this.server = createHttpsServer({ key, cert }, requestHandler);
    } else {
      this.server = createServer(requestHandler);
    }

    // Bound HTTP resource retention. The body parser separately caps request
    // payloads at 1 MiB; these server deadlines bound slow header/body sends
    // and keep-alive idle time for clients that never finish a request.
    this.server.requestTimeout = 120000;
    this.server.headersTimeout = 30000;
    this.server.keepAliveTimeout = 5000;
    this.server.maxHeadersCount = 100;

    this.server.listen(this.port, this.host, () => {
      console.log(`House Core ${this.tlsEnabled ? 'HTTPS' : 'HTTP'} server listening on ${this.host}:${this.port}`);
      this.isRunning = true;
    });

    // Wait for the server to start listening
    await new Promise((resolve) => {
      this.server.on('listening', resolve);
    });
    this.uiAssetWatcher?.();
    this.uiAssetWatcher = watchUiAssets(version => {
      void this.eventBus.publish({
        schema_version: 1,
        event_id: randomUUID(),
        type: 'client.update_available',
        turn_id: 'ui-assets',
        resident_id: 'house',
        data: { version },
      }).catch(error => console.warn('[House UI updates] Broadcast failed:', error.message));
    });
    // Start only in an interactive terminal when the owner has enabled it.
    // Background/service launches retain standard stdout/stderr logging.
    try {
      if (!this.terminalHudLogsReplayed) {
        const recentLogs = this.fileLoggingEnabled
          ? this.fileLogger?.getRecentLogs?.({
            limit: this.terminalHud?.settings?.terminal_hud_scrollback_lines ?? 300,
            since: this.startLogCaptureSince,
          }) || []
          : [];
        for (const record of recentLogs) {
          this.terminalHud?.addLog?.(record.channel, record.message, record.level, {
            persist: false,
            timestamp: record.timestamp,
          });
        }
        this.terminalHudLogsReplayed = true;
      }
      const hudStarted = this.terminalHud?.start?.();
      if (hudStarted) {
        this.terminalHud.addLog?.(
          'server',
          '[House terminal HUD] Main House log stream attached.',
          'info',
          { persist: false },
        );
      }
    } catch (error) {
      // A presentation failure must never turn a successful House startup into
      // a server failure. Restore plain logging and continue.
      try { this.terminalHud?.stop?.(); } catch {}
      console.warn('[House terminal HUD] Could not start; continuing with ordinary logs:', error?.message || error);
    }

    // Start only after storage/runtime initialization and the HTTP listener.
    // The scheduler runs for owner-enabled autonomy and explicit durable work runs.
    this.autonomyScheduler.start();
    houseDebug.log('server', 'autonomy_scheduler_started');

    // Signal handlers were installed before initialization so Ctrl+C is also
    // graceful while House is starting.
  }

  /**
   * Stop the server and release owned resources.
   *
   * Shutdown order:
   * 1. Stop accepting new HTTP connections without waiting for active handlers.
   * 2. Stop scheduled triggers and close House turn admission.
   * 3. Cancel dispatched turns, then drain accepted handlers and HTTP sockets.
   * 4. Stop the runtime, persist shutdown state, and close the database lease.
   * Cleanup continues after individual phase failures.
   */
  async stop() {
    // Concurrent shutdown requests share the same operation and completion.
    if (this.stopPromise) return this.stopPromise;
    const operation = this.#stopServer();
    this.stopPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.stopPromise === operation) this.stopPromise = null;
    }
  }

  async #stopServer() {
    // Restore the user's terminal before shutdown messages are emitted.
    try {
      this.terminalHud?.stop?.();
    } catch (error) {
      console.warn('[House terminal HUD] Could not fully restore the terminal during shutdown:', error?.message || error);
    }
    houseDebug.log('shutdown', 'started', { running: this.isRunning, initialized: this.isInitialized, active_requests: this.activeRequests });
    if (this.shuttingDown) {
      console.log('Shutdown already in progress');
      return;
    }
    if (!this.isRunning && !this.isInitialized && !this.storage.db && !this.runtime) {
      console.log('Server has no active resources to stop');
      return;
    }

    // Check unresolved pre-existing runtime work before closing the owner
    // API. If recovery is needed, the owner must still be able to reach the
    // recovery endpoint rather than being forced to restart the server.
    if (this.runtime && typeof this.runtime.assertShutdownReady === 'function') {
      // This reports provider uncertainty but does not block local teardown.
      await this.runtime.assertShutdownReady();
    }

    this.shuttingDown = true;
    this.shutdownIncomplete = true;
    const failures = [];
    const attempt = async (phase, operation) => {
      try {
        houseDebug.log('shutdown', 'phase_started', { phase });
        await operation();
        houseDebug.log('shutdown', 'phase_completed', { phase });
        return true;
      } catch (error) {
        houseDebug.error('shutdown', 'phase_failed', error, { phase });
        failures.push(new Error(`${phase}: ${error.message}`, { cause: error }));
        console.error(`[House server] ${phase} failed during shutdown:`, error);
        return false;
      }
    };

    console.log('=== House Core Shutdown Protocol ===');

    this.uiAssetWatcher?.();
    this.uiAssetWatcher = null;

    // End long-lived event streams before closing the listener. This lets
    // shutdown drain cleanly without waiting for browser reconnect timeouts.
    for (const closeStream of [...this.eventStreams]) closeStream();

    // Stop accepting new connections immediately, but do not wait for active
    // HTTP handlers yet: those handlers may be waiting on resident turns that
    // shutdown itself must cancel. SSE streams were closed above; idle keep-
    // alive sockets can be closed without interrupting active requests.
    const closingServer = this.server;
    let listenerClosePromise = this.listenerClosePromise || null;
    if (closingServer?.listening) {
      listenerClosePromise = new Promise((resolve, reject) => {
        try {
          closingServer.close(error => error ? reject(error) : resolve());
        } catch (error) {
          reject(error);
        }
      });
      this.listenerClosePromise = listenerClosePromise;
      // Attach a rejection observer immediately; the original promise remains
      // available for the awaited result after accepted handlers have drained.
      void listenerClosePromise.catch(() => {});
      closingServer.closeIdleConnections?.();

      // A listener that remains active after close() is a hard ownership
      // boundary. Do not proceed to runtime or storage cleanup.
      if (closingServer.listening) {
        // The callback may still be pending; observe a later rejection without
        // blocking shutdown forever on a listener that failed to stop.
        void listenerClosePromise.catch(() => {});
        this.listenerClosePromise = null;
        const closeError = new Error('HTTP listener remained active after close()');
        failures.push(new Error('HTTP listener shutdown: ' + closeError.message, { cause: closeError }));
        this.shuttingDown = false;
        throw new AggregateError(
          failures,
          'House shutdown is incomplete: HTTP listener is still active; runtime and storage were intentionally kept available. Retry shutdown after the listener closes.',
        );
      }
    }
    // close() stops new connections synchronously. Keep the server handle until
    // its callback confirms all active handlers have drained later in shutdown.
    this.isRunning = false;

    // Stop allowlisted filesystem maintenance before tearing down House
    // observation, schedulers, runtime, or durable storage.
    const maintenanceStopped = this.maintenanceRunbooks
      ? await attempt('Maintenance runbooks shutdown', () => this.maintenanceRunbooks.stop())
      : true;
    if (!maintenanceStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: maintenance did not drain; runtime and storage were intentionally kept available. Retry shutdown after the runbook settles.',
      );
    }

    // Stop the health timer and drain any read-only snapshot before the
    // schedulers, runtime, and database are torn down.
    const healthMonitorStopped = this.hostHealthMonitor
      ? await attempt('Host health monitor shutdown', () => this.hostHealthMonitor.stop())
      : true;
    if (!healthMonitorStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: host health observation did not drain; runtime and storage were intentionally kept available. Retry shutdown after the monitor settles.',
      );
    }

    // Stop future scheduled triggers and drain already accepted scheduler
    // work before allowing runtime or storage resources to close.
    const autonomySchedulerStopped = this.autonomyScheduler
      ? await attempt('Autonomy scheduler shutdown', () => this.autonomyScheduler.stop())
      : true;
    const actionSchedulerStopped = this.actionScheduler
      ? await attempt('Action scheduler shutdown', () => this.actionScheduler.stop())
      : true;
    const schedulerStopped = autonomySchedulerStopped && actionSchedulerStopped;
    if (!schedulerStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: scheduled work is unresolved; runtime and storage were intentionally kept available. Retry shutdown after scheduled work settles.',
      );
    }

    // Close House admission before draining accepted requests. This cancels
    // turns still waiting in the resident/global inference queues and prevents
    // requests that are still preparing context from dispatching after shutdown.
    const coordinatorClosed = await attempt('House turn admission shutdown', async () => {
      this.turnCoordinator?.close(new Error('House server is shutting down'));
    });
    if (!coordinatorClosed) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: House turn admission could not be closed; runtime and storage were intentionally kept available.',
      );
    }

    // Active provider turns must be cancelled before waiting for their HTTP
    // callers to settle. Waiting first can leave an autonomy/chat turn sitting
    // inside its normal inference timeout while runtime.stop() is unreachable.
    const activeTurnsCancelled = await attempt('Active runtime turn cancellation', async () => {
      const activeRequests = this.runtime?.activeTurnRequestIds;
      if (!activeRequests || typeof activeRequests.entries !== 'function') return;
      const entries = [...activeRequests.entries()].filter(([, requestId]) =>
        typeof requestId === 'string' && requestId.length > 0,
      );
      const outcomes = await Promise.all(entries.map(async ([residentId, requestId]) => {
        const dispatchPhase = this.turnCoordinator?.getTurnExecutionPhase?.(requestId);
        if (dispatchPhase && dispatchPhase !== 'dispatched') {
          // close() already aborted this House lease before provider dispatch.
          // Do not send a conversation-scoped provider abort during preflight:
          // the conversation may contain an unrelated pre-existing run.
          return { cancelled: true, requestId, dispatched: false };
        }
        if (typeof this.runtime?.cancelResidentTurn !== 'function') {
          throw new Error('Runtime adapter cannot cancel an active House turn');
        }
        const result = await this.runtime.cancelResidentTurn(
          residentId,
          requestId,
          'House server shutdown',
        );
        if (result?.outcome_uncertain === true || result?.backend_confirmed === false) {
          throw new Error(
            `Runtime interrupted resident ${residentId}, but backend inference cancellation was not confirmed. Runtime and storage must remain available.`,
          );
        }
        if (!result?.cancelled && activeRequests.get(residentId) === requestId) {
          throw new Error(
            result?.reason || `Runtime did not confirm cancellation for resident ${residentId}`,
          );
        }
        return result;
      }));
      return outcomes;
    });
    if (!activeTurnsCancelled) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: one or more active runtime turns could not be safely cancelled; runtime and storage were intentionally kept available. Retry shutdown after resolving the active turn.',
      );
    }

    // Persistent worker streams are accepted HTTP requests. Close them only
    // after resident turns have settled, preserving the inference broker's
    // cancellation/uncertainty boundary for active remote work.
    const workersClosed = await attempt(
      'Model Space worker connection shutdown',
      () => this.modelSpaceRegistry.closeSessions(new Error('House server is shutting down')),
    );
    if (!workersClosed) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: Model Space worker connections did not close cleanly.',
      );
    }

    // Cancellation has been confirmed and queued turns have been rejected.
    // Allow their API handlers to persist terminal outcomes before runtime or
    // database ownership is released. A stuck handler fails closed on timeout.
    const requestsDrained = await attempt('Accepted request drain', async () => {
      const deadline = Date.now() + this.shutdownDrainTimeoutMs;
      while (this.activeRequests > 0) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for ${this.activeRequests} accepted request(s) to persist their outcomes`,
          );
        }
        console.log(`[House server] Waiting for ${this.activeRequests} active request(s) to finish...`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    });
    if (!requestsDrained) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: accepted requests did not drain; runtime and storage were intentionally kept available. Retry shutdown after the requests settle.',
      );
    }

    // The listener's close callback now confirms every accepted connection has
    // ended. A callback error keeps the listener handle and House resources for
    // a safe retry rather than releasing the runtime underneath a live socket.
    if (listenerClosePromise) {
      const listenerClosed = await attempt('HTTP listener drain', async () => {
        let timeout;
        try {
          await Promise.race([
            listenerClosePromise,
            new Promise((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error(
                  `HTTP listener did not drain within ${this.shutdownDrainTimeoutMs}ms`,
                )),
                this.shutdownDrainTimeoutMs,
              );
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      });
      if (!listenerClosed || closingServer?.listening) {
        this.shuttingDown = false;
        throw new AggregateError(
          failures,
          'House shutdown is incomplete: HTTP connections did not close cleanly; runtime and storage were intentionally kept available. Retry shutdown after the listener closes.',
        );
      }
    }
    // All accepted handlers and turn work have drained. Clear any residual
    // House elapsed-time pulses before runtime teardown and, critically,
    // before DatabaseStorage.close() can null the SQLite handle.
    const turnTimersStopped = await attempt('Turn event timer cleanup', async () => {
      const count = this.api?.stopTurnEventTimers?.() || 0;
      if (count) console.log(`[House server] Stopped ${count} residual turn timer(s)`);
    });
    if (!turnTimersStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: turn event timers could not be stopped; runtime and storage were intentionally kept available. Retry shutdown.',
      );
    }

    this.server = null;
    this.listenerClosePromise = null;

    // Stop server-owned model pulls before stopping their Ollama daemon.
    // This lets Ollama persist completed partial chunks and release its pull
    // request context cleanly instead of being killed underneath an active job.
    const managedPullsStopped = this.managedModelPullManager
      ? await attempt('Managed Ollama model pull shutdown', () =>
        this.managedModelPullManager.stopAll({ timeoutMs: this.shutdownDrainTimeoutMs }))
      : true;
    if (!managedPullsStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: managed model downloads did not cancel cleanly; Ollama and storage were intentionally kept available. Retry shutdown after the pull settles.',
      );
    }

    // Only after accepted requests, scheduled work, and model pulls have drained may the runtime be stopped.
    let runtimeStopped = !this.runtime && !this.orphanedInferenceSupervisor;
    if (this.runtime && typeof this.runtime.stop === 'function') {
      runtimeStopped = await attempt('Runtime shutdown', () => this.runtime.stop());
    } else if (this.orphanedInferenceSupervisor) {
      runtimeStopped = await attempt('Inference daemon shutdown', async () => {
        await this.orphanedInferenceSupervisor.stop();
        this.orphanedInferenceSupervisor = null;
      });
    }

    // The database lease and durable House state must remain available when
    // the runtime cannot prove that its work has stopped. Leave the server
    // initialized (but no longer listening) so stop() can be retried safely.
    if (!runtimeStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: runtime ownership is unresolved; storage and the database lease were intentionally kept open. Retry shutdown after resolving the runtime stop failure.',
      );
    }

    // Global inference admission belongs to House. Runtime shutdown must have
    // drained all consumers before House closes the scheduler.
    if (this.inferenceScheduler) {
      const stats = this.inferenceScheduler.getStats();
      if (stats.active !== 0 || stats.queued !== 0) {
        this.shuttingDown = false;
        throw new Error(
          `House shutdown blocked: inference scheduler still owns ${stats.active} active and ${stats.queued} queued request(s)`
        );
      }
      this.inferenceScheduler.close(new Error('House is shutting down'));
    }

    let storageClosed = !this.storage.db;
    if (this.storage.db) {
      await attempt('Resident shutdown marking', async () => {
        const result = this.storage.markAllShutdownReady();
        console.log(`[House server] Marked ${result.marked} active resident(s) as shutdown-ready`);
      });
      await attempt('Shutdown state recording', async () => {
        this.storage.recordShutdownStep('storage_closed');
        this.storage.recordShutdownStep('fully_shutdown');
      });
      storageClosed = await attempt('Storage close', () => this.storage.close());
    }

    // Storage close is an ownership boundary, not best-effort bookkeeping.
    // If it fails, retain the storage/runtime references and initialized state
    // so the same HouseServer can retry cleanup instead of abandoning a live
    // connection or database lease.
    if (!storageClosed) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: storage close failed; runtime and storage ownership references were retained. Retry shutdown after resolving the storage error.',
      );
    }

    this.api.runtime = null;
    this.storage.setServerInstance(null);
    if (runtimeStopped) {
      this.runtime = null;
      this.modelSpaceRuntimeManifest.clear();
    }
    this.isInitialized = false;
    this.isRunning = false;
    this.shuttingDown = false;
    this.shutdownIncomplete = false;
    houseDebug.log('shutdown', 'completed', { failures: failures.length });
    this.shutdownRequested = false;

    if (failures.length > 0) {
      // Keep signal handling installed so another shutdown request can retry
      // any resource cleanup that did not complete this time.
      throw new AggregateError(failures, 'House server shutdown completed with errors');
    }

    if (this.signalHandlers) {
      process.off('SIGTERM', this.signalHandlers.SIGTERM);
      process.off('SIGINT', this.signalHandlers.SIGINT);
      this.signalHandlers = null;
    }
    console.log('=== Shutdown Complete ===');
  }

  async #handleModelSpaceConnection(req, res, nodeId, bearer) {
    if (this.shuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({ success: false, error: 'House is shutting down.' }));
      return;
    }
    if (!nodeId || !bearer) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Worker authentication required' }));
      return;
    }
    const authenticated = this.modelSpaceRegistry.authenticateNode(nodeId, bearer);
    if (!authenticated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Worker node is unavailable or its credential is invalid.' }));
      return;
    }
    if (!authenticated.enabled) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Worker node is disabled.' }));
      return;
    }

    let session = null;
    let processing = Promise.resolve();
    let ended = false;
    const closeTransport = () => {
      if (!res.writableEnded && !res.destroyed) res.end();
      if (!req.destroyed) req.destroy();
    };
    const write = async line => {
      if (ended || res.destroyed) throw new Error('Model Space worker response is closed');
      if (!res.write(line)) {
        await new Promise(resolve => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
          if (res.destroyed) done();
        });
      }
    };

    session = new ModelSpaceWorkerSession({
      nodeId,
      nodeToken: bearer,
      registry: this.modelSpaceRegistry,
      write,
      closeTransport,
    });

    if (this.shuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({ success: false, error: 'House is shutting down.' }));
      return;
    }

    if (!this.modelSpaceRegistry.attachSession(nodeId, bearer, session)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Worker could not establish a Model Space session.' }));
      return;
    }

    const finish = async error => {
      if (ended) return;
      ended = true;
      this.modelSpaceRegistry.detachSession(nodeId, session);
      await session.close(error);
      if (!res.writableEnded && !res.destroyed) res.end();
    };

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
    });

    try {
      await session.send({
        type: 'connected',
        protocol_version: 2,
        node_id: nodeId,
      });

      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      const consumeLine = line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (Buffer.byteLength(trimmed, 'utf8') > 16 * 1024 * 1024) {
          throw new Error('Model Space worker message exceeds the 16 MiB limit');
        }
        let message;
        try { message = JSON.parse(trimmed); }
        catch { throw new Error('Model Space worker sent invalid JSON'); }
        processing = processing.then(() => session.receive(message));
        processing = processing.catch(error => finish(error));
      };

      req.on('data', chunk => {
        if (ended) return;
        try {
          pending += decoder.decode(chunk, { stream: true });
          if (Buffer.byteLength(pending, 'utf8') > 16 * 1024 * 1024) {
            throw new Error('Model Space worker message buffer exceeds the 16 MiB limit');
          }
          let newline;
          while ((newline = pending.indexOf('\n')) !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            consumeLine(line);
            if (ended) return;
          }
        } catch (error) {
          void finish(error);
        }
      });
      req.on('end', () => {
        if (ended) return;
        try {
          pending += decoder.decode();
          if (pending.trim()) consumeLine(pending);
          pending = '';
        } catch (error) {
          void finish(error);
          return;
        }
        void processing.finally(() => finish(new Error('Worker connection closed by peer')));
      });
      req.on('aborted', () => void finish(new Error('Worker connection aborted by peer')));
      req.on('error', error => void finish(error));
      res.on('close', () => {
        if (!ended) void finish(new Error('House closed the worker response stream'));
      });
    } catch (error) {
      await finish(error);
    }
  }

  async #modelSpaceRuntimeManifest(node) {
    const platform = typeof node?.platform === 'string' ? node.platform : '';
    const architecture = typeof node?.architecture === 'string' ? node.architecture : '';
    const housePlatform = houseRuntimePlatform();
    const houseArchitecture = houseRuntimeArchitecture();

    if (!['linux', 'windows', 'darwin'].includes(platform) ||
        !['amd64', 'arm64'].includes(architecture)) {
      return {
        statusCode: 409,
        body: {
          success: false,
          error: 'runtime_not_available',
          message: 'House Model Space runtime delivery supports Linux, Windows, and macOS on amd64 or arm64.',
          house_platform: housePlatform,
          house_architecture: houseArchitecture,
          worker_platform: platform,
          worker_architecture: architecture,
        },
      };
    }

    const entrypoint = platform === 'windows' ? 'ollama.exe' : 'ollama';
    const runsOnHouseHost = platform === housePlatform && architecture === houseArchitecture;
    const supervisor = runsOnHouseHost ? this.runtime?.inferenceDaemonSupervisor : null;
    const hostRuntimeBackends = new Set();
    const availableBundles = new Map();

    const registerBundle = async (candidateRoot, runtimeVersion = 'staged') => {
      let rootInfo;
      let binaryInfo;
      const candidateBinary = resolve(candidateRoot, entrypoint);
      try {
        rootInfo = await lstat(candidateRoot);
        binaryInfo = await lstat(candidateBinary);
      } catch {
        return new Set();
      }
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() ||
          !binaryInfo.isFile() || binaryInfo.isSymbolicLink()) {
        return new Set();
      }
      const detectedBackends = await detectRuntimeBundleBackends(candidateRoot);
      let catalog = null;
      let hasCatalog = false;
      try {
        catalog = JSON.parse(await readFile(resolve(candidateRoot, 'house-runtime-catalog.json'), 'utf8'));
        hasCatalog = true;
      } catch (error) {
        if (error?.code !== 'ENOENT') return new Set();
      }
      const backends = new Set();
      for (const backend of detectedBackends) {
        if (hasCatalog) {
          const compatibility = validateRuntimeCatalog(catalog, {
            platform,
            architecture,
            backend,
            capabilities: node?.capabilities || {},
          });
          if (!compatibility.compatible) continue;
        }
        backends.add(backend);
        if (!availableBundles.has(backend)) {
          availableBundles.set(backend, {
            root: candidateRoot,
            binaryPath: candidateBinary,
            runtimeVersion,
          });
        }
      }
      return backends;
    };

    // Prefer the runtime already managed by House when it matches this worker's
    // OS and architecture. This keeps the host and its local worker on the
    // exact same verified runtime build.
    if (runsOnHouseHost && supervisor?.binaryPath) {
      const hostRoot = dirname(supervisor.binaryPath);
      const backends = await registerBundle(
        hostRoot,
        String(supervisor.getStatus?.()?.version || 'managed'),
      );
      for (const backend of backends) hostRuntimeBackends.add(backend);
    }

    // Each target may have isolated packages at <platform>-<arch>/<backend>.
    // A legacy flat bundle at <platform>-<arch> remains supported when it
    // contains the target executable. Explicit backend packages are registered
    // first so a mixed legacy bundle cannot shadow a more specific package.
    const platformRoot = resolve(this.modelSpaceRuntimeRoot, platform + '-' + architecture);
    for (const backend of ['cuda', 'rocm', 'vulkan', 'metal', 'cpu']) {
      await registerBundle(resolve(platformRoot, backend));
    }
    await registerBundle(platformRoot);

    const availableBackends = new Set(availableBundles.keys());
    const selection = selectModelSpaceRuntimeBackend(
      node?.capabilities || {},
      availableBackends,
    );
    const backend = selection.backend;
    const cacheKey = [platform, architecture, backend].join('/');
    const cached = backend ? this.modelSpaceRuntimeManifest.get(cacheKey) : null;
    if (cached) {
      return { statusCode: 200, body: cached.manifest, runtimeRoot: cached.root };
    }

    const selectedBundle = backend ? availableBundles.get(backend) : null;
    if (!selectedBundle) {
      const preferences = getModelSpaceRuntimeBackendPreferences(node?.capabilities || {});
      return {
        statusCode: 409,
        body: {
          success: false,
          error: 'runtime_not_available',
          message: 'House has no compatible inference runtime for ' + platform + '/' +
            architecture + '. No reported hardware backend or CPU fallback has a staged package.',
          house_platform: housePlatform,
          house_architecture: houseArchitecture,
          worker_platform: platform,
          worker_architecture: architecture,
          requested_backends: preferences,
          available_backends: [...availableBackends],
          selection_reason: selection.reason,
          host_runtime_backends: [...hostRuntimeBackends],
        },
      };
    }

    const root = selectedBundle.root;
    const binaryPath = selectedBundle.binaryPath;
    const runtimeVersion = selectedBundle.runtimeVersion;

    const roots = [
      { path: binaryPath, prefix: entrypoint },
      { path: resolve(root, 'house-runtime.json'), prefix: 'house-runtime.json' },
      { path: resolve(root, 'build', 'lib', 'ollama'), prefix: 'build/lib/ollama' },
      { path: resolve(root, 'lib', 'ollama'), prefix: 'lib/ollama' },
    ];
    const files = [];

    const collect = async (absolutePath, prefix) => {
      let info;
      try { info = await lstat(absolutePath); } catch { return; }
      if (info.isSymbolicLink()) return;
      if (info.isFile()) {
        const hash = createHash('sha256');
        const stream = createReadStream(absolutePath);
        for await (const chunk of stream) hash.update(chunk);
        files.push({
          path: prefix,
          size_bytes: info.size,
          sha256: hash.digest('hex'),
          executable: prefix === entrypoint && platform !== 'windows',
        });
        return;
      }
      if (!info.isDirectory()) return;
      const entries = await readdir(absolutePath, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const childPath = resolve(absolutePath, entry.name);
        const childPrefix = prefix + '/' + entry.name;
        if (entry.isDirectory()) await collect(childPath, childPrefix);
        else if (entry.isFile()) await collect(childPath, childPrefix);
      }
    };

    for (const item of roots) await collect(item.path, item.prefix);
    if (!files.some(file => file.path === entrypoint && file.executable === (platform !== 'windows'))) {
      return {
        statusCode: 503,
        body: { success: false, error: 'House inference runtime entrypoint could not be included in its manifest.' },
      };
    }
    files.sort((left, right) => left.path.localeCompare(right.path));
    const fingerprint = createHash('sha256')
      .update(files.map(file => file.path + ':' + file.size_bytes + ':' + file.sha256).join('\n'))
      .digest('hex')
      .slice(0, 24);
    const manifest = Object.freeze({
      success: true,
      protocol_version: 2,
      runtime_id: 'house-ollama-' + platform + '-' + architecture + '-' + backend + '-' + fingerprint,
      engine: 'house-ollama',
      platform,
      architecture,
      backend,
      runtime_version: runtimeVersion,
      selection_reason: selection.reason,
      entrypoint,
      files: Object.freeze(files),
      environment: Object.freeze({
        num_parallel: process.env.HOUSE_INFERENCE_NUM_PARALLEL || process.env.OLLAMA_NUM_PARALLEL || '1',
        context_length: process.env.HOUSE_INFERENCE_CONTEXT_LENGTH || null,
        flash_attention: process.env.HOUSE_INFERENCE_FLASH_ATTENTION || null,
        kv_cache_type: process.env.HOUSE_INFERENCE_KV_CACHE_TYPE || null,
      }),
    });
    this.modelSpaceRuntimeManifest.set(cacheKey, { manifest, root });
    return { statusCode: 200, body: manifest, runtimeRoot: root };
  }

  async #modelSpaceRuntimeFile(node, rawPath) {
    const manifestResult = await this.#modelSpaceRuntimeManifest(node);
    if (manifestResult.statusCode !== 200) return manifestResult;
    const relativePath = typeof rawPath === 'string' ? rawPath : '';
    const file = manifestResult.body.files.find(candidate => candidate.path === relativePath);
    if (!file) return { statusCode: 404, body: { success: false, error: 'Runtime file is not part of the House runtime manifest.' } };

    const root = manifestResult.runtimeRoot;
    if (typeof root !== 'string' || !root) {
      return { statusCode: 503, body: { success: false, error: 'House inference runtime root is unavailable.' } };
    }
    const fullPath = resolve(root, relativePath);
    if (fullPath === root || !fullPath.startsWith(root + sep)) {
      return { statusCode: 404, body: { success: false, error: 'Runtime file path is outside the House runtime bundle.' } };
    }
    try {
      const info = await lstat(fullPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== file.size_bytes) {
        return { statusCode: 409, body: { success: false, error: 'Runtime file changed after the manifest was created.' } };
      }
    } catch {
      return { statusCode: 404, body: { success: false, error: 'Runtime file is unavailable.' } };
    }

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(file.size_bytes),
        'Cache-Control': 'no-store',
      },
      stream: Readable.toWeb(createReadStream(fullPath)),
    };
  }

  #ownerSessionFromRequest(req) {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('house_owner_session='));
    return match ? match.slice('house_owner_session='.length) : null;
  }

  #userSessionFromRequest(req) {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('house_user_session='));
    return match ? match.slice('house_user_session='.length) : null;
  }

  /**
   * Read request body
   */
  async readRequestBody(req) {
    // Image-bearing conversation messages need room for bounded base64 data.
    // Keep every other endpoint at the original 1 MiB ceiling.
    const isConversationMessage = req.method === 'POST' &&
      /^\/api\/v1\/conversations\/[^/]+\/messages$/.test(new URL(req.url, 'http://localhost').pathname);
    const maxBodyBytes = isConversationMessage ? 12 * 1024 * 1024 : 1024 * 1024;
    return new Promise((resolve, reject) => {
      const chunks = [];
      let receivedBytes = 0;
      let settled = false;

      req.on('data', chunk => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > maxBodyBytes) {
          settled = true;
          chunks.length = 0;
          const error = new Error(`Request body exceeds the ${Math.ceil(maxBodyBytes / (1024 * 1024))} MiB limit`);
          error.statusCode = 413;
          error.publicMessage = error.message;
          reject(error);
          req.resume();
          return;
        }
        chunks.push(Buffer.from(chunk));
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          // Decode once after concatenation: decoding each network chunk
          // independently corrupts UTF-8 characters split across chunks.
          const body = new TextDecoder('utf-8', { fatal: true })
            .decode(Buffer.concat(chunks, receivedBytes));
          resolve(body ? JSON.parse(body) : null);
        } catch {
          const error = new Error('Request body must contain valid UTF-8 JSON');
          error.statusCode = 400;
          error.publicMessage = error.message;
          reject(error);
        }
      });

      req.on('aborted', () => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        const error = new Error('Request body was aborted by the client');
        error.code = 'request_body_aborted';
        error.statusCode = 400;
        error.publicMessage = error.message;
        reject(error);
      });

      req.on('error', error => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        reject(error);
      });
    });
  }


  #getManagedInferenceEndpoint() {
    const runtime = this.runtime;
    const supervisorStatus = runtime?.inferenceDaemonSupervisor?.getStatus?.() || null;
    if (runtime?.inferenceMode !== 'managed' ||
        typeof runtime.inferenceBaseUrl !== 'string' ||
        !runtime.inferenceBaseUrl.trim() ||
        (supervisorStatus && supervisorStatus.state !== 'running')) {
      return null;
    }
    return {
      baseUrl: runtime.inferenceBaseUrl.replace(/\/+$/, ''),
      supervisorStatus,
    };
  }

  async #getManagedInferenceModelInventory() {
    const endpoint = this.#getManagedInferenceEndpoint();
    if (!endpoint) return null;

    const discovery = await new OllamaModelDiscovery({
      baseUrl: endpoint.baseUrl,
      fetchImpl: this.managedInferenceFetch,
    }).discover();

    const configuredDefault = this.storage.getHouseSettings?.()?.default_model || '';
    const normalizeReference = value => String(value || '').trim().replace(/^ollama\//i, '');
    const defaultModels = new Set([
      normalizeReference(configuredDefault),
      normalizeReference(this.runtime?.model),
    ].filter(Boolean));
    const assignments = new Map();
    if (typeof this.storage.listResidents === 'function') {
      const firstPage = this.storage.listResidents({ page: 1, perPage: 200 });
      const pagination = firstPage?.pagination || {};
      const totalPages = Math.max(1, Number(pagination.total_pages) || 1);
      for (let page = 1; page <= totalPages; page += 1) {
        const result = page === 1 ? firstPage : this.storage.listResidents({ page, perPage: 200 });
        for (const resident of Array.isArray(result?.data) ? result.data : []) {
          const selected = normalizeReference(resident?.state?.configuration?.model);
          if (!selected) continue;
          const list = assignments.get(selected) || [];
          list.push(resident.name || resident.id || 'Unnamed resident');
          assignments.set(selected, list);
        }
      }
    }

    const models = discovery.models.map(model => {
      const assignedResidents = assignments.get(normalizeReference(model.name)) || [];
      const isDefault = defaultModels.has(normalizeReference(model.name));
      const blockers = [];
      if (model.loaded) blockers.push('Currently loaded in the inference daemon');
      if (isDefault) blockers.push('Configured as the default model for new residents');
      if (assignedResidents.length) blockers.push('Assigned to: ' + assignedResidents.join(', '));
      return {
        ...model,
        is_default: isDefault,
        assigned_residents: assignedResidents,
        removal_blockers: blockers,
        removable: blockers.length === 0,
      };
    });

    const pullStatus = await this.managedModelPullManager.getStatus();
    return {
      provider: 'house-ollama',
      managed: true,
      models_directory: endpoint.supervisorStatus?.models_directory || null,
      discovered_at: discovery.discovered_at,
      running_models_error: discovery.running_models_error || null,
      pull_in_progress: Boolean(pullStatus.active_job),
      pull_job: pullStatus.active_job || pullStatus.latest_job,
      models,
    };
  }

  /**
   * Route request to appropriate handler
   */
  async #routeRequest(method, pathname, query, body, headers = {}, principal = null) {
    if (method === 'GET' && (pathname.endsWith('/runtime') || pathname.endsWith('/runtime/file'))) {
      const manifestNodeId = workerNodeIdFromPath(pathname, 'runtime');
      const fileNodeId = workerNodeIdFromPath(pathname, 'runtime/file');
      const nodeId = manifestNodeId || fileNodeId;
      const bearer = normalizeWorkerBearer(headers);
      const authenticated = this.modelSpaceRegistry.authenticateNode(nodeId, bearer);
      if (!authenticated) return { statusCode: 404, body: { success: false, error: 'Worker node is unavailable or its credential is invalid.' } };
      if (!authenticated.enabled) return { statusCode: 403, body: { success: false, error: 'Worker node is disabled.' } };
      return manifestNodeId
        ? await this.#modelSpaceRuntimeManifest(authenticated)
        : await this.#modelSpaceRuntimeFile(authenticated, query?.path);
    }

    // Health check
    if (pathname === '/health' && method === 'GET') {
      return {
        statusCode: 200,
        body: await this.api.health(),
      };
    }

    // Public, read-only fingerprint used by the browser to detect stale UI
    // assets. It contains no owner or resident data.
    if (method === 'GET' && pathname === '/client-version') {
      try {
        return {
          statusCode: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
          body: { version: await getUiClientVersion() },
        };
      } catch (error) {
        console.error('Failed to calculate UI client version:', error);
        return { statusCode: 500, body: { error: 'Could not determine UI version' } };
      }
    }

    // Serve the small PNG favicon assets from the repository root.
    const faviconAssets = new Set(['/favicon-16x16.png', '/favicon-32x32.png', '/favicon-96x96.png']);
    if (method === 'GET' && faviconAssets.has(pathname)) {
      try {
        const favicon = await readFile(resolve(SERVER_SOURCE_DIR, '..', pathname.slice(1)));
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
          body: favicon,
        };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { statusCode: 404, body: { error: 'Favicon not found' } };
      }
    }

    // Static file serving for UI
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = await readFile(resolve(SERVER_SOURCE_DIR, '..', 'index.html'), 'utf-8');
        const version = await getUiClientVersion();
        // Give every browser module URL the exact source fingerprint. This
        // defeats stale module-map / intermediary cache entries even when a
        // browser shell or bootstrapper keeps the same page origin.
        const versionedHtml = html
          .replace('<head>', `<head>\n    <meta name="house-client-version" content="${version}">`)
          .replace('src="/src/ui/client.js"', `src="/src/ui/client.js?v=${version}"`);
        return {
          statusCode: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
          body: versionedHtml
        };
      } catch (error) {
        console.error('Failed to serve index.html:', error);
        return {
          statusCode: 500,
          body: { error: 'Failed to load UI' }
        };
      }
    }

    // Serve the workspace-selection persistence helper imported by the browser client.
    if (method === 'GET' && pathname === '/src/ui/active-workspace.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/active-workspace.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve UI active workspace helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI active workspace helper' } };
      }
    }

    // Serve the shared browser model-catalog helper as an ES module.
    if (method === 'GET' && pathname === '/src/ui/model-catalog.js') {
      try {
        const catalogScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/model-catalog.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: catalogScript
        };
      } catch (error) {
        console.error('Failed to serve UI model catalog module:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI model catalog' } };
      }
    }

    // Serve the relevance-first search helper used by Model Manager autocomplete.
    if (method === 'GET' && pathname === '/src/model-catalog-search.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'model-catalog-search.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve managed model catalog search helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load managed model catalog search helper' } };
      }
    }

    // Serve the shared interrupted-work count helpers used by both browser clients.
    if (method === 'GET' && pathname === '/src/ui/work-recovery-counts.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/work-recovery-counts.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve UI work-recovery helpers:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI work-recovery helpers' } };
      }
    }

    // Serve the per-tab human-interaction lease controller imported by the chat client.
    if (method === 'GET' && pathname === '/src/ui/human-interaction-lease.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/human-interaction-lease.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to load human interaction lease helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load human interaction lease helper' } };
      }
    }

    // Serve the shared host resource status formatter used by both browser clients.
    if (method === 'GET' && pathname === '/src/ui/host-resource-status.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/host-resource-status.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve host resource status helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load host resource status helper' } };
      }
    }

    // Serve the browser client module. Without this route the HTML loads,
    // but its module request receives a JSON 404, so none of the UI controls
    // are initialized and the resident list is never fetched.
    if (method === 'GET' && pathname === '/src/ui/client.js') {
      try {
        const clientScript = (await readFile(resolve(SERVER_SOURCE_DIR, 'ui/client.js'), 'utf-8'))
          .replace('from "./active-workspace.js"', `from "./active-workspace.js?v=${await getUiClientVersion()}"`)
          .replace('from "./model-catalog.js"', `from "./model-catalog.js?v=${await getUiClientVersion()}"`)
          .replace('from "../model-catalog-search.js"', `from "../model-catalog-search.js?v=${await getUiClientVersion()}"`)
          .replace('from "./work-recovery-counts.js"', `from "./work-recovery-counts.js?v=${await getUiClientVersion()}"`)
          .replace('from "./host-resource-status.js"', `from "./host-resource-status.js?v=${await getUiClientVersion()}"`)
          .replace('from "./human-interaction-lease.js"', 'from "./human-interaction-lease.js?v=' + await getUiClientVersion() + '"');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: clientScript
        };
      } catch (error) {
        console.error('Failed to serve UI client module:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI client' } };
      }
    }

    // API v1 routes
    if (pathname.startsWith('/api/v1/')) {
      const path = pathname.substring(8); // Remove '/api/v1/'


      // The only unauthenticated API v1 paths are the explicit worker protocol.
      // Enrollment keys are single-use; heartbeats require a node-scoped token.
      if (path === 'model-space/enroll' && method === 'POST') {
        try {
          const enrolled = this.modelSpaceRegistry.enroll(body || {});
          if (!enrolled) return { statusCode: 401, body: { success: false, error: 'Enrollment key is invalid, expired, already used, or revoked.' } };
          return { statusCode: 200, body: enrolled };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          console.error('[House Model Space] Worker enrollment failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Worker enrollment failed.' } };
        }
      }

      const workerHeartbeatMatch = path.match(/^model-space\/nodes\/([^/]+)\/heartbeat$/);
      if (workerHeartbeatMatch && method === 'POST') {
        const authorization = typeof headers?.authorization === 'string' ? headers.authorization : '';
        const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(authorization)?.[1] || '';
        try {
          const heartbeat = this.modelSpaceRegistry.heartbeat(workerHeartbeatMatch[1], bearer, body || {});
          if (!heartbeat) return { statusCode: 404, body: { success: false, error: 'Worker node is unavailable or its credential is invalid.' } };
          return { statusCode: 200, body: heartbeat };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          console.error('[House Model Space] Worker heartbeat failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Worker heartbeat failed.' } };
        }
      }

      // Owner-only Model Space administration. These routes never enter the
      // two-path worker allowlist above.
      if (path === 'model-space' && method === 'GET') {
        return { statusCode: 200, body: { success: true, data: this.modelSpaceRegistry.getSnapshot(), timestamp: new Date().toISOString() } };
      }

      if (path === 'model-space/enrollment-keys' && method === 'POST') {
        try {
          const expiresInSeconds = body?.expires_in_seconds === undefined ? 900 : body.expires_in_seconds;
          if (!Number.isSafeInteger(expiresInSeconds)) {
            return { statusCode: 400, body: { success: false, error: 'expires_in_seconds must be an integer between 60 and 3600.' } };
          }
          const key = this.modelSpaceRegistry.createEnrollmentKey({
            label: body?.label ?? '',
            expiresInSeconds,
          });
          return { statusCode: 201, body: { success: true, data: key, timestamp: new Date().toISOString() } };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          if (error?.code === 'MODEL_SPACE_KEY_LIMIT') return { statusCode: 409, body: { success: false, error: error.message } };
          console.error('[House Model Space] Enrollment-key creation failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Could not create a Model Space enrollment key.' } };
        }
      }

      const enrollmentKeyMatch = path.match(/^model-space\/enrollment-keys\/([^/]+)$/);
      if (enrollmentKeyMatch && method === 'DELETE') {
        try {
          const revoked = this.modelSpaceRegistry.revokeEnrollmentKey(enrollmentKeyMatch[1]);
          return revoked
            ? { statusCode: 200, body: { success: true, data: { revoked: true }, timestamp: new Date().toISOString() } }
            : { statusCode: 404, body: { success: false, error: 'Active enrollment key not found.' } };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          return { statusCode: 500, body: { success: false, error: 'Could not revoke the enrollment key.' } };
        }
      }

      const nodeActionMatch = path.match(/^model-space\/nodes\/([^/]+)\/(enable|disable|revoke)$/);
      if (nodeActionMatch && method === 'POST') {
        const [, nodeId, action] = nodeActionMatch;
        try {
          const changed = action === 'revoke'
            ? this.modelSpaceRegistry.revokeNode(nodeId)
            : this.modelSpaceRegistry.setNodeEnabled(nodeId, action === 'enable');
          return changed
            ? { statusCode: 200, body: { success: true, data: { node_id: nodeId, action }, timestamp: new Date().toISOString() } }
            : { statusCode: 404, body: { success: false, error: 'Active worker node not found.' } };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          console.error('[House Model Space] Node update failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Could not update the worker node.' } };
        }
      }

      // A per-tab lease tells House that a human is actively engaged with a
      // resident. It is scoped to the authenticated principal and exact
      // conversation/resident pair; the registry aggregates tabs and devices.
      if (path === 'human-interaction' && method === 'POST') {
        const registry = this.humanInteractionRegistry;
        if (!registry || !principal || !['owner', 'user'].includes(principal.kind)) {
          return { statusCode: 401, body: { success: false, error: 'Authentication required' } };
        }
        const action = body?.action;
        const leaseId = body?.lease_id;
        try {
          if (action === 'release') {
            const released = registry.release({ lease_id: leaseId, principal });
            if (released.released && released.active_leases === 0) {
              this.autonomyScheduler?.wakeResident?.(released.resident_id, { source: 'human_interaction_ended' });
            }
            return { statusCode: 200, body: { success: true, data: released, timestamp: new Date().toISOString() } };
          }
          if (action !== 'renew') {
            return { statusCode: 400, body: { success: false, error: 'Action must be renew or release' } };
          }
          const residentId = body?.resident_id;
          const conversationId = body?.conversation_id;
          const resident = typeof residentId === 'string' ? this.storage.getResident(residentId) : null;
          const conversation = typeof conversationId === 'string' ? this.storage.getConversation(conversationId) : null;
          if (!resident || resident.status !== 'active' || !conversation ||
              !this.storage.isConversationParticipant(conversationId, 'resident', residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident conversation not found' } };
          }
          if (principal.kind === 'user' &&
              (!this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId) ||
               !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId))) {
            return { statusCode: 404, body: { success: false, error: 'Resident conversation not found' } };
          }
          const lease = registry.renew({
            lease_id: leaseId,
            resident_id: residentId,
            conversation_id: conversationId,
            principal,
          });
          return { statusCode: 200, body: { success: true, data: lease, timestamp: new Date().toISOString() } };
        } catch (error) {
          const forbidden = /another principal/.test(error.message);
          return {
            statusCode: forbidden ? 403 : 400,
            body: { success: false, error: error.message, timestamp: new Date().toISOString() },
          };
        }
      }

      // Owner-only human account administration.
      if (path === 'users') {
        if (method === 'GET') {
          return { statusCode: 200, body: { success: true, data: this.storage.listHouseUsers(), timestamp: new Date().toISOString() } };
        }
        if (method === 'POST') {
          const user = this.storage.createHouseUser(body || {});
          const generated = createUserApiKey();
          const key = this.storage.createHouseUserApiKey({
            user_id: user.id, key_hash: generated.key_hash, key_prefix: generated.key_prefix,
            label: body?.key_label || 'Primary key',
          });
          return { statusCode: 201, body: { success: true, data: { user, key: { ...key, api_key: generated.key } }, timestamp: new Date().toISOString() } };
        }
      }
      {
        let match = path.match(/^users\/([^/]+)$/);
        if (match && method === 'PATCH') {
          const user = this.storage.setHouseUserStatus(match[1], body?.status);
          if (body?.status === 'disabled') this.userSessions.revokeUser(match[1]);
          return { statusCode: user ? 200 : 404, body: { success: Boolean(user), data: user, timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/api-keys$/);
        if (match && method === 'GET') {
          return {
            statusCode: 200,
            body: { success: true, data: this.storage.listHouseUserApiKeys(match[1]), timestamp: new Date().toISOString() },
          };
        }
        if (match && method === 'POST') {
          const user = this.storage.getHouseUser(match[1]);
          if (!user || user.status !== 'active') return { statusCode: 404, body: { success: false, error: 'Active user not found' } };
          const generated = createUserApiKey();
          const key = this.storage.createHouseUserApiKey({
            user_id: user.id, key_hash: generated.key_hash, key_prefix: generated.key_prefix,
            label: body?.label || 'Additional key',
          });
          return { statusCode: 201, body: { success: true, data: { ...key, api_key: generated.key }, timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/api-keys\/([^/]+)$/);
        if (match && method === 'DELETE') {
          const revoked = this.storage.revokeHouseUserApiKey(match[1], match[2]);
          if (revoked) this.userSessions.revokeUser(match[1]);
          return { statusCode: revoked ? 200 : 404, body: { success: revoked, data: { revoked, user_sessions_revoked: revoked }, timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/resident-access$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: { success: true, data: this.storage.listHouseUserResidentAccess(match[1]), timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/resident-access\/([^/]+)$/);
        if (match && method === 'PUT') {
          this.storage.grantHouseUserResidentAccess(match[1], match[2]);
          return { statusCode: 200, body: { success: true, data: this.storage.listHouseUserResidentAccess(match[1]), timestamp: new Date().toISOString() } };
        }
        if (match && method === 'DELETE') {
          const revoked = this.storage.revokeHouseUserResidentAccess(match[1], match[2]);
          return { statusCode: revoked ? 200 : 404, body: { success: revoked, data: { revoked }, timestamp: new Date().toISOString() } };
        }
      }

      if (path === 'users/available' && method === 'GET') {
        const residentIds = [...new Set(String(query.resident_ids || query.resident_id || '')
          .split(',').map(value => value.trim()).filter(Boolean))];
        if (principal?.kind === 'user' &&
            residentIds.some(id => !this.storage.isHouseUserGrantedResident(principal.subjectId, id))) {
          return { statusCode: 403, body: { success: false, error: 'You do not have access to every selected resident' } };
        }
        return {
          statusCode: 200,
          body: {
            success: true,
            data: this.storage.listEligibleHouseUsersForResidents(
              residentIds, principal?.kind === 'user' ? principal.subjectId : null,
            ),
            timestamp: new Date().toISOString(),
          },
        };
      }

      if (path === 'users/me' && method === 'GET' && principal?.kind === 'user') {
        const user = this.storage.getHouseUser(principal.subjectId);
        if (!user || user.status !== 'active') return { statusCode: 401, body: { success: false, error: 'User account is no longer active' } };
        return {
          statusCode: 200,
          body: {
            success: true,
            data: {
              user,
              residents: this.storage.listHouseUserResidentAccess(user.id),
              pending_invitations: this.storage.listPendingConversationInvitations(user.id),
            },
            timestamp: new Date().toISOString(),
          },
        };
      }
      if (path === 'conversations/invitations' && method === 'GET' && principal?.kind === 'user') {
        return { statusCode: 200, body: this.api.listUserConversationInvitations(principal.subjectId) };
      }
      {
        const invitationMatch = path.match(/^conversations\/([^/]+)\/invitations\/(accept|decline)$/);
        if (invitationMatch && method === 'POST' && principal?.kind === 'user') {
          const result = this.api.respondToUserConversationInvitation(
            principal.subjectId, invitationMatch[1], invitationMatch[2],
          );
          return { statusCode: result.success ? 200 : 404, body: result };
        }
        const createInviteMatch = path.match(/^conversations\/([^/]+)\/invitations$/);
        if (createInviteMatch && method === 'POST' && principal?.kind === 'user') {
          const result = this.api.inviteUserToConversation(
            principal.subjectId, createInviteMatch[1], body?.user_id,
          );
          return { statusCode: result.success ? 201 : 403, body: result };
        }
      }

      // Full diagnostic trace exports are owner-authenticated downloads. The
      // trace ID is resolved only against the in-memory trace buffer; no
      // caller-controlled filesystem path is accepted.
      {
        const match = path.match(/^diagnostics\/traces\/([0-9a-f-]{36})\/export$/i);
        if (match && method === 'GET') {
          const traceId = match[1];
          const serialized = houseDebug.exportTrace(traceId);
          if (!serialized) {
            return { statusCode: 404, body: { success: false, error: 'Diagnostic trace not found or expired' } };
          }
          return {
            statusCode: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': 'attachment; filename="house-trace-' + traceId + '.json"',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
            body: Buffer.from(serialized, 'utf8'),
          };
        }
      }


      if (path === 'tool-approvals' && method === 'GET') {
        return { statusCode: 200, body: { success: true, data: this.toolApprovalManager.listPending(), timestamp: new Date().toISOString() } };
      }
      {
        const prefix = 'tool-approvals/';
        const suffix = '/decision';
        if (path.startsWith(prefix) && path.endsWith(suffix) && method === 'POST') {
          const approvalId = path.slice(prefix.length, -suffix.length);
          const result = this.toolApprovalManager.decide(approvalId, body || {}, principal);
          return { statusCode: result.success ? 200 : 409, body: { ...result, timestamp: new Date().toISOString() } };
        }
      }


      // Read-only OllamaDB catalog access is independent of the local inference
      // daemon. Its API key remains inside the server-side catalog provider.
      if (path === 'inference/managed/catalog' && method === 'GET') {
        try {
          const data = query.refresh === 'true'
            ? await this.ollamaDbCatalog?.refresh?.({ force: true })
            : this.ollamaDbCatalog?.getCatalog?.() || {
              provider: 'ollamadb', popular_models: [], status: { configured: false },
            };
          return {
            statusCode: 200,
            body: { success: true, data, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'Could not load the cached OllamaDB catalog: ' + error.message } };
        }
      }

      if (path === 'inference/managed/catalog/search' && method === 'GET') {
        const search = typeof query.q === 'string' ? query.q.trim() : '';
        if (search.length > 100 || [...search].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
          return { statusCode: 400, body: { success: false, error: 'Catalog search text must be no longer than 100 characters and contain no control characters.' } };
        }
        try {
          const result = await this.ollamaDbCatalog.search(search);
          return {
            statusCode: 200,
            body: { success: true, data: result, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'OllamaDB model search failed: ' + error.message } };
        }
      }

      // Owner-only lifecycle management for the House-owned Ollama model store.
      // These routes fail closed in external-Ollama mode; they never mutate a
      // separately installed system Ollama service.
      if (path === 'inference/managed/models' && method === 'GET') {
        if (!this.#getManagedInferenceEndpoint()) {
          return {
            statusCode: 409,
            body: { success: false, error: 'The House-managed Ollama daemon is not running. Model management is unavailable while House uses external Ollama.' },
          };
        }
        try {
          return {
            statusCode: 200,
            body: {
              success: true,
              data: await this.#getManagedInferenceModelInventory(),
              timestamp: new Date().toISOString(),
            },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'Could not inspect the House model store: ' + error.message } };
        }
      }

      if (path === 'inference/managed/models/pull' && method === 'GET') {
        try {
          return {
            statusCode: 200,
            body: { success: true, data: await this.managedModelPullManager.getStatus(), timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 500, body: { success: false, error: 'Could not load model download status: ' + error.message } };
        }
      }

      const managedPullJobMatch = path.match(/^inference\/managed\/models\/pull\/([^/]+)(?:\/(cancel))?$/);
      if (managedPullJobMatch && managedPullJobMatch[2] === 'cancel' && method === 'POST') {
        try {
          const job = await this.managedModelPullManager.cancel(decodeURIComponent(managedPullJobMatch[1]));
          if (!job) return { statusCode: 404, body: { success: false, error: 'Model download job not found.' } };
          return { statusCode: 200, body: { success: true, data: { job }, timestamp: new Date().toISOString() } };
        } catch (error) {
          return { statusCode: 500, body: { success: false, error: 'Could not cancel the model download: ' + error.message } };
        }
      }
      if (managedPullJobMatch && !managedPullJobMatch[2] && method === 'GET') {
        try {
          const job = await this.managedModelPullManager.getJob(decodeURIComponent(managedPullJobMatch[1]));
          if (!job) return { statusCode: 404, body: { success: false, error: 'Model download job not found.' } };
          return { statusCode: 200, body: { success: true, data: { job }, timestamp: new Date().toISOString() } };
        } catch (error) {
          return { statusCode: 500, body: { success: false, error: 'Could not load the model download job: ' + error.message } };
        }
      }

      if (path === 'inference/managed/models/pull' && method === 'POST') {
        const endpoint = this.#getManagedInferenceEndpoint();
        if (!endpoint) {
          return {
            statusCode: 409,
            body: { success: false, error: 'The House-managed Ollama daemon is not running. Pulling models is unavailable while House uses external Ollama.' },
          };
        }
        const model = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/.test(model) || model.split('/').some(part => part === '..')) {
          return { statusCode: 400, body: { success: false, error: 'Enter a valid Ollama model name, such as qwen3.5:4b or namespace/model:tag.' } };
        }
        try {
          const job = await this.managedModelPullManager.start(model);
          return {
            statusCode: 202,
            body: { success: true, data: { job }, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          if (error.code === 'PULL_ALREADY_ACTIVE') {
            return {
              statusCode: 409,
              body: { success: false, error: error.message, data: { job: error.activeJob } },
            };
          }
          return { statusCode: 502, body: { success: false, error: 'Could not start the House model download: ' + error.message } };
        }
      }

      if (path === 'inference/managed/models/delete' && method === 'POST') {
        const endpoint = this.#getManagedInferenceEndpoint();
        if (!endpoint) {
          return {
            statusCode: 409,
            body: { success: false, error: 'The House-managed Ollama daemon is not running. Model removal is unavailable while House uses external Ollama.' },
          };
        }
        const model = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/.test(model) || model.split('/').some(part => part === '..')) {
          return { statusCode: 400, body: { success: false, error: 'A valid installed model name is required.' } };
        }
        const pullStatus = await this.managedModelPullManager.getStatus();
        if (pullStatus.active_job) {
          return { statusCode: 409, body: { success: false, error: 'Wait for the active model download to finish before removing a model.' } };
        }
        try {
          const inventory = await this.#getManagedInferenceModelInventory();
          if (inventory?.running_models_error) {
            return { statusCode: 503, body: { success: false, error: 'House Ollama could not confirm which models are loaded. Removal is blocked until that inventory is available.' } };
          }
          const selected = inventory?.models?.find(item => item.name === model);
          if (!selected) return { statusCode: 404, body: { success: false, error: 'That model is not installed in House Ollama.' } };
          if (!selected.removable) {
            return {
              statusCode: 409,
              body: { success: false, error: 'This model cannot be removed yet: ' + selected.removal_blockers.join('; '), data: selected },
            };
          }
          const response = await this.managedInferenceFetch(endpoint.baseUrl + '/api/delete', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ model }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            const detail = await response.json().catch(() => ({}));
            return { statusCode: 502, body: { success: false, error: detail.error || 'House Ollama could not remove the model (HTTP ' + response.status + ').' } };
          }
          return {
            statusCode: 200,
            body: { success: true, data: { model, removed: true }, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'Model removal failed: ' + error.message } };
        }
      }

      if (path === 'settings') {
        if (method === 'GET') return { statusCode: 200, body: this.api.getHouseSettings() };
        if (method === 'PATCH') return { statusCode: 200, body: this.api.updateHouseSettings(body) };
      }
      if (path === 'models' && method === 'GET') return { statusCode: 200, body: await this.api.listAvailableModels() };
      if (path === 'providers/ollama/models' && method === 'GET') {
        return {
          statusCode: 200,
          body: {
            success: true,
            data: await this.ollamaDiscovery.discover(),
            timestamp: new Date().toISOString(),
          },
        };
      }

      // Residents. Human users receive only explicitly granted residents.
      if (path === 'residents') {
        if (method === 'POST') return { statusCode: 201, body: await this.api.createResident(body) };
        if (method === 'GET' && principal?.kind === 'user') {
          const rows = this.storage.listResidentsForHouseUser(principal.subjectId);
          return {
            statusCode: 200,
            body: {
              success: true,
              data: { data: rows, pagination: { current_page: 1, total_pages: 1, total: rows.length, per_page: rows.length } },
              timestamp: new Date().toISOString(),
            },
          };
        }
        if (method === 'GET') return { statusCode: 200, body: await this.api.listResidents(query) };
      }

      // Owner-controlled runtime recovery is backed by House's durable provider-attempt journal.
      {
        const match = path.match(/^residents\/([^/]+)\/runtime-recovery(?:\/(cancel|reconcile|reconcile-legacy))?$/);
        if (match) {
          const [, residentId, action] = match;
          if (!action && method === 'GET') {
            return { statusCode: 200, body: await this.api.getResidentRuntimeRecovery(residentId) };
          }
          if (action === 'cancel' && method === 'POST') {
            const result = await this.api.cancelResidentRuntimeRecovery(residentId);
            return { statusCode: result.success ? 200 : 409, body: result };
          }
          if (action === 'reconcile' && method === 'POST') {
            const result = await this.api.reconcileResidentRuntimeRecovery(residentId, body || {});
            return { statusCode: result.success ? 200 : 409, body: result };
          }
          if (action === 'reconcile-legacy' && method === 'POST') {
            const result = await this.api.reconcileResidentLegacyProviderOutcomes(residentId, body || {});
            return { statusCode: result.success ? 200 : 409, body: result };
          }
        }
      }

      // Resident-scoped memory access. Reads respect resident grants; memory
      // governance through the owner UI is explicitly owner-only. Resident-side
      // edits use the authenticated resident capability tools instead.
      {
        const accessAllowed = residentId =>
          principal?.kind === 'owner' ||
          (principal?.kind === 'user' && this.storage.isHouseUserGrantedResident(principal.subjectId, residentId));
        const requireOwner = () => principal?.kind === 'owner';

        const historyMatch = path.match(/^residents\/([^/]+)\/memories\/([^/]+)\/history$/);
        if (historyMatch && method === 'GET') {
          const [, residentId, memoryId] = historyMatch;
          if (!accessAllowed(residentId)) return { statusCode: 404, body: { success: false, error: 'Memory not found' } };
          return { statusCode: 200, body: this.api.getResidentMemoryHistory(memoryId, residentId) };
        }

        const tagsMatch = path.match(/^residents\/([^/]+)\/memories\/([^/]+)\/tags$/);
        if (tagsMatch && method === 'POST') {
          const [, residentId, memoryId] = tagsMatch;
          if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to change memory organization' } };
          const result = this.api.manageResidentMemoryTags(residentId, memoryId, body?.action, body?.tags || []);
          return { statusCode: result.success ? 200 : 400, body: result };
        }

        const statusMatch = path.match(/^residents\/([^/]+)\/memories\/([^/]+)\/status$/);
        if (statusMatch && method === 'POST') {
          const [, residentId, memoryId] = statusMatch;
          if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to change memory status' } };
          if (!['active', 'disputed', 'archived', 'deleted'].includes(body?.status)) {
            return { statusCode: 400, body: { success: false, error: 'Unsupported memory status' } };
          }
          const result = this.api.setResidentMemoryStatus(memoryId, residentId, body.status, body.reason);
          return { statusCode: result.success ? 200 : 400, body: result };
        }

        const match = path.match(/^residents\/([^/]+)\/memories\/([^/]+)$/);
        if (match) {
          const [, residentId, memoryId] = match;
          if (!accessAllowed(residentId)) return { statusCode: 404, body: { success: false, error: 'Memory not found' } };
          if (method === 'GET') return { statusCode: 200, body: this.api.getMemory(memoryId, residentId) };
          if (method === 'PUT') {
            if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to revise a memory' } };
            const result = this.api.updateResidentMemory(memoryId, residentId, body || {});
            return { statusCode: result.success ? 200 : 400, body: result };
          }
          if (method === 'DELETE') {
            if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to delete a memory' } };
            const result = this.api.setResidentMemoryStatus(memoryId, residentId, 'deleted', 'Owner moved this memory to the deleted state.');
            return { statusCode: result.success ? 200 : 400, body: result };
          }
        }

        const retractLinkMatch = path.match(/^residents\/([^/]+)\/memory-links\/([^/]+)\/retract$/);
        if (retractLinkMatch && method === 'POST') {
          const [, residentId, linkId] = retractLinkMatch;
          if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to retract memory relationships' } };
          const result = this.api.retractResidentMemoryLink(residentId, linkId, body?.reason);
          return { statusCode: result.success ? 200 : 400, body: result };
        }

        const memoryLinksMatch = path.match(/^residents\/([^/]+)\/memory-links$/);
        if (memoryLinksMatch) {
          const residentId = memoryLinksMatch[1];
          if (!accessAllowed(residentId)) return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.listResidentMemoryLinks(residentId, query.memory_id || null) };
          }
          if (method === 'POST') {
            if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to link memories' } };
            const result = this.api.createResidentMemoryLink(residentId, body || {});
            return { statusCode: result.success ? 201 : 400, body: result };
          }
        }
      }

      // Resident-authored visual identity is House-owned. Owners retain full
      // proposal history; human users can review pending proposals only for
      // residents explicitly granted to their account.
      {
        const match = path.match(/^residents\/([^/]+)\/visual-identity$/);
        if (match && method === 'GET') {
          const residentId = match[1];
          if (principal?.kind === 'user') {
            if (!this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
              return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
            }
            const identity = this.api.getResidentVisualIdentity(residentId);
            if (!identity.success) return { statusCode: 404, body: identity };
            return {
              statusCode: 200,
              body: {
                ...identity,
                data: {
                  active_palette: identity.data.active_palette || null,
                  proposals: (identity.data.proposals || []).filter(item => item.status === 'pending'),
                  palette_library: identity.data.palette_library || [],
                },
              },
            };
          }
          return { statusCode: 200, body: this.api.getResidentVisualIdentity(residentId) };
        }
        const proposalMatch = path.match(/^residents\/([^/]+)\/visual-identity\/proposals\/([^/]+)\/decision$/);
        if (proposalMatch && method === 'POST') {
          const residentId = proposalMatch[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          if (principal?.kind !== 'owner' && principal?.kind !== 'user') {
            return { statusCode: 403, body: { success: false, error: 'Palette review is not permitted' } };
          }
          return {
            statusCode: 200,
            body: this.api.reviewResidentVisualPalette(residentId, proposalMatch[2], body || {}, principal),
          };
        }
        const paletteLibraryMatch = path.match(/^residents\/([^/]+)\/visual-identity\/library\/([^/]+)\/(activate|favorite|duplicate|update)$/);
        if (paletteLibraryMatch && method === 'POST') {
          const [, residentId, paletteId, action] = paletteLibraryMatch;
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          if (!['owner', 'user'].includes(principal?.kind)) {
            return { statusCode: 403, body: { success: false, error: 'Palette library access is not permitted' } };
          }
          const response = action === 'activate'
            ? this.api.activateResidentVisualPalette(residentId, paletteId)
            : action === 'favorite'
              ? this.api.setResidentVisualPaletteFavorite(residentId, paletteId, body || {})
              : action === 'duplicate'
                ? this.api.duplicateResidentVisualPalette(residentId, paletteId, body || {}, principal)
                : this.api.updateResidentVisualPalette(residentId, paletteId, body || {});
          return { statusCode: response.success ? 200 : 400, body: response };
        }
      }

      // Owner-readable resident lifecycle state and explicit lifecycle controls.
      {
        const match = path.match(/^residents\/([^/]+)\/lifecycle$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.getResidentLifecycle(match[1]) };
        }
        if (match && method === 'POST') {
          return { statusCode: 200, body: await this.api.controlResidentLifecycle(match[1], body || {}) };
        }
      }

      // Owner-controlled per-resident autonomy settings. Autonomy defaults OFF.
      {
        const match = path.match(/^residents\/([^/]+)\/autonomy$/);
        if (match) {
          if (method === 'GET') return { statusCode: 200, body: this.api.getResidentAutonomy(match[1]) };
          if (method === 'PATCH') return { statusCode: 200, body: this.api.updateResidentAutonomy(match[1], body || {}) };
        }
      }

      // Owner-controlled resident capability grants and revocations. This
      // route is protected by the existing owner-authenticated /api boundary.
      {
        let match = path.match(/^residents\/([^/]+)\/capabilities$/);
        if (match && method === 'GET') return { statusCode: 200, body: this.api.listResidentCapabilities(match[1]) };
        match = path.match(/^residents\/([^/]+)\/capabilities\/([a-z_]+)$/);
        if (match && method === 'PATCH') return { statusCode: 200, body: this.api.setResidentCapability(match[1], match[2], body || {}) };
      }

      // Owner-only inference usage telemetry. This returns numeric measurements
      // and model identifiers only; prompts and completions are never stored here.
      {
        const match = path.match(/^residents\/([^/]+)\/inference-usage$/);
        if (match && method === 'GET') {
          const residentId = match[1];
          if (!this.storage.getResident(residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found', timestamp: new Date().toISOString() } };
          }
          const summary = this.storage.getInferenceUsageSummary({ resident_id: residentId });
          const invocations = this.storage.listInferenceInvocations({
            resident_id: residentId,
            limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 100),
            offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
          });
          return { statusCode: 200, body: { success: true, data: { summary, invocations }, timestamp: new Date().toISOString() } };
        }
      }

      // House-owned resident agency records
      {
        let match = path.match(/^residents\/([^/]+)\/(goals|tasks|projects|activity)$/);
        if (match) {
          const [, residentId, collection] = match;
          const queryOptions = {
            status: query.status,
            goal_id: query.goal_id,
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          };
          if (collection === 'goals') {
            if (method === 'GET') return { statusCode: 200, body: this.api.listGoals(residentId, queryOptions) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createGoal(residentId, body) };
          }
          if (collection === 'tasks') {
            if (method === 'GET') return { statusCode: 200, body: this.api.listTasks(residentId, queryOptions) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createTask(residentId, body) };
          }
          if (collection === 'projects') {
            if (method === 'GET') return { statusCode: 200, body: this.api.listProjects(residentId) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createProject(residentId, body) };
          }
          if (collection === 'activity' && method === 'GET') {
            return { statusCode: 200, body: this.api.listAgencyActivity(residentId, queryOptions) };
          }
        }

        match = path.match(/^residents\/([^/]+)\/(goals|tasks)\/([^/]+)$/);
        if (match && method === 'PATCH') {
          const [, residentId, collection, recordId] = match;
          if (collection === 'goals') return { statusCode: 200, body: this.api.updateGoal(residentId, recordId, body) };
          if (collection === 'tasks') return { statusCode: 200, body: this.api.updateTask(residentId, recordId, body) };
        }
      }

      // House-owned resident relationships and membership-scoped shared conversations
      {
        let match = path.match(/^residents\/([^/]+)\/relationships$/);
        if (match) {
          if (method === 'GET') return { statusCode: 200, body: this.api.listRelationships(match[1]) };
          if (method === 'POST') return { statusCode: 201, body: this.api.createRelationship(match[1], body) };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations$/);
        if (match) {
          if (method === 'GET') return { statusCode: 200, body: this.api.listSharedConversations(match[1]) };
          if (method === 'POST') return { statusCode: 201, body: this.api.createSharedConversation(match[1], body) };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations\/([^/]+)$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.getSharedConversation(match[1], match[2]) };
        }
        if (match && method === 'PATCH' && body?.status === 'archived') {
          return { statusCode: 200, body: this.api.archiveSharedConversation(match[1], match[2]) };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations\/([^/]+)\/members\/([^/]+)$/);
        if (match && method === 'DELETE') {
          return {
            statusCode: 200,
            body: this.api.removeSharedConversationMember(match[1], match[2], match[3]),
          };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations\/([^/]+)\/messages$/);
        if (match) {
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.listSharedMessages(match[1], match[2], {
              limit: Math.min(Math.max(parseInt(query.limit) || 50, 1), 500),
              offset: Math.max(parseInt(query.offset) || 0, 0),
            }) };
          }
          if (method === 'POST') return { statusCode: 201, body: this.api.addSharedMessage(match[1], match[2], body) };
        }
      }

      // Owner-only cancellation for the active resident planning cycle.
      {
        const match = path.match(/^residents\/([^/]+)\/agency\/cycle\/cancel$/);
        if (match && method === 'POST') {
          const result = await this.api.cancelAgencyCycle(match[1]);
          return { statusCode: result.success ? 200 : 409, body: result };
        }
      }

      // Explicit owner-triggered resident agency cycle (never scheduled automatically)
      {
        const match = path.match(/^residents\/([^/]+)\/agency\/cycle$/);
        if (match && method === 'POST') {
          const result = await this.api.runAgencyCycle(match[1], body || {}, { idempotency_key: headers['idempotency-key'] });
          return { statusCode: result.code === 'AGENCY_CYCLE_IN_PROGRESS' ? 409 : 200, body: result };
        }
      }

      // Owner-only long-running work run inspection and lifecycle controls.
      {
        let match = path.match(/^residents\/([^/]+)\/work-runs$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.listResidentWorkRuns(match[1], {
            limit: Math.min(Math.max(parseInt(query.limit) || 50, 1), 200),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          }) };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)\/interjections$/);
        if (match && method === 'POST') {
          const result = await this.api.interjectResidentWorkRun(match[1], match[2], body || {});
          return {
            statusCode: result.success ? 202 : result.code === 'WORK_RUN_NOT_INTERJECTABLE' ? 409 : 400,
            body: result,
          };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)\/recovery$/);
        if (match && method === 'POST') {
          const result = await this.api.reconcileResidentWorkRunRecovery(match[1], match[2], body || {});
          return {
            statusCode: result.success ? 200 : [
              'HOUSE_EXECUTION_STILL_ACTIVE',
              'WORK_RUN_OUTCOMES_STILL_UNRESOLVED',
              'WORK_LEASE_STILL_ACTIVE',
              'WORK_LEASE_SETTLEMENT_FAILED',
            ].includes(result.code) ? 409 : 400,
            body: result,
          };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)$/);
        if (match && method === 'POST') {
          const result = await this.api.controlResidentWorkRun(match[1], match[2], body || {});
          return {
            statusCode: result.success ? 200 :
              ['WORK_RUN_BLOCKED_UNCERTAIN', 'WORK_RUN_NOT_PAUSABLE'].includes(result.code) ? 409 : 400,
            body: result,
          };
        }
      }

      // Owner-only interrupted-work review and checkpoint continuation.
      {
        let match = path.match(/^residents\/([^/]+)\/work-recovery$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.listResidentWorkRecovery(match[1], {
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          }) };
        }
        match = path.match(/^residents\/([^/]+)\/checkpoints\/([^/]+)\/archive$/);
        if (match && method === 'POST') {
          const result = await this.api.archiveResidentWorkCheckpoint(match[1], match[2], body || {});
          return { statusCode: result.success ? 200 : result.code === 'WORK_CHECKPOINT_NOT_ARCHIVABLE' ? 409 : 400, body: result };
        }
        match = path.match(/^residents\/([^/]+)\/checkpoints\/([^/]+)\/continue$/);
        if (match && method === 'POST') {
          const result = await this.api.continueResidentWorkFromCheckpoint(match[1], match[2], body || {});
          return { statusCode: result.success ? 202 : result.code === 'WORK_RECOVERY_BLOCKED' ? 409 : 400, body: result };
        }
      }

      // Durable resident work checkpoints
      {
        let match = path.match(/^residents\/([^/]+)\/checkpoints$/);
        if (match) {
          const [, residentId] = match;
          const queryOptions = {
            status: query.status,
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          };
          if (method === 'GET') return { statusCode: 200, body: this.api.listWorkCheckpoints(residentId, queryOptions) };
          if (method === 'POST') return { statusCode: 201, body: this.api.createWorkCheckpoint(residentId, body) };
        }
        match = path.match(/^residents\/([^/]+)\/checkpoints\/([^/]+)$/);
        if (match && method === 'PATCH') {
          return { statusCode: 200, body: this.api.updateWorkCheckpoint(match[1], match[2], body) };
        }
      }

      // Room Member operations (must come before generic rooms/ route)
      if (path.startsWith('residents/') && path.endsWith('/join-room') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/join-room'
        return { statusCode: 201, body: await this.api.joinRoom(id, body) };
      }

      if (path.startsWith('residents/') && path.endsWith('/leave-room') && method === 'POST') {
        const id = path.substring(10, path.length - 11); // Extract ID, excluding '/leave-room'
        return { statusCode: 200, body: await this.api.leaveRoom(id, body) };
      }

      if (path.startsWith('rooms/') && path.endsWith('/members') && method === 'GET') {
        const id = path.substring(6, path.length - 8); // Extract ID, excluding '/members'
        return { statusCode: 200, body: await this.api.listRoomMembers(id) };
      }

      if (path.startsWith('rooms/')) {
        const id = path.substring(6); // Extract ID (length of 'rooms/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getRoom(id) };
        }
      }

      // Resident experience timeline (must come before general residents/ route)
      if (path.startsWith('residents/') && path.endsWith('/experiences') && method === 'GET') {
        const match = path.match(/^residents\/([^/]+)\/experiences$/);
        if (match) {
          return {
            statusCode: 200,
            body: this.api.listExperiences(match[1], {
              limit: query.limit,
              offset: query.offset,
            }),
          };
        }
      }

      // Memory list and graph discovery are resident-scoped.
      if (path.startsWith('residents/') && path.includes('/memories')) {
        const match = path.match(/^residents\/([^/]+)\/memories$/);
        if (match && method === 'GET') {
          const residentId = match[1];
          const allowed = principal?.kind === 'owner' ||
            (principal?.kind === 'user' && this.storage.isHouseUserGrantedResident(principal.subjectId, residentId));
          if (!allowed) return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          return {
            statusCode: 200,
            body: this.api.listMemories(residentId, {
              type: query.type,
              status: query.status,
              search: query.search,
              limit: parseInt(query.limit) || 50,
              offset: parseInt(query.offset) || 0,
            }),
          };
        }
      }

      // Conversation discovery is scoped to the authenticated participant.
      if (path.startsWith('residents/') && path.includes('/conversations')) {
        const match = path.match(/^residents\/([^/]+)\/conversations$/);
        if (match && method === 'GET' && principal?.kind === 'user') {
          const residentId = match[1];
          if (!this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          return {
            statusCode: 200,
            body: this.api.listUserConversations(principal.subjectId, residentId, {
              limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 200),
              offset: Math.max(parseInt(query.offset) || 0, 0),
            }),
          };
        }
        if (match && method === 'GET') return { statusCode: 200, body: this.api.listConversations(match[1]) };
      }

      // Responses endpoint (must come before general residents/ route)
      if (path.startsWith('residents/') && path.endsWith('/responses')) {
        const match = path.match(/^residents\/([^/]+)\/responses$/);
        if (match) {
          const residentId = match[1];
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.getResponses(residentId, {
              conversation_id: query.conversation_id
            }) };
          }
        }
      }

      if (path.startsWith('residents/')) {
        // Check for shutdown negotiation endpoints first
        if (path.endsWith('/shutdown/ready') && method === 'POST') {
          const id = path.substring(10, path.length - 15); // Extract ID, excluding '/shutdown/ready'
          return { statusCode: 200, body: this.api.residentShutdownReady(id) };
        }

        // Lifecycle transitions have dedicated endpoints; generic PATCH
        // cannot change status or bypass runtime cleanup.
        const activateMatch = path.match(/^residents\/([^/]+)\/activate$/);
        if (activateMatch && method === 'POST') {
          return { statusCode: 200, body: await this.api.activateResident(activateMatch[1]) };
        }

        // Check for deactivate endpoint first (must be before ID extraction)
        if (path.endsWith('/deactivate') && method === 'POST') {
          const id = path.substring(10, path.length - 11); // Extract ID, excluding '/deactivate'
          return { statusCode: 200, body: await this.api.deactivateResident(id, body) };
        }

        const id = path.substring(10); // Extract ID (length of 'residents/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getResident(id) };
        }
        if (method === 'PATCH') {
          return { statusCode: 200, body: await this.api.updateResident(id, body) };
        }
        if (method === 'DELETE') {
          return { statusCode: 200, body: await this.api.deleteResident(id) };
        }
      }

      // Shutdown negotiation endpoints
      if (path === '/shutdown/ready' && method === 'GET') {
        return { statusCode: 200, body: this.api.allResidentsShutdownReady() };
      }

      // Heartbeat endpoints
      if (path.startsWith('residents/') && path.endsWith('/heartbeat') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/heartbeat'
        return { statusCode: 200, body: this.api.residentHeartbeat(id) };
      }

      // Crash recovery endpoints
      if (path === '/residents/crash-recovery' && method === 'GET') {
        return { statusCode: 200, body: this.api.getCrashRecoveryList() };
      }

      if (method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/crash-recovery\/cleared$/);
        if (match) {
          return { statusCode: 200, body: this.api.clearCrashRecovery(match[1]) };
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/message') && method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/message$/);
        if (match) {
          const residentId = match[1];
          return {
            statusCode: 201,
            body: await this.api.sendResidentMessage(residentId, body, { idempotency_key: headers['idempotency-key'] })
          };
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/generate') && method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/generate$/);
        if (match) {
          const residentId = match[1];
          return { 
            statusCode: 200, 
            body: await this.api.generateMessage(residentId, body, { idempotency_key: headers['idempotency-key'] })
          };
        }
      }

      // Shared conversation snapshot for every connected House client.
      if (path.startsWith('conversations/') && path.endsWith('/state') && method === 'GET') {
        const match = path.match(/^conversations\/([^/]+)\/state$/);
        if (match) {
          const conversationId = match[1];
          if (principal?.kind === 'user') {
            if (!this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
              return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
            }
            this.storage.markConversationRead(conversationId, 'user', principal.subjectId);
          }
          const result = this.api.getConversationState(conversationId, {
            limit: parseInt(query.limit) || 100,
            ...(query.offset !== undefined ? { offset: parseInt(query.offset) || 0 } : {}),
          });
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Read-only native capability execution journal for a turn in this conversation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/tool-calls$/);
        if (match && method === 'GET') {
          const result = this.api.listConversationTurnToolCalls(match[1], match[2]);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Owner reconciliation is append-only evidence, never a retry or journal-state mutation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/tool-calls\/([^/]+)\/reviews$/);
        if (match && method === 'POST') {
          const result = await this.api.recordConversationTurnToolCallReview(
            match[1], match[2], match[3], body,
          );
          return { statusCode: result.success ? 201 : 400, body: result };
        }
      }

      // Owner cancellation is scoped to a durable House turn inside its conversation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/cancel$/);
        if (match && method === 'POST') {
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, match[1])) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const result = await this.api.cancelConversationTurn(match[1], match[2]);
          return { statusCode: result.success ? 200 : 409, body: result };
        }
      }

      // Persistent conversation image bytes are served only within their
      // owning conversation/message relationship and inherit owner API auth.
      {
        const match = path.match(/^conversations\/([^/]+)\/messages\/([^/]+)\/attachments\/([^/]+)$/);
        if (match && method === 'GET') {
          const [, conversationId, messageId, attachmentId] = match;
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation attachment not found' } };
          }
          const attachment = this.storage.getConversationAttachment(conversationId, messageId, attachmentId);
          if (!attachment) return { statusCode: 404, body: { success: false, error: 'Conversation attachment not found' } };
          return {
            statusCode: 200,
            headers: {
              'Content-Type': attachment.mime_type,
              'Content-Length': String(attachment.byte_size),
              'Cache-Control': 'private, max-age=31536000, immutable',
              'X-Content-Type-Options': 'nosniff',
            },
            body: Buffer.from(attachment.data),
          };
        }
      }

      // Conversation messages endpoints
      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'POST') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = match[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const result = await this.api.addConversationMessage(conversationId, body, {
            idempotency_key: headers['idempotency-key'],
            actor: principal,
            targetResidentId: body?.target_resident_id || null,
          });
          return {
            statusCode: result.success ? 201 : result.code === 'PROVIDER_OUTCOME_UNCERTAIN' ? 409 : 400,
            body: result,
          };
        }
      }

      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'GET') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = match[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          if (principal?.kind === 'user') this.storage.markConversationRead(conversationId, 'user', principal.subjectId);
          return { statusCode: 200, body: this.api.listConversationMessages(conversationId, {
            limit: parseInt(query.limit) || 50,
            offset: parseInt(query.offset) || 0,
          }) };
        }
      }

      // Rooms
      if (path === 'rooms') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createRoom(body) };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: await this.api.listRooms(query.type || null) };
        }
      }

      // Memories
      if (path === 'memories') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createMemory(body) };
        }
      }

      if (path.startsWith('memories/')) {
        const id = path.substring(9); // Extract ID (length of 'memories/')
        if (principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'Owner access is required for unscoped memory access' } };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getMemory(id) };
        }
        if (method === 'DELETE') {
          const result = this.api.deleteMemory(id, null, 'Owner moved this memory to the deleted state.');
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Create private human conversations or owner-managed resident conversations.
      if (path === 'conversations' && method === 'POST') {
        if (principal?.kind === 'user') {
          const result = this.api.createUserConversation(principal.subjectId, body || {});
          return { statusCode: result.success ? 201 : 400, body: result };
        }
        return { statusCode: 201, body: this.api.createConversation(body) };
      }
      {
        const participantMatch = path.match(/^conversations\/([^/]+)\/participants$/);
        if (participantMatch && method === 'GET') {
          const conversationId = participantMatch[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          return {
            statusCode: 200,
            body: { success: true, data: this.storage.getConversationParticipants(conversationId), timestamp: new Date().toISOString() },
          };
        }
      }

      if (path.startsWith('conversations/')) {
        const id = path.substring(14); // Extract ID (length of 'conversations/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getConversation(id) };
        }
      }

      // Room Member operations
      if (path.startsWith('residents/') && path.endsWith('/join-room') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/join-room'
        return { statusCode: 201, body: this.api.joinRoom(id, body) };
      }

      if (path.startsWith('residents/') && path.endsWith('/leave-room') && method === 'POST') {
        const id = path.substring(10, path.length - 11); // Extract ID, excluding '/leave-room'
        return { statusCode: 200, body: this.api.leaveRoom(id, body) };
      }

      // Runtime Integration operations
      if (path.startsWith('residents/') && path.endsWith('/runtime-attach') && method === 'POST') {
        const id = path.substring(10, path.length - 15); // Extract ID, excluding '/runtime-attach'
        return { statusCode: 200, body: await this.api.attachRuntime(id, { ...body, serverInstance: { runtime: this.runtime } }) };
      }

      if (path.startsWith('residents/') && path.endsWith('/runtime-detach') && method === 'POST') {
        const id = path.substring(10, path.length - 15); // Extract ID, excluding '/runtime-detach'
        return { statusCode: 200, body: await this.api.detachRuntime(id) };
      }

      // Debug routes (removed)
      // The room member routes are now before the generic rooms/ route
    }

    // Tools API routes
    if (pathname.startsWith('/api/tools/')) {
      const path = pathname.substring(11); // Remove '/api/tools/'

      // Resident-authored proposals are separate from executable tool records.
      // These review endpoints inherit the owner-only /api authentication boundary.
      if (path === 'proposals' && method === 'GET') {
        return {
          statusCode: 200,
          body: { proposals: this.toolRegistry.getToolProposals({
            status: query.status,
            residentId: query.residentId,
          }) },
        };
      }

      const proposalReviewMatch = path.match(/^proposals\/([^/]+)\/review$/);
      if (proposalReviewMatch && method === 'POST') {
        try {
          const proposal = await this.toolRegistry.reviewToolProposal(
            decodeURIComponent(proposalReviewMatch[1]),
            {
              decision: body?.decision,
              reviewNote: body?.reviewNote ?? null,
              reviewerOwnerId: principal?.kind === 'owner' ? principal.subjectId : null,
            },
          );
          if (!proposal) return { statusCode: 404, body: { error: 'Tool proposal not found' } };
          return { statusCode: 200, body: { proposal } };
        } catch (error) {
          return { statusCode: 400, body: { error: error.message } };
        }
      }

      if (path.startsWith('proposals/') && method === 'GET') {
        const proposalId = decodeURIComponent(path.substring('proposals/'.length));
        const proposal = this.toolRegistry.getToolProposal(proposalId);
        if (!proposal) return { statusCode: 404, body: { error: 'Tool proposal not found' } };
        return { statusCode: 200, body: { proposal } };
      }

      // Handle tool-specific routes
      if (path === 'tools') {
        if (method === 'GET') {
          return { statusCode: 200, body: { tools: this.toolRegistry.getAllTools() } };
        }
        if (method === 'POST') {
          try {
            const tool = await this.toolRegistry.createTool(body);
            return { statusCode: 201, body: { tool } };
          } catch (error) {
            return { statusCode: 400, body: { error: error.message } };
          }
        }
      }

      if (path === 'tools/builtin' && method === 'GET') {
        const tools = this.toolRegistry.getBuiltinTools();
        return { statusCode: 200, body: { tools } };
      }

      if (path === 'tools/available' && method === 'GET') {
        const { residentId } = query;
        const tools = this.toolExecutor.getAvailableTools(residentId || null);
        return { statusCode: 200, body: { tools } };
      }

      if (path === 'tools/stats' && method === 'GET') {
        return { statusCode: 200, body: this.toolExecutor.getStats() };
      }

      if (path.startsWith('tools/')) {
        const toolId = path.substring(6); // Extract tool ID
        if (method === 'GET') {
          const tool = this.toolRegistry.getTool(toolId);
          if (!tool) {
            return { statusCode: 404, body: { error: 'Tool not found' } };
          }
          return { statusCode: 200, body: { tool } };
        }
        if (method === 'PUT') {
          const tool = await this.toolRegistry.updateTool(toolId, body);
          if (!tool) {
            return { statusCode: 404, body: { error: 'Tool not found' } };
          }
          return { statusCode: 200, body: { tool } };
        }
        if (method === 'DELETE') {
          const deleted = await this.toolRegistry.deleteTool(toolId);
          if (!deleted) {
            return { statusCode: 404, body: { error: 'Tool not found' } };
          }
          return { statusCode: 200, body: { success: true } };
        }
      }

      if (path.startsWith('tools/') && path.includes('/execute') && method === 'POST') {
        const toolId = path.substring(6, path.length - 8); // Extract tool ID
        const { residentId } = body;
        try {
          const result = await this.toolExecutor.executeTool(toolId, body.args || {}, residentId);
          return { statusCode: 200, body: result };
        } catch (error) {
          return { statusCode: 400, body: { error: error.message } };
        }
      }

      if (path === 'tools/available' && method === 'GET') {
        const { residentId } = query;
        const tools = this.toolExecutor.getAvailableTools(residentId || null);
        return { statusCode: 200, body: { tools } };
      }

      if (path === 'tools/stats' && method === 'GET') {
        const stats = this.toolExecutor.getStats();
        return { statusCode: 200, body: stats };
      }

      if (path === 'tools/builtin' && method === 'GET') {
        const tools = this.toolRegistry.getBuiltinTools();
        return { statusCode: 200, body: { tools } };
      }
    }

    // Actions API routes
    if (pathname.startsWith('/api/actions/')) {
      const path = pathname.substring(13); // Remove '/api/actions/'

      if (path === 'schedules') {
        if (method === 'GET') {
          return { statusCode: 200, body: { schedules: this.scheduleRegistry.getAllSchedules() } };
        }
        if (method === 'POST') {
          try {
            const schedule = await this.scheduleRegistry.createSchedule(body);
            return { statusCode: 201, body: { schedule } };
          } catch (error) {
            return { statusCode: 400, body: { error: error.message } };
          }
        }
      }

      if (path === 'schedules/stats' && method === 'GET') {
        return { statusCode: 200, body: this.actionScheduler.getStats() };
      }

      const scheduleMatch = path.match(/^schedules\/([^/]+)(?:\/(enable|disable|trigger))?$/);
      if (scheduleMatch) {
        const [, scheduleId, operation] = scheduleMatch;

        if (!operation && method === 'GET') {
          const schedule = this.scheduleRegistry.getSchedule(scheduleId);
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { schedule } };
        }
        if (!operation && method === 'PUT') {
          const schedule = await this.scheduleRegistry.updateSchedule(scheduleId, body);
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { schedule } };
        }
        if (!operation && method === 'DELETE') {
          const deleted = await this.scheduleRegistry.deleteSchedule(scheduleId);
          if (!deleted) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { success: true } };
        }
        if (method === 'PATCH' && (operation === 'enable' || operation === 'disable')) {
          const schedule = await this.scheduleRegistry.updateSchedule(scheduleId, {
            enabled: operation === 'enable',
          });
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { schedule } };
        }
        if (method === 'PATCH' && operation === 'trigger') {
          const schedule = this.scheduleRegistry.getSchedule(scheduleId);
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          try {
            const result = await this.actionScheduler.triggerSchedule(schedule);
            return { statusCode: ['SCHEDULE_ALREADY_RUNNING', 'SCHEDULE_OUTCOME_UNCERTAIN', 'SCHEDULE_NOT_TRIGGERABLE'].includes(result.code) ? 409 : 200, body: result };
          } catch (error) {
            return { statusCode: 500, body: { error: error.message } };
          }
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/schedules') && method === 'GET') {
        const match = path.match(/^residents\/([^/]+)\/schedules$/);
        if (match) {
          const residentId = match[1];
          const schedules = this.scheduleRegistry.getSchedulesForResident(residentId);
          return { statusCode: 200, body: { schedules } };
        }
      }

      if (path === 'schedules/stats' && method === 'GET') {
        const stats = this.actionScheduler.getStats();
        return { statusCode: 200, body: stats };
      }
    }

    // Default: 404 Not Found
    return {
      statusCode: 404,
      body: {
        success: false,
        error: 'Not found',
        timestamp: new Date().toISOString(),
      },
    };
  }
}

// Create and export a singleton server instance
export const houseServer = new HouseServer();

// Main entry point (ES module)
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('src/server.js')) {
  // Parse command line arguments
  const args = process.argv.slice(2);
  const options = { port: Number(process.env.HOUSE_PORT || 8000), host: process.env.HOUSE_HOST || '127.0.0.1' };
  
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--debug') {
      options.debug = true;
    } else if (args[i].startsWith('--debug=')) {
      options.debugCategories = args[i].slice('--debug='.length);
    } else if (args[i] === '--port' && args[i + 1]) {
      options.port = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--data-dir' && args[i + 1]) {
      options.dataDir = args[i + 1];
      i++;
    } else if (args[i] === '--runtime-model' && args[i + 1]) {
      options.runtime = options.runtime || {};
      options.runtime.model = args[i + 1];
      i++;
    }
  }
  
  // Enable before constructing the server so startup is observable.
  if (options.debugCategories !== undefined) houseDebug.setCategories(options.debugCategories);
  else if (options.debug) houseDebug.setEnabled(true);
  // Otherwise retain the logger configuration loaded from HOUSE_DEBUG.
  houseDebug.log('server', 'process_start', { node_version: process.version, platform: process.platform, debug_enabled: houseDebug.enabled });
  const server = new HouseServer(options);
  try {
    await server.start();
    houseDebug.log('server', 'listening', { host: server.host, port: server.port });
  } catch (error) {
    houseDebug.error('server', 'startup_failed', error);
    throw error;
  }
}
));
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

function watchUiAssets(onChange) {
  const directories = [
    resolve(SERVER_SOURCE_DIR, '..'),
    SERVER_SOURCE_DIR,
    resolve(SERVER_SOURCE_DIR, 'ui'),
  ];
  let lastVersion = null;
  let debounce = null;
  let closed = false;
  const watchers = directories.map(directory => watch(directory, { persistent: false }, () => {
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
      if (closed) return;
      try {
        const nextVersion = await getUiClientVersion();
        if (lastVersion && nextVersion !== lastVersion) onChange(nextVersion);
        lastVersion = nextVersion;
      } catch (error) {
        console.warn('[House UI updates] Could not refresh asset fingerprint:', error.message);
      }
    }, 180);
    debounce.unref?.();
  }));
  void getUiClientVersion().then(version => { lastVersion = version; }).catch(error => {
    console.warn('[House UI updates] Initial asset fingerprint unavailable:', error.message);
  });
  return () => {
    closed = true;
    clearTimeout(debounce);
    for (const watcher of watchers) watcher.close();
  };
}

// Load ~/.config/the-house/server.env before the exported singleton or any
// subsequently constructed server reads process.env.
const houseConfiguration = loadHouseConfiguration();
const houseFileLogger = new HouseFileLogger({ directoryPath: houseConfiguration.directoryPath });
// Apply HOUSE_DEBUG after server.env has been loaded.
houseDebug.configure(process.env.HOUSE_DEBUG);

export class HouseServer {
  /**
   * @param {Object} options - Server options
   * @param {number} options.port - Port to listen on
   * @param {string} options.dataDir - Data directory for database
   * @param {string} options.databasePath - Full path to database file (overrides dataDir)
   * @param {Object} options.runtime - Runtime integration options
   * @param {string} options.runtime.model - Model to use for House-native runtime agents
   * @param {number} options.maxConcurrentInference - Maximum whole resident turns admitted at once (default: 1)
   * @param {string} options.workspaceRoot - Resident workspace root for bounded inspection and owner-approved file changes (default: HOUSE_WORKSPACE_ROOT or the House repository root)
   */
  constructor(options = {}) {
    if (options.debugCategories !== undefined) houseDebug.setCategories(options.debugCategories);
    else if (options.debug !== undefined) houseDebug.configure(options.debug);
    houseDebug.log('server', 'constructed', { port: options.port ?? 8000, runtime_profile: options.runtimeProfile ?? 'house-text' });
    this.fileLogger = options.fileLogger || houseFileLogger;
    this.fileLoggingEnabled = options.fileLoggingEnabled === undefined
      ? shouldEnableHouseFileLogging()
      : options.fileLoggingEnabled === true;
    this.port = options.port ?? Number(process.env.HOUSE_PORT || 8000);
    this.host = options.host || process.env.HOUSE_HOST || '127.0.0.1';
    this.tlsKeyFile = options.tlsKeyFile || process.env.HOUSE_TLS_KEY_FILE || null;
    this.tlsCertFile = options.tlsCertFile || process.env.HOUSE_TLS_CERT_FILE || null;
    // Explicit constructor options let isolated tests and embedded callers
    // opt out of environment-level TLS without mutating process.env.
    this.tlsEnabled = options.tlsEnabled ?? (process.env.HOUSE_TLS_ENABLED === 'true');
    if (this.tlsEnabled && (!this.tlsKeyFile || !this.tlsCertFile)) {
      throw new Error('HTTPS requires both HOUSE_TLS_KEY_FILE and HOUSE_TLS_CERT_FILE.');
    }
    this.allowInsecureRemote = options.allowInsecureRemote ??
      process.env.HOUSE_ALLOW_INSECURE_REMOTE === 'true';
    if (!isLoopbackBindHost(this.host) && !this.tlsEnabled && !this.allowInsecureRemote) {
      throw new Error(
        'House refuses a non-loopback HTTP bind by default because owner credentials and session traffic would be unencrypted. ' +
        'Configure HOUSE_TLS_KEY_FILE and HOUSE_TLS_CERT_FILE, bind behind a trusted HTTPS reverse proxy, or explicitly set HOUSE_ALLOW_INSECURE_REMOTE=true only on a trusted network.'
      );
    }
    if (!isLoopbackBindHost(this.host)) {
      console.warn(this.tlsEnabled
        ? '[House security] HTTPS listener enabled on a non-loopback interface.'
        : '[House security] Non-loopback HTTP binding explicitly enabled without TLS; protect this interface with a trusted network boundary.');
    }
    this.secureCookies = options.secureCookies ?? process.env.HOUSE_COOKIE_SECURE === 'true';
    this.ownerApiKey = options.ownerApiKey ?? process.env.HOUSE_OWNER_API_KEY ?? null;
    this.ownerSessions = new OwnerSessionStore();
    this.userSessions = new UserSessionStore();
    this.loginRateLimiter = new LoginRateLimiter();
    this.modelSpaceEnrollmentRateLimiter = new LoginRateLimiter({ maxFailures: 8 });
    this.dataDir = options.dataDir || './data';
    // Use explicit databasePath if provided, otherwise construct from dataDir
    const databasePath = options.databasePath || resolve(this.dataDir, 'house.db');
    this.storage = new DatabaseStorage(databasePath);
    this.modelSpaceRegistry = new ModelSpaceRegistry({ storage: this.storage });
    this.residentSpaces = new ResidentSpaces({ dataDir: this.dataDir });
    this.eventBus = options.eventBus || new HouseEventBus({ storage: this.storage });
    this.eventStreams = new Set();
    this.uiAssetWatcher = null;
    this.humanInteractionRegistry = new HumanInteractionRegistry();
    this.api = new HouseAPI(this.storage, {
      runtime: null,
      eventBus: this.eventBus,
      humanInteractionRegistry: this.humanInteractionRegistry,
      operationalSettings: houseConfiguration.settingsStore,
      secretSettings: houseConfiguration.secretStore,
    }); // Runtime will be set in initialize()
    this.server = null;
    this.listenerClosePromise = null;
    this.isInitialized = false;
    this.isRunning = false;
    this.activeRequests = 0;
    this.shuttingDown = false;
    this.shutdownIncomplete = false;
    this.signalHandlers = null;
    this.startPromise = null;
    this.shutdownRequested = false;
    this.shutdownSignalCount = 0;
    this.forceExitImpl = options.forceExitImpl || (code => process.exit(code));
    this.exitImpl = options.exitImpl || (code => process.exit(code));
    this.shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 30_000;

    // Runtime integration (House-native runtime)
    this.runtimeAdapter = options.runtimeAdapter || null;
    // A supplied adapter is not considered an owned runtime until its
    // House contract has been validated during initialize().
    this.runtime = null;
    this.orphanedInferenceSupervisor = null;
    this.runtimeFactory = options.runtimeFactory || createDefaultRuntimeAdapter;
    this.runtimeProfile = options.runtimeProfile ?? 'house-text';
    // An explicit native-model override wins; otherwise the persisted House default model is authoritative.
    // Leave this null so createDefaultRuntimeAdapter can fall back to runtimeModel.
    this.nativeModel = options.nativeModel ?? process.env.HOUSE_NATIVE_MODEL ?? null;
    this.runtimeModel = options.runtime?.model || 'ollama/qwen3:0.6b';
    // Whole-turn inference admission limit; default remains conservative until
    // resource measurements justify allowing multiple resident turns at once.
    this.maxConcurrentInference = options.maxConcurrentInference ?? Number(process.env.HOUSE_MAX_CONCURRENT_INFERENCE ?? 1);
    this.inferenceIdleTimeoutMs = options.inferenceIdleTimeoutMs ?? Number(process.env.HOUSE_INFERENCE_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000);
    this.inferenceScheduler = new InferenceScheduler({ maxConcurrent: this.maxConcurrentInference });
    this.turnCoordinator = new HouseTurnCoordinator({ inferenceScheduler: this.inferenceScheduler });
    this.api.turnCoordinator = this.turnCoordinator;
    this.api.inferenceScheduler = this.inferenceScheduler;
    this.api.onOperationalSettingsUpdated = (settings, updates = {}) => {
      this.maxConcurrentInference = settings.max_concurrent_inference;
      this.inferenceIdleTimeoutMs = settings.inference_idle_timeout_ms;
      try {
        const wasHudActive = this.terminalHud?.active === true;
        this.terminalHud?.updateSettings?.(settings);
        if (!wasHudActive && updates.terminal_hud_enabled === true) this.terminalHud?.start?.();
      } catch (error) {
        try { this.terminalHud?.stop?.(); } catch {}
        console.warn('[House terminal HUD] Could not apply updated settings:', error?.message || error);
      }
    };
    this.ollamaDiscoveryOptions = options.ollama || {};
    this.ollamaDiscoveryInjected = Boolean(options.ollamaDiscovery);
    this.ollamaDiscovery = options.ollamaDiscovery || new OllamaModelDiscovery(this.ollamaDiscoveryOptions);
    this.managedInferenceFetch = options.managedInferenceFetch || globalThis.fetch;
    this.managedModelPullManager = options.managedModelPullManager || new ManagedModelPullManager({
      persistencePath: resolve(this.dataDir, 'inference', 'managed-model-pulls.json'),
      fetchImpl: (...args) => this.managedInferenceFetch(...args),
      getEndpoint: () => this.#getManagedInferenceEndpoint(),
      onError: error => console.warn('[House model manager] Could not persist pull state:', error.message),
      progressStallTimeoutMs: Number(process.env.HOUSE_MODEL_PULL_STALL_TIMEOUT_MS || 180_000),
      onEvent: event => {
        const job = event?.job || {};
        const progress = job.progress || {};
        const total = Number(progress.total);
        const completed = Number(progress.completed);
        const percent = Number.isFinite(total) && total > 0 && Number.isFinite(completed)
          ? ` (${(completed / total * 100).toFixed(1)}%)`
          : '';
        const status = String(progress.status || job.status || event?.type || 'unknown');
        const messages = {
          started: `Starting Ollama pull for ${job.model || 'unknown model'}.`,
          progress: `Ollama pull ${job.model || 'unknown model'}: ${status}${percent}.`,
          succeeded: `Ollama pull completed for ${job.model || 'unknown model'}.`,
          cancelled: `Ollama pull cancelled for ${job.model || 'unknown model'}.`,
          failed: `Ollama pull failed for ${job.model || 'unknown model'}: ${job.error || 'No error details reported.'}`,
        };
        const message = '[House model manager] ' + (messages[event?.type] || `Ollama pull event: ${status}.`);
        const level = event?.type === 'failed' ? 'error' : event?.type === 'cancelled' ? 'warn' : 'info';
        if (this.terminalHud?.active) {
          this.terminalHud.addLog('server', message, level);
        } else {
          const output = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
          output(message);
        }
      },
    });
    this.ollamaDbCatalog = options.ollamaDbCatalog || new OllamaDbCatalog({
      apiKeyProvider: () => this.api.secretSettings?.getOllamaDbApiKey?.() || '',
      cachePath: options.ollamaDbCatalogCachePath || resolve(this.dataDir, 'cache', 'ollamadb-catalog.json'),
      fetchImpl: options.ollamaDbFetch || globalThis.fetch,
    });
    this.ollamaDbCatalogAutoRefresh = options.ollamaDbCatalogAutoRefresh !== false;
    
    // Tool and action system integration
    // Every HouseServer owns its registries and executors. Module singletons
    // allowed separate server instances (and isolated tests) to share mutable
    // state and even overwrite each other's storage references.
    this.toolRegistry = new ToolRegistry();
    this.toolApprovalManager = new ToolApprovalManager({ storage: this.storage });
    this.diagnostics = createDiagnosticTools({
      dataDir: this.dataDir,
      ollamaBaseUrl: process.env.HOUSE_OLLAMA_BASE_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      getOllamaBaseUrl: () => this.runtime?.inferenceBaseUrl || process.env.HOUSE_OLLAMA_BASE_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      getRuntimeStatus: () => this.runtime?.getStats?.() || { initialized: false },
      getResidencyStatus: () => this.runtime?.broker?.getResidencyStatus?.() || { available: false },
      modelStoreTriageDirectory: options.modelStoreTriageDirectory || process.env.HOUSE_MODEL_STORE_TRIAGE_DIRECTORY || null,
      modelPullHistoryPath: resolve(this.dataDir, 'inference', 'managed-model-pulls.json'),
      houseLogDirectory: resolve(houseConfiguration.directoryPath, 'logs'),
    });
    this.toolExecutor = new ToolExecutor({
      spaces: this.residentSpaces,
      toolRegistry: this.toolRegistry,
      approvalManager: this.toolApprovalManager,
      diagnostics: this.diagnostics,
      workspace: createWorkspaceTools({
        rootDir: options.workspaceRoot || process.env.HOUSE_WORKSPACE_ROOT || resolve(SERVER_SOURCE_DIR, '..'),
      }),
      providerRecoveryInspector: (residentId, sourceTurnId) => this.api.getResidentRuntimeRecovery(
        residentId, { source_turn_id: sourceTurnId },
      ),
      providerRecoveryResolver: (residentId, input) => {
        const { source_turn_id: sourceTurnId, ...review } = input;
        return this.api.reconcileResidentRuntimeRecovery(
          residentId, review, { sourceTurnId },
        );
      },
    });
    this.api.toolExecutor = this.toolExecutor;
    this.scheduleRegistry = new ScheduleRegistry();
    this.actionScheduler = new ActionScheduler({
      toolExecutor: this.toolExecutor,
      scheduleRegistry: this.scheduleRegistry,
    });
    // Autonomy is a separate House-owned wake loop. All residents remain
    // opted out until the owner explicitly enables it per resident.
    this.dreamingCoordinator = null;
    this.autonomyScheduler = new AutonomyScheduler({
      storage: this.storage,
      api: this.api,
      turnCoordinator: this.turnCoordinator,
      humanInteractionRegistry: this.humanInteractionRegistry,
      eventBus: this.eventBus,
    });
    this.api.autonomyScheduler = this.autonomyScheduler;
    this.api.workStack = this.autonomyScheduler.workStack;
    this.toolExecutor.workStack = this.autonomyScheduler.workStack;

    // Host health observation is read-only. It runs once before autonomous
    // work admission, then periodically while House is active.
    this.hostHealthMonitor = options.hostHealthMonitor || new HostHealthMonitor({
      diagnostics: this.diagnostics,
      storage: this.storage,
      getRuntime: () => this.runtime,
      getInferenceScheduler: () => this.inferenceScheduler,
      getTurnCoordinator: () => this.turnCoordinator,
      getAutonomyScheduler: () => this.autonomyScheduler,
      getActionScheduler: () => this.actionScheduler,
      onAssessment: async () => {
        const decision = this.resourceGovernor?.getDecision?.();
        try {
          await this.runtime?.broker?.applyResourceDecision?.(decision);
        } catch (error) {
          console.warn('[House residency] Resource reconciliation failed:', error?.message || error);
        }
      },
      intervalMs: options.hostHealthIntervalMs ??
        Number(process.env.HOUSE_HOST_HEALTH_INTERVAL_MS ?? 60_000),
      integrityCheckIntervalMs: options.hostHealthIntegrityCheckIntervalMs ??
        Number(process.env.HOUSE_HOST_HEALTH_INTEGRITY_INTERVAL_MS ?? 15 * 60_000),
    });
    // Resource policy consumes the health snapshot and gates only new optional
    // work. Active turns, incoming events, and durable work records are untouched.
    this.resourceGovernor = options.resourceGovernor || new ResourceGovernor({
      healthMonitor: this.hostHealthMonitor,
      maxReportAgeMs: options.resourceHealthMaxAgeMs,
    });
    this.autonomyScheduler.setResourceGovernor(this.resourceGovernor);

    // Fixed House-owned maintenance procedures have no resident-supplied
    // paths or commands. The first bounded pass occurs after initial health
    // observation and before autonomous work is admitted.
    this.maintenanceRunbooks = options.maintenanceRunbooks || new MaintenanceRunbooks({
      spaces: this.residentSpaces,
      eventBus: this.eventBus,
      intervalMs: options.maintenanceIntervalMs ??
        Number(process.env.HOUSE_MAINTENANCE_INTERVAL_MS ?? 30 * 60_000),
    });
    // The HUD is a read-only view over existing diagnostics and runtime state.
    // It never starts, stops, or otherwise owns either House or inference.
    this.terminalHud = options.terminalHud || new TerminalHud({
      // The HUD runs stdin in raw mode, so it receives Ctrl+C as ETX rather
      // than a kernel SIGINT. Route that keypress to the exact same House
      // shutdown handler used by real process signals.
      onInterrupt: () => {
        const handler = this.signalHandlers?.SIGINT;
        if (typeof handler === 'function') handler();
        else process.emit('SIGINT');
      },
      onLog: record => {
        if (this.fileLoggingEnabled) this.fileLogger.write(record.channel, record.message, record.level);
      },
      getMetrics: () => this.diagnostics?.systemResources?.() || Promise.resolve({}),
      getStatus: () => {
        const report = this.hostHealthMonitor?.getLatest?.();
        // House's persisted turn lifecycle is authoritative. The runtime may
        // finish its adapter call a moment before House commits the assistant
        // message and emits turn.completed; do not show the idle default in
        // that finalization window just because runtime.activeTurns cleared.
        let activeIds = [];
        try {
          if (typeof this.storage.listAllActiveConversationTurns === 'function') {
            activeIds = [...new Set(this.storage.listAllActiveConversationTurns()
              .map(turn => turn.resident_id)
              .filter(id => typeof id === 'string' && id.trim()))];
          } else if (this.runtime?.activeTurns instanceof Map) {
            activeIds = [...this.runtime.activeTurns.keys()];
          }
        } catch {
          activeIds = this.runtime?.activeTurns instanceof Map
            ? [...this.runtime.activeTurns.keys()] : [];
        }
        const activeResidents = activeIds
          .map(id => this.storage.getResident(id))
          .filter(Boolean);
        const residentNames = activeResidents
          .map(resident => resident.name)
          .filter(name => typeof name === 'string' && name.trim());
        const assignedModels = [...new Set(activeResidents
          .map(resident => resolveResidentModelSelection(resident, this.runtime?.model))
          .filter(model => typeof model === 'string' && model.trim()))];
        const defaultModel = resolveResidentModelSelection(null, this.runtime?.model) ||
          this.runtimeModel || 'unknown';
        // The broker's active list is the actual provider inference model,
        // which may be a temporary vision/model-fluidity specialist. The
        // resident assignment is distinct and remains useful between
        // inference invocations while a House turn is still processing.
        let activeInferenceModels = [];
        try {
          const residency = this.runtime?.broker?.getResidencyStatus?.();
          activeInferenceModels = [...new Set((residency?.active || [])
            .map(item => item?.model)
            .filter(model => typeof model === 'string' && model.trim()))];
        } catch { /* HUD status must remain available if telemetry is unavailable. */ }
        const modelStatus = activeInferenceModels.length
          ? `active: ${activeInferenceModels.join(', ')}`
          : activeIds.length
            ? `assigned: ${assignedModels.join(', ') || defaultModel}`
            : `idle · House default: ${defaultModel}`;
        const daemonState = this.runtime?.inferenceDaemonSupervisor?.getStatus?.()?.state;
        return {
          health: report?.checks?.house?.status || report?.status || 'unknown',
          inference: daemonState || (this.runtime?.isInitialized ? 'ready' : 'offline'),
          resident: residentNames.join(', ') || 'idle',
          model: modelStatus,
          runtime: this.runtimeProfile,
          uptime_seconds: process.uptime(),
        };
      },
    });
    this.terminalHud.updateSettings?.(houseConfiguration.settingsStore.get());
    this.terminalHudLogsReplayed = false;
    this.startLogCaptureSince = null;
  }

  /**
   * Initialize the server
   */
  async initialize() {
    houseDebug.log('server', 'initialize_started', { data_dir: this.dataDir, runtime_profile: this.runtimeProfile });
    if (this.isInitialized) {
      console.log('Server is already initialized');
      return;
    }
    
    await this.storage.initialize();
    // Load the persistent catalog cache synchronously, but let any upstream
    // refresh continue in the background. A catalog outage never blocks House.
    if (this.ollamaDbCatalogAutoRefresh) {
      try {
        await this.ollamaDbCatalog?.initialize?.();
      } catch (error) {
        console.warn('[House model catalog] Cache initialization failed:', error?.message || error);
      }
    }
    try {
      // The House owns global inference admission. A stopped HouseServer gets
      // a fresh scheduler; adapters may consume it but must not close it.
      if (this.inferenceScheduler.closed) {
        this.inferenceScheduler = new InferenceScheduler({ maxConcurrent: this.maxConcurrentInference });
      }
      // A graceful stop closes House turn admission. Recreate the coordinator
      // on a later start so the same HouseServer instance remains restartable.
      if (this.turnCoordinator.closed) {
        this.turnCoordinator = new HouseTurnCoordinator({
          inferenceScheduler: this.inferenceScheduler,
        });
      } else {
        this.turnCoordinator.inferenceScheduler = this.inferenceScheduler;
      }
      this.api.turnCoordinator = this.turnCoordinator;
      this.api.inferenceScheduler = this.inferenceScheduler;
      this.autonomyScheduler.turnCoordinator = this.turnCoordinator;
      this.toolExecutor.setStorage(this.storage);
      this.runtimeModel = this.storage.getHouseSettings().default_model || this.runtimeModel;
      console.log(`House Core server initialized with data directory: ${this.dataDir}`);
      houseDebug.log('server', 'storage_initialized', { data_dir: this.dataDir });

      // Set server instance reference for runtime access.
      this.storage.setServerInstance(this);

      // Initialize the replaceable runtime integration (only once).
      const runtime = this.runtime || this.runtimeAdapter || await this.runtimeFactory({
        model: this.runtimeModel,
        nativeModel: this.nativeModel,
        runtimeProfile: this.runtimeProfile,
        storage: this.storage,
        dataDir: this.dataDir,
        toolExecutor: this.toolExecutor,
        maxConcurrentInference: this.maxConcurrentInference,
        inferenceIdleTimeoutMs: this.inferenceIdleTimeoutMs,
        inferenceScheduler: this.inferenceScheduler,
      });
      // Validate before claiming ownership. An invalid adapter has never
      // been initialized and cannot own runtime resources that need stopping.
      assertRuntimeAdapter(runtime);
      if (typeof runtime.setInferenceScheduler === 'function') {
        runtime.setInferenceScheduler(this.inferenceScheduler);
      }
      this.runtime = runtime;
      await this.runtime.initialize();
      assertRuntimeAdapter(this.runtime, { initialized: true });
      if (!this.ollamaDiscoveryInjected && this.runtime.inferenceBaseUrl) {
        this.ollamaDiscovery = new OllamaModelDiscovery({
          ...this.ollamaDiscoveryOptions,
          baseUrl: this.runtime.inferenceBaseUrl,
        });
      }
      houseDebug.log('server', 'runtime_initialized', { runtime_profile: this.runtimeProfile, runtime_type: this.runtime.constructor?.name || 'unknown' });

      // Only reconcile durable pending/running turns after this House has
      // successfully established its runtime. A stale House-owned House-native runtime
      // process makes runtime initialization fail closed; in that case the
      // previous turn records must remain untouched and visibly unresolved.
      const interruptedTurns = this.storage.recoverInterruptedConversationTurns();
      if (interruptedTurns > 0) {
        console.warn(`Marked ${interruptedTurns} unfinished conversation turn(s) as interrupted after runtime recovery`);
      }
      // Re-evaluate persisted resident-wide holds against the current
      // side-effect classification. This also clears stale holds created by
      // older versions that counted read-only calls or unexecuted approvals.
      await this.api.refreshResidentOutcomeHolds();

      // Pass runtime to API for attach/detach operations.
      this.api.runtime = this.runtime;
      this.toolExecutor.setResidencyBroker?.(this.runtime?.broker || null);

      // The native runtime exposes House's shared inference broker and selected
      // model. Keep reflection provider-independent at the coordinator boundary;
      // legacy adapters without this broker do not expose resident dreaming.
      this.dreamingCoordinator = this.runtime?.broker && this.runtime?.model
        ? new DreamingCoordinator({
            storage: this.storage,
            broker: this.runtime.broker,
            model: this.runtime.model,
            workStack: this.autonomyScheduler.workStack,
          })
        : null;
      this.autonomyScheduler.setDreamingCoordinator(this.dreamingCoordinator);
      const residencyBroker = this.runtime?.broker &&
        typeof this.runtime.broker.setResidentAwake === 'function' &&
        typeof this.runtime.broker.setResidentAsleep === 'function'
        ? this.runtime.broker : null;
      residencyBroker?.setResourceGovernor?.(this.resourceGovernor);
      this.autonomyScheduler.setResidencyBroker(residencyBroker, residentId => {
        const resident = this.storage.getResident(residentId);
        // Resident capability execution treats state.configuration.model as
        // the authoritative assignment. Resolve residency from that same
        // source before falling back to legacy/top-level runtime settings.
        return resolveResidentModelSelection(resident, this.runtime?.model);
      });
      this.toolExecutor.setDreamingCoordinator(this.dreamingCoordinator);
      if (!this.dreamingCoordinator) {
        console.warn(`[House dreaming] Dreaming unavailable for runtime adapter: ${this.runtime?.adapterId || 'unknown'}`);
      }

      // Resume residents with existing runtime_info (restart scenario).
      await this.#resumeResidents();

      // Initialize tool and action registries.
      await this.toolRegistry.initialize(this.dataDir);
      await this.scheduleRegistry.initialize(this.dataDir);

      this.isInitialized = true;
    } catch (error) {
      // Initialization owns the database lease from storage.initialize().
      // Release every resource acquired during this attempt before surfacing
      // the error, so a failed startup cannot strand a live database lease.
      this.api.runtime = null;
      this.storage.setServerInstance(null);
      let runtimeStopped = !this.runtime && !error?.houseInferenceSupervisor;
      if (!this.runtime && error?.houseInferenceSupervisor) {
        this.orphanedInferenceSupervisor = error.houseInferenceSupervisor;
        try {
          await this.orphanedInferenceSupervisor.stop();
          this.orphanedInferenceSupervisor = null;
          runtimeStopped = true;
        } catch (stopError) {
          console.error('[House server] Inference daemon cleanup after startup failure failed:', stopError);
        }
      }
      if (this.runtime && typeof this.runtime.stop === 'function') {
        try {
          await this.runtime.stop();
          runtimeStopped = true;
        } catch (stopError) {
          console.error('[House server] Runtime cleanup after initialization failure failed:', stopError);
        }
      }
      if (runtimeStopped) {
        this.inferenceScheduler.close(new Error('House initialization failed'));
        this.runtime = null;
        try {
          await this.storage.close();
        } catch (closeError) {
          console.error('[House server] Storage cleanup after initialization failure failed:', closeError);
        }
      } else {
        // Keep the database lease and storage connection alive when runtime
        // cleanup is ambiguous. Closing storage here could let another House
        // instance claim the installation while its House-native runtime process is active.
        console.error('[House server] Storage lease retained because runtime cleanup could not be confirmed');
      }
      throw error;
    }
  }
  
  /**
   * Resume residents that have existing runtime_info (restart scenario)
   */
  async #resumeResidents() {
    console.log('Checking for residents to resume...');
    
    // Get all residents
    const residents = this.storage.listResidents({ perPage: 1000 });
    
    for (const resident of residents.data || residents) {
      // Deactivated residents retain their House records but must not have
      // runtime sessions resumed automatically.
      if (resident.status && resident.status !== 'active') continue;

      const adapterId = this.runtime.adapterId;
      const association = getRuntimeAssociation(resident.runtime_info, adapterId);
      if (association) {
        try {
          console.log(`Resuming resident ${resident.id} through ${adapterId}`);
          
          // Runtime session data is House-native and remains opaque at this boundary.
          const resumed = await restoreRuntimeResident(this.runtime, resident.id, association);
          const nextAssociation = {
            runtime_id: this.runtime.runtimeId || association.runtime_id,
            data: association.data,
          };
          // Persist any updated House-native session association returned by restore.
          if (resumed?.association && typeof resumed.association === 'object') {
            nextAssociation.data = resumed.association;
          }
          this.storage.updateResident(resident.id, {
            runtime_info: setRuntimeAssociation(resident.runtime_info, adapterId, nextAssociation),
          });
          console.log(`  Resumed resident ${resident.id} through ${adapterId}`);
        } catch (error) {
          console.error(`Failed to resume resident ${resident.id}:`, error.message);
        }
      }
    }
    
    console.log('Resident resume check complete');
  }

  /**
   * Start the server
   */
  #installSignalHandlers() {
    if (this.signalHandlers) return;
    this.shutdownSignalCount = 0;
    const handleSignal = async signal => {
      this.shutdownSignalCount += 1;
      console.log(`[House server] Received ${signal} at ${new Date().toISOString()}`);

      // A repeated interrupt is an explicit request to stop waiting. Graceful
      // shutdown keeps the database open when an owned process cannot be
      // confirmed stopped; the owner still needs a reliable way to exit.
      if (this.shutdownSignalCount > 1) {
        const exitCode = signal === 'SIGTERM' ? 143 : 130;
        const daemonStatus =
          this.runtime?.inferenceDaemonSupervisor?.getStatus?.() ||
          this.orphanedInferenceSupervisor?.getStatus?.();
        console.error(
          `[House server] Received a second interrupt; forcing process exit (${exitCode}). ` +
          (Number.isInteger(daemonStatus?.pid)
            ? `The managed inference daemon's last known PID is ${daemonStatus.pid} and may remain running.`
            : 'An owned child process or unfinished operation may remain.'),
        );
        try { this.terminalHud?.stop?.(); } catch {}
        this.forceExitImpl(exitCode);
        return;
      }

      this.shutdownRequested = true;
      try {
        // A signal can arrive while storage/runtime initialization is still
        // in progress. Wait for startup to reach its safe boundary before
        // teardown so shutdown never closes resources underneath initialize().
        const startup = this.startPromise;
        if (startup) {
          try {
            await startup;
          } catch (startupError) {
            console.error('[House server] Startup did not complete before shutdown:', startupError);
          }
        }
        await this.stop();
        // A successful signal-driven stop is terminal for this server process.
        // Keep stop() itself reusable by embedded callers and in-process tests.
        this.exitImpl(process.exitCode ?? 0);
      } catch (error) {
        console.error(`[House server] Error during ${signal} shutdown:`, error);
        process.exitCode = 1;
      }
    };
    this.signalHandlers = {
      SIGTERM: () => { void handleSignal('SIGTERM'); },
      SIGINT: () => { void handleSignal('SIGINT'); },
    };
    process.on('SIGTERM', this.signalHandlers.SIGTERM);
    process.on('SIGINT', this.signalHandlers.SIGINT);
  }

  async start() {
    if (this.isRunning) {
      console.log('Server is already running');
      return;
    }
    if (this.shutdownIncomplete) {
      throw new Error('House shutdown is incomplete; retry stop() before restarting the server');
    }
    if (this.startPromise) return this.startPromise;
    if (this.shutdownRequested) {
      throw new Error('House startup is waiting for graceful shutdown to finish');
    }

    this.shutdownRequested = false;
    this.startLogCaptureSince = Date.now();
    if (this.fileLoggingEnabled) {
      this.fileLogger?.install?.();
      const logPaths = this.fileLogger?.getPaths?.();
      if (logPaths) console.info(`[House logging] Persistent logs: ${logPaths.server} and ${logPaths.inference}`);
    }
    this.#installSignalHandlers();
    const operation = this.#startServer();
    this.startPromise = operation;
    try {
      return await operation;
    } catch (error) {
      try {
        this.terminalHud?.stop?.();
      } catch (hudError) {
        console.error('[House server] Terminal HUD cleanup after startup failure failed:', hudError);
      }
      try {
        await this.maintenanceRunbooks?.stop?.();
      } catch (maintenanceError) {
        console.error('[House server] Maintenance cleanup after startup failure failed:', maintenanceError);
      }
      try {
        await this.hostHealthMonitor?.stop?.();
      } catch (monitorError) {
        console.error('[House server] Health monitor cleanup after startup failure failed:', monitorError);
      }
      if (!this.isRunning && !this.isInitialized && !this.storage.db && !this.runtime) {
        if (this.signalHandlers) {
          process.off('SIGTERM', this.signalHandlers.SIGTERM);
          process.off('SIGINT', this.signalHandlers.SIGINT);
          this.signalHandlers = null;
        }
      }
      throw error;
    } finally {
      if (this.startPromise === operation) this.startPromise = null;
    }
  }

  async #startServer() {
    await this.initialize();
    // If Ctrl+C arrived during initialization, the signal handler will run
    // stop() after this promise settles. Do not briefly open the HTTP listener.
    if (this.shutdownRequested) return;

    // Initial assessment must finish before the autonomy scheduler can admit
    // resident work. Probe failures are reported as unknown/degraded and do
    // not block startup.
    await this.hostHealthMonitor.start();
    // Apply the initial snapshot even when a host-health monitor was injected
    // by an embedding application without the optional assessment observer.
    try {
      await this.runtime?.broker?.applyResourceDecision?.(this.resourceGovernor.getDecision());
    } catch (error) {
      console.warn('[House residency] Initial resource reconciliation failed:', error?.message || error);
    }
    if (this.shutdownRequested) return;
    await this.maintenanceRunbooks.start();
    if (this.shutdownRequested) return;

    const requestHandler = async (req, res) => {
      // Increment active request counter
      this.activeRequests++;

      // Handle request
      try {
        res.setHeader('Content-Type', 'application/json');
        // Resident memories, conversations, and owner settings are private
        // House data. Prevent browser and intermediary caches from retaining
        // authenticated API responses, and apply baseline browser hardening.
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Frame-Options', 'DENY');

        // Handle preflight requests
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const requestPath = new URL(req.url, 'http://localhost').pathname;

        // Both owner and human-user key exchanges share one bounded per-address
        // failure window. Account status and resident grants are checked again
        // when each authenticated request is authorized.
        const loginAddress = req.socket.remoteAddress || 'unknown';
        const loginPaths = ['/api/auth/login', '/api/auth/user/login'];
        const isLoginRequest = req.method === 'POST' && loginPaths.includes(requestPath);
        const isModelSpaceEnrollmentRequest =
          req.method === 'POST' && requestPath === '/api/v1/model-space/enroll';
        const isModelSpaceHeartbeatRequest =
          req.method === 'POST' && /^\/api\/v1\/model-space\/nodes\/[^/]+\/heartbeat$/.test(requestPath);
        if (isLoginRequest) {
          const loginStatus = this.loginRateLimiter.getStatus(loginAddress);
          if (!loginStatus.allowed) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': String(Math.max(1, Math.ceil(loginStatus.retry_after_ms / 1000))),
            });
            res.end(JSON.stringify({ success: false, error: 'Too many unsuccessful sign-in attempts. Try again later.' }));
            return;
          }
        }

        if (isModelSpaceEnrollmentRequest) {
          const enrollmentStatus = this.modelSpaceEnrollmentRateLimiter.getStatus(loginAddress);
          if (!enrollmentStatus.allowed) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': String(Math.max(1, Math.ceil(enrollmentStatus.retry_after_ms / 1000))),
            });
            res.end(JSON.stringify({ success: false, error: 'Too many unsuccessful Model Space enrollment attempts. Try again later.' }));
            return;
          }
        }

        let body = null;
        let bodyRead = false;
        if (isLoginRequest) {
          body = await this.readRequestBody(req);
          bodyRead = true;
        }

        if (requestPath === '/api/auth/login' && req.method === 'POST') {
          const loginOriginAllowed = isAllowedRequestOrigin(
            req.headers.origin,
            req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!loginOriginAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const authentication = ownerApiAuthentication(this.ownerApiKey, body?.api_key);
          if (!authentication.authenticated) {
            if (authentication.statusCode === 401) this.loginRateLimiter.recordFailure(loginAddress);
            res.writeHead(authentication.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: authentication.error }));
            return;
          }
          this.loginRateLimiter.reset(loginAddress);
          const previousUserToken = this.#userSessionFromRequest(req);
          if (previousUserToken) this.userSessions.revoke(previousUserToken);
          const token = this.ownerSessions.create();
          const secureCookie = req.socket.encrypted || this.secureCookies ? '; Secure' : '';
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': [
              `house_owner_session=${token}; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=28800`,
              `house_user_session=; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=0`,
            ]
          });
          res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'owner' } }));
          return;
        }

        if (requestPath === '/api/auth/user/login' && req.method === 'POST') {
          const loginOriginAllowed = isAllowedRequestOrigin(
            req.headers.origin,
            req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!loginOriginAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const user = this.storage.authenticateHouseUserApiKey(body?.api_key);
          if (!user) {
            this.loginRateLimiter.recordFailure(loginAddress);
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Invalid or revoked user key' }));
            return;
          }
          this.loginRateLimiter.reset(loginAddress);
          const previousOwnerToken = this.#ownerSessionFromRequest(req);
          if (previousOwnerToken) this.ownerSessions.revoke(previousOwnerToken);
          const token = this.userSessions.create(user.id);
          const secureCookie = req.socket.encrypted || this.secureCookies ? '; Secure' : '';
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': [
              `house_user_session=${token}; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=28800`,
              `house_owner_session=; HttpOnly; SameSite=Strict; Path=/${secureCookie}; Max-Age=0`,
            ]
          });
          res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'user', user_id: user.id } }));
          return;
        }

        if (requestPath === '/api/auth/logout' && req.method === 'POST') {
          const originAllowed = isAllowedRequestOrigin(
            req.headers.origin, req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!originAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const token = this.#ownerSessionFromRequest(req);
          if (token) this.ownerSessions.revoke(token);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': `house_owner_session=; HttpOnly; SameSite=Strict; Path=/${req.socket.encrypted || this.secureCookies ? '; Secure' : ''}; Max-Age=0`
          });
          res.end(JSON.stringify({ success: true }));
          return;
        }

        if (requestPath === '/api/auth/user/logout' && req.method === 'POST') {
          const originAllowed = isAllowedRequestOrigin(
            req.headers.origin, req.headers.host,
            Boolean(req.socket.encrypted || this.secureCookies)
          );
          if (!originAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
            return;
          }
          const token = this.#userSessionFromRequest(req);
          if (token) this.userSessions.revoke(token);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': `house_user_session=; HttpOnly; SameSite=Strict; Path=/${req.socket.encrypted || this.secureCookies ? '; Secure' : ''}; Max-Age=0`
          });
          res.end(JSON.stringify({ success: true }));
          return;
        }

        if (requestPath === '/api/auth/session' && req.method === 'GET') {
          const ownerToken = this.#ownerSessionFromRequest(req);
          if (this.ownerSessions.isValid(ownerToken)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'owner' } }));
            return;
          }
          const userToken = this.#userSessionFromRequest(req);
          const userSession = this.userSessions.get(userToken);
          const user = userSession ? this.storage.getHouseUser(userSession.userId) : null;
          const authenticatedUser = Boolean(user && user.status === 'active');
          if (!authenticatedUser && userSession) this.userSessions.revoke(userToken);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            data: authenticatedUser
              ? { authenticated: true, role: 'user', user_id: user.id, display_name: user.display_name }
              : { authenticated: false, role: null },
          }));
          return;
        }

        if (requestPath.startsWith('/api/') && !isModelSpaceEnrollmentRequest && !isModelSpaceHeartbeatRequest) {
          const ownerToken = this.#ownerSessionFromRequest(req);
          const ownerSessionValid = this.ownerSessions.isValid(ownerToken);
          const userToken = this.#userSessionFromRequest(req);
          const userSession = this.userSessions.get(userToken);
          const sessionUser = userSession ? this.storage.getHouseUser(userSession.userId) : null;
          const userSessionValid = Boolean(sessionUser && sessionUser.status === 'active');
          if (!userSessionValid && userSession) this.userSessions.revoke(userToken);

          const hasCookieSession = ownerSessionValid || userSessionValid;
          if (hasCookieSession && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
            const origin = req.headers.origin;
            if (origin && !isAllowedRequestOrigin(
              origin, req.headers.host,
              Boolean(req.socket.encrypted || this.secureCookies)
            )) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Request origin is not allowed' }));
              return;
            }
          }

          const authorizationHeader = req.headers.authorization;
          const bearerKey = typeof authorizationHeader === 'string' && authorizationHeader.startsWith('Bearer ')
            ? authorizationHeader.slice(7) : null;
          const suppliedKey = req.headers['x-api-key'] || bearerKey;
          let principal = null;
          if (ownerSessionValid) {
            principal = createOwnerPrincipal();
          } else if (userSessionValid) {
            principal = createUserPrincipal(sessionUser.id);
          } else if (suppliedKey) {
            const user = this.storage.authenticateHouseUserApiKey(suppliedKey);
            if (user) {
              principal = createUserPrincipal(user.id);
            } else {
              const ownerAuthentication = ownerApiAuthentication(this.ownerApiKey, suppliedKey);
              if (ownerAuthentication.authenticated) principal = createOwnerPrincipal();
              else {
                const statusCode = ownerAuthentication.statusCode === 503 && !String(suppliedKey).startsWith('house_user_')
                  ? 503 : 401;
                res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  success: false,
                  error: statusCode === 503 ? ownerAuthentication.error : 'Authentication required',
                }));
                return;
              }
            }
          } else {
            const ownerAuthentication = ownerApiAuthentication(this.ownerApiKey, null);
            const statusCode = ownerAuthentication.statusCode === 503 ? 503 : 401;
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: false,
              error: statusCode === 503 ? ownerAuthentication.error : 'Authentication required',
            }));
            return;
          }

          if (principal.kind === 'owner') {
            const decision = authorize(principal, 'house:admin');
            if (!decision.allowed) {
              res.writeHead(decision.statusCode, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Forbidden' }));
              return;
            }
          } else if (principal.kind === 'user') {
            // A human account has no administrative capabilities. Keep its HTTP
            // surface to chat, invitations, self-profile, and granted residents.
            const path = requestPath.replace(/^\/api\/v1\//, '');
            const allowed =
              (path === 'residents' && req.method === 'GET') ||
              (path === 'conversations' && req.method === 'POST') ||
              (path === 'users/me' && req.method === 'GET') ||
              (path === 'users/available' && req.method === 'GET') ||
              (path === 'conversations/invitations' && req.method === 'GET') ||
              (path === 'events' && req.method === 'GET') ||
              (path === 'human-interaction' && req.method === 'POST') ||
              /^residents\/[^/]+\/visual-identity$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/visual-identity\/proposals\/[^/]+\/decision$/.test(path) && req.method === 'POST' ||
              /^residents\/[^/]+\/visual-identity\/library\/[^/]+\/(activate|favorite|duplicate|update)$/.test(path) && req.method === 'POST' ||
              /^residents\/[^/]+\/conversations$/.test(path) && req.method === 'GET' ||
              /^conversations\/[^/]+\/(messages|state|participants)$/.test(path) && ['GET', 'POST'].includes(req.method) ||
              /^conversations\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+$/.test(path) && req.method === 'GET' ||
              /^conversations\/[^/]+\/turns\/[^/]+\/cancel$/.test(path) && req.method === 'POST' ||
              /^conversations\/[^/]+\/invitations\/(accept|decline)$/.test(path) && req.method === 'POST' ||
              /^conversations\/[^/]+\/invitations$/.test(path) && req.method === 'POST';
            if (!allowed) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'This action is not available to a user account' }));
              return;
            }
          }
          req.housePrincipal = principal;
        }

        // Parse request
        const { pathname, query } = parseRequestTarget(req.url);
        const method = req.method;

        // The health report is owner-authenticated by the /api boundary above.
        // It returns the latest read-only snapshot and never runs probes per request.
        if (pathname === '/api/v1/health' && method === 'GET') {
          const report = this.hostHealthMonitor?.getLatest?.() || null;
          res.writeHead(report ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            success: Boolean(report),
            data: report,
            resource_governor: this.resourceGovernor?.getDecision?.() || null,
            model_residency: this.runtime?.broker?.getResidencyStatus?.() || null,
            maintenance: this.maintenanceRunbooks?.getSnapshot?.() || null,
            timestamp: new Date().toISOString(),
          }));
          return;
        }

        // Authenticated, role-scoped stream of normalized House runtime events.
        // Human users receive only safe turn events for conversations in which
        // they are currently accepted members and still hold every resident grant.
        if (pathname === '/api/v1/events' && method === 'GET') {
          const principal = req.housePrincipal || null;
          const userVisibleEventTypes = new Set([
            'turn.started',
            'turn.progress',
            'assistant.content.delta',
            'turn.completed',
            'turn.failed',
            'turn.cancelled',
            'turn.uncertain',
          ]);
          const filterEvent = principal?.kind === 'user'
            ? event => this.storage.getHouseUser(principal.subjectId)?.status === 'active' &&
              userVisibleEventTypes.has(event.type) &&
              typeof event.conversation_id === 'string' &&
              this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, event.conversation_id)
            : null;
          let closeStream;
          closeStream = attachHouseEventStream({
            req,
            res,
            eventBus: this.eventBus,
            filterEvent,
            onClose: () => this.eventStreams.delete(closeStream),
          });
          this.eventStreams.add(closeStream);
          return;
        }

        // Read each request stream at most once.
        if (!bodyRead && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
          body = await this.readRequestBody(req);
          bodyRead = true;
        }

        // Route request
        const response = await this.#routeRequest(method, pathname, query, body, req.headers, req.housePrincipal || null);

        if (isModelSpaceEnrollmentRequest) {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            this.modelSpaceEnrollmentRateLimiter.reset(loginAddress);
          } else if (response.statusCode === 401) {
            this.modelSpaceEnrollmentRateLimiter.recordFailure(loginAddress);
          }
        }

        // Send response
        const headers = {
          'Content-Type': response.headers?.['Content-Type'] || 'application/json',
          ...response.headers
        };
        res.writeHead(response.statusCode || 200, headers);
        if (response.stream && typeof response.stream.getReader === 'function') {
          const reader = response.stream.getReader();
          const cancelUpstream = () => { void reader.cancel().catch(() => {}); };
          const handleClose = () => cancelUpstream();
          res.once('close', handleClose);
          try {
            while (!res.destroyed) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!res.write(Buffer.from(value))) {
                if (res.destroyed) break;
                await new Promise(resolveDrain => {
                  if (res.destroyed) {
                    resolveDrain();
                    return;
                  }
                  const finish = () => {
                    res.off('drain', finish);
                    res.off('close', finish);
                    resolveDrain();
                  };
                  res.once('drain', finish);
                  res.once('close', finish);
                  // Close can race event-listener registration. Recheck after
                  // subscribing so a dropped client cannot strand the handler.
                  if (res.destroyed) finish();
                });
              }
            }
          } catch (error) {
            if (!res.destroyed) console.warn('[House model manager] Download stream ended:', error.message);
          } finally {
            res.off('close', handleClose);
            try { reader.releaseLock(); } catch {}
            try { response.onStreamComplete?.(); } catch {}
          }
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        const contentType = response.headers?.['Content-Type'] || 'application/json';
        if (Buffer.isBuffer(response.body) || contentType.includes('text/html') || contentType.includes('javascript')) {
          res.end(response.body);
        } else {
          res.end(JSON.stringify(response.body));
        }
      } catch (error) {
        // A disconnected client can abort a body read or close its response
        // socket. Still release active-request accounting, but do not attempt
        // to write an error response to a dead connection.
        if (res.destroyed || res.writableEnded) return;
        if (error.statusCode >= 400 && error.statusCode < 500) {
          res.writeHead(error.statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: error.publicMessage || 'Invalid request' }));
          return;
        }
        console.error('Request error:', error);
        res.writeHead(500, {
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      } finally {
        // Decrement active request counter
        this.activeRequests--;
      }
    };

    if (this.tlsEnabled) {
      const [key, cert] = await Promise.all([
        readFile(this.tlsKeyFile),
        readFile(this.tlsCertFile),
      ]);
      this.server = createHttpsServer({ key, cert }, requestHandler);
    } else {
      this.server = createServer(requestHandler);
    }

    // Bound HTTP resource retention. The body parser separately caps request
    // payloads at 1 MiB; these server deadlines bound slow header/body sends
    // and keep-alive idle time for clients that never finish a request.
    this.server.requestTimeout = 120000;
    this.server.headersTimeout = 30000;
    this.server.keepAliveTimeout = 5000;
    this.server.maxHeadersCount = 100;

    this.server.listen(this.port, this.host, () => {
      console.log(`House Core ${this.tlsEnabled ? 'HTTPS' : 'HTTP'} server listening on ${this.host}:${this.port}`);
      this.isRunning = true;
    });

    // Wait for the server to start listening
    await new Promise((resolve) => {
      this.server.on('listening', resolve);
    });
    this.uiAssetWatcher?.();
    this.uiAssetWatcher = watchUiAssets(version => {
      void this.eventBus.publish({
        schema_version: 1,
        event_id: randomUUID(),
        type: 'client.update_available',
        turn_id: 'ui-assets',
        resident_id: 'house',
        data: { version },
      }).catch(error => console.warn('[House UI updates] Broadcast failed:', error.message));
    });
    // Start only in an interactive terminal when the owner has enabled it.
    // Background/service launches retain standard stdout/stderr logging.
    try {
      if (!this.terminalHudLogsReplayed) {
        const recentLogs = this.fileLoggingEnabled
          ? this.fileLogger?.getRecentLogs?.({
            limit: this.terminalHud?.settings?.terminal_hud_scrollback_lines ?? 300,
            since: this.startLogCaptureSince,
          }) || []
          : [];
        for (const record of recentLogs) {
          this.terminalHud?.addLog?.(record.channel, record.message, record.level, {
            persist: false,
            timestamp: record.timestamp,
          });
        }
        this.terminalHudLogsReplayed = true;
      }
      const hudStarted = this.terminalHud?.start?.();
      if (hudStarted) {
        this.terminalHud.addLog?.(
          'server',
          '[House terminal HUD] Main House log stream attached.',
          'info',
          { persist: false },
        );
      }
    } catch (error) {
      // A presentation failure must never turn a successful House startup into
      // a server failure. Restore plain logging and continue.
      try { this.terminalHud?.stop?.(); } catch {}
      console.warn('[House terminal HUD] Could not start; continuing with ordinary logs:', error?.message || error);
    }

    // Start only after storage/runtime initialization and the HTTP listener.
    // The scheduler runs for owner-enabled autonomy and explicit durable work runs.
    this.autonomyScheduler.start();
    houseDebug.log('server', 'autonomy_scheduler_started');

    // Signal handlers were installed before initialization so Ctrl+C is also
    // graceful while House is starting.
  }

  /**
   * Stop the server and release owned resources.
   *
   * Shutdown order:
   * 1. Stop accepting new HTTP connections without waiting for active handlers.
   * 2. Stop scheduled triggers and close House turn admission.
   * 3. Cancel dispatched turns, then drain accepted handlers and HTTP sockets.
   * 4. Stop the runtime, persist shutdown state, and close the database lease.
   * Cleanup continues after individual phase failures.
   */
  async stop() {
    // Concurrent shutdown requests share the same operation and completion.
    if (this.stopPromise) return this.stopPromise;
    const operation = this.#stopServer();
    this.stopPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.stopPromise === operation) this.stopPromise = null;
    }
  }

  async #stopServer() {
    // Restore the user's terminal before shutdown messages are emitted.
    try {
      this.terminalHud?.stop?.();
    } catch (error) {
      console.warn('[House terminal HUD] Could not fully restore the terminal during shutdown:', error?.message || error);
    }
    houseDebug.log('shutdown', 'started', { running: this.isRunning, initialized: this.isInitialized, active_requests: this.activeRequests });
    if (this.shuttingDown) {
      console.log('Shutdown already in progress');
      return;
    }
    if (!this.isRunning && !this.isInitialized && !this.storage.db && !this.runtime) {
      console.log('Server has no active resources to stop');
      return;
    }

    // Check unresolved pre-existing runtime work before closing the owner
    // API. If recovery is needed, the owner must still be able to reach the
    // recovery endpoint rather than being forced to restart the server.
    if (this.runtime && typeof this.runtime.assertShutdownReady === 'function') {
      // This reports provider uncertainty but does not block local teardown.
      await this.runtime.assertShutdownReady();
    }

    this.shuttingDown = true;
    this.shutdownIncomplete = true;
    const failures = [];
    const attempt = async (phase, operation) => {
      try {
        houseDebug.log('shutdown', 'phase_started', { phase });
        await operation();
        houseDebug.log('shutdown', 'phase_completed', { phase });
        return true;
      } catch (error) {
        houseDebug.error('shutdown', 'phase_failed', error, { phase });
        failures.push(new Error(`${phase}: ${error.message}`, { cause: error }));
        console.error(`[House server] ${phase} failed during shutdown:`, error);
        return false;
      }
    };

    console.log('=== House Core Shutdown Protocol ===');

    this.uiAssetWatcher?.();
    this.uiAssetWatcher = null;

    // End long-lived event streams before closing the listener. This lets
    // shutdown drain cleanly without waiting for browser reconnect timeouts.
    for (const closeStream of [...this.eventStreams]) closeStream();

    // Stop accepting new connections immediately, but do not wait for active
    // HTTP handlers yet: those handlers may be waiting on resident turns that
    // shutdown itself must cancel. SSE streams were closed above; idle keep-
    // alive sockets can be closed without interrupting active requests.
    const closingServer = this.server;
    let listenerClosePromise = this.listenerClosePromise || null;
    if (closingServer?.listening) {
      listenerClosePromise = new Promise((resolve, reject) => {
        try {
          closingServer.close(error => error ? reject(error) : resolve());
        } catch (error) {
          reject(error);
        }
      });
      this.listenerClosePromise = listenerClosePromise;
      // Attach a rejection observer immediately; the original promise remains
      // available for the awaited result after accepted handlers have drained.
      void listenerClosePromise.catch(() => {});
      closingServer.closeIdleConnections?.();

      // A listener that remains active after close() is a hard ownership
      // boundary. Do not proceed to runtime or storage cleanup.
      if (closingServer.listening) {
        // The callback may still be pending; observe a later rejection without
        // blocking shutdown forever on a listener that failed to stop.
        void listenerClosePromise.catch(() => {});
        this.listenerClosePromise = null;
        const closeError = new Error('HTTP listener remained active after close()');
        failures.push(new Error('HTTP listener shutdown: ' + closeError.message, { cause: closeError }));
        this.shuttingDown = false;
        throw new AggregateError(
          failures,
          'House shutdown is incomplete: HTTP listener is still active; runtime and storage were intentionally kept available. Retry shutdown after the listener closes.',
        );
      }
    }
    // close() stops new connections synchronously. Keep the server handle until
    // its callback confirms all active handlers have drained later in shutdown.
    this.isRunning = false;

    // Stop allowlisted filesystem maintenance before tearing down House
    // observation, schedulers, runtime, or durable storage.
    const maintenanceStopped = this.maintenanceRunbooks
      ? await attempt('Maintenance runbooks shutdown', () => this.maintenanceRunbooks.stop())
      : true;
    if (!maintenanceStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: maintenance did not drain; runtime and storage were intentionally kept available. Retry shutdown after the runbook settles.',
      );
    }

    // Stop the health timer and drain any read-only snapshot before the
    // schedulers, runtime, and database are torn down.
    const healthMonitorStopped = this.hostHealthMonitor
      ? await attempt('Host health monitor shutdown', () => this.hostHealthMonitor.stop())
      : true;
    if (!healthMonitorStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: host health observation did not drain; runtime and storage were intentionally kept available. Retry shutdown after the monitor settles.',
      );
    }

    // Stop future scheduled triggers and drain already accepted scheduler
    // work before allowing runtime or storage resources to close.
    const autonomySchedulerStopped = this.autonomyScheduler
      ? await attempt('Autonomy scheduler shutdown', () => this.autonomyScheduler.stop())
      : true;
    const actionSchedulerStopped = this.actionScheduler
      ? await attempt('Action scheduler shutdown', () => this.actionScheduler.stop())
      : true;
    const schedulerStopped = autonomySchedulerStopped && actionSchedulerStopped;
    if (!schedulerStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: scheduled work is unresolved; runtime and storage were intentionally kept available. Retry shutdown after scheduled work settles.',
      );
    }

    // Close House admission before draining accepted requests. This cancels
    // turns still waiting in the resident/global inference queues and prevents
    // requests that are still preparing context from dispatching after shutdown.
    const coordinatorClosed = await attempt('House turn admission shutdown', async () => {
      this.turnCoordinator?.close(new Error('House server is shutting down'));
    });
    if (!coordinatorClosed) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: House turn admission could not be closed; runtime and storage were intentionally kept available.',
      );
    }

    // Active provider turns must be cancelled before waiting for their HTTP
    // callers to settle. Waiting first can leave an autonomy/chat turn sitting
    // inside its normal inference timeout while runtime.stop() is unreachable.
    const activeTurnsCancelled = await attempt('Active runtime turn cancellation', async () => {
      const activeRequests = this.runtime?.activeTurnRequestIds;
      if (!activeRequests || typeof activeRequests.entries !== 'function') return;
      const entries = [...activeRequests.entries()].filter(([, requestId]) =>
        typeof requestId === 'string' && requestId.length > 0,
      );
      const outcomes = await Promise.all(entries.map(async ([residentId, requestId]) => {
        const dispatchPhase = this.turnCoordinator?.getTurnExecutionPhase?.(requestId);
        if (dispatchPhase && dispatchPhase !== 'dispatched') {
          // close() already aborted this House lease before provider dispatch.
          // Do not send a conversation-scoped provider abort during preflight:
          // the conversation may contain an unrelated pre-existing run.
          return { cancelled: true, requestId, dispatched: false };
        }
        if (typeof this.runtime?.cancelResidentTurn !== 'function') {
          throw new Error('Runtime adapter cannot cancel an active House turn');
        }
        const result = await this.runtime.cancelResidentTurn(
          residentId,
          requestId,
          'House server shutdown',
        );
        if (result?.outcome_uncertain === true || result?.backend_confirmed === false) {
          throw new Error(
            `Runtime interrupted resident ${residentId}, but backend inference cancellation was not confirmed. Runtime and storage must remain available.`,
          );
        }
        if (!result?.cancelled && activeRequests.get(residentId) === requestId) {
          throw new Error(
            result?.reason || `Runtime did not confirm cancellation for resident ${residentId}`,
          );
        }
        return result;
      }));
      return outcomes;
    });
    if (!activeTurnsCancelled) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: one or more active runtime turns could not be safely cancelled; runtime and storage were intentionally kept available. Retry shutdown after resolving the active turn.',
      );
    }

    // Cancellation has been confirmed and queued turns have been rejected.
    // Allow their API handlers to persist terminal outcomes before runtime or
    // database ownership is released. A stuck handler fails closed on timeout.
    const requestsDrained = await attempt('Accepted request drain', async () => {
      const deadline = Date.now() + this.shutdownDrainTimeoutMs;
      while (this.activeRequests > 0) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for ${this.activeRequests} accepted request(s) to persist their outcomes`,
          );
        }
        console.log(`[House server] Waiting for ${this.activeRequests} active request(s) to finish...`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    });
    if (!requestsDrained) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: accepted requests did not drain; runtime and storage were intentionally kept available. Retry shutdown after the requests settle.',
      );
    }

    // The listener's close callback now confirms every accepted connection has
    // ended. A callback error keeps the listener handle and House resources for
    // a safe retry rather than releasing the runtime underneath a live socket.
    if (listenerClosePromise) {
      const listenerClosed = await attempt('HTTP listener drain', async () => {
        let timeout;
        try {
          await Promise.race([
            listenerClosePromise,
            new Promise((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error(
                  `HTTP listener did not drain within ${this.shutdownDrainTimeoutMs}ms`,
                )),
                this.shutdownDrainTimeoutMs,
              );
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      });
      if (!listenerClosed || closingServer?.listening) {
        this.shuttingDown = false;
        throw new AggregateError(
          failures,
          'House shutdown is incomplete: HTTP connections did not close cleanly; runtime and storage were intentionally kept available. Retry shutdown after the listener closes.',
        );
      }
    }
    // All accepted handlers and turn work have drained. Clear any residual
    // House elapsed-time pulses before runtime teardown and, critically,
    // before DatabaseStorage.close() can null the SQLite handle.
    const turnTimersStopped = await attempt('Turn event timer cleanup', async () => {
      const count = this.api?.stopTurnEventTimers?.() || 0;
      if (count) console.log(`[House server] Stopped ${count} residual turn timer(s)`);
    });
    if (!turnTimersStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: turn event timers could not be stopped; runtime and storage were intentionally kept available. Retry shutdown.',
      );
    }

    this.server = null;
    this.listenerClosePromise = null;

    // Stop server-owned model pulls before stopping their Ollama daemon.
    // This lets Ollama persist completed partial chunks and release its pull
    // request context cleanly instead of being killed underneath an active job.
    const managedPullsStopped = this.managedModelPullManager
      ? await attempt('Managed Ollama model pull shutdown', () =>
        this.managedModelPullManager.stopAll({ timeoutMs: this.shutdownDrainTimeoutMs }))
      : true;
    if (!managedPullsStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: managed model downloads did not cancel cleanly; Ollama and storage were intentionally kept available. Retry shutdown after the pull settles.',
      );
    }

    // Only after accepted requests, scheduled work, and model pulls have drained may the runtime be stopped.
    let runtimeStopped = !this.runtime && !this.orphanedInferenceSupervisor;
    if (this.runtime && typeof this.runtime.stop === 'function') {
      runtimeStopped = await attempt('Runtime shutdown', () => this.runtime.stop());
    } else if (this.orphanedInferenceSupervisor) {
      runtimeStopped = await attempt('Inference daemon shutdown', async () => {
        await this.orphanedInferenceSupervisor.stop();
        this.orphanedInferenceSupervisor = null;
      });
    }

    // The database lease and durable House state must remain available when
    // the runtime cannot prove that its work has stopped. Leave the server
    // initialized (but no longer listening) so stop() can be retried safely.
    if (!runtimeStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: runtime ownership is unresolved; storage and the database lease were intentionally kept open. Retry shutdown after resolving the runtime stop failure.',
      );
    }

    // Global inference admission belongs to House. Runtime shutdown must have
    // drained all consumers before House closes the scheduler.
    if (this.inferenceScheduler) {
      const stats = this.inferenceScheduler.getStats();
      if (stats.active !== 0 || stats.queued !== 0) {
        this.shuttingDown = false;
        throw new Error(
          `House shutdown blocked: inference scheduler still owns ${stats.active} active and ${stats.queued} queued request(s)`
        );
      }
      this.inferenceScheduler.close(new Error('House is shutting down'));
    }

    let storageClosed = !this.storage.db;
    if (this.storage.db) {
      await attempt('Resident shutdown marking', async () => {
        const result = this.storage.markAllShutdownReady();
        console.log(`[House server] Marked ${result.marked} active resident(s) as shutdown-ready`);
      });
      await attempt('Shutdown state recording', async () => {
        this.storage.recordShutdownStep('storage_closed');
        this.storage.recordShutdownStep('fully_shutdown');
      });
      storageClosed = await attempt('Storage close', () => this.storage.close());
    }

    // Storage close is an ownership boundary, not best-effort bookkeeping.
    // If it fails, retain the storage/runtime references and initialized state
    // so the same HouseServer can retry cleanup instead of abandoning a live
    // connection or database lease.
    if (!storageClosed) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: storage close failed; runtime and storage ownership references were retained. Retry shutdown after resolving the storage error.',
      );
    }

    this.api.runtime = null;
    this.storage.setServerInstance(null);
    if (runtimeStopped) this.runtime = null;
    this.isInitialized = false;
    this.isRunning = false;
    this.shuttingDown = false;
    this.shutdownIncomplete = false;
    houseDebug.log('shutdown', 'completed', { failures: failures.length });
    this.shutdownRequested = false;

    if (failures.length > 0) {
      // Keep signal handling installed so another shutdown request can retry
      // any resource cleanup that did not complete this time.
      throw new AggregateError(failures, 'House server shutdown completed with errors');
    }

    if (this.signalHandlers) {
      process.off('SIGTERM', this.signalHandlers.SIGTERM);
      process.off('SIGINT', this.signalHandlers.SIGINT);
      this.signalHandlers = null;
    }
    console.log('=== Shutdown Complete ===');
  }

  #ownerSessionFromRequest(req) {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('house_owner_session='));
    return match ? match.slice('house_owner_session='.length) : null;
  }

  #userSessionFromRequest(req) {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('house_user_session='));
    return match ? match.slice('house_user_session='.length) : null;
  }

  /**
   * Read request body
   */
  async readRequestBody(req) {
    // Image-bearing conversation messages need room for bounded base64 data.
    // Keep every other endpoint at the original 1 MiB ceiling.
    const isConversationMessage = req.method === 'POST' &&
      /^\/api\/v1\/conversations\/[^/]+\/messages$/.test(new URL(req.url, 'http://localhost').pathname);
    const maxBodyBytes = isConversationMessage ? 12 * 1024 * 1024 : 1024 * 1024;
    return new Promise((resolve, reject) => {
      const chunks = [];
      let receivedBytes = 0;
      let settled = false;

      req.on('data', chunk => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > maxBodyBytes) {
          settled = true;
          chunks.length = 0;
          const error = new Error(`Request body exceeds the ${Math.ceil(maxBodyBytes / (1024 * 1024))} MiB limit`);
          error.statusCode = 413;
          error.publicMessage = error.message;
          reject(error);
          req.resume();
          return;
        }
        chunks.push(Buffer.from(chunk));
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          // Decode once after concatenation: decoding each network chunk
          // independently corrupts UTF-8 characters split across chunks.
          const body = new TextDecoder('utf-8', { fatal: true })
            .decode(Buffer.concat(chunks, receivedBytes));
          resolve(body ? JSON.parse(body) : null);
        } catch {
          const error = new Error('Request body must contain valid UTF-8 JSON');
          error.statusCode = 400;
          error.publicMessage = error.message;
          reject(error);
        }
      });

      req.on('aborted', () => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        const error = new Error('Request body was aborted by the client');
        error.code = 'request_body_aborted';
        error.statusCode = 400;
        error.publicMessage = error.message;
        reject(error);
      });

      req.on('error', error => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        reject(error);
      });
    });
  }


  #getManagedInferenceEndpoint() {
    const runtime = this.runtime;
    const supervisorStatus = runtime?.inferenceDaemonSupervisor?.getStatus?.() || null;
    if (runtime?.inferenceMode !== 'managed' ||
        typeof runtime.inferenceBaseUrl !== 'string' ||
        !runtime.inferenceBaseUrl.trim() ||
        (supervisorStatus && supervisorStatus.state !== 'running')) {
      return null;
    }
    return {
      baseUrl: runtime.inferenceBaseUrl.replace(/\/+$/, ''),
      supervisorStatus,
    };
  }

  async #getManagedInferenceModelInventory() {
    const endpoint = this.#getManagedInferenceEndpoint();
    if (!endpoint) return null;

    const discovery = await new OllamaModelDiscovery({
      baseUrl: endpoint.baseUrl,
      fetchImpl: this.managedInferenceFetch,
    }).discover();

    const configuredDefault = this.storage.getHouseSettings?.()?.default_model || '';
    const normalizeReference = value => String(value || '').trim().replace(/^ollama\//i, '');
    const defaultModels = new Set([
      normalizeReference(configuredDefault),
      normalizeReference(this.runtime?.model),
    ].filter(Boolean));
    const assignments = new Map();
    if (typeof this.storage.listResidents === 'function') {
      const firstPage = this.storage.listResidents({ page: 1, perPage: 200 });
      const pagination = firstPage?.pagination || {};
      const totalPages = Math.max(1, Number(pagination.total_pages) || 1);
      for (let page = 1; page <= totalPages; page += 1) {
        const result = page === 1 ? firstPage : this.storage.listResidents({ page, perPage: 200 });
        for (const resident of Array.isArray(result?.data) ? result.data : []) {
          const selected = normalizeReference(resident?.state?.configuration?.model);
          if (!selected) continue;
          const list = assignments.get(selected) || [];
          list.push(resident.name || resident.id || 'Unnamed resident');
          assignments.set(selected, list);
        }
      }
    }

    const models = discovery.models.map(model => {
      const assignedResidents = assignments.get(normalizeReference(model.name)) || [];
      const isDefault = defaultModels.has(normalizeReference(model.name));
      const blockers = [];
      if (model.loaded) blockers.push('Currently loaded in the inference daemon');
      if (isDefault) blockers.push('Configured as the default model for new residents');
      if (assignedResidents.length) blockers.push('Assigned to: ' + assignedResidents.join(', '));
      return {
        ...model,
        is_default: isDefault,
        assigned_residents: assignedResidents,
        removal_blockers: blockers,
        removable: blockers.length === 0,
      };
    });

    const pullStatus = await this.managedModelPullManager.getStatus();
    return {
      provider: 'house-ollama',
      managed: true,
      models_directory: endpoint.supervisorStatus?.models_directory || null,
      discovered_at: discovery.discovered_at,
      running_models_error: discovery.running_models_error || null,
      pull_in_progress: Boolean(pullStatus.active_job),
      pull_job: pullStatus.active_job || pullStatus.latest_job,
      models,
    };
  }

  /**
   * Route request to appropriate handler
   */
  async #routeRequest(method, pathname, query, body, headers = {}, principal = null) {
    // Health check
    if (pathname === '/health' && method === 'GET') {
      return {
        statusCode: 200,
        body: await this.api.health(),
      };
    }

    // Public, read-only fingerprint used by the browser to detect stale UI
    // assets. It contains no owner or resident data.
    if (method === 'GET' && pathname === '/client-version') {
      try {
        return {
          statusCode: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
          body: { version: await getUiClientVersion() },
        };
      } catch (error) {
        console.error('Failed to calculate UI client version:', error);
        return { statusCode: 500, body: { error: 'Could not determine UI version' } };
      }
    }

    // Serve the small PNG favicon assets from the repository root.
    const faviconAssets = new Set(['/favicon-16x16.png', '/favicon-32x32.png', '/favicon-96x96.png']);
    if (method === 'GET' && faviconAssets.has(pathname)) {
      try {
        const favicon = await readFile(resolve(SERVER_SOURCE_DIR, '..', pathname.slice(1)));
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
          body: favicon,
        };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { statusCode: 404, body: { error: 'Favicon not found' } };
      }
    }

    // Static file serving for UI
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = await readFile(resolve(SERVER_SOURCE_DIR, '..', 'index.html'), 'utf-8');
        const version = await getUiClientVersion();
        // Give every browser module URL the exact source fingerprint. This
        // defeats stale module-map / intermediary cache entries even when a
        // browser shell or bootstrapper keeps the same page origin.
        const versionedHtml = html
          .replace('<head>', `<head>\n    <meta name="house-client-version" content="${version}">`)
          .replace('src="/src/ui/client.js"', `src="/src/ui/client.js?v=${version}"`);
        return {
          statusCode: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
          body: versionedHtml
        };
      } catch (error) {
        console.error('Failed to serve index.html:', error);
        return {
          statusCode: 500,
          body: { error: 'Failed to load UI' }
        };
      }
    }

    // Serve the workspace-selection persistence helper imported by the browser client.
    if (method === 'GET' && pathname === '/src/ui/active-workspace.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/active-workspace.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve UI active workspace helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI active workspace helper' } };
      }
    }

    // Serve the shared browser model-catalog helper as an ES module.
    if (method === 'GET' && pathname === '/src/ui/model-catalog.js') {
      try {
        const catalogScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/model-catalog.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: catalogScript
        };
      } catch (error) {
        console.error('Failed to serve UI model catalog module:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI model catalog' } };
      }
    }

    // Serve the relevance-first search helper used by Model Manager autocomplete.
    if (method === 'GET' && pathname === '/src/model-catalog-search.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'model-catalog-search.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve managed model catalog search helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load managed model catalog search helper' } };
      }
    }

    // Serve the shared interrupted-work count helpers used by both browser clients.
    if (method === 'GET' && pathname === '/src/ui/work-recovery-counts.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/work-recovery-counts.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve UI work-recovery helpers:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI work-recovery helpers' } };
      }
    }

    // Serve the per-tab human-interaction lease controller imported by the chat client.
    if (method === 'GET' && pathname === '/src/ui/human-interaction-lease.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/human-interaction-lease.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to load human interaction lease helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load human interaction lease helper' } };
      }
    }

    // Serve the shared host resource status formatter used by both browser clients.
    if (method === 'GET' && pathname === '/src/ui/host-resource-status.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/host-resource-status.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve host resource status helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load host resource status helper' } };
      }
    }

    // Serve the browser client module. Without this route the HTML loads,
    // but its module request receives a JSON 404, so none of the UI controls
    // are initialized and the resident list is never fetched.
    if (method === 'GET' && pathname === '/src/ui/client.js') {
      try {
        const clientScript = (await readFile(resolve(SERVER_SOURCE_DIR, 'ui/client.js'), 'utf-8'))
          .replace('from "./active-workspace.js"', `from "./active-workspace.js?v=${await getUiClientVersion()}"`)
          .replace('from "./model-catalog.js"', `from "./model-catalog.js?v=${await getUiClientVersion()}"`)
          .replace('from "../model-catalog-search.js"', `from "../model-catalog-search.js?v=${await getUiClientVersion()}"`)
          .replace('from "./work-recovery-counts.js"', `from "./work-recovery-counts.js?v=${await getUiClientVersion()}"`)
          .replace('from "./host-resource-status.js"', `from "./host-resource-status.js?v=${await getUiClientVersion()}"`)
          .replace('from "./human-interaction-lease.js"', 'from "./human-interaction-lease.js?v=' + await getUiClientVersion() + '"');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: clientScript
        };
      } catch (error) {
        console.error('Failed to serve UI client module:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI client' } };
      }
    }

    // API v1 routes
    if (pathname.startsWith('/api/v1/')) {
      const path = pathname.substring(8); // Remove '/api/v1/'


      // The only unauthenticated API v1 paths are the explicit worker protocol.
      // Enrollment keys are single-use; heartbeats require a node-scoped token.
      if (path === 'model-space/enroll' && method === 'POST') {
        try {
          const enrolled = this.modelSpaceRegistry.enroll(body || {});
          if (!enrolled) return { statusCode: 401, body: { success: false, error: 'Enrollment key is invalid, expired, already used, or revoked.' } };
          return { statusCode: 200, body: enrolled };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          console.error('[House Model Space] Worker enrollment failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Worker enrollment failed.' } };
        }
      }

      const workerHeartbeatMatch = path.match(/^model-space\/nodes\/([^/]+)\/heartbeat$/);
      if (workerHeartbeatMatch && method === 'POST') {
        const authorization = typeof headers?.authorization === 'string' ? headers.authorization : '';
        const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(authorization)?.[1] || '';
        try {
          const heartbeat = this.modelSpaceRegistry.heartbeat(workerHeartbeatMatch[1], bearer, body || {});
          if (!heartbeat) return { statusCode: 404, body: { success: false, error: 'Worker node is unavailable or its credential is invalid.' } };
          return { statusCode: 200, body: heartbeat };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          console.error('[House Model Space] Worker heartbeat failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Worker heartbeat failed.' } };
        }
      }

      // Owner-only Model Space administration. These routes never enter the
      // two-path worker allowlist above.
      if (path === 'model-space' && method === 'GET') {
        return { statusCode: 200, body: { success: true, data: this.modelSpaceRegistry.getSnapshot(), timestamp: new Date().toISOString() } };
      }

      if (path === 'model-space/enrollment-keys' && method === 'POST') {
        try {
          const expiresInSeconds = body?.expires_in_seconds === undefined ? 900 : body.expires_in_seconds;
          if (!Number.isSafeInteger(expiresInSeconds)) {
            return { statusCode: 400, body: { success: false, error: 'expires_in_seconds must be an integer between 60 and 3600.' } };
          }
          const key = this.modelSpaceRegistry.createEnrollmentKey({
            label: body?.label ?? '',
            expiresInSeconds,
          });
          return { statusCode: 201, body: { success: true, data: key, timestamp: new Date().toISOString() } };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          if (error?.code === 'MODEL_SPACE_KEY_LIMIT') return { statusCode: 409, body: { success: false, error: error.message } };
          console.error('[House Model Space] Enrollment-key creation failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Could not create a Model Space enrollment key.' } };
        }
      }

      const enrollmentKeyMatch = path.match(/^model-space\/enrollment-keys\/([^/]+)$/);
      if (enrollmentKeyMatch && method === 'DELETE') {
        try {
          const revoked = this.modelSpaceRegistry.revokeEnrollmentKey(enrollmentKeyMatch[1]);
          return revoked
            ? { statusCode: 200, body: { success: true, data: { revoked: true }, timestamp: new Date().toISOString() } }
            : { statusCode: 404, body: { success: false, error: 'Active enrollment key not found.' } };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          return { statusCode: 500, body: { success: false, error: 'Could not revoke the enrollment key.' } };
        }
      }

      const nodeActionMatch = path.match(/^model-space\/nodes\/([^/]+)\/(enable|disable|revoke)$/);
      if (nodeActionMatch && method === 'POST') {
        const [, nodeId, action] = nodeActionMatch;
        try {
          const changed = action === 'revoke'
            ? this.modelSpaceRegistry.revokeNode(nodeId)
            : this.modelSpaceRegistry.setNodeEnabled(nodeId, action === 'enable');
          return changed
            ? { statusCode: 200, body: { success: true, data: { node_id: nodeId, action }, timestamp: new Date().toISOString() } }
            : { statusCode: 404, body: { success: false, error: 'Active worker node not found.' } };
        } catch (error) {
          if (error instanceof TypeError) return { statusCode: 400, body: { success: false, error: error.message } };
          console.error('[House Model Space] Node update failed:', error?.message || error);
          return { statusCode: 500, body: { success: false, error: 'Could not update the worker node.' } };
        }
      }

      // A per-tab lease tells House that a human is actively engaged with a
      // resident. It is scoped to the authenticated principal and exact
      // conversation/resident pair; the registry aggregates tabs and devices.
      if (path === 'human-interaction' && method === 'POST') {
        const registry = this.humanInteractionRegistry;
        if (!registry || !principal || !['owner', 'user'].includes(principal.kind)) {
          return { statusCode: 401, body: { success: false, error: 'Authentication required' } };
        }
        const action = body?.action;
        const leaseId = body?.lease_id;
        try {
          if (action === 'release') {
            const released = registry.release({ lease_id: leaseId, principal });
            if (released.released && released.active_leases === 0) {
              this.autonomyScheduler?.wakeResident?.(released.resident_id, { source: 'human_interaction_ended' });
            }
            return { statusCode: 200, body: { success: true, data: released, timestamp: new Date().toISOString() } };
          }
          if (action !== 'renew') {
            return { statusCode: 400, body: { success: false, error: 'Action must be renew or release' } };
          }
          const residentId = body?.resident_id;
          const conversationId = body?.conversation_id;
          const resident = typeof residentId === 'string' ? this.storage.getResident(residentId) : null;
          const conversation = typeof conversationId === 'string' ? this.storage.getConversation(conversationId) : null;
          if (!resident || resident.status !== 'active' || !conversation ||
              !this.storage.isConversationParticipant(conversationId, 'resident', residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident conversation not found' } };
          }
          if (principal.kind === 'user' &&
              (!this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId) ||
               !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId))) {
            return { statusCode: 404, body: { success: false, error: 'Resident conversation not found' } };
          }
          const lease = registry.renew({
            lease_id: leaseId,
            resident_id: residentId,
            conversation_id: conversationId,
            principal,
          });
          return { statusCode: 200, body: { success: true, data: lease, timestamp: new Date().toISOString() } };
        } catch (error) {
          const forbidden = /another principal/.test(error.message);
          return {
            statusCode: forbidden ? 403 : 400,
            body: { success: false, error: error.message, timestamp: new Date().toISOString() },
          };
        }
      }

      // Owner-only human account administration.
      if (path === 'users') {
        if (method === 'GET') {
          return { statusCode: 200, body: { success: true, data: this.storage.listHouseUsers(), timestamp: new Date().toISOString() } };
        }
        if (method === 'POST') {
          const user = this.storage.createHouseUser(body || {});
          const generated = createUserApiKey();
          const key = this.storage.createHouseUserApiKey({
            user_id: user.id, key_hash: generated.key_hash, key_prefix: generated.key_prefix,
            label: body?.key_label || 'Primary key',
          });
          return { statusCode: 201, body: { success: true, data: { user, key: { ...key, api_key: generated.key } }, timestamp: new Date().toISOString() } };
        }
      }
      {
        let match = path.match(/^users\/([^/]+)$/);
        if (match && method === 'PATCH') {
          const user = this.storage.setHouseUserStatus(match[1], body?.status);
          if (body?.status === 'disabled') this.userSessions.revokeUser(match[1]);
          return { statusCode: user ? 200 : 404, body: { success: Boolean(user), data: user, timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/api-keys$/);
        if (match && method === 'GET') {
          return {
            statusCode: 200,
            body: { success: true, data: this.storage.listHouseUserApiKeys(match[1]), timestamp: new Date().toISOString() },
          };
        }
        if (match && method === 'POST') {
          const user = this.storage.getHouseUser(match[1]);
          if (!user || user.status !== 'active') return { statusCode: 404, body: { success: false, error: 'Active user not found' } };
          const generated = createUserApiKey();
          const key = this.storage.createHouseUserApiKey({
            user_id: user.id, key_hash: generated.key_hash, key_prefix: generated.key_prefix,
            label: body?.label || 'Additional key',
          });
          return { statusCode: 201, body: { success: true, data: { ...key, api_key: generated.key }, timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/api-keys\/([^/]+)$/);
        if (match && method === 'DELETE') {
          const revoked = this.storage.revokeHouseUserApiKey(match[1], match[2]);
          if (revoked) this.userSessions.revokeUser(match[1]);
          return { statusCode: revoked ? 200 : 404, body: { success: revoked, data: { revoked, user_sessions_revoked: revoked }, timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/resident-access$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: { success: true, data: this.storage.listHouseUserResidentAccess(match[1]), timestamp: new Date().toISOString() } };
        }
        match = path.match(/^users\/([^/]+)\/resident-access\/([^/]+)$/);
        if (match && method === 'PUT') {
          this.storage.grantHouseUserResidentAccess(match[1], match[2]);
          return { statusCode: 200, body: { success: true, data: this.storage.listHouseUserResidentAccess(match[1]), timestamp: new Date().toISOString() } };
        }
        if (match && method === 'DELETE') {
          const revoked = this.storage.revokeHouseUserResidentAccess(match[1], match[2]);
          return { statusCode: revoked ? 200 : 404, body: { success: revoked, data: { revoked }, timestamp: new Date().toISOString() } };
        }
      }

      if (path === 'users/available' && method === 'GET') {
        const residentIds = [...new Set(String(query.resident_ids || query.resident_id || '')
          .split(',').map(value => value.trim()).filter(Boolean))];
        if (principal?.kind === 'user' &&
            residentIds.some(id => !this.storage.isHouseUserGrantedResident(principal.subjectId, id))) {
          return { statusCode: 403, body: { success: false, error: 'You do not have access to every selected resident' } };
        }
        return {
          statusCode: 200,
          body: {
            success: true,
            data: this.storage.listEligibleHouseUsersForResidents(
              residentIds, principal?.kind === 'user' ? principal.subjectId : null,
            ),
            timestamp: new Date().toISOString(),
          },
        };
      }

      if (path === 'users/me' && method === 'GET' && principal?.kind === 'user') {
        const user = this.storage.getHouseUser(principal.subjectId);
        if (!user || user.status !== 'active') return { statusCode: 401, body: { success: false, error: 'User account is no longer active' } };
        return {
          statusCode: 200,
          body: {
            success: true,
            data: {
              user,
              residents: this.storage.listHouseUserResidentAccess(user.id),
              pending_invitations: this.storage.listPendingConversationInvitations(user.id),
            },
            timestamp: new Date().toISOString(),
          },
        };
      }
      if (path === 'conversations/invitations' && method === 'GET' && principal?.kind === 'user') {
        return { statusCode: 200, body: this.api.listUserConversationInvitations(principal.subjectId) };
      }
      {
        const invitationMatch = path.match(/^conversations\/([^/]+)\/invitations\/(accept|decline)$/);
        if (invitationMatch && method === 'POST' && principal?.kind === 'user') {
          const result = this.api.respondToUserConversationInvitation(
            principal.subjectId, invitationMatch[1], invitationMatch[2],
          );
          return { statusCode: result.success ? 200 : 404, body: result };
        }
        const createInviteMatch = path.match(/^conversations\/([^/]+)\/invitations$/);
        if (createInviteMatch && method === 'POST' && principal?.kind === 'user') {
          const result = this.api.inviteUserToConversation(
            principal.subjectId, createInviteMatch[1], body?.user_id,
          );
          return { statusCode: result.success ? 201 : 403, body: result };
        }
      }

      // Full diagnostic trace exports are owner-authenticated downloads. The
      // trace ID is resolved only against the in-memory trace buffer; no
      // caller-controlled filesystem path is accepted.
      {
        const match = path.match(/^diagnostics\/traces\/([0-9a-f-]{36})\/export$/i);
        if (match && method === 'GET') {
          const traceId = match[1];
          const serialized = houseDebug.exportTrace(traceId);
          if (!serialized) {
            return { statusCode: 404, body: { success: false, error: 'Diagnostic trace not found or expired' } };
          }
          return {
            statusCode: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': 'attachment; filename="house-trace-' + traceId + '.json"',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
            body: Buffer.from(serialized, 'utf8'),
          };
        }
      }


      if (path === 'tool-approvals' && method === 'GET') {
        return { statusCode: 200, body: { success: true, data: this.toolApprovalManager.listPending(), timestamp: new Date().toISOString() } };
      }
      {
        const prefix = 'tool-approvals/';
        const suffix = '/decision';
        if (path.startsWith(prefix) && path.endsWith(suffix) && method === 'POST') {
          const approvalId = path.slice(prefix.length, -suffix.length);
          const result = this.toolApprovalManager.decide(approvalId, body || {}, principal);
          return { statusCode: result.success ? 200 : 409, body: { ...result, timestamp: new Date().toISOString() } };
        }
      }


      // Read-only OllamaDB catalog access is independent of the local inference
      // daemon. Its API key remains inside the server-side catalog provider.
      if (path === 'inference/managed/catalog' && method === 'GET') {
        try {
          const data = query.refresh === 'true'
            ? await this.ollamaDbCatalog?.refresh?.({ force: true })
            : this.ollamaDbCatalog?.getCatalog?.() || {
              provider: 'ollamadb', popular_models: [], status: { configured: false },
            };
          return {
            statusCode: 200,
            body: { success: true, data, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'Could not load the cached OllamaDB catalog: ' + error.message } };
        }
      }

      if (path === 'inference/managed/catalog/search' && method === 'GET') {
        const search = typeof query.q === 'string' ? query.q.trim() : '';
        if (search.length > 100 || [...search].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
          return { statusCode: 400, body: { success: false, error: 'Catalog search text must be no longer than 100 characters and contain no control characters.' } };
        }
        try {
          const result = await this.ollamaDbCatalog.search(search);
          return {
            statusCode: 200,
            body: { success: true, data: result, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'OllamaDB model search failed: ' + error.message } };
        }
      }

      // Owner-only lifecycle management for the House-owned Ollama model store.
      // These routes fail closed in external-Ollama mode; they never mutate a
      // separately installed system Ollama service.
      if (path === 'inference/managed/models' && method === 'GET') {
        if (!this.#getManagedInferenceEndpoint()) {
          return {
            statusCode: 409,
            body: { success: false, error: 'The House-managed Ollama daemon is not running. Model management is unavailable while House uses external Ollama.' },
          };
        }
        try {
          return {
            statusCode: 200,
            body: {
              success: true,
              data: await this.#getManagedInferenceModelInventory(),
              timestamp: new Date().toISOString(),
            },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'Could not inspect the House model store: ' + error.message } };
        }
      }

      if (path === 'inference/managed/models/pull' && method === 'GET') {
        try {
          return {
            statusCode: 200,
            body: { success: true, data: await this.managedModelPullManager.getStatus(), timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 500, body: { success: false, error: 'Could not load model download status: ' + error.message } };
        }
      }

      const managedPullJobMatch = path.match(/^inference\/managed\/models\/pull\/([^/]+)(?:\/(cancel))?$/);
      if (managedPullJobMatch && managedPullJobMatch[2] === 'cancel' && method === 'POST') {
        try {
          const job = await this.managedModelPullManager.cancel(decodeURIComponent(managedPullJobMatch[1]));
          if (!job) return { statusCode: 404, body: { success: false, error: 'Model download job not found.' } };
          return { statusCode: 200, body: { success: true, data: { job }, timestamp: new Date().toISOString() } };
        } catch (error) {
          return { statusCode: 500, body: { success: false, error: 'Could not cancel the model download: ' + error.message } };
        }
      }
      if (managedPullJobMatch && !managedPullJobMatch[2] && method === 'GET') {
        try {
          const job = await this.managedModelPullManager.getJob(decodeURIComponent(managedPullJobMatch[1]));
          if (!job) return { statusCode: 404, body: { success: false, error: 'Model download job not found.' } };
          return { statusCode: 200, body: { success: true, data: { job }, timestamp: new Date().toISOString() } };
        } catch (error) {
          return { statusCode: 500, body: { success: false, error: 'Could not load the model download job: ' + error.message } };
        }
      }

      if (path === 'inference/managed/models/pull' && method === 'POST') {
        const endpoint = this.#getManagedInferenceEndpoint();
        if (!endpoint) {
          return {
            statusCode: 409,
            body: { success: false, error: 'The House-managed Ollama daemon is not running. Pulling models is unavailable while House uses external Ollama.' },
          };
        }
        const model = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/.test(model) || model.split('/').some(part => part === '..')) {
          return { statusCode: 400, body: { success: false, error: 'Enter a valid Ollama model name, such as qwen3.5:4b or namespace/model:tag.' } };
        }
        try {
          const job = await this.managedModelPullManager.start(model);
          return {
            statusCode: 202,
            body: { success: true, data: { job }, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          if (error.code === 'PULL_ALREADY_ACTIVE') {
            return {
              statusCode: 409,
              body: { success: false, error: error.message, data: { job: error.activeJob } },
            };
          }
          return { statusCode: 502, body: { success: false, error: 'Could not start the House model download: ' + error.message } };
        }
      }

      if (path === 'inference/managed/models/delete' && method === 'POST') {
        const endpoint = this.#getManagedInferenceEndpoint();
        if (!endpoint) {
          return {
            statusCode: 409,
            body: { success: false, error: 'The House-managed Ollama daemon is not running. Model removal is unavailable while House uses external Ollama.' },
          };
        }
        const model = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/.test(model) || model.split('/').some(part => part === '..')) {
          return { statusCode: 400, body: { success: false, error: 'A valid installed model name is required.' } };
        }
        const pullStatus = await this.managedModelPullManager.getStatus();
        if (pullStatus.active_job) {
          return { statusCode: 409, body: { success: false, error: 'Wait for the active model download to finish before removing a model.' } };
        }
        try {
          const inventory = await this.#getManagedInferenceModelInventory();
          if (inventory?.running_models_error) {
            return { statusCode: 503, body: { success: false, error: 'House Ollama could not confirm which models are loaded. Removal is blocked until that inventory is available.' } };
          }
          const selected = inventory?.models?.find(item => item.name === model);
          if (!selected) return { statusCode: 404, body: { success: false, error: 'That model is not installed in House Ollama.' } };
          if (!selected.removable) {
            return {
              statusCode: 409,
              body: { success: false, error: 'This model cannot be removed yet: ' + selected.removal_blockers.join('; '), data: selected },
            };
          }
          const response = await this.managedInferenceFetch(endpoint.baseUrl + '/api/delete', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ model }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            const detail = await response.json().catch(() => ({}));
            return { statusCode: 502, body: { success: false, error: detail.error || 'House Ollama could not remove the model (HTTP ' + response.status + ').' } };
          }
          return {
            statusCode: 200,
            body: { success: true, data: { model, removed: true }, timestamp: new Date().toISOString() },
          };
        } catch (error) {
          return { statusCode: 502, body: { success: false, error: 'Model removal failed: ' + error.message } };
        }
      }

      if (path === 'settings') {
        if (method === 'GET') return { statusCode: 200, body: this.api.getHouseSettings() };
        if (method === 'PATCH') return { statusCode: 200, body: this.api.updateHouseSettings(body) };
      }
      if (path === 'models' && method === 'GET') return { statusCode: 200, body: await this.api.listAvailableModels() };
      if (path === 'providers/ollama/models' && method === 'GET') {
        return {
          statusCode: 200,
          body: {
            success: true,
            data: await this.ollamaDiscovery.discover(),
            timestamp: new Date().toISOString(),
          },
        };
      }

      // Residents. Human users receive only explicitly granted residents.
      if (path === 'residents') {
        if (method === 'POST') return { statusCode: 201, body: await this.api.createResident(body) };
        if (method === 'GET' && principal?.kind === 'user') {
          const rows = this.storage.listResidentsForHouseUser(principal.subjectId);
          return {
            statusCode: 200,
            body: {
              success: true,
              data: { data: rows, pagination: { current_page: 1, total_pages: 1, total: rows.length, per_page: rows.length } },
              timestamp: new Date().toISOString(),
            },
          };
        }
        if (method === 'GET') return { statusCode: 200, body: await this.api.listResidents(query) };
      }

      // Owner-controlled runtime recovery is backed by House's durable provider-attempt journal.
      {
        const match = path.match(/^residents\/([^/]+)\/runtime-recovery(?:\/(cancel|reconcile|reconcile-legacy))?$/);
        if (match) {
          const [, residentId, action] = match;
          if (!action && method === 'GET') {
            return { statusCode: 200, body: await this.api.getResidentRuntimeRecovery(residentId) };
          }
          if (action === 'cancel' && method === 'POST') {
            const result = await this.api.cancelResidentRuntimeRecovery(residentId);
            return { statusCode: result.success ? 200 : 409, body: result };
          }
          if (action === 'reconcile' && method === 'POST') {
            const result = await this.api.reconcileResidentRuntimeRecovery(residentId, body || {});
            return { statusCode: result.success ? 200 : 409, body: result };
          }
          if (action === 'reconcile-legacy' && method === 'POST') {
            const result = await this.api.reconcileResidentLegacyProviderOutcomes(residentId, body || {});
            return { statusCode: result.success ? 200 : 409, body: result };
          }
        }
      }

      // Resident-scoped memory access. Reads respect resident grants; memory
      // governance through the owner UI is explicitly owner-only. Resident-side
      // edits use the authenticated resident capability tools instead.
      {
        const accessAllowed = residentId =>
          principal?.kind === 'owner' ||
          (principal?.kind === 'user' && this.storage.isHouseUserGrantedResident(principal.subjectId, residentId));
        const requireOwner = () => principal?.kind === 'owner';

        const historyMatch = path.match(/^residents\/([^/]+)\/memories\/([^/]+)\/history$/);
        if (historyMatch && method === 'GET') {
          const [, residentId, memoryId] = historyMatch;
          if (!accessAllowed(residentId)) return { statusCode: 404, body: { success: false, error: 'Memory not found' } };
          return { statusCode: 200, body: this.api.getResidentMemoryHistory(memoryId, residentId) };
        }

        const tagsMatch = path.match(/^residents\/([^/]+)\/memories\/([^/]+)\/tags$/);
        if (tagsMatch && method === 'POST') {
          const [, residentId, memoryId] = tagsMatch;
          if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to change memory organization' } };
          const result = this.api.manageResidentMemoryTags(residentId, memoryId, body?.action, body?.tags || []);
          return { statusCode: result.success ? 200 : 400, body: result };
        }

        const statusMatch = path.match(/^residents\/([^/]+)\/memories\/([^/]+)\/status$/);
        if (statusMatch && method === 'POST') {
          const [, residentId, memoryId] = statusMatch;
          if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to change memory status' } };
          if (!['active', 'disputed', 'archived', 'deleted'].includes(body?.status)) {
            return { statusCode: 400, body: { success: false, error: 'Unsupported memory status' } };
          }
          const result = this.api.setResidentMemoryStatus(memoryId, residentId, body.status, body.reason);
          return { statusCode: result.success ? 200 : 400, body: result };
        }

        const match = path.match(/^residents\/([^/]+)\/memories\/([^/]+)$/);
        if (match) {
          const [, residentId, memoryId] = match;
          if (!accessAllowed(residentId)) return { statusCode: 404, body: { success: false, error: 'Memory not found' } };
          if (method === 'GET') return { statusCode: 200, body: this.api.getMemory(memoryId, residentId) };
          if (method === 'PUT') {
            if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to revise a memory' } };
            const result = this.api.updateResidentMemory(memoryId, residentId, body || {});
            return { statusCode: result.success ? 200 : 400, body: result };
          }
          if (method === 'DELETE') {
            if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to delete a memory' } };
            const result = this.api.setResidentMemoryStatus(memoryId, residentId, 'deleted', 'Owner moved this memory to the deleted state.');
            return { statusCode: result.success ? 200 : 400, body: result };
          }
        }

        const retractLinkMatch = path.match(/^residents\/([^/]+)\/memory-links\/([^/]+)\/retract$/);
        if (retractLinkMatch && method === 'POST') {
          const [, residentId, linkId] = retractLinkMatch;
          if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to retract memory relationships' } };
          const result = this.api.retractResidentMemoryLink(residentId, linkId, body?.reason);
          return { statusCode: result.success ? 200 : 400, body: result };
        }

        const memoryLinksMatch = path.match(/^residents\/([^/]+)\/memory-links$/);
        if (memoryLinksMatch) {
          const residentId = memoryLinksMatch[1];
          if (!accessAllowed(residentId)) return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.listResidentMemoryLinks(residentId, query.memory_id || null) };
          }
          if (method === 'POST') {
            if (!requireOwner()) return { statusCode: 403, body: { success: false, error: 'Owner access is required to link memories' } };
            const result = this.api.createResidentMemoryLink(residentId, body || {});
            return { statusCode: result.success ? 201 : 400, body: result };
          }
        }
      }

      // Resident-authored visual identity is House-owned. Owners retain full
      // proposal history; human users can review pending proposals only for
      // residents explicitly granted to their account.
      {
        const match = path.match(/^residents\/([^/]+)\/visual-identity$/);
        if (match && method === 'GET') {
          const residentId = match[1];
          if (principal?.kind === 'user') {
            if (!this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
              return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
            }
            const identity = this.api.getResidentVisualIdentity(residentId);
            if (!identity.success) return { statusCode: 404, body: identity };
            return {
              statusCode: 200,
              body: {
                ...identity,
                data: {
                  active_palette: identity.data.active_palette || null,
                  proposals: (identity.data.proposals || []).filter(item => item.status === 'pending'),
                  palette_library: identity.data.palette_library || [],
                },
              },
            };
          }
          return { statusCode: 200, body: this.api.getResidentVisualIdentity(residentId) };
        }
        const proposalMatch = path.match(/^residents\/([^/]+)\/visual-identity\/proposals\/([^/]+)\/decision$/);
        if (proposalMatch && method === 'POST') {
          const residentId = proposalMatch[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          if (principal?.kind !== 'owner' && principal?.kind !== 'user') {
            return { statusCode: 403, body: { success: false, error: 'Palette review is not permitted' } };
          }
          return {
            statusCode: 200,
            body: this.api.reviewResidentVisualPalette(residentId, proposalMatch[2], body || {}, principal),
          };
        }
        const paletteLibraryMatch = path.match(/^residents\/([^/]+)\/visual-identity\/library\/([^/]+)\/(activate|favorite|duplicate|update)$/);
        if (paletteLibraryMatch && method === 'POST') {
          const [, residentId, paletteId, action] = paletteLibraryMatch;
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          if (!['owner', 'user'].includes(principal?.kind)) {
            return { statusCode: 403, body: { success: false, error: 'Palette library access is not permitted' } };
          }
          const response = action === 'activate'
            ? this.api.activateResidentVisualPalette(residentId, paletteId)
            : action === 'favorite'
              ? this.api.setResidentVisualPaletteFavorite(residentId, paletteId, body || {})
              : action === 'duplicate'
                ? this.api.duplicateResidentVisualPalette(residentId, paletteId, body || {}, principal)
                : this.api.updateResidentVisualPalette(residentId, paletteId, body || {});
          return { statusCode: response.success ? 200 : 400, body: response };
        }
      }

      // Owner-readable resident lifecycle state and explicit lifecycle controls.
      {
        const match = path.match(/^residents\/([^/]+)\/lifecycle$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.getResidentLifecycle(match[1]) };
        }
        if (match && method === 'POST') {
          return { statusCode: 200, body: await this.api.controlResidentLifecycle(match[1], body || {}) };
        }
      }

      // Owner-controlled per-resident autonomy settings. Autonomy defaults OFF.
      {
        const match = path.match(/^residents\/([^/]+)\/autonomy$/);
        if (match) {
          if (method === 'GET') return { statusCode: 200, body: this.api.getResidentAutonomy(match[1]) };
          if (method === 'PATCH') return { statusCode: 200, body: this.api.updateResidentAutonomy(match[1], body || {}) };
        }
      }

      // Owner-controlled resident capability grants and revocations. This
      // route is protected by the existing owner-authenticated /api boundary.
      {
        let match = path.match(/^residents\/([^/]+)\/capabilities$/);
        if (match && method === 'GET') return { statusCode: 200, body: this.api.listResidentCapabilities(match[1]) };
        match = path.match(/^residents\/([^/]+)\/capabilities\/([a-z_]+)$/);
        if (match && method === 'PATCH') return { statusCode: 200, body: this.api.setResidentCapability(match[1], match[2], body || {}) };
      }

      // Owner-only inference usage telemetry. This returns numeric measurements
      // and model identifiers only; prompts and completions are never stored here.
      {
        const match = path.match(/^residents\/([^/]+)\/inference-usage$/);
        if (match && method === 'GET') {
          const residentId = match[1];
          if (!this.storage.getResident(residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found', timestamp: new Date().toISOString() } };
          }
          const summary = this.storage.getInferenceUsageSummary({ resident_id: residentId });
          const invocations = this.storage.listInferenceInvocations({
            resident_id: residentId,
            limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 100),
            offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
          });
          return { statusCode: 200, body: { success: true, data: { summary, invocations }, timestamp: new Date().toISOString() } };
        }
      }

      // House-owned resident agency records
      {
        let match = path.match(/^residents\/([^/]+)\/(goals|tasks|projects|activity)$/);
        if (match) {
          const [, residentId, collection] = match;
          const queryOptions = {
            status: query.status,
            goal_id: query.goal_id,
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          };
          if (collection === 'goals') {
            if (method === 'GET') return { statusCode: 200, body: this.api.listGoals(residentId, queryOptions) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createGoal(residentId, body) };
          }
          if (collection === 'tasks') {
            if (method === 'GET') return { statusCode: 200, body: this.api.listTasks(residentId, queryOptions) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createTask(residentId, body) };
          }
          if (collection === 'projects') {
            if (method === 'GET') return { statusCode: 200, body: this.api.listProjects(residentId) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createProject(residentId, body) };
          }
          if (collection === 'activity' && method === 'GET') {
            return { statusCode: 200, body: this.api.listAgencyActivity(residentId, queryOptions) };
          }
        }

        match = path.match(/^residents\/([^/]+)\/(goals|tasks)\/([^/]+)$/);
        if (match && method === 'PATCH') {
          const [, residentId, collection, recordId] = match;
          if (collection === 'goals') return { statusCode: 200, body: this.api.updateGoal(residentId, recordId, body) };
          if (collection === 'tasks') return { statusCode: 200, body: this.api.updateTask(residentId, recordId, body) };
        }
      }

      // House-owned resident relationships and membership-scoped shared conversations
      {
        let match = path.match(/^residents\/([^/]+)\/relationships$/);
        if (match) {
          if (method === 'GET') return { statusCode: 200, body: this.api.listRelationships(match[1]) };
          if (method === 'POST') return { statusCode: 201, body: this.api.createRelationship(match[1], body) };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations$/);
        if (match) {
          if (method === 'GET') return { statusCode: 200, body: this.api.listSharedConversations(match[1]) };
          if (method === 'POST') return { statusCode: 201, body: this.api.createSharedConversation(match[1], body) };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations\/([^/]+)$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.getSharedConversation(match[1], match[2]) };
        }
        if (match && method === 'PATCH' && body?.status === 'archived') {
          return { statusCode: 200, body: this.api.archiveSharedConversation(match[1], match[2]) };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations\/([^/]+)\/members\/([^/]+)$/);
        if (match && method === 'DELETE') {
          return {
            statusCode: 200,
            body: this.api.removeSharedConversationMember(match[1], match[2], match[3]),
          };
        }
        match = path.match(/^residents\/([^/]+)\/shared-conversations\/([^/]+)\/messages$/);
        if (match) {
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.listSharedMessages(match[1], match[2], {
              limit: Math.min(Math.max(parseInt(query.limit) || 50, 1), 500),
              offset: Math.max(parseInt(query.offset) || 0, 0),
            }) };
          }
          if (method === 'POST') return { statusCode: 201, body: this.api.addSharedMessage(match[1], match[2], body) };
        }
      }

      // Owner-only cancellation for the active resident planning cycle.
      {
        const match = path.match(/^residents\/([^/]+)\/agency\/cycle\/cancel$/);
        if (match && method === 'POST') {
          const result = await this.api.cancelAgencyCycle(match[1]);
          return { statusCode: result.success ? 200 : 409, body: result };
        }
      }

      // Explicit owner-triggered resident agency cycle (never scheduled automatically)
      {
        const match = path.match(/^residents\/([^/]+)\/agency\/cycle$/);
        if (match && method === 'POST') {
          const result = await this.api.runAgencyCycle(match[1], body || {}, { idempotency_key: headers['idempotency-key'] });
          return { statusCode: result.code === 'AGENCY_CYCLE_IN_PROGRESS' ? 409 : 200, body: result };
        }
      }

      // Owner-only long-running work run inspection and lifecycle controls.
      {
        let match = path.match(/^residents\/([^/]+)\/work-runs$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.listResidentWorkRuns(match[1], {
            limit: Math.min(Math.max(parseInt(query.limit) || 50, 1), 200),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          }) };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)\/interjections$/);
        if (match && method === 'POST') {
          const result = await this.api.interjectResidentWorkRun(match[1], match[2], body || {});
          return {
            statusCode: result.success ? 202 : result.code === 'WORK_RUN_NOT_INTERJECTABLE' ? 409 : 400,
            body: result,
          };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)\/recovery$/);
        if (match && method === 'POST') {
          const result = await this.api.reconcileResidentWorkRunRecovery(match[1], match[2], body || {});
          return {
            statusCode: result.success ? 200 : [
              'HOUSE_EXECUTION_STILL_ACTIVE',
              'WORK_RUN_OUTCOMES_STILL_UNRESOLVED',
              'WORK_LEASE_STILL_ACTIVE',
              'WORK_LEASE_SETTLEMENT_FAILED',
            ].includes(result.code) ? 409 : 400,
            body: result,
          };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)$/);
        if (match && method === 'POST') {
          const result = await this.api.controlResidentWorkRun(match[1], match[2], body || {});
          return {
            statusCode: result.success ? 200 :
              ['WORK_RUN_BLOCKED_UNCERTAIN', 'WORK_RUN_NOT_PAUSABLE'].includes(result.code) ? 409 : 400,
            body: result,
          };
        }
      }

      // Owner-only interrupted-work review and checkpoint continuation.
      {
        let match = path.match(/^residents\/([^/]+)\/work-recovery$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.listResidentWorkRecovery(match[1], {
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          }) };
        }
        match = path.match(/^residents\/([^/]+)\/checkpoints\/([^/]+)\/archive$/);
        if (match && method === 'POST') {
          const result = await this.api.archiveResidentWorkCheckpoint(match[1], match[2], body || {});
          return { statusCode: result.success ? 200 : result.code === 'WORK_CHECKPOINT_NOT_ARCHIVABLE' ? 409 : 400, body: result };
        }
        match = path.match(/^residents\/([^/]+)\/checkpoints\/([^/]+)\/continue$/);
        if (match && method === 'POST') {
          const result = await this.api.continueResidentWorkFromCheckpoint(match[1], match[2], body || {});
          return { statusCode: result.success ? 202 : result.code === 'WORK_RECOVERY_BLOCKED' ? 409 : 400, body: result };
        }
      }

      // Durable resident work checkpoints
      {
        let match = path.match(/^residents\/([^/]+)\/checkpoints$/);
        if (match) {
          const [, residentId] = match;
          const queryOptions = {
            status: query.status,
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          };
          if (method === 'GET') return { statusCode: 200, body: this.api.listWorkCheckpoints(residentId, queryOptions) };
          if (method === 'POST') return { statusCode: 201, body: this.api.createWorkCheckpoint(residentId, body) };
        }
        match = path.match(/^residents\/([^/]+)\/checkpoints\/([^/]+)$/);
        if (match && method === 'PATCH') {
          return { statusCode: 200, body: this.api.updateWorkCheckpoint(match[1], match[2], body) };
        }
      }

      // Room Member operations (must come before generic rooms/ route)
      if (path.startsWith('residents/') && path.endsWith('/join-room') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/join-room'
        return { statusCode: 201, body: await this.api.joinRoom(id, body) };
      }

      if (path.startsWith('residents/') && path.endsWith('/leave-room') && method === 'POST') {
        const id = path.substring(10, path.length - 11); // Extract ID, excluding '/leave-room'
        return { statusCode: 200, body: await this.api.leaveRoom(id, body) };
      }

      if (path.startsWith('rooms/') && path.endsWith('/members') && method === 'GET') {
        const id = path.substring(6, path.length - 8); // Extract ID, excluding '/members'
        return { statusCode: 200, body: await this.api.listRoomMembers(id) };
      }

      if (path.startsWith('rooms/')) {
        const id = path.substring(6); // Extract ID (length of 'rooms/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getRoom(id) };
        }
      }

      // Resident experience timeline (must come before general residents/ route)
      if (path.startsWith('residents/') && path.endsWith('/experiences') && method === 'GET') {
        const match = path.match(/^residents\/([^/]+)\/experiences$/);
        if (match) {
          return {
            statusCode: 200,
            body: this.api.listExperiences(match[1], {
              limit: query.limit,
              offset: query.offset,
            }),
          };
        }
      }

      // Memory list and graph discovery are resident-scoped.
      if (path.startsWith('residents/') && path.includes('/memories')) {
        const match = path.match(/^residents\/([^/]+)\/memories$/);
        if (match && method === 'GET') {
          const residentId = match[1];
          const allowed = principal?.kind === 'owner' ||
            (principal?.kind === 'user' && this.storage.isHouseUserGrantedResident(principal.subjectId, residentId));
          if (!allowed) return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          return {
            statusCode: 200,
            body: this.api.listMemories(residentId, {
              type: query.type,
              status: query.status,
              search: query.search,
              limit: parseInt(query.limit) || 50,
              offset: parseInt(query.offset) || 0,
            }),
          };
        }
      }

      // Conversation discovery is scoped to the authenticated participant.
      if (path.startsWith('residents/') && path.includes('/conversations')) {
        const match = path.match(/^residents\/([^/]+)\/conversations$/);
        if (match && method === 'GET' && principal?.kind === 'user') {
          const residentId = match[1];
          if (!this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          return {
            statusCode: 200,
            body: this.api.listUserConversations(principal.subjectId, residentId, {
              limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 200),
              offset: Math.max(parseInt(query.offset) || 0, 0),
            }),
          };
        }
        if (match && method === 'GET') return { statusCode: 200, body: this.api.listConversations(match[1]) };
      }

      // Responses endpoint (must come before general residents/ route)
      if (path.startsWith('residents/') && path.endsWith('/responses')) {
        const match = path.match(/^residents\/([^/]+)\/responses$/);
        if (match) {
          const residentId = match[1];
          if (method === 'GET') {
            return { statusCode: 200, body: this.api.getResponses(residentId, {
              conversation_id: query.conversation_id
            }) };
          }
        }
      }

      if (path.startsWith('residents/')) {
        // Check for shutdown negotiation endpoints first
        if (path.endsWith('/shutdown/ready') && method === 'POST') {
          const id = path.substring(10, path.length - 15); // Extract ID, excluding '/shutdown/ready'
          return { statusCode: 200, body: this.api.residentShutdownReady(id) };
        }

        // Lifecycle transitions have dedicated endpoints; generic PATCH
        // cannot change status or bypass runtime cleanup.
        const activateMatch = path.match(/^residents\/([^/]+)\/activate$/);
        if (activateMatch && method === 'POST') {
          return { statusCode: 200, body: await this.api.activateResident(activateMatch[1]) };
        }

        // Check for deactivate endpoint first (must be before ID extraction)
        if (path.endsWith('/deactivate') && method === 'POST') {
          const id = path.substring(10, path.length - 11); // Extract ID, excluding '/deactivate'
          return { statusCode: 200, body: await this.api.deactivateResident(id, body) };
        }

        const id = path.substring(10); // Extract ID (length of 'residents/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getResident(id) };
        }
        if (method === 'PATCH') {
          return { statusCode: 200, body: await this.api.updateResident(id, body) };
        }
        if (method === 'DELETE') {
          return { statusCode: 200, body: await this.api.deleteResident(id) };
        }
      }

      // Shutdown negotiation endpoints
      if (path === '/shutdown/ready' && method === 'GET') {
        return { statusCode: 200, body: this.api.allResidentsShutdownReady() };
      }

      // Heartbeat endpoints
      if (path.startsWith('residents/') && path.endsWith('/heartbeat') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/heartbeat'
        return { statusCode: 200, body: this.api.residentHeartbeat(id) };
      }

      // Crash recovery endpoints
      if (path === '/residents/crash-recovery' && method === 'GET') {
        return { statusCode: 200, body: this.api.getCrashRecoveryList() };
      }

      if (method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/crash-recovery\/cleared$/);
        if (match) {
          return { statusCode: 200, body: this.api.clearCrashRecovery(match[1]) };
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/message') && method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/message$/);
        if (match) {
          const residentId = match[1];
          return {
            statusCode: 201,
            body: await this.api.sendResidentMessage(residentId, body, { idempotency_key: headers['idempotency-key'] })
          };
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/generate') && method === 'POST') {
        const match = path.match(/^residents\/([^/]+)\/generate$/);
        if (match) {
          const residentId = match[1];
          return { 
            statusCode: 200, 
            body: await this.api.generateMessage(residentId, body, { idempotency_key: headers['idempotency-key'] })
          };
        }
      }

      // Shared conversation snapshot for every connected House client.
      if (path.startsWith('conversations/') && path.endsWith('/state') && method === 'GET') {
        const match = path.match(/^conversations\/([^/]+)\/state$/);
        if (match) {
          const conversationId = match[1];
          if (principal?.kind === 'user') {
            if (!this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
              return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
            }
            this.storage.markConversationRead(conversationId, 'user', principal.subjectId);
          }
          const result = this.api.getConversationState(conversationId, {
            limit: parseInt(query.limit) || 100,
            ...(query.offset !== undefined ? { offset: parseInt(query.offset) || 0 } : {}),
          });
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Read-only native capability execution journal for a turn in this conversation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/tool-calls$/);
        if (match && method === 'GET') {
          const result = this.api.listConversationTurnToolCalls(match[1], match[2]);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Owner reconciliation is append-only evidence, never a retry or journal-state mutation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/tool-calls\/([^/]+)\/reviews$/);
        if (match && method === 'POST') {
          const result = await this.api.recordConversationTurnToolCallReview(
            match[1], match[2], match[3], body,
          );
          return { statusCode: result.success ? 201 : 400, body: result };
        }
      }

      // Owner cancellation is scoped to a durable House turn inside its conversation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/cancel$/);
        if (match && method === 'POST') {
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, match[1])) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const result = await this.api.cancelConversationTurn(match[1], match[2]);
          return { statusCode: result.success ? 200 : 409, body: result };
        }
      }

      // Persistent conversation image bytes are served only within their
      // owning conversation/message relationship and inherit owner API auth.
      {
        const match = path.match(/^conversations\/([^/]+)\/messages\/([^/]+)\/attachments\/([^/]+)$/);
        if (match && method === 'GET') {
          const [, conversationId, messageId, attachmentId] = match;
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation attachment not found' } };
          }
          const attachment = this.storage.getConversationAttachment(conversationId, messageId, attachmentId);
          if (!attachment) return { statusCode: 404, body: { success: false, error: 'Conversation attachment not found' } };
          return {
            statusCode: 200,
            headers: {
              'Content-Type': attachment.mime_type,
              'Content-Length': String(attachment.byte_size),
              'Cache-Control': 'private, max-age=31536000, immutable',
              'X-Content-Type-Options': 'nosniff',
            },
            body: Buffer.from(attachment.data),
          };
        }
      }

      // Conversation messages endpoints
      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'POST') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = match[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const result = await this.api.addConversationMessage(conversationId, body, {
            idempotency_key: headers['idempotency-key'],
            actor: principal,
            targetResidentId: body?.target_resident_id || null,
          });
          return {
            statusCode: result.success ? 201 : result.code === 'PROVIDER_OUTCOME_UNCERTAIN' ? 409 : 400,
            body: result,
          };
        }
      }

      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'GET') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = match[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          if (principal?.kind === 'user') this.storage.markConversationRead(conversationId, 'user', principal.subjectId);
          return { statusCode: 200, body: this.api.listConversationMessages(conversationId, {
            limit: parseInt(query.limit) || 50,
            offset: parseInt(query.offset) || 0,
          }) };
        }
      }

      // Rooms
      if (path === 'rooms') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createRoom(body) };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: await this.api.listRooms(query.type || null) };
        }
      }

      // Memories
      if (path === 'memories') {
        if (method === 'POST') {
          return { statusCode: 201, body: await this.api.createMemory(body) };
        }
      }

      if (path.startsWith('memories/')) {
        const id = path.substring(9); // Extract ID (length of 'memories/')
        if (principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'Owner access is required for unscoped memory access' } };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getMemory(id) };
        }
        if (method === 'DELETE') {
          const result = this.api.deleteMemory(id, null, 'Owner moved this memory to the deleted state.');
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Create private human conversations or owner-managed resident conversations.
      if (path === 'conversations' && method === 'POST') {
        if (principal?.kind === 'user') {
          const result = this.api.createUserConversation(principal.subjectId, body || {});
          return { statusCode: result.success ? 201 : 400, body: result };
        }
        return { statusCode: 201, body: this.api.createConversation(body) };
      }
      {
        const participantMatch = path.match(/^conversations\/([^/]+)\/participants$/);
        if (participantMatch && method === 'GET') {
          const conversationId = participantMatch[1];
          if (principal?.kind === 'user' &&
              !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          return {
            statusCode: 200,
            body: { success: true, data: this.storage.getConversationParticipants(conversationId), timestamp: new Date().toISOString() },
          };
        }
      }

      if (path.startsWith('conversations/')) {
        const id = path.substring(14); // Extract ID (length of 'conversations/')
        if (method === 'GET') {
          return { statusCode: 200, body: this.api.getConversation(id) };
        }
      }

      // Room Member operations
      if (path.startsWith('residents/') && path.endsWith('/join-room') && method === 'POST') {
        const id = path.substring(10, path.length - 10); // Extract ID, excluding '/join-room'
        return { statusCode: 201, body: this.api.joinRoom(id, body) };
      }

      if (path.startsWith('residents/') && path.endsWith('/leave-room') && method === 'POST') {
        const id = path.substring(10, path.length - 11); // Extract ID, excluding '/leave-room'
        return { statusCode: 200, body: this.api.leaveRoom(id, body) };
      }

      // Runtime Integration operations
      if (path.startsWith('residents/') && path.endsWith('/runtime-attach') && method === 'POST') {
        const id = path.substring(10, path.length - 15); // Extract ID, excluding '/runtime-attach'
        return { statusCode: 200, body: await this.api.attachRuntime(id, { ...body, serverInstance: { runtime: this.runtime } }) };
      }

      if (path.startsWith('residents/') && path.endsWith('/runtime-detach') && method === 'POST') {
        const id = path.substring(10, path.length - 15); // Extract ID, excluding '/runtime-detach'
        return { statusCode: 200, body: await this.api.detachRuntime(id) };
      }

      // Debug routes (removed)
      // The room member routes are now before the generic rooms/ route
    }

    // Tools API routes
    if (pathname.startsWith('/api/tools/')) {
      const path = pathname.substring(11); // Remove '/api/tools/'

      // Resident-authored proposals are separate from executable tool records.
      // These review endpoints inherit the owner-only /api authentication boundary.
      if (path === 'proposals' && method === 'GET') {
        return {
          statusCode: 200,
          body: { proposals: this.toolRegistry.getToolProposals({
            status: query.status,
            residentId: query.residentId,
          }) },
        };
      }

      const proposalReviewMatch = path.match(/^proposals\/([^/]+)\/review$/);
      if (proposalReviewMatch && method === 'POST') {
        try {
          const proposal = await this.toolRegistry.reviewToolProposal(
            decodeURIComponent(proposalReviewMatch[1]),
            {
              decision: body?.decision,
              reviewNote: body?.reviewNote ?? null,
              reviewerOwnerId: principal?.kind === 'owner' ? principal.subjectId : null,
            },
          );
          if (!proposal) return { statusCode: 404, body: { error: 'Tool proposal not found' } };
          return { statusCode: 200, body: { proposal } };
        } catch (error) {
          return { statusCode: 400, body: { error: error.message } };
        }
      }

      if (path.startsWith('proposals/') && method === 'GET') {
        const proposalId = decodeURIComponent(path.substring('proposals/'.length));
        const proposal = this.toolRegistry.getToolProposal(proposalId);
        if (!proposal) return { statusCode: 404, body: { error: 'Tool proposal not found' } };
        return { statusCode: 200, body: { proposal } };
      }

      // Handle tool-specific routes
      if (path === 'tools') {
        if (method === 'GET') {
          return { statusCode: 200, body: { tools: this.toolRegistry.getAllTools() } };
        }
        if (method === 'POST') {
          try {
            const tool = await this.toolRegistry.createTool(body);
            return { statusCode: 201, body: { tool } };
          } catch (error) {
            return { statusCode: 400, body: { error: error.message } };
          }
        }
      }

      if (path === 'tools/builtin' && method === 'GET') {
        const tools = this.toolRegistry.getBuiltinTools();
        return { statusCode: 200, body: { tools } };
      }

      if (path === 'tools/available' && method === 'GET') {
        const { residentId } = query;
        const tools = this.toolExecutor.getAvailableTools(residentId || null);
        return { statusCode: 200, body: { tools } };
      }

      if (path === 'tools/stats' && method === 'GET') {
        return { statusCode: 200, body: this.toolExecutor.getStats() };
      }

      if (path.startsWith('tools/')) {
        const toolId = path.substring(6); // Extract tool ID
        if (method === 'GET') {
          const tool = this.toolRegistry.getTool(toolId);
          if (!tool) {
            return { statusCode: 404, body: { error: 'Tool not found' } };
          }
          return { statusCode: 200, body: { tool } };
        }
        if (method === 'PUT') {
          const tool = await this.toolRegistry.updateTool(toolId, body);
          if (!tool) {
            return { statusCode: 404, body: { error: 'Tool not found' } };
          }
          return { statusCode: 200, body: { tool } };
        }
        if (method === 'DELETE') {
          const deleted = await this.toolRegistry.deleteTool(toolId);
          if (!deleted) {
            return { statusCode: 404, body: { error: 'Tool not found' } };
          }
          return { statusCode: 200, body: { success: true } };
        }
      }

      if (path.startsWith('tools/') && path.includes('/execute') && method === 'POST') {
        const toolId = path.substring(6, path.length - 8); // Extract tool ID
        const { residentId } = body;
        try {
          const result = await this.toolExecutor.executeTool(toolId, body.args || {}, residentId);
          return { statusCode: 200, body: result };
        } catch (error) {
          return { statusCode: 400, body: { error: error.message } };
        }
      }

      if (path === 'tools/available' && method === 'GET') {
        const { residentId } = query;
        const tools = this.toolExecutor.getAvailableTools(residentId || null);
        return { statusCode: 200, body: { tools } };
      }

      if (path === 'tools/stats' && method === 'GET') {
        const stats = this.toolExecutor.getStats();
        return { statusCode: 200, body: stats };
      }

      if (path === 'tools/builtin' && method === 'GET') {
        const tools = this.toolRegistry.getBuiltinTools();
        return { statusCode: 200, body: { tools } };
      }
    }

    // Actions API routes
    if (pathname.startsWith('/api/actions/')) {
      const path = pathname.substring(13); // Remove '/api/actions/'

      if (path === 'schedules') {
        if (method === 'GET') {
          return { statusCode: 200, body: { schedules: this.scheduleRegistry.getAllSchedules() } };
        }
        if (method === 'POST') {
          try {
            const schedule = await this.scheduleRegistry.createSchedule(body);
            return { statusCode: 201, body: { schedule } };
          } catch (error) {
            return { statusCode: 400, body: { error: error.message } };
          }
        }
      }

      if (path === 'schedules/stats' && method === 'GET') {
        return { statusCode: 200, body: this.actionScheduler.getStats() };
      }

      const scheduleMatch = path.match(/^schedules\/([^/]+)(?:\/(enable|disable|trigger))?$/);
      if (scheduleMatch) {
        const [, scheduleId, operation] = scheduleMatch;

        if (!operation && method === 'GET') {
          const schedule = this.scheduleRegistry.getSchedule(scheduleId);
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { schedule } };
        }
        if (!operation && method === 'PUT') {
          const schedule = await this.scheduleRegistry.updateSchedule(scheduleId, body);
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { schedule } };
        }
        if (!operation && method === 'DELETE') {
          const deleted = await this.scheduleRegistry.deleteSchedule(scheduleId);
          if (!deleted) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { success: true } };
        }
        if (method === 'PATCH' && (operation === 'enable' || operation === 'disable')) {
          const schedule = await this.scheduleRegistry.updateSchedule(scheduleId, {
            enabled: operation === 'enable',
          });
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          return { statusCode: 200, body: { schedule } };
        }
        if (method === 'PATCH' && operation === 'trigger') {
          const schedule = this.scheduleRegistry.getSchedule(scheduleId);
          if (!schedule) return { statusCode: 404, body: { error: 'Schedule not found' } };
          try {
            const result = await this.actionScheduler.triggerSchedule(schedule);
            return { statusCode: ['SCHEDULE_ALREADY_RUNNING', 'SCHEDULE_OUTCOME_UNCERTAIN', 'SCHEDULE_NOT_TRIGGERABLE'].includes(result.code) ? 409 : 200, body: result };
          } catch (error) {
            return { statusCode: 500, body: { error: error.message } };
          }
        }
      }

      if (path.startsWith('residents/') && path.endsWith('/schedules') && method === 'GET') {
        const match = path.match(/^residents\/([^/]+)\/schedules$/);
        if (match) {
          const residentId = match[1];
          const schedules = this.scheduleRegistry.getSchedulesForResident(residentId);
          return { statusCode: 200, body: { schedules } };
        }
      }

      if (path === 'schedules/stats' && method === 'GET') {
        const stats = this.actionScheduler.getStats();
        return { statusCode: 200, body: stats };
      }
    }

    // Default: 404 Not Found
    return {
      statusCode: 404,
      body: {
        success: false,
        error: 'Not found',
        timestamp: new Date().toISOString(),
      },
    };
  }
}

// Create and export a singleton server instance
export const houseServer = new HouseServer();

// Main entry point (ES module)
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('src/server.js')) {
  // Parse command line arguments
  const args = process.argv.slice(2);
  const options = { port: Number(process.env.HOUSE_PORT || 8000), host: process.env.HOUSE_HOST || '127.0.0.1' };
  
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--debug') {
      options.debug = true;
    } else if (args[i].startsWith('--debug=')) {
      options.debugCategories = args[i].slice('--debug='.length);
    } else if (args[i] === '--port' && args[i + 1]) {
      options.port = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--data-dir' && args[i + 1]) {
      options.dataDir = args[i + 1];
      i++;
    } else if (args[i] === '--runtime-model' && args[i + 1]) {
      options.runtime = options.runtime || {};
      options.runtime.model = args[i + 1];
      i++;
    }
  }
  
  // Enable before constructing the server so startup is observable.
  if (options.debugCategories !== undefined) houseDebug.setCategories(options.debugCategories);
  else if (options.debug) houseDebug.setEnabled(true);
  // Otherwise retain the logger configuration loaded from HOUSE_DEBUG.
  houseDebug.log('server', 'process_start', { node_version: process.version, platform: process.platform, debug_enabled: houseDebug.enabled });
  const server = new HouseServer(options);
  try {
    await server.start();
    houseDebug.log('server', 'listening', { host: server.host, port: server.port });
  } catch (error) {
    houseDebug.error('server', 'startup_failed', error);
    throw error;
  }
}
