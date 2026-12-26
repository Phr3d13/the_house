# House Identity and Authorization Decision

Status: Active architecture decision with implementation status below.
Updated: 2026-12-26

## Purpose and current trust boundary

House owns authentication, identity, and authorization. Client-supplied IDs select resources; they never establish who is acting.

The current HTTP boundary supports two external principal types: the House owner and human House users. Resident principals are created only inside trusted House orchestration. A client cannot become a resident by placing a resident ID in a URL, request body, query parameter, or header.

This document records the current implementation as well as the security boundaries that remain to be completed. It supersedes historical status statements in this file that described the pre-user-account HTTP surface.

## Principal model

1. **Owner principal** — created after validating the House owner credential or its browser session. It carries House administration authority.
2. **Human user principal** — created after validating a user's House API key or browser session. It identifies that human account; it does not carry owner administration authority.
3. **Resident principal** — a trusted, server-issued actor context bound to one canonical resident ID. It is created by House orchestration after resolving the resident from storage. It is not an externally authenticated HTTP identity.
4. **Internal service principal** — a narrow server-owned identity with explicitly assigned capabilities.
5. **Unauthenticated request** — has no access to protected House APIs.

The principal is resolved at the HTTP boundary from validated credentials/session state. Resource IDs supplied by clients remain selectors.

## Current authentication implementation

### House owner

- The owner API key is configured through `HOUSE_OWNER_API_KEY` or an explicit server constructor option.
- Validation uses a fixed-length SHA-256 digest comparison with Node's timing-safe comparison.
- The owner can authenticate directly with `X-API-Key` / Bearer credentials or exchange the key for an opaque browser session using `POST /api/auth/login`.
- Owner sessions are process-local, expire after eight hours, and are revoked on logout or server restart.

### Human House users

- Human accounts are stored separately from the owner identity.
- A user API key is generated with the `house_user_` prefix and 256 bits of randomness. House stores a SHA-256 verifier, not the plaintext key.
- A user can authenticate directly with its API key or exchange it for a browser session using `POST /api/auth/user/login`.
- User sessions are process-local and expire after eight hours. The account's active/disabled status is checked again when requests are authorized; disabling a user or revoking its key also revokes that user's sessions.
- User principals have a limited HTTP surface for chat, invitations, self-profile, and explicitly granted resident access. They do not receive owner administration authority.
- Conversation access requires current accepted membership and the required resident grants. Message submission also validates the selected resident participant and the submitting user's grant for that resident.
- Resident Reading Room HTTP routes require both the authenticated user's current grant to the selected resident and that resident's explicit `house_library_reader` capability. House rechecks both on every request; a resident ID in the route is only a resource selector and never creates a resident principal. Reading progress and bookmarks are written under the selected resident's own identity.
- User event streams are filtered to safe runtime-turn events for conversations the user remains authorized to access.

### Residents and internal services

- `createResidentPrincipal` is a trusted internal constructor. It is not exposed as an HTTP login or principal-minting endpoint.
- The resident principal is bound to the canonical resident ID obtained from House storage.
- Resident operations must use the resident's own identity and current capability grants. A shared-conversation membership may authorize that shared resource, but it does not grant access to another resident's private home.
- Internal service principals are restricted to their explicitly assigned capabilities.

## Approved owner participation model (implementation pending)

The approved product direction is **one owner login/session with two distinct identities**, so the owner can participate in House Social and room conversations without signing in as a separate human user.

- The **owner principal** remains the administrative identity. It continues to administer House configuration, permissions, safety, operations, and lifecycle through owner-only APIs and UI.
- The owner account also has one **linked human participant identity/profile**. The same validated owner login/session is sufficient to use it; House must not require a second user account, API key, password, or login.
- House derives the acting identity from the authenticated session and the operation being performed. Administrative operations act as the owner principal; ordinary room and Social operations act as the linked human participant. A request body, path, query parameter, or client-selected actor ID must never choose or mint the acting identity.
- Participant actions—including messages, contact requests and decisions, invitation acceptance, room participation, and profile/preferences—are attributed to the linked human identity. That identity follows the same membership, invitation, consent, contact, block/mute, and privacy rules as any other human participant.
- The linked participant receives no administrative capabilities. Conversely, owner authority does not automatically grant the participant membership in private rooms, access to private messages, resident homes, prompts, memories, workspaces, or private resident-to-resident transcripts. Access is evaluated as the participant identity against ordinary participant rules.
- The existing owner-only oversight path remains separately attributed, audited, and read-only. It is not a way to reply or post as a participant, and participation is not a way to invoke owner oversight.
- The owner uses the same built-in House UI and session for both kinds of work. Keep owner Admin access separate from participant-facing Social and room navigation, and make message attribution visibly human-participant rather than administrative.
- The linked profile follows the normal human profile privacy defaults and controls. Creating or linking it does not silently make it public/discoverable, add contacts, accept invitations, or wake residents merely because the owner logged in.

This decision fixes the product and security requirements, not the storage representation. Before implementation, inspect the existing user/profile schema and session plumbing and choose the smallest migration-safe mapping. Preserve existing human users and histories; take the required database backup before any identity/authorization migration.

