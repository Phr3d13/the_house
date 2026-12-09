/**
 * House-owned runtime adapter contract.
 *
 * A runtime is a replaceable cognition/execution implementation. It does not
 * own House resident identity, canonical conversation history, or durable
 * turn lifecycle. Implementations must preserve these method semantics.
 */

export const RUNTIME_ADAPTER_CONTRACT_VERSION = 1;

export const REQUIRED_RUNTIME_ADAPTER_METHODS = Object.freeze([
  'initialize',
  'createResident',
  'resumeResident',
  'generateResponse',
  'deleteResident',
  'stop',
]);

/**
 * Validate the stable House/runtime boundary.
 *
 * Required methods:
 * - initialize(): connect/start the implementation and establish runtimeId.
 * - createResident(resident): provision runtime state; return agentId and conversationId.
 * - resumeResident(residentId, agentId, conversationId?): restore the exact persisted runtime conversation when House supplies one; older records may omit it.
 * - generateResponse(residentId, text, 'user', options): execute one turn and return assistant text.
 *   If execution may still be active and backend cancellation cannot be confirmed,
 *   reject with an Error carrying houseRuntimeOutcomeUncertain = true. House must
 *   preserve the durable turn as running rather than falsely marking it failed.
 * - deleteResident(residentId): remove only this resident's runtime state.
 * - stop(): stop only resources owned by this adapter instance.
 *
 * Optional:
 * - cancelResidentTurn(residentId, houseTurnId): abort only the matching active turn.
 *
 * The adapter must not become the source of truth for House identity, messages,
 * goals, tasks, permissions, or audit history.
 */
export function assertRuntimeAdapter(adapter, { initialized = false } = {}) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('House runtime adapter must be an object');
  }
  if (adapter.contractVersion !== RUNTIME_ADAPTER_CONTRACT_VERSION) {
    throw new TypeError(
      `House runtime adapter contractVersion must be ${RUNTIME_ADAPTER_CONTRACT_VERSION}`
    );
  }
  for (const method of REQUIRED_RUNTIME_ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw new TypeError(`House runtime adapter must implement ${method}()`);
    }
  }
  if (initialized) {
    if (adapter.isInitialized !== true) {
      throw new TypeError('House runtime adapter initialize() must set isInitialized = true');
    }
    if (typeof adapter.runtimeId !== 'string' || !adapter.runtimeId.trim()) {
      throw new TypeError('Initialized House runtime adapter must expose a non-empty runtimeId');
    }
  }
  return adapter;
}
