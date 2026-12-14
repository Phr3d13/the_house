# Immediately Next Roadmap

This is the next planned product/engineering sequence after the current stabilization gate. It records direction and acceptance boundaries; it does **not** authorize starting feature implementation before the gate is complete.

## Entry gate — finish Jarvis's current re-exploration and stabilize main

Do not begin the roadmap work below while Jarvis is still re-exploring the repositories with the improved file-reading tools.

1. Let Jarvis finish and deliver his findings, including concrete file/line references, identified risks, and recommended fixes.
2. Reconcile his findings against the latest `main` in both `Phr3d13/the_house` and `Phr3d13/the_house_client`.
3. The project owner pulls/synchronizes both repositories to current `main`.
4. Run the full `npm test` suite in both repository roots.
5. Fix every test failure and any validated outstanding issue from Jarvis's review. Rerun the relevant tests, then both full suites, until the current baseline is clean.
6. Only after that stabilization pass is complete do we start the roadmap below.

Do not mix new feature work into the stabilization pass. Keep any fixes narrowly scoped, preserve both front ends where applicable, and do not claim tests pass until the project owner has run them and reported the result.

## 1. Resident-to-resident collaboration and specialist delegation

**Goal:** Let residents collaborate directly through House-mediated communication, so a resident assigned a smaller model can delegate genuinely specialist work to a resident such as Jarvis without sharing models, tools, or identity.

### Capabilities

- Add a House-owned resident-to-resident communication mechanism. A resident can initiate a message or collaboration request to another resident without requiring a human to manually relay every message.
- Make delegation a first-class, durable House operation rather than relying only on an ordinary shared chat thread. A delegation should record its requester, recipient, objective, bounded context, expected deliverable, status, timestamps, and related conversation/turn/work references.
- Support a lifecycle such as requested, accepted, declined, needs-clarification, in-progress, completed, failed, cancelled, and returned-to-requester. Preserve the resident recipient's ability to decline or ask for clarification.
- Reuse House's existing relationship, shared-conversation, group-conversation, and participant foundations where appropriate. Shared conversation is useful for discussion and visibility, but it is not by itself a durable delegation/task lifecycle.
- Allow a requester to provide scoped context and references to relevant House messages, work items, checkpoints, and approved workspace locations. Do not blindly copy an entire private conversation or unrelated resident memories.
- Return the specialist's findings, changes/proposals, test results, unresolved questions, and next steps to the requesting resident, with provenance and links to the underlying work.
- Keep multi-step work resumable through House-owned checkpoints. Support cancellation and clear behavior when either resident rests, becomes unavailable, or loses a required capability.

### Identity, model, and permission boundaries

- The requesting resident remains itself; the recipient resident acts under its own identity and records its own decisions and work.
- A smaller-model resident can request Jarvis's coding expertise. Jarvis uses his own assigned model (currently `qwen3-coder-next:latest`), workspace, tool grants, and approval boundaries.
- Do not transfer Jarvis's model assignment, tools, credentials, workspace access, or authority to the requesting resident.
- Do not let delegation bypass owner-controlled capability grants, workspace boundaries, tool approvals, or resident lifecycle rules.
- Make recipient acceptance/decline a resident-level decision. Owner policy may constrain who can delegate to whom and what work can be requested, without pretending the owner authored the recipient's response.
- Ensure both the server WebUI and standalone client can present the relevant collaboration state and results where those workflows are exposed.

### Initial specialist workflow

1. A human's resident identifies a coding task it cannot reasonably complete with its assigned smaller model.
2. It creates a bounded delegation request to Jarvis, including the objective, relevant evidence, authorized repository/workspace scope, and expected result.
3. Jarvis receives the request as a separate resident-to-resident interaction, reviews it, and can accept, decline, or ask for clarification.
4. If accepted, Jarvis performs the work using his own model and authorized House capabilities. Any protected writes continue to require their existing approval.
5. House records checkpoints and outcomes, then returns the result to the requesting resident.
6. The requesting resident explains the result to its human and can ask follow-up questions or initiate another bounded delegation.

### Acceptance checks

- A resident can initiate, track, and retrieve a delegation without a human impersonating either resident.
- The target resident can accept, decline, or request clarification.
- The target's identity, model assignment, permissions, memory, and tool execution remain separate from the requester.
- Requests and results survive refreshes and server restarts; uncertain side effects are not silently replayed.
- Unauthorized residents cannot discover or read private delegation context.
- Cancellation, recipient rest, capability revocation, and failure have explicit, testable outcomes.
- Both client surfaces remain consistent for the workflows they support.

## 2. Opt-in volunteer compute workers from connected clients

**Goal:** Let people who connect to House optionally contribute spare compute from their own devices, starting with browser GPU inference through either the server WebUI or standalone client.

### First proof of concept

