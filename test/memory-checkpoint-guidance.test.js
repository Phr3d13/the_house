import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOUSE_MEMORY_CHECKPOINT_GUIDANCE,
  buildHouseRecordRetrievalGuidance,
} from '../src/runtime/house-text-runtime.js';

test('resident turn guidance includes an explicit, selective memory checkpoint', () => {
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /MEMORY CHECKPOINT/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /search your existing memories/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /house_save_memory/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /source_experience_ids/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /If nothing merits retention, skip the save/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /Do not claim something was remembered unless the save tool confirms it/);
});

test('resident retrieval guidance routes interrupted work to its authoritative queue', () => {
  const guidance = buildHouseRecordRetrievalGuidance([
    'house_manage_interrupted_work',
    'house_list_checkpoints',
    'house_list_work_runs',
    'house_list_recovery_operations',
  ]);
  assert.match(guidance, /House maintains durable, resident-scoped records/);
  assert.match(guidance, /house_manage_interrupted_work with action "list"/);
  assert.match(guidance, /authoritative read-only view of actionable interrupted work/);
  assert.match(guidance, /house_list_work_runs/);
  assert.match(guidance, /house_list_recovery_operations only for unresolved capability-call and inference-provider outcomes/);
  assert.doesNotMatch(guidance, /Use house_list_recovery_operations first/);
});

test('resident retrieval guidance distinguishes memory, experience, and documents', () => {
  const guidance = buildHouseRecordRetrievalGuidance([
    'house_search_memories',
    'house_list_memories',
    'house_search_experiences',
    'house_search_documents',
  ]);
  assert.match(guidance, /Do not describe yourself as stateless/);
  assert.match(guidance, /use house_search_memories/);
  assert.match(guidance, /house_list_memories/);
  assert.match(guidance, /house_search_experiences for actual prior conversations/);
  assert.match(guidance, /An empty document result says nothing about saved memories/);
});

test('resident retrieval guidance does not promise unavailable retrieval capabilities', () => {
  const guidance = buildHouseRecordRetrievalGuidance(['house_search_documents']);
  assert.match(guidance, /house_search_documents to search for documents/);
  assert.doesNotMatch(guidance, /Do not describe yourself as stateless/);
  assert.doesNotMatch(guidance, /house_search_memories/);

  const listOnly = buildHouseRecordRetrievalGuidance(['house_list_memories']);
  assert.match(listOnly, /Use house_list_memories/);
  assert.doesNotMatch(listOnly, /use house_search_memories/);
  assert.equal(buildHouseRecordRetrievalGuidance([]), '');
});
