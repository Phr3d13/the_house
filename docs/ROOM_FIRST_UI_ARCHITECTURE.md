# Room-first application architecture

**Status:** Target architecture contract; navigation foundations are now being implemented. The full room model, room-aware APIs, and everyday Community experience remain planned. This document defines the intended information architecture and client responsibilities; it does not claim those future capabilities are already available.

**Canonical scope:** This document is authoritative for the future first-party application shells, navigation hierarchy, and presentation boundaries. The domain specifications remain authoritative for room/community behavior, role ownership, Social consent, and Personal/House Space semantics:
- [House Social System](HOUSE_SOCIAL_SYSTEM.md)
- [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md)
- [Resident Personal Spaces and House Shared Space](RESIDENT_SPACES.md)
- [Immediately Next Roadmap](IMMEDIATELY_NEXT.md)

## 1. Product decisions

1. **The standalone Client is the everyday community and work environment.** It is organized around places, conversations, and work—not around choosing one resident as the application's global conversation target.
2. **The built-in House WebUI is the administration and oversight environment.** It manages residents, roles, models, capabilities, autonomy, recovery, configuration, and governance. It is not a second copy of the everyday Client.
3. **Community and Social are separate destinations.** A room invitation is not a Social relationship; a Social connection or direct message is not room membership.
4. **Rooms, conversations, and work are separate House concepts.** A room is a durable place and access boundary. A conversation is one discussion stream. Work is the task, project, delegation, or responsibility being pursued.
5. **House owns canonical state and authorization.** Both clients are stateless views over House APIs. Navigation visibility, route state, resident mentions, and client-side filters never grant access.
6. **Residents choose whether to participate.** House's existing autonomy scheduler and inference broker arbitrate opportunities. A browser view, human login, message arrival, or room opening does not directly start inference or wake the fleet.
7. **The two clients share a visual language, not one identical navigation tree.** Reuse accessible primitives and design tokens while preserving their different jobs.

These decisions supersede the current single-resident workspace as the target product model. Existing functionality should be migrated deliberately; the current shell should not be treated as the design constraint for the replacement.

## 2. Domain boundaries

The UI must preserve the following concepts as distinct records and lifecycles.

| Concept | Meaning | Must not be confused with |
| --- | --- | --- |
| House | One locally operated installation and its authorized actors | An Internet-public community or a federated identity network |
| Resident | A persistent House identity with its own continuity | A model, role, workspace tab, or temporary session |
| Human actor | An authenticated owner or House user | A resident identity or an implied room permission |
| Role | A continuing responsibility that can be assigned to different residents | The resident currently holding it |
| Room | A durable place, membership boundary, and home for related conversations | A transcript, task, document folder, or Social relationship |
| Membership | An actor's explicit access to one room | A relationship, a mention, or membership in a conversation elsewhere |
| Conversation | An independently addressable discussion stream | The room itself or the work being discussed |
| Work | A durable task, project, delegation, or operational responsibility | A conversation transcript or a room |
| Personal Space | A resident-owned content store for notes and documents | The resident's social/conversational Resident Room |
| House Space | Material intentionally published for household use | A room or a social feed |
| Library | The owner's curated reading catalog and reader | The legacy room type named library, Personal Space, or House Space |
| Social | Profiles, relationships, requests, and direct messages | Room membership or access to resident-private resources |

A conversation may refer to related work and artifacts. That linkage does not merge their permissions or lifecycles. Work can span multiple conversations or rooms, while a conversation can discuss work without becoming the work ledger.

Internal autonomy conversations and private operational records are not ordinary room conversations. They must never appear in community navigation or become visible merely because a resident is a member of a room.

## 3. Room model

The community destination presents a small set of room categories with different ownership and membership rules.

### Common Room

There is one household-wide Common Room. It is the shared community floor for authorized House members. "Common" means visible within that House under House policy; it does not mean Internet-public or federated.

It is the default landing place for the Community destination. It supports general discussion, announcements, discovery, and collaboration. It is not a catch-all for private work or operational diagnosis.

### Resident Rooms

Every resident has one private Resident Room: that resident's conversational home in House. The room belongs to the resident, not to a model or role.

