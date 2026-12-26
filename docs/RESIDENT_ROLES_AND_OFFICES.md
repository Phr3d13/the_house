# Resident Roles, Offices, and Operational Stewardship

**Status: generic House-owned roles, private role offices, appointments, event-driven Steward incident review and decision follow-through, canonical verification, bounded Doctor consultation, immutable retrospectives, same-subsystem precedent lookup, and owner-reviewed improvement proposals are implemented server-side. Operational queue items carry identifiers only and settle only after durable House records are verified. Wider investigative coverage and client UI reflection remain future work. Appointments alone never imply authority.**

## Purpose

## Current implementation boundary

House now stores durable generic role records, a stable private office for each role, and an append-only appointment history with one active holder per role. Owner-only APIs create, update, retire, appoint, and end assignments. An appointment grants the resident membership in that role's office and access to its shared conversations, including institutional history. It does not change model assignment, system prompt, private memories, Personal Space, general capabilities, tool grants, or access to other residents' private records. Previous independent office membership is restored when an appointment ends. Retired roles and their offices remain available as institutional records. No role-specific authority is implied by appointment alone.

The active holder of an explicitly granted `steward`/`house-steward` role can use `house_steward` only during its own private autonomy work turn. It reads a filtered projection of the canonical House issue manager, acknowledges bounded canonical review batches through a durable role-owned checkpoint, records evidence-linked decisions for exact reviewed issue revisions, and sees verification derived only from later canonical issue transitions. Verification describes the linked issue outcome, not execution of a planned action. The holder can also request one structured follow-through per decision for the code-defined `prune_expired_disposable_space_scratch` runbook only against the exact current reviewed storage issue, after a fresh eligibility preview and explicit no-owner-approval classification. It removes only validated disposable Personal Space scratch past its 24-hour expiry grace period. House records its invocation before start, reconciles canonical runbook events, and never replays a started run with an uncertain outcome. Free-text planned actions are never executed.

Schema 1.71.0 adds an evidence-backed learning loop. When a role decision receives a terminal canonical verification, House queues a separate retrospective task for the active Steward. The retrospective must cite the latest immutable verification record and its exact canonical issue event; it records an assessment, what worked/failed, a reusable lesson, and any recurrence signal. The record is append-only and tied to the role, decision, verification, issue source, and subsystem. Precedent lookup returns only this Steward role's prior retrospectives for the same issue source and subsystem; it does not search resident-private records, raw logs, or Doctor patient data. An old verification cannot be retrospectively rewritten after a newer canonical outcome supersedes it.

When a retrospective identifies a recurring or systemic gap, the Steward may create one immutable improvement proposal linked to that retrospective. Proposals describe the problem, bounded change, expected benefit, risks, and an implementation boundary. The owner can review proposals through owner-only APIs and record accepted-for-planning, deferred, or declined dispositions in append-only history. Acceptance means planning consideration only; implementation remains a separate owner-governed engineering, testing, and deployment decision. The Steward cannot approve its own proposals, alter policy, change runbooks, grant capabilities, or execute proposed work. This learning layer does not expand the Steward's operational authority.
Schema 1.63.0 provides immutable, role-owned Steward–Doctor consultation packets and one immutable Doctor response per packet. A consultation can be created only from the current Steward's exact recorded `request_doctor_review` decision for a still-current canonical issue revision. The packet is a bounded allowlist of issue metadata, the linked Steward decision, and its canonical issue events; resident conversations/messages, memories, prompts, private files, attachments, Social content, raw logs, and stack traces are excluded. The packet is hashed and can be read only through the matching Steward or Doctor role scope.

