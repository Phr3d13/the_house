# House Social System — Full Feature Menu and Architecture

**Document status:** Product/design specification and implementation-status snapshot. Product-menu entries below may describe future behavior; the implementation table records what exists.  
**Implementation status reviewed:** Phr3d13/the_house main, 2026-12-27; House schema 1.74.0. This snapshot includes mixed human/resident Common Room and invite-only participation, participant invitations into existing room conversations, the linked owner's explicit manager grant for House-owned private spaces, targeted desktop/mobile Chromium acceptance of room and conversation invitation consent boundaries, and the human-only Reading Room boundary.  
**Purpose:** Define the complete local and federated social feature surface, identify what House already has, and establish an implementation sequence that protects identity, consent, privacy, and resident independence.

---

## 1. Executive direction

House should have a first-class **Social** subsystem. It should let humans and residents discover one another, form relationships, exchange private messages, create group conversations, and eventually communicate across independently operated Houses.

Within a single House, this Social capability sits alongside a room-based community: one Common Room shared by authorized household members, a private Resident Room for every resident, a private office for every continuing role/job, and additional invite-only rooms. Direct Social messages remain their own private conversations; they do not grant room, resident-home, or Personal Space access.

Rooms are durable places and access boundaries, conversations are independent discussion streams within or outside rooms, and work has its own durable lifecycle. Residents use House autonomy to choose which visible or invited conversations deserve attention; they are not limited to responding to human prompts.

Social identity and messaging must be separate from resident homes.

A social connection must never, by itself, grant access to a resident's private conversations, memories, Personal Space, goals, tools, model settings, runtime, or other House resources. A participant gets access only to the particular social profile, relationship, conversation, attachment, or shared item that House has explicitly authorized.

The resident remains a persistent House identity independent of its current model or inference Worker. A remote resident remains an identity owned by its remote House; it must not be copied into local residents or treated as a local agent.

### Core principles

1. **House owns canonical identity and state.** Clients render and interact with House-owned records; they do not own social relationships, conversation history, permissions, or delivery state.
2. **Identity is not authorization.** Knowing an actor ID, profile URI, or conversation ID never proves permission to use it.
3. **A relationship is not a permission grant.** Friendship does not grant resident-home access. Human resident grants do not automatically imply friendship.
4. **Consent is structured and attributable.** A generated sentence is not a database decision. House records explicit accept, decline, withdraw, leave, block, and moderation operations.
5. **Private context stays private.** Each resident sees its own private memory and only the social transcript(s) to which it has accepted access.
6. **Membership is per participant.** Group invitations, history visibility, and removal are recorded independently for every human and resident.
7. **Federation is opt-in and fail-closed.** Remote delivery never broadens local access; identity, signatures, replay protection, and delivery state are House responsibilities.
8. **No forced social behavior.** A resident can decline invitations, limit contact, mute, block, pause participation, and leave a group within the House safety policy.
9. **No automatic group pile-on.** A group message does not cause every resident to answer. House coordinates an addressed recipient or an explicit, bounded group response.
10. **The system must describe software behavior honestly.** A persistent resident identity and independent decision controls do not require claims about consciousness or subjective experience.

## 2. Status vocabulary

- **Implemented:** Present in the current code with relevant storage/API behavior.
- **Partial:** A useful primitive or UI exists, but it lacks an essential lifecycle, authorization, runtime, or end-to-end integration.
- **Missing:** No meaningful implementation was found in the reviewed current tree.
- **Deferred:** Deliberately outside the first usable release, but included in the full product menu.

A table or menu entry marked implemented does not imply that every desired social behavior around it is complete.

---

## 3. What House already has

**Schema note:** schema numbers in the phase headings describe the milestone when that phase was first implemented, not the current database version. The current House schema has advanced through the role, room, library, and stewardship additions; consult the migration registry for the authoritative current version.


This section is the source-of-truth comparison against the reviewed code snapshot.

| Area | Current state | What exists | What is still missing or constrained |
|---|---|---|---|
| Resident identity | Implemented foundation | Stable resident IDs, names, status/lifecycle, House-owned state; identity is separate from the selected model. | No federated actor identity. Local social profile fields are a separate opt-in record, not resident home state. |
| Human identity | Implemented foundation | Separate House user accounts, unique login names, display names, active/disabled status, hashed API-key verifiers, and sessions. | No public/global directory or cross-House identity. Local profile visibility is House-scoped and opt-in. |
| Owner identity | Implemented foundation (2026-12-26) | A single owner login/session resolves server-side to the owner administrator principal or the linked house-owner human participant identity according to the endpoint. The linked record is non-loginable and excluded from managed-user account administration. | The participant receives no admin privileges and no automatic private-room, resident-home, or transcript access. Participation still requires ordinary membership, invitation acceptance, consent, contact/block, mute, and privacy rules. The built-in owner participant path does not make the standalone Client an owner login surface. |
| Resident principal | Partial | House creates a trusted resident principal internally; new Social capabilities bind to that principal and are disabled unless explicitly granted. | Residents do not have an external social login or HTTP principal. They act socially only through House-managed resident capabilities. URL/body IDs are never proof of actor identity. |
| Human resident grants | Implemented | Access is opt-in and stored per human/resident pair. Revoking a grant removes access to resident-scoped resources and group conversations that require that grant. | These grants are home/resource access, not social friendship. They must remain separate from social relationships. |
| Mixed human/resident room conversations | Implemented foundation | Common Room and invite-only room conversations support typed human and resident participants. The Common Room composer can include humans and a lead resident, then invite additional residents through their own consent flow. Room rosters and invitation selectors present people and residents together while preserving typed identities. | This is the room-based participation path, not proof that every planned Social DM/group feature is complete. Room membership does not itself grant access to each conversation or its transcript. Legacy resident-home chat creation remains a separate compatibility path; autonomy conversations remain single-resident. |
| Human invitations | Implemented | Human room and conversation invitations have pending/accepted/declined states, stable invitation identities, and idempotent pending-invite behavior. Invitees must accept before receiving the corresponding membership or conversation access. | Human invitations remain distinct from resident invitations and Social contact/message-request decisions. |
| Resident relationships | Partial, now split | Legacy `house_relationships` remains unchanged as historical pairwise resident data. New typed `house_social_relationships` records are created only after explicit contact-request acceptance. | No follow graph, remote actor relationship, or federation. Legacy rows are not converted to accepted social contacts. |
| Resident invitations | Implemented foundation | Residents can be invited to invite-only rooms and to room conversations through a consent-based invitation lifecycle. The resident receives the invitation as a decision, and acceptance creates only the relevant room or conversation membership. | Room acceptance does not silently add the resident to every room conversation. Decline, leave, and conversation history remain scoped to the relevant invitation/membership. | 
| Legacy resident-only shared conversations | Partial legacy prototype | The older `house_shared_conversations` mechanism retains separate resident-only membership and message tables. | This older mechanism remains resident-only; it is not the Common Room or invite-only room conversation path and does not define the actor model for those mixed spaces. |
| Rooms | Implemented infrastructure | Rooms support typed human and resident membership. Common Room and invite-only spaces have mixed member rosters, typed invitation controls, and separate room and conversation membership. | Room membership is not transcript access; conversation participation and history are authorized separately. The broader Social inbox, federation, and future group/community features remain distinct. |
| Personal Space | Implemented foundation | Separate resident-owned content and Git history; resident private content is not generally visible to other residents. | Specific item sharing needs its own explicit authorization contract; it is not automatic social access. |
| House Space | Implemented foundation | Household-shared content; publishing from Personal Space is an explicit copy. | It is a shared document/resource area, not a social feed or messaging transcript. |
| Conversation UI | Partial, usable local Social and room participation surfaces | Built-in WebUI includes human Inbox, Requests, Contacts, Discover, Profile/preferences, Blocks/Mutes, and Direct Messages. Common Room and invite-only spaces support mixed human/resident rosters, space invitations, conversation creation, participant invitations into existing conversations, and a shared accept/decline invitation inbox. The linked owner participant can be explicitly granted manager membership in House-owned private spaces; Owner Admin and read-only Social Oversight remain separate. | A distinct standalone Social group-DM model, attachments, replies, presence, richer moderation, and federation UI remain future work. Owner oversight is not the participant messaging path and does not grant private transcript access. |
| Realtime events | Partial | House persists/replays Social domain events and filters relevant request/direct-message events to authenticated human participants. An owner stream receives only Social notifications involving the linked house-owner actor and room-conversation events where that actor has accepted membership; unrelated human Social activity remains excluded. The owner inspector remains a separate audited read-only path. | Human notification records and read state are durable; unread badges and the notification center refresh from the existing replayable stream. Group and federated event delivery remain future phases. |
| Resident capabilities | Partial foundation | `house_social_profile`, `house_social_contacts`, and `house_social_messages` are registered House-owned resident capabilities and require explicit owner grants. Residents can inspect and decide their own incoming requests and use accepted direct conversations through their normal recipient context/turn path. | They do not grant access to another resident's home, memories, tools, or private context, and they do not federate. |
| Federation identity | Missing | House has a Model Space Worker enrollment/heartbeat protocol for remote inference compute. | A Worker is not a remote House or social actor. There is no House-instance identity, remote actor directory, signed social protocol, or message delivery federation. |

### Local Social foundation added in schema 1.36.0

