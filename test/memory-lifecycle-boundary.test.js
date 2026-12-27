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
import {
  RESIDENT_MEMORY_NOT_FOUND_MESSAGE,
  getMemoryDreamingCursor, startMemoryDreamingRun,
  finishMemoryDreamingRun, listMemoryDreamingRuns,
} from '../src/memory/lifecycle.js';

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
  const deleted = api.deleteMemory(memoryId, residentA.id, 'The owner confirmed this memory is false.');
  assert.equal(deleted.success, true);
  assert.equal(deleted.data.status, 'deleted');
  assert.equal(storage.getMemory(memoryId).content, 'A private fact',
    'soft deletion preserves the original content for audit and recovery');
  assert.equal(storage.getMemory(memoryId).status, 'deleted');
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
  const sourceConversation = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000041',
    resident_id: resident.id,
    summary: 'The owner asked for concise direct technical instructions.',
  });
  const sourceMessage = storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000051',
    conversation_id: sourceConversation.id,
    role: 'user',
    content: 'Please use concise, direct technical instructions.',
  });
  const sourceExperienceIds = [
    `conversation:${sourceConversation.id}`,
    `message:${sourceMessage.id}`,
  ];
  const executor = new ToolExecutor({ storage });
  const result = await executor.executeResidentCapability(
    resident.id,
    'house_save_memory',
    {
      content: 'The owner prefers concise, direct technical instructions.',
      type: 'preference',
      reason: 'The resident judged this stable preference useful for future conversations.',
      source_experience_ids: sourceExperienceIds,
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
  assert.deepEqual(result.data.metadata.source_experience_ids, sourceExperienceIds);
  assert.equal(storage.listMemories(resident.id, {}).length, 1);
  assert.equal(storage.listAgencyActivity(resident.id, {}).some(item =>
    item.activity_type === 'note' && item.details.event_type === 'memory_saved' && item.details.memory_id === result.data.id
  ), true);
});


