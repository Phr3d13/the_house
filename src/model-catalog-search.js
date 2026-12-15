/**
 * Relevance-first local search for OllamaDB model suggestions.
 *
 * Exact model identifiers outrank family/tag metadata, which outranks
 * description-only mentions. Popularity is only a tie-breaker so a widely
 * pulled distillation model cannot bury the model family being searched for.
 */
export function managedModelMatchRank(model, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (needle.length < 2) return Number.POSITIVE_INFINITY;

  const identifier = String(model?.identifier || '').toLowerCase();
  const unqualifiedIdentifier = identifier.slice(identifier.lastIndexOf('/') + 1);
  const nameParts = unqualifiedIdentifier.split(/[-_.:/]+/).filter(Boolean);
  if (identifier === needle) return 0;
  if (identifier.startsWith(needle) || unqualifiedIdentifier.startsWith(needle)) return 1;
  if (nameParts.some(part => part.startsWith(needle))) return 2;
  if (identifier.includes(needle)) return 3;

  const family = String(model?.family || '').toLowerCase();
  const tag = String(model?.tag || '').toLowerCase();
  if (family === needle || family.startsWith(needle)) return 4;
  if (tag === needle || tag.startsWith(needle)) return 5;
  if (family.includes(needle) || tag.includes(needle)) return 6;

  if (String(model?.description || '').toLowerCase().includes(needle)) return 7;
  if (String(model?.quantization || '').toLowerCase().includes(needle) ||
      (Array.isArray(model?.capability) && model.capability.some(value =>
        typeof value === 'string' && value.toLowerCase().includes(needle)))) return 8;
  return Number.POSITIVE_INFINITY;
}

export function searchManagedModelCatalog(models, query, limit = 12) {
  const needle = String(query || '').trim().toLowerCase();
  if (needle.length < 2 || !Array.isArray(models)) return [];
  const maximum = Number.isSafeInteger(limit) && limit > 0 ? limit : 12;

  return models
    .filter(model => model && typeof model.identifier === 'string')
    .map(model => ({ model, rank: managedModelMatchRank(model, needle) }))
    .filter(entry => Number.isFinite(entry.rank))
    .sort((a, b) => {
      const relevance = a.rank - b.rank;
      const popularity = (Number(b.model.pulls) || 0) - (Number(a.model.pulls) || 0);
      const aName = a.model.identifier.toLowerCase();
      const bName = b.model.identifier.toLowerCase();
      return relevance || popularity || aName.localeCompare(bName);
    })
    .slice(0, maximum)
    .map(entry => entry.model);
}
