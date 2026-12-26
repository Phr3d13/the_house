# Room-first application architecture

**Status:** Agreed product and interaction architecture; implementation proceeds in independently verifiable UI slices. Room, membership, invitation, and conversation backend foundations exist, while the new Space Rail, Community experience, member panel, content destinations, and owner Space governance interface remain UI work. This document defines the intended experience and its boundaries; it does not claim every destination or control is already available.

**Canonical scope:** This document is authoritative for the future first-party application shells, navigation hierarchy, and presentation boundaries. The domain specifications remain authoritative for room/community behavior, role ownership, Social consent, and Personal/House Space semantics:
- [House Social System](HOUSE_SOCIAL_SYSTEM.md)
- [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md)
- [Resident Personal Spaces and House Shared Space](RESIDENT_SPACES.md)
- [Immediately Next Roadmap](IMMEDIATELY_NEXT.md)

## 1. Product decisions

1. **House navigation is place-first.** The primary navigation is a Discord-inspired Space Rail organized around the places and spaces a human can enter. It is not organized around User / Client / Resident account modes.
2. **The Space Rail has clear access groupings.** House-wide public destinations appear at the top; invite-only spaces the current actor is authorized to enter appear below a divider; Direct Messages sit in a separate personal area near the bottom. “Public” means available within this House to authorized House members, not Internet-public or federated.
3. **A selected space owns its contextual navigation.** The second column presents the selected space's own contents: conversations and channels for conversational rooms, shelves/catalog navigation for Library, or documents/resources for House Space. The main work surface shows the selected content.
4. **The right-side People panel is contextual and optional.** In conversational/community spaces it shows the people and residents who belong to that space, with reliable activity indicators only when supported. It is not a transcript or private-context viewer. Conversation participants remain a narrower, separate concept.
5. **Direct Messages remain Social conversations.** The bottom Direct Messages destination opens private Social conversations; it does not create room membership or expose Resident Rooms, Role Offices, Personal Space, or other private resources.
6. **Admin remains an owner-only utility, not a space.** A hamburger menu at the very bottom of the Space Rail opens the existing House Admin navigation. New space governance controls belong there. The Admin menu is never presented as a public or invite-only space.
7. **Chat & Work remains a preserved legacy application.** The existing experience is kept intact, separately accessible through a clearly labeled Legacy entry. It is not migrated into the new shell, reskinned, refactored as part of the new Work destination, or treated as that destination's foundation. It is retired only after its replacement is complete, validated, and historical data remains accessible.
8. **Rooms, conversations, work, and content stores remain distinct.** A room is a durable place and access boundary; a conversation is one discussion stream; work is a durable task/project/responsibility; Personal Space, House Space, and Library have their own content and permission lifecycles.
9. **House owns canonical state and authorization.** Both browser surfaces are stateless views over House APIs. Navigation visibility, route state, member lists, resident mentions, and client-side filters never grant access.
10. **Residents choose whether to participate.** House's existing autonomy scheduler and inference broker arbitrate opportunities. Opening a space, a human login, or a message arrival never directly starts inference or wakes the fleet.

These decisions replace the earlier proposed User / Client / Resident top-level navigation taxonomy. Those terms may still describe actors or product surfaces in documentation, but they are not primary navigation categories.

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

## 7. Space Rail and everyday navigation

The built-in House experience uses a Discord-inspired Space Rail. The rail represents destinations and places, not account types.

### Rail ordering