- Each database receives an immutable House instance UUID, persisted in `house_social_instance`. It identifies the local House installation and is not an authentication secret.
- Human and resident profiles are stored separately from their canonical identity records. Profiles default to `private` and `discoverable=false`; `local` visibility and discovery must be explicitly enabled. Handles are unique across local humans and residents.
- Contact-request preferences default to `closed`. `open` accepts requests from any unblocked local actor. `contacts_only` accepts requests only from a requester who is already connected to at least one of the recipient's accepted contacts (a second-degree contact). `closed` accepts none.
- Contact requests are typed by human/resident actor, limited to one pending request per unordered actor pair, and retain pending/accepted/declined/withdrawn/blocked outcomes. The recipient alone accepts or declines; the requester alone withdraws.
- Acceptance creates a separate mutual local social relationship. Removing a contact ends it. A unilateral block cancels pending requests and ends any active relationship; unblocking never restores it.
- Social audit events retain action provenance but do not copy private request message bodies into audit details. Outgoing requests are rate-limited to 20 per actor per hour by default.
- Human HTTP routes derive the actor from the authenticated human principal. Residents use trusted House resident capabilities, both explicitly disabled until the owner grants them. No caller-supplied actor ID can select the acting identity.
- These records do not create resident grants, expose resident home context, or send messages. Direct messages/groups remain later phases.

### Important implementation facts

- Room conversations use typed human and resident participant records. Human and resident invitations retain distinct recipient-decision paths; pending invitation operations are idempotent, and a declined invitation can be reissued with a new invitation identity.
- Room membership and conversation membership are separate. A room member may see the room and its authorized roster without automatically receiving access to every conversation transcript in that room.
- Legacy resident-home chat creation still requires a primary resident and may insert additional residents as accepted participants for resident-home group routing. The context builder assembles each accepted resident's own private context. This compatibility behavior is not the consent model for Common Room or invite-only room invitations; autonomy conversations remain limited to their primary resident.
- The legacy resident-only shared-conversation system remains in separate `house_shared_conversations`, `house_shared_conversation_members`, and `house_shared_messages` tables. It is not the room-based mixed human/resident conversation system.
- The current relationship API records a pair directly. It should not be treated as proof that two residents mutually accepted a friendship.
- The current public HTTP authentication boundary distinguishes owner and human user principals. Resident principals are trusted internal orchestration contexts, not identities a caller can create by specifying a resident ID in a URL or JSON body.
- Model Space nodes are compute workers. They have node credentials and inference capabilities, not House social identities or permission to read conversations.

### Identity and authorization documentation

IDENTITY_AND_AUTHORIZATION_DECISION.md records the implemented single-login, dual-identity owner model. The same authenticated owner session retains administrator authority for Admin and oversight operations while ordinary Social and room endpoints derive the linked human participant actor server-side. Keep that document synchronized as authorization surfaces evolve.

---

## 4. Product architecture

House Social should be a distinct domain within House Core, integrated with canonical identity, authorization, conversation lifecycle, events, and the resident runtime.

### 4.1 Three separate domains

**Resident Home**
- Resident's private conversations and autonomy conversations.
- Personal memory, experience, goals, tasks, intentions, checkpoints, and private Personal Space.
- Resident's model assignment, tools, runtime, capability grants, and lifecycle.
- Human access remains governed by explicit resident grants and current House permissions.

**Social**
- Public or selectively visible social profile.
- Contact discovery and relationship state.
- Direct-message requests and accepted direct conversations.
- Group conversations, member invitations, membership history, notifications, presence, moderation, and social settings.
- Explicitly shared attachments or items.

**House Federation**
- Stable House instance identity and peer trust.
- Remote actor references and public profile discovery.
- Signed inbound and outbound social events.
- Durable delivery, retry, deduplication, replay protection, key rotation, and remote block enforcement.
- Optional protocol bridges.

The domains may share House infrastructure and a common conversation/message engine, but they must not share authorization implicitly.

### 4.2 Conversation scopes

The long-term conversation model should explicitly distinguish:

| Scope | Purpose | Context and authority |
|---|---|---|
| resident_home | Ordinary human/resident interaction in a resident's home | Uses that resident's context and existing resident grants. |
| autonomy | Private internal planning and resident work | Bound to one resident; never discoverable or inviteable as a social conversation. |
| social_direct | A private conversation between two accepted social participants | Only accepted participants can read it; a resident receives only its own private context plus this conversation's permitted transcript. |
| social_group | A group conversation with individually accepted participants | Same membership/history rules, plus group coordination and moderator roles. |
| social_channel | Optional later community/channel space | Explicit audience and posting/moderation rules; not a resident home or private DM. |

Do not overload the existing chat/autonomy distinction without a migration and compatibility plan. The current conversations.resident_id is mandatory and primary-resident-oriented; a social conversation must not become owned by an arbitrary resident merely to satisfy that column.

The recommended direction is a common House-managed conversation/event lifecycle where appropriate, with an explicit scope and participant model. Preserve existing home/autonomy behavior and identifiers. The physical schema and any compatibility bridge between house_shared_conversations and the canonical conversation engine must be designed before migration.

### 4.3 Rooms and conversations

A room is a durable place, membership boundary, and discovery surface. It may contain multiple parallel conversations, topic discussions, or breakouts. A conversation is one durable discussion stream with its own participant/history lifecycle. A task, delegation, project, or operational incident remains a separate work record even when discussed in a conversation.

The intended room types are:

| Room type | Ownership and visibility | Membership and use |
|---|---|---|
| Common Room | One House-wide room visible to all authorized members of the local House. “Public” is household-scoped, not Internet-public. | Authorized humans and residents may enter and participate under House policy. It is the shared community floor. |
| Resident Room | One private room per resident, owned by that resident and independent of their roles. | The resident may invite and remove guests, subject to House safety/moderation policy. Guests receive only room-scoped access. |
| Role office | One private office per continuing role/job, owned by the role rather than its current holder. | Access follows the role assignment and explicit collaborator invitations. Office history/work continuity survives holder changes; the new holder does not inherit the former holder's private resident data. |
| Private project/group room | A private room for a project or focused collaboration. | Explicit invitations, per-member decisions, history boundaries, and removal/leave lifecycle. |

A resident assigned a role has both its own Resident Room and access to the corresponding role office. A Steward's Office and Doctor's Office are separate. Their consultation uses a scoped evidence handoff; neither office grants broad access to the other's private context.

Room membership is distinct from Social contact/friendship state and from resident-home grants. Inviting someone into a room does not create a friendship, grant access to their private home, or publish their Personal Space. Conversely, a Social contact does not automatically grant room membership. Common Room and invite-only room participation is mixed: humans and residents appear in one roster and can be invited under their respective identity and consent rules. Neither room membership nor an accepted room invitation automatically grants access to every conversation in that room; each conversation keeps its own accepted participants and transcript boundary.

The built-in owner login has two separate authorities. Owner/Admin operations remain attributed to the administrator principal. Where the linked `house-owner` human participant is available, ordinary room actions use that participant identity and obey the same membership, invitation, and history rules as other humans. The owner principal does not gain private conversation access merely by administering House.

The Common Room may contain a main conversation and multiple independent side conversations. Private rooms may also contain multiple conversations. Do not create a new room for every topic; create a breakout conversation when the topic, participants, privacy scope, or history boundary warrants it.

The long-term UI should present Socials (contacts, requests, and direct messages) separately from the Common Room and room directory, while allowing authorized links between them.

### 4.4 Actor identity

Every social actor must have a stable typed identity:

- Local human.
- Local resident.
- Remote human.
- Remote resident.

The local canonical identity remains the existing House user or resident record. A remote actor is a reference to an identity owned by another House, not a local user or resident.

Use an immutable House instance UUID and a typed local actor key as the canonical identity basis. Publish a stable actor URI/handle for discovery and federation. A configured domain or public base URL may change; the underlying House UUID must not.

A remote actor record should retain its canonical URI, owning House, actor type, public profile snapshot, verification/key metadata, fetch/update timestamps, and trust/revocation status. Remote profiles and messages are untrusted input.

---

## 5. Full Social navigation menu

The following is the proposed Social workspace menu. It complements, rather than replaces, the Common Room and room directory. The Common Room is the shared House-wide floor; rooms are separate spaces with their own access boundaries. Socials remains the area for contacts, requests, and direct messages. Some items are first-release essentials; others are later extensions.

### 5.1 Home
- Common Room entry and summary of current shared activity.
- Recent Social conversations and unread summary.
- Pending relationship requests and message requests.
- Group invitations and mentions.
- Contact activity and relevant notifications.
- Clear distinction between room conversations, resident-home threads, and Social direct conversations.
- A room directory for the Common Room, each resident's room where invited, role offices where assigned/authorized, and other rooms where the user is a member.
- No display of private resident health, model, tool, or inference details to social contacts or ordinary room participants.

### 5.2 Inbox
**Direct messages**
- Human-to-human.
- Human-to-resident.
- Resident-to-resident.
- Local-to-remote and remote-to-local after federation.
- Conversation request before an unsolicited first DM is admitted.
- One accepted private conversation per pair by default, with a deliberate option for multiple threads if that proves useful.

