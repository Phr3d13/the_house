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
 * - deleteResident(residentId): remove only this resident's runtime state.
 * - stop(): stop only resources owned by this adapter instance.
 * - One provisioning method: provisionResident(resident) (neutral), or the
 *   legacy createResident(resident).
 * - One restoration method: restoreResident(residentId, association) (neutral),
 *   or the legacy resumeResident(residentId, adapter-specific IDs).
 * - One turn method: executeTurn(request) (neutral), or legacy
 *   generateResponse(residentId, text, 'user', options).
 * - executeTurn(request) receives { turn_id, resident_id, conversation_id,
 *   input: { role, content }, options, execution_context?, event_reporter? }
 *   and returns { content,
 *   adapter_metadata? }. The metadata is opaque to House. House creates the
 *   event emitter and owns canonical turn lifecycle events. The adapter may call event_reporter('assistant.content.delta', data) for
 *   normalized progress only. House supplies this callback with adapter
 *   provenance. Legacy event_sink remains a compatibility output sink when
 *   no House reporter is supplied. Adapters must not forward raw provider
 *   events, private reasoning, or tool payloads.
 * - When execution_context is present, House has already serialized the turn
 *   for its resident and acquired the global inference permit. It contains an
 *   frozen execution context backed by a HouseTurnExecutionLease. It contains
 *   an AbortSignal, inferenceAdmitted=true, markDispatched(),
 *   cancelBeforeDispatch(), and getSnapshot(). The lease moves through
 *   queued -> admitted -> dispatched -> settled. The adapter must not add
 *   another resident queue or acquire another inference permit. It must call
 *   markDispatched() exactly once immediately before sending work to its
 *   provider, after all preflight checks. Cancellation before that boundary
 *   must prevent provider dispatch; after dispatch, backend-specific
 *   cancellation and confirmation remain the adapter's responsibility.
 * - House persists opaque resident associations under
 *   runtime_info.adapters[adapterId]. configureResident is optional.
 * - HouseServer may inject its House-owned inferenceScheduler into an adapter
 *   before initialize(). Adapters that use local inference admission must
 *   consume that shared scheduler and must not close or replace it. The Letta
 *   adapter retains a private fallback only for direct compatibility use.
 * - Provider execution handles are adapter-internal and implement the
 *   House-owned operations in provider-execution-handle.js: getStatus()
 *   returns { busy, operationIds }, cancel({ timeoutMs }) returns true only
 *   on explicit backend confirmation, interrupt() is best-effort local
 *   transport interruption, and close() awaits cleanup. Full handles also
 *   implement send()/stream(); recovery-only handles may omit those methods.
 *   Provider-specific status payloads, session objects, and identifiers must
 *   not cross this boundary.
 * - If execution may still be active and backend cancellation cannot be
 *   confirmed, reject with houseRuntimeOutcomeUncertain = true. House preserves
 *   the durable turn as running rather than falsely marking it failed.
 *
 * Optional:
 * - cancelResidentTurn(residentId, houseTurnId): abort only the matching active turn,
 *   stop consuming its provider stream, and prevent further capability execution or
 *   continuation dispatch. Return { cancelled, backend_confirmed, outcome_uncertain }.
 *   A local transport abort is not backend confirmation; when the provider cannot
 *   confirm cancellation, House must preserve the turn as uncertain rather than
 *   claiming that backend generation stopped.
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
