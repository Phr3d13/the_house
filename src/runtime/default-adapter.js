/**
 * Lazily constructs the default Letta-backed runtime adapter.
 *
 * House Core depends on the House runtime contract and this factory, not on
 * Letta SDK modules being loaded at server startup. Alternate adapters can be
 * injected without importing the Letta implementation.
 */
export async function createDefaultRuntimeAdapter(options = {}) {
  const { LettaRuntime } = await import('./index.js');
  return new LettaRuntime(options);
}
