/**
 * Merge House runtime availability with provider-discovered model metadata.
 *
 * Runtime availability is the compatibility baseline. Provider metadata is
 * descriptive only: it does not prove that Letta can load a model or that
 * House capabilities are usable with it.
 */
export function mergeModelCatalogs(runtimeData = {}, ollamaData = {}) {
  const models = new Map();
  const runtimeEntries = Array.isArray(runtimeData)
    ? runtimeData
    : (Array.isArray(runtimeData.availableHandles) && runtimeData.availableHandles.length
      ? runtimeData.availableHandles
      : (Array.isArray(runtimeData.entries) ? runtimeData.entries
        : (Array.isArray(runtimeData.models) ? runtimeData.models : [])));

  for (const entry of runtimeEntries) {
    const handle = typeof entry === "string" ? entry : (entry?.handle || entry?.name);
    if (typeof handle !== "string" || !handle.trim()) continue;
    models.set(handle, { handle, runtimeAvailable: true, ollama: null });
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
