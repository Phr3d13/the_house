/**
 * Declarative destination and access-visibility model shared by House's two
 * browser shells. This controls presentation only; House APIs remain the
 * authority for authentication, authorization, and durable state.
 */

const freezeEntries = entries => Object.freeze(entries.map(entry => Object.freeze(entry)));

export const SERVER_NAVIGATION_CATEGORIES = freezeEntries([
    { id: "workspace", label: "Workspace", tabId: "workspaceMenuCategoryTab", panelId: "workspaceMenuPanel", access: "any" },
    { id: "house", label: "House", tabId: "houseMenuCategoryTab", panelId: "houseMenuPanel", access: "owner" },
    { id: "operations", label: "Operations", tabId: "operationsMenuCategoryTab", panelId: "operationsMenuPanel", access: "owner" },
    { id: "people-memory", label: "People & Memory", tabId: "peopleMemoryMenuCategoryTab", panelId: "peopleMemoryMenuPanel", access: "owner" },
]);

export const SERVER_ADMIN_DESTINATIONS = freezeEntries([
    { id: "house-settings", buttonId: "houseSettingsBtn", category: "house", modalId: "houseSettingsModal", access: "owner" },
    { id: "model-manager", buttonId: "modelManagerBtn", category: "house", modalId: "managedModelManagerModal", access: "owner" },
    { id: "model-space", buttonId: "modelSpaceBtn", category: "house", modalId: "modelSpaceModal", access: "owner" },
    { id: "directory-access-manager", buttonId: "directoryAccessManagerBtn", category: "house", modalId: "directoryAccessManagerModal", access: "owner" },
    { id: "spaces-membership", buttonId: "spacesMembershipBtn", category: "house", modalId: "spacesMembershipModal", access: "owner" },
    { id: "terminal-configurator", buttonId: "terminalConfiguratorBtn", category: "operations", modalId: "terminalHudModal", access: "owner" },
    { id: "tool-proposals", buttonId: "toolProposalsBtn", category: "operations", modalId: "toolProposalsModal", access: "owner" },
    { id: "owner-stewardship", buttonId: "ownerStewardshipBtn", category: "operations", modalId: "ownerStewardshipModal", access: "owner" },
    { id: "house-library", buttonId: "houseLibraryBtn", category: "operations", modalId: "houseLibraryModal", access: "owner" },
    { id: "developer-access", buttonId: "developerAccessBtn", category: "operations", modalId: "developerAccessModal", access: "owner" },
    { id: "manage-users", buttonId: "manageUsersBtn", category: "people-memory", modalId: "manageUsersModal", access: "owner" },
    { id: "resident-manager", buttonId: "residentManagerBtn", category: "people-memory", modalId: "residentManagerModal", access: "owner" },
    { id: "resident-import", buttonId: "residentImportBtn", category: "people-memory", modalId: "residentImportModal", access: "owner" },
    { id: "resident-export", buttonId: "residentExportBtn", category: "people-memory", modalId: "residentExportModal", access: "owner" },
    { id: "memory-palace", buttonId: "memoryPalaceBtn", category: "people-memory", modalId: "memoryPalaceModal", access: "owner" },
    { id: "roles-offices", buttonId: "rolesOfficesBtn", category: "people-memory", modalId: "rolesOfficesModal", access: "owner" },
]);

export const SERVER_OWNER_ONLY_ELEMENT_IDS = Object.freeze([
    ...SERVER_ADMIN_DESTINATIONS.map(entry => entry.buttonId),
    "addResidentBtn", "houseAdminMenuButton",
    "hostResourceStatus", "hostResourceStatusToggle", "inferenceUsagePanel",
    "houseEventStreamStatus", "doctorReportNotifications",
]);

export const STANDALONE_CLIENT_WORKSPACES = freezeEntries([
    { id: "chat", label: "Chat & Work", tabId: "chatWorkspaceTab", panelId: "chatWorkspacePanel", access: "any" },
    { id: "social", label: "Social", tabId: "socialWorkspaceTab", panelId: "socialWorkspacePanel", access: "user" },
]);

export const CLIENT_OWNER_ONLY_ELEMENT_IDS = Object.freeze([
    "houseSettingsBtn", "terminalConfiguratorBtn", "toolProposalsBtn",
    "editResidentBtn", "memoryPalaceBtn", "addResidentBtn",
    "hostResourceStatusToggle", "inferenceUsagePanel", "toolApprovalsBtn",
    "hostResourceStatusPanel", "clientSettingsBtn",
]);

export function isNavigationEntryAvailable(entry, role) {
    if (!entry || typeof entry !== "object") return false;
    switch (entry.access) {
        case "owner":
            return role === "owner";
        case "user":
            return role === "user";
        case "authenticated":
            return role === "owner" || role === "user";
        case "any":
        case undefined:
        case null:
            return true;
        default:
            return false;
    }
}

export function getVisibleNavigationEntries(entries, role) {
    return (Array.isArray(entries) ? entries : []).filter(entry => isNavigationEntryAvailable(entry, role));
}

export function resolveAvailableNavigationEntryId(entries, requestedId, role, fallbackId = null) {
    const visibleEntries = getVisibleNavigationEntries(entries, role);
    const requested = visibleEntries.find(entry => entry.id === requestedId);
    if (requested) return requested.id;
    const fallback = visibleEntries.find(entry => entry.id === fallbackId);
    return fallback?.id ?? visibleEntries[0]?.id ?? null;
}

/**
 * Resolve the next visible destination for a horizontal tablist.
 * Arrow navigation wraps; Home and End jump to the visible boundaries.
 * Returning null for unsupported keys or an unknown active id keeps callers
 * from moving focus outside the navigation model.
 */
export function resolveNextNavigationEntryId(entries, currentId, key, role) {
    const visibleEntries = getVisibleNavigationEntries(entries, role);
    const currentIndex = visibleEntries.findIndex(entry => entry.id === currentId);
    if (currentIndex < 0 || visibleEntries.length === 0) return null;

    let nextIndex;
    switch (key) {
        case "ArrowRight":
            nextIndex = (currentIndex + 1) % visibleEntries.length;
            break;
        case "ArrowLeft":
            nextIndex = (currentIndex - 1 + visibleEntries.length) % visibleEntries.length;
            break;
        case "Home":
            nextIndex = 0;
            break;
        case "End":
            nextIndex = visibleEntries.length - 1;
            break;
        default:
            return null;
    }
    return visibleEntries[nextIndex]?.id ?? null;
}