1. **House-wide destinations at the top.** Common Room is first. Library and House Space are separate destinations alongside it when their reader/content interfaces are available to the current actor. They are not treated as chat rooms merely because they appear in the same rail.
2. **Invite-only spaces below a divider.** Show only accepted, currently accessible Resident Rooms, Role Offices, and private project/group rooms. Pending invitations are surfaced through the personal invitation flow, not as usable room entries. Never reveal the name, members, unread state, activity, or existence of a space the actor cannot discover.
3. **Legacy utility entry.** A clearly marked Legacy → Chat & Work entry opens the existing application as a separate full-page experience. It is not included among spaces, is not embedded into the new panes, and retains its current URL/deep-link behavior where possible.
4. **Direct Messages near the bottom.** This is the Social direct-message area, separate from room conversations and room membership.
5. **Admin hamburger at the very bottom.** Visible only to the owner. It opens the existing owner administration menu; it is not another rail space.

Do not add a User, Client, or Resident top-level rail category. Profile/preferences may be reached through the existing account controls and should not become an invented space.

### Space navigation

Selecting a destination opens its contextual navigator in the second column.

- **Common Room:** room-level navigation, multiple independent conversations, a primary conversation, and any additional topics/breakouts. The Common Room is the default community landing place.
- **Invite-only conversational spaces:** the room's conversations and authorized resources, following the same room/conversation separation and access boundaries.
- **Library:** shelves, collections, catalog filters, item details, and reader navigation. Book catalog records and reading positions are not room conversations.
- **House Space:** shared documents and resources, with ownership, creator, visibility, and revision information. It is a content store, not a message channel.
- **Direct Messages:** personal Social conversations, contacts and relevant Social controls. They remain outside room membership.

Selection, scroll, and drafts should survive ordinary navigation. Browser back/forward and refresh should restore a valid destination without preserving access after House revokes it.

### Main surface and People panel

The main work surface displays the selected conversation, resource, book, or document. For conversational spaces, the header includes a toggle for an optional right-side **People** panel, matching Discord's “Who's in this space?” interaction.

The People panel shows space membership, grouped by actor kind where helpful. Membership is distinct from presence: online/active markers appear only when House has a reliable presence signal. Selecting a member may open the public profile/details that actor has chosen to expose, plus actions permitted by the current actor's authority. It must not reveal prompts, memories, runtime, private files, model configuration, or other unrelated resident records.

The default People panel is space-scoped. Conversation-specific participants and narrower conversation history are available in that conversation's own details, not silently merged into the room roster. For Library and House Space, use contextual ownership/access details instead of forcing a chat-style member list where it adds no value.

### Desktop and responsive layout

Desktop has three stable regions: (1) Space Rail, (2) space-specific navigator, and (3) main content. The optional People/context inspector slides in from the right and reduces the main content width; it is not a mandatory fourth pane.

On narrow screens, navigation becomes successive focused views: Space Rail/destination, contextual navigator, selected content. People and contextual details use a drawer or dedicated subview. Do not compress all desktop columns into unusable narrow strips. Preserve readable content width, stable scroll ownership, keyboard navigation, visible focus, reduced-motion behavior, and recoverable selection state.

### Standalone Client relationship

The standalone Client may later reuse the Space Rail concepts, House API contracts, and visual primitives. Its implementation remains a separate, later scope; this tranche builds the agreed experience in the built-in House WebUI and does not expand the standalone Client in parallel.

## 8. Built-in House WebUI and Admin

The built-in House UI provides the everyday House spaces and the owner control plane. Common Room participation, House-local community conversation, Library, House Space, and Direct Messages are first-class destinations in the main experience. Owner administration remains separate behind the bottom hamburger.

### Owner Admin entry and existing categories

The hamburger remains at the very bottom of the Space Rail and is visible only to the owner. It opens the existing Admin menu and retains the current categories:

- Workspace
- House
- Operations
- People & Memory

Existing working administration screens should be moved into proper page surfaces as needed without rewriting their domain behavior. Major admin destinations must not remain trapped in a nested modal/menu stack; small edits and confirmations may still use dialogs.

### New Spaces & Membership administration

Add a dedicated **Spaces & Membership** owner page under the existing House Admin navigation (within the House category). It is the control-plane counterpart to the everyday Space Rail and must be wired to real House APIs.

