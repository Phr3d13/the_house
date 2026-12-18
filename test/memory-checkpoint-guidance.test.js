import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOUSE_MEMORY_CHECKPOINT_GUIDANCE,
  buildHouseRecordRetrievalGuidance,
  buildHouseTurnClosureGuidance,
} from '../src/runtime/house-text-runtime.js';

test('resident turn guidance includes an explicit, selective memory checkpoint', () => {
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /MEMORY CHECKPOINT/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /search existing memories/);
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


test('catalog-mode closure guidance covers durable records, selective memory, and honest completion', () => {
  const guidance = buildHouseTurnClosureGuidance([
    'house_search_memories',
    'house_search_experiences',
    'house_save_memory',
  ]);
  assert.match(guidance, /selected slice, not a complete archive/);
  assert.match(guidance, /memories are deliberate durable takeaways; experiences record what happened/);
  assert.match(guidance, /house_tool_catalog/);
  assert.match(guidance, /Before ending a meaningful turn or yielding a work slice/);
  assert.match(guidance, /search existing memories/);
  assert.match(guidance, /source_experience_ids/);
  assert.match(guidance, /A tool announcement or catalog match is not execution/);
  assert.match(guidance, /Distinguish completion of the current request or work slice/);
  assert.match(guidance, /unfinished larger objective complete/);
});

test('catalog-mode closure guidance does not promise unavailable memory capabilities', () => {
  const guidance = buildHouseTurnClosureGuidance([]);
  assert.match(guidance, /Only after discovery returns no matching enabled function may you say you could not search/);
  assert.match(guidance, /no memory-save capability is enabled/);
  assert.doesNotMatch(guidance, /Use house_save_memory only when something merits retention/);
  assert.doesNotMatch(guidance, /Before saving, search existing memories/);
});

test('catalog-mode closure guidance marks resident rest as terminal when available', () => {
  const guidance = buildHouseTurnClosureGuidance(['house_save_memory', 'house_rest']);
  assert.match(guidance, /house_rest is a terminal lifecycle choice/);
  assert.match(guidance, /before invoking it/);
});


test('resident record guidance teaches evidence-based tool-history learning only when available', () => {
  const guidance = buildHouseRecordRetrievalGuidance([
    'house_list_tool_history', 'house_read_tool_call', 'house_record_tool_learning',
    'house_search_memories',
  ]);
  assert.match(guidance, /house_list_tool_history/);
  assert.match(guidance, /house_read_tool_call/);
  assert.match(guidance, /succeeded means the executor returned success, not that the call was useful/);
  assert.match(guidance, /house_record_tool_learning/);
  assert.match(guidance, /resident assessment is interpretation, not independent proof/);
  assert.match(guidance, /matching tool_strategy lessons/);
  assert.doesNotMatch(buildHouseRecordRetrievalGuidance([]), /tool-call journal/);
});


test('tool history guidance never promises a disabled companion capability', () => {
  const listOnly = buildHouseRecordRetrievalGuidance(['house_list_tool_history']);
  assert.match(listOnly, /Use house_list_tool_history/);
  assert.match(listOnly, /does not include house_read_tool_call/);
  assert.doesNotMatch(listOnly, /then house_read_tool_call/);

  const readerOnly = buildHouseRecordRetrievalGuidance(['house_read_tool_call']);
  assert.match(readerOnly, /already have both its turn_id and call_id/);
  assert.match(readerOnly, /does not include house_list_tool_history/);
  assert.doesNotMatch(readerOnly, /Use house_list_tool_history/);

  const assessorOnly = buildHouseRecordRetrievalGuidance(['house_record_tool_learning']);
  assert.match(assessorOnly, /When house_read_tool_call is available/);
});

test('catalog-mode retrieval guidance uses supplied retrieval tools and discovers only when absent', () => {
  const guidance = buildHouseTurnClosureGuidance([
    'house_search_memories',
    'house_list_memories',
    'house_search_experiences',
  ]);

  assert.match(guidance, /CATALOG-FIRST RETRIEVAL/);
  assert.match(guidance, /If the exact retrieval function definition is present in the current inference request, invoke that supplied function directly/);
  assert.match(guidance, /If it is absent, that is expected catalog-mode behavior, not evidence that retrieval is unavailable/);
  assert.match(guidance, /Do not tell the owner that retrieval is unavailable before that check/);
  assert.match(guidance, /query="house_search_memories"/);
  assert.match(guidance, /query="house_list_memories"/);
  assert.match(guidance, /query="house_search_experiences"/);
  assert.match(guidance, /full definition on the next inference step/);
  assert.match(guidance, /invoke that exact returned function and inspect its result/);
  assert.match(guidance, /invoke house_search_experiences directly when its full function definition is already supplied/);
  assert.match(guidance, /Otherwise, call house_tool_catalog with query="house_search_experiences"/);
  assert.match(guidance, /the catalog call itself is not a search of the records/i);
});

test('catalog-mode retrieval guidance names only memory and experience capabilities enabled for the resident', () => {
  const memoryOnly = buildHouseTurnClosureGuidance(['house_search_memories']);
  assert.match(memoryOnly, /query="house_search_memories"/);
  assert.doesNotMatch(memoryOnly, /query="house_list_memories"/);
  assert.doesNotMatch(memoryOnly, /query="house_search_experiences"/);

  const experienceOnly = buildHouseTurnClosureGuidance(['house_search_experiences']);
  assert.match(experienceOnly, /query="house_search_experiences"/);
  assert.doesNotMatch(experienceOnly, /query="house_search_memories"/);
  assert.doesNotMatch(experienceOnly, /query="house_list_memories"/);

  const none = buildHouseTurnClosureGuidance(['house_save_memory']);
  assert.match(none, /Only after discovery returns no matching enabled function may you say you could not search/);
  assert.doesNotMatch(none, /query="house_search_memories"/);
  assert.doesNotMatch(none, /query="house_search_experiences"/);
});

