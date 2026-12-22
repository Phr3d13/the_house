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
    'managedModelSuggestions',
    'managedModelCatalogStatus',
    'managedModelSelectionDetails',
    'refreshManagedCatalogBtn',
    'refreshManagedModelsBtn',
    'managedModelList',
  ]) assert.ok(html.includes(`id="${id}"`), `missing model manager UI control ${id}`);
  assert.match(html, /House Ollama Model Manager/);
  assert.match(html, /does not access or modify a separate system Ollama installation/);
});

test('model manager observes House-owned pull jobs without tying them to the modal lifetime', () => {
  assert.match(client, /async function refreshManagedModels/);
  assert.match(client, /async function pullManagedModel/);
  assert.match(client, /refreshManagedModelPullStatus/);
  assert.match(client, /scheduleManagedModelPullPoll/);
  assert.match(client, /inference\/managed\/models\/pull/);
  assert.match(client, /managedModelPullJob/);
  assert.match(client, /encodeURIComponent\(job\.id\)\}\/cancel/);
  assert.match(client, /Closing this window or refreshing the page will not stop the download/);
  const closeHandler = client.match(/function closeManagedModelManager\(\) \{([\s\S]*?)\n\}/);
  assert.ok(closeHandler, 'missing Model Manager close handler');
  assert.doesNotMatch(closeHandler[1], /managedModelPull.*abort|abort.*managedModelPull/);
  assert.match(client, /modelManagerBtn/);
  assert.match(server, /managedModelPullManager\.stopAll/);
  assert.match(server, /managedPullJobMatch/);
});

test('model recommendations can deep-link to the exact model tag in Model Manager', () => {
  assert.match(client, /modelPrefillParams\.get\(\"model\"\)/);
  assert.match(client, /requestedModelPrefill/);
  assert.match(client, /window\.history\.replaceState/);
});

test('model suggestions rank identifier and family matches ahead of descriptive mentions', () => {
  assert.match(client, /rankManagedModelSuggestions/);
  assert.match(client, /filterManagedCatalogLocally\(query\)/);
  assert.match(client, /model-catalog-search/);
  assert.match(server, /pathname === '\/src\/model-catalog-search\.js'/);
  assert.match(server, /model-catalog-search\.js/);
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

test('model manager suggests cached catalog matches while typing and enriches them from OllamaDB', () => {
  assert.match(html, /aria-autocomplete="list"/);
  assert.match(html, /role="listbox"/);
  assert.match(client, /filterManagedCatalogLocally\(query\)/);
  assert.match(client, /setTimeout\(\(\) =>/);
  assert.match(client, /inference\/managed\/catalog\/search\?q=/);
  assert.match(client, /refreshManagedCatalog\(true\)/);
  assert.match(client, /mergeManagedCatalogModels\(data\.recent_models\)/);
  assert.match(client, /selectManagedCatalogModel/);
  assert.match(client, /managedModelMetadataLine/);
  assert.match(client, /managedModelSearchController\?\.abort\(\)/);
});


test('model manager reports when the last Ollama progress event arrived', () => {
  assert.match(client, /job\.last_progress_at/);
  assert.match(client, /last update/);
});


test('model manager renders retained pull attempts with same-tag retry actions', () => {
  assert.match(html, /id="managedModelPullHistory"/);
  assert.match(html, /id="managedModelPullHistoryList"/);
  assert.match(client, /managedModelPullJobs = Array\.isArray\(status\.jobs\)/);
  assert.match(client, /\["failed", "cancelled", "interrupted"\]\.includes\(job\.status\)/);
  assert.match(client, /void startManagedModelPull\(latest\.model\)/);
  assert.match(client, /slice\(0, 10\)/);
});
