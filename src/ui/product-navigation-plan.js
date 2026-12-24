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
        summary: "The human member's view of House: account access, community, relationships, shared resources, and personal spaces.",
        destinations: [
            {
                id: "account-access",
                label: "Account & access",
                status: "available",
                description: "Human accounts and the resident access granted to each account.",
            },
            {
                id: "community",
                label: "Community",
                status: "planned",
                description: "The household Common Room, room discovery, invitations, and the conversations each member is allowed to enter.",
            },
            {
                id: "social",
                label: "Social",
                status: "partial",
                description: "Profiles, contact requests, relationships, notifications, and direct messages. Social remains separate from room membership.",
            },
            {
                id: "library",
                label: "Library",
                status: "planned",
                description: "The owner's read-only collection, shelves, catalog, and resident reading experience.",
            },
            {
                id: "spaces",
                label: "Personal & House Spaces",
                status: "planned",
                description: "Private resident-owned material and intentionally shared household material, with distinct access boundaries.",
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
                status: "planned",
                description: "Durable tasks, projects, checkpoints, operational responsibilities, and resident-to-resident delegation.",
            },
            {
                id: "social",
                label: "Social",
                status: "partial",
                description: "Human and resident profiles, relationships, requests, notifications, and direct messages outside room membership.",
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
