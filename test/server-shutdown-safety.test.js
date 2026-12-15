import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseServer } from '../src/server.js';


test('terminal HUD Ctrl+C invokes the installed House SIGINT shutdown handler directly', () => {
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-hud-sigint-routing-test' });
  let signalCalls = 0;
  server.signalHandlers = {
    SIGINT() { signalCalls += 1; },
    SIGTERM() {},
  };

  assert.equal(typeof server.terminalHud.onInterrupt, 'function');
  server.terminalHud.onInterrupt();

  assert.equal(signalCalls, 1);
  server.signalHandlers = null;
});

test('server keeps database lease and runtime reference when runtime shutdown fails', async () => {
  let closeCalls = 0;
  let markShutdownCalls = 0;
  let detachCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-shutdown-failure-test' });
  server.storage = {
    db: {},
    async close() { closeCalls += 1; },
    markAllShutdownReady() { markShutdownCalls += 1; return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() { detachCalls += 1; },
  };
  server.runtime = { async stop() { throw new Error('backend cancellation was not confirmed'); } };
  server.api.runtime = server.runtime;
  server.isInitialized = true;

  await assert.rejects(server.stop(), /runtime ownership is unresolved/i);
  assert.equal(closeCalls, 0);
  assert.equal(markShutdownCalls, 0);
  assert.equal(detachCalls, 0);
  assert.equal(server.runtime !== null, true);
  assert.equal(server.api.runtime, server.runtime);
  assert.equal(server.isInitialized, true);
  assert.equal(server.shuttingDown, false);
});

test('server initialization failure does not release storage while runtime stop is unresolved', async () => {
  let closeCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-init-cleanup-failure-test' });
  server.storage = {
    async initialize() {},
    async close() { closeCalls += 1; },
    setServerInstance() {},
    getHouseSettings() { return {}; },
  };
  server.runtime = {
    contractVersion: 1,
    adapterId: 'house-text-test',
    runtimeId: 'house-init-cleanup-failure',
    isInitialized: false,
    async initialize() { throw new Error('runtime initialization failed'); },
    async stop() { throw new Error('runtime cleanup could not be confirmed'); },
    async provisionResident() { return { association: {} }; },
    async restoreResident() { return { association: {} }; },
    async executeTurn() { return { content: 'unused' }; },
    async deleteResident() {},
  };
  server.runtimeAdapter = server.runtime;

  await assert.rejects(server.initialize(), /runtime initialization failed/);
  assert.equal(closeCalls, 0);
  assert.equal(server.runtime, server.runtimeAdapter);
});


test('server shutdown can be retried without surrendering storage after runtime failure', async () => {
  let closeCalls = 0;
  let stopCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-shutdown-retry-test' });
  server.storage = {
    db: {},
    async close() { closeCalls += 1; this.db = null; },
    markAllShutdownReady() { return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() {},
  };
  server.runtime = {
    async stop() {
      stopCalls += 1;
      if (stopCalls === 1) throw new Error('first stop could not confirm cancellation');
    },
  };
  server.api.runtime = server.runtime;
  server.isInitialized = true;

  await assert.rejects(server.stop(), /runtime ownership is unresolved/i);
  assert.equal(closeCalls, 0);
  assert.equal(server.isInitialized, true);
  await server.stop();
  assert.equal(stopCalls, 2);
  assert.equal(closeCalls, 1);
  assert.equal(server.runtime, null);
  assert.equal(server.isInitialized, false);
});

test('server preserves runtime and storage when the HTTP listener cannot be closed', async () => {
  let runtimeStopCalls = 0;
  let storageCloseCalls = 0;
  const listenerError = new Error('listener close failed');
  const listener = {
    listening: true,
    close(callback) { callback(listenerError); },
    closeAllConnections() {},
  };
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-listener-shutdown-failure-test' });
  server.server = listener;
  server.isRunning = true;
  server.isInitialized = true;
  server.storage = {
    db: {},
    async close() { storageCloseCalls += 1; },
    markAllShutdownReady() { throw new Error('must not mark shutdown while listener is active'); },
    recordShutdownStep() {},
    setServerInstance() {},
  };
  server.runtime = {
    async stop() { runtimeStopCalls += 1; },
  };
  server.api.runtime = server.runtime;

  await assert.rejects(server.stop(), /HTTP listener is still active/i);
  assert.equal(server.server, listener, 'retain the listener handle for retry');
  assert.equal(server.isRunning, true, 'do not claim the server stopped');
  assert.equal(server.isInitialized, true);
  assert.equal(server.shuttingDown, false);
  assert.equal(runtimeStopCalls, 0, 'do not stop runtime while HTTP may still be serving');
  assert.equal(storageCloseCalls, 0, 'do not release the database lease while HTTP may still be serving');
  assert.equal(server.storage.db !== null, true);
});

test('server retains storage ownership when database close fails, then retries cleanup', async () => {
  let runtimeStopCalls = 0;
  let storageCloseCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-storage-close-failure-test' });
  const storage = {
    db: {},
    serverInstance: server,
    async close() {
      storageCloseCalls += 1;
      if (storageCloseCalls === 1) throw new Error('database close failed');
      this.db = null;
    },
    markAllShutdownReady() { return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance(instance) { this.serverInstance = instance; },
  };
  server.storage = storage;
  server.runtime = { async stop() { runtimeStopCalls += 1; } };
  server.api.runtime = server.runtime;
  server.isInitialized = true;

  await assert.rejects(server.stop(), /storage close failed/i);
  assert.equal(storageCloseCalls, 1);
  assert.equal(storage.db !== null, true, 'retain the database connection for retry');
  assert.equal(storage.serverInstance, server, 'retain the storage-to-server ownership reference');
  assert.equal(server.runtime !== null, true, 'retain the stopped runtime adapter until cleanup completes');
  assert.equal(server.api.runtime, server.runtime);
  assert.equal(server.isInitialized, true);
  assert.equal(server.shuttingDown, false);

  await server.stop();
  assert.equal(storageCloseCalls, 2);
  assert.equal(runtimeStopCalls, 2);
  assert.equal(storage.db, null);
  assert.equal(storage.serverInstance, null);
  assert.equal(server.runtime, null);
  assert.equal(server.api.runtime, null);
  assert.equal(server.isInitialized, false);
});

test('server retains runtime and storage when an autonomy cycle cannot be cancelled', async () => {
  let runtimeStopCalls = 0;
  let storageCloseCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-autonomy-shutdown-failure-test' });
  server.storage = {
    db: {},
    async close() { storageCloseCalls += 1; },
    markAllShutdownReady() { return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() {},
  };
  server.runtime = {
    async stop() { runtimeStopCalls += 1; },
  };
  server.api.runtime = server.runtime;
  server.autonomyScheduler = {
    async stop() { throw new Error('active autonomy cancellation was not confirmed'); },
  };
  server.actionScheduler = { async stop() {} };
  server.isInitialized = true;

  await assert.rejects(server.stop(), /scheduled work is unresolved/i);

  assert.equal(runtimeStopCalls, 0, 'runtime ownership must remain while an autonomy turn may still be active');
  assert.equal(storageCloseCalls, 0, 'database ownership must remain while an autonomy turn may still be active');
  assert.equal(server.runtime !== null, true);
  assert.equal(server.storage.db !== null, true);
  assert.equal(server.shuttingDown, false);
  assert.equal(server.shutdownIncomplete, true);
  await assert.rejects(server.start(), /shutdown is incomplete/i);
});

test('server retains the listener drain promise when accepted requests need a shutdown retry', async () => {
  let closeCallback;
  let runtimeStopCalls = 0;
  let storageCloseCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-listener-drain-retry-test', shutdownDrainTimeoutMs: 25 });
  const listener = {
    listening: true,
    close(callback) {
      this.listening = false;
      closeCallback = callback;
    },
    closeIdleConnections() {},
  };
  server.server = listener;
  server.isRunning = true;
  server.isInitialized = true;
  server.activeRequests = 1;
  server.storage = {
    db: {},
    async close() { storageCloseCalls += 1; this.db = null; },
    markAllShutdownReady() { return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() {},
  };
  server.runtime = { async stop() { runtimeStopCalls += 1; } };
  server.api.runtime = server.runtime;

  await assert.rejects(server.stop(), /accepted requests did not drain/i);
  assert.equal(server.server, listener);
  assert.ok(server.listenerClosePromise, 'retain the pending listener close operation for retry');
  assert.equal(runtimeStopCalls, 0);
  assert.equal(storageCloseCalls, 0);

  server.activeRequests = 0;
  closeCallback();
  await server.stop();

  assert.equal(runtimeStopCalls, 1);
  assert.equal(storageCloseCalls, 1);
  assert.equal(server.server, null);
  assert.equal(server.listenerClosePromise, null);
});

test('server does not abort provider conversations for House turns cancelled before dispatch', async () => {
  let runtimeCancellationCalls = 0;
  let runtimeStopCalls = 0;
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-pre-dispatch-shutdown-test' });
  server.storage = {
    db: {},
    async close() { this.db = null; },
    markAllShutdownReady() { return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() {},
  };
  server.runtime = {
    activeTurnRequestIds: new Map([['resident-preflight', 'turn-preflight']]),
    async cancelResidentTurn() {
      runtimeCancellationCalls += 1;
      return { cancelled: true };
    },
    async stop() { runtimeStopCalls += 1; },
  };
  server.api.runtime = server.runtime;
  server.turnCoordinator = {
    close() {},
    getTurnExecutionPhase() { return 'admitted'; },
  };
  server.isInitialized = true;

  await server.stop();

  assert.equal(runtimeCancellationCalls, 0,
    'a pre-dispatch House cancellation must not abort a possibly unrelated provider conversation');
  assert.equal(runtimeStopCalls, 1);
  assert.equal(server.storage.db, null);
});

test('server closes House turn admission and cancels active provider turns before draining requests', async () => {
  const order = [];
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false, dataDir: '/tmp/house-active-turn-shutdown-test' });
  server.storage = {
    db: {},
    async close() { order.push('storage-close'); this.db = null; },
    markAllShutdownReady() { order.push('mark-shutdown'); return { marked: 0 }; },
    recordShutdownStep() {},
    setServerInstance() {},
  };
  let listenerCloseCallback;
  server.server = {
    listening: true,
    close(callback) {
      order.push('listener-stop-accepting');
      this.listening = false;
      listenerCloseCallback = callback;
    },
    closeIdleConnections() {},
  };
  server.isRunning = true;
  const activeTurnRequestIds = new Map([['resident-active', 'turn-active']]);
  server.runtime = {
    activeTurnRequestIds,
    async cancelResidentTurn(residentId, requestId) {
      order.push(`cancel:${residentId}:${requestId}`);
      activeTurnRequestIds.delete(residentId);
      server.activeRequests = 0;
      order.push('listener-closed');
      listenerCloseCallback?.();
      return { cancelled: true, requestId };
    },
    async stop() { order.push('runtime-stop'); },
  };
  server.api.runtime = server.runtime;
  server.turnCoordinator = {
    close() { order.push('coordinator-close'); },
  };
  server.isInitialized = true;
  server.activeRequests = 1;

  await server.stop();

  assert.deepEqual(order, [
    'listener-stop-accepting',
    'coordinator-close',
    'cancel:resident-active:turn-active',
    'listener-closed',
    'runtime-stop',
    'mark-shutdown',
    'storage-close',
  ]);
  assert.equal(server.runtime, null);
  assert.equal(server.isInitialized, false);
  assert.equal(server.shutdownIncomplete, false);
});

test('Ctrl+C during startup waits for initialization and never opens the HTTP listener', async () => {
  let finishInitialization;
  const initializationGate = new Promise(resolve => { finishInitialization = resolve; });
  let finishStop;
  const stopFinished = new Promise(resolve => { finishStop = resolve; });
  const exitCodes = [];
  let finishExit;
  const exitFinished = new Promise(resolve => { finishExit = resolve; });
  const server = new HouseServer({
    ollamaDbCatalogAutoRefresh: false,
    dataDir: '/tmp/house-startup-sigint-test',
    exitImpl: code => { exitCodes.push(code); finishExit(); },
  });
  server.initialize = async () => initializationGate;
  server.stop = async () => { finishStop(); };

  const startup = server.start();
  assert.ok(server.signalHandlers, 'signal handlers are installed before initialization');
  server.signalHandlers.SIGINT();
  assert.equal(server.shutdownRequested, true);

  finishInitialization();
  await startup;
  await stopFinished;
  await exitFinished;

  assert.equal(server.server, null, 'shutdown requested during initialization must not open a listener');
  assert.equal(server.isRunning, false);
  assert.deepEqual(exitCodes, [0], 'successful graceful shutdown exits the process after stop completes');
  if (server.signalHandlers) {
    process.off('SIGTERM', server.signalHandlers.SIGTERM);
    process.off('SIGINT', server.signalHandlers.SIGINT);
    server.signalHandlers = null;
  }
});


test('a second Ctrl+C forces process exit when graceful shutdown has not completed', async () => {
  const forceExitCodes = [];
  const server = new HouseServer({
    ollamaDbCatalogAutoRefresh: false,
    dataDir: '/tmp/house-second-interrupt-test',
    forceExitImpl: code => forceExitCodes.push(code),
  });
  let finishInitialization;
  server.initialize = () => new Promise(resolve => { finishInitialization = resolve; });
  let stopCalls = 0;
  server.stop = async () => { stopCalls += 1; };

  const startup = server.start();
  assert.ok(server.signalHandlers, 'signal handlers are installed before startup');
  server.signalHandlers.SIGINT();
  assert.equal(server.shutdownRequested, true);
  assert.deepEqual(forceExitCodes, []);

  // A second interrupt must not merely join/retry the stuck graceful path.
  server.signalHandlers.SIGINT();
  assert.deepEqual(forceExitCodes, [130]);

  finishInitialization();
  await startup;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(stopCalls, 1, 'the first interrupt still completes its graceful shutdown attempt');

  process.off('SIGTERM', server.signalHandlers.SIGTERM);
  process.off('SIGINT', server.signalHandlers.SIGINT);
  server.signalHandlers = null;
});
