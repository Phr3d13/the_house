import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HouseServer } from '../src/server.js';

test('HouseServer initializes through an injected runtime adapter without spawning Letta', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-runtime-adapter-'));
  let factoryCalls = 0;
  let initializeCalls = 0;
  const adapter = {
    contractVersion: 1,
    isInitialized: false,
    runtimeId: 'mock-house-runtime',
    activeSessions: new Map(),
    async initialize() { initializeCalls += 1; this.isInitialized = true; },
    async createResident() { return { agentId: 'mock-agent', conversationId: 'mock-conversation' }; },
    async resumeResident() { return { agentId: 'mock-agent', conversationId: 'mock-conversation' }; },
    async generateResponse() { return { content: 'mock response', runtimeMessageIds: [] }; },
    async deleteResident() {},
    async stop() {},
  };
  const server = new HouseServer({
    dataDir,
    runtimeFactory(options) {
      factoryCalls += 1;
      assert.equal(options.dataDir, dataDir);
      assert.equal(options.storage, server.storage);
      assert.equal(options.toolExecutor, server.toolExecutor);
      return adapter;
    },
  });

  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await server.initialize();
  assert.equal(factoryCalls, 1);
  assert.equal(initializeCalls, 1);
  assert.equal(server.runtime, adapter);
  assert.equal(server.api.runtime, adapter);
  assert.equal(server.residentManager, undefined);

  await server.initialize();
  assert.equal(factoryCalls, 1);
  assert.equal(initializeCalls, 1);
});

test('HouseServer rejects an invalid injected runtime adapter', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-invalid-runtime-'));
  const server = new HouseServer({
    dataDir,
    runtimeFactory: () => ({ contractVersion: 1, runtimeId: 'not-an-adapter' }),
  });
  t.after(async () => {
    if (server.storage.db) await server.storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(server.initialize(), /must implement initialize/);
});
