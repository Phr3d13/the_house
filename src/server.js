/**
 * House Core Server
 * REST API server for resident identity and persistence
 */

import { createServer } from 'http';
import { createReadStream, createWriteStream } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { watch } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm } from 'fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { loadHouseConfiguration, resolveHouseDataDirectory } from './config/environment.js';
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
import { HouseIssueManager } from './health/issue-manager.js';
import { ResourceGovernor } from './health/resource-governor.js';
import { MaintenanceRunbooks } from './maintenance/runbooks.js';
import { createWorkspaceTools } from './tool/workspace.js';
import { DirectoryAccessManager } from './tool/directory-access.js';
import { LibraryService } from './library/library-service.js';
import { GitHubResidentDeveloper } from './development/github-developer.js';
import { ResidentSpaces } from './spaces/resident-spaces.js';
import { ScheduleRegistry } from './action/registry.js';
import { ActionScheduler } from './action/scheduler.js';
import { AutonomyScheduler } from './agency/autonomy-scheduler.js';
import { DreamingCoordinator } from './agency/dreaming-coordinator.js';
import { ResidentSnapshotCoordinator } from './continuity/resident-snapshot-coordinator.js';
import { InferenceScheduler } from './inference/inference-scheduler.js';
import { resolveResidentModelSelection } from './inference/resident-model-selection.js';
import { HouseTurnCoordinator } from './turn/turn-coordinator.js';
import { HumanInteractionRegistry } from './turn/human-interaction-registry.js';
import { ownerApiAuthentication } from './security/owner-api-key.js';
import { OwnerSessionStore } from './security/owner-session-store.js';
import { UserSessionStore } from './security/user-session-store.js';
import { createUserApiKey } from './security/user-api-key.js';
import { createOwnerPrincipal, createOwnerParticipantPrincipal, createUserPrincipal, authorize } from './security/authorization.js';
import { isAllowedRequestOrigin } from './security/request-origin.js';
import { LoginRateLimiter } from './security/login-rate-limiter.js';
import { ModelSpaceRegistry } from './model-space/registry.js';
import { ModelSpaceWorkerSession } from './model-space/worker-session.js';
import { getModelSpaceRuntimeBackendPreferences, selectModelSpaceRuntimeBackend } from './model-space/runtime-selection.js';
import { validateRuntimeCatalog } from './model-space/runtime-catalog.js';
import { createModelTransferPlan, resolveModelTransferBlob } from './model-space/model-transfer.js';
import { parseRequestTarget } from './http/request-url.js';
import { HouseVersionStatus } from './system/version-status.js';
import { houseDebug } from './diagnostics/debug-logger.js';
import { TerminalHud } from './terminal/hud.js';
import { HouseFileLogger, shouldEnableHouseFileLogging } from './diagnostics/file-logger.js';
import { EventLoopWatchdog } from './diagnostics/event-loop-watchdog.js';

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
    resolve(SERVER_SOURCE_DIR, 'ui/social-workspace.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/date-time.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/navigation-model.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/owner-admin-pages.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/resident-access-pagination.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/directory-access-manager.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/dialog-focus.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/product-navigation.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/product-navigation-plan.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/space-rail.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/common-room.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/invite-only-spaces.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/house-space.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/library-reader.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/work-workspace.js'),
    resolve(SERVER_SOURCE_DIR, 'ui/space-rail.css'),
    resolve(SERVER_SOURCE_DIR, 'ui/design-system.css'),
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

