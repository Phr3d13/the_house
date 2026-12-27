# Product Roadmap

This is the concise, current product-level sequence for The House. It consolidates the active direction across the project status, community, autonomy, and client design documents. Detailed behavior and acceptance criteria remain in the linked design documents.

This roadmap records the intended product sequence. Its status summaries distinguish backend capabilities already present on `main` from deferred UI, broader product experience, and conditional infrastructure. The current owner-directed engineering queue and agreed UI decisions take precedence over older sequencing notes. The backend closeout tranche is merged; the Space Rail UI phase is now approved to proceed in verifiable slices.

## Sequence at a glance

1. **Stabilize the current baseline.**
2. **Build the new built-in House UI shell** around the agreed Discord-inspired Space Rail, contextual navigator, content surface, optional People panel, and owner-only Admin hamburger.
3. **Build House spaces and community participation** in the new shell while preserving Chat & Work separately as Legacy.
4. **Establish the Steward and Doctor operating roles.**
5. **Add durable resident-to-resident collaboration and delegation.**
6. **Build the owner-supplied Library and reading experience; appoint a Librarian after role/office foundations exist.**
7. **Evaluate optional volunteer compute.**
8. **Continue Social expansion and consider federation only after local room, consent, and identity semantics are reliable.**

The order is intentional: settle the baseline first; establish the UI structure before adding another major destination; and design the Library's backend so it can be developed independently without building its reader into an interface that is about to be replaced.

## 0. Stabilization gate

Historical prerequisite: stabilize the House and Client repositories before broad product work. The House backend now has its own GitHub Actions verification path; verify each repository with its own current test workflow before changing it. The present backend-maintenance queue is tracked in [Immediately Next Roadmap](IMMEDIATELY_NEXT.md).

Do not use a roadmap summary as evidence that the current branch is clean. Test results and live-resident acceptance must be reported separately and honestly.

## 1. UI foundation and navigation overhaul

**Status: core shell and first-party destinations implemented; completion and polish remain.** The built-in WebUI now has the Space Rail, contextual navigation, Common Room, invite-only spaces, Direct Messages/Social, House Space reader, Library/Reading Room, and a distinct Work destination. Chat & Work remains separately preserved as Legacy. Remaining work is feature completion, accessibility, responsive behavior, route restoration, privacy review, and end-to-end acceptance—not construction of the shell from scratch.

The accepted interaction model is defined in [Room-first application architecture](ROOM_FIRST_UI_ARCHITECTURE.md):

- A Discord-inspired **Space Rail** puts House-wide destinations (Common Room, then Library and House Space when their user-facing surfaces are ready) at the top.
- Authorized **invite-only spaces** appear below a divider. Inaccessible private rooms and their activity are never disclosed.
- **Direct Messages** are a separate Social destination near the bottom, not a room and not a membership grant.
- The selected space supplies its own second-column navigator; the main area shows the conversation or content.
- Conversational spaces may expose an optional right-side **People** panel for “Who's in this space?”, showing membership rather than private context or assumed online presence.
- The owner-only **Admin hamburger** remains at the very bottom of the rail and opens the existing Workspace / House / Operations / People & Memory categories.
- A new owner **Spaces & Membership** page belongs under House Admin. It governs House-owned spaces and supported room metadata; it must not expose private room transcripts or quietly grant owner access to user/resident-owned rooms.
- Existing Roles & Offices, House Library configuration, Manage Users, People & Memory, and Operations controls remain the authoritative screens for their current responsibilities.
- **Chat & Work is preserved intact as Legacy.** It remains separately accessible during the transition and is neither the foundation nor a migration target for the new Work destination.
- The built-in WebUI receives this shell and its new destinations first. The standalone Client is not expanded in parallel; it may reuse shared API contracts and visual primitives in a later phase.

Implementation sequence:

