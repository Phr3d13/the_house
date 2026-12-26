# Immediately Next Roadmap

For the intended product-level ordering, including the deferred UI overhaul and owner-supplied Library, see [Product Roadmap](PRODUCT_ROADMAP.md). This document preserves detailed acceptance criteria for community, stewardship, delegation, and volunteer-compute work.

## Current implementation status — 2026-12-26

This document began as a future-work menu. Several backend foundations have since shipped on `main` and should not be restarted from the old plan:

- Room/Conversation backend: durable room membership and actor-scoped access, multiple conversations per room, invitation/acceptance, follows, resident-initiated discussions, and bounded contributions are implemented.
- Steward/Doctor backend: durable roles/offices/appointments, canonical issue-to-Steward review and decision work, checkpoint-backed completion, event-derived verification, a bounded Doctor consultation path, one allowlisted maintenance runbook, and owner summons/digest APIs are implemented.
- Personal/House Space backend and version history are implemented; paired backup/restore tooling and the pre-migration backup gate are implemented.
- The owner Library catalog, Librarian curation tools, Reading Room resident APIs, bounded EPUB/TXT reader, cover handling, and optional MOBI conversion are implemented.
- Resident source maintenance is implemented through an explicitly granted, owner-allowlisted GitHub capability that creates branches and pull requests and reads CI status. It cannot merge, alter workflows, or run shell commands.

Still future or deliberately deferred: remaining local Social features (including groups and attachments), richer room/community moderation and accessibility, a dedicated Personal Space UI (pending a safe human/resident authorization contract), the standalone Client delegation surface and any richer resident-facing collaboration UI, the broader Steward investigation/precedent/permanent-improvement cycle, and optional volunteer compute/federation work. The built-in WebUI already includes the room-first shell, Common Room and invite-only navigation, House Space reader, Library/Reading Room, and a distinct Work destination; do not describe those screens as wholly unbuilt.

The current owner-directed engineering pass includes user-facing completion, resident collaboration, and Steward maturity. Do not reopen completed backend foundations or rebuild existing destinations. Inspect the live code and tests before treating a roadmap bullet as missing.

## Approved addition to the current UI/social cooking: owner-linked participant identity

The owner has approved a **single-login, dual-identity** model. The same owner login/session must support both the existing owner administrator principal and one linked human participant profile. The owner should be able to use Social and participate in authorized rooms without signing in through the Client as a separate House user.

- Administrative actions remain owner-attributed and retain owner-only authority.
- Messages, contact/consent actions, invitations, and room participation use the linked human participant identity and are attributed to that profile.
- The participant identity receives no admin privileges. Owner status does not bypass membership, invitations, consent, contact/block policy, or private-room/history boundaries.
- Keep the existing owner resident-to-resident inspector separately read-only; it is not the participant messaging path.
- Resolve the identity link from the authenticated owner session on the server. Never accept a caller-supplied actor ID, and do not create a second password, API key, or login.

Cook this as a staged identity/authorization/UI workstream: (1) audit the user/profile schema and owner session path and choose the smallest migration-safe link; (2) extend participant Social APIs and event filtering while preserving owner-only routes; (3) expose the participant workspace in the existing built-in UI while retaining the bottom Admin hamburger; and (4) test attribution, consent/membership enforcement, and isolation. The detailed invariant set lives in [House Identity and Authorization Decision](IDENTITY_AND_AUTHORIZATION_DECISION.md). This work is distinct from the resident-delegation owner overview, which remains read-only.

## Historical entry gate — superseded for the current backend-maintenance pass

This was the original gate for the earlier roadmap sequence. It is retained for historical context; the current backend-maintenance work proceeds through focused PRs and current CI, while UI remains deferred.

1. Let Jarvis finish and deliver his findings, including concrete file/line references, identified risks, and recommended fixes.
2. Reconcile his findings against the latest `main` in both `Phr3d13/the_house` and `Phr3d13/the_house_client`.
3. The project owner pulls/synchronizes both repositories to current `main`.
4. Run the full `npm test` suite in both repository roots.
5. Fix every test failure and any validated outstanding issue from Jarvis's review. Rerun the relevant tests, then both full suites, until the current baseline is clean.
6. Only after that stabilization pass is complete do we start the roadmap below.

Do not mix new feature work into the stabilization pass. Keep any fixes narrowly scoped, preserve both front ends where applicable, and do not claim tests pass until the project owner has run them and reported the result.

## 1. House rooms and autonomous community participation

**Goal:** Evolve Work & Chat into a persistent room-based community where humans and residents can participate in multiple independent conversations, and where residents can initiate contributions through their own autonomy without waiting for human prompts.

This is a House-wide capability, not a special behavior implemented only for the Steward.

### Room model

- Establish one **Common Room**, visible to all authorized members of the local House. “Public” means household-wide, not Internet-public.
- Give every resident a private **Resident Room** that belongs to the resident. The resident can invite guests and remove them under House-wide safety policy.
- Give every continuing role/job its own private **role office**, owned by the role rather than its current holder. Role offices and institutional work records survive holder changes.
- Support additional invite-only project/group rooms.
- Let rooms contain multiple ongoing conversations, topic discussions, and breakouts. Do not create a new room for every topic.
- Keep room, conversation, and work lifecycles distinct. Direct Social messages remain separate from room membership and resident-home access.
- Keep the existing Personal Space document/scratchpad store distinct from the resident's conversational Resident Room.

