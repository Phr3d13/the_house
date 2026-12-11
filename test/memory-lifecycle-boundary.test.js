import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { runDreaming } from '../src/agency/dreaming.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

test('memory writes validate House memory schema and resident ownership', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-memory-boundary-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const residentA = storage.createResident({ id: '00000000-0000-4000-8000-00000000000a', name: 'A', system_prompt: 'A', state: {} });
  storage.createResident({ id: '00000000-0000-4000-8000-00000000000b', name: 'B', system_prompt: 'B', state: {} });
  const api = new HouseAPI(storage);

  assert.equal((await api.createMemory({ resident_id: residentA.id, type: 'secret', content: 'nope' })).success, false);
  assert.equal((await api.createMemory({ resident_id: residentA.id, type: 'fact', content: 'fact', metadata: '{bad json' })).success, false);
  assert.equal((await api.createMemory({ resident_id: 'missing', type: 'fact', content: 'fact' })).success, false);

  const created = await api.createMemory({ resident_id: residentA.id, type: 'fact', content: 'A private fact', metadata: { source: 'test' } });
  assert.equal(created.success, true);
  const memoryId = created.data.id;
  assert.equal(storage.getMemoryForResident(memoryId, residentA.id).content, 'A private fact');
  assert.equal(storage.getMemoryForResident(memoryId, '00000000-0000-4000-8000-00000000000b'), null);
  assert.equal(api.getMemory(memoryId, '00000000-0000-4000-8000-00000000000b').success, false);
  assert.equal(api.deleteMemory(memoryId, '00000000-0000-4000-8000-00000000000b').success, false);
  assert.equal(storage.getMemory(memoryId).content, 'A private fact');
  assert.equal(api.deleteMemory(memoryId, residentA.id).success, true);
  assert.equal(storage.getMemory(memoryId), null);
});

test('initial resident provisioning is joined by deletion and late runtime is cleaned up', async () => {
  let resolveProvision;
  const provisioned = new Promise(resolve => { resolveProvision = resolve; });
  const residents = new Map();
  const deletedRuntimeResidents = [];
  const storage = {
    createResident(input) {
      const resident = { ...input, status: 'active', runtime_info: null };
      residents.set(resident.id, resident);
      return resident;
    },
    getResident(id) { return residents.get(id) || null; },
    updateResident(id, updates) {
      const resident = residents.get(id);
      if (!resident) return null;
      Object.assign(resident, updates);
      return resident;
    },
    deactivateResident(id, reason) {
      const resident = residents.get(id);
      if (!resident) return null;
      resident.status = 'deactivated';
      resident.status_reason = reason;
      return resident;
    },
    deleteResident(id) { return residents.delete(id); },
  };
  const runtime = {
    runtimeId: 'mock-runtime',
    async provisionResident() {
      await provisioned;
      return { association: { resident_ref: 'late-runtime-resident' } };
    },
    async deleteResident(id) { deletedRuntimeResidents.push(id); },
  };
  const api = new HouseAPI(storage, { runtime });
  const creating = api.createResident({ name: 'Race Resident', system_prompt: 'Test resident' });

  while (api.runtimeProvisioning.size === 0) await new Promise(resolve => setImmediate(resolve));
  const residentId = [...residents.keys()][0];
  const deleting = api.deleteResident(residentId);
  assert.equal(storage.getResident(residentId).status, 'deactivated');

  resolveProvision({ agentId: 'late-agent', conversationId: 'late-conversation', runtimeId: 'mock-runtime' });
  const [createdResult, deletedResult] = await Promise.all([creating, deleting]);

  assert.equal(createdResult.success, true);
  assert.equal(deletedResult.success, true);
  assert.equal(residents.has(residentId), false);
  assert.deepEqual(deletedRuntimeResidents, [residentId]);
  assert.equal(api.runtimeProvisioning.has(residentId), false);
});


