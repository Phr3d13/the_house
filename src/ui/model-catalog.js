/**
 * Merge House runtime availability with provider-discovered model metadata.
 *
 * Runtime availability is the compatibility baseline. Provider metadata is
 * descriptive only: it does not prove that Letta can load a model or that
 * House capabilities are usable with it. Declared tuning labels are not
 * behavioral guarantees; keep them separate from advertised capabilities
 * and explicit provider controls.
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
    const providerId = typeof entry === "object" && typeof entry?.provider_id === "string"
      ? entry.provider_id.trim()
      : "";
    const modelId = typeof entry === "object" && typeof entry?.model_id === "string"
      ? entry.model_id.trim()
      : "";
    const handle = typeof entry === "string"
      ? entry
      : (entry?.handle || entry?.name || (providerId && modelId ? providerId + "/" + modelId : null));
    if (typeof handle !== "string" || !handle.trim()) continue;
    if (providerId && modelId) {
      models.set(handle, {
        handle,
        runtimeAvailable: true,
        ollama: null,
        provider_id: providerId,
        model_id: modelId,
        loaded: entry.loaded === true,
        capabilities: Array.isArray(entry.capabilities) ? entry.capabilities : [],
        size_bytes: Number.isSafeInteger(entry.size_bytes) ? entry.size_bytes : null,
      });
    } else {
      models.set(handle, { handle, runtimeAvailable: true, ollama: null });
    }
  }

  for (const model of Array.isArray(ollamaData.models) ? ollamaData.models : []) {
    if (!model || typeof model.name !== "string" || !model.name.trim()) continue;
    const handle = `ollama/${model.name}`;
    const existing = models.get(handle);
    const metadata = model.model_metadata && typeof model.model_metadata === "object"
      ? model.model_metadata
      : {};
    models.set(handle, {
      handle,
      runtimeAvailable: existing?.runtimeAvailable === true,
      ollama: {
        capabilities: Array.isArray(model.capabilities) ? model.capabilities : [],
        thinking: model.thinking && typeof model.thinking === "object" && !Array.isArray(model.thinking)
          ? model.thinking
          : null,
        thinkingControl: model.thinking_control && typeof model.thinking_control === "object" && !Array.isArray(model.thinking_control)
          ? {
            supported: model.thinking_control.supported === true,
            values: Array.isArray(model.thinking_control.values)
              ? model.thinking_control.values.filter(value => typeof value === "boolean")
              : null,
            configurable: typeof model.thinking_control.configurable === "boolean" ? model.thinking_control.configurable : null,
            canDisable: typeof model.thinking_control.can_disable === "boolean" ? model.thinking_control.can_disable : null,
            canEnable: typeof model.thinking_control.can_enable === "boolean" ? model.thinking_control.can_enable : null,
            default: typeof model.thinking_control.default === "boolean" ? model.thinking_control.default : null,
          }
          : null,
        modelMetadata: {
          basename: typeof metadata.basename === "string" ? metadata.basename : null,
          finetune: typeof metadata.finetune === "string" ? metadata.finetune : null,
          version: typeof metadata.version === "string" ? metadata.version : null,
          license: typeof metadata.license === "string" ? metadata.license : null,
        },
        declaredTuning: ['thinking', 'instruct'].includes(model.declared_tuning)
          ? model.declared_tuning
          : null,
        advertisedContext: model.advertised_context_length ?? null,
        allocatedContext: model.allocated_context_length ?? null,
        loaded: model.loaded === true,
        inspectionError: model.inspection_error || null,
      },
    });
  }

  return [...models.values()];
}