test('resident memory governance verifies evidence and preserves a complete revision and relationship history', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-memory-governance-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000061', name: 'Memory Resident', system_prompt: 'Test', state: {},
  });
  const other = storage.createResident({
    id: '00000000-0000-4000-8000-000000000062', name: 'Other Resident', system_prompt: 'Test', state: {},
  });
  const chat = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000063', resident_id: resident.id, summary: 'Meme attribution review',
  });
  const evidence = storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000064', conversation_id: chat.id,
    role: 'user', content: 'The meme source should be checked against the original reference.',
  });
  const otherChat = storage.createConversation({
    id: '00000000-0000-4000-8000-000000000065', resident_id: other.id, summary: 'Private other resident evidence',
  });
  const otherEvidence = storage.createConversationMessage({
    id: '00000000-0000-4000-8000-000000000066', conversation_id: otherChat.id,
    role: 'user', content: 'This evidence belongs to another resident.',
  });
  const evidenceId = `message:${evidence.id}`;
  const otherEvidenceId = `message:${otherEvidence.id}`;

  const oldMemory = storage.createMemory({
    id: '00000000-0000-4000-8000-000000000067', resident_id: resident.id,
    type: 'fact', content: 'The meme reference is from the wrong film.',
    metadata: { source: 'resident-directed' },
  });
  const correctedMemory = storage.createMemory({
    id: '00000000-0000-4000-8000-000000000068', resident_id: resident.id,
    type: 'fact', content: 'The verified reference is from the correct film.',
    metadata: { source: 'resident-directed' },
  });
  const executor = new ToolExecutor({ storage });
  const principal = createResidentPrincipal(resident.id);

  const missingUpdate = await executor.executeResidentCapability(
    resident.id, 'house_update_memory',
    { memory_id: 'missing-memory-id', content: 'This must not be saved.', reason: 'Exercise missing target handling.' },
    principal,
  );
  assert.equal(missingUpdate.success, false);
  assert.equal(missingUpdate.error, RESIDENT_MEMORY_NOT_FOUND_MESSAGE);
  assert.equal(missingUpdate.not_executed, true,
    'a missing resident-owned target is a proven no-op, not an uncertain mutation');

  const invalidEvidence = await executor.executeResidentCapability(
    resident.id, 'house_save_memory',
    { content: 'This provenance must be rejected.', source_experience_ids: ['message:invented-id'] },
    principal,
  );
  assert.equal(invalidEvidence.success, false);
  assert.equal(invalidEvidence.not_executed, true,
    'rejected evidence is a proven no-op, not an uncertain memory mutation');
  assert.equal(storage.listMemories(resident.id, {}).length, 2,
    'invalid evidence must not create a memory');

  // A bare experience UUID is not a canonical House experience ID. Evidence
  // must use the namespaced ID returned by House retrieval (message:<id>, etc.).
  const unnamespacedEvidence = await executor.executeResidentCapability(
    resident.id, 'house_save_memory',
    { content: 'This UUID-only provenance must be rejected.', source_experience_ids: [evidence.id] },
    principal,
  );
  assert.equal(unnamespacedEvidence.success, false);
  assert.equal(unnamespacedEvidence.not_executed, true);
  assert.match(unnamespacedEvidence.error, /Experience evidence is missing/);
  assert.equal(storage.listMemories(resident.id, {}).length, 2);

  const crossResidentEvidence = await executor.executeResidentCapability(
    resident.id, 'house_update_memory',
    { memory_id: oldMemory.id, content: 'Cross-resident evidence is invalid.', reason: 'test', source_experience_ids: [otherEvidenceId] },
    principal,
  );
  assert.equal(crossResidentEvidence.success, false);
  assert.equal(crossResidentEvidence.not_executed, true,
    'cross-resident evidence is rejected before the revision transaction begins');
  assert.equal(storage.getMemoryForResident(oldMemory.id, resident.id).revision, 1);

  const invalidLifecycleReason = await executor.executeResidentCapability(
    resident.id, 'house_archive_memory',
    { memory_id: oldMemory.id }, principal,
  );
  assert.equal(invalidLifecycleReason.success, false);
  assert.equal(invalidLifecycleReason.not_executed, true,
    'missing lifecycle reasons are pre-write validation failures');

  const invalidTags = await executor.executeResidentCapability(
    resident.id, 'house_manage_memory_tags',
    { memory_id: oldMemory.id, action: 'add', tags: ['not a valid tag'] }, principal,
  );
  assert.equal(invalidTags.success, false);
  assert.equal(invalidTags.not_executed, true,
    'invalid tags are rejected before the tag transaction begins');

  const missingTagMemory = await executor.executeResidentCapability(
    resident.id, 'house_manage_memory_tags',
    { action: 'add', tags: ['valid-tag'] }, principal,
  );
  assert.equal(missingTagMemory.success, false);
  assert.equal(missingTagMemory.not_executed, true);

  const invalidRetraction = await executor.executeResidentCapability(
    resident.id, 'house_retract_memory_link',
    { link_id: '', reason: 'Exercise preflight validation.' }, principal,
  );
  assert.equal(invalidRetraction.success, false);
  assert.equal(invalidRetraction.not_executed, true);

  const update = await executor.executeResidentCapability(
    resident.id, 'house_update_memory',
    { memory_id: oldMemory.id, content: 'The meme attribution was incorrect; the verified entry names the correct film.', reason: 'Checked the original reference.', source_experience_ids: [evidenceId] },
    principal,
  );
  assert.equal(update.success, true);
  assert.equal(update.data.revision, 2);
  assert.equal(update.data.content.includes('verified entry'), true);

  const history = await executor.executeResidentCapability(
    resident.id, 'house_read_memory_history', { memory_id: oldMemory.id }, principal,
  );
  assert.equal(history.success, true);
  assert.equal(history.data.length, 2);
  assert.equal(history.data[0].content, update.data.content);
  assert.equal(history.data[1].content, 'The meme reference is from the wrong film.');

  const tags = await executor.executeResidentCapability(
    resident.id, 'house_manage_memory_tags',
    { memory_id: oldMemory.id, action: 'add', tags: ['people-lore', 'verified-reference'] }, principal,
  );
  assert.deepEqual(tags.data.sort(), ['people-lore', 'verified-reference']);
  const tagSearch = await executor.executeResidentCapability(
    resident.id, 'house_search_memories', { query: 'verified-reference', limit: 10 }, principal,
  );
  assert.equal(tagSearch.success, true);
  assert.ok(tagSearch.data.matches.some(item => item.id === oldMemory.id));

  const relatedLink = await executor.executeResidentCapability(
    resident.id, 'house_link_memories',
    {
      source_memory_id: oldMemory.id,
      target_memory_id: correctedMemory.id,
      relation: 'related_to',
      notes: 'These records concern the same meme attribution review.',
    }, principal,
  );
  assert.equal(relatedLink.success, true);
  const graphSearch = await executor.executeResidentCapability(
    resident.id, 'house_search_memories',
    { query: 'meme attribution incorrect', limit: 10 }, principal,
  );
  assert.equal(graphSearch.success, true);
  assert.ok(graphSearch.data.related_memories.some(item => item.id === correctedMemory.id));
  assert.equal(graphSearch.data.graph_expansion.hops, 1);

  const missingEvidence = await executor.executeResidentCapability(
    resident.id, 'house_link_memories',
    { source_memory_id: correctedMemory.id, target_memory_id: oldMemory.id, relation: 'supersedes' },
    principal,
  );
  assert.equal(missingEvidence.success, false);
  assert.equal(missingEvidence.not_executed, true,
    'missing relationship evidence is rejected before the link transaction begins');

  const link = await executor.executeResidentCapability(
    resident.id, 'house_link_memories',
    {
      source_memory_id: correctedMemory.id,
      target_memory_id: oldMemory.id,
      relation: 'supersedes',
      evidence_ids: [evidenceId],
      notes: 'The original attribution was corrected after inspecting the reference.',
    }, principal,
  );
  assert.equal(link.success, true);
  assert.equal(storage.getMemoryForResident(oldMemory.id, resident.id).status, 'superseded');

  const listedLinks = await executor.executeResidentCapability(
    resident.id, 'house_list_memory_links', { memory_id: oldMemory.id }, principal,
  );
  assert.equal(listedLinks.success, true);
  const supersedingLink = listedLinks.data.find(item => item.relation === 'supersedes');
  assert.ok(supersedingLink);
  const retracted = await executor.executeResidentCapability(
    resident.id, 'house_retract_memory_link',
    { link_id: supersedingLink.id, reason: 'The source attribution was re-evaluated.' },
    principal,
  );
  assert.equal(retracted.success, true);
  assert.equal(storage.getMemoryForResident(oldMemory.id, resident.id).status, 'active',
    'retracting the final superseding edge restores the older memory through a new revision');
  const retractionHistory = await executor.executeResidentCapability(
    resident.id, 'house_read_memory_history', { memory_id: oldMemory.id }, principal,
  );
  assert.equal(retractionHistory.data[0].status, 'active');
  assert.ok(retractionHistory.data.some(item => item.status === 'superseded'));
  assert.ok(retracted.data.some(item => item.id === supersedingLink.id && item.status === 'retracted'));

  const dispute = await executor.executeResidentCapability(
    resident.id, 'house_dispute_memory',
    { memory_id: correctedMemory.id, reason: 'A second source is still needed.' }, principal,
  );
  assert.equal(dispute.success, true);
  assert.equal(dispute.data.status, 'disputed');

  const archive = await executor.executeResidentCapability(
    resident.id, 'house_archive_memory',
    { memory_id: correctedMemory.id, reason: 'Keep it out of active recall while reviewing.' }, principal,
  );
  assert.equal(archive.success, true);
  assert.equal(archive.data.status, 'archived');

  const restore = await executor.executeResidentCapability(
    resident.id, 'house_restore_memory',
    { memory_id: correctedMemory.id, reason: 'The review is complete.' }, principal,
  );
  assert.equal(restore.success, true);
  assert.equal(restore.data.status, 'active');

  const otherResidentRead = await executor.executeResidentCapability(
    other.id, 'house_read_memory_history', { memory_id: oldMemory.id }, createResidentPrincipal(other.id),
  );
  assert.equal(otherResidentRead.success, false);
});


