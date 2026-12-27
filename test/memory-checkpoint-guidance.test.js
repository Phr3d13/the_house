import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOUSE_MEMORY_CHECKPOINT_GUIDANCE,
  buildHouseRecordRetrievalGuidance,
  buildHouseTurnClosureGuidance,
} from '../src/runtime/house-text-runtime.js';

test('memory checkpoints retain only grounded, useful takeaways', () => {
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /MEMORY CHECKPOINT/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /house_save_memory/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /search existing memories/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /source_experience_ids/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /If nothing merits retention, skip the save/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /Do not claim something was remembered unless the save tool confirms it/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /exact full id/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /house_update_memory/);
});

test('memory update guidance preserves the exact resident-scoped identifier workflow', () => {
  const guidance = buildHouseTurnClosureGuidance([
    'house_search_memories', 'house_list_memories', 'house_save_memory', 'house_update_memory',
  ]);
  assert.match(guidance, /exact full id from house_search_memories or house_list_memories/);
  assert.match(guidance, /data\\.id/);
  assert.match(guidance, /do not guess, shorten, or reuse an id from another resident/);
  assert.match(guidance, /keeps the same id and creates a new revision/);
});

test('record retrieval guidance uses the authoritative source for each kind of history', () => {
  const guidance = buildHouseRecordRetrievalGuidance([
    'house_manage_interrupted_work',
    'house_list_work_runs',
    'house_list_recovery_operations',
    'house_search_memories',
    'house_list_memories',
    'house_search_experiences',
    'house_search_documents',
    'house_list_tool_history',
    'house_read_tool_call',
    'house_record_tool_learning',
  ]);

  assert.match(guidance, /authoritative read-only view of actionable interrupted work/);
  assert.match(guidance, /house_list_work_runs/);
  assert.match(guidance, /house_list_recovery_operations only for unresolved capability-call and inference-provider outcomes/);
  assert.match(guidance, /Do not describe yourself as stateless/);
  assert.match(guidance, /use house_search_memories/);
  assert.match(guidance, /house_list_memories/);
  assert.match(guidance, /house_search_experiences for actual prior conversations/);
  assert.match(guidance, /An empty document result says nothing about saved memories/);
  assert.match(guidance, /succeeded means the executor returned success, not that the call was useful/);
  assert.match(guidance, /resident assessment is interpretation, not independent proof/);
  assert.match(guidance, /matching tool_strategy lessons/);
});

test('catalog-mode closure guidance preserves retrieval, memory, and completion boundaries', () => {
  const guidance = buildHouseTurnClosureGuidance([
    'house_search_memories',
    'house_list_memories',
    'house_search_experiences',
    'house_save_memory',
    'house_rest',
  ]);

  assert.match(guidance, /CATALOG-FIRST RETRIEVAL/);
  assert.match(guidance, /If the exact retrieval function definition is present in the current inference request, invoke that supplied function directly/);
  assert.match(guidance, /Otherwise, call house_tool_catalog/);
  assert.match(guidance, /the catalog call itself is not a search of the records/i);
  assert.match(guidance, /memories are deliberate durable takeaways; experiences record what happened/);
  assert.match(guidance, /source_experience_ids/);
  assert.match(guidance, /A tool announcement or catalog match is not execution/);
  assert.match(guidance, /Distinguish completion of the current request or work slice/);
  assert.match(guidance, /unfinished larger objective complete/);
  assert.match(guidance, /house_rest is a terminal lifecycle choice/);
  assert.match(guidance, /before invoking it/);
});

test('retrieval guidance never promises companion capabilities the resident does not have', () => {
  const cases = [
    {
      tools: ['house_search_documents'],
      present: ['house_search_documents to search for documents'],
      absent: ['Do not describe yourself as stateless', 'house_search_memories'],
    },
    {
      tools: ['house_list_memories'],
      present: ['Use house_list_memories'],
      absent: ['use house_search_memories'],
    },
    {
      tools: ['house_list_tool_history'],
      present: ['Use house_list_tool_history', 'does not include house_read_tool_call'],
      absent: ['then house_read_tool_call'],
    },
    {
      tools: ['house_read_tool_call'],
      present: ['already have both its turn_id and call_id', 'does not include house_list_tool_history'],
      absent: ['Use house_list_tool_history'],
    },
    {
      tools: ['house_record_tool_learning'],
      present: ['When house_read_tool_call is available'],
      absent: [],
    },
    {
      tools: [],
      present: [],
      absent: ['house_search_memories', 'house_search_experiences', 'tool-call journal'],
    },
  ];

  for (const { tools, present, absent } of cases) {
    const guidance = buildHouseRecordRetrievalGuidance(tools);
    for (const phrase of present) assert.ok(guidance.includes(phrase), 'missing guidance: ' + phrase);
    for (const phrase of absent) assert.ok(!guidance.includes(phrase), 'unexpected guidance: ' + phrase);
  }

  const closure = buildHouseTurnClosureGuidance([]);
  assert.match(closure, /Only after discovery returns no matching enabled function may you say you could not search/);
  assert.match(closure, /no memory-save capability is enabled/);
  assert.doesNotMatch(closure, /Use house_save_memory only when something merits retention/);
  assert.doesNotMatch(closure, /Before saving, search existing memories/);

  const memoryOnly = buildHouseTurnClosureGuidance(['house_search_memories']);
  assert.match(memoryOnly, /query="house_search_memories"/);
  assert.doesNotMatch(memoryOnly, /query="house_search_experiences"/);
  assert.doesNotMatch(memoryOnly, /query="house_list_memories"/);

  const experienceOnly = buildHouseTurnClosureGuidance(['house_search_experiences']);
  assert.match(experienceOnly, /query="house_search_experiences"/);
  assert.doesNotMatch(experienceOnly, /query="house_search_memories"/);

  const saveOnly = buildHouseTurnClosureGuidance(['house_save_memory']);
  assert.doesNotMatch(saveOnly, /query="house_search_memories"/);
  assert.doesNotMatch(saveOnly, /query="house_search_experiences"/);
  assert.equal(buildHouseRecordRetrievalGuidance([]), '');
});