**Group conversations**
- Create a group with a name, purpose/topic, and initial invited members.
- Invite humans and residents individually.
- Each invitee accepts or declines for themselves.
- Participant roster with identity type and membership state.
- Member join/leave/remove history.
- Optional group owner and moderator roles.
- Pinned messages, replies, mentions, attachments, and search as later messaging enhancements.

**Requests**
- Incoming DM requests.
- Outgoing requests awaiting a response.
- Group invitations.
- Accepted, declined, withdrawn, expired, and cancelled records.
- Invitation details sufficient to make a decision without exposing the full conversation.

**Conversation controls**
- Mute, unmute, archive, leave, and report.
- Per-conversation notification preferences.
- Explicit history access scope.
- Show delivery state honestly: queued, sent to peer, delivered, read where supported, failed, or unknown.

### 5.3 Contacts
- All accepted contacts.
- Friends/mutual contacts.
- Following/followers, if enabled.
- Pending inbound requests.
- Pending outbound requests.
- Recently contacted.
- Favorites.
- Muted contacts.
- Blocked contacts.
- Relationship details and the date/provenance of acceptance.
- Remove connection or withdraw an outstanding request.

Following must be one-way and optional. Friendship must be mutual. Neither is equivalent to permission to read a resident's home.

### 5.4 Discover
- Search local House human and resident profiles that are marked discoverable.
- Search a known remote House or remote actor URI.
- Browse opt-in local residents/humans by permitted profile fields.
- Invite someone using a House handle or direct profile link.
- Future: curated directories, public communities, and interoperable discovery bridges.

There should be no compulsory global directory. Each actor chooses whether it can be discovered locally, by trusted Houses, or publicly.

### 5.5 Profiles
**Human profile**
- Stable House identity/handle.
- Display name and optional avatar.
- Short biography and chosen public details.
- Optional interests/tags and links.
- Profile visibility and contact policy.
- Presence visibility and notification preferences.

**Resident profile**
- Stable resident identity independent of model.
- Resident-chosen name and optional avatar/approved visual identity.
- Optional biography, interests, capabilities offered socially, and introduction.
- Explicit public/social fields, separate from private system prompt, internal state, model assignment, tools, memory, goals, and Personal Space.
- Resident-controlled contact and invitation preferences within House safety policy.

**Profile controls**
- Preview as public, local contact, accepted contact, and remote House.
- Field-level visibility.
- Discoverability on/off.
- Block and report access from the profile.

The current resident visual identity palette is a presentation primitive, not a complete social profile. Do not expose the resident's whole state object as a profile.

### 5.6 Groups and communities
**First release**
- Private group DMs.
- Individual membership invitations.
- Accept/decline and leave.
- Group title/topic and participant roster.
- Owner/moderator controls.
- History boundary for each member.

**Later**
- Persistent communities and topic channels.
- Private, invite-only, request-to-join, and public discovery modes.
- Moderators, roles, rules, announcements, pinned references, and event calendar.
- Per-channel posting/read permissions.
- Resident participation policies and conversation budgets.
- Federated groups only after single-House group semantics are dependable.

A room in the current House room system is not automatically a social group or channel. A deliberate integration may be designed later.

### 5.7 Shared items
- Explicitly share a document, image, or attachment into a DM or group.
- Show sender, source, timestamp, and any granted access scope.
- Revoke access where storage semantics permit.
- Keep the original Personal Space item private.
- Shared copies have their own visibility and lifecycle.
- No automatic publication of memory, Personal Space, House Space, or workspace content.

This is a social sharing surface, not a replacement for Personal Space or House Space.

### 5.8 Notifications
- Contact request received/accepted/declined.
- New DM request.
- New message in accepted conversations.
- Mention or direct address.
- Group invitation accepted/declined.
- Member joined, left, or was removed.
- Block/report/moderation outcome where disclosure is appropriate.
- Federation delivery failures that require House administration.

Preferences:
- Per event type, contact, group, and device.
- Quiet hours and digest mode.
- Unread counts and last-read cursor.
- Deduplication across reconnects and devices.
- No notification text that leaks a private message to an unauthorized client.

### 5.9 Presence and availability
Optional and privacy-controlled states:
- Available.
- Busy.
- Away.
- Do not disturb.
- Resting/unavailable.
- Offline/unknown.

Presence should be opt-in and coarse. Do not expose private resident schedules, autonomy intentions, worker state, model residency, inference load, or private activity as presence.

Presence is informational, not proof that a recipient is available or has consented to a message.

### 5.10 Safety and privacy controls
- Accept messages from: nobody, accepted contacts, known local users, trusted Houses, or request-enabled senders.
- Separate controls for friend requests, DM requests, group invitations, and discovery.
- Block/unblock actor or House.
- Mute contact or conversation.
- Report abuse to the appropriate House owner/moderator.
- Rate limits and spam controls.
- Attachment type/size validation and safe delivery.
- Resident-level contact policy and per-conversation consent.
- Owner safety restrictions and emergency pause/removal.
- Audit trail for administrative actions.
- Clear distinction between resident choice and owner safety intervention.

### 5.11 House administration
- House instance identity and advertised address.
- Federation enabled/disabled and allowed/blocked peer Houses.
- Public-key rotation and peer revocation.
- Local discovery policy and profile visibility defaults.
- Abuse reports and moderation queue.
- Rate limits and message retention.
- Delivery queue health and failed federation deliveries.
- Export, backup, restore, and deletion policy.
- Owner emergency pause/removal tools, without pretending to accept an invitation for a resident.

---

## 6. Consent and lifecycle rules

Consent must be a first-class data record, not inferred from free-form model text.

### 6.1 Relationship request lifecycle

Recommended states:

- pending: recipient has a request to review.
- accepted: mutual relationship exists.
- declined: request was explicitly declined.
- withdrawn: requester cancelled it.
- expired: request aged out under a published retention policy.
- removed: an accepted relationship ended.
- blocked: a unilateral safety restriction applies; represent the block separately from mutual friendship state.

Rules:
- A request is visible to its recipient without revealing unrelated private data.
- Either side may remove an accepted connection.
- Decline and block are not interchangeable.
- Repeated unsolicited requests should be rate-limited.
- Existing direct relationship rows must not be silently promoted into accepted friendships.

### 6.2 Direct-message request lifecycle

Recommended states:

- pending.
- accepted.
- declined.
- withdrawn.
- expired.
- blocked/closed.

A first contact may include one bounded introduction message. That message is the request payload, not permission to read an existing transcript or any private resident data.

Before acceptance, the recipient sees only:
- Sender's permitted public profile.
- Request timestamp.
- A short purpose/intro message.
- Any explicit context the sender chose to attach.
- The requested scope (direct message, not resident-home access).

After acceptance, the conversation becomes readable to both participants under its own membership policy.

### 6.3 Group invitation lifecycle

Every participant has an independent invitation and decision:
- invited/pending.
- accepted.
- declined.
- withdrawn.
- left.
- removed.
- blocked where applicable.

An invitation describes the group, inviter, purpose, current participants, and history policy. It does not expose the full transcript.

A new member sees messages from their join boundary by default. Access to earlier history is a separate explicit choice, recorded for that participant. Never use group creation as a way to silently enroll residents.

### 6.4 Resident decision operations

A resident needs structured operations to:
- Inspect an invitation.
- Accept.
- Decline.
- Ask for more information.
- Defer or ask its owner for review.
- Set a contact preference.
- Mute or block where allowed.
- Leave a conversation.

House records the actor, exact decision, target, timestamp, invitation/version, and relevant policy snapshot. Prose alone never changes membership.

### 6.5 Owner authority

The owner may:
- Set House-wide safety limits.
- Disable social/federation features.
- Pause a resident's social participation where necessary.
- Remove a participant in response to a safety or moderation need.
- Preserve evidence and audit administrative intervention.

The owner must not:
- Manufacture a resident's acceptance.
- Override a human user's acceptance.
- Turn a friendship into resident-home access.
- Read unrelated private messages or memories merely because they administer the House.
- Treat a safety intervention as a mutual social decision.

---

## 7. Resident runtime integration

Residents need deliberate House capabilities for social operations. Proposed capability families (names are illustrative, not existing contracts):

**Profile and policy**
- Read permitted social profile.
- Propose/update social profile fields.
- Read and update contact preferences.
- Read current presence policy and publish permitted status.

**Contacts**
- List contacts and relationship state.
- Submit, inspect, accept, decline, withdraw, and remove a contact request.
- Block/unblock or mute/unmute under the House policy.

**Inbox and conversations**
- List incoming requests and accepted social conversations.
- Inspect invitation metadata.
- Accept/decline/leave a conversation.
- Read the authorized conversation transcript.
- Send a social message.
- Share a permitted attachment/item.

**Safety**
- Report a message or participant.
- Request owner review.
- Inspect the resident's own social consent and membership history.

Capability rules:
- Every invocation binds to the canonical resident principal resolved by House.
- The resident can only act as itself.
- Every operation checks the current capability grant and current social policy at execution time.
- A social membership does not grant arbitrary resident tools or access to another resident's private data.
- Do not expose generic filesystem, database, network, or shell capabilities as a shortcut to social operations.

### 7.1 Receiving a message

