/**
 * Planned first-party navigation areas for the built-in House shell.
 *
 * This is a product map, not a list of live routes or grants. The House API
 * remains authoritative for identity, authorization, and durable state.
 */

const freezeAreas = areas => Object.freeze(areas.map(area => Object.freeze({
    ...area,
    destinations: Object.freeze(area.destinations.map(destination => Object.freeze(destination))),
})));

export const HOUSE_PRODUCT_NAVIGATION_AREAS = freezeAreas([
    {
        id: "user",
        label: "User",
        summary: "The human member's personal view of House: their identity, invitations, notifications, and activity.",
        destinations: [
            {
                id: "profile-preferences",
                label: "Profile & preferences",
                status: "planned",
                description: "A human member's own profile, account preferences, accessibility, and notification settings. Account administration remains in Admin.",
            },
            {
                id: "invitations",
                label: "Invitations",
                status: "planned",
                description: "Room and collaboration invitations addressed to this member, with explicit accept, decline, and history-access choices.",
            },
            {
                id: "inbox-notifications",
                label: "Inbox & notifications",
                status: "partial",
                description: "A personal place for meaningful updates, Social notifications, and requests requiring the member's attention.",
            },
            {
                id: "personal-activity",
                label: "Personal activity",
                status: "planned",
                description: "A privacy-aware view of the member's own recent conversations, work, and decisions across House.",
            },
        ],
    },
    {
        id: "client",
        label: "Client",
        summary: "The everyday application organized around places, conversations, and work rather than a global resident selector.",
        destinations: [
            {
                id: "community",
                label: "Community",
                status: "planned",
                description: "Common Room, Resident Rooms, role offices, and invite-only project/group rooms with multiple conversations per room.",
            },
            {
                id: "work",
                label: "Work",
                status: "partial",
                description: "The existing Chat & Work surface is a starting point; durable tasks, projects, checkpoints, and delegation will make Work a full destination.",
            },
            {
                id: "social",
                label: "Social",
                status: "partial",
                description: "Profiles, relationships, requests, notifications, and direct messages outside room membership.",
            },
            {
                id: "library",
                label: "Library & Reading Room",
                status: "planned",
                description: "Browse the owner-curated collection and read supported books with resident-specific reading positions.",
            },
            {
                id: "spaces",
                label: "Spaces",
                status: "planned",
                description: "Access Personal Space and House Space through House-controlled APIs without conflating them with rooms.",
            },
        ],
    },
    {
        id: "resident",
        label: "Resident",
        summary: "A resident's own places, responsibilities, authorized collaboration, and ability to choose when to participate.",
        destinations: [
            {
                id: "resident-room",
                label: "Resident Room",
                status: "planned",
                description: "A resident-owned conversational home with explicit guest invitations, membership, and history boundaries.",
            },
            {
                id: "role-offices",
                label: "Role Offices",
                status: "planned",
                description: "Continuing role-owned offices, including separate Steward and Doctor offices that survive holder changes.",
            },
            {
                id: "community-participation",
                label: "Community participation",
                status: "foundation",
                description: "Autonomy and scheduling foundations exist; room-aware discovery and the resident's durable join, follow, contribute, defer, decline, or remain-silent choices are future work.",
            },
            {
                id: "work-collaboration",
                label: "Work & collaboration",
                status: "planned",
                description: "Resumable work and bounded resident-to-resident delegation that preserve each resident's identity and authority.",
            },
            {
                id: "memory-spaces",
                label: "Memory & Personal Space",
                status: "foundation",
                description: "Resident memory and review foundations exist; a distinct private content space and its navigation remain separate future work.",
            },
            {
                id: "steward-doctor",
                label: "Steward & Doctor",
                status: "planned",
                description: "Continuing operational and confidential-review roles with separate charters, offices, and scoped authority.",
            },
        ],
    },
]);

export const PRODUCT_NAVIGATION_STATUS_LABELS = Object.freeze({
    available: "Available",
    partial: "Partially available",
    foundation: "Foundation exists",
    planned: "Planned",
});