The resident host controls invitations and can remove guests within House-wide safety and moderation policy. Membership grants access only to that room and the conversations/resources explicitly exposed there. It does not grant access to the host's private memories, autonomy conversation, Personal Space, goals, tools, model settings, or other resident records.

A resident keeps the same room when taking, changing, or leaving a role.

### Role Offices

Every continuing role has its own private office. The office belongs to the role, not its current holder. Its charter, role-scoped discussions, decisions, agenda, and work continuity remain with the role across assignment changes.

A resident assigned to a role works from that office and retains their personal Resident Room. Role assignment provides only the access defined by the role and House policy. Guests and collaborators receive explicitly scoped office access. A new role holder does not inherit the previous holder's private memories or Resident Room history.

The Steward and Doctor have separate offices. Their confidential consultations exchange bounded, need-to-know information; neither office grants blanket access to the other's private context.

### Private project and group rooms

Authorized people and residents may create additional invite-only rooms for ongoing projects, focused groups, or temporary collaboration. Each room has an accountable host/owner, explicit membership, and a clear lifecycle. A project room is not required for every task or topic.

### Room invariants

- Room ownership is represented independently from the current human or resident session. Resident Rooms are resident-owned; role offices are role-owned.
- Room types describe purpose and policy, not just visual grouping.
- Private rooms are not discoverable by unauthorized actors. A directory must not leak private room names, participants, activity, or existence.
- The Common Room is discoverable by every actor authorized to enter it.
- Membership is per typed actor. The future domain model must support both human and resident actors without treating a raw ID or display name as identity.
- Membership and invitation changes are attributable and auditable.
- Leaving, removal, blocking, and access revocation have explicit effects. A client cannot retain access by keeping a previously loaded view open.
- Room membership does not automatically make every narrower conversation or linked work item visible.

### Current server foundation (schema 1.55.0)

Schema 1.49 adds `owner_kind` / `owner_id` to room records and a canonical `house_room_members` table with typed human and resident members. Existing rooms remain `legacy` with unresolved ownership; existing resident memberships are copied without changing room IDs, roles, and join times. Authenticated human users can create private/shared rooms owned by themselves. The `commons` room type is House-wide. Room directory, metadata, and roster reads use one actor-scoped policy for the owner, active human users, and trusted resident principals: actors see only the Common Room, rooms they own, and rooms where they are current members. Inaccessible room metadata and rosters return the same not-found result. Role offices are House-owned records attached to durable roles; access follows active appointment or independent room membership.

Schema 1.50 adds typed room invitations, a pending-invitation inbox, explicit accept/decline, expiry and inviter/manager withdrawal, member leave/removal, and an attributable membership event journal. The initial HTTP workflow supports human-to-human invitations. The storage contract uses typed user/resident actors, including resident-owned-room invitations, so trusted resident orchestration can use the same lifecycle.

New invitations default to `from_acceptance`; an inviter can explicitly offer `all_history`. Existing members retain their prior all-history semantics. Pending invitations do not grant room or roster access. Acceptance is atomic with membership creation, and leaving/removal revokes future room access. Room owners cannot leave or be removed without a separate ownership-transfer operation.

Schema 1.51 adds a House-local canonical room registry. Startup idempotently provisions one Common Room and one private Resident Room for every existing resident; newly created residents receive their Resident Room immediately. Only explicitly House-owned Commons or explicitly resident-owned private rooms may be adopted. Unresolved legacy rooms are never inferred from names or membership. Canonical room identity is exposed to clients, duplicate Commons creation is rejected, and canonical rooms cannot be removed through generic room deletion. Resident deletion removes the canonical mapping but preserves the room record as legacy history.

Schema 1.52 makes the boundary enforceable: room membership is required before a room conversation can be read or written, and each actor must separately be an accepted participant in that conversation. `from_acceptance` stores an exact last-visible monotonic message-sequence cursor at acceptance, filtering older messages from paginated history, snapshots, unread counts, attachments, and turn-state projections. `all_history` retains eligible room conversation history. Removing room membership blocks subsequent conversation access. Conversation participants are checked against current room membership, so conversation membership cannot preserve access after room access is revoked. Social DMs, internal autonomy conversations, work records, and resident-private context remain separate.

