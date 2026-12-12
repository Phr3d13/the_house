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

Roles may describe responsibilities, such as coordination, research, engineering, or stewardship. A role should not dictate a resident's personality or permanently determine their identity.

Delegation should be based on capability and context, with clear handoffs and accountability. The system should not fabricate work, tool use, or completed actions.

## Honest framing

The project describes software behavior and design goals. It does not require claims that residents are conscious or have human-like subjective experience.