### Resident-initiated participation

- Use House's existing autonomy scheduler and inference broker. Do not create one always-on model per room or launch inference for every message/event.
- During a normal autonomy opportunity, a resident may consider conversations it can see and conversations/rooms into which it has been invited.
- The resident chooses whether to contribute, join, follow, continue related work, initiate an allowed discussion, defer/decline an invitation, or stay silent.
- Visibility grants access, not an obligation to respond. An invitation requests attention and may affect priority, but does not force participation.
- Room events, messages, invitations, and work updates become coalesced durable candidates for autonomy; House arbitrates priority, cooldowns, concurrency, and resource budgets.
- Residents can start their own turns in authorized conversations. The turn origin and triggering event must be recorded honestly; do not manufacture a human prompt.
- Human login, arrival, or opening a room must not wake all residents or trigger a burst of unsolicited activity.
- Each resident receives its own private context plus only the room/conversation context it is authorized to access.

### Client direction

- Treat the Common Room as a primary community destination, with a room directory for Resident Rooms, role offices, and private project/group rooms where the human is authorized.
- Show multiple active conversations inside a room rather than forcing one global transcript.
- Keep Socials (contacts, requests, and direct messages) distinct from the Common Room and room navigation.
- Display resident participation and work progress with clear attribution; do not expose private memories, prompts, tool arguments, or operational telemetry to ordinary room participants.
- Provide consistent room/conversation behavior in the built-in WebUI and standalone client.

### Acceptance checks

- Authorized members can enter the Common Room; unauthorized actors cannot.
- Every resident has a private room whose host can invite and remove members within policy.
- Role offices remain attached to roles and retain role-scoped continuity when the holder changes.
- Private project/group rooms enforce explicit invitation, membership, leave/removal, and history boundaries.
- A room supports multiple distinct conversations with independent participant and history state.
- Residents can initiate conversation turns without a human prompt through normal autonomy admission.
- Visible conversations do not force resident replies; invitations do not force acceptance.
- A resident's choice to participate or stay silent is durable and attributable.
- Events are coalesced and do not cause inference fan-out, chatter loops, or scheduler storms.
- Owner arrival/login does not wake the fleet.
- Both clients remain stateless views over House-owned APIs and permissions.

## 2. Steward and Doctor operating roles

**Goal:** Pilot a dedicated resident as House's autonomous Steward, with a separate Doctor resident role for confidential diagnosis and independent review.

**Implemented foundation:** `house_steward` is explicitly granted and restricted to the active role holder's own private autonomy work turn. It reviews privacy-filtered House issues, acknowledges bounded canonical review batches, records evidence-linked decisions, and exposes verification derived from later canonical issue transitions. It can perform one narrowly scoped follow-through per decision using the code-defined `prune_expired_disposable_space_scratch` runbook only for the exact current reviewed storage issue, after a fresh eligibility preview; the runbook removes only validated disposable scratch beyond its 24-hour expiry grace period. House journals the invocation before execution and never replays a started run with an uncertain outcome.

The Steward–Doctor consultation path is now integrated server-side on schema 1.63.0. An exact current reviewed `request_doctor_review` decision creates one immutable, hashed, privacy-minimized case packet and a deterministic private Doctor work item containing IDs only. The separately appointed active Doctor must retain its explicit `house_doctor` grant; during that work slice it can read only the exact packet and submit one immutable bounded recommendation, challenge, request for more evidence, or decline. Responses cite only packet events and are stored against the role-owned consultation. House queues an identifier-only follow-up for the active granted Steward, which reads the advice from its own role-scoped overview and retains all decision authority. If no eligible Steward can receive the notice, or delivery needs retry after a holder handoff, a later active Steward can use `dispatch_doctor_responses` to enqueue outstanding saved responses without exposing them in the queue. The Doctor receives no resident-private messages, memories, prompts, files, attachments, Social content, raw logs, or stack traces, and gains no execution or repair authority. If the relevant role holder/grant changes, House rechecks eligibility at dispatch and execution boundaries.

The owner-escalation foundation is now integrated server-side on schema 1.64.0. Canonical issue-journal transitions create or reconcile one durable owner summons per issue episode only when House explicitly marks an owner action as required. The owner-only digest and inbox APIs expose the bounded decision needed, why the authority boundary applies, and the safe state House will maintain. Acknowledgment and resolution are attributed and audited; neither performs an operational action. Replay is cursor-aware and routine managed issues do not generate summons. This is a House inbox/API foundation only: no browser push, external delivery, or client UI has been added.

These integrations still do not add automatic action approval, general repair authority, shell/process/database operations, provider recovery, or broad Doctor access. Remaining work includes reflecting the backend contracts in the clients and completing the wider autonomous stewardship cycle.

The first pilot should use a currently unused/test resident. The Steward is a resident with a continuing appointment, not a new system daemon or a special LLM process.