function decodeRouteSegment(value) {
  if (typeof value !== 'string') return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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

  // Windows' upstream build script installs the CPU helper first, then overlays
  // CUDA into the same flat runtime tree. Preserve both capabilities when that
  // combined legacy bundle is staged directly at <platform>-<arch>.
  if (!rootBackend) {
    for (const directory of [
      resolve(root, 'build', 'lib', 'ollama'),
      resolve(root, 'lib', 'ollama'),
    ]) {
      for (const filename of ['llama-server', 'llama-server.exe']) {
        try {
          const helper = await lstat(resolve(directory, filename));
          if (helper.isFile() && !helper.isSymbolicLink()) {
            backends.add('cpu');
            break;
          }
        } catch {}
      }
      if (backends.has('cpu')) break;
    }
  }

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

function canAccessConversationForPrincipal(storage, principal, conversationId) {
  const conversation = storage.getConversation(conversationId);
  if (!conversation || conversation.kind === 'social_direct') return false;
  if (conversation.kind === 'autonomy') {
    return principal?.kind === 'resident' && principal.subjectId === conversation.resident_id;
  }

  if (principal?.kind === 'owner') {
    // Owner governance does not grant blanket access to private room transcripts.
    return !conversation.room_id || storage.isCanonicalHouseRoom(conversation.room_id);
  }
  if (principal?.kind === 'user') {
    return storage.isHouseUserAuthorizedForConversation(principal.subjectId, conversationId);
  }
  if (principal?.kind === 'resident') {
    return storage.isResidentAuthorizedForConversation(principal.subjectId, conversationId);
  }
  return false;
}

function conversationHistoryAfterSequence(storage, principal, conversationId) {
  if (!['user', 'resident'].includes(principal?.kind)) return null;
  const access = storage.getRoomConversationHistoryAccess(
    conversationId, principal.kind, principal.subjectId,
  );
  return access.allowed && Number.isSafeInteger(access.after_sequence)
    ? access.after_sequence : null;
}

function conversationTurnIsVisibleAfterSequence(storage, turnId, afterSequence) {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) return true;
  return Boolean(storage.db.prepare(`
    SELECT 1
    FROM conversation_turns turn
    JOIN conversation_messages message
      ON message.id = turn.user_message_id
     AND message.conversation_id = turn.conversation_id
    JOIN house_conversation_message_sequences history
      ON history.message_id = message.id
    WHERE turn.id = :turn_id AND history.sequence > :after_sequence
  `).get({ ':turn_id': turnId, ':after_sequence': afterSequence }));
}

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
    const enableEventLoopWatchdog = options.eventLoopWatchdogEnabled ?? shouldEnableHouseFileLogging();
    this.eventLoopWatchdog = options.eventLoopWatchdog || (enableEventLoopWatchdog
      ? new EventLoopWatchdog({
        logPath: resolve(this.fileLogger.directoryPath, 'event-loop-watchdog.log'),
        onError: error => console.warn('[House watchdog] Worker failed:', error?.message || error),
      })
      : null);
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
    this.dataDir = resolveHouseDataDirectory({ dataDir: options.dataDir });
    // Use explicit databasePath if provided, otherwise construct from dataDir
    const databasePath = options.databasePath || resolve(this.dataDir, 'house.db');
    this.storage = new DatabaseStorage(databasePath);
    this.versionStatus = options.versionStatus || new HouseVersionStatus({
      repoRoot: dirname(SERVER_SOURCE_DIR),
    });
    this.modelSpaceRegistry = new ModelSpaceRegistry({ storage: this.storage });
    this.residentSpaces = new ResidentSpaces({ dataDir: this.dataDir });
    this.developerService = options.developerService || new GitHubResidentDeveloper({
      token: options.developerGithubToken ?? process.env.HOUSE_DEVELOPER_GITHUB_TOKEN,
      repositories: options.developerRepositories ?? process.env.HOUSE_DEVELOPER_REPOSITORIES,
      fetchImpl: options.developerFetch || globalThis.fetch,
    });
    this.eventBus = options.eventBus || new HouseEventBus({ storage: this.storage });
    this.eventStreams = new Set();
    this.uiAssetWatcher = null;
    this.modelSpaceRuntimeManifest = new Map();
    this.modelSpaceTransferPlans = new Map();
    this.modelSpaceRuntimeRoot = options.modelSpaceRuntimeRoot ||
      process.env.HOUSE_MODEL_SPACE_RUNTIME_ROOT ||
      resolve(this.dataDir, 'model-space', 'runtimes');
    this.workspaceRoot = resolve(
      options.workspaceRoot ||
      process.env.HOUSE_WORKSPACE_ROOT ||
      resolve(SERVER_SOURCE_DIR, '..'),
    );
    this.directoryAccessManager = new DirectoryAccessManager({
      storage: this.storage,
      protectedPaths: [
        resolve(this.dataDir),
        houseConfiguration.directoryPath,
        this.modelSpaceRuntimeRoot,
        process.env.OLLAMA_MODELS,
        process.env.HOUSE_MODEL_STORE_TRIAGE_DIRECTORY,
      ].filter(value => typeof value === 'string' && value.trim()),
    });
    this.libraryService = new LibraryService({
      storage: this.storage,
      dataDir: this.dataDir,
      ebookConvertPath: options.ebookConvertPath ?? process.env.HOUSE_LIBRARY_EBOOK_CONVERT,
      converter: options.libraryConverter || null,
      protectedPaths: [
        resolve(this.dataDir),
        houseConfiguration.directoryPath,
        this.workspaceRoot,
        this.modelSpaceRuntimeRoot,
        process.env.OLLAMA_MODELS,
        process.env.HOUSE_MODEL_STORE_TRIAGE_DIRECTORY,
      ].filter(value => typeof value === 'string' && value.trim()),
    });
    this.humanInteractionRegistry = new HumanInteractionRegistry();
    this.api = new HouseAPI(this.storage, {
      runtime: null,
      eventBus: this.eventBus,
      humanInteractionRegistry: this.humanInteractionRegistry,
      operationalSettings: houseConfiguration.settingsStore,
      secretSettings: houseConfiguration.secretStore,
    }); // Runtime will be set in initialize()
    this.api.libraryService = this.libraryService;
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
    // The Model Space worker uses an intentionally open, long-lived POST body.
    // Keep ordinary uploads bounded in readRequestBody() rather than applying
    // Node's whole-request timeout to every connection.
    this.requestBodyTimeoutMs = options.requestBodyTimeoutMs ?? 120_000;
    this.residentImportMaxUploadBytes = options.residentImportMaxUploadBytes ?? 2 * 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(this.residentImportMaxUploadBytes) ||
        this.residentImportMaxUploadBytes < 1024 * 1024 ||
        this.residentImportMaxUploadBytes > 8 * 1024 * 1024 * 1024) {
      throw new TypeError('residentImportMaxUploadBytes must be an integer between 1 MiB and 8 GiB');
    }
    this.residentImportUploadTimeoutMs = options.residentImportUploadTimeoutMs ?? 30 * 60 * 1000;
    if (!Number.isSafeInteger(this.residentImportUploadTimeoutMs) ||
        this.residentImportUploadTimeoutMs < 1000 ||
        this.residentImportUploadTimeoutMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('residentImportUploadTimeoutMs must be an integer between 1000 and 86400000');
    }
    if (!Number.isSafeInteger(this.requestBodyTimeoutMs) ||
        this.requestBodyTimeoutMs < 1 || this.requestBodyTimeoutMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('requestBodyTimeoutMs must be an integer between 1 and 86400000');
    }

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
      api: this.api,
      storage: this.storage,
      directoryAccessManager: this.directoryAccessManager,
      eventBus: this.eventBus,
      spaces: this.residentSpaces,
      toolRegistry: this.toolRegistry,
      approvalManager: this.toolApprovalManager,
      getTemporalContext: () => this.api.getHouseTemporalContext(),
      diagnostics: this.diagnostics,
      workspace: createWorkspaceTools({ rootDir: this.workspaceRoot }),
      developer: this.developerService,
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
    this.toolExecutor.libraryService = this.libraryService;
    this.api.toolExecutor = this.toolExecutor;
    this.scheduleRegistry = new ScheduleRegistry();
    this.actionScheduler = new ActionScheduler({
      toolExecutor: this.toolExecutor,
      scheduleRegistry: this.scheduleRegistry,
    });
    // Autonomy is a separate House-owned wake loop. All residents remain
    // opted out until the owner explicitly enables it per resident.
    this.dreamingCoordinator = null;
    this.snapshotCoordinator = null;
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
      onAssessment: async report => {
        const decision = this.resourceGovernor?.getDecision?.();
        try {
          await this.runtime?.broker?.applyResourceDecision?.(decision);
        } catch (error) {
          console.warn('[House residency] Resource reconciliation failed:', error?.message || error);
        }
        await this.issueManager?.observeAssessment?.(report);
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
      storage: this.storage,
      eventBus: this.eventBus,
      intervalMs: options.maintenanceIntervalMs ??
        Number(process.env.HOUSE_MAINTENANCE_INTERVAL_MS ?? 30 * 60_000),
    });
    // House owns the incident lifecycle. It coordinates existing evidence,
    // safe runbooks, and owner escalation without replacing source ledgers.
    this.issueManager = options.issueManager || new HouseIssueManager({
      eventBus: this.eventBus,
      storage: this.storage,
      maintenanceRunbooks: this.maintenanceRunbooks,
      getResourceDecision: () => this.resourceGovernor?.getDecision?.() || null,
    });
    // Steward reads the canonical issue manager through the same bounded executor boundary.
    this.api.issueManager = this.issueManager;
    this.toolExecutor.issueManager = this.issueManager;
    this.toolExecutor.maintenanceRunbooks = this.maintenanceRunbooks;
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
        const issueStatus = this.issueManager?.getSnapshot?.() || null;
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
          issues: issueStatus?.owner_action_required_count
            ? `${issueStatus.owner_action_required_count} owner action(s)`
            : issueStatus?.active_issue_count
              ? `${issueStatus.active_issue_count} managed issue(s)`
              : 'clear',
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
    const legacyWorkspace = await this.directoryAccessManager.initializeLegacyWorkspace(this.workspaceRoot);
    if (legacyWorkspace.error) {
      console.warn('[House directory access] Existing workspace was not registered:', legacyWorkspace.error);
    }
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
      this.toolExecutor.turnCoordinator = this.turnCoordinator;
      this.toolExecutor.autonomyScheduler = this.autonomyScheduler;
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
      this.runtime?.broker?.setProviderIdleConfirmedHandler?.(({ resident_id }) =>
        this.api.refreshResidentOutcomeHold(resident_id));
      const lateProviderWatchers = this.runtime?.broker?.reconcileUncertainProviderAttempts?.() || 0;
      if (lateProviderWatchers > 0) {
        houseDebug.log('server', 'late_provider_idle_watchers_started', { count: lateProviderWatchers });
      }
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
            stageTimeoutMs: houseConfiguration.settings.dreaming_stage_timeout_ms,
            turnCoordinator: this.turnCoordinator,
            getTemporalContext: () => this.api.getHouseTemporalContext(),
          })
        : null;
      this.autonomyScheduler.setDreamingCoordinator(this.dreamingCoordinator);
      this.snapshotCoordinator = this.runtime?.broker && this.runtime?.model
        ? new ResidentSnapshotCoordinator({
            storage: this.storage,
            broker: this.runtime.broker,
            model: this.runtime.model,
            turnCoordinator: this.turnCoordinator,
            resourceGovernor: this.resourceGovernor,
            humanInteractionRegistry: this.humanInteractionRegistry,
            getTemporalContext: () => this.api.getHouseTemporalContext(),
          })
        : null;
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
    try {
      this.eventLoopWatchdog?.start?.();
    } catch (error) {
      console.warn('[House watchdog] Could not start independent event-loop monitoring:', error?.message || error);
    }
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
        await this.hostHealthMonitor?.stop?.();
      } catch (monitorError) {
        console.error('[House server] Health monitor cleanup after startup failure failed:', monitorError);
      }
      try {
        await this.issueManager?.stop?.();
      } catch (issueError) {
        console.error('[House server] Issue manager cleanup after startup failure failed:', issueError);
      }
      try {
        await this.maintenanceRunbooks?.stop?.();
      } catch (maintenanceError) {
        console.error('[House server] Maintenance cleanup after startup failure failed:', maintenanceError);
      }
      if (!this.isRunning && !this.isInitialized && !this.storage.db && !this.runtime) {
        try { await this.eventLoopWatchdog?.stop?.(); } catch {}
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

    // Rebuild House's owner-only incident view before the first health
    // assessment, then let that assessment reconcile current issue state.
    await this.issueManager?.start?.();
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

    // Snapshot catch-up is a restart boundary, and its resource-pressure
    // decision must use the initial host-health report rather than unknown
    // startup telemetry. Start it before autonomy admission, but after the
    // initial health/resource reconciliation has completed.
    if (this.snapshotCoordinator) {
      try {
        await this.snapshotCoordinator.start();
        houseDebug.log('snapshot', 'coordinator_started', this.snapshotCoordinator.getStats());
      } catch (error) {
        this.snapshotCoordinator = null;
        houseDebug.error('snapshot', 'coordinator_start_failed', error);
        console.warn('[House snapshots] Automatic semantic continuity is unavailable:', error.message);
      }
    }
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
        const isModelSpaceModelTransferRequest =
          req.method === 'GET' && /^\/api\/v1\/model-space\/nodes\/[^/]+\/models\/transfer\/(catalog|manifest|blob)$/.test(requestPath);
        const isModelSpaceNodeRequest =
          isModelSpaceConnectionRequest || isModelSpaceRuntimeManifestRequest ||
          isModelSpaceRuntimeFileRequest || isModelSpaceModelTransferRequest;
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
          res.end(JSON.stringify({ success: true, data: { authenticated: true, role: 'owner', participant: { kind: 'human', available: Boolean(this.storage.getHouseUser('house-owner')?.is_owner_participant) } } }));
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
            res.end(JSON.stringify({
              success: true,
              data: {
                authenticated: true,
                role: 'owner',
                participant: {
                  kind: 'human',
                  available: Boolean(this.storage.getHouseUser('house-owner')?.is_owner_participant),
                },
              },
            }));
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
              (path === 'house-space' && req.method === 'GET') ||
              (path === 'house-space/search' && req.method === 'GET') ||
              /^house-space\/items\/[^/]+$/.test(path) && req.method === 'GET' ||
              (path === 'conversations' && req.method === 'POST') ||
              (path === 'rooms' && ['GET', 'POST'].includes(req.method)) ||
              /^rooms\/[^/]+$/.test(path) && req.method === 'GET' ||
              /^rooms\/[^/]+\/members$/.test(path) && req.method === 'GET' ||
              /^rooms\/[^/]+\/conversations$/.test(path) && ['GET', 'POST'].includes(req.method) ||
              /^rooms\/[^/]+\/conversations\/[^/]+$/.test(path) && req.method === 'PATCH' ||
              /^rooms\/[^/]+\/conversations\/[^/]+\/events$/.test(path) && req.method === 'GET' ||
              /^rooms\/[^/]+\/conversations\/[^/]+\/(archive|restore)$/.test(path) && req.method === 'POST' ||
              /^rooms\/[^/]+\/primary-conversation$/.test(path) && req.method === 'PUT' ||
              /^rooms\/[^/]+\/invitations$/.test(path) && req.method === 'POST' ||
              /^rooms\/[^/]+\/membership$/.test(path) && req.method === 'DELETE' ||
              /^rooms\/[^/]+\/members\/(user|resident)\/[^/]+$/.test(path) && req.method === 'DELETE' ||
              /^rooms\/[^/]+\/members\/user\/[^/]+\/role$/.test(path) && req.method === 'PATCH' ||
              /^rooms\/[^/]+\/management$/.test(path) && ['GET', 'PATCH'].includes(req.method) ||
              /^rooms\/[^/]+\/membership-events$/.test(path) && req.method === 'GET' ||
              (path === 'room-invitations' && req.method === 'GET') ||
              /^room-invitations\/[^/]+\/(accept|decline)$/.test(path) && req.method === 'POST' ||
              /^room-invitations\/[^/]+$/.test(path) && req.method === 'DELETE' ||
              (path === 'users/me' && ['GET', 'PATCH'].includes(req.method)) ||
              (path === 'users/available' && req.method === 'GET') ||
              (path === 'conversations/invitations' && req.method === 'GET') ||
              (path === 'events' && req.method === 'GET') ||
              (path === 'human-interaction' && req.method === 'POST') ||
              /^residents\/[^/]+\/visual-identity$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/activity$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/(goals|tasks|projects)$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/visual-identity\/proposals\/[^/]+\/decision$/.test(path) && req.method === 'POST' ||
              /^residents\/[^/]+\/visual-identity\/library\/[^/]+\/(activate|favorite|duplicate|update)$/.test(path) && req.method === 'POST' ||
              /^residents\/[^/]+\/conversations$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/responses$/.test(path) && req.method === 'GET' ||
              /^residents\/[^/]+\/reading-room(?:\/search|\/progress|\/bookmarks(?:\/[^/]+)?|\/items\/[^/]+\/(?:chapters|content|cover|bookmarks))?$/.test(path) && ['GET', 'POST', 'PUT', 'DELETE'].includes(req.method) ||
              /^conversations\/[^/]+\/(messages|state|participants)$/.test(path) && ['GET', 'POST'].includes(req.method) ||
              /^conversations\/[^/]+$/.test(path) && req.method === 'GET' ||
              /^conversations\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+$/.test(path) && req.method === 'GET' ||
              /^conversations\/[^/]+\/turns\/[^/]+\/cancel$/.test(path) && req.method === 'POST' ||
              /^conversations\/[^/]+\/invitations\/(accept|decline)$/.test(path) && req.method === 'POST' ||
              /^conversations\/[^/]+\/invitations$/.test(path) && req.method === 'POST' ||
              path === 'social/instance' && req.method === 'GET' ||
              path === 'social/profile' && ['GET', 'PATCH'].includes(req.method) ||
              path === 'social/preferences' && ['GET', 'PATCH'].includes(req.method) ||
              path === 'social/discover' && req.method === 'GET' ||
              path === 'social/contacts' && req.method === 'GET' ||
              path === 'social/requests' && ['GET', 'POST'].includes(req.method) ||
              /^social\/requests\/[^/]+\/(accept|decline|withdraw)$/.test(path) && req.method === 'POST' ||
              /^social\/contacts\/(user|resident)\/[^/]+$/.test(path) && req.method === 'DELETE' ||
              path === 'social/blocks' && req.method === 'GET' ||
              /^social\/blocks\/(user|resident)\/[^/]+$/.test(path) && ['PUT', 'DELETE'].includes(req.method) ||
              path === 'social/message-preferences' && ['GET', 'PATCH'].includes(req.method) ||
              path === 'social/mutes' && req.method === 'GET' ||
              /^social\/mutes\/actors\/(user|resident)\/[^/]+$/.test(path) && ['PUT', 'DELETE'].includes(req.method) ||
              /^social\/mutes\/conversations\/[^/]+$/.test(path) && ['PUT', 'DELETE'].includes(req.method) ||
              path === 'social/message-requests' && ['GET', 'POST'].includes(req.method) ||
              (path.startsWith('social/message-requests/') && req.method === 'POST' && path.split('/').length === 4) ||
              path === 'social/notifications' && req.method === 'GET' ||
              path === 'social/notifications/read-all' && req.method === 'POST' ||
              /^social\/notifications\/[^/]+\/read$/.test(path) && req.method === 'POST' ||
              path === 'social/inbox' && req.method === 'GET' ||
              (path.startsWith('social/direct/') && path.endsWith('/messages') &&
                path.split('/').length === 4 && ['GET', 'POST'].includes(req.method));
            if (!allowed) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'This action is not available to a user account' }));
              return;
            }
          }
          req.housePrincipal = principal;
          // The same owner session has a separately derived human persona for
          // Social participation. Administrative authority remains on
          // housePrincipal and is never copied into this participant identity.
          const linkedOwnerParticipant = principal.kind === 'owner'
            ? this.storage.getHouseUser('house-owner')
            : null;
          req.houseParticipantPrincipal = principal.kind === 'owner'
            ? linkedOwnerParticipant?.is_owner_participant === true
              ? createOwnerParticipantPrincipal()
              : null
            : principal.kind === 'user' ? principal : null;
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
            issue_manager: this.issueManager?.getSnapshot?.() || null,
            timestamp: new Date().toISOString(),
          }));
          return;
        }

        // Authenticated, role-scoped stream of normalized House runtime events.
        // Owner sessions retain admin events and gain only Social notifications
        // and room-turn events addressed to their linked human participant.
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
          const userVisibleSocialEventTypes = new Set([
            'social.contact_request.created',
            'social.contact_request.accepted',
            'social.contact_request.declined',
            'social.contact_request.withdrawn',
            'social.contact_request.expired',
            'social.message_request.expired',
            'social.contact.removed',
            'social.actor.blocked',
            'social.actor.unblocked',
            'social.message_request.created',
            'social.message_request.accepted',
            'social.message_request.declined',
            'social.message_request.withdrawn',
            'social.direct_message.created',
            'social.direct_message.queued',
            'social.direct_message.delivery_status_changed',
          ]);
          const filterEvent = principal?.kind === 'owner'
            ? event => {
              const participantUserId = req.houseParticipantPrincipal?.subjectId || null;
              if (event.type === 'house.replay.reset') return true;
              if (event.scope === 'social') {
                if (!userVisibleSocialEventTypes.has(event.type)) return false;
                const actor = event.data?.actor;
                const target = event.data?.target;
                const involved =
                  (actor?.kind === 'user' && actor.id === participantUserId) ||
                  (target?.kind === 'user' && target.id === participantUserId);
                if (!participantUserId || !involved) return false;
                if (typeof event.conversation_id === 'string' &&
                    !this.storage.isHouseUserAuthorizedForConversation(participantUserId, event.conversation_id)) return false;
                if (this.api.socialService?.isNotificationMuted?.({ kind: 'user', id: participantUserId }, event)) return false;
                return true;
              }
              if (typeof event.conversation_id !== 'string') return true;
              return canAccessConversationForPrincipal(this.storage, principal, event.conversation_id) ||
                Boolean(participantUserId &&
                  this.storage.isHouseUserAuthorizedForConversation(participantUserId, event.conversation_id));
            }
            : principal?.kind === 'user'
              ? event => {
                if (this.storage.getHouseUser(principal.subjectId)?.status !== 'active') return false;
                if (event.type === 'house.replay.reset') return true;
                if (event.scope === 'social') {
                  if (!userVisibleSocialEventTypes.has(event.type)) return false;
                  const actor = event.data?.actor;
                  const target = event.data?.target;
                  const userId = principal.subjectId;
                  const involved =
                    (actor?.kind === 'user' && actor.id === userId) ||
                    (target?.kind === 'user' && target.id === userId);
                  if (!involved) return false;
                  if (typeof event.conversation_id === 'string' &&
                      !this.storage.isHouseUserAuthorizedForConversation(userId, event.conversation_id)) return false;
                  if (this.api.socialService?.isNotificationMuted?.({ kind: 'user', id: userId }, event)) return false;
                  return true;
                }
                if (event.scope === 'owner') return false;
                if (!userVisibleEventTypes.has(event.type) ||
                    typeof event.conversation_id !== 'string' ||
                    !this.storage.isHouseUserAuthorizedForConversation(principal.subjectId, event.conversation_id)) {
                  return false;
                }
                const afterSequence = conversationHistoryAfterSequence(
                  this.storage, principal, event.conversation_id,
                );
                if (afterSequence !== null &&
                    !conversationTurnIsVisibleAfterSequence(this.storage, event.turn_id, afterSequence)) {
                  return false;
                }
                return true;
              }
              : () => false;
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

        // Owner-only package export. Only the small resident-ID selection is
        // JSON; the resulting ZIP is returned as a binary attachment.
        if (pathname === '/api/v1/resident-export/package' && method === 'POST') {
          if (req.housePrincipal?.kind !== 'owner') {
            res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'House owner access is required' }));
            return;
          }

          let selection;
          try {
            selection = await this.readRequestBody(req);
          } catch (error) {
            res.writeHead(Number.isInteger(error?.statusCode) ? error.statusCode : 400, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify({
              success: false,
              error: error?.publicMessage || error?.message || 'The resident export selection is invalid',
              code: error?.code || null,
            }));
            return;
          }

          const result = await this.api.exportResidentPackage(selection?.resident_ids);
          if (result.success !== true || !Buffer.isBuffer(result.package_bytes)) {
            res.writeHead(422, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({
              success: false,
              error: result.error || 'The resident package could not be created',
              code: result.code || 'RESIDENT_PACKAGE_EXPORT_FAILED',
              details: result.details || null,
            }));
            return;
          }

          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': String(result.byte_size),
            'Content-Disposition': 'attachment; filename="house-residents-export.house.zip"',
            'X-House-Package-SHA256': result.package_sha256,
            'Cache-Control': 'no-store',
          });
          res.end(result.package_bytes);
          return;
        }

        // Portable resident packages share the existing owner-only streamed
        // upload boundary and transactional import plan contract.
        const residentPackageScan = pathname === '/api/v1/resident-import/package/scan' && method === 'POST';
        const residentPackageImport = pathname === '/api/v1/resident-import/package/import' && method === 'POST';
        if (residentPackageScan || residentPackageImport) {
          if (req.housePrincipal?.kind !== 'owner') {
            res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'House owner access is required' }));
            return;
          }

          const contentType = String(req.headers['content-type'] || '').toLowerCase().split(';', 1)[0].trim();
          if (!['application/zip', 'application/x-zip-compressed', 'application/octet-stream'].includes(contentType)) {
            res.writeHead(415, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'Upload the portable resident package as application/zip' }));
            return;
          }

          let plan = null;
          if (residentPackageImport) {
            const encodedPlan = req.headers['x-house-import-plan'];
            if (typeof encodedPlan !== 'string' || encodedPlan.length < 1 ||
                encodedPlan.length > 12 * 1024 || !/^[A-Za-z0-9_-]+$/.test(encodedPlan)) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify({ success: false, error: 'A valid bounded resident import plan is required' }));
              return;
            }
            try {
              const planJson = Buffer.from(encodedPlan, 'base64url').toString('utf8');
              if (Buffer.byteLength(planJson, 'utf8') > 8 * 1024) throw new Error('Import plan exceeds the maximum size');
              plan = JSON.parse(planJson);
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify({ success: false, error: 'The resident import plan is invalid or too large' }));
              return;
            }
          }

          let upload = null;
          try {
            upload = await this.receiveResidentDatabaseUpload(req);
            const result = residentPackageImport
              ? await this.api.importResidentPackageFile(upload.filePath, plan)
              : await this.api.scanResidentPackageFile(upload.filePath, {
                sourceFileName: req.headers['x-house-upload-name'] || null,
              });
            res.writeHead(result.success ? 200 : 422, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(result));
          } catch (error) {
            if (!res.destroyed && !res.headersSent) {
              const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
              res.writeHead(statusCode, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({
                success: false,
                error: error?.publicMessage || error?.message || 'Resident package import failed',
                code: error?.code || null,
              }));
            }
          } finally {
            if (upload?.directory) {
              try { await rm(upload.directory, { recursive: true, force: true }); } catch {}
            }
          }
          return;
        }

        // Transactional import uses an encoded, bounded plan header so the
        // database itself remains a streamed raw binary body.
        if (pathname === '/api/v1/resident-import/import' && method === 'POST') {
          if (req.housePrincipal?.kind !== 'owner') {
            res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'House owner access is required' }));
            return;
          }
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          if (!contentType.startsWith('application/octet-stream')) {
            res.writeHead(415, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'Upload the SQLite database as application/octet-stream' }));
            return;
          }
          const encodedPlan = req.headers['x-house-import-plan'];
          if (typeof encodedPlan !== 'string' || encodedPlan.length < 1 ||
              encodedPlan.length > 12 * 1024 || !/^[A-Za-z0-9_-]+$/.test(encodedPlan)) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'A valid bounded resident import plan is required' }));
            return;
          }

          let plan;
          try {
            const planJson = Buffer.from(encodedPlan, 'base64url').toString('utf8');
            if (Buffer.byteLength(planJson, 'utf8') > 8 * 1024) throw new Error('Import plan exceeds the maximum size');
            plan = JSON.parse(planJson);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'The resident import plan is invalid or too large' }));
            return;
          }

          let upload = null;
          try {
            upload = await this.receiveResidentDatabaseUpload(req);
            const result = await this.api.importResidentDatabaseFile(upload.filePath, plan);
            res.writeHead(result.success ? 200 : 422, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(result));
          } catch (error) {
            if (!res.destroyed && !res.headersSent) {
              const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
              res.writeHead(statusCode, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({
                success: false,
                error: error?.publicMessage || error?.message || 'Resident database import failed',
                code: error?.code || null,
              }));
            }
          } finally {
            if (upload?.directory) {
              try { await rm(upload.directory, { recursive: true, force: true }); } catch {}
            }
          }
          return;
        }

        // Owner-only raw SQLite upload. Keep this separate from JSON body
        // parsing so large source databases are streamed to a private temp file.
        if (pathname === '/api/v1/resident-import/scan' && method === 'POST') {
          if (req.housePrincipal?.kind !== 'owner') {
            res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'House owner access is required' }));
            return;
          }
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          if (!contentType.startsWith('application/octet-stream')) {
            res.writeHead(415, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: false, error: 'Upload the SQLite database as application/octet-stream' }));
            return;
          }

          let upload = null;
          try {
            upload = await this.receiveResidentDatabaseUpload(req);
            const result = await this.api.scanResidentDatabaseFile(upload.filePath, {
              sourceFileName: req.headers['x-house-upload-name'] || null,
            });
            res.writeHead(result.success ? 200 : 422, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(result));
          } catch (error) {
            if (!res.destroyed && !res.headersSent) {
              const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
              res.writeHead(statusCode, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({
                success: false,
                error: error?.publicMessage || error?.message || 'Resident database upload failed',
                code: error?.code || null,
              }));
            }
          } finally {
            if (upload?.directory) {
              try { await rm(upload.directory, { recursive: true, force: true }); } catch {}
            }
          }
          return;
        }

        // Read each request stream at most once.
        if (!bodyRead && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
          body = await this.readRequestBody(req);
          bodyRead = true;
        }

        // Administrator and legacy operations remain on the owner principal.
        // Social and room participation use the linked human persona only
        // through explicit participant-scoped routes; owner oversight stays separate.
        const participantPath = pathname.replace(/^\/api\/v1\//, '');
        const isOwnerSession = req.housePrincipal?.kind === 'owner';
        const useOwnerSocialParticipant = isOwnerSession &&
          /^social\/(?!owner(?:\/|$)|audit(?:\/|$))/.test(participantPath);
        const conversationPathMatch = participantPath.match(/^conversations\/([^/]+)(?:\/.*)?$/);
        const ownerParticipantConversationId = conversationPathMatch
          ? decodeRouteSegment(conversationPathMatch[1]) : null;
        const roomConversationPathMatch = participantPath.match(/^rooms\/([^/]+)\/conversations$/);
        const ownerManagedCommonRoomCreation = Boolean(
          isOwnerSession && !req.houseParticipantPrincipal && method === 'POST' &&
          roomConversationPathMatch && this.storage.isCanonicalHouseRoom(roomConversationPathMatch[1])
        );
        const ownerParticipantRoomConversation = Boolean(
          isOwnerSession && req.houseParticipantPrincipal && ownerParticipantConversationId &&
          this.storage.getConversation(ownerParticipantConversationId)?.room_id &&
          this.storage.isHouseUserAuthorizedForConversation('house-owner', ownerParticipantConversationId)
        );
        const ownerParticipantPendingRoomInvitation = Boolean(
          isOwnerSession && req.houseParticipantPrincipal && ownerParticipantConversationId &&
          this.storage.getConversation(ownerParticipantConversationId)?.room_id &&
          this.storage.listPendingConversationInvitations('house-owner')
            .some(invitation => invitation.conversation_id === ownerParticipantConversationId)
        );
        const useOwnerReadingRoomParticipant = isOwnerSession && Boolean(req.houseParticipantPrincipal) && (
          participantPath === 'participant/reading-room/residents' && method === 'GET' ||
          /^residents\/[^/]+\/reading-room(?:\/(?:search|progress|bookmarks(?:\/[^/]+)?|items\/[^/]+\/(?:chapters|content|cover|bookmarks)))?$/.test(participantPath) &&
            ['GET', 'PUT', 'POST', 'DELETE'].includes(method)
        );
        const useOwnerRoomParticipant = isOwnerSession && Boolean(req.houseParticipantPrincipal) && (
          // Admin GET /rooms, /rooms/:id, and /rooms/:id/members remain on the
          // owner principal. The linked persona uses the explicit scoped
          // /participant/rooms discovery endpoints.
          participantPath === 'participant/rooms' && method === 'GET' ||
          /^participant\/rooms\/[^/]+$/.test(participantPath) && method === 'GET' ||
          // Participant resident conversation discovery is explicit so the
          // legacy Admin conversation list remains on the owner principal.
          /^participant\/residents\/[^/]+\/conversations$/.test(participantPath) && method === 'GET' ||
          /^participant\/rooms\/[^/]+\/members$/.test(participantPath) && method === 'GET' ||
          (participantPath === 'rooms' && method === 'POST' &&
            (!body?.owner_kind || body.owner_kind === 'user')) ||
          /^rooms\/[^/]+\/conversations$/.test(participantPath) &&
            (method === 'GET' || (method === 'POST' && !ownerManagedCommonRoomCreation)) ||
          /^rooms\/[^/]+\/conversations\/[^/]+$/.test(participantPath) && method === 'PATCH' ||
          /^rooms\/[^/]+\/conversations\/[^/]+\/events$/.test(participantPath) && method === 'GET' ||
          /^rooms\/[^/]+\/conversations\/[^/]+\/(archive|restore)$/.test(participantPath) && method === 'POST' ||
          /^rooms\/[^/]+\/primary-conversation$/.test(participantPath) && method === 'PUT' ||
          /^rooms\/[^/]+\/invitations$/.test(participantPath) && method === 'POST' ||
          /^rooms\/[^/]+\/membership$/.test(participantPath) && method === 'DELETE' ||
          /^rooms\/[^/]+\/members\/(user|resident)\/[^/]+$/.test(participantPath) && method === 'DELETE' ||
          /^rooms\/[^/]+\/members\/user\/[^/]+\/role$/.test(participantPath) && method === 'PATCH' ||
          /^rooms\/[^/]+\/management$/.test(participantPath) && ['GET', 'PATCH'].includes(method) ||
          /^rooms\/[^/]+\/membership-events$/.test(participantPath) && method === 'GET' ||
          participantPath === 'room-invitations' && method === 'GET' ||
          /^room-invitations\/[^/]+\/(accept|decline)$/.test(participantPath) && method === 'POST' ||
          /^room-invitations\/[^/]+$/.test(participantPath) && method === 'DELETE' ||
          (ownerParticipantRoomConversation &&
            /^conversations\/[^/]+\/(messages|state|participants)$/.test(participantPath) &&
            ['GET', 'POST'].includes(method)) ||
          (ownerParticipantRoomConversation && /^conversations\/[^/]+$/.test(participantPath) && method === 'GET') ||
          (ownerParticipantRoomConversation &&
            /^conversations\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+$/.test(participantPath) && method === 'GET') ||
          (ownerParticipantRoomConversation &&
            /^conversations\/[^/]+\/turns\/[^/]+\/cancel$/.test(participantPath) && method === 'POST') ||
          (ownerParticipantPendingRoomInvitation &&
            /^conversations\/[^/]+\/invitations\/(accept|decline)$/.test(participantPath) && method === 'POST') ||
          (ownerParticipantRoomConversation &&
            /^conversations\/[^/]+\/invitations$/.test(participantPath) && method === 'POST') ||
          participantPath === 'conversations/invitations' && method === 'GET'
        );
        const routePrincipal = useOwnerSocialParticipant || useOwnerReadingRoomParticipant
          ? req.houseParticipantPrincipal
          : useOwnerRoomParticipant
            ? createUserPrincipal('house-owner')
            : req.housePrincipal || null;
        const response = await this.#routeRequest(method, pathname, query, body, req.headers, routePrincipal);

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
        const isTextResponse = contentType.startsWith('text/') || contentType.includes('javascript');
        if (Buffer.isBuffer(response.body) || (isTextResponse && typeof response.body === 'string')) {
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
          const headers = { 'Content-Type': 'application/json' };
          if (error.code === 'request_body_timeout') headers.Connection = 'close';
          res.writeHead(error.statusCode, headers);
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

    // Model Space is a long-lived, full-duplex POST stream. Node's
    // requestTimeout is a whole-request deadline, so it would terminate an
    // otherwise healthy Worker connection after two minutes. Bound ordinary
    // JSON uploads separately in readRequestBody(); retain the header deadline
    // and keep-alive policy for normal HTTP traffic.
    this.server.requestTimeout = 0;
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
      try { await this.eventLoopWatchdog?.stop?.(); } catch {}
      await this.fileLogger?.flush?.({ timeoutMs: 1500 });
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

    // Stop health sampling first and drain an in-flight assessment. The
    // issue manager may start an allowlisted runbook from that assessment.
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

    // No further health assessments can arrive; now detach the durable issue
    // observer, then drain the runbook it may have admitted.
    const issueManagerStopped = this.issueManager
      ? await attempt('House issue manager shutdown', () => this.issueManager.stop())
      : true;
    if (!issueManagerStopped) {
      this.shuttingDown = false;
      throw new AggregateError(
        failures,
        'House shutdown is incomplete: issue management did not stop; runtime and storage were intentionally kept available. Retry shutdown.',
      );
    }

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

    // Stop future scheduled triggers and drain already accepted scheduler
    // work before allowing runtime or storage resources to close.
    const snapshotCoordinatorStopped = this.snapshotCoordinator
      ? await attempt('Resident snapshot coordinator shutdown', () => this.snapshotCoordinator.stop())
      : true;
    const autonomySchedulerStopped = this.autonomyScheduler
      ? await attempt('Autonomy scheduler shutdown', () => this.autonomyScheduler.stop())
      : true;
    const actionSchedulerStopped = this.actionScheduler
      ? await attempt('Action scheduler shutdown', () => this.actionScheduler.stop())
      : true;
    const schedulerStopped = snapshotCoordinatorStopped && autonomySchedulerStopped && actionSchedulerStopped;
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
      this.modelSpaceTransferPlans.clear();
    }
    this.isInitialized = false;
    this.isRunning = false;
    this.shuttingDown = false;
    this.shutdownIncomplete = false;
    houseDebug.log('shutdown', 'completed', { failures: failures.length });
    this.shutdownRequested = false;
    try {
      await this.eventLoopWatchdog?.stop?.();
    } catch (error) {
      console.warn('[House watchdog] Could not stop cleanly:', error?.message || error);
    }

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
    await this.fileLogger?.flush?.({ timeoutMs: 1500 });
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
    let bundleRealRoot;
    try {
      bundleRealRoot = await realpath(root);
    } catch {
      return {
        statusCode: 503,
        body: { success: false, error: 'House inference runtime bundle is unavailable.' },
      };
    }

    const files = [];

    const collect = async (absolutePath, prefix) => {
      let info;
      let sourcePath = absolutePath;
      try { info = await lstat(absolutePath); } catch { return; }

      // Runtime packages commonly use SONAME symlinks (for example,
      // libllama-common.so.1 -> libllama-common.so.1.0.0). Materialize only
      // file links that resolve inside this bundle. The worker installs these
      // entries as regular files, so it does not need symlink privileges.
      if (info.isSymbolicLink()) {
        try {
          sourcePath = await realpath(absolutePath);
          if (sourcePath === bundleRealRoot || !sourcePath.startsWith(bundleRealRoot + sep)) return;
          info = await lstat(sourcePath);
        } catch {
          return;
        }
        // Directory symlinks are intentionally not traversed.
        if (!info.isFile()) return;
      }

      if (info.isFile()) {
        const hash = createHash('sha256');
        const stream = createReadStream(sourcePath);
        for await (const chunk of stream) hash.update(chunk);
        files.push({
          path: prefix,
          size_bytes: info.size,
          sha256: hash.digest('hex'),
          // Preserve Unix execute permissions for bundled helper programs such as llama-server.
          // Windows .exe files do not use this permission bit.
          executable: platform !== 'windows' && (prefix === entrypoint || (info.mode & 0o111) !== 0),
        });
        return;
      }
      if (!info.isDirectory()) return;
      const entries = await readdir(absolutePath, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        const childPath = resolve(absolutePath, entry.name);
        const childPrefix = prefix + '/' + entry.name;
        if (entry.isSymbolicLink()) await collect(childPath, childPrefix);
        else if (entry.isDirectory()) await collect(childPath, childPrefix);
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
      .update(files.map(file => file.path + ':' + file.size_bytes + ':' + file.sha256 + ':' + (file.executable ? 'x' : '-')).join('\n'))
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
        // A worker connection currently runs one inference job at a time.
        num_parallel: '1',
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
    let sourcePath;
    try {
      const bundleRealRoot = await realpath(root);
      sourcePath = await realpath(fullPath);
      if (sourcePath === bundleRealRoot || !sourcePath.startsWith(bundleRealRoot + sep)) {
        return { statusCode: 409, body: { success: false, error: 'Runtime file changed after the manifest was created.' } };
      }
      const info = await lstat(sourcePath);
      if (!info.isFile() || info.size !== file.size_bytes) {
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
      stream: Readable.toWeb(createReadStream(sourcePath)),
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
   * Stream an owner-selected SQLite file into a private, short-lived upload
   * directory without buffering the database in memory.
   */
  async receiveResidentDatabaseUpload(req) {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > this.residentImportMaxUploadBytes) {
      req.resume();
      const error = new Error('Resident database upload exceeds the configured size limit');
      error.statusCode = 413;
      error.publicMessage = error.message;
      error.code = 'resident_database_upload_too_large';
      throw error;
    }

    const directory = await mkdtemp(join(tmpdir(), 'house-resident-import-upload-'));
    if (process.platform !== 'win32') await chmod(directory, 0o700);
    const filePath = join(directory, 'source.sqlite');
    const output = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });

    return new Promise((resolve, reject) => {
      let receivedBytes = 0;
      let failure = null;
      let settled = false;
      let completing = false;
      const clearTimer = () => clearTimeout(timeout);
      const cleanup = async error => {
        if (settled) return;
        settled = true;
        clearTimer();
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onAborted);
        req.off('error', onRequestError);
        output.off('error', onOutputError);
        try {
          if (!output.closed) {
            await new Promise(resolveClose => {
              output.once('close', resolveClose);
              output.destroy();
            });
          }
        } catch {}
        try { await rm(directory, { recursive: true, force: true }); } catch {}
        reject(error);
      };
      const complete = async () => {
        if (settled || completing) return;
        completing = true;
        clearTimer();
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onAborted);
        req.off('error', onRequestError);
        if (failure) {
          settled = true;
          output.off('error', onOutputError);
          try {
            if (!output.closed) {
              await new Promise(resolveClose => {
                output.once('close', resolveClose);
                output.destroy();
              });
            }
          } catch {}
          try { await rm(directory, { recursive: true, force: true }); } catch {}
          reject(failure);
          return;
        }
        if (receivedBytes === 0) {
          settled = true;
          output.off('error', onOutputError);
          try {
            if (!output.closed) {
              await new Promise(resolveClose => {
                output.once('close', resolveClose);
                output.destroy();
              });
            }
          } catch {}
          try { await rm(directory, { recursive: true, force: true }); } catch {}
          const error = new Error('The selected database file is empty');
          error.statusCode = 400;
          error.publicMessage = error.message;
          error.code = 'resident_database_upload_empty';
          reject(error);
          return;
        }
        output.end(() => {
          const resolveUpload = () => {
            if (settled) return;
            settled = true;
            output.off('error', onOutputError);
            resolve({ directory, filePath, sizeBytes: receivedBytes });
          };
          if (output.closed) resolveUpload();
          else output.once('close', resolveUpload);
        });
      };
      const onData = chunk => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > this.residentImportMaxUploadBytes) {
          failure = new Error('Resident database upload exceeds the configured size limit');
          failure.statusCode = 413;
          failure.publicMessage = failure.message;
          failure.code = 'resident_database_upload_too_large';
          output.end();
          req.resume();
          return;
        }
        if (failure) return;
        if (!output.write(chunk)) {
          req.pause();
          output.once('drain', () => {
            if (!settled && !failure) req.resume();
          });
        }
      };
      const onEnd = () => { void complete(); };
      const onAborted = () => {
        const error = new Error('Resident database upload was aborted by the client');
        error.statusCode = 400;
        error.publicMessage = error.message;
        error.code = 'resident_database_upload_aborted';
        void cleanup(error);
      };
      const onRequestError = error => { void cleanup(error); };
      const onOutputError = error => {
        const wrapped = new Error('House could not write the temporary resident database upload');
        wrapped.statusCode = 500;
        wrapped.publicMessage = wrapped.message;
        wrapped.code = 'resident_database_upload_write_failed';
        wrapped.cause = error;
        req.resume();
        void cleanup(wrapped);
      };
      const timeout = setTimeout(() => {
        const error = new Error('Resident database upload timed out');
        error.statusCode = 408;
        error.publicMessage = error.message;
        error.code = 'resident_database_upload_timeout';
        req.destroy(error);
      }, this.residentImportUploadTimeoutMs);
      output.once('error', onOutputError);
      req.on('data', onData);
      req.once('end', onEnd);
      req.once('aborted', onAborted);
      req.once('error', onRequestError);
    });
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
      let bodyTimeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        bodyTimeout = null;
        chunks.length = 0;
        const error = new Error(`Request body was not completed within ${this.requestBodyTimeoutMs}ms`);
        error.code = 'request_body_timeout';
        error.statusCode = 408;
        error.publicMessage = error.message;
        reject(error);
      }, this.requestBodyTimeoutMs);
      const clearBodyTimeout = () => {
        if (bodyTimeout) clearTimeout(bodyTimeout);
        bodyTimeout = null;
      };

      req.on('data', chunk => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > maxBodyBytes) {
          settled = true;
          clearBodyTimeout();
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
        clearBodyTimeout();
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
        clearBodyTimeout();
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
        clearBodyTimeout();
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

  async #modelSpaceTransferCatalog() {
    let inventory;
    try {
      inventory = await this.#getManagedInferenceModelInventory();
    } catch (error) {
      console.warn('[House Model Space] Could not inspect the installed model catalog:', error?.message || error);
      return {
        statusCode: 503,
        body: { success: false, error: 'House could not inspect its installed model catalog.' },
      };
    }
    if (!inventory) {
      return {
        statusCode: 503,
        body: { success: false, error: 'House-managed inference is not available for model transfer.' },
      };
    }
    // /api/ps is useful for loaded-model telemetry but is not required to
    // enumerate installed tags. OllamaModelDiscovery retains that failure
    // separately in running_models_error; the tags inventory is authoritative
    // for this transfer catalog.
    return {
      statusCode: 200,
      body: {
        success: true,
        models: inventory.models.map(model => ({
          name: model.name,
          size_bytes: model.size,
          digest: model.digest,
          capabilities: model.capabilities || [],
        })),
      },
    };
  }

  async #modelSpaceTransferManifest(nodeId, modelName) {
    const endpoint = this.#getManagedInferenceEndpoint();
    const modelsDirectory = endpoint?.supervisorStatus?.models_directory;
    if (!modelsDirectory) {
      return {
        statusCode: 503,
        body: { success: false, error: 'House-managed model store is unavailable.' },
      };
    }
    try {
      const plan = await createModelTransferPlan(modelsDirectory, modelName);
      const now = Date.now();
      for (const [id, grant] of this.modelSpaceTransferPlans) {
        if (grant.expiresAt <= now) this.modelSpaceTransferPlans.delete(id);
      }
      while (this.modelSpaceTransferPlans.size >= 500) {
        const oldest = this.modelSpaceTransferPlans.keys().next().value;
        if (oldest === undefined) break;
        this.modelSpaceTransferPlans.delete(oldest);
      }
      const transferId = randomUUID();
      this.modelSpaceTransferPlans.set(transferId, {
        nodeId,
        expiresAt: now + 6 * 60 * 60 * 1000,
        digests: new Set(plan.blobs.map(blob => blob.digest.toLowerCase())),
      });
      return {
        statusCode: 200,
        body: { ...plan, transfer_id: transferId, transfer_expires_at: new Date(now + 6 * 60 * 60 * 1000).toISOString() },
      };
    } catch (error) {
      if (error?.code === 'INVALID_MODEL_NAME') {
        return { statusCode: 400, body: { success: false, error: error.message } };
      }
      if (error?.code === 'MODEL_NOT_INSTALLED' || error?.code === 'ENOENT') {
        return { statusCode: 404, body: { success: false, error: 'That model or one of its blobs is not available in the House model store.' } };
      }
      console.warn('[House Model Space] Could not prepare a model transfer:', error?.message || error);
      return { statusCode: 409, body: { success: false, error: 'House could not prepare a verified transfer for that model.' } };
    }
  }

  async #modelSpaceTransferBlob(nodeId, transferId, digest, rangeHeader) {
    const grant = this.modelSpaceTransferPlans.get(String(transferId || ''));
    if (!grant || grant.nodeId !== nodeId || grant.expiresAt <= Date.now() ||
        !grant.digests.has(String(digest || '').toLowerCase())) {
      if (grant && grant.expiresAt <= Date.now()) this.modelSpaceTransferPlans.delete(String(transferId));
      return { statusCode: 404, body: { success: false, error: 'The requested blob is not authorized by an active model transfer.' } };
    }
    const endpoint = this.#getManagedInferenceEndpoint();
    const modelsDirectory = endpoint?.supervisorStatus?.models_directory;
    if (!modelsDirectory) {
      return {
        statusCode: 503,
        body: { success: false, error: 'House-managed model store is unavailable.' },
      };
    }

    try {
      const blob = await resolveModelTransferBlob(modelsDirectory, digest);
      let start = 0;
      let statusCode = 200;
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(blob.size_bytes),
        'Cache-Control': 'no-store',
      };
      if (rangeHeader !== undefined) {
        const match = /^bytes=(\d+)-$/.exec(String(rangeHeader).trim());
        if (!match) {
          return {
            statusCode: 416,
            headers: { 'Content-Range': 'bytes */' + blob.size_bytes },
            body: { success: false, error: 'Only a single open-ended byte range is supported.' },
          };
        }
        start = Number(match[1]);
        if (!Number.isSafeInteger(start) || start < 0 || start >= blob.size_bytes) {
          return {
            statusCode: 416,
            headers: { 'Content-Range': 'bytes */' + blob.size_bytes },
            body: { success: false, error: 'Requested byte range is not satisfiable.' },
          };
        }
        statusCode = 206;
        headers['Content-Range'] = 'bytes ' + start + '-' + (blob.size_bytes - 1) + '/' + blob.size_bytes;
        headers['Content-Length'] = String(blob.size_bytes - start);
      }
      return {
        statusCode,
        headers,
        stream: Readable.toWeb(createReadStream(blob.path, { start })),
      };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { statusCode: 404, body: { success: false, error: 'Requested model blob is not available.' } };
      }
      console.warn('[House Model Space] Could not serve a model blob:', error?.message || error);
      return { statusCode: 400, body: { success: false, error: 'Invalid or unavailable model blob request.' } };
    }
  }

  /**
   * Route request to appropriate handler
   */
  async #routeRequest(method, pathname, query, body, headers = {}, principal = null) {
    const transferRoute = pathname.match(/^\/api\/v1\/model-space\/nodes\/([^/]+)\/models\/transfer\/(catalog|manifest|blob)$/);
    if (method === 'GET' && transferRoute) {
      let nodeId;
      try { nodeId = decodeURIComponent(transferRoute[1]); } catch {
        return { statusCode: 404, body: { success: false, error: 'Worker node is unavailable.' } };
      }
      const bearer = normalizeWorkerBearer(headers);
      const authenticated = this.modelSpaceRegistry.authenticateNode(nodeId, bearer);
      if (!authenticated) {
        return { statusCode: 404, body: { success: false, error: 'Worker node is unavailable or its credential is invalid.' } };
      }
      if (!authenticated.enabled) {
        return { statusCode: 403, body: { success: false, error: 'Worker node is disabled.' } };
      }
      switch (transferRoute[2]) {
        case 'catalog':
          return await this.#modelSpaceTransferCatalog();
        case 'manifest':
          return await this.#modelSpaceTransferManifest(authenticated.id, query?.model);
        case 'blob':
          return await this.#modelSpaceTransferBlob(authenticated.id, query?.transfer_id, query?.digest, headers?.range);
        default:
          return { statusCode: 404, body: { success: false, error: 'Model transfer route not found.' } };
      }
    }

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
          .replace('src="/src/ui/client.js"', `src="/src/ui/client.js?v=${version}"`)
          .replace('href="/src/ui/design-system.css"', `href="/src/ui/design-system.css?v=${version}"`)
          .replace('href="/src/ui/space-rail.css"', `href="/src/ui/space-rail.css?v=${version}"`);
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

    // Serve the shared product-navigation plan and controller as versioned browser modules.
    if (method === 'GET' && pathname === '/src/ui/product-navigation-plan.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/product-navigation-plan.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: module,
        };
      } catch (error) {
        console.error('Failed to serve product navigation plan:', error);
        return { statusCode: 500, body: { error: 'Failed to load product navigation plan' } };
      }
    }

    if (method === 'GET' && pathname === '/src/ui/product-navigation.js') {
      try {
        const version = await getUiClientVersion();
        const module = (await readFile(resolve(SERVER_SOURCE_DIR, 'ui/product-navigation.js'), 'utf-8'))
          .replace('from "./product-navigation-plan.js"', `from "./product-navigation-plan.js?v=${version}"`)
          .replace('from "./navigation-model.js"', `from "./navigation-model.js?v=${version}"`)
          .replace('from "./dialog-focus.js"', `from "./dialog-focus.js?v=${version}"`);
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: module,
        };
      } catch (error) {
        console.error('Failed to serve product navigation controller:', error);
        return { statusCode: 500, body: { error: 'Failed to load product navigation controller' } };
      }
    }

    // Serve the shared modal dialog-focus manager imported by the browser client.
    if (method === 'GET' && pathname === '/src/ui/dialog-focus.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/dialog-focus.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript
        };
      } catch (error) {
        console.error('Failed to serve UI dialog focus helper:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI dialog focus helper' } };
      }
    }


    // Serve the independent Space Rail browser controller.
    if (method === 'GET' && pathname === '/src/ui/space-rail.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/space-rail.js'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body: module };
      } catch (error) {
        console.error('Failed to serve Space Rail module:', error);
        return { statusCode: 500, body: { error: 'Failed to load Space Rail module' } };
      }
    }

    // Serve the human-facing resident Work overview module.
    if (method === 'GET' && pathname === '/src/ui/work-workspace.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/work-workspace.js'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body: module };
      } catch (error) {
        console.error('Failed to serve House Work module:', error);
        return { statusCode: 500, body: { error: 'Failed to load House Work module' } };
      }
    }

    // Serve the independently versioned Common Room workspace controller.
    if (method === 'GET' && pathname === '/src/ui/common-room.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/common-room.js'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body: module };
      } catch (error) {
        console.error('Failed to serve Common Room module:', error);
        return { statusCode: 500, body: { error: 'Failed to load Common Room module' } };
      }
    }

    // Serve the independent shared House Space reader controller.
    if (method === 'GET' && pathname === '/src/ui/house-space.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/house-space.js'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body: module };
      } catch (error) {
        console.error('Failed to serve House Space reader module:', error);
        return { statusCode: 500, body: { error: 'Failed to load House Space reader module' } };
      }
    }

    // Serve the resident-scoped Library Reading Room controller.
    if (method === 'GET' && pathname === '/src/ui/library-reader.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/library-reader.js'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body: module };
      } catch (error) {
        console.error('Failed to serve Library Reading Room module:', error);
        return { statusCode: 500, body: { error: 'Failed to load Library Reading Room module' } };
      }
    }

    // Serve the independent invite-only spaces and room-invitations controller.
    if (method === 'GET' && pathname === '/src/ui/invite-only-spaces.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/invite-only-spaces.js'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body: module };
      } catch (error) {
        console.error('Failed to serve invite-only spaces module:', error);
        return { statusCode: 500, body: { error: 'Failed to load invite-only spaces module' } };
      }
    }

    // Serve the independent Space Rail stylesheet.
    if (method === 'GET' && pathname === '/src/ui/space-rail.css') {
      try {
        const stylesheet = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/space-rail.css'), 'utf-8');
        return { statusCode: 200, headers: { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' }, body: stylesheet };
      } catch (error) {
        console.error('Failed to serve Space Rail stylesheet:', error);
        return { statusCode: 500, body: { error: 'Failed to load Space Rail stylesheet' } };
      }
    }

    // Serve the shared visual-system stylesheet as a first-party, no-store UI asset.
    if (method === 'GET' && pathname === '/src/ui/design-system.css') {
      try {
        const stylesheet = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/design-system.css'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' },
          body: stylesheet
        };
      } catch (error) {
        console.error('Failed to serve design-system stylesheet:', error);
        return { statusCode: 404, body: { error: 'Stylesheet not found' } };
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

    if (method === 'GET' && pathname === '/src/ui/date-time.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/date-time.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript,
        };
      } catch (error) {
        console.error('Failed to serve date-time helper module:', error);
        return { statusCode: 500, body: { error: 'Failed to load date-time helper module' } };
      }
    }

    // Serve the navigation model imported by the server browser client.
    if (method === 'GET' && pathname === '/src/ui/navigation-model.js') {
      try {
        const module = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/navigation-model.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: module,
        };
      } catch (error) {
        console.error('Failed to serve UI navigation model:', error);
        return { statusCode: 500, body: { error: 'Failed to load UI navigation model' } };
      }
    }

    // Serve the authenticated Social workspace module as a first-party browser asset.
    if (method === 'GET' && pathname === '/src/ui/social-workspace.js') {
      try {
        const module = (await readFile(resolve(SERVER_SOURCE_DIR, 'ui/social-workspace.js'), 'utf-8'))
          .replace('from "./date-time.js"', `from "./date-time.js?v=${await getUiClientVersion()}"`);
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: module
        };
      } catch (error) {
        console.error('Failed to serve Social workspace module:', error);
        return { statusCode: 500, body: { error: 'Failed to load Social workspace module' } };
      }
    }

    // Serve the browser client module. Without this route the HTML loads,
    // but its module request receives a JSON 404, so none of the UI controls
    // are initialized and the resident list is never fetched.
    if (method === 'GET' && pathname === '/src/ui/directory-access-manager.js') {
      try {
        const helperScript = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/directory-access-manager.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: helperScript,
        };
      } catch (error) {
        console.error('Failed to serve Directory Access Manager module:', error);
        return { statusCode: 500, body: { error: 'Failed to load Directory Access Manager module' } };
      }
    }

    if (method === 'GET' && pathname === '/src/ui/resident-access-pagination.js') {
      try {
        const paginationModule = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/resident-access-pagination.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: paginationModule,
        };
      } catch (error) {
        console.error('Failed to serve resident access pagination module:', error);
        return { statusCode: 500, body: { error: 'Failed to load resident access pagination module' } };
      }
    }

    if (method === 'GET' && pathname === '/src/ui/owner-admin-pages.js') {
      try {
        const ownerAdminModule = await readFile(resolve(SERVER_SOURCE_DIR, 'ui/owner-admin-pages.js'), 'utf-8');
        return {
          statusCode: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
          body: ownerAdminModule,
        };
      } catch (error) {
        console.error('Failed to serve owner administration module:', error);
        return { statusCode: 500, body: { error: 'Failed to load owner administration module' } };
      }
    }

    if (method === 'GET' && pathname === '/src/ui/client.js') {
      try {
        const clientScript = (await readFile(resolve(SERVER_SOURCE_DIR, 'ui/client.js'), 'utf-8'))
          .replace('from "./active-workspace.js"', `from "./active-workspace.js?v=${await getUiClientVersion()}"`)
          .replace('from "./space-rail.js"', `from "./space-rail.js?v=${await getUiClientVersion()}"`)
          .replace('from "./common-room.js"', `from "./common-room.js?v=${await getUiClientVersion()}"`)
          .replace('from "./invite-only-spaces.js"', `from "./invite-only-spaces.js?v=${await getUiClientVersion()}"`)
          .replace('from "./house-space.js"', `from "./house-space.js?v=${await getUiClientVersion()}"`)
          .replace('from "./library-reader.js"', `from "./library-reader.js?v=${await getUiClientVersion()}"`)
          .replace('from "./work-workspace.js"', `from "./work-workspace.js?v=${await getUiClientVersion()}"`)
          .replace('from "./dialog-focus.js"', `from "./dialog-focus.js?v=${await getUiClientVersion()}"`)
          .replace('from "./model-catalog.js"', `from "./model-catalog.js?v=${await getUiClientVersion()}"`)
          .replace('from "../model-catalog-search.js"', `from "../model-catalog-search.js?v=${await getUiClientVersion()}"`)
          .replace('from "./work-recovery-counts.js"', `from "./work-recovery-counts.js?v=${await getUiClientVersion()}"`)
          .replace('from "./host-resource-status.js"', `from "./host-resource-status.js?v=${await getUiClientVersion()}"`)
          .replace('from "./human-interaction-lease.js"', 'from "./human-interaction-lease.js?v=' + await getUiClientVersion() + '"')
          .replace('from "./social-workspace.js"', 'from "./social-workspace.js?v=' + await getUiClientVersion() + '"')
          .replace('from "./date-time.js"', 'from "./date-time.js?v=' + await getUiClientVersion() + '"')
          .replace('from "./navigation-model.js"', `from "./navigation-model.js?v=${await getUiClientVersion()}"`)
          .replace('from "./owner-admin-pages.js"', 'from "./owner-admin-pages.js?v=' + await getUiClientVersion() + '"')
          .replace('from "./resident-access-pagination.js"', 'from "./resident-access-pagination.js?v=' + await getUiClientVersion() + '"')
          .replace('from "./directory-access-manager.js"', 'from "./directory-access-manager.js?v=' + await getUiClientVersion() + '"')
          .replace('from "./product-navigation.js"', `from "./product-navigation.js?v=${await getUiClientVersion()}"`);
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

      // House Space is household-shared content. Both human account types may
      // read it, but the route deliberately fixes scope to "house": a caller
      // cannot select a resident's private Personal Space through this API.
      if (path === 'house-space' || path.startsWith('house-space/')) {
        if (!['owner', 'user'].includes(principal?.kind)) {
          return { statusCode: 403, body: { success: false, error: 'Human House account access is required' } };
        }
        if (method !== 'GET') {
          return { statusCode: 405, headers: { Allow: 'GET' }, body: { success: false, error: 'House Space is read-only in the human interface' } };
        }

        const publicItem = item => item ? ({
          id: item.id,
          scope: 'house',
          kind: item.kind,
          title: item.title,
          description: item.description || '',
          content: item.content,
          tags: Array.isArray(item.tags) ? item.tags : [],
          author_kind: item.created_by_resident_id ? 'resident' : 'unknown',
          created_at: item.created_at,
          updated_at: item.updated_at,
          revision: item.revision,
          git_versioned: item.git_versioned === true,
        }) : null;

        const readerId = 'house-space-reader';
        const listLimit = Number.parseInt(query.limit, 10);
        try {
          if (path === 'house-space') {
            const items = await this.residentSpaces.list({
              scope: 'house', residentId: readerId,
              limit: Number.isInteger(listLimit) ? listLimit : 30,
            });
            return { statusCode: 200, headers: { 'Cache-Control': 'no-store' },
              body: { success: true, data: items.map(publicItem) } };
          }

          if (path === 'house-space/search') {
            const items = await this.residentSpaces.search({
              scope: 'house', residentId: readerId,
              query: typeof query.q === 'string' ? query.q : '',
              limit: Number.isInteger(listLimit) ? listLimit : 20,
            });
            return { statusCode: 200, headers: { 'Cache-Control': 'no-store' },
              body: { success: true, data: items.map(publicItem) } };
          }

          const itemMatch = path.match(/^house-space\/items\/([^/]+)$/);
          if (itemMatch) {
            let itemId;
            try { itemId = decodeURIComponent(itemMatch[1]); }
            catch { return { statusCode: 400, body: { success: false, error: 'Invalid House Space item ID' } }; }
            const item = await this.residentSpaces.read({
              scope: 'house', residentId: readerId, item_id: itemId,
            });
            if (!item) return { statusCode: 404, body: { success: false, error: 'House Space item not found' } };
            return { statusCode: 200, headers: { 'Cache-Control': 'no-store' },
              body: { success: true, data: publicItem(item) } };
          }
          return { statusCode: 404, body: { success: false, error: 'House Space route not found' } };
        } catch (error) {
          const message = String(error?.message || '');
          const isInputError = /Invalid (?:item ID)|Space search query must/.test(message);
          return {
            statusCode: isInputError ? 400 : 500,
            body: { success: false, error: isInputError ? message : 'House Space is unavailable' },
          };
        }
      }

      // This owner-only view reports local configuration presence without
      // exposing the GitHub credential or the configured repository names.
      // It deliberately does not make a network request or claim that the
      // credential has been validated against GitHub.
      if (path === 'developer/status') {
        if (principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        }
        if (method !== 'GET') {
          return { statusCode: 405, headers: { Allow: 'GET' }, body: { success: false, error: 'Developer configuration status is read-only' } };
        }
        return {
          statusCode: 200,
          body: {
            success: true,
            data: {
              ...this.developerService.status(),
              capability: 'house_developer',
              verification: 'local_configuration_only',
            },
            timestamp: new Date().toISOString(),
          },
        };
      }

      if (path === 'directory-access' || path.startsWith('directory-access/')) {
        if (principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        }
        try {
          if (path === 'directory-access' && method === 'GET') {
            return { statusCode: 200, body: { success: true, data: this.directoryAccessManager.listOwnerView() } };
          }
          if (path === 'directory-access/directories' && method === 'POST') {
            const directory = await this.directoryAccessManager.createDirectory(body || {});
            return { statusCode: 201, body: { success: true, data: directory } };
          }

          const grantMatch = path.match(/^directory-access\/directories\/([^/]+)\/grants\/([^/]+)$/);
          if (grantMatch && method === 'PUT') {
            let directoryId, residentId;
            try {
              directoryId = decodeURIComponent(grantMatch[1]);
              residentId = decodeURIComponent(grantMatch[2]);
            } catch {
              return { statusCode: 400, body: { success: false, error: 'Invalid directory or resident ID' } };
            }
            const permission = body?.permission;
            this.directoryAccessManager.setResidentGrant(directoryId, residentId, permission);
            return {
              statusCode: 200,
              body: { success: true, data: { directory_id: directoryId, resident_id: residentId, permission } },
            };
          }

          const directoryMatch = path.match(/^directory-access\/directories\/([^/]+)$/);
          if (directoryMatch) {
            let directoryId;
            try { directoryId = decodeURIComponent(directoryMatch[1]); } catch {
              return { statusCode: 400, body: { success: false, error: 'Invalid directory ID' } };
            }
            if (method === 'PATCH') {
              const directory = this.directoryAccessManager.updateDirectory(directoryId, body || {});
              return directory
                ? { statusCode: 200, body: { success: true, data: directory } }
                : { statusCode: 404, body: { success: false, error: 'Shared directory not found' } };
            }
            if (method === 'DELETE') {
              const deleted = this.directoryAccessManager.deleteDirectory(directoryId);
              return deleted
                ? { statusCode: 200, body: { success: true, data: { deleted: true } } }
                : { statusCode: 404, body: { success: false, error: 'Shared directory not found' } };
            }
          }
          return { statusCode: 405, headers: { Allow: 'GET, POST, PATCH, PUT, DELETE' }, body: { success: false, error: 'Unsupported Directory Access operation' } };
        } catch (error) {
          const message = error?.message || 'Directory Access operation failed';
          const statusCode = /not found/i.test(message) ? 404 : /overlap|already exists/i.test(message) ? 409 : 400;
          return { statusCode, body: { success: false, error: message } };
        }
      }

      // Confidential Doctor reports are visible only to the House owner.
      if (path === 'doctor-reports' && method === 'GET') {
        if (principal?.kind !== 'owner') return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        const result = this.api.listDoctorReports({
          limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 25, 1), 100),
        });
        return { statusCode: result.success ? 200 : 503, body: result };
      }
      const doctorReportAck = path.match(/^doctor-reports\/([^/]+)\/acknowledge$/);
      if (doctorReportAck && method === 'POST') {
        if (principal?.kind !== 'owner') return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        let reportId;
        try { reportId = decodeURIComponent(doctorReportAck[1]); } catch {
          return { statusCode: 400, body: { success: false, error: 'Invalid Doctor report ID' } };
        }
        const result = this.api.acknowledgeDoctorReport(reportId);
        return { statusCode: result.success ? 200 : 404, body: result };
      }

      // House Social is an actor-level API, not resident-home access. Human
      // requests act only as the authenticated House user. Resident requests
      // are performed through trusted, explicitly granted resident tools.
      if (path === 'social/instance' && method === 'GET') {
        const result = this.api.getSocialInstance();
        return { statusCode: result.success ? 200 : 503, body: result };
      }
      // Owner oversight is transcript-only and never creates conversation membership.
      if (path === 'social/owner/resident-direct' && method === 'GET') {
        if (principal?.kind !== 'owner') return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        const result = this.api.listOwnerResidentDirectConversations(principal.subjectId, {
          limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 100, 1), 200),
          offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
        });
        return { statusCode: result.success ? 200 : 400, body: result };
      }
      if (path === 'social/owner/resident-direct' && method !== 'GET') {
        return { statusCode: 405, headers: { Allow: 'GET' }, body: { success: false, error: 'Resident direct oversight is read-only' } };
      }
      if (path === 'social/owner/resident-direct/access-log' && method === 'GET') {
        if (principal?.kind !== 'owner') return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        const result = this.api.listOwnerResidentDirectInspectionEvents(principal.subjectId, {
          limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 100, 1), 500),
          offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
        });
        return { statusCode: result.success ? 200 : 400, body: result };
      }
      const ownerDirectParts = path.split('/');
      if (ownerDirectParts.length === 5 && ownerDirectParts[0] === 'social' &&
          ownerDirectParts[1] === 'owner' && ownerDirectParts[2] === 'resident-direct' &&
          ownerDirectParts[4] === 'messages') {
        if (principal?.kind !== 'owner') return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        if (method !== 'GET') return { statusCode: 405, headers: { Allow: 'GET' }, body: { success: false, error: 'Resident direct oversight is read-only' } };
        const result = this.api.listOwnerResidentDirectMessages(principal.subjectId, ownerDirectParts[3], {
          limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 100, 1), 200),
          offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
        });
        return { statusCode: result.success ? 200 : 404, body: result };
      }
      if (path === 'social/audit' && method === 'GET') {
        if (principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        }
        const result = this.api.listSocialAuditEvents({
          limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 100, 1), 500),
          offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
        });
        return { statusCode: result.success ? 200 : 400, body: result };
      }
      if (path.startsWith('social/')) {
        if (!['user', 'owner-participant'].includes(principal?.kind)) {
          return { statusCode: 403, body: { success: false, error: 'House Social actions require an authenticated human participant or trusted resident capability' } };
        }
        // The participant identity is selected only from a validated owner
        // session by the server; request data can never choose the actor.
        const actor = {
          kind: 'user',
          id: principal.kind === 'owner-participant' ? 'house-owner' : principal.subjectId,
        };
        const finish = (result, successStatus = 200) => ({
          statusCode: result.success ? successStatus : 400,
          body: result,
        });

        if (path === 'social/profile' && method === 'GET') {
          return finish(this.api.getSocialProfile(actor));
        }
        if (path === 'social/profile' && method === 'PATCH') {
          return finish(this.api.updateSocialProfile(actor, body || {}));
        }
        if (path === 'social/preferences' && method === 'GET') {
          return finish(this.api.getSocialContactPreferences(actor));
        }
        if (path === 'social/preferences' && method === 'PATCH') {
          return finish(this.api.updateSocialContactPreferences(actor, body || {}));
        }
        if (path === 'social/discover' && method === 'GET') {
          return finish(this.api.discoverSocialActors(actor, {
            query: query.q || '',
            limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 50),
            offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
          }));
        }
        if (path === 'social/contacts' && method === 'GET') {
          return finish(this.api.listSocialContacts(actor));
        }
        if (path === 'social/requests' && method === 'GET') {
          return finish(this.api.listSocialContactRequests(actor, {
            direction: query.direction || 'incoming',
            status: query.status || 'pending',
            limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100),
            offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
          }));
        }
        if (path === 'social/requests' && method === 'POST') {
          const result = this.api.sendSocialContactRequest(actor, body || {});
          return finish(result, result.data?.created ? 201 : 200);
        }
        let match = path.match(/^social\/requests\/([^/]+)\/(accept|decline|withdraw)$/);
        if (match && method === 'POST') {
          const [, requestId, action] = match;
          const result = action === 'withdraw'
            ? this.api.withdrawSocialContactRequest(actor, requestId)
            : this.api.respondSocialContactRequest(actor, requestId, action);
          return finish(result);
        }
        match = path.match(/^social\/contacts\/(user|resident)\/([^/]+)$/);
        if (match && method === 'DELETE') {
          return finish(this.api.removeSocialContact(actor, match[1], match[2]));
        }
        if (path === 'social/blocks' && method === 'GET') {
          return finish(this.api.listSocialBlocks(actor));
        }
        match = path.match(/^social\/blocks\/(user|resident)\/([^/]+)$/);
        if (match && method === 'PUT') {
          return finish(this.api.blockSocialActor(actor, match[1], match[2]));
        }
        if (match && method === 'DELETE') {
          return finish(this.api.unblockSocialActor(actor, match[1], match[2]));
        }
        if (path === 'social/message-preferences' && method === 'GET') {
          return finish(this.api.getSocialMessagePreferences(actor));
        }
        if (path === 'social/message-preferences' && method === 'PATCH') {
          return finish(this.api.updateSocialMessagePreferences(actor, body || {}));
        }
        if (path === 'social/mutes' && method === 'GET') {
          return finish(this.api.listSocialMutes(actor));
        }
        let muteMatch = path.match(/^social\/mutes\/actors\/(user|resident)\/([^/]+)$/);
        if (muteMatch && method === 'PUT') {
          return finish(this.api.muteSocialActor(actor, muteMatch[1], muteMatch[2]));
        }
        if (muteMatch && method === 'DELETE') {
          return finish(this.api.unmuteSocialActor(actor, muteMatch[1], muteMatch[2]));
        }
        muteMatch = path.match(/^social\/mutes\/conversations\/([^/]+)$/);
        if (muteMatch && method === 'PUT') {
          return finish(this.api.muteSocialConversation(actor, muteMatch[1]));
        }
        if (muteMatch && method === 'DELETE') {
          return finish(this.api.unmuteSocialConversation(actor, muteMatch[1]));
        }
        if (path === 'social/message-requests' && method === 'GET') {
          return finish(this.api.listSocialMessageRequests(actor, {
            direction: query.direction || 'incoming',
            status: query.status || 'pending',
            limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100),
            offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
          }));
        }
        if (path === 'social/message-requests' && method === 'POST') {
          const result = this.api.sendSocialMessageRequest(actor, body || {});
          return finish(result, result.data?.created ? 201 : 200);
        }
        const requestParts = path.split('/');
        if (requestParts.length === 4 && requestParts[0] === 'social' &&
            requestParts[1] === 'message-requests' && method === 'POST' &&
            ['accept', 'decline', 'withdraw'].includes(requestParts[3])) {
          const result = requestParts[3] === 'withdraw'
            ? this.api.withdrawSocialMessageRequest(actor, requestParts[2])
            : this.api.respondSocialMessageRequest(actor, requestParts[2], requestParts[3]);
          return finish(result);
        }
        if (path === 'social/notifications' && method === 'GET') {
          return finish(this.api.listSocialNotifications(actor, {
            limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100),
            offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
          }));
        }
        if (path === 'social/notifications/read-all' && method === 'POST') {
          return finish(this.api.markAllSocialNotificationsRead(actor));
        }
        const notificationReadMatch = path.match(/^social\/notifications\/([^/]+)\/read$/);
        if (notificationReadMatch && method === 'POST') {
          return finish(this.api.markSocialNotificationRead(actor, notificationReadMatch[1]));
        }
        if (path === 'social/inbox' && method === 'GET') {
          return finish(this.api.listSocialDirectConversations(actor));
        }
        const directParts = path.split('/');
        if (directParts.length === 4 && directParts[0] === 'social' &&
            directParts[1] === 'direct' && directParts[3] === 'messages') {
          if (method === 'GET') {
            return finish(this.api.listSocialDirectMessages(actor, directParts[2], {
              limit: Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100),
              offset: Math.max(Number.parseInt(query.offset, 10) || 0, 0),
            }));
          }
          if (method === 'POST') {
            const result = await this.api.sendSocialDirectMessage(actor, directParts[2], body || {});
            return finish(result, result.success ? 201 : 400);
          }
        }
      }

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
               (!conversation.room_id && !this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)))) {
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
        let match = path.match(/^users\/(?!me$)([^/]+)$/);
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

      if (path === 'users/me' && principal?.kind === 'user') {
        const user = this.storage.getHouseUser(principal.subjectId);
        if (!user || user.status !== 'active') return { statusCode: 401, body: { success: false, error: 'User account is no longer active' } };
        if (method === 'GET') {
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
        if (method === 'PATCH') {
          try {
            const updated = this.storage.setHouseUserTimeZone(
              user.id, body?.time_zone, body?.time_zone_mode,
            );
            return {
              statusCode: updated ? 200 : 404,
              body: { success: Boolean(updated), data: { user: updated }, timestamp: new Date().toISOString() },
            };
          } catch (error) {
            return { statusCode: 400, body: { success: false, error: error.message || 'Invalid time-zone preference', timestamp: new Date().toISOString() } };
          }
        }
      }
      if (path === 'conversations/invitations' && method === 'GET' && principal?.kind === 'user') {
        return { statusCode: 200, body: this.api.listUserConversationInvitations(principal.subjectId) };
      }
      {
        const invitationMatch = path.match(/^conversations\/([^/]+)\/invitations\/(accept|decline)$/);
        if (invitationMatch && method === 'POST' && principal?.kind === 'user') {
          const result = this.api.respondToUserConversationInvitation(
            principal.subjectId, decodeRouteSegment(invitationMatch[1]), invitationMatch[2],
          );
          return { statusCode: result.success ? 200 : 404, body: result };
        }
        const createInviteMatch = path.match(/^conversations\/([^/]+)\/invitations$/);
        if (createInviteMatch && method === 'POST' &&
            (principal?.kind === 'user' || principal?.kind === 'owner')) {
          const residentInvitation = principal.kind === 'user' && typeof body?.resident_id === 'string';
          const result = principal.kind === 'user'
            ? residentInvitation
              ? this.api.inviteResidentToConversation(
                principal.subjectId, decodeRouteSegment(createInviteMatch[1]), body.resident_id,
              )
              : this.api.inviteUserToConversation(
                principal.subjectId, decodeRouteSegment(createInviteMatch[1]), body?.user_id,
              )
            : this.api.inviteOwnerToConversation(decodeRouteSegment(createInviteMatch[1]), body?.user_id);
          const statusCode = result.success ? 201
            : !residentInvitation ? 403
              : result.code === 'CONVERSATION_NOT_FOUND' ? 404
                : result.code === 'CONVERSATION_MANAGE_REQUIRED' ? 403 : 400;
          return { statusCode, body: result };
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

      if (path === 'system/version') {
        if (principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required' } };
        }
        if (method !== 'GET') {
          return { statusCode: 405, headers: { Allow: 'GET' }, body: { success: false, error: 'Method not allowed' } };
        }
        const data = await this.versionStatus.getStatus({
          forceRefresh: query?.refresh === 'true' || query?.refresh === '1',
        });
        return {
          statusCode: 200,
          headers: { 'Cache-Control': 'no-store' },
          body: { success: true, data, timestamp: new Date().toISOString() },
        };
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
          const rows = this.storage.listResidentsForHouseUser(principal.subjectId).map(resident => {
            // Only residents explicitly shared with this user reach this
            // projection. Return coarse lifecycle, autonomy on/off, and
            // paused/unpaused state; keep diagnostic and control details private.
            const publicStatus = this.api.getResidentPublicStatus(resident.id);
            return {
              ...resident,
              public_status: publicStatus.success ? publicStatus.data : null,
            };
          });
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

      // Owner-controlled resident capability grants and revocations.
      {
        const isCapabilityRoute = /^residents\/[^/]+\/capabilities(?:\/[a-z_]+)?$/.test(path);
        if (isCapabilityRoute && principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required to inspect or change resident capabilities' } };
        }
        let match = path.match(/^residents\/([^/]+)\/capabilities$/);
        if (match && method === 'GET') return { statusCode: 200, body: this.api.listResidentCapabilities(match[1]) };
        match = path.match(/^residents\/([^/]+)\/capabilities\/([a-z_]+)$/);
        if (match && method === 'PATCH') return { statusCode: 200, body: await this.api.setResidentCapability(match[1], match[2], body || {}) };
      }

      // Owner-only delegation oversight. List responses are deliberately
      // summary-only; the immutable bounded context and event history are
      // fetched separately after an explicit "View full details" request.
      {
        const isDelegationRoute = /^residents\/[^/]+\/delegations(?:\/[^/]+)?$/.test(path);
        if (isDelegationRoute && principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required for resident delegation oversight' } };
        }
        let match = path.match(/^residents\/([^/]+)\/delegations$/);
        if (match && method === 'GET') {
          const result = this.api.listResidentDelegations(match[1], {
            direction: query.direction || 'all',
            status: query.status || 'all',
            limit: Math.min(Math.max(parseInt(query.limit) || 50, 1), 100),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          });
          return { statusCode: result.success ? 200 : result.error === 'Resident not found' ? 404 : 400, body: result };
        }
        match = path.match(/^residents\/([^/]+)\/delegations\/([^/]+)$/);
        if (match && method === 'GET') {
          const result = this.api.inspectResidentDelegation(match[1], match[2]);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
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
          const hasResidentAgencyAccess = principal?.kind === 'owner' ||
            (principal?.kind === 'user' &&
              this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) ||
            (principal?.kind === 'resident' && principal.subjectId === residentId);
          if (!hasResidentAgencyAccess) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
          const projectUserWorkRows = (result, fields) => {
            if (principal?.kind !== 'user' || !result?.success || !Array.isArray(result.data)) return result;
            return {
              ...result,
              data: result.data.map(record => Object.fromEntries(
                fields.filter(field => Object.hasOwn(record, field)).map(field => [field, record[field]]),
              )),
            };
          };
          const queryOptions = {
            status: query.status,
            goal_id: query.goal_id,
            limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 500),
            offset: Math.max(parseInt(query.offset) || 0, 0),
          };
          if (collection === 'goals') {
            if (method === 'GET') return { statusCode: 200, body: projectUserWorkRows(this.api.listGoals(residentId, queryOptions), ['title', 'description', 'status', 'priority', 'review_at', 'created_at', 'updated_at']) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createGoal(residentId, body) };
          }
          if (collection === 'tasks') {
            if (method === 'GET') return { statusCode: 200, body: projectUserWorkRows(this.api.listTasks(residentId, queryOptions), ['title', 'description', 'status', 'priority', 'due_at', 'next_action', 'created_at', 'updated_at']) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createTask(residentId, body) };
          }
          if (collection === 'projects') {
            if (method === 'GET') return { statusCode: 200, body: projectUserWorkRows(this.api.listProjects(residentId), ['title', 'description', 'status', 'created_at', 'updated_at']) };
            if (method === 'POST') return { statusCode: 201, body: this.api.createProject(residentId, body) };
          }
          if (collection === 'activity' && method === 'GET') {
            return { statusCode: 200, body: this.api.listAgencyActivity(residentId, queryOptions, principal) };
          }
        }

        match = path.match(/^residents\/([^/]+)\/(goals|tasks)\/([^/]+)$/);
        if (match && method === 'PATCH') {
          const [, residentId, collection, recordId] = match;
          const hasResidentAgencyAccess = principal?.kind === 'owner' ||
            (principal?.kind === 'user' &&
              this.storage.isHouseUserGrantedResident(principal.subjectId, residentId)) ||
            (principal?.kind === 'resident' && principal.subjectId === residentId);
          if (!hasResidentAgencyAccess) {
            return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
          }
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
        const isWorkRunRoute = /^residents\/[^/]+\/work-runs(?:\/[^/]+(?:\/(?:interjections|recovery))?)?$/.test(path);
        if (isWorkRunRoute && principal?.kind !== 'owner') {
          return { statusCode: 403, body: { success: false, error: 'House owner access is required for long-running work oversight' } };
        }
        let match = path.match(/^residents\/([^/]+)\/work-runs$/);
        if (match && method === 'GET') {
          return { statusCode: 200, body: this.api.listResidentWorkRuns(match[1], {
            limit: Math.min(Math.max(parseInt(query.limit) || 50, 1), 200),
            offset: Math.max(parseInt(query.offset) || 0, 0),
            include_archived: query.include_archived === 'true' || query.include_archived === '1',
          }) };
        }
        match = path.match(/^residents\/([^/]+)\/work-runs\/([^/]+)$/);
        if (match && method === 'GET') {
          const result = this.api.inspectResidentWorkRun(match[1], match[2]);
          return { statusCode: result.success ? 200 : ['WORK_RUN_NOT_FOUND', 'RESIDENT_NOT_FOUND'].includes(result.code) ? 404 : 400, body: result };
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
          const request = body || {};
          const result = request.action === 'clear'
            ? this.api.clearResidentWorkRun(match[1], match[2], 'owner')
            : await this.api.controlResidentWorkRun(match[1], match[2], request, 'owner');
          return {
            statusCode: result.success ? 200 :
              ['WORK_RUN_BLOCKED_UNCERTAIN', 'WORK_RUN_NOT_PAUSABLE', 'WORK_RUN_NOT_CLEARABLE'].includes(result.code) ? 409 : 400,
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


      // Owner-only stewardship digest and durable intervention summons.
      {
        let match;
        if (path === 'owner/stewardship/digest' && method === 'GET') {
          const result = this.api.getOwnerStewardshipDigest(principal);
          return { statusCode: result.success ? 200 : result.code === 'OWNER_REQUIRED' ? 403 : 500, body: result };
        }
        if (path === 'owner/stewardship/improvements' && method === 'GET') {
          const result = this.api.listOwnerStewardImprovementProposals(principal, query);
          return { statusCode: result.success ? 200 : result.code === 'OWNER_REQUIRED' ? 403 : 400, body: result };
        }
        match = path.match(/^owner\/stewardship\/improvements\/([^/]+)\/review$/);
        if (match && method === 'POST') {
          const result = this.api.reviewOwnerStewardImprovementProposal(
            decodeURIComponent(match[1]), body || {}, principal,
          );
          const statusCode = result.success ? 200
            : result.code === 'OWNER_REQUIRED' ? 403
              : result.code === 'STEWARD_IMPROVEMENT_NOT_FOUND' ? 404
                : ['STEWARD_IMPROVEMENT_ALREADY_REVIEWED', 'STEWARD_IMPROVEMENT_REVIEW_CONFLICT'].includes(result.code) ? 409
                  : 400;
          return { statusCode, body: result };
        }
        if (path === 'owner/summons' && method === 'GET') {
          const result = this.api.listOwnerSummons(principal, query);
          return { statusCode: result.success ? 200 : result.code === 'OWNER_REQUIRED' ? 403 : 400, body: result };
        }
        match = path.match(/^owner\/summons\/([^/]+)\/acknowledge$/);
        if (match && method === 'POST') {
          const result = this.api.acknowledgeOwnerSummon(decodeURIComponent(match[1]), principal);
          return { statusCode: result.success ? 200 : result.code === 'OWNER_REQUIRED' ? 403 : 404, body: result };
        }
        match = path.match(/^owner\/summons\/([^/]+)\/resolve$/);
        if (match && method === 'POST') {
          const result = this.api.resolveOwnerSummon(decodeURIComponent(match[1]), body || {}, principal);
          const statusCode = result.success ? 200 : result.code === 'OWNER_REQUIRED' ? 403
            : result.code === 'OWNER_SUMMON_NOT_FOUND' ? 404 : 400;
          return { statusCode, body: result };
        }
        match = path.match(/^owner\/summons\/([^/]+)$/);
        if (match && method === 'GET') {
          const result = this.api.getOwnerSummon(decodeURIComponent(match[1]), principal);
          return { statusCode: result.success ? 200 : result.code === 'OWNER_REQUIRED' ? 403 : 404, body: result };
        }
      }

      // Durable roles and appointments are owner-governed House records.
      // Office membership is scoped to the role's private room and grants no
      // resident capabilities or access to personal resident records.
      {
        const roleStatus = result => {
          if (result.success) return 200;
          if (result.code === 'OWNER_REQUIRED') return 403;
          if (['ROLE_NOT_FOUND', 'RESIDENT_NOT_FOUND'].includes(result.code)) return 404;
          if ([
            'ROLE_SLUG_CONFLICT', 'ROLE_ALREADY_ASSIGNED', 'ROLE_HAS_ACTIVE_ASSIGNMENT',
            'ROLE_RETIRED', 'ROLE_ASSIGNMENT_NOT_ACTIVE', 'ROLE_ASSIGNMENT_CONFLICT',
          ].includes(result.code)) return 409;
          return 400;
        };
        let match;
        if (path === 'roles' && method === 'GET') {
          const result = this.api.listRoles(principal, query);
          return { statusCode: roleStatus(result), body: result };
        }
        if (path === 'roles' && method === 'POST') {
          const result = this.api.createRole(body || {}, principal);
          return { statusCode: result.success ? 201 : roleStatus(result), body: result };
        }
        match = path.match(/^roles\/([^/]+)\/assignments\/current\/end$/);
        if (match && method === 'POST') {
          const result = this.api.endCurrentRoleAssignment(decodeURIComponent(match[1]), body || {}, principal);
          return { statusCode: roleStatus(result), body: result };
        }
        match = path.match(/^roles\/([^/]+)\/assignments$/);
        if (match && method === 'GET') {
          const result = this.api.listRoleAssignments(decodeURIComponent(match[1]), principal, query);
          return { statusCode: roleStatus(result), body: result };
        }
        if (match && method === 'POST') {
          const result = this.api.assignResidentToRole(decodeURIComponent(match[1]), body || {}, principal);
          return { statusCode: result.success ? (result.data.already_assigned ? 200 : 201) : roleStatus(result), body: result };
        }
        match = path.match(/^roles\/([^/]+)\/events$/);
        if (match && method === 'GET') {
          const result = this.api.listRoleEvents(decodeURIComponent(match[1]), principal, query);
          return { statusCode: roleStatus(result), body: result };
        }
        match = path.match(/^roles\/([^/]+)\/retire$/);
        if (match && method === 'POST') {
          const result = this.api.retireRole(decodeURIComponent(match[1]), principal);
          return { statusCode: roleStatus(result), body: result };
        }
        match = path.match(/^roles\/([^/]+)$/);
        if (match && method === 'GET') {
          const result = this.api.getRole(decodeURIComponent(match[1]), principal);
          return { statusCode: roleStatus(result), body: result };
        }
        if (match && method === 'PATCH') {
          const result = this.api.updateRole(decodeURIComponent(match[1]), body || {}, principal);
          return { statusCode: roleStatus(result), body: result };
        }
      }


      // The linked owner participant receives a small eligible-Library
      // selector only. It does not return resident-home data or reading state.
      if (path === 'participant/reading-room/residents' && method === 'GET') {
        const result = this.api.listOwnerParticipantReadingRoomResidents(principal);
        return { statusCode: result.success ? 200 : 403, body: result };
      }

      // Reading Room routes recheck actor permissions and the resident's
      // explicit Library-reader capability for every request. URL IDs are
      // selectors, never resident identities; owner participant routing is
      // limited to safe catalog and book-text GETs.
      {
        const readingRoomMatch = path.match(/^residents\/([^/]+)\/reading-room(?:\/(.*))?$/);
        if (readingRoomMatch) {
          let residentId;
          try {
            residentId = decodeURIComponent(readingRoomMatch[1]);
          } catch {
            return { statusCode: 400, body: { success: false, error: 'Invalid resident ID' } };
          }
          const suffix = readingRoomMatch[2] || '';
          const libraryReaderStatus = result => {
            if (result.success) return 200;
            if ([
              'LIBRARY_READER_USER_REQUIRED', 'LIBRARY_READER_PARTICIPANT_REQUIRED',
              'LIBRARY_READER_STATE_PRIVATE', 'RESIDENT_ACCESS_REQUIRED',
              'LIBRARY_READER_CAPABILITY_REQUIRED',
            ].includes(result.code)) return 403;
            if (['RESIDENT_NOT_FOUND', 'LIBRARY_ITEM_NOT_FOUND', 'LIBRARY_COVER_NOT_FOUND'].includes(result.code)) return 404;
            if ([
              'LIBRARY_NOT_CONFIGURED', 'LIBRARY_ROOT_CHANGED', 'LIBRARY_ROOT_INVALID',
              'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH', 'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY',
              'LIBRARY_SOURCE_CHANGED', 'LIBRARY_SCAN_IN_PROGRESS', 'LIBRARY_COVER_READ_IN_PROGRESS',
              'LIBRARY_ITEM_UNAVAILABLE',
            ].includes(result.code)) return 409;
            if (result.code === 'LIBRARY_UNAVAILABLE' || result.code === 'LIBRARY_COVER_CACHE_UNAVAILABLE') return 503;
            if (result.code === 'LIBRARY_FORMAT_NOT_SUPPORTED') return 415;
            if (['LIBRARY_TEXT_TOO_LARGE', 'LIBRARY_EPUB_TOO_LARGE'].includes(result.code)) return 413;
            if (result.code === 'LIBRARY_EPUB_INVALID') return 422;
            return 400;
          };
          const respond = result => ({
            statusCode: libraryReaderStatus(result),
            body: result,
          });

          if (!suffix && method === 'GET') {
            return respond(await this.api.getLibraryReadingRoom(residentId, principal, query));
          }
          if (suffix === 'search' && method === 'GET') {
            return respond(await this.api.searchLibraryReadingRoom(residentId, principal, query));
          }
          if (suffix === 'progress' && method === 'GET') {
            return respond(await this.api.getLibraryReadingRoomProgress(residentId, principal, query));
          }
          if (suffix === 'progress' && method === 'PUT') {
            return respond(await this.api.saveLibraryReadingRoomProgress(residentId, body || {}, principal));
          }
          if (suffix === 'bookmarks' && method === 'GET') {
            return respond(await this.api.getLibraryReadingRoomBookmarks(residentId, principal, query));
          }

          let match = suffix.match(/^items\/([^/]+)\/(chapters|content|cover|bookmarks)$/);
          if (match) {
            let itemId;
            try {
              itemId = decodeURIComponent(match[1]);
            } catch {
              return { statusCode: 400, body: { success: false, error: 'Invalid Library item ID' } };
            }
            switch (match[2]) {
              case 'chapters':
                if (method === 'GET') {
                  return respond(await this.api.getLibraryReadingRoomChapters(residentId, itemId, principal));
                }
                break;
              case 'content':
                if (method === 'GET') {
                  return respond(await this.api.readLibraryReadingRoomItem(residentId, itemId, principal, query));
                }
                break;
              case 'bookmarks':
                if (method === 'POST') {
                  return respond(await this.api.saveLibraryReadingRoomBookmark(
                    residentId, itemId, body || {}, principal,
                  ));
                }
                break;
              case 'cover':
                if (method === 'GET') {
                  const result = await this.api.readLibraryReadingRoomCover(residentId, itemId, principal);
                  if (!result.success) return respond(result);
                  const cover = result.data;
                  const responseHeaders = {
                    'Content-Type': cover.mime_type,
                    'Cache-Control': 'private, no-cache',
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Security-Policy': "default-src 'none'; sandbox",
                    ETag: cover.etag,
                  };
                  if (String(headers?.['if-none-match'] || '').split(/,\s*/).includes(cover.etag)) {
                    return { statusCode: 304, headers: responseHeaders, body: Buffer.alloc(0) };
                  }
                  return { statusCode: 200, headers: responseHeaders, body: cover.bytes };
                }
                break;
            }
          }

          match = suffix.match(/^bookmarks\/([^/]+)$/);
          if (match && method === 'DELETE') {
            let bookmarkId;
            try {
              bookmarkId = decodeURIComponent(match[1]);
            } catch {
              return { statusCode: 400, body: { success: false, error: 'Invalid bookmark ID' } };
            }
            return respond(await this.api.deleteLibraryReadingRoomBookmark(
              residentId, bookmarkId, principal,
            ));
          }
          return { statusCode: 404, body: { success: false, error: 'Reading Room route not found' } };
        }
      }

      // Owner-only Library source and catalog management. Residents receive
      // catalog/content projections through separate APIs, never host paths.
      {
        const libraryStatus = result => {
          if (result.success) return 200;
          if (result.code === 'OWNER_REQUIRED') return 403;
          if ([
            'LIBRARY_NOT_CONFIGURED', 'LIBRARY_ROOT_CHANGED', 'LIBRARY_ROOT_INVALID',
            'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH', 'LIBRARY_SCAN_IN_PROGRESS',
            'LIBRARY_COVER_READ_IN_PROGRESS', 'LIBRARY_CONVERSION_IN_PROGRESS',
            'LIBRARY_ROOT_OVERLAPS_SHARED_DIRECTORY',
            'LIBRARY_SCAN_LIMIT_REACHED', 'LIBRARY_SOURCE_CHANGED',
          ].includes(result.code)) return 409;
          if (result.code === 'LIBRARY_ITEM_NOT_FOUND') return 404;
          if (['LIBRARY_UNAVAILABLE', 'LIBRARY_CONVERTER_UNAVAILABLE'].includes(result.code)) return 503;
          if (result.code === 'LIBRARY_CONVERSION_TIMEOUT') return 504;
          return ['LIBRARY_CONVERSION_FAILED', 'LIBRARY_CONVERSION_OUTPUT_INVALID'].includes(result.code)
            ? 422 : 400;
        };
        if (path === 'library' && method === 'GET') {
          const result = await this.api.getLibrary(principal, query);
          return { statusCode: libraryStatus(result), body: result };
        }
        if (path === 'library/source' && method === 'PUT') {
          const result = await this.api.setLibrarySource(body || {}, principal);
          return { statusCode: libraryStatus(result), body: result };
        }
        if (path === 'library/scan' && method === 'POST') {
          const result = await this.api.scanLibrary(principal);
          return { statusCode: result.success ? 200 : libraryStatus(result), body: result };
        }

        const coverMatch = path.match(/^library\/items\/([^/]+)\/cover$/);
        if (coverMatch && method === 'GET') {
          if (principal?.kind !== 'owner') {
            return {
              statusCode: 403,
              body: { success: false, code: 'OWNER_REQUIRED', error: 'House owner access is required to retrieve Library cover images' },
            };
          }
          if (!this.libraryService) {
            return {
              statusCode: 503,
              body: { success: false, code: 'LIBRARY_UNAVAILABLE', error: 'The House Library service is unavailable' },
            };
          }
          let itemId;
          try {
            itemId = decodeURIComponent(coverMatch[1]);
          } catch {
            return { statusCode: 404, body: { success: false, error: 'Library cover not found' } };
          }
          try {
            const cover = await this.libraryService.readCoverItem({ itemId });
            const responseHeaders = {
              'Content-Type': cover.mime_type,
              'Cache-Control': 'private, no-cache',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "default-src 'none'; sandbox",
              ETag: cover.etag,
            };
            const ifNoneMatch = String(headers?.['if-none-match'] || '');
            if (ifNoneMatch.split(/,\s*/).includes(cover.etag)) {
              return { statusCode: 304, headers: responseHeaders, body: Buffer.alloc(0) };
            }
            return { statusCode: 200, headers: responseHeaders, body: cover.bytes };
          } catch (error) {
            const statusCode = [
              'LIBRARY_ITEM_NOT_FOUND', 'LIBRARY_COVER_NOT_FOUND',
            ].includes(error?.code) ? 404
              : [
                'LIBRARY_NOT_CONFIGURED', 'LIBRARY_ROOT_CHANGED', 'LIBRARY_ROOT_INVALID',
                'LIBRARY_ROOT_CONTAINS_PROTECTED_PATH', 'LIBRARY_SCAN_IN_PROGRESS',
                'LIBRARY_SOURCE_CHANGED',
              ].includes(error?.code) ? 409
                : error?.code === 'LIBRARY_EPUB_TOO_LARGE' ? 413
                  : error?.code === 'LIBRARY_COVER_CACHE_UNAVAILABLE' ? 503
                    : error?.code === 'LIBRARY_EPUB_INVALID' ? 422 : 400;
            return {
              statusCode,
              body: {
                success: false,
                code: error?.code || 'LIBRARY_COVER_READ_FAILED',
                error: error?.message || 'House could not retrieve this Library cover',
              },
            };
          }
        }

        const conversionMatch = path.match(/^library\/items\/([^/]+)\/convert$/);
        if (conversionMatch && method === 'POST') {
          const result = await this.api.convertLibraryItem(
            decodeURIComponent(conversionMatch[1]), principal,
          );
          return { statusCode: result.success ? 200 : libraryStatus(result), body: result };
        }
      }

      // Room invitation and membership lifecycle routes. A pending invite is
      // not membership and grants no room visibility until explicit acceptance.
      {
        let match = path.match(/^admin\/rooms\/linked-owner-participant-access$/);
        if (match && method === 'GET') {
          const result = this.api.listLinkedOwnerParticipantRoomAccessCandidates(principal);
          const statusCode = result.success ? 200 : result.code === 'ROOM_OWNER_REQUIRED' ? 403 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^admin\/rooms\/([^/]+)\/linked-owner-participant-manager$/);
        if (match && method === 'POST') {
          const result = this.api.grantLinkedOwnerParticipantRoomManager(match[1], principal);
          const statusCode = result.success ? 201
            : result.code === 'ROOM_OWNER_REQUIRED' ? 403 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^rooms\/([^/]+)\/management$/);
        if (match && method === 'GET') {
          const result = this.api.getRoomManagement(match[1], principal);
          return { statusCode: result.success ? 200 : result.code === 'ROOM_MANAGE_REQUIRED' ? 403 : 404, body: result };
        }
        if (match && method === 'PATCH') {
          const result = this.api.updateRoomDetails(match[1], body || {}, principal);
          const statusCode = result.success ? 200
            : result.code === 'ROOM_MANAGE_REQUIRED' ? 403
              : result.code === 'INVALID_ROOM_DETAILS' ? 400 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^rooms\/([^/]+)\/members\/user\/([^/]+)\/role$/);
        if (match && method === 'PATCH') {
          const result = this.api.updateRoomMemberRole(match[1], decodeURIComponent(match[2]), body?.role, principal);
          const statusCode = result.success ? 200
            : result.code === 'ROOM_OWNER_REQUIRED' ? 403
              : result.code === 'ROOM_OWNER_PROTECTED' ? 409
                : result.code === 'INVALID_ROOM_MEMBER_ROLE' ? 400 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^rooms\/([^/]+)\/invitations$/);
        if (match && method === 'POST') {
          const result = this.api.createRoomInvitation(match[1], body || {}, principal);
          const statusCode = result.success ? 201
            : result.code === 'ROOM_NOT_FOUND' ? 404
              : result.code === 'ROOM_MANAGE_REQUIRED' ? 403
                : ['ALREADY_MEMBER', 'INVITATION_PENDING'].includes(result.code) ? 409 : 400;
          return { statusCode, body: result };
        }
        if (path === 'room-invitations' && method === 'GET') {
          return { statusCode: 200, body: this.api.listRoomInvitations(principal) };
        }
        match = path.match(/^room-invitations\/([^/]+)\/(accept|decline)$/);
        if (match && method === 'POST') {
          const result = this.api.respondToRoomInvitation(match[1], match[2], principal);
          const statusCode = result.success ? 200
            : result.code === 'INVITATION_EXPIRED' ? 410
              : result.code === 'INVITATION_NOT_PENDING' ? 409 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^room-invitations\/([^/]+)$/);
        if (match && method === 'DELETE') {
          const result = this.api.withdrawRoomInvitation(match[1], principal);
          const statusCode = result.success ? 200
            : result.code === 'INVITATION_NOT_PENDING' ? 409 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^rooms\/([^/]+)\/membership$/);
        if (match && method === 'DELETE') {
          const result = this.api.leaveRoomMembership(match[1], principal);
          const statusCode = result.success ? 200
            : result.code === 'ROOM_OWNER_CANNOT_LEAVE' ? 409 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^rooms\/([^/]+)\/members\/(user|resident)\/([^/]+)$/);
        if (match && method === 'DELETE') {
          const result = this.api.removeRoomMember(match[1], match[2], decodeURIComponent(match[3]), principal);
          const statusCode = result.success ? 200 : result.code === 'ROOM_OWNER_CANNOT_LEAVE' ? 409 : 404;
          return { statusCode, body: result };
        }
        match = path.match(/^rooms\/([^/]+)\/membership-events$/);
        if (match && method === 'GET') {
          const result = this.api.listRoomMembershipEvents(match[1], principal, query);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Room conversation discovery and creation. Each POST starts a new
      // stream; room access never substitutes for accepted thread membership.
      {
        const match = path.match(/^rooms\/([^/]+)\/conversations$/);
        if (match && method === 'GET') {
          const result = this.api.listRoomConversations(match[1], principal, query);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
        if (match && method === 'POST') {
          if (principal?.kind === 'owner') {
            // Owner-created room discussions are limited to the canonical
            // Common Room. The owner must explicitly invite at least one
            // active House user; invitation acceptance remains separate.
            if (!this.storage.isCanonicalHouseRoom(match[1])) {
              return { statusCode: 404, body: { success: false, code: 'ROOM_NOT_FOUND', error: 'Room not found' } };
            }
            const invitedUsers = body?.participant_user_ids;
            if (!Array.isArray(invitedUsers) || invitedUsers.length < 1 ||
                invitedUsers.some(id => typeof id !== 'string' || !this.storage.getHouseUser(id) ||
                  this.storage.getHouseUser(id).status !== 'active')) {
              return { statusCode: 400, body: { success: false, error: 'Owner-created Common Room conversations must invite at least one active House user' } };
            }
            const residentIds = [body?.resident_id, ...(Array.isArray(body?.participant_resident_ids) ? body.participant_resident_ids : [])];
            if (!body?.resident_id || residentIds.some(id => {
              const resident = typeof id === 'string' ? this.storage.getResident(id) : null;
              return !resident || (resident.status && resident.status !== 'active');
            })) {
              return { statusCode: 400, body: { success: false, error: 'Every conversation resident must be active' } };
            }
            const linkedOwnerParticipant = this.storage.getHouseUser('house-owner');
            const result = this.api.createConversation({
              ...(body || {}),
              room_id: match[1],
            }, {
              // This attribution comes from the authenticated owner session,
              // never from request data. The linked human is the accepted
              // creator; invitees remain pending until they accept.
              createdByUserId: linkedOwnerParticipant?.is_owner_participant
                ? 'house-owner' : null,
            });
            return { statusCode: result.success ? 201 : 400, body: result };
          }
          if (principal?.kind !== 'user') {
            return { statusCode: 403, body: { success: false, error: 'A human room member must create this conversation' } };
          }
          const result = this.api.createUserConversation(principal.subjectId, {
            ...(body || {}),
            // The owner-created Common Room route historically used
            // participant_user_ids; the human participant API uses user_ids.
            ...(Array.isArray(body?.participant_user_ids) && body?.user_ids === undefined
              ? { user_ids: body.participant_user_ids }
              : {}),
            room_id: match[1],
          });
          const statusCode = result.success ? 201 : result.code === 'ROOM_NOT_FOUND' ? 404 : 400;
          return { statusCode, body: result };
        }
        const eventMatch = path.match(/^rooms\/([^/]+)\/conversations\/([^/]+)\/events$/);
        if (eventMatch && method === 'GET') {
          const result = this.api.listRoomConversationEvents(
            eventMatch[1], decodeRouteSegment(eventMatch[2]), principal, query,
          );
          return { statusCode: result.success ? 200 : 404, body: result };
        }
        const updateMatch = path.match(/^rooms\/([^/]+)\/conversations\/([^/]+)$/);
        if (updateMatch && method === 'PATCH') {
          const result = this.api.updateRoomConversation(
            updateMatch[1], decodeRouteSegment(updateMatch[2]), body || {}, principal,
          );
          const statusCode = result.success ? 200
            : result.code === 'CONVERSATION_MANAGE_REQUIRED' ? 403
              : ['ROOM_NOT_FOUND', 'CONVERSATION_NOT_FOUND'].includes(result.code) ? 404
                : result.code === 'CONVERSATION_ARCHIVED' ? 409 : 400;
          return { statusCode, body: result };
        }
        const actionMatch = path.match(/^rooms\/([^/]+)\/conversations\/([^/]+)\/(archive|restore)$/);
        if (actionMatch && method === 'POST') {
          const result = actionMatch[3] === 'archive'
            ? this.api.archiveRoomConversation(actionMatch[1], decodeRouteSegment(actionMatch[2]), principal)
            : this.api.restoreRoomConversation(actionMatch[1], decodeRouteSegment(actionMatch[2]), principal);
          const statusCode = result.success ? 200
            : result.code === 'CONVERSATION_MANAGE_REQUIRED' ? 403
              : ['ROOM_NOT_FOUND', 'CONVERSATION_NOT_FOUND'].includes(result.code) ? 404
                : result.code === 'CONVERSATION_ACTIVE_TURN' ? 409 : 400;
          return { statusCode, body: result };
        }
        const primaryMatch = path.match(/^rooms\/([^/]+)\/primary-conversation$/);
        if (primaryMatch && method === 'PUT') {
          const result = this.api.setRoomPrimaryConversation(primaryMatch[1], body || {}, principal);
          const statusCode = result.success ? 200
            : result.code === 'ROOM_MANAGE_REQUIRED' ? 403
              : ['ROOM_NOT_FOUND', 'CONVERSATION_NOT_FOUND'].includes(result.code) ? 404 : 400;
          return { statusCode, body: result };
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
        const id = path.substring(6, path.length - 8);
        if (principal?.kind === 'user') {
          const decision = authorize(principal, 'room:members:read', {
            isMember: this.storage.isRoomMemberForActor(id, 'user', principal.subjectId),
            isOwner: this.storage.isRoomOwner(id, 'user', principal.subjectId),
            isCommonRoom: this.storage.isCanonicalHouseRoom(id),
          });
          if (!decision.allowed) return { statusCode: 404, body: { success: false, error: 'Room not found' } };
        }
        const result = this.api.listRoomMembers(id, principal);
        return { statusCode: result.success ? 200 : 404, body: result };
      }

      if (path.startsWith('rooms/')) {
        const id = path.substring(6);
        if (method === 'GET') {
          if (principal?.kind === 'user') {
            const decision = authorize(principal, 'room:read', {
              isMember: this.storage.isRoomMemberForActor(id, 'user', principal.subjectId),
              isOwner: this.storage.isRoomOwner(id, 'user', principal.subjectId),
              isCommonRoom: this.storage.isCanonicalHouseRoom(id),
            });
            if (!decision.allowed) return { statusCode: 404, body: { success: false, error: 'Room not found' } };
          }
          const result = this.api.getRoom(id, principal);
          return { statusCode: result.success ? 200 : 404, body: result };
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

      // Generic resident conversation discovery preserves the legacy Admin
      // list. Participant discovery has its own explicit route and is always
      // filtered by accepted membership, room access, and resident grants.
      const residentConversationMatch = path.match(/^(participant\/)?residents\/([^/]+)\/conversations$/);
      if (residentConversationMatch && method === 'GET' && principal?.kind === 'user') {
        const residentId = residentConversationMatch[2];
        if (!this.storage.getResident(residentId)) {
          return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
        }
        const result = this.api.listUserConversations(principal.subjectId, residentId, {
          limit: Math.min(Math.max(parseInt(query.limit) || 100, 1), 200),
          offset: Math.max(parseInt(query.offset) || 0, 0),
        });
        // Without a private resident grant, the user may discover only room
        // conversations that independently pass room + conversation access.
        if (!this.storage.isHouseUserGrantedResident(principal.subjectId, residentId) &&
            !result?.data?.length) {
          return { statusCode: 404, body: { success: false, error: 'Resident not found' } };
        }
        return { statusCode: 200, body: result };
      }
      if (residentConversationMatch && !residentConversationMatch[1] &&
          method === 'GET' && principal?.kind === 'owner') {
        const result = this.api.listConversations(residentConversationMatch[2]);
        if (result?.success && Array.isArray(result.data)) {
          result.data = result.data.filter(conversation =>
            canAccessConversationForPrincipal(this.storage, principal, conversation.id));
        }
        return { statusCode: result.success ? 200 : 404, body: result };
      }
      if (residentConversationMatch && method === 'GET') {
        return { statusCode: 404, body: { success: false, error: 'Resident conversations not found' } };
      }

      // Legacy response projection inherits the same room/conversation access
      // and invitation history boundary as the canonical transcript endpoints.
      if (path.startsWith('residents/') && path.endsWith('/responses')) {
        const match = path.match(/^residents\/([^/]+)\/responses$/);
        if (match && method === 'GET') {
          const result = this.api.getResponses(match[1], {
            conversation_id: query.conversation_id,
          }, principal);
          return { statusCode: result.success ? 200 : 404, body: result };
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
          const conversationId = decodeRouteSegment(match[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          if (principal?.kind === 'user') {
            this.storage.markConversationRead(conversationId, 'user', principal.subjectId);
          }
          const historyAfterSequence = conversationHistoryAfterSequence(this.storage, principal, conversationId);
          const requestedAfterSequence = query.after_sequence !== undefined &&
            Number.isSafeInteger(Number(query.after_sequence)) && Number(query.after_sequence) >= 0
            ? Number(query.after_sequence) : null;
          const afterSequence = historyAfterSequence === null
            ? requestedAfterSequence
            : requestedAfterSequence === null
              ? historyAfterSequence
              : Math.max(historyAfterSequence, requestedAfterSequence);
          const result = this.api.getConversationState(conversationId, {
            limit: parseInt(query.limit) || 100,
            ...(query.offset !== undefined
              ? { offset: Math.max(0, parseInt(query.offset) || 0) }
              : requestedAfterSequence !== null ? { offset: 0 } : {}),
            ...(afterSequence !== null ? { after_sequence: afterSequence } : {}),
          });
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Read-only native capability execution journal for a turn in this conversation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/tool-calls$/);
        if (match && method === 'GET') {
          const conversationId = decodeRouteSegment(match[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const afterSequence = conversationHistoryAfterSequence(this.storage, principal, conversationId);
          if (afterSequence !== null &&
              !conversationTurnIsVisibleAfterSequence(this.storage, match[2], afterSequence)) {
            return { statusCode: 404, body: { success: false, error: 'Turn not found' } };
          }
          const result = this.api.listConversationTurnToolCalls(conversationId, match[2]);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Owner reconciliation is append-only evidence, never a retry or journal-state mutation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/tool-calls\/([^/]+)\/reviews$/);
        if (match && method === 'POST') {
          const conversationId = decodeRouteSegment(match[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const afterSequence = conversationHistoryAfterSequence(this.storage, principal, conversationId);
          if (afterSequence !== null &&
              !conversationTurnIsVisibleAfterSequence(this.storage, match[2], afterSequence)) {
            return { statusCode: 404, body: { success: false, error: 'Turn not found' } };
          }
          const result = await this.api.recordConversationTurnToolCallReview(
            conversationId, match[2], match[3], body,
          );
          return { statusCode: result.success ? 201 : 400, body: result };
        }
      }

      // Owner cancellation is scoped to a durable House turn inside its conversation.
      {
        const match = path.match(/^conversations\/([^/]+)\/turns\/([^/]+)\/cancel$/);
        if (match && method === 'POST') {
          const conversationId = decodeRouteSegment(match[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const afterSequence = conversationHistoryAfterSequence(this.storage, principal, conversationId);
          if (afterSequence !== null &&
              !conversationTurnIsVisibleAfterSequence(this.storage, match[2], afterSequence)) {
            return { statusCode: 404, body: { success: false, error: 'Turn not found' } };
          }
          const result = await this.api.cancelConversationTurn(conversationId, match[2]);
          return { statusCode: result.success ? 200 : 409, body: result };
        }
      }

      // Persistent conversation image bytes are served only within their
      // owning conversation/message relationship and inherit owner API auth.
      {
        const match = path.match(/^conversations\/([^/]+)\/messages\/([^/]+)\/attachments\/([^/]+)$/);
        if (match && method === 'GET') {
          const [, encodedConversationId, messageId, attachmentId] = match;
          const conversationId = decodeRouteSegment(encodedConversationId);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation attachment not found' } };
          }
          const afterSequence = conversationHistoryAfterSequence(this.storage, principal, conversationId);
          const attachment = this.storage.getConversationAttachment(conversationId, messageId, attachmentId, {
            ...(afterSequence !== null ? { after_sequence: afterSequence } : {}),
          });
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
          const conversationId = decodeRouteSegment(match[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          const result = await this.api.addConversationMessage(conversationId, body, {
            idempotency_key: headers['idempotency-key'],
            actor: principal,
            targetResidentId: body?.target_resident_id || null,
          });
          return {
            statusCode: result.success ? 201
              : ['PROVIDER_OUTCOME_UNCERTAIN', 'CONVERSATION_ARCHIVED'].includes(result.code) ? 409 : 400,
            body: result,
          };
        }
      }

      if (path.startsWith('conversations/') && path.endsWith('/messages') && method === 'GET') {
        const match = path.match(/^conversations\/([^/]+)\/messages$/);
        if (match) {
          const conversationId = decodeRouteSegment(match[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          if (principal?.kind === 'user') this.storage.markConversationRead(conversationId, 'user', principal.subjectId);
          const afterSequence = conversationHistoryAfterSequence(this.storage, principal, conversationId);
          return { statusCode: 200, body: this.api.listConversationMessages(conversationId, {
            limit: parseInt(query.limit) || 50,
            offset: parseInt(query.offset) || 0,
            ...(afterSequence !== null ? { after_sequence: afterSequence } : {}),
          }) };
        }
      }

      // Explicit participant-scoped room discovery. The owner Admin
      // directory retains GET /rooms and GET /rooms/{id}/members on the
      // administrator principal; these routes never inherit that visibility.
      if (path === 'participant/rooms' && method === 'GET') {
        if (principal?.kind !== 'user') {
          return { statusCode: 403, body: { success: false, code: 'PARTICIPANT_REQUIRED', error: 'A human participant identity is required' } };
        }
        return { statusCode: 200, body: this.api.listRooms(query.type || null, principal) };
      }
      {
        const match = path.match(/^participant\/rooms\/([^/]+)$/);
        if (match && method === 'GET') {
          if (principal?.kind !== 'user') {
            return { statusCode: 403, body: { success: false, code: 'PARTICIPANT_REQUIRED', error: 'A human participant identity is required' } };
          }
          const result = this.api.getRoom(match[1], principal);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
        const membersMatch = path.match(/^participant\/rooms\/([^/]+)\/members$/);
        if (membersMatch && method === 'GET') {
          if (principal?.kind !== 'user') {
            return { statusCode: 403, body: { success: false, code: 'PARTICIPANT_REQUIRED', error: 'A human participant identity is required' } };
          }
          const result = this.api.listRoomMembers(membersMatch[1], principal);
          return { statusCode: result.success ? 200 : 404, body: result };
        }
      }

      // Rooms
      if (path === 'rooms') {
        if (method === 'POST') {
          const result = await this.api.createRoom(body || {}, principal);
          return { statusCode: result.success ? 201 : 400, body: result };
        }
        if (method === 'GET') {
          return { statusCode: 200, body: await this.api.listRooms(query.type || null, principal) };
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
        if (principal?.kind === 'owner' && body?.room_id) {
          // Room-scoped owner creation must use the dedicated route, which
          // enforces the Common Room-only owner policy and explicit invitees.
          return { statusCode: 404, body: { success: false, code: 'ROOM_NOT_FOUND', error: 'Room not found' } };
        }
        return { statusCode: 201, body: this.api.createConversation(body) };
      }
      {
        const participantMatch = path.match(/^conversations\/([^/]+)\/participants$/);
        if (participantMatch && method === 'GET') {
          const conversationId = decodeRouteSegment(participantMatch[1]);
          if (!canAccessConversationForPrincipal(this.storage, principal, conversationId)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
          return {
            statusCode: 200,
            body: { success: true, data: this.storage.getConversationParticipants(conversationId), timestamp: new Date().toISOString() },
          };
        }
      }

      if (path.startsWith('conversations/')) {
        const id = decodeRouteSegment(path.substring(14)); // Extract and decode ID (length of 'conversations/')
        if (method === 'GET') {
          if (!canAccessConversationForPrincipal(this.storage, principal, id)) {
            return { statusCode: 404, body: { success: false, error: 'Conversation not found' } };
          }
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
