/** House-owned runtime session associations; historical external IDs are never interpreted. */
export function getRuntimeAssociation(info, adapterId) {
  if (!info || typeof info !== 'object' || typeof adapterId !== 'string' || !adapterId.trim()) return null;
  const entry = info.adapters?.[adapterId];
  if (!entry || typeof entry !== 'object' || !entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) return null;
  return { adapter_id: adapterId, runtime_id: entry.runtime_id || null, data: entry.data, legacy: false };
}
export function setRuntimeAssociation(info, adapterId, association = {}) {
  if (typeof adapterId !== 'string' || !adapterId.trim()) throw new TypeError('Runtime adapter ID must be a non-empty string');
  if (!association.data || typeof association.data !== 'object' || Array.isArray(association.data)) throw new TypeError('Runtime association data must be an object');
  return { ...(info && typeof info === 'object' ? info : {}), adapters: {
    ...(info?.adapters && typeof info.adapters === 'object' ? info.adapters : {}),
    [adapterId]: { runtime_id: association.runtime_id || null, data: association.data, updated_at: association.updated_at || new Date().toISOString() },
  } };
}
export async function provisionRuntimeResident(runtime, resident) {
  if (typeof runtime?.provisionResident !== 'function') throw new TypeError('House runtime must implement provisionResident()');
  const result = await runtime.provisionResident(resident);
  if (!result?.association || typeof result.association !== 'object' || Array.isArray(result.association)) throw new Error('House runtime must return an association object');
  return { runtime_id: result.runtime_id || runtime.runtimeId || null, data: result.association };
}
export async function restoreRuntimeResident(runtime, residentId, association) {
  if (typeof runtime?.restoreResident !== 'function') throw new TypeError('House runtime must implement restoreResident()');
  return runtime.restoreResident(residentId, association.data);
}
export async function configureRuntimeResident(runtime, residentId, association, configuration) {
  if (typeof runtime?.configureResident !== 'function') return true;
  return runtime.configureResident(residentId, association.data, configuration);
}