- Add an explicit, off-by-default **Contribute Compute** control in both clients.
- Detect WebGPU availability and relevant device limits at runtime; do not assume that a browser, GPU, or model is compatible merely because WebGPU exists.
- Benchmark a small, known test workload and report usable capability, memory constraints, and current worker state to House.
- Start with a small, dedicated test inference that contains no private resident conversation, memory, credentials, or tool context.
- Use browser worker facilities (for example Web Workers) so inference does not block the chat interface.
- Prefer Chromium-based browsers for the initial proof of concept, while keeping feature detection and the worker contract browser-neutral.

### Worker and broker integration

- Define a House-owned remote-worker contract with registration, capability reporting, explicit availability, bounded job assignment, progress/stream events, completion, cancellation, failure, and disconnect handling.
- Treat every browser worker as ephemeral and potentially unreliable. A tab closing, browser throttling, sleep, network interruption, or user pause must not compromise House turn integrity.
- Integrate remote workers as an additional inference execution provider behind the existing House inference broker. Keep admission, request IDs, turn ownership, authorization, durable state, and result reconciliation in House.
- Schedule independent inference requests across available workers based on declared capabilities and actual measured limits. Initially use one complete inference request per worker; do not attempt to combine several remote GPUs into one model or split model layers/tensors across the network.
- Preserve normal model/provider routing and local inference as fallbacks. A remote worker must never become a required dependency for a resident to make progress.
- Define model packaging and compatibility explicitly. Evaluate MLC/WebLLM and ONNX Runtime Web with representative model benchmarks; existing Ollama/GGUF artifacts are not automatically browser-compatible and may need separately prepared model builds.
- Keep a future native desktop worker/sidecar option open for broader GPU backends, model formats, and more reliable background execution. Do not make the browser POC depend on it.

### Consent, privacy, and safety boundaries

- Compute contribution is voluntary, independently enabled by each connecting person, visible while active, and immediately pausable/revocable.
- Offer reasonable resource limits and never assume the user has granted the browser all available CPU/GPU capacity.
- A worker receives only the minimum inference payload it is explicitly authorized to process. Explain that the payload may include resident instructions or conversation context before enabling private-task contribution.
- Never send House credentials, owner/user API keys, tool permissions, direct database access, or unrestricted workspace access to a worker.
- Remote execution is inference only. House remains authoritative for resident identity, memory, tools, permissions, side effects, and conversation persistence.
- Use secure-origin transport and authenticated, short-lived, narrowly scoped job authorization. Validate worker results and correlate every event with its House request/turn identifiers.
- Account for browser visibility/background-throttling behavior; do not promise reliable sustained compute while a tab is backgrounded or a device sleeps.

### Acceptance checks

- A user can opt in, see what the device is contributing, limit it, pause it, and revoke it.
- Unsupported browsers/devices fail gracefully and continue normal House use.
- The initial benchmark/test inference works without exposing private resident information.
- The broker can assign, stream, complete, cancel, and fail a remote inference request while preserving truthful lifecycle state.
- Disconnects and uncertain provider outcomes are recorded accurately; they are not treated as confirmed cancellation or silently replayed.
- Private context is sent only under explicit policy and authorization; the worker receives no House credentials or tools.
- Both client surfaces implement the same consent and worker-status contract.

## 3. Revisit integration and prioritization after the two foundations

After resident delegation and the browser-worker proof of concept have been independently validated:

- Evaluate whether remote workers should be eligible for specialist delegation workloads, ordinary resident turns, or only explicitly selected low-sensitivity tasks.
- Decide whether a local/native worker should share the same contract and registry.
- Reassess routing, warm residency, model handoff, cancellation, and daemon lifecycle against real multi-resident and multi-worker traffic.
- Consider any distributed-model execution only as a separate research project with measured network/latency requirements; it is not part of the initial implementation.

## Existing foundations to preserve

- House-owned inference broker, provider-neutral adapter contract, priority admission, model residency manager, bounded warm leases, and temporary model handoffs.
- House-owned resident identity, relationships, shared conversations, typed group participants, durable conversations/turns, work checkpoints, approvals, recovery, and capability boundaries.
- The server WebUI and standalone client are separate front ends; changes to a shared workflow must account for both.
- The remote-compute design must extend the House-owned inference contract rather than introducing a parallel authority for turns, resident state, or permissions.

## Explicit non-goals for the initial sequence

- No automatic opt-in or hidden use of a visitor's GPU.
- No delegation that gives a requester another resident's identity, model, memory, or tools.
- No unrestricted browser worker access to House APIs, files, or credentials.
- No assumption that all installed Ollama models can run in a browser.
- No multi-GPU tensor/model sharding across internet connections.
- No implementation before the Jarvis review, pull/synchronization, and two-repository test/fix gate is complete.
