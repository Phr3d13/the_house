/**
 * Merge runtime availability with provider-discovered model metadata.
 *
 * Provider metadata is descriptive only: it never establishes that the
 * runtime can load a model or that House tools are usable with that model.
 */
export function mergeModelCatalogs(runtimeData = {}, ollamaData = {}) {
  const models = new Map();
  const runtimeHandles = Array.isArray(runtimeData.availableHandles) && runtimeData.availableHandles.length
    ? runtimeData.availableHandles
    : (Array.isArray(runtimeData.entries) ? runtimeData.entries.map(entry => entry?.handle || entry?.name).filter(Boolean) : []);

  for (const handle of runtimeHandles) {
    if (typeof handle !== "string" || !handle.trim()) continue;
    models.set(handle, {
      handle,
      runtimeAvailable: true,
      ollama: null,
    });
  }

  for (const model of Array.isArray(ollamaData.models) ? ollamaData.models : []) {
    if (!model || typeof model.name !== "string" || !model.name.trim()) continue;
    const handle = `ollama/${model.name}`;
    const existing = models.get(handle);
    models.set(handle, {
      handle,
      runtimeAvailable: existing?.runtimeAvailable === true,
      ollama: {
        capabilities: Array.isArray(model.capabilities) ? model.capabilities : [],
        thinking: model.thinking && typeof model.thinking === "object" ? model.thinking : null,
        advertisedContext: model.advertised_context_length ?? null,
        allocatedContext: model.allocated_context_length ?? null,
        loaded: model.loaded === true,
        inspectionError: model.inspection_error || null,
      },
    });
  }

  return [...models.values()];
}
