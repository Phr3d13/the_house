/**
 * House-owned Ollama model discovery.
 *
 * Reads model metadata without loading models. Advertised model limits and
 * currently allocated runtime context are deliberately reported separately.
 * Model identity/tuning fields are provider declarations, not proof of
 * runtime compatibility or demonstrated behavior.
 */

function modelInfoString(modelInfo, key) {
  const value = modelInfo?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function declaredTuning(finetune) {
  if (typeof finetune !== 'string') return null;
  const normalized = finetune.trim().toLowerCase();
  if (normalized === 'thinking') return 'thinking';
  if (normalized === 'instruct') return 'instruct';
  return null;
}

function normalizeThinkingControl(capabilities, thinking) {
  const supported = capabilities.includes('thinking');
  const rawValues = Array.isArray(thinking?.values) ? thinking.values : null;
  const values = rawValues ? [...new Set(rawValues.filter(value => typeof value === 'boolean'))] : null;
  return {
    supported,
    values,
    configurable: values === null ? null : values.length > 1,
    can_disable: values === null ? null : values.includes(false),
    can_enable: values === null ? null : values.includes(true),
    default: typeof thinking?.default === 'boolean' ? thinking.default : null,
  };
}

export class OllamaModelDiscovery {
  constructor(options = {}) {
    const configuredHost = options.baseUrl || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
    this.baseUrl = (/^https?:\/\//i.test(configuredHost) ? configuredHost : 'http://' + configuredHost).replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  }

  async #request(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...options,
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', ...options.headers },
      });
      if (!response.ok) throw new Error(`Ollama request ${path} failed with HTTP ${response.status}`);
      const payload = await response.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error(`Ollama request ${path} returned an invalid JSON object`);
      }
      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  async #inspectModel(model) {
    try {
      const details = await this.#request('/api/show', {
        method: 'POST',
        body: JSON.stringify({ model: model.name }),
      });
      if (details.model_info != null && (typeof details.model_info !== 'object' || Array.isArray(details.model_info))) {
        throw new Error('Ollama /api/show returned invalid model_info metadata');
      }
      const modelInfo = details.model_info || {};
      const contextLengths = Object.entries(modelInfo)
        .filter(([key, value]) => /\.context_length$/.test(key) && Number.isFinite(Number(value)))
        .map(([, value]) => Number(value));
      const finetune = modelInfoString(modelInfo, 'general.finetune');
      const capabilities = Array.isArray(details.capabilities) ? details.capabilities : [];
      return {
        name: model.name,
        digest: model.digest || null,
        size: model.size ?? null,
        modified_at: model.modified_at || null,
        details: model.details || null,
        architecture: details.details?.family || null,
        parameter_size: details.details?.parameter_size || null,
        quantization: details.details?.quantization_level || null,
        capabilities,
        thinking: details.thinking && typeof details.thinking === 'object' && !Array.isArray(details.thinking)
          ? details.thinking
          : null,
        thinking_control: normalizeThinkingControl(
          capabilities,
          details.thinking && typeof details.thinking === 'object' && !Array.isArray(details.thinking)
            ? details.thinking
            : null,
        ),
        model_metadata: {
          basename: modelInfoString(modelInfo, 'general.basename'),
          finetune,
          version: modelInfoString(modelInfo, 'general.version'),
          license: modelInfoString(modelInfo, 'general.license'),
        },
        // This is a narrow normalization of Ollama's declared finetune label.
        // It is not a behavioral guarantee and does not override capabilities
        // or the independently reported thinking controls.
        declared_tuning: declaredTuning(finetune),
        advertised_context_length: contextLengths.length ? Math.max(...contextLengths) : null,
        inspection_error: null,
      };
    } catch (error) {
      return {
        name: model.name,
        digest: model.digest || null,
        size: model.size ?? null,
        modified_at: model.modified_at || null,
        details: model.details || null,
        architecture: model.details?.family || null,
        parameter_size: model.details?.parameter_size || null,
        quantization: model.details?.quantization_level || null,
        capabilities: [],
        thinking: null,
        thinking_control: null,
        model_metadata: { basename: null, finetune: null, version: null, license: null },
        declared_tuning: null,
        advertised_context_length: null,
        inspection_error: error.name === 'AbortError' ? 'Ollama model inspection timed out' : error.message,
      };
    }
  }

  async discover() {
    const [tags, running] = await Promise.all([
      this.#request('/api/tags'),
      this.#request('/api/ps')
        .then(payload => {
          if (!Array.isArray(payload.models)) throw new Error('Ollama /api/ps returned an invalid models list');
          return payload;
        })
        .catch(error => ({ models: [], error: error.message })),
    ]);
    if (!Array.isArray(tags.models) || tags.models.some(model => !model || typeof model.name !== 'string' || !model.name.trim())) {
      throw new Error('Ollama /api/tags returned an invalid models list');
    }
    if (running.models.some(model => !model || typeof model.name !== 'string' || !model.name.trim())) {
      running.models = [];
      running.error = 'Ollama /api/ps returned an invalid models list';
    }
    const loadedByName = new Map(running.models.map(model => [model.name, model]));
    const models = [];
    const installed = tags.models;
    // Bound concurrent metadata requests so a large library cannot create
    // a burst of requests against the local inference daemon.
    for (let index = 0; index < installed.length; index += 3) {
      const batch = installed.slice(index, index + 3);
      const inspected = await Promise.all(batch.map(model => this.#inspectModel(model)));
      for (const model of inspected) {
        const loaded = loadedByName.get(model.name) || null;
        models.push({
          ...model,
          loaded: Boolean(loaded),
          // The current Ollama OpenAPI schema exposes context_length on
          // running-model records. Older daemon versions may omit it.
          allocated_context_length: loaded?.context_length != null
            && Number.isFinite(Number(loaded.context_length))
            && Number(loaded.context_length) > 0
            ? Number(loaded.context_length)
            : null,
          size_vram: loaded?.size_vram ?? null,
          expires_at: loaded?.expires_at ?? null,
        });
      }
    }
    return {
      provider: 'ollama',
      base_url: this.baseUrl,
      discovered_at: new Date().toISOString(),
      models,
      running_models_error: running.error || null,
    };
  }
}