test('reactivation waits for an in-flight runtime stop', async () => {
  const residentId = '00000000-0000-4000-8000-00000000000c';
  const resident = { id: residentId, name: 'Lifecycle', system_prompt: 'Test', state: {}, status: 'active' };
  let resolveDelete;
  const deletingRuntime = new Promise(resolve => { resolveDelete = resolve; });
  const storage = {
    resident: { ...resident },
    getResident(id) { return id === residentId ? this.resident : null; },
    deactivateResident(id, reason) {
      this.resident.status = 'deactivated';
      this.resident.status_reason = reason;
      return { ...this.resident };
    },
    activateResident() { this.resident.status = 'active'; return { ...this.resident }; },
    addAgencyActivity() {},
  };
  let deleteCalls = 0;
  const runtime = {
    activeSessions: new Map([[residentId, { agentId: 'agent' }]]),
    async deleteResident(id) {
      deleteCalls++;
      await deletingRuntime;
      this.activeSessions.delete(id);
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const deactivating = api.deactivateResident(residentId);
  while (!api.runtimeStopping.has(residentId)) await new Promise(resolve => setImmediate(resolve));
  const activating = api.activateResident(residentId);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.resident.status, 'deactivated');
  assert.equal(deleteCalls, 1);
  resolveDelete();
  const [deactivated, activated] = await Promise.all([deactivating, activating]);
  assert.equal(deactivated.success, true);
  assert.equal(activated.success, true);
  assert.equal(storage.resident.status, 'active');
  assert.equal(runtime.activeSessions.has(residentId), false);
  assert.equal(deleteCalls, 1);
});


test('reactivation fails closed when the prior runtime stop fails', async () => {
  const residentId = '00000000-0000-4000-8000-00000000000d';
  const storage = {
    resident: { id: residentId, name: 'Lifecycle', system_prompt: 'Test', state: {}, status: 'active' },
    getResident(id) { return id === residentId ? this.resident : null; },
    deactivateResident(id, reason) {
      this.resident.status = 'deactivated';
      this.resident.status_reason = reason;
      return { ...this.resident };
    },
    activateResident() { this.resident.status = 'active'; return { ...this.resident }; },
    addAgencyActivity() {},
  };
  let failStop = true;
  const runtime = {
    activeSessions: new Map([[residentId, { agentId: 'agent' }]]),
    async deleteResident(id) {
      if (failStop) throw new Error('runtime shutdown failed');
      this.activeSessions.delete(id);
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const deactivating = api.deactivateResident(residentId);
  while (!api.runtimeStopping.has(residentId)) await new Promise(resolve => setImmediate(resolve));
  const activating = api.activateResident(residentId);
  await assert.rejects(deactivating, /runtime shutdown failed/);
  const activationResult = await activating;
  assert.equal(activationResult.success, false);
  assert.match(activationResult.error, /could not be stopped safely/);
  assert.equal(storage.resident.status, 'deactivated');
  assert.equal(runtime.activeSessions.has(residentId), true);

  // A later activation must remain blocked after the rejected stop promise
  // has left the in-flight map. A successful explicit retry clears the fault.
  failStop = false;
  const retriedStop = await api.deactivateResident(residentId);
  assert.equal(retriedStop.success, true);
  assert.equal(runtime.activeSessions.has(residentId), false);
  const reactivated = await api.activateResident(residentId);
  assert.equal(reactivated.success, true);
  assert.equal(storage.resident.status, 'active');
});


test('resident deactivation invokes cleanup when only an active runtime turn is registered', async () => {
  const residentId = '00000000-0000-4000-8000-000000000011';
  const resident = { id: residentId, status: 'active' };
  const storage = {
    getResident: id => id === residentId ? resident : null,
    deactivateResident() { resident.status = 'deactivated'; return resident; },
  };
  let cleanupCalls = 0;
  const runtime = {
    activeSessions: new Map(),
    activeTurnSessions: new Map([[residentId, { turnId: 'active-turn' }]]),
    async deleteResident(id) {
      cleanupCalls++;
      this.activeTurnSessions.delete(id);
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.deactivateResident(residentId);
  assert.equal(result.success, true);
  assert.equal(cleanupCalls, 1);
  assert.equal(runtime.activeTurnSessions.has(residentId), false);
});


test('Dreaming persists through the canonical memory schema and search remains resident-scoped', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-memory-palace-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({ id: '00000000-0000-4000-8000-000000000021', name: 'Memory Resident', system_prompt: 'Test', state: {} });
  const other = storage.createResident({ id: '00000000-0000-4000-8000-000000000022', name: 'Other Resident', system_prompt: 'Test', state: {} });
  const result = await runDreaming({
    residentId: resident.id,
    experiences: [{ id: 'experience-1', summary: 'Learned about the workshop' }],
    storage,
    reflectBatch: async () => [{ type: 'lesson', content: 'The workshop tools are organized by purpose.', source_ids: ['experience-1'] }],
    aggregate: async proposals => proposals,
  });
  assert.equal(result.memory_count, 1);
  assert.equal(result.memories[0].type, 'working_note');
  assert.equal(result.memories[0].metadata.dreaming_type, 'lesson');
  storage.createMemory({ id: '00000000-0000-4000-8000-000000000023', resident_id: other.id, type: 'fact', content: 'A private workshop fact', metadata: {} });
  const api = new HouseAPI(storage);
  const matches = api.listMemories(resident.id, { search: 'workshop' });
  assert.equal(matches.success, true);
  assert.equal(matches.data.length, 1);
  assert.equal(matches.data[0].resident_id, resident.id);
  assert.equal(matches.data[0].content, 'The workshop tools are organized by purpose.');
  assert.equal(api.listMemories(resident.id, { search: 'missing phrase' }).data.length, 0);
});


test('resident memory-save capability persists an owned, provenance-labeled Memory Palace entry', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-memory-save-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000031',
    name: 'Memory Resident',
    system_prompt: 'Test',
    state: {},
  });
  const executor = new ToolExecutor({ storage });
  const result = await executor.executeResidentCapability(
    resident.id,
    'house_save_memory',
    {
      content: 'The owner prefers concise, direct technical instructions.',
      type: 'preference',
      reason: 'The resident judged this stable preference useful for future conversations.',
      source_experience_ids: ['experience-owner-preference-1', 'experience-project-decision-2'],
    },
    createResidentPrincipal(resident.id),
    null,
    { conversation_id: 'conversation-source', turn_id: 'turn-source', source_message_id: 'message-source' },
  );

  assert.equal(result.success, true);
  assert.equal(result.data.resident_id, resident.id);
  assert.equal(result.data.type, 'preference');
  assert.equal(result.data.content, 'The owner prefers concise, direct technical instructions.');
  assert.equal(result.data.metadata.source, 'resident-directed');
  assert.match(result.data.metadata.save_reason, /stable preference/);
  assert.equal(result.data.metadata.conversation_id, 'conversation-source');
  assert.equal(result.data.metadata.turn_id, 'turn-source');
  assert.equal(result.data.metadata.source_message_id, 'message-source');
  assert.deepEqual(result.data.metadata.source_experience_ids, ['experience-owner-preference-1', 'experience-project-decision-2']);
  assert.equal(storage.listMemories(resident.id, {}).length, 1);
  assert.equal(storage.listAgencyActivity(resident.id, {}).some(item =>
    item.activity_type === 'note' && item.details.event_type === 'memory_saved' && item.details.memory_id === result.data.id
  ), true);
});
