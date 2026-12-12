# House Runtime Dependency Map

**Current architecture — House-native execution only**

| Responsibility | House-owned implementation | Ownership |
|---|---|---|
| Resident identity and lifecycle | Storage + House API | House |
| Canonical conversations/messages/turns | Storage + House turn coordinator | House |
| Resident context assembly | `src/context/resident-context.js` | House |
| Memory retrieval and persistence | `src/memory/` + storage | House |
| Experiences and intentions | `src/agency/` + storage | House |
| Autonomy scheduling and work stack | `src/agency/autonomy-scheduler.js`, `resident-work-stack.js` | House |
| Dreaming | `src/agency/dreaming-coordinator.js` | House |
| Tool definitions, authorization, execution, approvals | `src/tool/` + security policy | House |
| Runtime lifecycle and bounded cognition | `src/runtime/house-text-runtime.js` | House |
| Inference admission and provider selection | `src/inference/inference-broker.js`, `inference-scheduler.js` | House |
| Model residency | `src/inference/model-residency-manager.js` | House |
| Provider transport | `src/inference/ollama-adapter.js` | Provider adapter |
| Provider-neutral invocation and lifecycle contract | `src/inference/contract.js`, `src/inference/inference-broker.js` | House |
| Provider transport timing | Adapter lifecycle observer, normalized by the inference broker | Provider adapter + House diagnostics |
| Runtime event envelope | `src/runtime/events.js` | House schema |

## Execution flow

`HouseAPI` creates a durable turn. The House turn coordinator serializes and admits it. House assembles resident context and supplies the native runtime with a bounded execution request. The runtime uses the House inference broker; tool calls are mediated by House capability execution and authorization. House persists the canonical result and lifecycle events.

## Removed integration

The Letta Agent SDK, Letta Code package, Letta app-server process manager, Letta-specific runtime implementation, approval recovery, stream normalization, and provider-session execution handle are no longer part of the production code path or package dependencies.

Old Letta identifiers may still exist in historical resident `runtime_info` records. They are inert and are not interpreted by the native runtime. House resident records and conversation/memory data are retained.


See [INFERENCE_BACKEND_CONTRACT.md](./INFERENCE_BACKEND_CONTRACT.md) for the request, event, lifecycle, deadline, and cancellation contract required of current and future inference backends.
