/** House-owned cognition/execution contract. */
export const RUNTIME_ADAPTER_CONTRACT_VERSION = 1;
export const REQUIRED_RUNTIME_ADAPTER_METHODS = Object.freeze(['initialize','provisionResident','restoreResident','executeTurn','deleteResident','stop']);
export function assertRuntimeAdapter(runtime, { initialized = false } = {}) {
  if (!runtime || typeof runtime !== 'object') throw new TypeError('House runtime must be an object');
  if (runtime.contractVersion !== RUNTIME_ADAPTER_CONTRACT_VERSION) throw new TypeError(`House runtime contractVersion must be ${RUNTIME_ADAPTER_CONTRACT_VERSION}`);
  for (const method of REQUIRED_RUNTIME_ADAPTER_METHODS) if (typeof runtime[method] !== 'function') throw new TypeError(`House runtime must implement ${method}()`);
  if (initialized) {
    if (runtime.isInitialized !== true) throw new TypeError('House runtime initialize() must set isInitialized = true');
    if (typeof runtime.runtimeId !== 'string' || !runtime.runtimeId.trim()) throw new TypeError('Initialized House runtime must expose a non-empty runtimeId');
    if (typeof runtime.adapterId !== 'string' || !runtime.adapterId.trim()) throw new TypeError('Initialized House runtime must expose a non-empty adapterId');
  }
  return runtime;
}