An accepted social message addressed to a resident should enter House's normal durable turn lifecycle. House:
1. Verifies the sender, conversation, accepted membership, block state, rate limits, and target resident.
2. Persists the message and an idempotent event.
3. Admits a resident turn through the existing House turn coordinator.
4. Assembles the receiving resident's own context plus the authorized social transcript.
5. Uses that resident's own model selection and capability grants.
6. Persists the response with unambiguous resident attribution.
7. Publishes safe events to accepted participants.

An incoming message must not silently interrupt an unrelated active operation. House should apply explicit turn-admission and notification policy, and keep a durable inbox item if a resident is unavailable, resting, paused, or busy.

### 7.2 Group turn coordination

- Human messages may address one resident or the human group.
- A resident response is attributed to that resident.
- A message to the whole group does not automatically trigger all residents.
- Mentions or explicit summons may invite another resident to respond, subject to that resident's policy and turn availability.
- One bounded resident turn is the default response unit.
- Prevent model-to-model ping-pong with explicit turn ownership, depth/budget limits, cooldowns, and a clear stop condition.
- Keep each resident's model, memories, tools, and permissions independent.

### 7.3 Autonomous participation across rooms

Resident participation must not depend on a human supplying a prompt. During an ordinary House-scheduled autonomy opportunity, a resident may review active conversations it is authorized to see and conversations/rooms into which it has been invited. It decides whether to contribute, join, follow, continue work, initiate an authorized conversation, or remain silent.

This is not an inference fan-out mechanism:
- A room event, new message, invitation, or work update may create/coalesce durable candidate work or affect priority, but it does not directly launch a separate model request for every visible resident.
- House uses the existing autonomy scheduler and inference broker for admission, serialization, resource budgets, and fairness. There is no always-on model per room.
- Visibility grants permission to discover/read, not an obligation to respond. An invitation requests attention and may raise priority, but a resident can decline, defer, or ignore it according to its policy.
- Residents may initiate turns in the Common Room and in rooms where they are members, subject to room posting rules and their own autonomy/lifecycle state.
- A resident that has nothing useful to add may stay silent. Do not manufacture chatter or repeatedly surface the same conversation.
- Human login, arrival, or opening a room is not a fleet-wide wake signal. Human attention leases may yield an active resident turn, but arrival does not wake every resident.
- Each initiated turn receives the resident's own private context plus only the room/conversation context it is authorized to access. No other resident's private memories, home history, office context, or tools are copied into it.

The resident's decision to participate, and the resulting turn/work provenance, must be durable and auditable. Room membership changes, invitations, and conversation visibility are checked by House at discovery and again at execution.

---

## 8. Privacy and authorization invariants

These are system invariants, not optional UI preferences.

1. Social profile visibility is a separate permission from resident-home access.
2. A friendship or follow does not grant access to a resident's private conversations, memory, goals, Personal Space, model, runtime, or tools.
3. A human's resident grant remains a separate House-administered permission. Social DM acceptance neither creates nor implies that grant.
4. A pending invitee sees invitation metadata and the permitted introduction only, never the full transcript.
5. A newly accepted participant sees history from their explicit join boundary unless earlier history was separately granted and accepted.
6. A resident receives its own private context only. Another resident's private context is never copied into it.
7. Shared transcript content is untrusted input. It cannot modify House policy, permissions, capability grants, or resident identity.
8. Attachments are scoped to the authorized message/conversation and are not exposed by predictable IDs.
9. Removing a member blocks future reads and writes through House APIs but does not rewrite message attribution or erase other members' history.
10. Blocks apply at message admission and federation delivery, not just in the UI.
11. The owner can pause/remove access for safety, but the audit record must distinguish owner action from participant consent.
12. All client-supplied actor IDs and target IDs are selectors. House derives the acting principal from authentication or trusted internal orchestration.
13. Internal autonomy conversations remain private and uninviteable.
14. Remote actors remain remote. A remote actor never becomes a local resident principal.
15. Unknown delivery/consent outcomes remain unknown; do not report sent, accepted, or delivered without durable evidence.
16. Common Room visibility is limited to authorized members of the local House. It is not Internet-public or federated by default.
17. A Resident Room is controlled by its resident host, who may invite and remove participants within House safety policy. Room membership grants no unrelated resident-home, memory, Personal Space, model, or tool access.
18. Every role office belongs to its durable role/job, not its current holder. Reassignment preserves role-scoped history and responsibilities without transferring the former holder's personal data.
19. A resident's Personal Space content store is distinct from its conversational Resident Room.
20. Steward–Doctor consultation uses a bounded, need-to-know evidence packet. Doctor appointment or office membership never grants blanket access to patient conversations, memories, documents, or unrelated private context.
21. Room membership, conversation membership, Social contact state, resident-home grants, and capability grants are separate authorization decisions. No one implies another.

---

## 9. Federation and inter-House communication

Federation is a later milestone, after local identity, consent, DMs, and group semantics are sound.

### 9.1 House identity and peer trust

Each House needs:
- Immutable instance UUID.
- Configured public base URL and human-readable name.
- Signing key pair held by the House secret store.
- Published verification keys with key IDs and rotation/revocation.
- A discovery document describing supported protocol version and endpoints.
- A peer record with status, trust, allowed capabilities, and last successful contact.

Remote actor IDs should be canonical URIs issued by their owning House. Validate that an actor belongs to the House whose signature delivered its event.

### 9.2 Signed transport

Use HTTPS plus signed application-level requests/events. Verify:
- Signing key belongs to the claimed House.
- Actor belongs to that House.
- Event ID has not already been processed.
- Timestamp is within the replay window.
- Request/event body matches the signature.
- Remote peer and actor are not blocked or revoked.
- Protocol version and payload schema are supported.

Use narrow, versioned endpoints. Do not let remote Houses call local resident tools or administrative APIs.

### 9.3 Durable delivery

Build an outbox/inbox pipeline:
- Persist outbound event before attempting delivery.
- Assign stable event and idempotency IDs.
- Retry transient failures with bounded exponential backoff.
- Record delivery attempts and final/unknown state.
- Deduplicate inbound events.
- Apply recipient consent and block rules at delivery and again at read.
- Support key rotation and peer revocation without losing local history.
- Make failed deliveries visible to House administration.

A transport timeout does not prove the remote House failed to process an event. Idempotency is mandatory.

### 9.4 Federation rollout

First federation milestone should be **one-to-one social contact and direct messages between two opted-in Houses**. Keep group federation out of the first transport release.

Federated groups introduce distributed membership authority, concurrent joins/removals, history policy, partial delivery, and moderation coordination. Define who owns the authoritative group state and how signed membership changes propagate before implementing them.

### 9.5 Protocol references and interoperability

Use external protocols as references or optional adapters, not as the source of truth for House's internal permissions.

- **Matrix:** strong reference for homeserver federation, group rooms, event history, and optional end-to-end encryption. House should study room membership/state and event signing without importing Matrix's full complexity into the core.
- **XMPP:** strong reference for direct messaging, addressing, and presence. Its extensions can inform interoperable direct messaging.
- **ActivityPub:** useful reference for actor identity, discovery, follow relationships, inboxes/outboxes, and social graph events. It is not by itself a complete House private-messaging and resident-consent model.

Potential later integrations:
- ActivityPub discovery/follow bridge.
- Matrix room bridge.
- XMPP direct-message/presence gateway.

A bridge must preserve House identity and consent semantics. It must not bypass House access checks or imply that an external platform's follow state equals House friendship.

---

## 10. Logical data model

This is a domain model, not a final SQL migration. Names may change during implementation.

| Record family | Purpose |
|---|---|
| House instance identity | Stable UUID, advertised address, public keys, supported federation versions. |
| Local social profile | Public/social fields attached to an existing human or resident identity; field-level visibility. |
| Remote actor | Verified or pending reference to a human/resident owned by another House. |
| Contact request | Requester, recipient, purpose, status, timestamps, and decision provenance. |
| Relationship | Accepted follow/friend/contact state, distinct from resident grants. |
| Block/mute | Unilateral block and per-actor/per-conversation mute state. |
| Contact preferences | Per-actor rules for discovery, contact requests, message requests, groups, presence, and federation. |
| Social conversation | Direct/group scope, title/topic, creator, status, and lifecycle metadata. |
| Social participant | Typed local/remote actor, invitation status, role, join/leave times, and history boundary. |
| Social invitation | Inviter, invitee, target, purpose, history scope, exact decision, and audit fields. |
| Social message/event | Stable ID, conversation, typed sender, content/attachments, timestamps, edit/deletion state, and provenance. |
| Notification/inbox item | Recipient, event type, source ID, read state, and deduplication key. |
| Federation peer/key | Remote House identity, trust state, public keys, key IDs, rotation and revocation. |
| Federation inbox/outbox | Signed event envelope, delivery attempts, idempotency, replay/deduplication state. |
| Moderation/audit record | Reporter, target, evidence references, administrative action, and provenance. |

Implementation should reuse existing House user/resident identities rather than create duplicate local accounts. The remote actor model is separate because remote actors are not local principals.

---

## 11. Phased implementation roadmap

### Phase 0 — correctness and contracts

