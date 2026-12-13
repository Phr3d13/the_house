# House-Native Cognitive Runtime

**Status: Implemented as the sole production runtime.** The former Letta runtime, app-server process supervisor, SDK dependencies, provider-session compatibility layer, and Letta-specific stream/approval helpers have been removed from the active codebase.

## Ownership

The House is the source of truth for:
- resident identity and lifecycle;
- canonical conversations, messages, and turn state;
- memory, experiences, intentions, and dreaming;
- tools, capability authorization, approval, and audit history;
- autonomy scheduling and work queues;
- inference admission, cancellation state, and shutdown ordering.

The runtime in `src/runtime/house-text-runtime.js` is a House-owned cognition/execution component. It does not create external agents or maintain a second conversation history. It receives House-assembled context and executes bounded turns through the House inference broker.

## Execution path

`HouseAPI` → House turn coordinator → House text runtime → House inference broker → provider adapter (currently Ollama).

The provider adapter is responsible for provider transport and normalized inference results. It does not own resident identity, memory, tool policy, or durable history.

## Runtime boundary

The runtime contract in `src/runtime/contract.js` requires House lifecycle methods:
- `initialize()`
- `provisionResident(resident)`
- `restoreResident(residentId, association)`
- `executeTurn(request)`
- `deleteResident(residentId)`
- `stop()`

The only supported runtime identifier is `house-text`. The default factory rejects any other explicitly requested runtime profile. The old `HOUSE_RUNTIME=letta` selection is no longer supported or consulted.

## Existing resident data

Historical Letta agent/conversation identifiers may remain in old `runtime_info` JSON records. They are treated as inert historical metadata: House does not load, restore, or call those external sessions. Existing House residents, messages, memories, experiences, and conversations remain House-owned and are not deleted by this runtime migration.

Residents with no `house-text` association are provisioned lazily by House when their next turn begins. Existing `house-text` associations are restored through the native runtime.

## Dependencies

The server has no Letta SDK or Letta Code dependency. Ollama remains a replaceable inference provider behind House-owned contracts; replacing or adding providers does not change resident identity or lifecycle ownership.

## Verification

The repository tests validate the runtime contract, association isolation, native lifecycle, and House turn pipeline. The owner must run `npm test` locally after pulling the migration commit; no claim of a passing local suite is made by this document.
