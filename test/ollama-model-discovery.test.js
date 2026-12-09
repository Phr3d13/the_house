import test from 'node:test';
import assert from 'node:assert/strict';
import { OllamaModelDiscovery } from '../src/providers/ollama-model-discovery.js';

function response(body, ok = true, status = 200) {
  return { ok, status, async json() { return body; } };
}

test('discovers installed model metadata and separates advertised from allocated context', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/tags')) return response({ models: [
      { name: 'qwen3:0.6b', digest: 'abc', size: 123, details: { family: 'qwen3' } },
    ] });
    if (url.endsWith('/api/ps')) return response({ models: [
      { name: 'qwen3:0.6b', context_length: 8192, size_vram: 123456789, expires_at: '2026-12-09T12:00:00Z' },
    ] });
    if (url.endsWith('/api/show')) return response({
      details: { family: 'qwen3', parameter_size: '0.8B', quantization_level: 'Q4_K_M' },
      capabilities: ['completion', 'tools', 'thinking'],
      thinking: { values: [false, true], default: false },
      model_info: {
        'qwen3.context_length': 40960,
        'general.basename': 'Qwen3',
        'general.finetune': 'Thinking',
        'general.version': '2507',
        'general.license': 'apache-2.0',
      },
    });
    throw new Error(`Unexpected URL: ${url}`);
  };
  const discovery = new OllamaModelDiscovery({ fetchImpl });
  const result = await discovery.discover();
  assert.equal(result.models.length, 1);
  assert.deepEqual(result.models[0].capabilities, ['completion', 'tools', 'thinking']);
  assert.deepEqual(result.models[0].thinking, { values: [false, true], default: false });
  assert.deepEqual(result.models[0].thinking_control, {
    supported: true, values: [false, true], configurable: true,
    can_disable: true, can_enable: true, default: false,
  });
  assert.deepEqual(result.models[0].model_metadata, {
    basename: 'Qwen3',
    finetune: 'Thinking',
    version: '2507',
    license: 'apache-2.0',
  });
  assert.equal(result.models[0].declared_tuning, 'thinking');
  assert.equal(result.models[0].advertised_context_length, 40960);
  assert.equal(result.models[0].allocated_context_length, 8192);
  assert.equal(result.models[0].size_vram, 123456789);
  assert.equal(result.models[0].expires_at, '2026-12-09T12:00:00Z');
  assert.equal(result.models[0].loaded, true);
  assert.equal(result.models[0].architecture, 'qwen3');
  assert.equal(calls.length, 3);
  assert.equal(calls.find(call => call.url.endsWith('/api/show')).options.method, 'POST');
});

test('distinguishes declared Instruct tuning from advertised thinking support and controls', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'qwen3:4b-instruct' }] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    return response({
      details: { family: 'qwen3' },
      capabilities: ['completion', 'tools', 'thinking'],
      thinking: { values: [false, true], default: false },
      model_info: { 'general.finetune': 'Instruct' },
    });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  const model = result.models[0];
  assert.equal(model.declared_tuning, 'instruct');
  assert.equal(model.model_metadata.finetune, 'Instruct');
  assert.deepEqual(model.capabilities, ['completion', 'tools', 'thinking']);
  assert.deepEqual(model.thinking, { values: [false, true], default: false });
  assert.deepEqual(model.thinking_control, {
    supported: true, values: [false, true], configurable: true,
    can_disable: true, can_enable: true, default: false,
  });
});

test('normalizes a default-on thinking mode that can explicitly be disabled', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'qwen3:0.6b' }] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    return response({
      capabilities: ['completion', 'tools', 'thinking'],
      thinking: { values: [false, true], default: true },
      model_info: {},
    });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.deepEqual(result.models[0].thinking_control, {
    supported: true, values: [false, true], configurable: true,
    can_disable: true, can_enable: true, default: true,
  });
  assert.equal(result.models[0].declared_tuning, null);
});

test('does not claim thinking can be disabled when Ollama exposes only the enabled value', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'qwen3:thinking-only' }] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    return response({
      capabilities: ['completion', 'thinking'],
      thinking: { values: [true], default: true },
      model_info: { 'general.finetune': 'Thinking' },
    });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.deepEqual(result.models[0].thinking_control, {
    supported: true, values: [true], configurable: false,
    can_disable: false, can_enable: true, default: true,
  });
});

