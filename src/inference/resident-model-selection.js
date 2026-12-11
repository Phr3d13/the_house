/**
 * Resolve the one authoritative model assignment used by inference and
 * residency management. Preserve the current persisted configuration as the
 * highest-priority source, then support legacy resident fields before the
 * House runtime default.
 */
export function resolveResidentModelSelection(resident, fallback = null) {
  const configured = resident?.state?.configuration?.model ||
    resident?.model ||
    resident?.model_config?.model ||
    resident?.configuration?.model ||
    fallback;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  if (configured && typeof configured === 'object' &&
      typeof configured.provider_id === 'string' && configured.provider_id.trim() &&
      typeof configured.model_id === 'string' && configured.model_id.trim()) {
    return `${configured.provider_id.trim()}/${configured.model_id.trim()}`;
  }
  return null;
}
