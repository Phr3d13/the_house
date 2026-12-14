import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveResidentModelSelection, resolveResidentModelSelectionDetails } from '../src/inference/resident-model-selection.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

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

test('invalid resident model values do not mask valid legacy assignments or runtime fallback', () => {
  assert.equal(resolveResidentModelSelection({
    state: { configuration: { model: { provider_id: 'ollama' } } },
    model: 'ollama/qwen3:4b',
  }, 'ollama/qwen3:0.6b'), 'ollama/qwen3:4b');
  assert.equal(resolveResidentModelSelection({
    state: { configuration: { model: '   ' } },
    model: '',
  }, 'ollama/qwen3:0.6b'), 'ollama/qwen3:0.6b');
});

test('invalid provider identifiers do not override a valid fallback model', () => {
  assert.equal(resolveResidentModelSelection({
    state: { configuration: { model: 'https://example.invalid/model' } },
  }, 'ollama/qwen3:4b'), 'ollama/qwen3:4b');
  assert.equal(resolveResidentModelSelection({
    state: { configuration: { model: 'ollama/qwen3:4b\u0000bad' } },
  }, 'ollama/qwen3:0.6b'), 'ollama/qwen3:0.6b');
});

test('resident model handoff uses the canonical model assignment resolver', async () => {
  const resident = {
    id: 'resident-handoff',
    name: 'Handoff Resident',
    status: 'active',
    model: 'ollama/gemma3:4b',
    state: { configuration: {} },
  };
  const calls = [];
  const storage = {
    getResident: id => id === resident.id ? resident : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === resident.id && capability === 'house_request_model_handoff',
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({ storage });
  executor.residencyBroker = {
    async prepareResidentModelHandoff(request) {
      calls.push(request);
      return {
        switched: true,
        selected_model: { provider_id: 'ollama', model_id: 'qwen3:4b' },
        selected_capabilities: ['completion', 'tools'],
        lease: null,
      };
    },
  };
  const result = await executor.executeResidentCapability(
    resident.id,
    'house_request_model_handoff',
    { required_capabilities: ['completion'], excluded_capabilities: ['vision'], reason: 'Verify non-vision model routing' },
    createResidentPrincipal(resident.id),
    null,
    { house_native_runtime: true },
  );
  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fromModel, 'ollama/gemma3:4b');
  assert.deepEqual(calls[0].excludedCapabilities, ['vision']);
});


test('rejected model handoff requests are recorded as not executed, not uncertain', async () => {
  const resident = {
    id: 'resident-handoff-rejected',
    name: 'Handoff Resident',
    status: 'active',
    model: 'ollama/qwen3-coder-next:latest',
    state: { configuration: {} },
  };
  const storage = {
    getResident: id => id === resident.id ? resident : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === resident.id && capability === 'house_request_model_handoff',
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({ storage });
  executor.residencyBroker = {
    async prepareResidentModelHandoff() {
      throw new Error('No different installed model declares all requested capabilities.');
    },
  };
  const principal = createResidentPrincipal(resident.id);

  const conflicting = await executor.executeResidentCapability(
    resident.id,
    'house_request_model_handoff',
    { model: 'ollama/gemma3:4b', required_capabilities: ['completion'] },
    principal,
    null,
    { house_native_runtime: true },
  );
  assert.equal(conflicting.success, false);
  assert.equal(conflicting.not_executed, true);
  assert.match(conflicting.error, /Specify a target model or required_capabilities/);

  const rejected = await executor.executeResidentCapability(
    resident.id,
    'house_request_model_handoff',
    { required_capabilities: ['text-generation'] },
    principal,
    null,
    { house_native_runtime: true },
  );
  assert.equal(rejected.success, false);
  assert.equal(rejected.not_executed, true);
  assert.match(rejected.error, /No different installed model/);
});

test('resident model selection reports the authoritative source without weakening validation', () => {
  assert.deepEqual(resolveResidentModelSelectionDetails({
    state: { configuration: { model: 'ollama/qwen3-coder-next:latest' } },
    model: 'ollama/qwen3:4b',
  }, 'ollama/qwen3:0.6b'), {
    model: 'ollama/qwen3-coder-next:latest',
    source: 'state.configuration.model',
  });
  assert.deepEqual(resolveResidentModelSelectionDetails({}, 'ollama/qwen3:0.6b'), {
    model: 'ollama/qwen3:0.6b',
    source: 'house_default',
  });
  assert.equal(resolveResidentModelSelectionDetails({
    state: { configuration: { model: 'ollama/qwen3:4b' + String.fromCharCode(0) + 'bad' } },
  }, 'ollama/qwen3:0.6b').source, 'house_default');
});