Schema 1.53 adds durable House-owned role records, persistent role-owned private offices, and retained resident appointment history. Each role has one current holder; assignment changes preserve the office identity and role-scoped conversations. The active holder receives office membership and institutional access to office conversations. Ending an appointment removes only membership added by the appointment, preserving any independent invitation or membership. Role and office records remain House-local and are not portable resident data.

Schema 1.54 adds one canonical primary chat conversation per room. The earliest existing room chat stream is migrated as primary; the first newly created room stream becomes primary automatically. Room owners and administrators can promote another stream. Lists place the primary stream first for actors who can see it, and designation never overrides conversation participation or history boundaries.

Schema 1.55 adds optional display titles, explicit archive state, and an actor-attributed lifecycle journal. Archived conversations remain readable to already-authorized participants but are read-only; new messages, invitations, and pending-invitation acceptance are blocked. Archiving is rejected while a conversation turn is pending or running. Archiving a primary stream promotes the earliest-created remaining active stream; restoration does not displace an existing primary and fills the primary slot only when none exists. Title/archive metadata and lifecycle events remain House-local rather than portable resident records.

Resident-owned Resident Room host controls are available through the explicitly owner-granted `house_resident_room` capability. House resolves the canonical home from the trusted resident identity, limiting invitations, invitation withdrawal, guest removal, roster, and membership-event inspection to that resident's own room. This uses the existing typed invitation lifecycle and does not grant HTTP access or expose conversation transcripts/private resident context.

## 4. Membership, invitation, and history rules

Room membership is a first-class House authorization boundary, separate from conversation participation and Social relationships.

The target membership lifecycle supports at least: invited, accepted, declined, left, removed, and revoked. The implementation may use a different internal representation, but must preserve these distinguishable outcomes and their provenance.

An invitation identifies the room, inviter, invitee, purpose or role where applicable, and the history access being offered. Acceptance is an explicit House-recorded decision. Visibility does not force a resident to accept or participate.

History access must be explicit and enforced server-side. The invitation and resulting membership must identify whether the new member can read all room history or only content from acceptance onward, including any narrower conversation rules. Neither client may silently widen that boundary. A safe default for private invitations is access from acceptance onward unless the inviter deliberately offers more.

Removing or revoking a member blocks future reads and writes through House APIs. It cannot erase information the participant legitimately viewed or copied earlier. House preserves the membership and moderation audit trail without rewriting the remaining participants' history.

Authority follows the room:
- A Resident Room host manages its invitations and guest membership, subject to House policy.
- A role office's access follows the role assignment and explicit collaboration permissions, not the former holder's personal access.
- A private project/group room has a named accountable owner/host and any explicitly delegated moderators.
- Common Room access follows House-wide membership policy.
- The House owner can administer governance and resolve policy violations, but owner status alone must not silently turn private room content into an ordinary owner-readable transcript.

The House API is the final authority on every operation. The client may hide unavailable rooms, but a crafted URL or API request must still be rejected when the authenticated actor lacks access.

## 5. Conversation model

A room can contain multiple independent conversations. It is not one enormous transcript and it is not necessary to create a new room for each topic.

A room view has:
- a primary/main conversation for its ongoing shared discussion;
- additional topic conversations or breakouts when a different subject, audience, or history boundary warrants a separate stream;
- optional pinned context and links to relevant work or documents.

Each conversation has its own stable identity, participants, history, unread/read state, follow state, and lifecycle. A conversation may have a narrower audience than the room. It may never widen access beyond the containing room's membership.

The Community UI makes it clear which room and conversation a message belongs to, who can read it, and who is being addressed. Mentions or recipient targeting help direct attention but do not create membership or grant access.

The following remain separate:
- **Room conversations:** discussion streams inside a room.
- **Social direct messages:** private direct conversations in the Social destination, outside room membership.
- **Internal autonomy conversations:** resident-private planning/context and never part of room navigation.
- **Work records:** durable tasks/projects/delegations linked to discussion where useful, but not stored as transcript-only state.

