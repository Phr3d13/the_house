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
  'deleteResident',
  'stop',
]);

/**
 * Validate the stable House/runtime boundary.
 *
 * Required methods:
 * - initialize(): connect/start the implementation and establish runtimeId.
 * - createResident(resident): legacy v1 provisioning method.
 * - resumeResident(residentId, agentId, conversationId?): legacy v1 restore method.
 * - Optional adapter-neutral lifecycle methods:
 *   - provisionResident(resident): return { runtime_id?, association }.
 *   - restoreResident(residentId, association): restore using opaque adapter-owned data.
 *   - configureResident(residentId, association, configuration): apply resident configuration.
 *   House persists the opaque association under runtime_info.adapters[adapterId].
 *   The Letta adapter implements these methods while keeping its identifiers
 *   inside its own association payload. Legacy methods remain supported during
 *   the transition and are never required of a future native adapter.
 * - executeTurn(request): optional adapter-neutral turn entry point. Request fields are
 *   { turn_id, resident_id, conversation_id, input: { role, content }, options }.
 *   It returns { content, adapter_metadata? }; adapter_metadata is opaque to House.
 * - generateResponse(residentId, text, 'user', options): legacy v1 turn entry point.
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
  const hasProvision = typeof adapter.provisionResident === 'function' ||
    typeof adapter.createResident === 'function';
  const hasRestore = typeof adapter.restoreResident === 'function' ||
    typeof adapter.resumeResident === 'function';
  const hasTurnExecution = typeof adapter.executeTurn === 'function' ||
    typeof adapter.generateResponse === 'function';
  if (!hasProvision) {
    throw new TypeError('House runtime adapter must implement provisionResident() or legacy createResident()');
  }
  if (!hasRestore) {
    throw new TypeError('House runtime adapter must implement restoreResident() or legacy resumeResident()');
  }
  if (!hasTurnExecution) {
    throw new TypeError('House runtime adapter must implement executeTurn() or legacy generateResponse()');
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
