import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OllamaDbCatalog, normalizeOllamaDbModel } from '../src/providers/ollamadb-catalog.js';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

test('OllamaDB family/tag records normalize to pullable Ollama identifiers', () => {
  const model = normalizeOllamaDbModel({
    name: 'qwen3',
    family: 'qwen3',
    tag: '8b',
    params: 8_000_000_000,
    size: 5_200_000_000,
    context_length: 32768,
    quantization: 'Q4_K_M',
    capability: ['tools', 'thinking'],
    description: 'A tool-capable model',
  });
  assert.equal(model.identifier, 'qwen3:8b');
  assert.equal(model.family, 'qwen3');
  assert.equal(model.tag, '8b');
  assert.equal(model.params, 8_000_000_000);
  assert.deepEqual(model.capability, ['tools', 'thinking']);
  assert.equal(normalizeOllamaDbModel({ family: '../escape', tag: 'latest' }), null);
});

test('OllamaDB catalog uses Bearer auth, reads list response data, searches tags, and persists cache', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-ollamadb-catalog-'));
  const cachePath = join(directory, 'catalog.json');
  const requests = [];
  const catalog = new OllamaDbCatalog({
    apiKeyProvider: () => 'odb_test_key',
    cachePath,
    requestIntervalMs: 0,
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      requests.push({
        path: parsed.pathname,
        search: parsed.searchParams.get('search'),
        authorization: options.headers?.Authorization,
      });
      if (parsed.pathname.endsWith('/meta')) {
        return jsonResponse({ last_updated: '2026-12-14T00:00:00Z' });
      }
      if (parsed.pathname.endsWith('/models') && parsed.searchParams.has('search')) {
        return jsonResponse({
          data: [{
            family: 'qwen3',
            tag: '4b',
            params: 4_000_000_000,
            size: 2_500_000_000,
            context_length: 32768,
            quantization: 'Q4_K_M',
            capability: ['tools', 'thinking'],
          }],
          total_count: 1,
          limit: 40,
          skip: 0,
        });
      }
      if (parsed.pathname.endsWith('/models') && parsed.searchParams.get('sort_by') === 'last_updated') {
        return jsonResponse({
          data: [{ family: 'qwen3.5', tag: '2b', params: 2_000_000_000, capability: ['tools'] }],
          total_count: 1,
          limit: 100,
          skip: 0,
        });
      }
      if (parsed.pathname.endsWith('/models')) {
        return jsonResponse({
          data: [{ family: 'llama3.2', tag: '3b', params: 3_000_000_000, capability: ['tools'] }],
          total_count: 1,
          limit: 100,
          skip: 0,
        });
      }
      throw new Error('Unexpected OllamaDB request: ' + parsed.href);
    },
  });
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  await catalog.initialize();
  await catalog.refresh({ force: true });
  const popular = catalog.getCatalog({ refresh: false });
  assert.equal(popular.popular_models[0].identifier, 'llama3.2:3b');
  assert.equal(popular.recent_models[0].identifier, 'qwen3.5:2b');
  assert.equal(popular.status.recent_model_count, 1);

  const result = await catalog.search('qwen3');
  assert.equal(result.source, 'cache+ollamadb');
  assert.equal(result.models[0].identifier, 'qwen3:4b');
  assert.deepEqual(result.models[0].capability, ['tools', 'thinking']);
  const searchRequestCount = () => requests.filter(request =>
    request.path.endsWith('/models') && request.search === 'qwen3').length;
  assert.equal(searchRequestCount(), 1);
  assert.ok(requests.some(request => request.path.endsWith('/models') &&
    request.search === 'qwen3' && request.authorization === 'Bearer odb_test_key'));
  assert.ok(requests.some(request => request.path.endsWith('/meta') && request.authorization === undefined));

  const cachedSearch = await catalog.search('qwen3');
  assert.equal(cachedSearch.source, 'cache');
  assert.equal(searchRequestCount(), 1);
  await catalog.refresh({ force: true });
  await catalog.search('qwen3');
  assert.equal(searchRequestCount(), 2, 'successful catalog refresh invalidates older tag-search cache');

  const saved = JSON.parse(await readFile(cachePath, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.popular_models[0].family, 'llama3.2');
  assert.equal(saved.recent_models[0].family, 'qwen3.5');
  assert.equal(saved.searches.qwen3.models[0].tag, '4b');
  assert.equal(saved.searches.qwen3.catalog_revision, saved.catalog_revision);
});