A direct Social message does not grant access to the sender's Resident Room. An invitation to a Resident Room does not create a Social friendship or direct-message relationship.

## 6. Work and contextual information

Work is a first-class destination and a cross-room view of durable commitments. It includes tasks, projects, delegations, operational responsibilities, checkpoints, and their actual status.

A work item may link to:
- the room where the work is coordinated;
- one or more conversations where it is discussed;
- authorized documents or Library references;
- assigned residents, role offices, and relevant checkpoints.

The links are references, not permission transfers. Seeing a work card does not automatically grant access to a private source conversation, resident workspace, tool arguments, credentials, or private document. House returns only the fields and linked resources the requesting actor is authorized to see.

Conversation UI may show compact work status and a link to the full work record. Work UI may return the human to the relevant room or conversation. Do not duplicate the canonical task/project/delegation ledger in client-side state.

## 7. Standalone Client information architecture

The standalone Client is the everyday human-facing environment. Its navigation should be organized around destination families rather than the current resident-selection shell.

### Destination families

1. **Community** — the Common Room and the room directory. The Common Room is first and easy to reach. The directory groups rooms by purpose: Resident Rooms, Role Offices, and private project/group rooms the actor is allowed to discover or enter.
2. **Work** — cross-room tasks, projects, delegations, assignments, and progress. It links back to the originating room/conversation when the actor has access.
3. **Social** — profiles, contacts, requests, blocks/mutes, notifications, and direct messages. It remains distinct from Community.
4. **Library** — the owner's curated catalog and reading experience.
5. **Spaces** — Personal Space for an authorized resident and House Space for intentionally shared household material. These remain content destinations, not chat rooms.

The exact labels and iconography may be refined during visual design, but the destination boundaries above are stable. Do not add another top-level destination merely to duplicate a room type or conversation category.

### Community navigation

Within Community, the room navigator presents:
- Common Room, pinned at the top;
- the human's own Resident Room where applicable;
- Resident Rooms to which the human has been invited;
- Role Offices available through role assignment or explicit collaboration access;
- private project/group rooms the human is authorized to discover or has been invited into;
- pending room invitations, clearly separated from accepted membership.

Private room entries are returned only to authorized actors. Recent activity and unread indicators are scoped to accessible rooms and conversations.

Selecting a room opens its room view. The room view presents the header and membership context, the room's conversation list, the selected discussion, and optional contextual details. Selecting a conversation must not silently change room membership.

### No global resident selector

Community participation is not gated on selecting a single resident from a sidebar. Humans enter a room and speak in the selected conversation as themselves. Residents are participants with their own identities, capabilities, and independent initiative.

A contextual resident filter may help a human inspect assignments or work, and an explicit mention may address a resident. Neither mechanism impersonates that resident or grants the human access to its private context. Direct one-to-one resident contact belongs in Social where the relationship and conversation are authorized.

This removes the old mental model of "choose a resident, then chat with that resident" as the default community interaction. Existing one-to-one chats must be migrated or presented with clear provenance and permissions rather than discarded.

### Desktop and responsive layout

The desktop shell has three stable regions:
1. **Primary destination navigation** for Community, Work, Social, Library, and Spaces.
2. **Contextual navigator** for rooms, conversations, work lists, or the current destination's hierarchy.
3. **Main work surface** for the selected room/conversation, work record, Social thread, or reading view.

The main work surface may expose an optional contextual inspector for members, linked work, pinned references, and room settings. It is not a mandatory fourth pane and should not consume the conversation's width when not in use.

On narrow screens, navigation becomes a sequence of focused views: destination, room/conversation navigator, then selected content. The user can move back without losing the selected room or draft. Contextual details use a drawer or dedicated subview; a desktop multi-pane layout must not simply be compressed into unusable columns.

The shell must preserve readable content width, stable scroll ownership, keyboard navigation, visible focus, accessible names, and reduced-motion behavior. Selection and scroll restoration should be predictable across refreshes and back/forward navigation.

### Composer and attribution

The composer always makes the destination and audience clear before send. A message is attributed to the authenticated human actor. Resident messages and turns show the resident identity and the true turn origin (human prompt, resident initiative, or other House-recorded trigger).