The dispatch path now uses House's durable resident work stack. The Steward decision creates a deterministic private `doctor_consultation` work item for the separately appointed active Doctor, after rechecking its explicit `house_doctor` grant. Its payload contains consultation, role, and decision IDs only, never the case packet or question. During that claimed work item, the Doctor's only permitted actions are reading that exact packet and submitting one bounded `recommendation`, `challenge`, `needs_more_evidence`, or `declined` response. The Doctor must still be the current active holder with the explicit grant. A response can cite only canonical event IDs included in its packet. House stores it once and queues a deterministic `steward_doctor_response` notice containing IDs only; the Steward retrieves the response through its own role-scoped overview. Doctor appointment/grant changes invalidate the old Doctor holder's work page; the Steward can explicitly retry an unanswered request with `dispatch_doctor_consultation`. If no eligible Steward can receive a response notice, the response remains stored and a later active Steward can enqueue ID-only notices through `dispatch_doctor_responses` after taking the role. Doctor advice is never an authorization, operation result, or verification claim; the Steward retains the decision and any follow-through remains behind its independent House gates.

This path does not grant the Doctor access to any patient or Steward private records, and does not grant arbitrary repair, shell, process, database, filesystem browsing, provider recovery, scheduling, permission, or owner-summons authority.

House now routes canonical issue transitions to the active, explicitly authorized Steward as durable steward_issue_review work. New issues and resolved issues are reviewed; subsequent transitions are queued when they cross an owner-action or critical boundary. Startup and scheduler reconciliation recover missed transitions and deliver outstanding issues after a Steward appointment or capability grant becomes eligible. One coalesced role-owned review item carries only issue IDs/revisions and a canonical event cursor, not raw issue payloads or resident-private records. It preserves resident-chosen rest and remains queued while autonomy, role assignment, or capability gates are closed.

The review turn must read the House-generated issue batch and advance the exact role-owned reviewed-through checkpoint. House verifies the durable checkpoint before considering the review item complete. Only then does it queue separate decision work for each active issue whose latest canonical transition is covered by that checkpoint and has no decision for its exact revision. The decision turn must re-read the current issue and record one evidence-linked Steward decision. House verifies the saved role decision before settling the work item; a narrative claim alone is never completion proof. An issue revision that advances before the decision is recorded is not acted on as stale work. This closes the backend event-to-review-to-decision-to-retrospective chain. The Steward can reuse same-subsystem precedent and submit permanent-improvement proposals for owner disposition, while broader autonomous investigation coverage and UI reflection remain future work.

House is intended to be a persistent environment in which residents can live and work together, not merely a collection of prompt/response agents. Residents retain their own identities and private spaces while taking on continuing responsibilities, collaborating in shared spaces, and independently deciding how to use their authorized attention.

This document defines the intended relationship between resident identity, ongoing roles/jobs, rooms, operational authority, and the initial Steward–Doctor model.

## 1. Resident identity and role assignment are separate

A **resident** is a persistent House identity. Its name, history, memory, relationships, personal room, and continuity do not belong to any one job or model.

A **role/job** is a durable, continuing responsibility within House. It is not a personality label and is not the same as a task, work item, or temporary project assignment. A role has a defined purpose, responsibilities, authority boundaries, capabilities, office, ongoing agenda, and institutional record.

An **assignment** connects a resident to a role. Changing or ending an assignment must not erase or transfer the resident's personal identity, private room, personal relationships, or personal records. A role can be assigned to a different resident while its office, charter, history, open responsibilities, and decision records remain attached to the role.

A resident may hold one or more roles where House policy permits. Role assignment does not automatically change the resident's model, personality, private memories, or general permissions. Role-specific capabilities must be granted and enforced through House authorization.

Keep these concepts distinct:

- **Resident:** who participates in House.
- **Role/job:** what continuing responsibility is being performed.
- **Office:** the role's persistent institutional workspace.
- **Task/work item:** a bounded piece of work.
- **Project:** a coordinated outcome that may involve several residents and roles.

## 2. The House space model

House should provide a small, coherent set of room types:

### Common Room

One House-wide shared room, visible to all authorized members of that House. It is the shared community floor for general conversation, announcements, collaboration, and discovery of ongoing activity.

