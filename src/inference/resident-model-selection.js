/**
 * Resolve the one authoritative model assignment used by inference,
 * residency management, and resident-initiated model handoffs.
 *
 * Persisted House configuration has priority, followed by supported legacy
 * fields and finally the runtime fallback. Invalid stale values are skipped
 * rather than masking a valid lower-priority assignment.
 */
export function resolveResidentModelSelection(resident, fallback = null) {
  const candidates = [
    resident?.state?.configuration?.model,
    resident?.model,
    resident?.model_config?.model,
    resident?.configuration?.model,
    fallback,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const value = candidate.trim();
      const separator = value.indexOf('/');
      const providerId = separator > 0 ? value.slice(0, separator) : '';
      const modelId = separator > 0 ? value.slice(separator + 1) : '';
      if (value.length <= 512 &&
          /^[a-z][a-z0-9_-]{0,63}$/i.test(providerId) &&
          modelId.trim() && !/[\u0000-\u001f]/.test(modelId)) {
        return value;
      }
      continue;
    }
    if (candidate && typeof candidate === 'object' &&
        typeof candidate.provider_id === 'string' &&
        /^[a-z][a-z0-9_-]{0,63}$/i.test(candidate.provider_id.trim()) &&
        typeof candidate.model_id === 'string' && candidate.model_id.trim().length > 0 && candidate.model_id.trim().length <= 448 &&
        !/[\u0000-\u001f]/.test(candidate.model_id)) {
      return `${candidate.provider_id.trim()}/${candidate.model_id.trim()}`;
    }
  }
  return null;
}