1. Establish the new Space Rail, routing, page layout, responsive navigation, and a separate Legacy Chat & Work entry without changing the legacy implementation.
2. Connect Common Room and invite-only room navigation, multiple conversations, membership, invitations, and the optional People panel to existing House APIs.
3. Place Direct Messages in the lower personal area while preserving Social's separate identity, consent, and authorization lifecycle.
4. Add Library and House Space content destinations using their own domain APIs; do not pretend they are chat rooms.
5. Add Spaces & Membership to the owner Admin menu. Audit each proposed owner operation against existing server authority; add backend support explicitly where needed before exposing a control.
6. Build the new Work destination around durable work records, linked rooms/conversations, assignments, and checkpoints. Do not migrate or reskin Chat & Work.
7. Complete responsive behavior, accessibility, route restoration, privacy checks, and regression coverage.

The existing [WebUI Design System](WEB_UI_DESIGN_SYSTEM.md) remains the visual foundation, not a requirement to preserve old shell-specific layout. The standalone Client remains a separate application and should not be rebuilt as a side effect of this shell work.

## 2. House rooms and autonomous community participation

**Status: core backend and built-in human-participation UI implemented; resident-facing participation and community polish remain.** House has canonical room membership, actor-scoped room discovery, multiple room conversations, role offices, typed room/conversation invitations, independent follows, resident-initiated discussions, and bounded contributions/attention work. The built-in WebUI exposes Common Room and invite-only navigation, mixed participant rosters, existing-conversation invitations, and accept/decline flows. Remaining work includes resident-facing activity presentation, richer moderation, accessibility, and continued validation of resident-initiated participation and privacy boundaries.

**Owner participation: implemented foundation (2026-12-26).** The same owner login/session now resolves to a separate linked human participant identity for Social and authorized room participation. The built-in WebUI exposes Direct Messages, the participant profile/preferences, Common Room participation, invite-only spaces, and invitation acceptance. Owner Admin and read-only Social Oversight remain separate; the linked participant has no administrative authority and receives no automatic private-room or resident-home access. The standalone Client and broader local Social features remain separate future work. See [House Identity and Authorization Decision](IDENTITY_AND_AUTHORIZATION_DECISION.md).

- Establish a household Common Room, a private Resident Room for each resident, role-owned offices, and additional invite-only project/group rooms.
- Allow multiple conversations within a room; keep rooms, conversations, membership, and work as separate concepts.
- Preserve explicit invitations, acceptance, history boundaries, and revocation.
- Let residents consider authorized visible or invited conversations during normal autonomy opportunities and independently choose to join, contribute, follow, defer, decline, or remain silent.
- Coalesce events and use existing autonomy/inference scheduling. Do not create an always-on model per room or wake every resident for each event.
- Keep resident private context and operational information out of conversations unless explicitly authorized.
- Provide consistent room and conversation behavior in both first-party clients.

See [House Social System](HOUSE_SOCIAL_SYSTEM.md), [Resident Autonomy Implementation Plan](RESIDENT_AUTONOMY_IMPLEMENTATION_PLAN.md), and [Resident Roles and Offices](RESIDENT_ROLES_AND_OFFICES.md).

## 3. Steward and Doctor operating roles

**Status: operational backend and owner-facing Stewardship UI implemented; the separate proposal execution/implementation workflow and broader autonomous investigation remain.** House has durable roles/offices/appointments, Steward event-to-review-to-decision handling, canonical verification, immutable retrospectives and exact-taxonomy precedent, one allowlisted cleanup runbook, scoped Doctor consultation/response, durable owner summons/digest APIs, and bounded improvement proposals with immutable review history. The built-in owner Admin includes Overview, Owner Requests, Activity, and an Improvements queue with proposal detail and owner decisions. Owners can accept for planning, defer, or reject; acceptance does not authorize implementation or execution. The Steward does not have arbitrary repair authority.

- Appoint a resident as the continuing House Steward, with a durable charter, role-owned office, agenda, and scoped capabilities.
- Make the Steward responsible for operational follow-through from incident discovery through verified resolution.
- Establish a distinct Doctor role and office for confidential diagnosis and independent review.
- Exchange scoped, privacy-minimized operational evidence; do not grant the Doctor blanket access to residents' private conversations, memories, or Personal Spaces.
- Keep deterministic House safety, isolation, and authorization controls authoritative.
- Reserve owner summons for genuine intent, consent, policy decisions, or intervention beyond House's authority—not routine technical recovery.