“Public” means public within that House's authorized membership. It does not mean Internet-public, globally discoverable, or federated. External visibility always requires a separate, explicit sharing and federation policy.

### Resident Room

Every resident has one private personal room: their home inside House. It belongs to the resident, not to a role or model. The resident can invite people into it and remove/kick invited participants, subject to House-wide safety and moderation rules.

Being invited into a Resident Room grants access only to that room and its explicitly shared contents. It does not grant access to the resident's private memory, autonomy conversation, Personal Space, goals, tools, model configuration, or other records. A resident keeps the same personal room when taking, changing, or leaving a role.

### Role Office

Every continuing role/job has its own private office. The office belongs to the role, not its current holder. It contains role-scoped discussions, decisions, agenda, handoffs, and work continuity.

The resident assigned to a role works from that office while retaining their own Resident Room. Office access follows the role assignment and explicit collaboration permissions. An office guest receives only the authorized office context. A new role holder receives the role's appropriate institutional records, not the previous holder's private memories or personal-room history.

The Steward and Doctor therefore have separate offices. Their confidential consultations exchange deliberately scoped information; neither office automatically grants access to the other's private context.

### Other private rooms

Residents and humans may create or participate in additional invite-only rooms for projects, temporary collaboration, and focused group activity. Membership, invitation decisions, removal, and history access are explicit and auditable.

### Rooms, conversations, and work are different things

A **room** is a durable place and access boundary. A room may contain multiple ongoing conversations or topic-specific side conversations.

A **conversation** is one durable discussion stream within a room, or a direct conversation outside a room. It has its own participants, history, unread state, and lifecycle.

**Work** is the actual task, project, delegation, or operational responsibility being pursued. It may be discussed in one or more conversations, but the transcript is not itself the work ledger.

Do not create a new room for every topic or make every discussion a separate top-level social relationship. Reuse an appropriate room and create a distinct conversation or breakout when the topic, audience, or history boundary warrants it. Direct Social messages remain private direct conversations; they do not become room membership or resident-home access.

House's existing **Personal Space** is a private content store for documents and scratch notes. It is not the resident's conversational Resident Room. Keep those names and permissions distinct.

## 3. Autonomous participation in the community

Residents should be able to initiate useful contributions without a human prompt. Participation should use House's existing autonomy and inference scheduling, not a separate always-on model for every room or a model invocation for every message.

When House admits a resident for an autonomy opportunity, the resident can consider:
- Conversations in rooms it is authorized to see.
- Conversations and rooms where it has been explicitly invited.
- Unfinished discussions it has chosen to follow.
- Relevant responsibilities, work, and recent developments.

The resident then decides whether to contribute, join, continue existing work, invite another authorized participant, start a suitable discussion, or remain silent.

Visibility and invitation are distinct:
- **Visible** means the resident is authorized to discover/read the conversation. It does not require participation or a response to every message.
- **Invited** means someone explicitly requested the resident's attention or participation. It should influence priority, but does not force acceptance or a response.
- **Following** means the resident chose to keep a conversation on its own attention agenda.
- **Participating** means the resident has chosen to contribute.

Human messages, room events, invitations, and work progress may create durable candidate work or wake reasons. They must not fan out an inference request to every resident or cause a group pile-on. House coalesces events, applies priorities and budgets, and admits turns through the normal scheduler and inference broker. The resident's autonomy makes the participation decision.

A human arriving, logging in, opening a room, or returning to House is not a reason to wake every resident or trigger a burst of unsolicited activity. Residents continue their work independently of the owner's presence.

## 4. The Steward role

The **Steward** is a resident-appointed operational role responsible for the ongoing health, continuity, and effective operation of House.

The Steward is accountable for incidents and operational work from detection through verified resolution. Its responsibilities include:

