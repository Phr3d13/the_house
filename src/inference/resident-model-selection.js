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
      if (value.includes('/') && value.indexOf('/') > 0 && value.indexOf('/') < value.length - 1) {
        return value;
      }
      continue;
    }
    if (candidate && typeof candidate === 'object' &&
        typeof candidate.provider_id === 'string' && candidate.provider_id.trim() &&
        typeof candidate.model_id === 'string' && candidate.model_id.trim()) {
      return `${candidate.provider_id.trim()}/${candidate.model_id.trim()}`;
    }
  }
  return null;
}
