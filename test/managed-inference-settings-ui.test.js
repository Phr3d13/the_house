import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('House Settings exposes managed daemon tuning and explains restart behavior', () => {
  for (const id of [
    'inferenceContextLength',
    'inferenceFlashAttention',
    'inferenceKvCacheType',
    'inferenceParallelRequests',
    'inferenceModelStoreDirectory',
  ]) assert.ok(html.includes(`id="${id}"`), `missing settings control ${id}`);
  assert.match(html, /Managed inference daemon/);
  assert.match(html, /restart House to apply them/);
  assert.match(html, /external Ollama service/);
});

test('House Settings loads, validates, and submits managed inference settings', () => {
  assert.match(client, /result\.data\.inference_context_length/);
  assert.match(client, /result\.data\.inference_flash_attention/);
  assert.match(client, /result\.data\.inference_kv_cache_type/);
  assert.match(client, /result\.data\.inference_num_parallel_requests/);
  assert.match(client, /inference_context_length: contextLength/);
  assert.match(client, /inference_flash_attention: inferenceFlashAttentionCheckbox\.checked/);
  assert.match(client, /inference_kv_cache_type: inferenceKvCacheTypeSelect\.value/);
  assert.match(client, /inference_num_parallel_requests: parallelRequests/);
  assert.match(client, /inference_model_store_directory/);
  assert.match(client, /managed inference tuning will take effect after you restart House/);
});