test('does not infer a declared tuning profile from the model name', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'qwen3:4b-thinking' }] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    return response({ capabilities: ['completion', 'thinking'], model_info: {} });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.equal(result.models[0].declared_tuning, null);
  assert.deepEqual(result.models[0].thinking_control, {
    supported: true, values: null, configurable: null,
    can_disable: null, can_enable: null, default: null,
  });
  assert.equal(result.models[0].model_metadata.finetune, null);
});

test('preserves unknown declared finetune labels without misclassifying them', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'custom:model' }] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    return response({ model_info: { 'general.finetune': 'Chat' } });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.equal(result.models[0].model_metadata.finetune, 'Chat');
  assert.equal(result.models[0].declared_tuning, null);
});

test('retains installed models when individual metadata inspection fails', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'broken:model' }] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    return response({ error: 'not found' }, false, 404);
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].name, 'broken:model');
  assert.equal(result.models[0].advertised_context_length, null);
  assert.deepEqual(result.models[0].model_metadata, {
    basename: null, finetune: null, version: null, license: null,
  });
  assert.equal(result.models[0].declared_tuning, null);
  assert.equal(result.models[0].thinking_control, null);
  assert.match(result.models[0].inspection_error, /HTTP 404/);
});

test('fails discovery when installed-model inventory is unavailable', async () => {
  const fetchImpl = async () => response({}, false, 503);
  const discovery = new OllamaModelDiscovery({ fetchImpl });
  await assert.rejects(discovery.discover(), /HTTP 503/);
});

test('preserves an allocated context value from the running-model API', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'extended:model' }] });
    if (url.endsWith('/api/ps')) return response({ models: [{ name: 'extended:model', context_length: 12288 }] });
    return response({ capabilities: ['completion'], model_info: {} });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.equal(result.models[0].allocated_context_length, 12288);
});

test('does not treat null, zero, or invalid running context values as allocations', async () => {
  for (const context_length of [null, 0, 'not-a-number']) {
    const fetchImpl = async url => {
      if (url.endsWith('/api/tags')) return response({ models: [{ name: 'edge:model' }] });
      if (url.endsWith('/api/ps')) return response({ models: [{ name: 'edge:model', context_length }] });
      return response({ capabilities: ['completion'], model_info: {} });
    };
    const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
    assert.equal(result.models[0].allocated_context_length, null);
  }
});

test('reports a running-model inventory error without discarding installed models', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'offline:model' }] });
    if (url.endsWith('/api/ps')) return response({}, false, 503);
    return response({ capabilities: ['completion'], model_info: {} });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].loaded, false);
  assert.match(result.running_models_error, /HTTP 503/);
});

test('rejects malformed installed-model inventory instead of reporting an empty library', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: 'not-an-array' });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    throw new Error('Unexpected metadata request');
  };
  await assert.rejects(
    new OllamaModelDiscovery({ fetchImpl }).discover(),
    /invalid models list/,
  );
});

test('reports malformed running-model inventory while preserving installed models', async () => {
  const fetchImpl = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'present:model' }] });
    if (url.endsWith('/api/ps')) return response({ models: null });
    return response({ capabilities: ['completion'], model_info: {} });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl }).discover();
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].loaded, false);
  assert.match(result.running_models_error, /invalid models list/);
});

test('rejects malformed installed model entries and tolerates malformed running entries', async () => {
  const invalidTagsFetch = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [null] });
    if (url.endsWith('/api/ps')) return response({ models: [] });
    throw new Error('Unexpected metadata request');
  };
  await assert.rejects(
    new OllamaModelDiscovery({ fetchImpl: invalidTagsFetch }).discover(),
    /invalid models list/,
  );

  const invalidPsFetch = async url => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'valid:model' }] });
    if (url.endsWith('/api/ps')) return response({ models: [null] });
    return response({ capabilities: ['completion'], model_info: {} });
  };
  const result = await new OllamaModelDiscovery({ fetchImpl: invalidPsFetch }).discover();
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].loaded, false);
  assert.match(result.running_models_error, /invalid models list/);
});