test('OllamaDB search ranks direct family matches before distillations before applying its result limit', async () => {
  const distills = Array.from({ length: 25 }, (_, index) => ({
    family: 'deepseek-r1',
    tag: `8b-qwen-distill-${index}`,
    params: 8_000_000_000,
    pulls: 1_000_000 - index,
    description: 'DeepSeek distill based on Qwen',
  }));
  const catalog = new OllamaDbCatalog({
    apiKeyProvider: () => 'odb_test_key',
    requestIntervalMs: 0,
    fetchImpl: async url => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, '/api/v1/models');
      assert.equal(parsed.searchParams.get('search'), 'qwen');
      return jsonResponse({
        data: [
          ...distills,
          { family: 'qwen3', tag: '4b', params: 4_000_000_000, pulls: 1 },
        ],
        total_count: 26,
        limit: 40,
        skip: 0,
      });
    },
  });

  const result = await catalog.search('qwen');
  assert.equal(result.models.length, 25);
  assert.equal(result.models[0].identifier, 'qwen3:4b');
  assert.ok(result.models.slice(1).every(model => model.family === 'deepseek-r1'));
});

test('OllamaDB cache remains available without a configured key or network', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-ollamadb-offline-'));
  const cachePath = join(directory, 'catalog.json');
  const initial = {
    version: 1,
    popular_models: [{ family: 'qwen3', tag: '4b', params: 4_000_000_000 }],
    searches: {},
    catalog_updated_at: null,
    last_refreshed_at: '2026-12-14T10:00:00.000Z',
    last_checked_at: null,
  };
  await import('node:fs/promises').then(({ writeFile }) =>
    writeFile(cachePath, JSON.stringify(initial), { mode: 0o600 }));
  let fetchCalls = 0;
  const catalog = new OllamaDbCatalog({
    apiKeyProvider: () => '',
    cachePath,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('offline'); },
  });
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  await catalog.initialize();
  const result = await catalog.search('qwen');
  assert.equal(result.models[0].identifier, 'qwen3:4b');
  assert.equal(result.source, 'cache');
  assert.equal(result.status.configured, false);
  assert.equal(fetchCalls, 0);
});

test('OllamaDB catalog routes are owner authenticated and never expose credentials', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-ollamadb-routes-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForCatalogTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  const calls = [];
  server.ollamaDbCatalog = {
    getCatalog: options => {
      calls.push({ method: 'catalog', options });
      return { provider: 'ollamadb', popular_models: [], status: { configured: true } };
    },
    refresh: async options => {
      calls.push({ method: 'refresh', options });
      return { provider: 'ollamadb', popular_models: [], status: { configured: true } };
    },
    search: async query => {
      calls.push({ method: 'search', query });
      return { search: query, models: [{ identifier: 'qwen3:4b' }], source: 'cache+ollamadb' };
    },
  };
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    server.runtime = null;
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const unauthorized = await fetch(baseUrl + '/api/v1/inference/managed/catalog/search?q=qwen3');
  assert.equal(unauthorized.status, 401);

  const headers = { 'X-API-Key': TEST_OWNER_API_KEY };
  const search = await fetch(baseUrl + '/api/v1/inference/managed/catalog/search?q=qwen3', { headers });
  assert.equal(search.status, 200);
  assert.deepEqual((await search.json()).data.models, [{ identifier: 'qwen3:4b' }]);

  const refreshed = await fetch(baseUrl + '/api/v1/inference/managed/catalog?refresh=true', { headers });
  assert.equal(refreshed.status, 200);
  assert.ok(calls.some(call => call.method === 'search' && call.query === 'qwen3'));
  assert.ok(calls.some(call => call.method === 'refresh' && call.options.force === true));
});
