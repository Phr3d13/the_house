import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelSpaceInferenceAdapter } from '../src/model-space/inference-adapter.js';

test('Model Space vision discovery includes only models that declare vision', async () => {
  const registry = {
    findSessionForModel: () => null,
    listAvailableRemoteModels: async () => [
      { provider_id: 'model-space', model_id: 'text-model', capabilities: ['completion', 'tools'] },
      { provider_id: 'model-space', model_id: 'vision-model', capabilities: ['completion', 'vision'] },
      { provider_id: 'model-space', model_id: 'unknown-model', capabilities: [] },
    ],
  };
  const adapter = new ModelSpaceInferenceAdapter({ registry });
  assert.deepEqual(
    (await adapter.listModelsWithCapabilities()).map(model => model.model_id),
    ['vision-model'],
  );
});
