import test from "node:test";
import assert from "node:assert/strict";
import {
    CLIENT_OWNER_ONLY_ELEMENT_IDS,
    SERVER_ADMIN_DESTINATIONS,
    SERVER_NAVIGATION_CATEGORIES,
    SERVER_OWNER_ONLY_ELEMENT_IDS,
    STANDALONE_CLIENT_WORKSPACES,
    getVisibleNavigationEntries,
    isNavigationEntryAvailable,
    resolveAvailableNavigationEntryId,
    resolveNextNavigationEntryId,
} from "../src/ui/navigation-model.js";

test("server navigation preserves the four established administration categories", () => {
    assert.deepEqual(
        SERVER_NAVIGATION_CATEGORIES.map(entry => entry.id),
        ["workspace", "house", "operations", "people-memory"],
    );
    assert.deepEqual(
        getVisibleNavigationEntries(SERVER_NAVIGATION_CATEGORIES, "user").map(entry => entry.id),
        ["workspace"],
    );
    assert.deepEqual(
        getVisibleNavigationEntries(SERVER_NAVIGATION_CATEGORIES, "owner").map(entry => entry.id),
        ["workspace", "house", "operations", "people-memory"],
    );
});

test("server administration destinations remain owner-visible and grouped by their current category", () => {
    assert.ok(SERVER_ADMIN_DESTINATIONS.length > 0);
    assert.ok(SERVER_ADMIN_DESTINATIONS.every(entry => entry.access === "owner"));
    for (const entry of SERVER_ADMIN_DESTINATIONS) {
        assert.ok(SERVER_NAVIGATION_CATEGORIES.some(category => category.id === entry.category));
        assert.equal(isNavigationEntryAvailable(entry, "user"), false);
        assert.equal(isNavigationEntryAvailable(entry, "owner"), true);
        assert.ok(entry.buttonId && entry.modalId);
    }
});

test("tool approvals are surfaced as a popup, not an administration destination", () => {
    assert.equal(SERVER_ADMIN_DESTINATIONS.some(entry => entry.id === "tool-approvals"), false);
    assert.equal(SERVER_OWNER_ONLY_ELEMENT_IDS.includes("toolApprovalsBtn"), false);
});

test("Resident Manager, Import, and Export are separate People & Memory destinations", () => {
    const peopleEntries = SERVER_ADMIN_DESTINATIONS
        .filter(entry => entry.category === "people-memory")
        .map(entry => entry.id);
    assert.deepEqual(
        peopleEntries,
        ["manage-users", "resident-manager", "resident-import", "resident-export", "memory-palace", "roles-offices"],
    );
    for (const id of ["resident-manager", "resident-import", "resident-export", "roles-offices"]) {
        const entry = SERVER_ADMIN_DESTINATIONS.find(item => item.id === id);
        assert.equal(entry?.access, "owner");
        assert.ok(entry?.buttonId && entry?.modalId);
    }
});

test("owner-only presentation elements stay explicitly catalogued per application", () => {
    assert.ok(SERVER_OWNER_ONLY_ELEMENT_IDS.includes("houseEventStreamStatus"));
    assert.ok(SERVER_OWNER_ONLY_ELEMENT_IDS.includes("doctorReportNotifications"));
    assert.ok(CLIENT_OWNER_ONLY_ELEMENT_IDS.includes("clientSettingsBtn"));
    assert.ok(!SERVER_OWNER_ONLY_ELEMENT_IDS.includes("socialWorkspaceTab"));
    assert.ok(!CLIENT_OWNER_ONLY_ELEMENT_IDS.includes("socialWorkspaceTab"));
});

test("standalone workspaces preserve the distinct Chat & Work and human-user Social surfaces", () => {
    assert.deepEqual(
        getVisibleNavigationEntries(STANDALONE_CLIENT_WORKSPACES, "owner").map(entry => entry.id),
        ["chat"],
    );
    assert.deepEqual(
        getVisibleNavigationEntries(STANDALONE_CLIENT_WORKSPACES, "user").map(entry => entry.id),
        ["chat", "social"],
    );
    assert.equal(resolveAvailableNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "social", "user", "chat"), "social");
    assert.equal(resolveAvailableNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "social", "owner", "chat"), "chat");
    assert.equal(resolveAvailableNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "unknown", "user", "chat"), "chat");
});

test("unknown navigation access classes fail closed", () => {
    assert.equal(isNavigationEntryAvailable({ id: "future", access: "unrecognized" }, "owner"), false);
    assert.equal(isNavigationEntryAvailable(null, "owner"), false);
});

test("keyboard navigation wraps and respects role-visible destinations", () => {
    assert.equal(resolveNextNavigationEntryId(SERVER_NAVIGATION_CATEGORIES, "workspace", "ArrowRight", "owner"), "house");
    assert.equal(resolveNextNavigationEntryId(SERVER_NAVIGATION_CATEGORIES, "workspace", "ArrowLeft", "owner"), "people-memory");
    assert.equal(resolveNextNavigationEntryId(SERVER_NAVIGATION_CATEGORIES, "house", "Home", "owner"), "workspace");
    assert.equal(resolveNextNavigationEntryId(SERVER_NAVIGATION_CATEGORIES, "house", "End", "owner"), "people-memory");
    assert.equal(resolveNextNavigationEntryId(SERVER_NAVIGATION_CATEGORIES, "workspace", "ArrowRight", "user"), "workspace");
    assert.equal(resolveNextNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "chat", "ArrowRight", "user"), "social");
    assert.equal(resolveNextNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "social", "ArrowRight", "user"), "chat");
    assert.equal(resolveNextNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "chat", "End", "owner"), "chat");
    assert.equal(resolveNextNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "chat", "PageDown", "user"), null);
    assert.equal(resolveNextNavigationEntryId(STANDALONE_CLIENT_WORKSPACES, "missing", "ArrowRight", "user"), null);
});