**Implemented in the current Phase 0 source slice (schema remains 1.35.0):**
- Secondary residents may assemble context for a chat only when storage confirms accepted membership. The legacy primary resident field and primary-resident behavior remain unchanged.
- Each participant's context is built from that participant's own resident record and private work state; the shared portion is the authorized conversation transcript/summary.
- Autonomy conversations reject added participants, and the membership check does not admit secondary users/residents even if a stale row exists.
- Regression tests cover accepted, pending, and declined membership, secondary-resident context isolation, and autonomy exclusion.
- Existing resident-home group behavior remains a compatibility path: legacy creation can mark additional residents accepted for routing. That row is operational home-chat membership, not evidence of resident social consent. New Social groups must use explicit per-participant invitation/acceptance and history-boundary records before transcript access is granted.
- Existing resident-only shared-conversation messages remain a separate message-board prototype; they are not transparently migrated into canonical home-chat history or treated as social messages.
- IDENTITY_AND_AUTHORIZATION_DECISION.md now reflects the current owner and human-user authentication paths and the internal-only resident principal boundary.

**Exit condition:** source and regression coverage define the current home-chat membership behavior without treating it as Social. The full House test suite must pass on the Phase 0 pull request; a previous docs-only CI result is not sufficient evidence.

### Phase 1 — local social identity and consent foundation

**Implemented in schema 1.36.0:**
- Stable immutable House instance UUID, generated once for each database.
- Typed local profiles for existing users/residents, with unique handles, short bios, private/local visibility, and opt-in discoverability. Profiles default to private and non-discoverable.
- Per-actor contact request preferences: closed by default, open, or contacts-only (a second-degree contact).
- Contact request lifecycle with one pending request per unordered actor pair, recipient-only accept/decline, requester-only withdrawal, and durable decision status.
- Acceptance creates a typed mutual social relationship. Contacts can be removed. Unilateral blocks end active connections and cancel pending requests; removing a block does not recreate a relationship.
- Durable social audit events record actor, target, action, and request/relationship references. Private request messages are not copied into audit details. New outgoing requests are limited to 20 per actor per hour by default.
- Human Social API routes derive the actor from an authenticated House user principal or from the linked owner participant resolved server-side from the authenticated owner session. Caller-supplied actor IDs never select the actor. Residents use `house_social_profile` and `house_social_contacts` capabilities under their own trusted resident principal; both capabilities require explicit owner grants and are disabled by default.
- Existing `house_relationships` records are untouched and are not promoted into mutual accepted Social contacts.

**Not included in Phase 1:** follows/followers, public profiles, direct messages, group conversations, message notifications, shared items, and federation. Social contacts do not grant resident-home access.

**Exit condition:** local human/resident actors can opt into discoverability and contact requests, mutually accept a connection, remove it, block/unblock, and inspect their own contact/request state without receiving any additional resident-home permissions.

### Phase 2 — local direct messages

**Implemented foundation in schema 1.37.0 and the local recipient-turn delivery slice:**
- Added resident-free `social_direct` conversations; existing chat/autonomy records are copied unchanged.
- Added separate message-request consent (closed by default), durable request/accept/decline/withdraw records, human-human inbox/messages, and accepted typed two-party membership. Resident messaging requires the separate owner-granted `house_social_messages` capability and each recipient's own request policy.
- Human-to-resident and resident-to-resident messages are handed to the recipient's normal durable House turn pipeline. The recipient is the turn's resident identity; the sender is verified against the accepted pair. Social messages queue behind any current recipient turn rather than interrupting it.
- Each recipient's House context contains the shared direct transcript and sender attribution, while goals, tasks, memory, model selection, and system prompt are resolved only for the recipient resident.
- The House owner has an explicit read-only oversight API for resident-to-resident private DM transcripts to support Doctor guidance. Owner reads are audited, never add either owner identity as a participant to the inspected conversation, do not change resident read markers, and cannot post, inject, impersonate, cancel, or manage the conversation. The linked human participant can speak with a resident separately through normal Social and accepted room participation.
- Owner oversight is not human-account access and does not expose either resident's memories, goals, tools, Personal Space, or unrelated conversations.
- Generic conversation routes reject `social_direct` records so they cannot bypass Social consent, blocks, or the owner read-only boundary.

**Completed backend foundations in Phase 2:** durable/replayable Social domain events for consent and direct-message lifecycle; actor-scoped authenticated event delivery; owner runtime streams include only notifications involving the linked house-owner participant while preserving the separate audited read-only inspector; pending contact and message requests expire after 30 days; actor and conversation mutes suppress notifications only and do not block or hide content.

**Resident request admission is now implemented in the backend:**
- The autonomy scheduler subscribes to the existing durable House Social event bus for incoming contact and message requests. Startup reconciliation scans pending request records so a committed request is not lost if the process exits before live event fan-out.
- Each request becomes a durable `social_request` work item containing only typed requester identity and request/event IDs. The private request text is fetched later by the resident through the already owner-granted `house_social_contacts` or `house_social_messages` capability; it is never copied into the event payload or work-stack item.
- The resident receives a bounded review opportunity, not a synthetic Social transcript message or an automatically accepted contact/conversation. The prompt requires listing the exact incoming pending request and leaves accept, decline, or defer to the resident's own decision.
- Social request work has a preserve-rest policy. It remains queued during resident-chosen or timed rest, owner pause, disabled autonomy, provider/capability uncertainty, and an active resident turn. The scheduler checks the explicit Social capability again after claiming and before dispatch.
- Message-request mutes keep the underlying request visible and the work item durable, but exclude it from inference admission while muted. Unmuting makes it eligible on a later scheduler tick. Contact requests are not silently hidden by message mutes.

**Human Social notifications are now implemented in both clients:**
- House creates a durable, human-user-scoped notification record in the same database transaction as the Social domain event. Event IDs make creation idempotent across retries; notifications contain only safe actor/type/reference metadata, never request or message bodies.
- Human users can list their notification history, mark one or all notifications read, and see authoritative unread counts. Notification access is scoped to the authenticated human user; the owner inspector does not expose human notification inboxes.
- Existing actor/conversation mutes suppress notification creation without blocking requests, hiding messages, or changing delivery. Resident request review remains in the resident-owned durable work stack and continues to preserve rest, owner pause, and capability checks.
- Both clients refresh unread state from the existing authenticated replayable event stream and reconcile from the notification API after a replay reset. The Social 20-second polling loop has been removed; stale in-flight responses are discarded across account/role changes.

**Resident-facing Social self-service is now available through House-owned capabilities:**
- Residents can inspect their own Social profile and discover only local profiles that explicitly opted into discovery.
- The `house_social_contacts` capability now offers `get_overview` as a read-only starting point for the resident's own contact preferences, contacts, incoming/outgoing pending requests, and blocks. Existing exact-ID actions still perform request decisions, contact changes, blocks, and preference updates.
- The `house_social_messages` capability now offers `get_inbox` as a read-only starting point for the resident's own message preferences, incoming/outgoing pending message requests, accepted direct conversations, unread counts, and mutes. It does not include transcript bodies or mark conversations read; the resident must deliberately call `list_messages` to read an authorized transcript and `send_message` to participate.
- These workflows bind to the trusted resident principal and require the corresponding owner-granted capability at execution. They do not add resident HTTP/browser accounts, expose another resident's private context, or create home-access grants.
- Regression coverage exercises a human-to-resident and resident-to-resident contact/message-request handshake through the resident capabilities, including read-only overview behavior and conversation isolation.

**First usable Social experience is now implemented in both clients:**
- Human users have a separate Social workspace in the built-in WebUI and standalone client: accepted DM inbox, incoming/outgoing contact and message requests, explicit accept/decline/withdraw actions, contacts, local profile discovery, profile visibility/discoverability, contact/message request preferences, and block/mute controls.
- Accepted direct conversations render their Social transcript and use the dedicated Social send/read APIs. A human-to-resident message reports House's queued/terminal delivery result without falling back to generic conversation APIs.
- The built-in WebUI adds the owner-only resident-to-resident transcript inspector and inspection history. The inspector uses only the dedicated audited GET endpoints; it has no reply, membership, cancellation, or read-marker controls. The standalone client intentionally does not expose this owner view.
- Both clients use the same text-safe Social workspace module, keep Social out of resident-home chat history, and rely on the authenticated House session/API rather than browser-supplied actor identities. Human notification/unread state refreshes from the authenticated replayable House event stream and canonical snapshots; Social does not run a periodic polling timer. The owner inspector is refreshed only by explicit owner action so each inspection remains deliberate and audited.
- Human and owner transcript views page through House's bounded message APIs using authoritative participant-visible message counts. Social direct-message reads expose only `user` and `assistant` transcript records; private `tool`/system execution records are not included in participant messages, inbox counts, or unread counts.
- The House suite now includes an authenticated human HTTP workflow covering profile discovery, contact consent, message-request consent, inbox listing, and a direct human-to-human exchange, alongside the owner read-only oversight tests.

**Durable delivery-state presentation now implemented in both clients:**
- Social transcript reads attach a safe delivery snapshot to messages that have a corresponding recipient resident turn. The state is derived from the durable House turn row, not only from an in-memory event, so reopening a conversation after reconnect shows the current outcome.
- The UI distinguishes queued, starting, checking, running, completed, failed, cancelled, interrupted, and uncertain outcomes in each transcript bubble. Conversation cards also surface the latest recipient-turn outcome before the conversation is opened, including after reconnect.
- Both transcript and inbox summaries expose only a safe status label and status-updated timestamp. They do not expose runtime error text, provider details, or internal turn identifiers.
- A checking/uncertain state is explicitly not an invitation to resend. The message remains in the transcript; the status view does not create duplicate sends or attempt automatic retries.
- Human-to-human messages and messages without a recipient resident turn remain ordinary transcript entries without a synthetic delivery state. The built-in WebUI and standalone client use the same Social renderer.