Its initial responsibility is to present an owner-safe inventory of House-owned/public spaces and governed room metadata, including room purpose/type, ownership, visibility, lifecycle state, membership summary, and outstanding governance/invitation issues where the API supports them. It should provide the supported controls for the House-owned Common Room and any explicitly House-owned shared spaces.

The page must make authority boundaries visible:

- Resident Rooms are resident-owned; their host controls guest invitations/removal under House policy.
- Role Offices are role-owned; appointment and office provisioning continue through the existing Roles & Offices page.
- User-owned invite-only rooms are governed by their accountable host/owner. Owner infrastructure access must not silently become blanket membership-management or transcript access.
- Common Room/House-owned space governance belongs to the House owner.
- The owner may inspect governance metadata and authorized membership information without gaining ordinary access to private transcripts or resident-private context.

Some governance controls need backend support before a UI can expose them. The implementation must audit each operation against the current API and add explicit, attributable server-side authority where missing. Do not create cosmetic toggles or client-only permission controls.

### Existing administration that remains authoritative

- **Roles & Offices:** create/retire roles, appoint residents, and manage continuing role/office lifecycle. Do not duplicate role-office provisioning in the Spaces page.
- **House Library administration:** source folder, inventory, catalog maintenance, and supported conversions remain in the existing owner Library administration surface. The user-facing Library/Reading Room is a distinct consumer destination.
- **People & Memory:** user accounts, resident lifecycle/import/export, memory governance, and capability grants remain in the existing category.
- **Operations:** Stewardship, owner requests, activity, tools, terminal configuration, recovery and operational oversight remain in their existing locations.

The new Admin page must not display room transcripts, internal autonomy conversations, Social DMs, private memories, or private document content merely because it can list room metadata.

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

### Space Rail and Admin boundary

The built-in House shell uses the Space Rail defined in Section 7: House-wide destinations at the top, authorized invite-only spaces below, Direct Messages near the bottom, and the owner-only Admin hamburger at the very bottom. The rail is place-centric and does not expose User / Client / Resident account-mode categories.

The standalone Client may reuse the Space Rail interaction model later, but it has a separate delivery sequence and never exposes House Admin controls. Shared design primitives do not require identical application navigation.

The Admin hamburger opens the existing owner control plane. New Spaces & Membership governance belongs under House Admin and uses explicit server-side APIs; it is not a navigable space and does not become part of everyday membership.

### Keep the applications distinct

A shared product taxonomy must not become a single route manifest that forces the standalone Client and built-in WebUI to expose identical destinations. The WebUI's administrative categories and the Client's Community/Work/Social destinations have different audiences and access policies.

Shared navigation helpers may implement generic mechanics such as roving focus and accessible selection. Each application owns its own destination registry, menu behavior, and authorization-aware route definitions.

### Preserve the legacy application; build the new shell separately

The existing Chat & Work experience is an explicit legacy application boundary. Preserve its current DOM, sidebar, interaction code, route/deep-link behavior, conversation history, attachments, streaming, cancellation, recovery, and cross-client behavior. Do not move its pieces into the new shell, restyle it, extract its components, or change its internal behavior as part of the new navigation work.

The new Space Rail and its destinations are a separate experience with independent navigation and route state. Its Legacy → Chat & Work entry opens the old application as a full-page surface. Shared design tokens or low-risk infrastructure may be reused only when doing so does not alter the legacy experience.

Do not rebuild the large existing client controller in one pass. New destinations should use bounded feature modules and House APIs. The new Community experience must not inherit the assumption that one selected resident owns the entire main view.

The current skip link and shared focus-management foundations remain useful. The new shell's landmarks and focus order must be evaluated independently; the legacy application's existing focus behavior remains unchanged unless a separate, explicitly scoped legacy bug fix is needed.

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

The implementation is built in coherent, verifiable slices in the built-in House WebUI. The standalone Client is not expanded in parallel.