test('durable Dreaming cursors advance only after a completed run', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-dreaming-cursor-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000091',
    name: 'Dreaming Cursor Resident', system_prompt: 'Test', state: {},
  });
  const firstEvents = [
    { id: 'message:first', occurred_at: '2026-12-10 10:00:00' },
    { id: 'message:second', occurred_at: '2026-12-10 11:00:00' },
  ];

  startMemoryDreamingRun(storage, {
    id: 'dream-run-partial', residentId: resident.id, trigger: 'manual', events: firstEvents,
  });
  finishMemoryDreamingRun(storage, {
    id: 'dream-run-partial', residentId: resident.id, status: 'partial',
    events: firstEvents, stageResults: [{ stage: 'reflect', status: 'failed' }],
  });
  assert.equal(getMemoryDreamingCursor(storage, resident.id), null);

  startMemoryDreamingRun(storage, {
    id: 'dream-run-completed', residentId: resident.id, trigger: 'manual', events: firstEvents,
  });
  const completed = finishMemoryDreamingRun(storage, {
    id: 'dream-run-completed', residentId: resident.id, status: 'completed',
    events: firstEvents, stageResults: [{ stage: 'reflect', status: 'completed' }],
    timelineTruncated: true,
  });
  assert.equal(completed.status, 'completed');
  assert.deepEqual(
    getMemoryDreamingCursor(storage, resident.id) && {
      last_event_at: getMemoryDreamingCursor(storage, resident.id).last_event_at,
      last_event_id: getMemoryDreamingCursor(storage, resident.id).last_event_id,
    },
    { last_event_at: firstEvents[1].occurred_at, last_event_id: firstEvents[1].id },
  );

  startMemoryDreamingRun(storage, {
    id: 'dream-run-failed', residentId: resident.id, trigger: 'scheduled', events: [
      { id: 'message:third', occurred_at: '2026-12-10 12:00:00' },
    ],
  });
  finishMemoryDreamingRun(storage, {
    id: 'dream-run-failed', residentId: resident.id, status: 'failed',
    events: [{ id: 'message:third', occurred_at: '2026-12-10 12:00:00' }],
    error: 'synthetic failure',
  });
  assert.equal(getMemoryDreamingCursor(storage, resident.id).last_event_id, 'message:second');
  const runs = listMemoryDreamingRuns(storage, resident.id);
  assert.deepEqual(runs.map(run => run.status).sort(), ['completed', 'failed', 'partial']);
  assert.equal(runs.find(run => run.id === 'dream-run-completed').stage_results.timeline_truncated, true);
});