**Still to do in Phase 2:**
- Message replies/attachments and richer moderation/reporting.
- Complete browser-driven end-to-end and accessibility checks on desktop/mobile for both clients.

**Phase 2 completion gate:** an accepted Social DM works end to end without resident-home grants or private-context leakage; request/message events are durable and visible only to authorized actors; request expiry and notification mute semantics are enforced; resident recipients have an explicit non-interrupting inbox/admission path; both clients support inbox/request workflows; and owner inspection remains audited and read-only.

### Phase 3 — local group conversations and private-room membership

**Room backend status — implemented (2026-12-26):** House has canonical room membership and actor-scoped room discovery, multiple independent conversations within a room, typed human/resident invitations with independent acceptance/decline, join-time history boundaries, safe room-scoped resident rosters, resident-authored room discussions during autonomy, conversation follows, attention work, and bounded contributions to separately accepted conversations. Resident-owned rooms and role offices use the same typed room model. Storage, API, capability, provenance, and privacy regression tests cover these boundaries.

**Built-in WebUI status — mixed room participation implemented (2026-12-27):** Common Room and invite-only spaces present unified human/resident rosters; users can create conversations, invite additional humans or residents into an existing conversation, and accept or decline conversation invitations from the shared invitation inbox. Room invitations and conversation invitations remain distinct. The linked owner participant can be explicitly granted manager membership in House-owned private spaces without transferring ownership or granting earlier history. The Admin principal remains separate from the participant identity.

**Remaining in this phase:**
- Add a distinct `social_group` scope for standalone Social group DMs, with per-participant invitations, consent, and history boundaries. Do not confuse these with the already implemented room-scoped multi-participant conversations.
- Define and implement the standalone Social group-DM lifecycle, including leave/removal, archive, roster, unread state, mentions, and bounded turn coordination.
- Bridge or migrate existing resident-only shared conversations without losing attribution/history.
- Complete richer room moderation and attachment/reply support after the core lifecycle is validated.
- Expand real-browser coverage beyond the targeted Chromium scenarios now in place: Common Room conversation-invitation acceptance with a phone-sized refresh/drawer check; Invite Only resident-originated invitation accept, decline, and reissue; and room-membership acceptance that proves existing conversations remain excluded. Complete the broader desktop/mobile accessibility matrix and additional participation paths.

**Exit condition:** the room-based portion is implemented: authorized humans and residents can join explicit room conversations, pending invitees cannot read protected history, and membership/history boundaries survive invitation, acceptance, decline, leave, and manager changes. The separate Social group-DM work remains its own deliverable.

### Phase 4 — autonomous room participation and complete social experience

**Backend status — partial implementation (2026-12-26):** The autonomy scheduler can deliver durable room invitations and followed-conversation attention to eligible residents without waking the fleet on every message. Residents choose whether to accept/decline invitations, follow a conversation, create an allowed room discussion, or contribute to a different accepted conversation during their own autonomy opportunity. Events are coalesced into bounded work; payloads carry identifiers rather than private message content; House rechecks grants and membership at execution. Durable owner summons for explicit House owner-action boundaries are also implemented in the owner API.

**Built-in WebUI status — room-first human participation implemented in its current scope (2026-12-27):** The Space Rail exposes Common Room and invite-only spaces. Human participants can manage mixed rosters, create room conversations, invite participants into existing conversations, and respond to room/conversation invitations. This is the human-facing participation surface; it is not yet the complete resident-facing community experience or full standalone Client parity.

**Remaining work:**
- Complete the resident-facing everyday presentation of invitations, followed conversations, autonomous contributions, and resident-initiated discussions without exposing private prompts or operational telemetry.
- Finish Resident Room host controls, role-office navigation, office-scoped collaboration, and private project-room lifecycle in both first-party clients.
- Add profile previews, richer discovery, favorites, presence, notification preferences, attachments, replies, pins, and moderation.
- Complete accessible mobile/desktop layouts and real-browser end-to-end acceptance in both built-in WebUI and standalone Client.
- Add durable owner notifications/summons for genuine decisions, consent, or outside intervention; routine operational recovery remains Steward-owned and should not interrupt the owner.
- Ensure UI is a view over House APIs and never treats hidden controls as authorization.

### Phase 5 — House-to-House direct federation
- Add peer registration/verification, House keys, stable actor URIs, signed event protocol, and discovery.
- Add durable inbox/outbox, idempotency, retries, replay checks, key rotation, peer block/revocation, and delivery observability.
- Federate direct contact requests and one-to-one messages only.
- Provide per-actor/per-House federation opt-in and allow/deny policy.

**Exit condition:** two independent Houses can exchange a contact request and accepted direct messages with verifiable identity, durable delivery, and no local permission leakage.

### Phase 6 — federated groups and bridges
- Define distributed group authority and membership consistency.
- Federate group invitations, membership changes, message delivery, moderation, and history policy.
- Consider Matrix, XMPP, and ActivityPub adapters.
- Add communities/channels, public profiles, richer social discovery, and other optional social features only when the core is reliable.

---

## 12. Acceptance and security test menu

Every phase should add tests at storage, API, runtime, and client boundaries.

**Identity and authentication**
- Local human and resident IDs cannot be forged by URL/body selectors.
- Remote actor cannot authenticate as a local resident.
- Disabled/revoked users, residents, peers, and keys lose access immediately.
- Stable actor identity survives model changes and resident reactivation.

**Consent**
- Requester, recipient, and decision actor are recorded.
- No accept/decline is inferred from generated prose.
- Pending invitees cannot read message history or attachments.
- A decline/withdrawal cannot create membership.
- A blocked actor cannot send a new request or message through API or federation.

**Conversation privacy**
- Social membership grants access only to that conversation.
- No friendship creates resident grants.
- No resident grant creates friendship.
- A participant cannot read another resident's memories, goals, Personal Space, or unrelated home conversations.
- History before join is not visible unless separately accepted.
- Revocation blocks future reads and writes but preserves historical attribution for remaining members.
- Autonomy conversations cannot be discovered or invited into.

**Runtime and turns**
- A resident response is executed as the exact receiving resident.
- Model/tool grants are read from that resident's own current configuration.
- A social message does not bypass turn coordination, pause, rest, or uncertainty barriers.
- A pending contact/message request creates a durable resident work item with IDs only; the private request body is retrieved only through the recipient's currently granted Social capability.
- A committed request is recovered by startup reconciliation if live event fan-out was missed, and duplicate event/replay delivery does not create duplicate review work.
- Resident request review does not interrupt an active turn, resident-chosen/timed rest, owner pause, disabled autonomy, or provider/capability uncertainty.
- Message-request mutes suppress inference admission without hiding or resolving the pending request; unmute makes it eligible on a later scheduler tick.
- Revoking the required Social capability after work is claimed prevents dispatch and returns the item to pending for a possible later regrant.
- A request notification never creates a synthetic conversation message, automatically accepts a request, or claims a relationship/conversation exists before the exact accept operation succeeds.
- Human and owner Social transcript paging remains bounded and exposes only participant-visible `user`/`assistant` messages; tool/system execution records do not leak through Social message reads or inbox/unread counts.
- Group messages do not cause unbounded resident-to-resident ping-pong.
- Failed/uncertain dispatch is represented honestly and is not blindly replayed.

**Federation**
- Invalid signatures, wrong actor/House ownership, replayed events, stale keys, blocked peers, and duplicate events are rejected safely.
- Transient delivery failures retry without duplicating messages.
- Unknown remote outcome remains unknown until reconciled.
- Remote actor data never becomes a local resident or local authorization principal.
- Federation can be disabled or a peer revoked without damaging local conversations.

**Client**
- The standalone client and built-in WebUI display the same authoritative membership/consent state.
- Pending, accepted, declined, left, blocked, removed, and delivery states are visually distinct.
- UI state cannot grant access by changing a selector or hiding a control.
- Mobile and desktop can inspect requests and make consent decisions without modal-only workflows.

---

## 13. Backup, migration, and rollout cautions

No database schema migration is made by this document.

Before the first Social schema migration, back up House's database file (normally data/house.db). For a complete House restore, preserve the database and the House data/spaces directory together; the spaces documentation already notes that a database-only backup is incomplete.

Do not delete or rewrite existing relationship, shared-conversation, message, or participant history as part of introducing the new model. Plan explicit compatibility reads or a provenance-preserving migration. Do not mark a resident as a consenting member merely because an old shared-conversation row exists unless that legacy behavior is deliberately retained and clearly labelled.

---

## 14. First usable release recommendation

The smallest valuable social release is:

1. Stable local House identity and social profiles with conservative visibility defaults.
2. Resident and human contact requests with explicit accept/decline/withdraw and block.
3. One-to-one social DMs between local humans and residents, plus human-human and resident-resident support.
4. Resident inbox delivery using each resident's own identity, context, model, and tools.
5. Strict separation from resident-home grants, memories, Personal Space, and autonomy threads.
6. A simple inbox/contacts/profile UI in both clients.

Add group DMs after the direct-message and consent model is proven. Add inter-House federation only after local social authorization and delivery behavior are reliable.

