import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

test('admin navigation exposes a House Ollama model manager modal', () => {
  for (const id of [
    'modelManagerBtn',
    'managedModelManagerModal',
    'managedModelManagerStatus',
    'managedModelPullForm',
    'managedModelName',
    'managedModelPullBtn',
    'managedModelPullCancelBtn',
    'managedModelPullProgress',
    'managedModelPullProgressBar',
    'refreshManagedModelsBtn',
    'managedModelList',
  ]) assert.ok(html.includes(`id="${id}"`), `missing model manager UI control ${id}`);
  assert.match(html, /House Ollama Model Manager/);
  assert.match(html, /does not access or modify a separate system Ollama installation/);
});

test('model manager streams download progress, supports cancellation, and refreshes inventory', () => {
  assert.match(client, /async function refreshManagedModels/);
  assert.match(client, /async function pullManagedModel/);
  assert.match(client, /AbortController/);
  assert.match(client, /response\.body\?\.getReader/);
  assert.match(client, /item\.completed\) \/ Number\(item\.total/);
  assert.match(client, /reader\.cancel\(\)/);
  assert.match(client, /inference\/managed\/models\/pull/);
  assert.match(client, /inference\/managed\/models\/delete/);
  assert.match(client, /modelManagerBtn/);
});

test('model deletion is limited to managed Ollama and protects dependent models', () => {
  assert.match(server, /runtime\?\.inferenceMode !== 'managed'/);
  assert.match(server, /Currently loaded in the inference daemon/);
  assert.match(server, /Configured as the default model for new residents/);
  assert.match(server, /Assigned to: /);
  assert.match(server, /if \(!selected\.removable\)/);
  assert.match(server, /Removal is blocked until that inventory is available/);
  assert.match(server, /this\.managedInferenceFetch\(endpoint\.baseUrl \+ '\/api\/delete'/);
});