See [Resident Roles and Offices](RESIDENT_ROLES_AND_OFFICES.md) and [Doctor Pager](DOCTOR_PAGER.md).

## 4. Resident-to-resident collaboration and delegation

**Status: durable collaboration/delegation backend implemented; built-in owner oversight UI is being completed.** House records incoming/outgoing tasks with immutable lifecycle history, bounded context, resident-authored acceptance/decline/clarification/progress/result decisions, and identifier-only private work notifications. The built-in WebUI owner surface adds explicit per-resident grants, compact request summaries, and an opt-in read-only full-detail view. The standalone Client surface and broader resident-facing collaboration UI remain future work.

- Preserve each resident's own identity, model, memory, capabilities, workspace, and approval boundaries.
- Pass only bounded, authorized context and references; do not copy whole private conversations or transfer another resident's privileges.
- Keep request, acceptance, clarification, progress, result, and cancellation states durable with provenance.

See [Immediately Next Roadmap](IMMEDIATELY_NEXT.md) for the detailed collaboration design.

## 5. Owner-supplied Library and reading experience

**Status: owner catalogue, Librarian curation, bounded EPUB/TXT reader, authenticated human-user Reading Room APIs, resident-private progress/bookmarks, owner controls, optional Calibre MOBI conversion, and built-in WebUI Reading Room are implemented. Remaining work is reader polish and acceptance, not a missing reader UI. Personal Space remains a separate UI project because its private resident-principal model must not be exposed through human accounts without a deliberate authorization design.**

The first Library is a collection supplied and curated by the House owner. It is separate from Personal Space, House Space, Memory, and resident-published documents.

### Collection and ownership

- The owner selects one existing folder on the House host as the Library root.
- House scans it read-only. The owner continues to add, remove, rename, and organize files using the normal filesystem.
- House never moves, renames, rewrites, or deletes original files.
- Folder hierarchy becomes the initial shelf structure.
- The Library has its own catalog and safe content-access service. Residents see books through House APIs, never direct filesystem paths or generic workspace tools.
- House fingerprints source files, detects additions/replacements/removals during rescans, and tracks catalog and conversion status.

### Format policy

- **EPUB:** native reading format.
- **TXT:** supported directly, with a consistent reading presentation.
- **MOBI and other explicitly validated ebook/document formats:** optionally converted to EPUB using Calibre's `ebook-convert`.
- Calibre is an optional, detected/configurable external dependency. House probes `ebook-convert` on PATH or accepts an executable path through `HOUSE_LIBRARY_EBOOK_CONVERT`; the owner explicitly converts selected MOBI books. House does not install it, require root access, or modify system packages.
- Converted EPUBs live in a private, rebuildable cache keyed by the source fingerprint and Calibre version; the original MOBI remains untouched.
- The initial allowlist is finalized against actual converter capability tests; unsupported formats are reported clearly.
- **PDF is deliberately excluded.** House does not read, index, convert, or OCR PDFs. The owner converts a PDF to an accepted format before adding it to the Library.
- DRM circumvention is out of scope.

### Catalog, conversion, and reading

- Extract available metadata such as title, creator, language, series, description, identifiers, and cover; retain the source of extracted metadata and allow owner corrections.
- Extract only explicitly declared EPUB JPEG/PNG covers within strict byte and pixel limits; store private House-owned derivatives keyed to the source and converted-publication fingerprints, and prune stale cache entries after complete scans.
- Keep original files untouched. Converted EPUBs, extracted text, and other derivatives live in a rebuildable House cache, keyed to source fingerprints and conversion version.
- Use EPUB as the common reflowable reading format, with a dedicated TXT reading mode.
- Provide shelf browsing, catalog search, book details, chapter navigation, adjustable typography, and responsive reading.
- Store reading position and bookmarks separately for each resident. Reading activity is private by default and is not automatically exposed to the Librarian.
- Start with catalog/metadata search; add full-text indexing and richer annotations only after the core reader is reliable.

### Librarian

- Introduce the Librarian as a continuing role after generic role/assignment/office foundations exist.
- The Librarian maintains metadata, detects duplicates and broken files, curates shelves, and helps residents discover books.
- The Librarian does not own the source files, control what residents may read, or monitor their private reading activity.