test('resident memory updates use the exact full id returned by save or retrieval', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'house-memory-update-workflow-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }); });

  const resident = storage.createResident({
    id: '00000000-0000-4000-8000-000000000071',
    name: 'Memory Workflow Resident', system_prompt: 'Test', state: {},
  });
  const other = storage.createResident({
    id: '00000000-0000-4000-8000-000000000072',
    name: 'Other Memory Resident', system_prompt: 'Test', state: {},
  });
  const executor = new ToolExecutor({ storage });
  const principal = createResidentPrincipal(resident.id);

  const saved = await executor.executeResidentCapability(
    resident.id,
    'house_save_memory',
    { content: 'The project uses a stable memory identifier.', type: 'fact', reason: 'Exercise the supported save-to-update workflow.' },
    principal,
  );
  assert.equal(saved.success, true);
  assert.match(saved.data.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

  const listed = await executor.executeResidentCapability(
    resident.id, 'house_list_memories', { limit: 50 }, principal,
  );
  assert.equal(listed.success, true);
  assert.ok(listed.data.memories.some(memory => memory.id === saved.data.id),
    'memory listing must expose the same full id returned by the save result');

  const updated = await executor.executeResidentCapability(
    resident.id,
    'house_update_memory',
    {
      memory_id: saved.data.id,
      content: 'The project uses a stable, resident-scoped memory identifier.',
      reason: 'Clarified the ownership boundary.',
    },
    principal,
  );
  assert.equal(updated.success, true);
  assert.equal(updated.data.id, saved.data.id, 'updating a memory must preserve its stable id');
  assert.equal(updated.data.revision, 2);

  const history = await executor.executeResidentCapability(
    resident.id, 'house_read_memory_history', { memory_id: saved.data.id }, principal,
  );
  assert.equal(history.success, true);
  assert.equal(history.data.length, 2);
  assert.equal(history.data[1].content, 'The project uses a stable memory identifier.');

  const shortenedIdUpdate = await executor.executeResidentCapability(
    resident.id,
    'house_update_memory',
    { memory_id: saved.data.id.slice(0, 8), content: 'This must not be written.', reason: 'Exercise stale or shortened ID handling.' },
    principal,
  );
  assert.equal(shortenedIdUpdate.success, false);
  assert.match(shortenedIdUpdate.error, /Retrieve the exact full id/);
  assert.equal(shortenedIdUpdate.not_executed, true);
  assert.equal(storage.getMemoryForResident(saved.data.id, resident.id).revision, 2);

  const foreignMemory = storage.createMemory({
    id: '00000000-0000-4000-8000-000000000073',
    resident_id: other.id,
    type: 'fact',
    content: 'Private memory belonging to another resident.',
    metadata: { source: 'test' },
  });
  const foreignIdUpdate = await executor.executeResidentCapability(
    resident.id,
    'house_update_memory',
    { memory_id: foreignMemory.id, content: 'This must remain private.', reason: 'Exercise resident ownership.' },
    principal,
  );
  assert.equal(foreignIdUpdate.success, false);
  assert.equal(foreignIdUpdate.error, shortenedIdUpdate.error,
    'unknown and other-resident IDs must have the same non-disclosing response');
  assert.equal(foreignIdUpdate.not_executed, true);
  assert.equal(storage.getMemoryForResident(foreignMemory.id, other.id).content, 'Private memory belonging to another resident.');
});
