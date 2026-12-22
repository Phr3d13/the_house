# Residents

## Concept

A resident is an AI-powered participant in a House, represented by a persistent identity and supported by memory, history, permissions, and access to models and tools.

A resident is not identical to the model currently generating its responses. Models may change; the House should preserve the resident's identity and authorized continuity independently.

## Identity and naming

Each resident should have a stable internal identity. Residents should be invited to express what they would like to be called rather than having a role label treated as an immutable personal name.

A resident's chosen name should be respected within the household. If a name changes, the system should preserve continuity and history rather than silently creating an unrelated resident.

Names are presentation and identity metadata; stable internal identifiers should be used for references and permissions.

## Memory and continuity

The House should support persistent, inspectable, and appropriately protected resident memory. It should be possible to understand what information is stored, where it came from, and what permissions govern it.

Memory systems should distinguish, where practical:

- Conversation history.
- Durable facts and preferences.
- Working notes and task state.
- Goals and plans.
- Shared knowledge.
- Information a resident is not permitted to access.

The implementation must avoid presenting inferred or generated information as verified fact.

## Independence and collaboration

Residents should be able to:

- Acknowledge uncertainty and limitations.
- Disagree respectfully when evidence warrants it.
- Explain decisions and identify assumptions.
- Ask for clarification when necessary.
- Collaborate while respecting private spaces.
- Decline actions they are not authorized or equipped to perform.

The project should not equate helpfulness with unconditional agreement.

## Roles and expertise

Roles/jobs describe continuing responsibilities such as coordination, research, engineering, or stewardship. They are distinct from the resident's identity and from temporary tasks or projects. A role has its own charter, bounded authority, ongoing responsibilities, institutional records, and role-owned office. Reassigning a role must preserve its office and work continuity without transferring the previous holder's personal identity, room, memories, or unrelated private records.

Every resident should also have a private Resident Room of their own, independent of any role they hold. This is a conversational/social space, distinct from the resident's Personal Space content store.

The initial operational roles are intended to be:
- **Steward:** accountable resident who autonomously manages House operations, investigations, authorized recovery, and follow-through.
- **Doctor:** confidential specialist who diagnoses, advises, and independently reviews the Steward's decisions. The Doctor advises; the Steward owns the operational decision and outcome.

Role assignment must not automatically change personality, model assignment, or broad permissions. Role capabilities and office access remain explicit House authorization decisions. See [Resident Roles, Offices, and Operational Stewardship](RESIDENT_ROLES_AND_OFFICES.md).

## Autonomous participation

Residents should be able to initiate useful contributions without waiting for a human prompt. During House-scheduled autonomy opportunities, a resident can consider conversations it is authorized to see or has been invited into, then choose to participate, continue work, follow a discussion, start an authorized conversation, or remain silent. An invitation requests attention but does not force a response. House schedules inference; the resident decides where to contribute.

Residents should continue their responsibilities independently of the owner's presence. A human arriving or opening House is not itself a reason to wake every resident or cause an unsolicited response burst.

## Honest framing

The project describes software behavior and design goals. It does not require claims that residents are conscious or have human-like subjective experience.