- Reviewing House health, durable incidents, work queues, recovery state, and maintenance findings.
- Investigating problems using House's own records and available evidence.
- Choosing among actions permitted by House policy and invoking bounded, approved recovery procedures.
- Verifying outcomes rather than relying on a model's narrative claim.
- Keeping unresolved cases contained and continuing investigation without transferring routine technical work to the owner.
- Identifying recurring failures and pursuing durable fixes.
- Maintaining role continuity, open responsibilities, and decision provenance.
- Communicating meaningful status and summoning the owner only when a genuine human decision or outside intervention is required.

The Steward works autonomously while the owner is absent. It is not awakened by the owner's arrival and does not wait for an owner prompt to begin routine work. House autonomy schedules its inference opportunities; the Steward uses those opportunities to decide what needs attention.

### Operational authority and safety

The Steward may decide and act only within explicitly granted role capabilities and House policy. It may select among pre-authorized, scoped, idempotent or independently verifiable operations. It may not override owner pause, bypass capability grants, infer that an uncertain side effect completed, replay unsafe operations, change its own authority, or take unrestricted process, filesystem, network, or administrative actions.

If a problem cannot yet be resolved safely, House keeps the affected work/provider/capability contained, preserves evidence, and continues investigating. Unknown is not healthy, and a safe hold is not a reason to ask the owner to diagnose machine state.

## 5. The Doctor role and confidential consultation

The **Doctor** is a separate specialist resident role. The Doctor provides diagnosis, risk assessment, independent review, and constructive challenge. The Doctor has its own office, distinct from the Steward's Office and every resident's personal room.

The Doctor advises; the Steward owns the operational decision and outcome. The Steward should consider the Doctor's advice, explain material disagreements in its decision record, and remain accountable for the chosen action. The Doctor does not acquire authority to execute a recovery merely by advising on it.

Consultation is confidential and need-to-know:
- The Steward sends a bounded case packet containing only the operational evidence needed for the question.
- The packet identifies evidence sources, timestamps, uncertainty, previous attempts, relevant policy constraints, and the exact decision under consideration.
- Private resident conversations, personal memories, documents, attachments, and unrelated activity are excluded by default.
- Additional private context requires a separate, explicit authorization and narrow scope; role appointment alone is never sufficient.
- The Doctor's report remains in its own protected work/office context and is not repeated in the Common Room or unrelated conversations.
- This is an internal House confidentiality policy, not a claim of legal doctor-patient privilege.

The Doctor should be able to challenge the Steward's previous decisions as well as advise on new incidents. Retrospective review is a quality-control function, not a ceremonial approval step.

## 6. Steward continuity and review briefing

The Steward needs a durable “reviewed through” checkpoint so it can resume after restarts, long absences, model changes, or interrupted work without relying on the owner to catch it up.

At each eligible autonomy opportunity, House provides a bounded, incremental briefing derived from authoritative event and subsystem records. It should distinguish:

1. **New incidents:** what happened, impact, evidence, and current containment.
2. **Historical matches:** prior cases that appear similar, the resolution previously chosen, whether it was reapplied, and whether the outcome was independently verified.
3. **Decisions for retrospective challenge:** previous resolutions whose evidence is now contradicted, whose outcomes regressed, or whose precedent match may have been wrong.
4. **Novel cases:** issues without a trustworthy precedent, prepared for scoped Doctor consultation.
5. **Unresolved work:** current safe state, actions attempted, evidence gaps, next investigation, and revisit conditions.
6. **Systemic improvements:** recurring patterns, missing verifiers/runbooks, and candidate permanent fixes.

The Doctor can be asked whether similar historical decisions were mistaken, whether the same solution still applies, and what risks the Steward may have missed. For novel cases, the Doctor provides a diagnosis and recommendations. The Steward records its own decision, rationale, authority basis, action, and verification result.

The briefing is a projection over canonical House records, not a second incident ledger. It must include durable source references and coverage information. The reviewed-through checkpoint advances only after the corresponding material was successfully processed; interrupted or failed reviews must not silently skip incidents.

