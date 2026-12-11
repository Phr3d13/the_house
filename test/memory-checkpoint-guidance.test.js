import test from 'node:test';
import assert from 'node:assert/strict';
import { HOUSE_MEMORY_CHECKPOINT_GUIDANCE } from '../src/runtime/house-text-runtime.js';

test('resident turn guidance includes an explicit, selective memory checkpoint', () => {
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /MEMORY CHECKPOINT/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /search your existing memories/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /house_save_memory/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /source_experience_ids/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /If nothing merits retention, skip the save/);
  assert.match(HOUSE_MEMORY_CHECKPOINT_GUIDANCE, /Do not claim something was remembered unless the save tool confirms it/);
});