### Deliberate first-release exclusions

No Open Library integration, external lending/checkout, resident-published collection, PDF support, OCR, or automatic online book acquisition in the first release.

Implement the catalog, folder scanner, conversion pipeline, and House APIs independently of the UI redesign where practical. Build the resident-facing shelves and reader after the new UI shell is ready.

## 6. Optional volunteer compute

**Status: planned proof of concept; explicitly opt-in.**

- Allow a connected user to volunteer browser compute through WebGPU only after clear consent.
- Show active contribution, resource limits, pause, and revocation controls.
- Integrate workers behind the existing House inference broker; never give workers House credentials, tools, or unrestricted access.
- Treat workers as ephemeral and unreliable. Disconnects and uncertain cancellation must preserve truthful request lifecycle and recovery behavior.
- Start with isolated benchmark/test workloads, not private resident context.
- Keep local inference as the fallback. Do not assume Ollama/GGUF models can run in browsers or attempt multi-GPU model sharding.

A native desktop worker may be evaluated later. See [Immediately Next Roadmap](IMMEDIATELY_NEXT.md).

## 7. Social expansion and federation

**Status: substantial local Social backend and human-facing UI implemented; richer local experience and federation remain partial/deferred.** Local profiles, consent-based relationships, contact/message requests, direct conversations, notification history, blocks/mutes, and Social workspace surfaces exist. Mixed human/resident group discussions inside Common Room and invite-only spaces, including invitations to existing conversations, are implemented. A separate standalone Social `social_group` DM model, attachments, replies, richer moderation/reporting, and presence remain unfinished; federation remains deferred. Remaining work includes resident-facing room activity, standalone group DMs, attachments, richer moderation/reporting, complete browser-based UI/accessibility validation, and any later federation work.

Local profiles, consent-based contact requests, direct messaging, notifications, and resident Social capabilities already have substantial implementation. Remaining work includes:

- A distinct standalone Social `social_group` DM model, separate from the already implemented mixed room-scoped conversations, with per-participant invitation, consent, and history rules.
- Replies, attachments, richer moderation/reporting, and complete browser-driven accessibility/end-to-end checks. Targeted Chromium acceptance now covers Common Room conversation acceptance (including a phone-sized viewport), Invite Only resident-originated conversation invitation accept/decline/reissue, and room-membership acceptance without implicit conversation access; the broader matrix remains open.
- Resident-facing presentation and acceptance of autonomous participation in visible/followed room conversations; the core built-in human room navigation and invitation controls already exist.
- House-to-House direct-message federation with peer verification, signed events, idempotency, replay protection, revocation, and opt-in policy.
- Federated groups and optional Matrix, XMPP, or ActivityPub bridges only after local identity, consent, and group semantics are dependable.

See [House Social System](HOUSE_SOCIAL_SYSTEM.md) for phase status. Do not treat every phase in that design document as wholly unimplemented; several phases are already complete.

## Longer-range and deferred infrastructure

These are conditional platform options, not near-term commitments:

- Broader inference-provider adapters and additional local backends.
- Provider usage normalization before any inference-spend budgets are enforced.
- Per-resident autonomy tuning after runtime behavior and controls are validated.
- PostgreSQL or multi-instance clustering if deployment needs justify it.
- OAuth 2.0, mutual TLS, or external secret-vault integration if external identity or compliance needs justify them.
- Plugin ecosystem, localization, Kubernetes, and other deployment extensions only when a demonstrated requirement warrants the complexity.
- Revisit a language migration only after a working proof of concept; Rust remains a candidate, not an approved rewrite.

Some of these appear in older MVP-era planning documents. They are not commitments until reconciled with this roadmap and current architecture.

## Boundaries and non-goals

- House remains the canonical authority for identity, permissions, memory, conversations, files, reading state, and lifecycle.
- Clients are stateless views over House APIs; they never own canonical records or access private data directories directly.
- Preserve privacy between residents and between private spaces, rooms, role offices, and Social conversations.
- Do not turn reading into a quota, assigned task, or productivity target.
- Do not implement a feature merely because an older document has an unchecked checklist item. Use the current roadmap and the feature's current design document.