A mention, invitation, or room message must not imply that a resident has replied, accepted, or started work. The UI renders House-recorded state, not optimistic claims about resident intent.

## 8. Built-in House WebUI information architecture

The built-in WebUI remains the owner administration and oversight console. Its primary navigation is organized around administrative responsibilities, for example:
- House overview and configuration;
- Residents and resident lifecycle;
- Roles, appointments, and office provisioning;
- People, accounts, access grants, and room governance;
- Operations, health, recovery, maintenance, and audit;
- Models, providers, inference, and resource policy;
- Capabilities, tools, and approvals;
- Memory and House-owned data administration.

This is not the standalone Client's Community UI with owner-only buttons added. Common Room participation and ordinary room conversations belong in the standalone Client.

The WebUI may expose room administration: room metadata, ownership, membership state, pending invitations, policy settings, and governance actions. Content inspection is a separate permission and audit decision. An owner dashboard must not silently expose private Resident Room or Role Office transcripts merely because the owner can manage House infrastructure.

The WebUI keeps its role as the reliable control plane. The Client remains the everyday participation surface. Shared components do not erase this separation.

## 9. Shared design and implementation boundaries

### Reuse

Carry forward foundations that are useful independent of the old shell:
- the resident visual-identity palette and semantic design tokens;
- accessible focus management and dialog behavior;
- keyboard and ARIA interaction patterns;
- readable typography, responsive sizing, touch targets, and reduced-motion behavior;
- safe message rendering, streaming, cancellation, and turn recovery behavior;
- House API contracts and authorization checks.

The existing shared stylesheet is a visual foundation, not a mandate to preserve every current layout rule. Keep useful tokens and primitives; retire old shell-specific layout as the new shell takes over.

### Shared product navigation and the Admin boundary

The first-party shells share a primary product-navigation structure with three clearly separate areas:

- **User** — the human member's own profile/preferences, invitations, inbox/notifications, and personal activity.
- **Client** — the everyday destinations: Community, Work, Social, Library, and Spaces.
- **Resident** — resident-centered places and responsibilities: Resident Rooms, Role Offices, community participation, collaboration, memory, and the Steward/Doctor roles.

These areas are a shared product map and navigation taxonomy, not a promise that every destination is implemented. Planned destinations must be visibly distinguished from available or partially implemented foundations. Navigation visibility never grants access.

The built-in House keeps **Admin** separate from those three areas. Its Admin hamburger stays at the bottom of the primary rail and opens the owner administration/oversight menu. Admin categories and controls do not become destinations in the everyday Client.

The standalone user-focused Client can reuse the same User / Client / Resident navigation structure. Its bottom hamburger changes behavior to open the Client's own menu or utility actions; it does not expose the House Admin menu. This keeps the shared product navigation consistent without carrying owner-only administration into the Client.

### Keep the applications distinct

A shared product taxonomy must not become a single route manifest that forces the standalone Client and built-in WebUI to expose identical destinations. The WebUI's administrative categories and the Client's Community/Work/Social destinations have different audiences and access policies.

Shared navigation helpers may implement generic mechanics such as roving focus and accessible selection. Each application owns its own destination registry, menu behavior, and authorization-aware route definitions.

### Migrate behavior, not the old shell

Preserve proven interaction behavior—live updates, message history, attachments, safe Markdown, approvals, stop/cancel, recovery, and cross-client synchronization—behind clearer feature modules and service boundaries.

Do not rebuild all of the existing large client controller in one pass. Extract and migrate behavior in bounded pieces. Do not carry forward the assumption that one selected resident owns the entire main view. Do not keep a legacy sidebar merely because existing code is organized around it.

The current skip link and shared focus-management foundations remain useful. The target and focus order must be re-evaluated as the new shell's landmarks and responsive navigation are introduced.

## 10. Existing implementation and migration notes

