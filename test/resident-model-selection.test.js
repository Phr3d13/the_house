import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveResidentModelSelection } from '../src/inference/resident-model-selection.js';

test('resident state configuration is the canonical model assignment', () => {
  assert.equal(resolveResidentModelSelection({
    state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
    model: 'ollama/qwen3:4b',
    model_config: { model: 'ollama/gemma3:4b' },
  }, 'ollama/qwen3:0.6b'), 'ollama/qwen3-coder-next:latest');
});

test('legacy resident model fields are resolved consistently before runtime fallback', () => {
  assert.equal(resolveResidentModelSelection({ model: 'ollama/qwen3:4b' }, 'ollama/qwen3:0.6b'), 'ollama/qwen3:4b');
  assert.equal(resolveResidentModelSelection({
    model_config: { model: { provider_id: 'ollama', model_id: 'gemma3:4b' } },
  }, 'ollama/qwen3:0.6b'), 'ollama/gemma3:4b');
  assert.equal(resolveResidentModelSelection({}, 'ollama/qwen3:0.6b'), 'ollama/qwen3:0.6b');
});

test('invalid resident model values do not override the runtime fallback', () => {
  assert.equal(resolveResidentModelSelection({
    state: { configuration: { model: { provider_id: 'ollama' } } },
    model: '',
  }, 'ollama/qwen3:0.6b'), 'ollama/qwen3:0.6b');
});