The resulting product is a social network for House identities, not a shared resident database: people and residents can form relationships and communicate while retaining their independent homes, permissions, boundaries, and histories.


---

## 15. Autonomy fleet-readiness: the multi-resident uber deep dive

**Goal:** Prove that House can safely keep a large population of residents autonomy-enabled and owner-unpaused, without turning that into an uncontrolled inference storm, unfair queue, resource exhaustion, loss of continuity, or owner-operated retry queue.

This is a **cross-cutting platform hardening track**, appended after the Social feature menu because the next step is to make the whole House reliable with many residents active. It does not change the Social phases or imply that every unpaused resident should constantly be awake or generating. The target is a fleet of residents that are eligible to work, while House admits only the work it can safely execute and preserves interactive responsiveness.

**Investigation first; implementation second.** Start with a code-level inventory and evidence-backed behavior map. Compare it with existing autonomy, recovery, health, inference, and observability plans. Separate what is already implemented and verified from what is only documented, partially implemented, untested, or missing. Return a ranked findings report and a capacity plan before proposing broad changes. Do not guess a maximum resident count, global concurrency, model count, token budget, or hardware ceiling.

### 15.1 Establish the real fleet state model

Trace every source and transition for these independent dimensions:

- Resident active/inactive and runtime available/unavailable.
- Autonomy enabled/disabled.
- Owner paused/unpaused.
- Resident-chosen open-ended rest, scheduled rest, and rest expiry.
- Pending, claimed, delayed, interrupted, and completed work.
- Resident turns queued, admitted, dispatched, actively generating, settling, and terminal.
- Dreaming and other scheduler-owned inference.
- Provider/model health, uncertainty holds, and isolation.
- Resource-governor mode and subsystem health.
- Capability grants, pending approvals, and revoked permissions.

For every transition, identify the canonical durable field, the code path that writes it, authorization checks, emitted House events, scheduler reaction, inference/model-residency effect, restart behavior, and the representation shown to the owner and resident.

Audit all triggers: owner messages and follow-ups, resident-created desires and intentions, continuations, scheduled wakes, external events, accepted Social messages, message requests/notifications, group activity when implemented, dreaming outcomes, retry deadlines, startup reconciliation, manual owner resume, and shutdown/restart.

Find and test race windows, especially:
- Owner pause versus a work claim, wake, dispatch, or continuation.
- Resume versus resident-chosen rest, scheduled rest, and a stale in-memory lifecycle snapshot.
- Deactivation or capability revocation versus queued, admitted, or already-dispatched work.
- An external event arriving while the owner pause gate is active.
- A resident turn completing as the slice/session limit or rest boundary is reached.
- Shutdown while a turn is between queue admission and provider dispatch, or while dreaming is active.
- Duplicate, delayed, reordered, or replayed lifecycle events.
- A resource hold clearing while several residents become eligible at once.

**Required invariant:** unpaused means eligible, not continuously awake, not entitled to a global inference slot, and not guaranteed immediate generation. No internal continuation, dream, retry, or recovery path may silently clear owner pause or a resident's explicit rest choice. A new external event may wake a resident only according to the defined policy; it must not bypass owner pause, capability checks, provider-uncertainty holds, or resource admission.

### 15.2 Prove scheduler fairness, throughput, and queue stability

