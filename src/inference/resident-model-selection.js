/**
 * Resolve the authoritative resident model and retain where the value came from.
 * The source is useful in diagnostics because a missing resident assignment
 * otherwise looks identical to an intentional use of the House default.
 */
export function resolveResidentModelSelectionDetails(resident, fallback = null) {
  const candidates = [
    ['state.configuration.model', resident?.state?.configuration?.model],
    ['resident.model', resident?.model],
    ['model_config.model', resident?.model_config?.model],
    ['configuration.model', resident?.configuration?.model],
    ['house_default', fallback],
  ];
  for (const [source, candidate] of candidates) {
    if (typeof candidate === 'string') {
      const value = candidate.trim();
      const separator = value.indexOf('/');
      const providerId = separator > 0 ? value.slice(0, separator) : '';
      const modelId = separator > 0 ? value.slice(separator + 1) : '';
      if (value.length <= 512 &&
          /^[a-z][a-z0-9_-]{0,63}$/i.test(providerId) &&
          modelId.trim() && !/[\\u0000-\\u001f]/.test(modelId)) {
        return Object.freeze({ model: value, source });
      }
      continue;
    }
    if (candidate && typeof candidate === 'object' &&
        typeof candidate.provider_id === 'string' &&
        /^[a-z][a-z0-9_-]{0,63}$/i.test(candidate.provider_id.trim()) &&
        typeof candidate.model_id === 'string' && candidate.model_id.trim().length > 0 && candidate.model_id.trim().length <= 448 &&
        !/[\\u0000-\\u001f]/.test(candidate.model_id)) {
      return Object.freeze({
        model: `${candidate.provider_id.trim()}/${candidate.model_id.trim()}`,
        source,
      });
    }
  }
  return null;
}

/** Resolve a model assignment for callers that do not need source metadata. */
export function resolveResidentModelSelection(resident, fallback = null) {
  return resolveResidentModelSelectionDetails(resident, fallback)?.model || null;
}