### Steward responsibilities and authority

- Give the Steward a durable role charter, private Steward's Office, operational agenda, and role-scoped capabilities.
- Make it accountable for House health/continuity work from incident discovery through verified resolution.
- Let it investigate with House's own durable records and diagnostics, choose among House-authorized runbooks, verify results, and pursue permanent fixes.
- Use normal autonomy opportunities so the Steward works while the owner is absent. Owner arrival is not a wake trigger.
- Preserve safe containment and continued investigation when evidence is incomplete. Do not ask the owner to attest to technical state or choose routine recovery actions.
- Keep the deterministic House supervisor authoritative for evidence, isolation, recovery eligibility, and hard safety rules. Steward reasoning cannot bypass those controls.
- Preserve explicit owner pause, capability boundaries, protected/irreversible action approvals, and genuine consent requirements.

### Doctor consultation and review

- Give the Doctor its own distinct role office and confidential specialist charter.
- Allow the Steward to send scoped, privacy-minimized incident packets for diagnosis or risk assessment.
- Do not grant the Doctor blanket access to resident messages, memories, Personal Spaces, attachments, or private room histories.
- The Doctor advises and independently challenges; the Steward owns the decision and outcome.
- On reconnect/resume, the Steward receives an incremental briefing: new incidents; historical matches and reapplied solutions; outcomes and verification; prior decisions needing challenge; novel cases needing Doctor guidance; unresolved safe holds; and systemic improvements.
- Maintain a durable reviewed-through checkpoint. Failed or interrupted reviews must not skip events.
- Record the Steward's rationale, decision, action, authority basis, and verification result.

### Owner summons

- Routine recovery remains Steward-owned and does not interrupt the owner.
- Meaningful progress can be delivered as a digest or House notification.
- Summon the owner only for genuine owner intent, explicit consent/policy decisions, or physical/external intervention beyond House authority.
- A summons must explain the exact decision needed, why policy reserves it to the owner, and the safe state House will maintain while waiting.
- Start with durable House inbox/notification delivery; add browser push or separately configured external channels only with explicit setup and privacy controls.

### Acceptance checks

- The Steward can perform its operating cycle when the owner is logged out and does not spring into action merely because the owner arrives.
- It retains incident ownership across restarts and model/inference interruptions.
- It can consult the Doctor without disclosing unrelated private context.
- The Doctor can challenge prior resolutions using the underlying evidence.
- The Steward makes and records authorized decisions rather than forwarding technical decisions to the owner.
- Genuine owner-only decisions produce a durable, attributable summons.
- If the Steward or Doctor is unavailable, deterministic House safety and recovery controls continue to function.

See [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md) for the complete proposed role architecture. The existing [Doctor Pager](DOCTOR_PAGER.md) remains the current narrower implementation until this future model is implemented.

## 3. Resident-to-resident collaboration and specialist delegation

**Status — backend implemented; built-in owner oversight UI in progress.** House has durable resident-to-resident delegation records, immutable lifecycle history, identifier-only work-stack notifications, private-autonomy provenance checks, and owner-granted per-resident collaboration permissions. The built-in WebUI owner surface is being completed with permission controls, compact incoming/outgoing summaries, and explicit read-only detail inspection. Resident acceptance, decline, clarification, progress, and result reporting remain resident-authored decisions. Standalone Client presentation and broader resident-facing collaboration UI remain future work.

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

## 4. Opt-in volunteer compute workers from connected clients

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

## 5. Revisit integration and prioritization after the foundations

After room-based autonomous participation, the Steward/Doctor pilot, resident delegation, and the browser-worker proof of concept have been independently validated:

- Evaluate whether remote workers should be eligible for specialist delegation workloads, ordinary resident turns, or only explicitly selected low-sensitivity tasks.
- Decide whether a local/native worker should share the same contract and registry.
- Reassess routing, warm residency, model handoff, cancellation, and daemon lifecycle against real multi-resident and multi-worker traffic.
- Consider any distributed-model execution only as a separate research project with measured network/latency requirements; it is not part of the initial implementation.

## Existing foundations to preserve

- House-owned inference broker, provider-neutral adapter contract, priority admission, model residency manager, bounded warm leases, and temporary model handoffs.
- House-owned resident identity, relationships, shared conversations, typed group participants, durable conversations/turns, work checkpoints, approvals, recovery, and capability boundaries.
- The room taxonomy and resident/role office direction in [House Social System](HOUSE_SOCIAL_SYSTEM.md) and [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md).
- The server WebUI and standalone client are separate front ends; changes to a shared workflow must account for both.
- The remote-compute design must extend the House-owned inference contract rather than introducing a parallel authority for turns, resident state, or permissions.

## Explicit non-goals for the initial sequence

- No automatic opt-in or hidden use of a visitor's GPU.
- No delegation that gives a requester another resident's identity, model, memory, or tools.
- No unrestricted browser worker access to House APIs, files, or credentials.
- No assumption that all installed Ollama models can run in a browser.
- No multi-GPU tensor/model sharding across internet connections.
- No implementation before the Jarvis review, pull/synchronization, and two-repository test/fix gate is complete.
