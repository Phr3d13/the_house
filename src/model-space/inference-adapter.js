import { INFERENCE_ADAPTER_CONTRACT_VERSION } from '../inference/contract.js';

export class ModelSpaceInferenceAdapter {
  constructor({ registry } = {}) {
    if (!registry || typeof registry.findSessionForModel !== 'function' ||
        typeof registry.listAvailableRemoteModels !== 'function') {
      throw new TypeError('ModelSpaceInferenceAdapter requires a Model Space registry');
    }
    this.providerId = 'model-space';
    this.contractVersion = INFERENCE_ADAPTER_CONTRACT_VERSION;
    this.registry = registry;
  }

  async listModels() {
    return this.registry.listAvailableRemoteModels();
  }

  async listModelsWithCapabilities() {
    return (await this.listModels()).filter(model =>
      Array.isArray(model.capabilities) && model.capabilities.includes('vision')
    );
  }

  async startInference(request, { onLifecycle } = {}) {
    if (request.model.provider_id !== this.providerId) {
      throw new TypeError('Model Space adapter received a request for another provider');
    }
    const session = this.registry.findSessionForModel(request.model.model_id);
    if (!session) {
      const error = new Error('No connected House Worker is currently available for model ' + request.model.model_id);
      error.code = 'MODEL_SPACE_WORKER_UNAVAILABLE';
      throw error;
    }
    return session.submitInference(request, { onLifecycle });
  }

  async retainModel() {
    return { retained: false, reason: 'remote_residency_unsupported' };
  }

  async close() {
    return false;
  }
}
