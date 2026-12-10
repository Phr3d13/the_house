import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnosticTools } from '../src/tool/diagnostics.js';

test('model inventory includes Ollama-declared capabilities and context metadata', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    requests.push({ path: parsed.pathname, method: options.method || 'GET', body: options.body });
    if (parsed.pathname === '/api/tags') {
      return Response.json({ models: [{
        name: 'vision-model:latest', size: 1234,
        details: { family: 'qwen', parameter_size: '4B', quantization_level: 'Q4_K_M' },
      }] });
    }
    if (parsed.pathname === '/api/ps') return Response.json({ models: [] });
    if (parsed.pathname === '/api/show') {
      return Response.json({
        capabilities: ['completion', 'tools', 'vision', 'thinking'],
        details: { family: 'qwen' },
        model_info: {
          'qwen.context_length': 32768,
          'qwen.parameter_count': 4000000000,
          'qwen.architecture': 'qwen2',
        },
      });
    }
    throw new Error(`Unexpected Ollama endpoint: ${parsed.pathname}`);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const diagnostics = createDiagnosticTools({ ollamaBaseUrl: 'http://127.0.0.1:11434' });
  const result = await diagnostics.modelInventory();

  assert.equal(result.available, true);
  assert.equal(result.installed_models.length, 1);
  const model = result.installed_models[0];
  assert.deepEqual(model.capability_profile, {
    available: true,
    source: 'ollama_api_show',
    confidence: 'provider_declared',
    declared_capabilities: ['completion', 'tools', 'vision', 'thinking'],
    native: {
      text_generation: true,
      tool_calling: true,
      vision: true,
      thinking: true,
      embeddings: false,
    },
    context_length_tokens: 32768,
    parameter_count: 4000000000,
    architecture: 'qwen2',\n    family: 'qwen',
  });
  assert.ok(requests.some(request => request.path === '/api/show' && request.method === 'POST'));
});

test('model inventory keeps working when Ollama cannot show one model', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/tags') {
      return Response.json({ models: [{ name: 'unavailable-model', size: 10, details: {} }] });
    }
    if (parsed.pathname === '/api/ps') return Response.json({ models: [] });
    if (parsed.pathname === '/api/show' && options.method === 'POST') {
      return new Response('not found', { status: 404 });
    }
    throw new Error(`Unexpected Ollama endpoint: ${parsed.pathname}`);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await createDiagnosticTools({
    ollamaBaseUrl: 'http://127.0.0.1:11434',
  }).modelInventory();

  assert.equal(result.available, true);
  assert.deepEqual(result.installed_models[0].capability_profile, {
    available: false,
    source: 'ollama_api_show',
    reason: 'http_404',
  });
});