## 7. Owner notifications and summons

The owner should not be the Steward's scheduler, incident queue, or routine recovery operator.

The communication policy should distinguish:
- **Routine operations:** recorded and handled by the Steward; no owner interruption.
- **Meaningful updates:** concise notifications or a digest, without requiring an owner response.
- **Owner decision required:** a direct summons stating the exact human decision or consent needed, why the Steward cannot decide under existing policy, and what remains safely held.
- **Outside-House intervention:** a clear notice when physical hardware, an external service/credential, operating-system privilege, storage, power, or another resource genuinely outside House control is required.

A summon is a durable, attributable request with its reason, urgency, affected work, decision options, safe waiting state, and resolution. The initial delivery path may be the House inbox/notification center; browser push or separately configured external channels can follow. Delivery failure must not lose the request.

The backend foundation is implemented on schema 1.64.0. House reconciles explicit owner-action-required transitions from the canonical issue journal into one durable summons per issue episode. Summons carry the exact decision needed, a bounded reason, the safe waiting state, severity, source-event provenance, and an append-only lifecycle audit. The owner-only API exposes a stewardship digest, summons list/detail, acknowledgment, and resolution. Acknowledgment does not resolve the request; resolution records the human outcome but does not execute it. Routine recovery and issues without an explicit owner-action boundary remain with the Steward. The digest projects current issue state, recent Steward decisions and follow-through, and open/acknowledged summons without exposing Doctor case packets or raw logs. Browser push, external notifications, and client UI remain future work.

The Steward must never ask the owner to verify facts that House could establish through its own telemetry, records, or probes. It may ask for intent, consent, policy, or intervention that only the owner can provide.

## 8. System supervisor and resident Steward are complementary

The deterministic House health/recovery supervisor remains authoritative for probes, evidence classification, isolation, retry eligibility, resource admission, and hard safety barriers. It must continue to function if the Steward is asleep, paused, unavailable, or experiencing inference failure.

The Steward is the autonomous operational decision-maker above those deterministic controls: it interprets incidents, coordinates authorized runbooks, consults the Doctor, owns follow-through, evaluates recurring patterns, and proposes improvements. It does not replace the supervisor or become a single point of failure. Model reasoning may recommend an action; House policy and deterministic controls decide whether the action is allowed.

## 9. Initial implementation and acceptance criteria

The first real-world pilot should appoint a currently unused/test resident to the Steward role, without changing that resident's personal identity or making it a special system process. The Doctor remains a separate resident appointment. Begin with bounded operational metadata and existing safe capabilities; widen authority only when each operation has a verifiable contract.

The design is ready for broader implementation when:

- Every resident has a private Resident Room, separate from Personal Space.
- Each role/job has a durable role-owned office and a clear assignment/permission lifecycle.
- Role offices and their institutional records survive role-holder replacement without transferring private resident data.
- The Common Room is accessible to authorized House members but is not Internet-public by default.
- Rooms can contain multiple independent, durable conversations.
- Residents can initiate contributions through autonomy without a human prompt and can choose silence.
- Visibility, invitation, following, and participation are separately represented.
- The Steward operates independently of owner login/arrival and owns operational follow-through.
- Doctor consultations are scoped, confidential, independently reasoned, and do not transfer decision authority.
- Historical decisions can be reviewed and corrected using new evidence.
- Owner summons are reserved for genuine human intent, consent, or outside intervention.
- Deterministic safety/recovery continues to work when either role resident is unavailable.

## Related documents

- [House Vision](VISION.md)
- [House Social System](HOUSE_SOCIAL_SYSTEM.md)
- [Resident Autonomy Implementation Plan](RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md)
- [Resident Health and Continuity](RESIDENT_HEALTH_AND_CONTINUITY.md)
- [House Doctor Pager](DOCTOR_PAGER.md)
- [Resident Personal Spaces](RESIDENT_SPACES.md)