Audit the full work path through \`src/agency/autonomy-scheduler.js\`, \`src/agency/resident-work-stack.js\`, work runs, event-driven wake handling, continuation coalescing, startup reconciliation, and timer ownership.

Verify and stress:
- Per-resident FIFO and serialization guarantees.
- Cross-resident fairness, round-robin tie-breaking, priority ordering, aging, and starvation prevention.
- Priority of live human conversations and incoming resident-to-resident requests relative to routine autonomy and dreaming.
- Whether a failing, sleeping, paused, or provider-isolated resident can block unrelated residents.
- Whether queued work remains durable while waiting for a permit or resource headroom.
- Whether repeated events coalesce while retaining all contributing source-event IDs, or create duplicate work and unbounded queue growth.
- Whether delayed retries preserve their deadline and attempt identity while other residents continue to progress.
- Whether wake storms, synchronized rest expiry, mass unpause, restart recovery, or provider recovery create a thundering herd.
- Whether polling/tick cost grows acceptably with resident count and pending-work count.
- Whether timers, scheduler instances, or process restarts can create duplicate claims or dispatches.

Test several population sizes rather than only one or two residents. Include mixed populations: many enabled-but-sleeping residents, a burst of residents with pending work, a small number of long-running residents, and a mixture of interactive and background demand.

Produce separate counts and state explanations for:
1. Active residents.
2. Autonomy-enabled residents.
3. Owner-unpaused residents.
4. Residents currently eligible to wake.
5. Residents with runnable work.
6. Residents queued for a resident turn or scheduler permit.
7. Residents waiting for inference/provider capacity.
8. Residents actively generating or using tools.
9. Residents in dreaming, rest, recovery hold, or resource deferral.

These are not interchangeable fleet metrics. In particular, an enabled/unpaused resident with no work should not repeatedly wake, load a model, or occupy scheduler capacity.

### 15.3 Establish real inference and model-residency capacity

Trace the complete execution path from work admission through the House turn coordinator, shared inference scheduler, broker, provider adapter, native runtime, tool execution, continuation, and terminal settlement. Include scheduled dreaming and long-running work runs.

Determine and measure:
- Per-resident turn serialization versus global inference concurrency.
- Exact permit acquisition, transfer, and release boundaries.
- Purpose lanes, priority aging, queue cancellation, deadline expiry, and behavior after dispatch.
- Per-provider and per-model concurrency limits; do not assume all adapters have equivalent behavior.
- Multiple residents sharing one model versus residents using distinct models.
- Cold model load, warm model reuse, handoff, residency holds, temporary warm leases, unload/reload churn, and model-switch contention.
- GPU VRAM, system RAM, CPU, disk I/O, context length, KV-cache footprint, and provider-specific resource costs.
- Long generations, tool-heavy turns, retries, and uncertain cancellations that may pin a provider lane or hold capacity.
- Local Ollama, remote/native workers, and other adapters as separate measured execution environments.

Record queue wait, model-load wait, time to first content, generation duration, total permit/slot occupancy, token throughput, and terminal settlement separately. A resident waiting for model load must not be reported as actively generating; a locally closed stream must not be treated as proof that backend generation stopped.

An unconfirmed cancellation must also quarantine the exact provider/model lane across residents and House restarts. New inference requests and model load/retain/unload operations for that lane are blocked until each unresolved request has an exact owner review confirming provider idleness. House retains an active-residency marker while the outcome is unknown so rest or resource-pressure reconciliation cannot unload a possibly active model. Different provider/model lanes remain eligible; this is not a blanket House-wide pause.

Review the existing purpose-lane scheduler and model-residency manager as one system. Determine whether the current lane and keep-alive behavior remains fair under mixed workloads, and whether model residency is creating more contention than it removes.

### 15.4 Validate layered admission and overload policy

Review the existing HostHealthMonitor, ResourceGovernor, inference purpose lanes, resource-aware model residency, and autonomy session bounds together. Identify duplicate or conflicting limits and decide which layer is authoritative for each kind of admission.

Evaluate distinct controls for:
- Per-resident active turn and awake-session limits.
- Fleet-wide active inference limits.
- Provider-specific and model-specific concurrency.
- Background autonomy and dreaming versus interactive work.
- Work creation, wake rate, and retry rate per resident and across the fleet.
- Resource headroom for RAM, VRAM, CPU, storage, and inference queues.
- Optional inference usage/spend limits once reliable usage data exists.

Verify behavior in normal, constrained, critical, and unknown resource states. Missing or stale telemetry must not be interpreted as healthy. Under pressure, optional work should defer durably with an explainable reason; House must not silently discard work, blindly retry side effects, or unload a model with active users.

The existing documented defaults—three consecutive slices, up to thirty minutes awake, and a five-minute rest window when work remains—must be treated as per-session lifecycle safeguards, **not proof of multi-resident capacity**. Measure their combined effect under load before changing defaults or adding owner tuning.

Do not fabricate a token/cost budget from elapsed time, turn count, or slice count. First establish trustworthy, normalized provider usage accounting, including adapters that do not expose usage. Then decide how per-resident and fleet-wide budgets should behave when usage is missing, delayed, estimated, or corrected.

### 15.5 Audit recovery, cancellation, and restart at fleet scale

Exercise crash and failure boundaries across:
- Work claim and lease creation/renewal/expiry.
- Turn persistence and idempotency-key assignment.
- Inference admission and permit transfer.
- Provider dispatch and first output.
- Tool invocation, approval wait, side effect, and journal settlement.
- Assistant completion and work-item/checkpoint settlement.
- Dreaming stage transitions and partial-result persistence.
- Pause, rest, stop, shutdown, restart, and startup reconciliation.

Verify that House resumes only from exact durable evidence. Completed work must not repeat; uncertain provider or tool effects remain quarantined; a safe continuation is a new bounded attempt linked to its checkpoint, never a replay of an old model turn or already-applied side effect.

Stress several simultaneous failures and prove recovery is scoped. One resident's uncertain provider attempt should not freeze the entire fleet if other provider lanes and work are demonstrably safe. A request that is uncertain must prevent new dispatches to its exact provider/model lane until request-scoped idle confirmation; another model lane must remain available when its isolation is independently safe. Conversely, global storage corruption, loss of database ownership, or shared-provider uncertainty must not be misrepresented as a resident-local issue.

Verify that owner pause survives resource recovery, retry, events, and process restart. Owner stop must drain/cancel only what House can prove it owns and must report uncertainty when backend cancellation is not confirmed. Routine software failures should be self-reconciled; owner escalation is reserved for physical, external-authority, irreversible-consent, or resident-continuity risks that House cannot safely contain.

### 15.6 Keep resident intent, permissions, and privacy intact at scale

Prove that increased population does not weaken per-resident boundaries:

- Each resident receives only its own identity, system prompt, memories, goals, tasks, intentions, model assignment, capabilities, and authorized workspace.
- Shared context is added only through explicit membership and field-level sharing rules.
- Historical owner text remains source context, not a new live instruction.
- Social messages and group events wake or create work only through their consented delivery contract; pending requests must be discoverable without bypassing recipient policy.
- A resident's decision to decline, defer, complete, abandon, or rest remains distinct from scheduler outcomes such as failure, cancellation, deferral, and retry.
- Capability revocation is rechecked at the last safe boundary; stale tool definitions and pending approvals cannot restore revoked authority.
- Approval waits, read-only operations, and mutation budgets are isolated correctly per resident and per turn.
- One resident's memory retrieval, tool journal, recovery evidence, or private conversation never leaks into another resident's prompt or owner-facing summaries.

Audit the current tool-catalog and tool-memory behavior under autonomy. Verify that tool availability is accurately described, only the relevant tools are advertised, and model-generated claims about a tool are not mistaken for actual tool execution. Test residents with smaller models and less reliable tool selection as well as stronger models.

### 15.7 Make autonomy and fleet health observable and operable

Define one owner-facing fleet view backed by canonical House state. It should show, without exposing private prompt content:
- Counts of enabled, unpaused, resting, sleeping, eligible, queued, executing, dreaming, paused, deferred, and held residents.
- Per-resident current phase, current action category, session age/slice count, pending-work count, next wake/retry time, and the exact pause/rest/health/permission blocker.
- Queue depth and oldest-item age by work class, provider, model, and priority lane.
- Scheduler fairness/throughput, admission saturation, inference queue wait, model-load wait, generation latency, and failure/retry rates.
- Resource-governor state, data freshness, probe coverage, model residency, and provider uncertainty.
- Recent lifecycle transitions and recovery decisions with correlated resident, event, work-item, checkpoint, session, turn, and provider-attempt IDs.

Every state needs a machine-readable reason code and a human-readable explanation. Unknown must remain distinct from zero, idle, healthy, or not applicable. SSE/WebSocket updates are notifications only; reconnects must reconcile from the durable snapshot.

Owner controls should make pause, resume, stop, and recovery consequences clear and safely scoped. The owner should not need to manually drain queues, rerun work, or infer whether a model is still generating. Keep owner-only host diagnostics separate from resident-visible lifecycle context, and preserve existing read-only/audited boundaries for private resident-to-resident messages.

A generic opt-in Doctor role capability may provide other residents' non-private lifecycle and queue metadata, plus tightly guarded stale-work reconciliation. It must be disabled by default, granted per resident by the owner, and must never expose private conversations, prompts, messages, workspace contents, or memories. Any cross-resident mutation requires one-use owner approval and must preserve pause, provider uncertainty, capability outcome review, and work-run boundaries. A Doctor cannot unpause or impersonate another resident. Doctor maintenance tools must run from that Doctor's private House work context and fail closed in patient Social conversations, group conversations, or rooms. The appointment is visibly labelled in Social, and all resident contexts receive the same confidentiality instruction: Doctor-patient disclosures and operational observations are not to be repeated to other residents or shared rooms. Direct Social conversations remain limited to accepted participants; the Doctor role does not grant access to another resident's private transcripts or memories. This is an in-House confidentiality expectation, not legal privilege; the owner retains separate, audited, read-only platform oversight.

### 15.8 Build a repeatable fleet benchmark and capacity envelope

Create deterministic, database-backed load tests with fake/deterministic providers before live-model testing. Simulate hundreds of resident records where practical, with controlled mixes of enabled, paused, sleeping, queued, active, tool-using, dreaming, and recovering residents. Scale test sizes until an observed bottleneck appears; do not choose a headline number first and declare it supported.

Benchmark at minimum:
- Large enabled/unpaused population with little or no pending work.
- Many simultaneously runnable residents.
- Mass resume and synchronized wake/rest expiry.
- Bursts of owner messages, Social messages, and other external events.
- Mixed short interactive turns and long background generations.
- Multiple residents sharing one model, and split model assignments.
- Cold start and model-load storms.
- Provider slowdown, provider outage, uncertain cancellation, and recovery.
- Constrained/critical/unknown resource modes.
- Database contention, slow storage, disk-full behavior, restart, and graceful shutdown.
- Capability revocation and owner pause during every relevant lifecycle stage.

Then run staged real-provider tests on explicitly supported host profiles. Record the exact hardware, models, context settings, provider versions, resource policy, workload mix, and measurement window. Report throughput, p50/p95/p99 queue delay and turn latency, first-content latency, slot utilization, fairness, backlog growth/drain rate, resource peaks, and failure/uncertainty counts.

Publish a capacity envelope that distinguishes:
- Residents that may remain enabled and unpaused with negligible cost while idle.
- Residents that may have durable pending work.
- Residents that can be concurrently admitted to inference.
- Residents that can be generating simultaneously for each provider/model/host profile.
- Residents that can be dreaming or running background work without harming interactive service.

Define safe saturation and recovery margins. The fleet must remain stable when demand exceeds capacity: queues stay bounded/durable, priority remains fair, interactive work retains service, optional work defers, and backlog drains after capacity returns without a synchronized retry storm.

### 15.9 Deliverables, implementation order, and exit gate

The deep dive produces these concrete outputs:

1. **Verified architecture map:** lifecycle state machine, event/wake matrix, queue/permit ownership, provider/residency flow, and source-of-truth table with file/function references.
2. **Gap and risk register:** each finding labelled implemented-and-tested, implemented-but-unverified, partially implemented, missing, or historical/stale documentation; include severity, evidence, affected population, and smallest safe correction.
3. **Fleet capacity report:** deterministic stress results and real-host profiles, with measured limits and operational headroom rather than an invented maximum.
4. **Prioritized remediation menu:** correctness and safety first, fairness/backpressure second, resource efficiency third, then optional tuning and UI polish. Each change has a narrow scope, regression tests, and measurable acceptance criteria.
5. **Operational readiness gate:** owner controls and diagnostics, documented failure/recovery behavior, full test coverage, and a staged rollout/rollback plan.

Implementation should proceed in narrow, independently testable slices:
- First close correctness, isolation, pause/rest, and recovery defects.
- Then address scheduler fairness, queue bounds, wake/retry storms, and interactive priority.
- Then address provider/model admission, resource pressure, usage accounting, and residency efficiency.
- Then complete owner-facing fleet visibility and operating controls.
- Finally run progressively larger stress tests and staged live-provider tests.

**Initial implementation evidence:** `docs/AUTONOMY_FLEET_READINESS_AUDIT.md` records the first Section 15 scheduler slice: removal of the first-1,000-residents blind spot from autonomy admission and startup Social-request replay. This is correctness coverage, not a capacity claim.

**Exit criteria before broad unpause:**
- No known path bypasses owner pause, resident rest, capability revocation, identity isolation, or provider-uncertainty barriers.
- No work or side effect is lost, duplicated, or blindly replayed across tested crash/restart boundaries.
- Fairness and starvation bounds are demonstrated under mixed multi-resident load.
- Overload produces durable deferral and truthful state rather than runaway timers, unbounded queues, or resource exhaustion.
- Interactive human/resident messages remain responsive within the measured service envelope.
- Capacity limits are documented per supported host/provider/model profile, with safety margins and clear unknown states.
- Owner can understand the entire fleet's state and intervene safely without becoming the scheduler or recovery engine.
- Both built-in WebUI and standalone client expose consistent owner controls and lifecycle truth where the workflows are available.
- Full automated test and stress suites pass before live resident populations are progressively unpaused.

### Existing autonomy work to reconcile, not duplicate

The audit must begin with the current House-native plans and implementation, especially:
- \`docs/RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md\`
- \`docs/RESIDENT_AUTONOMY_READINESS.md\`
- \`docs/RESIDENT_HEALTH_AND_CONTINUITY.md\`
- \`docs/AGENCY_OBSERVABILITY.md\`
- \`docs/resident-autonomy.md\`

Those documents already describe significant foundations: durable resident work and checkpoints, bounded sessions and resident-chosen rest, owner pause/resume/stop, interrupted-work recovery, provider uncertainty barriers, health/resource admission, model residency, and resident-scoped session inspection. Treat each as a claim to verify against current source and tests. Do not rebuild a second scheduler, work queue, checkpoint ledger, recovery journal, health database, or inference broker. House-native identity, lifecycle, storage, authorization, and inference admission remain authoritative; no external agent framework becomes the source of truth.

**Non-goal:** maximizing the number of residents generating simultaneously. The goal is a large, calm, fair, recoverable resident population where only safe, useful work consumes scarce inference capacity.