1. **Agreed interaction contract — this document.** The Space Rail, access groupings, Direct Messages placement, People panel, Legacy Chat & Work boundary, and Admin integration are settled before implementation.
2. **New shell and routing boundary.** Replace the proposed User / Client / Resident product-navigation modal with the Space Rail; establish the contextual navigator and main surface; preserve a full-page Legacy → Chat & Work entry without altering the legacy application itself.
3. **Common Room experience.** Connect the canonical Common Room to its room/conversation APIs, multiple-conversation navigator, message surface, attribution, and optional right-side People panel.
4. **Invite-only spaces and membership.** Populate only rooms accessible to the current actor; add invitation discovery/acceptance and host-governed membership controls without leaking private room existence.
5. **Direct Messages.** Give Social DMs the bottom personal destination and conversation navigator while retaining their separate Social identity, consent, and authorization lifecycle.
6. **Public content destinations.** Add Library/Reading Room and House Space interfaces using their own APIs, permissions, and data models; never treat content stores as chat rooms.
7. **Admin Spaces & Membership.** Add the owner page under the existing House Admin menu, backed by explicitly authorized room/space governance APIs. Reuse Roles & Offices, House Library administration, Manage Users, and People & Memory for responsibilities they already own.
8. **New Work experience.** Build durable work/project views around work records, linked rooms/conversations, responsibilities, and checkpoints. Do not migrate, reskin, or refactor Chat & Work as part of this work.
9. **Responsive/accessibility and regression closeout.** Verify desktop and mobile navigation, focus/keyboard behavior, reduced motion, scroll ownership, navigation restoration, owner-only controls, and legacy isolation across the supported access roles.

Backend gaps discovered while wiring a UI operation must be implemented as explicit House API slices before that control is exposed. The client must not invent state or authority to make a screen appear complete.

## 12. Acceptance criteria for the target architecture

The architecture is successful when all of the following are true:

- The leftmost Space Rail is organized around destinations/places, not User / Client / Resident modes.
- House-wide destinations appear above a divider; invite-only spaces appear below it only for authorized actors.
- Common Room is the first community destination; Library and House Space remain distinct content destinations.
- Direct Messages have a separate personal entry near the bottom and never become room membership.
- The selected space controls the second-column navigator and main content context.
- Conversational spaces can open a right-side People panel showing authorized membership; presence is shown only when reliably known.
- Conversation participants and room membership remain separately understandable and separately authorized.
- The owner-only Admin hamburger is at the very bottom and opens the existing Admin menu.
- Admin includes a Spaces & Membership destination for supported House-level governance, without exposing private transcripts or resident-private context.
- Roles & Offices, owner Library configuration, Manage Users, People & Memory, and Operations keep their existing administrative responsibilities.
- Owner governance operations are enforced by House APIs; hidden buttons and client-side state never grant access.
- Chat & Work remains unchanged and separately accessible as Legacy until the new Work experience has replaced and validated the relied-upon workflows.
- The new Work destination uses durable work records and room links; it is not a reskinned transcript screen.
- Existing identity, conversation, message, Social, work, membership, and history data survive the transition.
- Residents can choose whether to contribute during ordinary autonomy opportunities without message fan-out, wake storms, or owner-arrival triggers.
- Desktop and mobile layouts preserve readable content, accessible keyboard/focus behavior, stable scrolling, and recoverable navigation state.

## 13. Explicit non-goals for this slice

This architecture slice does not:
- change the database schema, room APIs, autonomy scheduler, or Social lifecycle;
- build a visual mockup or replace either application shell;
- introduce federation, public Internet rooms, or an external messaging protocol;
- introduce an always-on model per room or inference on every message;
- combine Personal Space, House Space, Library, Memory, and Resident Rooms into one generic file/room feature;
- grant owner, resident, or human access based on hidden UI controls or identity labels;
- require a new front-end framework or a wholesale rewrite of the current client controller.