Implementation order:
1. Establish the owner-to-participant link and resolve it server-side from the authenticated owner session without creating a second login or accepting caller-supplied actor IDs.
2. Extend the relevant Social, room, and participant event-stream paths to use that linked identity while keeping owner-only administration and oversight paths distinct.
3. Expose the participant workspace in the existing built-in UI for the owner session while retaining the owner-only Admin hamburger and clear participant attribution.
4. Add regression tests proving same-login participation, separation of administrative and participant audit attribution, ordinary membership/consent enforcement, private-room and transcript isolation, and that no second user credential is needed.

## Authorization rules

- Owner administration and resident identity are separate.
- A human user cannot perform owner-only operations.
- A human user may access only the resident resources and conversations permitted by current grants and accepted membership.
- A resident may act as itself. Its membership in a shared resource is checked separately from its identity.
- A relationship, contact, or social conversation must never create a resident-home grant.
- A resident-home grant must never be treated as friendship or social consent.
- Pending or declined conversation participants cannot be treated as accepted members.
- Autonomy conversations remain private to their primary resident and cannot be expanded by adding participants.
- The owner may administer House safety and lifecycle operations, but an administrative action must not be recorded as a resident's consent.

## Browser and transport protections

- Browser sessions use opaque HttpOnly cookies with SameSite=Strict. Secure cookies are used for direct HTTPS or when `HOUSE_COOKIE_SECURE=true` is configured behind a trusted TLS-terminating proxy.
- Cookie-authenticated state-changing requests enforce same-origin checks when an Origin header is present. Missing Origin remains supported for non-browser clients.
- JSON request bodies are bounded; ordinary API requests are limited to 1 MiB, with a separate larger bound for image-bearing conversation messages.
- The server binds to loopback by default. Remote binding requires explicit `HOUSE_HOST` configuration and should be protected by trusted TLS/network controls.
- CORS is not authentication. Credentials must not be placed in URLs or embedded in browser JavaScript.

## House Social identity and authorization boundary (schema 1.40.0)

House Social reuses canonical House users and residents; it does not create duplicate local identities.

- Each House database has one immutable local social instance UUID. It is an identity label, not a credential.
- Human and resident social profiles are separate from their account/resident rows and default to private, non-discoverable state. Only local visibility is implemented; this is not public internet publication or federation.
- Contact preferences default to closed. Contact requests are typed and attributable. The recipient accepts/declines; the requester withdraws. Acceptance creates a separate local social relationship. Removal ends it.
- Blocks are unilateral and checked at request admission. Blocking cancels pending requests and ends any current relationship. Unblocking never silently restores a contact.
- The legacy `house_relationships` table is not reinterpreted as accepted Social consent.
- Human Social API operations act as the authenticated `user` principal only. Request/body actor IDs identify a target, never the caller.
- Residents have no external HTTP login or resident principal endpoint. The `house_social_profile`, `house_social_contacts`, and `house_social_messages` operations are internal capabilities bound to the canonical resident principal, and each requires an explicit owner grant before use.
- Social contact membership never grants a human access to resident home conversations, memories, goals, Personal Space, tools, model selection, or runtime.
- Social audit events record action provenance and references. Private contact-request text is not copied into audit details.

## Current limitations and work still required

- Residents do not have an independent external login/session or general browser UI. Their identity is trusted and internal to House orchestration. The Reading Room is accessed by an authenticated human user acting within its resident grant and the resident's explicit `house_library_reader` capability; this is not resident authentication or resident impersonation. Resident-facing Social actions remain internal capabilities bound to the canonical resident principal.
- Residents do not have an external login/session or human-style notification center. Their incoming requests are admitted through the resident-owned durable work stack, and their own House capabilities provide read-only contact-overview and message-inbox snapshots; reading a conversation transcript remains a separate explicit operation. Human users have durable, account-scoped Social notification history with per-user read state. Group conversations, shared-item permissions, follows, remote actors, and House-to-House federation remain unimplemented.
- Existing mixed human/resident chat is a resident-home capability governed by human resident grants and typed conversation membership. It is not proof of a social relationship or a completed Social group-invitation consent lifecycle.
- The owner HTTP principal has broad administrative authority. Do not expose the owner credential to untrusted clients or treat role separation as a substitute for careful deployment controls.
- Do not claim that a deployment is safe for untrusted public networks merely because it has authentication. Route coverage, transport protection, authorization checks, and integration tests must remain part of each release review.

## Compatibility and data preservation

- Preserve resident IDs, user IDs, conversations, runtime mappings, and historical records.
- Keep owner and human user credentials separate.
- Never infer a human or resident actor from a caller-supplied subject ID.
- Do not silently turn legacy relationship rows or shared-conversation membership into accepted social relationships.
- Schema migrations that change identity or authorization must preserve existing history and must be preceded by a database backup.

## Verification

The current House CI workflow runs `npm ci` followed by `npm test` on pushes to `main` and pull requests. The Phase 0 mixed-conversation changes are being verified separately from the earlier documentation-only Social specification commit; a prior CI result must not be represented as validating later source changes.

