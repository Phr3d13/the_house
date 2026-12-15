import test from 'node:test';
import assert from 'node:assert/strict';
import { managedModelMatchRank, searchManagedModelCatalog } from '../src/ui/managed-model-catalog-search.js';

test('identifier matches outrank description-only Qwen mentions regardless of popularity', () => {
  const models = [
    {
      identifier: 'deepseek-r1:32b',
      description: 'DeepSeek R1 distilled from Qwen 2.5',
      family: 'deepseek',
      pulls: 9_000_000,
    },
    { identifier: 'qwen3:4b', family: 'qwen3', pulls: 20_000 },
    { identifier: 'qwen2.5:32b', family: 'qwen2', pulls: 15_000 },
  ];

  assert.deepEqual(
    searchManagedModelCatalog(models, 'qwen').map(model => model.identifier),
    ['qwen3:4b', 'qwen2.5:32b', 'deepseek-r1:32b'],
  );
});

test('namespace and model-name segments receive strong relevance', () => {
  const models = [
    { identifier: 'vendor/other-model:latest', description: 'Uses Qwen tokenizer', pulls: 100_000 },
    { identifier: 'vendor/qwen3-coder:30b', pulls: 1_000 },
    { identifier: 'deepseek-r1:8b-qwen-distill', pulls: 80_000 },
  ];
  assert.deepEqual(
    searchManagedModelCatalog(models, 'qwen').map(model => model.identifier),
    ['vendor/qwen3-coder:30b', 'deepseek-r1:8b-qwen-distill', 'vendor/other-model:latest'],
  );
});

test('family and tag matches outrank description-only matches', () => {
  assert.ok(managedModelMatchRank({ identifier: 'other:latest', family: 'qwen3' }, 'qwen') <
    managedModelMatchRank({ identifier: 'other:latest', description: 'Qwen based' }, 'qwen'));
});

test('popularity breaks ties only within the same relevance level', () => {
  const models = [
    { identifier: 'qwen3:4b', pulls: 10 },
    { identifier: 'qwen2.5:7b', pulls: 100 },
  ];
  assert.deepEqual(
    searchManagedModelCatalog(models, 'qwen').map(model => model.identifier),
    ['qwen2.5:7b', 'qwen3:4b'],
  );
});