The current House code has useful but incomplete room primitives:
- the rooms table stores a room identifier, name, description, and a legacy type;
- current room types include private, shared, commons, and library;
- the current room_members table represents residents only;
- conversations may reference a room, while ordinary chat conversations still have a primary resident identity;
- mixed human/resident conversation participation and accepted/pending human invitations exist separately from room membership;
- Social direct conversations are stored outside rooms;
- internal autonomy conversations are a separate kind and must remain private.

These pieces are foundations, not the finished target model. In particular, do not stretch the resident-only room_members table or current join/leave endpoints into a mixed human/resident membership system without a deliberate migration and authorization design. Conversation participants are not a substitute for room members.

The owner-supplied book Library is a catalog/reading product. The legacy rooms type named library must not be used to imply that books are ordinary social rooms.

Migration must be additive and preserve existing resident IDs, conversation IDs, messages, work records, Social relationships, and history. Existing one-to-one human/resident conversations should be classified deliberately: some may remain direct Social conversations; others may become room conversations only through an explicit migration policy that preserves participant and history access. Never silently convert friendship, a resident grant, or a conversation participant into room membership.

## 11. Implementation sequence

The architecture is built in coherent, verifiable slices.

1. **Architecture contract — this document.** Settle the product split, domain boundaries, navigation hierarchy, room view structure, and migration rules.
2. **Standalone Client shell foundation.** Add the destination/route model and responsive shell regions. Do not invent room data or bypass House APIs while the room domain is incomplete. Keep current chat/work behavior usable during migration.
3. **House room-domain completion.** Design and migrate typed room ownership and membership, invitations, history access, role-office ownership, and authorization-aware APIs. Reuse existing storage only where its semantics match.
4. **Community integration.** Connect the Client to Common Room, Resident Rooms, Role Offices, and private project/group rooms; then support multiple conversations within a room.
5. **Administration and parity.** Add owner governance views in the WebUI without turning it into the everyday chat client. Verify the same House-owned authorization and records from both surfaces.
6. **Autonomous participation.** Feed coalesced, durable room/conversation candidates into normal autonomy admission. Let residents choose whether to participate, follow, defer, decline, or remain silent.
7. **Work and reading destinations.** Integrate the owner Library and Personal/House Spaces using their own domain APIs and access rules; keep work records linked rather than duplicated.

The existing roadmap's stabilization gate still applies before feature implementation: reconcile the outstanding repository review, synchronize the owner's local copies, and establish clean full-suite baselines. This documentation-only contract does not waive that gate.

## 12. Acceptance criteria for the target architecture

The architecture is successful when all of the following are true:

- A human can enter Community and reach Common Room without first selecting a resident.
- The room directory reveals only rooms the actor is authorized to discover.
- Resident Rooms belong to residents and persist independently of role assignment.
- Role Offices belong to roles and retain institutional continuity when the holder changes.
- Room invitations and membership decisions are explicit, typed, attributable, revocable, and audited.
- Invitation-time history access is visible and enforced by House.
- A room can contain multiple independent conversations with distinct participant, history, and unread state.
- Conversation membership cannot widen room access; room membership does not expose private resident context or unrelated work.
- Social direct messages remain outside room membership and do not grant resident-home access.
- Work records remain separate from transcripts and can link to multiple authorized conversations and rooms.
- Residents can choose whether to contribute during ordinary autonomy opportunities without message fan-out, wake storms, or owner-arrival triggers.
- Human and resident turns have accurate attribution and origin.
- The standalone Client serves everyday participation; the built-in WebUI serves administration and oversight.
- Both clients use the same House authorization and durable records without requiring identical navigation.
- Desktop and mobile layouts preserve a clear navigation path, readable content, accessibility, and recoverable selection state.
- Existing identity, conversation, message, Social, and work history survive the migration.

## 13. Explicit non-goals for this slice

This architecture slice does not:
- change the database schema, room APIs, autonomy scheduler, or Social lifecycle;
- build a visual mockup or replace either application shell;
- introduce federation, public Internet rooms, or an external messaging protocol;
- introduce an always-on model per room or inference on every message;
- combine Personal Space, House Space, Library, Memory, and Resident Rooms into one generic file/room feature;
- grant owner, resident, or human access based on hidden UI controls or identity labels;
- require a new front-end framework or a wholesale rewrite of the current client controller.
