import {
    readActiveResidentId,
    writeActiveResidentId,
    readActiveConversationId,
    writeActiveConversationId,
    resolveResidentSelection,
    resolveConversationSelection,
} from "./active-workspace.js";
import { mergeModelCatalogs } from "./model-catalog.js";
import { getBrowserTimeZone, setHouseUiTimeZone, formatHouseUiDateTime, formatHouseUiDate, formatHouseUiTime, parseHouseUiTimestamp } from "./date-time.js";
import { getStandaloneCapabilityOutcomes, getStandaloneProviderOutcomes } from "./work-recovery-counts.js";
import { SERVER_ADMIN_DESTINATIONS, SERVER_NAVIGATION_CATEGORIES, SERVER_OWNER_ONLY_ELEMENT_IDS, getVisibleNavigationEntries, isNavigationEntryAvailable, resolveNextNavigationEntryId } from "./navigation-model.js";
import { createDialogFocusManager } from "./dialog-focus.js";
import { mountProductNavigation } from "./product-navigation.js";
import { mountSpaceRail } from "./space-rail.js";
import { mountCommonRoomWorkspace } from "./common-room.js";
import { mountInviteOnlySpaces } from "./invite-only-spaces.js";
import { mountHouseSpaceWorkspace } from "./house-space.js";
import { mountHouseLibraryWorkspace } from "./library-reader.js";
import { mountHouseWorkWorkspace } from "./work-workspace.js";

/**
 * The House Client
 * Simple web UI for managing and chatting with AI residents
 */

import { describeHostResourceStatus } from "./host-resource-status.js";
import { HumanInteractionLeaseController } from "./human-interaction-lease.js";
import { HouseSocialWorkspace } from "./social-workspace.js";
import { mountDirectoryAccessManager } from "./directory-access-manager.js";
import { mountOwnerAdminPages } from "./owner-admin-pages.js";
import { loadAllResidentAccessOptions } from "./resident-access-pagination.js";
import { searchManagedModelCatalog as rankManagedModelSuggestions } from "../model-catalog-search.js";

const API_BASE_URL = `${window.location.origin}/api/v1`;

const ownerAdminPages = mountOwnerAdminPages({
    apiBaseUrl: API_BASE_URL,
    request: (url, init) => apiFetch(url, init),
    getAccessRole: () => currentAccessRole,
    getParticipantAvailable: () => currentParticipantAvailable,
    onOpenReadingRoom: item => {
        if (item) houseLibraryWorkspace?.openBook(item);
        spaceRail?.navigate("library");
    },
});

let ownerLoginInProgress = null;
let resolveOwnerLogin = null;
let currentAccessRole = null;
let currentParticipantAvailable = false;
let residents = [];
let residentsLoaded = false;
let socialWorkspace = null;
let directMessagesWorkspace = null;
let inviteOnlySpaces = null;
let houseSpaceWorkspace = null;
let houseLibraryWorkspace = null;
let houseWorkWorkspace = null;

let activeWorkspaceLocalStorage = null;
let activeWorkspaceSessionStorage = null;
try { activeWorkspaceLocalStorage = window.localStorage; } catch {}
try { activeWorkspaceSessionStorage = window.sessionStorage; } catch {}

function rememberResidentSelection(residentId) {
    writeActiveResidentId(activeWorkspaceLocalStorage, activeWorkspaceSessionStorage, currentAccessRole, residentId);
}

function rememberedResidentSelection() {
    return readActiveResidentId(activeWorkspaceLocalStorage, activeWorkspaceSessionStorage, currentAccessRole);
}

function rememberConversationSelection(residentId, conversationId) {
    writeActiveConversationId(activeWorkspaceLocalStorage, activeWorkspaceSessionStorage, currentAccessRole, residentId, conversationId);
}

function rememberedConversationSelection(residentId) {
    return readActiveConversationId(activeWorkspaceLocalStorage, activeWorkspaceSessionStorage, currentAccessRole, residentId);
}


const paletteLibraryToggle = document.getElementById("paletteLibraryToggle");
const paletteLibraryPopover = document.getElementById("paletteLibraryPopover");

function setPaletteLibraryPopoverOpen(open) {
    if (!paletteLibraryToggle || !paletteLibraryPopover) return;
    const expanded = Boolean(open) && !paletteLibraryToggle.hidden;
    paletteLibraryToggle.setAttribute("aria-expanded", String(expanded));
    paletteLibraryPopover.hidden = !expanded;
}

paletteLibraryToggle?.addEventListener("click", () => {
    setPaletteLibraryPopoverOpen(paletteLibraryToggle.getAttribute("aria-expanded") !== "true");
});

document.addEventListener("pointerdown", event => {
    if (paletteLibraryToggle?.contains(event.target) || paletteLibraryPopover?.contains(event.target)) return;
    setPaletteLibraryPopoverOpen(false);
});

document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || paletteLibraryPopover?.hidden) return;
    setPaletteLibraryPopoverOpen(false);
    paletteLibraryToggle?.focus();
});


const socialWorkspaceTab = document.getElementById("socialWorkspaceTab");
const socialWorkspaceRoot = document.getElementById("socialWorkspaceRoot");

const sidebarMenuDestinationConfig = SERVER_ADMIN_DESTINATIONS;
const sidebarMenuDestinationByButton = new Map(sidebarMenuDestinationConfig.map(item => [item.buttonId, item]));
let activeSidebarMenuDestination = null;

function mountSidebarMenuDestinations() {
    for (const entry of sidebarMenuDestinationConfig) {
        const host = sidebarMenu?.querySelector('[data-sidebar-menu-view-host="' + entry.category + '"]');
        const modal = document.getElementById(entry.modalId);
        if (!host || !modal) continue;
        modal.classList.add("sidebar-menu-embedded-view");
        modal.dataset.sidebarMenuModal = entry.buttonId;
        modal.setAttribute("role", "region");
        modal.removeAttribute("aria-modal");
        host.append(modal);
    }
}

function clearSidebarMenuDestination() {
    activeSidebarMenuDestination = null;
    for (const entry of sidebarMenuDestinationConfig) {
        const button = document.getElementById(entry.buttonId);
        const modal = document.getElementById(entry.modalId);
        if (button) button.setAttribute("aria-current", "false");
        if (modal) modal.classList.add("hidden");
    }
}

function activateSidebarMenuDestination(buttonId, { openMenu = false } = {}) {
    const entry = sidebarMenuDestinationByButton.get(buttonId);
    if (!isNavigationEntryAvailable(entry, currentAccessRole) || !setSidebarMenuCategory(entry.category)) return false;
    for (const other of sidebarMenuDestinationConfig) {
        const button = document.getElementById(other.buttonId);
        const modal = document.getElementById(other.modalId);
        if (button) button.setAttribute("aria-current", other.buttonId === buttonId ? "page" : "false");
        if (modal && other.buttonId !== buttonId) modal.classList.add("hidden");
    }
    activeSidebarMenuDestination = buttonId;
    if (openMenu) setSidebarMenuOpen(true);
    return true;
}

function setSocialMenuOpen(open) {
    if (!socialWorkspaceRoot || !socialWorkspaceTab) return;
    const visible = Boolean(open) && currentAccessRole !== null && !socialWorkspaceTab.hidden;
    socialWorkspaceRoot.hidden = !visible;
    socialWorkspaceTab.classList.toggle("is-active", visible);
    socialWorkspaceTab.setAttribute("aria-current", visible ? "page" : "false");
    if (visible) {
        setHumanInteractionEngaged(false);
        socialWorkspace?.show();
    } else {
        socialWorkspace?.hide();
    }
}

socialWorkspaceTab?.addEventListener("click", () => {
    const open = socialWorkspaceRoot?.hidden !== false;
    clearSidebarMenuDestination();
    setSocialMenuOpen(open);
});

function setAccessRole(role, participant = null) {
    const existingDirectMessagesWorkspace = directMessagesWorkspace;
    currentAccessRole = role === "user" ? "user" : "owner";
    currentParticipantAvailable = currentAccessRole === "user" || participant?.available === true;
    setHouseUiTimeZone(currentAccessRole === "user" ? getBrowserTimeZone() : null);
    document.body.dataset.accessRole = currentAccessRole;
    ownerAdminPages.setAccessRole(currentAccessRole);
    inviteOnlySpaces?.setAccessRole(currentAccessRole, currentParticipantAvailable);
    spaceRail.setAccessRole(currentAccessRole, currentParticipantAvailable);
    houseLibraryWorkspace?.setAccessRole(currentAccessRole, currentParticipantAvailable);
    houseWorkWorkspace?.setAccessRole(currentAccessRole);
    if (socialWorkspaceTab) socialWorkspaceTab.hidden = false;
    socialWorkspace?.setRole(currentAccessRole);
    if (existingDirectMessagesWorkspace) existingDirectMessagesWorkspace.setRole(
        currentParticipantAvailable ? "user" : null,
        { includeAccountSettings: currentAccessRole === "user" },
    );
    setSocialMenuOpen(false);
    if (houseAdminRail) houseAdminRail.hidden = false;
    for (const entry of SERVER_NAVIGATION_CATEGORIES) {
        const available = Boolean(getVisibleNavigationEntries([entry], currentAccessRole).length);
        const tab = document.getElementById(entry.tabId);
        if (tab) tab.hidden = !available;
    }
    for (const id of SERVER_OWNER_ONLY_ELEMENT_IDS) {
        const element = document.getElementById(id);
        if (element) element.hidden = currentAccessRole !== "owner";
    }
    setSidebarMenuCategory("workspace");
    if (currentAccessRole === "owner") {
        void loadDoctorReports();
    } else {
        doctorReportLoadRevision += 1;
        doctorReports.clear();
        renderDoctorReports();
    }
    // The owner may have hidden residents in the sidebar. Human-user sessions
    // intentionally show every resident granted to that account.
    renderResidentList();
    commonRoomWorkspace?.refreshResidentVisibility();
    if (currentAccessRole !== "owner") closeSidebarMenu();
}

const sidebarMenu = document.getElementById("sidebarMenu");
const houseAdminRail = document.getElementById("houseAdminRail");
const houseAdminMenuButton = document.getElementById("houseAdminMenuButton");
const houseSpaceAdminButton = document.getElementById("houseSpaceAdminButton");
// The existing Admin dialog is moved out of the legacy app so that app can be
// inert while the new shell is active. The dialog node and its handlers stay intact.
if (sidebarMenu && document.querySelector(".app")?.contains(sidebarMenu)) {
    document.body.append(sidebarMenu);
}
let spaceRail = null;
const commonRoomWorkspace = mountCommonRoomWorkspace({
    root: document.getElementById("houseSpaceShell"),
    request: apiFetch,
    apiBaseUrl: API_BASE_URL,
    getAccessRole: () => currentAccessRole,
    getParticipantAvailable: () => currentParticipantAvailable,
    getHiddenResidentIds: () => residentsLoaded
        ? residents.filter(resident => resident.sidebar_visible === false).map(resident => resident.id)
        : null,
    onLeaveRoom: () => {
        void inviteOnlySpaces?.refresh();
        spaceRail?.navigate("common-room");
    },
    onRoomAccessLost: () => {
        void inviteOnlySpaces?.refresh();
        spaceRail?.navigate("common-room", { replace: true });
    },
    onRoomUpdated: () => {
        void inviteOnlySpaces?.refresh();
    },
});
spaceRail = mountSpaceRail({
    root: document.getElementById("houseSpaceShell"),
    getAccessRole: () => currentAccessRole,
    onOpenAdmin: () => setSidebarMenuOpen(Boolean(sidebarMenu?.hidden), { restoreFocus: !sidebarMenu?.hidden }),
    onRouteChange: (route, visible, roomId) => {
        commonRoomWorkspace.setRoute(route, visible, roomId);
        inviteOnlySpaces?.setRoute(route, visible, roomId);
        houseSpaceWorkspace?.setRoute(route, visible);
        houseLibraryWorkspace?.setRoute(route, visible, currentAccessRole);
        houseWorkWorkspace?.setRoute(route, visible, currentAccessRole);
        const workActive = Boolean(visible && route === "work");
        const houseWorkArea = document.getElementById("houseSpaceWorkArea");
        if (houseWorkArea) houseWorkArea.hidden = !workActive;
        const directMessagesActive = Boolean(visible && route === "direct-messages" && currentParticipantAvailable);
        const workContext = document.getElementById("houseSpaceWorkContext");
        const contextEmpty = document.getElementById("houseSpaceContextEmpty");
        const conversationList = document.getElementById("houseSpaceConversationList");
        if (workContext) workContext.hidden = !workActive;
        if (contextEmpty) contextEmpty.hidden = workActive;
        if (conversationList) conversationList.hidden = workActive;
        if (workActive) {
            const contextTitle = document.getElementById("houseSpaceContextTitle");
            const contextLabel = document.getElementById("houseSpaceContextLabel");
            const contextEyebrow = document.getElementById("houseSpaceContextEyebrow");
            if (contextTitle) contextTitle.textContent = "Work";
            if (contextLabel) contextLabel.textContent = "RESIDENT WORK";
            if (contextEyebrow) contextEyebrow.textContent = "HOUSE WORK";
            const mainEyebrow = document.getElementById("houseSpaceMainEyebrow");
            const mainTitle = document.getElementById("houseSpaceMainTitle");
            const mainSummary = document.getElementById("houseSpaceMainSummary");
            if (mainEyebrow) mainEyebrow.textContent = "THE HOUSE / WORK";
            if (mainTitle) mainTitle.textContent = "Work";
            if (mainSummary) mainSummary.textContent = "Projects, goals, tasks, and next actions across the residents you can access.";
        }
        const directMessagesArea = document.getElementById("houseSpaceDirectMessagesArea");
        const directMessagesRoot = document.getElementById("houseSpaceDirectMessagesRoot");
        const commonRoomContent = document.getElementById("houseSpaceMainContent");
        if (directMessagesArea) directMessagesArea.hidden = !directMessagesActive;
        if (commonRoomContent) commonRoomContent.hidden = directMessagesActive || workActive;
        if (directMessagesActive) {
            if (!directMessagesWorkspace) {
                directMessagesWorkspace = new HouseSocialWorkspace({
                    root: directMessagesRoot,
                    apiBaseUrl: API_BASE_URL,
                    request: (url, init) => apiFetch(url, init),
                    role: "user",
                    includeAccountSettings: currentAccessRole === "user",
                    title: "Direct Messages",
                    description: "Private one-to-one conversations, contact requests, and consent controls.",
                });
            }
            if (!directMessagesWorkspace.visible) directMessagesWorkspace.show();
        } else if (directMessagesWorkspace?.visible) {
            directMessagesWorkspace.hide({ clearContent: true });
        }
    },
});
document.getElementById("houseOpenNewClientButton")?.addEventListener("click", () => {
    spaceRail?.returnToNewShell();
});
inviteOnlySpaces = mountInviteOnlySpaces({
    root: document.getElementById("houseSpaceShell"),
    request: apiFetch,
    apiBaseUrl: API_BASE_URL,
    getAccessRole: () => currentAccessRole,
    onNavigate: (route, options) => spaceRail.navigate(route, options),
});
houseSpaceWorkspace = mountHouseSpaceWorkspace({
    root: document.getElementById("houseSpaceShell"),
    request: apiFetch,
    apiBaseUrl: API_BASE_URL,
});
houseLibraryWorkspace = mountHouseLibraryWorkspace({
    root: document.getElementById("houseSpaceShell"),
    request: apiFetch,
    apiBaseUrl: API_BASE_URL,
    getAccessRole: () => currentAccessRole,
    getParticipantAvailable: () => currentParticipantAvailable,
});
houseWorkWorkspace = mountHouseWorkWorkspace({
    root: document.getElementById("houseSpaceWorkRoot"),
    contextRoot: document.getElementById("houseSpaceWorkResidentList"),
    request: (url, init) => apiFetch(url, init),
    apiBaseUrl: API_BASE_URL,
});
houseWorkWorkspace.setRoute(
    spaceRail.getRoute(),
    !document.getElementById("houseSpaceShell")?.hidden,
    currentAccessRole,
);

// User / Client / Resident navigation is shared product navigation. The
// bottom hamburger remains the separate built-in House Admin entry point.
mountProductNavigation();

function updateHouseAdminMenuButtonState() {
    if (!houseAdminMenuButton) return;
    const expanded = Boolean(sidebarMenu && !sidebarMenu.hidden);
    houseAdminMenuButton.setAttribute("aria-expanded", String(expanded));
    houseSpaceAdminButton?.setAttribute("aria-expanded", String(expanded));
}

function setSidebarMenuOpen(open, { restoreFocus = false } = {}) {
    if (!sidebarMenu) return;
    const expanded = Boolean(open);
    sidebarMenu.hidden = !expanded;
    sidebarMenu.setAttribute("aria-hidden", String(!expanded));
    if (!expanded) {
        sidebarMenuFocusManager.deactivate({ restoreFocus });
        clearSidebarMenuDestination();
        setSocialMenuOpen(false);
    } else {
        sidebarMenuFocusManager.activate();
        updateSidebarMenuStickyOffsets();
    }
    updateHouseAdminMenuButtonState();
}

function closeSidebarMenu(options) {
    setSidebarMenuOpen(false, options);
}

const sidebarMenuFocusManager = createDialogFocusManager(sidebarMenu, {
    onEscape: () => closeSidebarMenu({ restoreFocus: true }),
});

houseAdminMenuButton?.addEventListener("click", () => {
    const opening = Boolean(sidebarMenu?.hidden);
    setSidebarMenuOpen(opening, { restoreFocus: !opening });
});

const sidebarMenuCategoryTabs = [...(sidebarMenu?.querySelectorAll("[data-sidebar-menu-category]") || [])];
const sidebarMenuCategoryPanels = [...(sidebarMenu?.querySelectorAll("[data-sidebar-menu-panel]") || [])];
const sidebarMenuPanel = sidebarMenu?.querySelector(".sidebar-menu-panel");
const sidebarMenuCategoryTabsContainer = sidebarMenu?.querySelector(".sidebar-menu-category-tabs");

function updateSidebarMenuStickyOffsets() {
    if (!sidebarMenuPanel) return;
    const categoryHeight = sidebarMenuCategoryTabsContainer?.getBoundingClientRect().height || 0;
    const activePanel = sidebarMenuCategoryPanels.find(panel => !panel.hidden);
    const subtabs = activePanel?.querySelector(".sidebar-menu-subtabs");
    const subtabsHeight = subtabs && !subtabs.hidden
        ? subtabs.getBoundingClientRect().height
        : 0;
    sidebarMenuPanel.style.setProperty("--sidebar-menu-category-sticky-height", categoryHeight + "px");
    sidebarMenuPanel.style.setProperty("--sidebar-menu-subtabs-sticky-height", subtabsHeight + "px");
}

const sidebarMenuStickyResizeObserver = typeof ResizeObserver === "function" && sidebarMenuPanel
    ? new ResizeObserver(updateSidebarMenuStickyOffsets)
    : null;
if (sidebarMenuCategoryTabsContainer) sidebarMenuStickyResizeObserver?.observe(sidebarMenuCategoryTabsContainer);
for (const panel of sidebarMenuCategoryPanels) {
    const subtabs = panel.querySelector(".sidebar-menu-subtabs");
    if (subtabs) sidebarMenuStickyResizeObserver?.observe(subtabs);
}

function setSidebarMenuCategory(category) {
    const categoryEntry = SERVER_NAVIGATION_CATEGORIES.find(entry => entry.id === category);
    if (!isNavigationEntryAvailable(categoryEntry, currentAccessRole)) return false;
    const selectedTab = sidebarMenuCategoryTabs.find(tab => tab.dataset.sidebarMenuCategory === category);
    if (!selectedTab || selectedTab.hidden) return false;
    for (const tab of sidebarMenuCategoryTabs) {
        const selected = tab === selectedTab;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
    }
    if (activeSidebarMenuDestination &&
        sidebarMenuDestinationByButton.get(activeSidebarMenuDestination)?.category !== category) {
        clearSidebarMenuDestination();
    }
    if (category !== "workspace") setSocialMenuOpen(false);
    for (const panel of sidebarMenuCategoryPanels) {
        panel.hidden = panel.dataset.sidebarMenuPanel !== category;
    }
    updateSidebarMenuStickyOffsets();
    return true;
}

function activateSidebarMenuCategory(tab) {
    const category = tab?.dataset.sidebarMenuCategory;
    if (!setSidebarMenuCategory(category)) return;
    if (category !== "workspace") setSocialMenuOpen(false);
}

for (const tab of sidebarMenuCategoryTabs) {
    tab.addEventListener("click", () => activateSidebarMenuCategory(tab));
    tab.addEventListener("keydown", event => {
        const nextCategory = resolveNextNavigationEntryId(
            SERVER_NAVIGATION_CATEGORIES,
            tab.dataset.sidebarMenuCategory,
            event.key,
            currentAccessRole,
        );
        if (!nextCategory) return;
        const nextTab = sidebarMenuCategoryTabs.find(item => item.dataset.sidebarMenuCategory === nextCategory);
        if (!nextTab || nextTab.hidden) return;
        event.preventDefault();
        activateSidebarMenuCategory(nextTab);
        nextTab.focus();
    });
}
setSidebarMenuCategory("workspace");
mountSidebarMenuDestinations();
for (const entry of sidebarMenuDestinationConfig) {
    const modal = document.getElementById(entry.modalId);
    if (!modal || typeof MutationObserver !== "function") continue;
    const observer = new MutationObserver(() => {
        if (modal.classList.contains("hidden") && activeSidebarMenuDestination === entry.buttonId) {
            const button = document.getElementById(entry.buttonId);
            if (button) button.setAttribute("aria-current", "false");
            activeSidebarMenuDestination = null;
        }
    });
    observer.observe(modal, { attributes: true, attributeFilter: ["class"] });
}

sidebarMenu?.addEventListener("click", event => {
    const action = event.target.closest("button[data-sidebar-menu-entry]");
    if (!action || action.disabled || action.hidden || action.closest("[hidden]")) return;
    activateSidebarMenuDestination(action.dataset.sidebarMenuEntry);
}, true);

sidebarMenu?.addEventListener("click", event => {
    if (event.target === sidebarMenu) {
        closeSidebarMenu({ restoreFocus: true });
        return;
    }
    // Dynamic admin views may replace the clicked control during its own
    // handler. In that case closest() no longer sees the detached view-host
    // ancestor, even though the click originally came from inside the view.
    // Use the dispatch-time path so those interactions never dismiss the menu.
    const originatedInViewHost = event.composedPath().some(
        target => target?.classList?.contains("sidebar-menu-view-host"),
    );
    if (originatedInViewHost) return;

    const action = event.target.closest("button");
    if (!action || action.disabled || action.hidden || action.closest("[hidden]")) return;
    if (action.hasAttribute("data-sidebar-menu-category")) return;
    if (action.id === "socialWorkspaceTab") {
        clearSidebarMenuDestination();
        return;
    }
    if (socialWorkspaceRoot?.contains(action)) return;
    if (action.dataset.sidebarMenuEntry || action.closest(".sidebar-menu-view-host")) return;
    closeSidebarMenu({ restoreFocus: true });
});

document.addEventListener("pointerdown", event => {
    if (sidebarMenu?.hidden || sidebarMenu?.contains(event.target) ||
        houseAdminRail?.contains(event.target) || houseSpaceAdminButton?.contains(event.target) ||
        editModal?.contains(event.target)) return;
    closeSidebarMenu();
});

const ownerLoginModal = document.getElementById("ownerLoginModal");
const ownerLoginForm = document.getElementById("ownerLoginForm");
const ownerApiKeyInput = document.getElementById("ownerApiKey");
const ownerLoginError = document.getElementById("ownerLoginError");
const ownerLoginSubmit = document.getElementById("ownerLoginSubmit");
const ownerLoginDialogFocus = createDialogFocusManager(ownerLoginModal);

function requestOwnerLogin() {
    if (!ownerLoginInProgress) {
        ownerLoginInProgress = new Promise(resolve => { resolveOwnerLogin = resolve; });
        ownerLoginError.textContent = "";
        ownerLoginModal.classList.remove("hidden");
        ownerLoginDialogFocus.activate({ initialFocus: ownerApiKeyInput });
    }
    return ownerLoginInProgress;
}

ownerLoginForm?.addEventListener("submit", async event => {
    event.preventDefault();
    const apiKey = ownerApiKeyInput.value;
    if (!apiKey) return;

    ownerLoginSubmit.disabled = true;
    ownerLoginError.textContent = "Signing in…";
    try {
        const endpoint = apiKey.startsWith("house_user_") ? "/api/auth/user/login" : "/api/auth/login";
        const login = await fetch(endpoint, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: apiKey })
        });
        const result = await login.json().catch(() => ({}));
        if (!login.ok || result.success !== true) {
            throw new Error(result.error || "House authentication failed");
        }

        // The raw key exists only in this form and this one login request.
        // The server replaces it with an HttpOnly session cookie.
        ownerApiKeyInput.value = "";
        setAccessRole(result.data?.role || "owner", result.data?.participant);
        if (currentAccessRole === "user") await loadUserTimeZone();
        ownerLoginError.textContent = "";
        ownerLoginModal.classList.add("hidden");
        ownerLoginDialogFocus.deactivate();
        const resolve = resolveOwnerLogin;
        resolveOwnerLogin = null;
        if (resolve) resolve(true);
    } catch (error) {
        ownerLoginError.textContent = error.message;
        ownerApiKeyInput.focus();
        ownerApiKeyInput.select();
    } finally {
        ownerLoginSubmit.disabled = false;
    }
});

async function apiFetch(input, init = {}) {
    const options = { ...init, credentials: "same-origin" };
    let response = await fetch(input, options);
    if (response.status !== 401 || input === "/api/auth/login") return response;

    const authenticated = await requestOwnerLogin();
    if (!authenticated) return response;

    ownerLoginInProgress = null;
    // The key is not persisted in browser storage or sent with ordinary API
    // requests. The server retains it only as an HttpOnly session cookie.
    // The initial session probe may have run before this login completed. Start
    // the owner-only approval watcher now that this browser has a valid session,
    // so approvals requested during the current visit are surfaced immediately.
    if (currentAccessRole === "owner") startToolApprovalWatch();
    return fetch(input, options);
}

async function loadUserTimeZone() {
    if (currentAccessRole !== "user") return;
    const detectedTimeZone = getBrowserTimeZone();
    setHouseUiTimeZone(detectedTimeZone);
    try {
        const response = await apiFetch(`${API_BASE_URL}/users/me`, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true || !result.data?.user) {
            throw new Error(result.error || "Could not load user preferences");
        }
        const user = result.data.user;
        const mode = user.time_zone_mode === "manual" ? "manual" : "auto";
        let timeZone = mode === "manual" && user.time_zone ? user.time_zone : detectedTimeZone;
        if (mode === "auto" && user.time_zone !== detectedTimeZone) {
            const updated = await apiFetch(`${API_BASE_URL}/users/me`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ time_zone: detectedTimeZone, time_zone_mode: "auto" }),
            });
            const outcome = await updated.json().catch(() => ({}));
            if (!updated.ok || outcome.success !== true) {
                throw new Error(outcome.error || "Could not save the detected time zone");
            }
            timeZone = outcome.data?.user?.time_zone || detectedTimeZone;
        }
        setHouseUiTimeZone(timeZone);
    } catch (error) {
        console.debug("User time-zone preference unavailable; using this device's time zone:", error.message);
        setHouseUiTimeZone(detectedTimeZone);
    }
}

socialWorkspace = new HouseSocialWorkspace({
    root: socialWorkspaceRoot,
    apiBaseUrl: API_BASE_URL,
    request: (url, init) => apiFetch(url, init),
    tabElement: socialWorkspaceTab,
});

const humanInteractionLeaseController = new HumanInteractionLeaseController({
    request: async payload => {
        const response = await apiFetch(`${API_BASE_URL}/human-interaction`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) {
            throw new Error(result.error || `Human interaction lease failed (HTTP ${response.status})`);
        }
        return result.data;
    },
});

function syncHumanInteractionTarget(residentId = conversationTargetSelect?.value || selectedResidentId, conversationId = activeConversationId) {
    return humanInteractionLeaseController.setTarget({ residentId, conversationId });
}

function setHumanInteractionEngaged(engaged) {
    return humanInteractionLeaseController.setEngaged(engaged);
}

function setHumanInteractionPageActive() {
    return humanInteractionLeaseController.setPageActive(
        document.visibilityState === "visible" && document.hasFocus(),
    );
}

// State
const residentLifecycleStates = new Map();
const lifecycleControlInFlight = new Set();
const residentWorkRecoveryStates = new Map();
const residentWorkRecoveryOpen = new Set();
const recoveryActionInFlight = new Set();
const residentWorkRunStates = new Map();
const residentWorkRunsOpen = new Set();
const workRunControlInFlight = new Set();
const residentCollaborationStates = new Map();
const residentCollaborationRevisions = new Map();
const collaborationControlInFlight = new Set();
const residentDelegationDetails = new Map();
const residentDelegationDetailsOpen = new Set();
const residentDelegationDetailsLoading = new Set();
const residentDelegationDetailErrors = new Map();
const residentListItemCache = new Map();

let selectedResidentId = null;
const doctorReports = new Map();
let doctorReportLoadRevision = 0;
let doctorReportRenderSignature = null;

const deferredHouseUiUpdates = new Map();

/**
 * Background refreshes must not replace a surface while the owner is reading,
 * selecting text, hovering its menu, or editing a control inside it. Keep the
 * newest update and apply it when the interaction ends.
 */
function houseUiSurfaceIsInUse(surface) {
    if (!surface?.isConnected) return false;
    // Passive pointer hover must never hold ordinary background data updates.
    // Only explicit popovers opt into hover preservation; focus and selection
    // continue to protect controls and text the owner is actively using.
    if (surface.matches("[data-house-hover-lock]:hover") ||
        surface.querySelector("[data-house-hover-lock]:hover")) return true;

    const active = document.activeElement;
    if (active && (active === surface || surface.contains(active))) {
        const editingControl = active.matches(
            "input, textarea, select, [contenteditable='true'], [role='combobox'], [role='listbox']",
        );
        const focusedPopover = active.closest?.("[data-house-hover-lock]");
        if (editingControl || (focusedPopover &&
            (focusedPopover === surface || surface.contains(focusedPopover)))) return true;
    }

    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) {
        const anchor = selection.anchorNode;
        const focus = selection.focusNode;
        if ((anchor && (anchor === surface || surface.contains(anchor))) ||
            (focus && (focus === surface || surface.contains(focus)))) return true;
    }
    return false;
}

function setHouseUiText(element, value) {
    if (!element) return;
    const next = String(value ?? "");
    if (element.textContent === next) {
        delete element.dataset.housePendingText;
        return;
    }
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) {
        const anchor = selection.anchorNode;
        const focus = selection.focusNode;
        if ((anchor && (anchor === element || element.contains(anchor))) ||
            (focus && (focus === element || element.contains(focus)))) {
            element.dataset.housePendingText = next;
            return;
        }
    }
    element.textContent = next;
    delete element.dataset.housePendingText;
}

function updateHouseUiSurface(surface, update) {
    if (typeof update !== "function") return false;
    if (!surface?.isConnected) {
        update();
        return true;
    }
    if (houseUiSurfaceIsInUse(surface)) {
        deferredHouseUiUpdates.set(surface, update);
        return false;
    }
    deferredHouseUiUpdates.delete(surface);
    update();
    return true;
}

function flushDeferredHouseUiUpdates() {
    for (const [surface, update] of deferredHouseUiUpdates) {
        if (!surface?.isConnected) {
            deferredHouseUiUpdates.delete(surface);
            continue;
        }
        if (houseUiSurfaceIsInUse(surface)) continue;
        deferredHouseUiUpdates.delete(surface);
        try { update(); }
        catch (error) { console.warn("Deferred House UI update failed:", error); }
    }
}

function flushHouseUiPendingText() {
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) return;
    for (const element of document.querySelectorAll("[data-house-pending-text]")) {
        const next = element.dataset.housePendingText;
        element.textContent = next;
        delete element.dataset.housePendingText;
    }
}


document.addEventListener("pointerout", () => {
    window.requestAnimationFrame(() => {
        flushDeferredHouseUiUpdates();
        flushHouseUiPendingText();
    });
}, true);
document.addEventListener("focusout", () => {
    window.requestAnimationFrame(() => {
        flushDeferredHouseUiUpdates();
        flushHouseUiPendingText();
    });
}, true);
document.addEventListener("selectionchange", () => {
    flushDeferredHouseUiUpdates();
    flushHouseUiPendingText();
});

let inferenceUsageRevision = 0;
const inferenceUsageSnapshotSignatures = new Map();
let conversations = [];
let activeConversationId = null;

// Multi-thread and mixed group conversation controls. The selected thread is
// explicit client state; background discovery never changes it just because a
// newer conversation exists.
let conversationToolbar = null;
let conversationThreadOptionsSignature = null;
let conversationTargetOptionsSignature = null;
let conversationThreadSelect = null;
let newConversationButton = null;
let newGroupConversationButton = null;
let conversationTargetSelect = null;
let conversationInvitationsButton = null;
let addConversationParticipantButton = null;
let conversationParticipants = [];
let groupTargetResidentId = null;


function renderDoctorReports() {
    const signature = JSON.stringify([...doctorReports.values()]);
    if (signature === doctorReportRenderSignature) return;
    const containerForRefresh = document.getElementById("doctorReportNotifications");
    if (containerForRefresh?.isConnected && houseUiSurfaceIsInUse(containerForRefresh)) {
        updateHouseUiSurface(containerForRefresh, renderDoctorReports);
        return;
    }
    doctorReportRenderSignature = signature;
    const container = document.getElementById("doctorReportNotifications");
    if (!container) return;
    if (currentAccessRole !== "owner" || doctorReports.size === 0) {
        container.hidden = true;
        container.replaceChildren();
        return;
    }
    container.hidden = false;
    container.replaceChildren();

    const heading = document.createElement("div");
    heading.className = "doctor-report-heading";
    const title = document.createElement("h3");
    title.textContent = "Doctor reports";
    const count = document.createElement("span");
    count.textContent = String(doctorReports.size);
    count.setAttribute("aria-label", `${doctorReports.size} unreviewed Doctor reports`);
    heading.append(title, count);
    container.appendChild(heading);

    const orderedReports = [...doctorReports.values()].sort((a, b) =>
        Number(b.severity === "emergency") - Number(a.severity === "emergency") ||
        (parseHouseUiTimestamp(b.created_at)?.getTime() || 0) - (parseHouseUiTimestamp(a.created_at)?.getTime() || 0));
    for (const report of orderedReports) {
        const card = document.createElement("article");
        card.className = `doctor-report-card ${report.severity === "emergency" ? "is-emergency" : "is-issue"}`;
        card.setAttribute("role", report.severity === "emergency" ? "alert" : "status");
        card.setAttribute("aria-label", `${report.severity === "emergency" ? "Emergency" : "Issue"} Doctor report for ${report.patient_name || "resident"}`);

        const top = document.createElement("div");
        top.className = "doctor-report-topline";
        const severity = document.createElement("strong");
        severity.textContent = report.severity === "emergency" ? "EMERGENCY" : "ISSUE";
        const when = document.createElement("time");
        when.textContent = report.created_at ? formatHouseUiDateTime(report.created_at) : "Recently";
        top.append(severity, when);

        const patient = document.createElement("h4");
        patient.textContent = report.patient_name || report.patient_resident_id || "Resident";
        const doctor = document.createElement("p");
        doctor.className = "doctor-report-byline";
        doctor.textContent = `Reviewed by ${report.doctor_name || "House Doctor"} · Confidence: ${report.confidence || "unknown"}`;
        const diagnosis = document.createElement("p");
        diagnosis.className = "doctor-report-diagnosis";
        diagnosis.textContent = report.diagnosis || "No diagnosis supplied.";
        const inspection = document.createElement("p");
        inspection.className = "doctor-report-byline";
        inspection.textContent = report.inspection_verified
            ? "House inspection verified for this review."
            : "House inspection provenance unavailable.";

        const evidenceTitle = document.createElement("strong");
        evidenceTitle.textContent = "Evidence";
        const evidence = document.createElement("ul");
        for (const item of Array.isArray(report.evidence) ? report.evidence : []) {
            const li = document.createElement("li");
            li.textContent = item;
            evidence.appendChild(li);
        }
        if (!evidence.childElementCount) {
            const li = document.createElement("li");
            li.textContent = "No evidence items supplied.";
            evidence.appendChild(li);
        }

        const recommendationTitle = document.createElement("strong");
        recommendationTitle.textContent = "Recommendation";
        const recommendation = document.createElement("p");
        recommendation.textContent = report.recommendation || "No recommendation supplied.";

        card.append(top, patient, doctor, diagnosis, inspection, evidenceTitle, evidence, recommendationTitle, recommendation);
        if (report.owner_action_required) {
            const action = document.createElement("p");
            action.className = "doctor-report-owner-action";
            action.textContent = `Owner action required: ${report.owner_action || "Review the recommendation."}`;
            card.appendChild(action);
        }
        if (report.approval_required) {
            const approval = document.createElement("p");
            approval.className = "doctor-report-approval";
            const actionStatus = report.action_queue_status || "requested";
            const actionResult = report.action_queue_result || null;
            if (actionStatus === "queued") {
                approval.textContent = "A Doctor follow-up is queued. It will request one-use owner approval for this exact action before proceeding.";
            } else if (actionStatus === "blocked") {
                approval.textContent = `Approval was not queued: ${report.action_queue_reason || "House could not verify the required safety conditions."}`;
            } else if (actionStatus === "approval_pending") {
                approval.textContent = "The Doctor's exact follow-up is waiting for your one-use approval.";
            } else if (actionStatus === "approval_approved") {
                approval.textContent = "One-use approval was granted. House is checking the exact recovery outcome; the patient remains paused.";
            } else if (actionStatus === "denied") {
                approval.textContent = "The follow-up was denied. No recovery action was performed.";
            } else if (actionStatus === "approval_expired") {
                approval.textContent = "The one-use approval request expired before a decision. No recovery action was performed.";
            } else if (actionStatus === "completed") {
                const outcome = actionResult?.recovery_action || "completed";
                approval.textContent = outcome === "blocked"
                    ? `The approved follow-up was inspected, but House retained the safety hold: ${actionResult?.reason || report.action_queue_reason || "the outcome could not be safely reconciled."} The patient remains paused.`
                    : `The approved follow-up reached a verified House outcome (${outcome}). The patient remains paused.`;
            } else if (actionStatus === "failed") {
                approval.textContent = `The Doctor follow-up failed before a verified action result: ${report.action_queue_reason || "House recorded no successful reconciliation."} The patient remains paused.`;
            } else if (actionStatus === "unverified") {
                approval.textContent = "House has no verified outcome for this follow-up. The action remains unverified and the patient remains paused.";
            } else if (actionStatus === "in_progress") {
                approval.textContent = "The Doctor is processing the owner-authorized follow-up. The patient remains paused.";
            } else {
                approval.textContent = "The Doctor requested owner approval for a specific action.";
            }
            card.appendChild(approval);
        }
        const actions = document.createElement("div");
        actions.className = "doctor-report-actions";
        const review = document.createElement("button");
        review.type = "button";
        review.className = "btn btn-secondary";
        review.textContent = "Review resident";
        review.addEventListener("click", () => {
            if (typeof report.patient_resident_id === "string") void selectResident(report.patient_resident_id);
        });
        const acknowledge = document.createElement("button");
        acknowledge.type = "button";
        acknowledge.className = "btn btn-primary";
        acknowledge.textContent = "Mark reviewed";
        const followUpPending = report.approval_required &&
            ["queued", "approval_pending", "approval_approved", "in_progress", "unverified", "failed"].includes(report.action_queue_status);
        acknowledge.disabled = followUpPending;
        if (followUpPending) {
            acknowledge.title = "Keep this report in the owner inbox until House records the exact follow-up outcome or an explicit owner decision.";
        }
        acknowledge.addEventListener("click", () => void acknowledgeDoctorReport(report.report_id, acknowledge));
        actions.append(review, acknowledge);
        card.appendChild(actions);
        container.appendChild(card);
    }
}

function upsertDoctorReport(report) {
    if (currentAccessRole !== "owner" || !report ||
        typeof report.report_id !== "string" ||
        typeof report.patient_resident_id !== "string") return;
    doctorReports.set(report.report_id, { ...doctorReports.get(report.report_id), ...report });
    renderDoctorReports();
}

async function loadDoctorReports() {
    if (currentAccessRole !== "owner") return;
    const revision = ++doctorReportLoadRevision;
    try {
        const response = await apiFetch(API_BASE_URL + "/doctor-reports?limit=50", { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not load Doctor reports");
        if (revision !== doctorReportLoadRevision || currentAccessRole !== "owner") return;
        doctorReports.clear();
        for (const report of result.data?.reports || []) {
            if (report && typeof report.report_id === "string") doctorReports.set(report.report_id, report);
        }
        renderDoctorReports();
    } catch (error) {
        if (revision !== doctorReportLoadRevision) return;
        doctorReportRenderSignature = null;
        const container = document.getElementById("doctorReportNotifications");
        if (container && currentAccessRole === "owner") {
            container.hidden = false;
            container.textContent = `Doctor reports unavailable: ${error.message}`;
        }
    }
}

async function acknowledgeDoctorReport(reportId, button = null) {
    if (currentAccessRole !== "owner" || typeof reportId !== "string") return;
    if (button) button.disabled = true;
    try {
        const response = await apiFetch(API_BASE_URL + "/doctor-reports/" + encodeURIComponent(reportId) + "/acknowledge", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not acknowledge Doctor report");
        doctorReports.delete(reportId);
        renderDoctorReports();
    } catch (error) {
        if (button) {
            button.disabled = false;
            button.textContent = "Retry review";
        }
        showSystemMessage(`Doctor report acknowledgement failed: ${error.message}`);
    }
}

function ensureConversationToolbar() {
    if (conversationToolbar || !chatContainer?.parentElement) return;
    conversationToolbar = document.createElement("div");
    conversationToolbar.className = "house-conversation-toolbar";
    conversationToolbar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--house-border);background:var(--house-surface);";
    const label = document.createElement("label");
    label.textContent = "Thread";
    label.style.cssText = "font-size:12px;color:var(--house-muted);";
    conversationThreadSelect = document.createElement("select");
    conversationThreadSelect.setAttribute("aria-label", "Conversation thread");
    conversationThreadSelect.style.cssText = "min-width:140px;max-width:360px;flex:1;min-height:34px;border:1px solid var(--house-border);border-radius:8px;padding:5px 8px;background:var(--house-bg);color:var(--house-text);";
    conversationThreadSelect.addEventListener("change", () => {
        if (conversationThreadSelect.value) void loadConversationHistory(conversationThreadSelect.value);
    });
    newConversationButton = document.createElement("button");
    newConversationButton.type = "button";
    newConversationButton.className = "btn btn-secondary";
    newConversationButton.textContent = "New thread";
    newConversationButton.addEventListener("click", () => void createConversationThread());
    newGroupConversationButton = document.createElement("button");
    newGroupConversationButton.type = "button";
    newGroupConversationButton.className = "btn btn-secondary";
    newGroupConversationButton.textContent = "New group";
    newGroupConversationButton.addEventListener("click", () => void openNewGroupConversation());
    conversationTargetSelect = document.createElement("select");
    conversationTargetSelect.setAttribute("aria-label", "Send message to resident");
    conversationTargetSelect.title = "Choose which resident should respond in this group conversation.";
    conversationTargetSelect.style.cssText = conversationThreadSelect.style.cssText;
    conversationTargetSelect.addEventListener("change", () => syncHumanInteractionTarget());
    conversationInvitationsButton = document.createElement("button");
    conversationInvitationsButton.type = "button";
    conversationInvitationsButton.className = "btn btn-secondary";
    conversationInvitationsButton.textContent = "Invitations";
    conversationInvitationsButton.addEventListener("click", () => void openConversationInvitations());
    addConversationParticipantButton = document.createElement("button");
    addConversationParticipantButton.type = "button";
    addConversationParticipantButton.className = "btn btn-secondary";
    addConversationParticipantButton.textContent = "Add participant";
    addConversationParticipantButton.addEventListener("click", () => void openAddConversationParticipant());
    label.htmlFor = "houseConversationThreadSelect";
    conversationThreadSelect.id = "houseConversationThreadSelect";
    conversationToolbar.append(label, conversationThreadSelect, newConversationButton, newGroupConversationButton, conversationTargetSelect, addConversationParticipantButton, conversationInvitationsButton, inferenceUsagePanel);
    chatContainer.parentElement.insertBefore(conversationToolbar, chatContainer);
}

function renderConversationToolbar() {
    ensureConversationToolbar();
    if (!conversationToolbar) return;
    conversationToolbar.hidden = false;

    const threadOptions = conversations.map(conversation => {
        const title = typeof conversation.summary === "string" && conversation.summary.trim()
            ? conversation.summary.trim()
            : "Conversation";
        const date = conversation.updated_at || conversation.created_at;
        const unread = Math.max(0, Number(conversation.unread_count) || 0);
        return {
            value: conversation.id,
            label: (date ? title + " · " + formatHouseUiDate(date) : title) +
                (unread ? " · " + unread + " unread" : ""),
        };
    });
    const threadSignature = JSON.stringify(threadOptions);
    if (threadSignature !== conversationThreadOptionsSignature) {
        updateHouseUiSurface(conversationThreadSelect, () => {
            if (threadSignature === conversationThreadOptionsSignature) return;
            const options = threadOptions.length ? threadOptions : [{ value: "", label: "No threads yet" }];
            const fragment = document.createDocumentFragment();
            for (const item of options) {
                const option = document.createElement("option");
                option.value = item.value;
                option.textContent = item.label;
                fragment.appendChild(option);
            }
            conversationThreadSelect.replaceChildren(fragment);
            conversationThreadSelect.disabled = threadOptions.length === 0;
            conversationThreadOptionsSignature = threadSignature;
            const selected = activeConversationId || "";
            if (conversationThreadSelect.value !== selected) conversationThreadSelect.value = selected;
        });
    } else {
        const selectedThread = activeConversationId || "";
        if (conversationThreadSelect.value !== selectedThread) conversationThreadSelect.value = selectedThread;
    }

    newConversationButton.disabled = !selectedResidentId;
    newGroupConversationButton.disabled = !selectedResidentId;

    const residentParticipants = conversationParticipants.filter(item => item.participant_kind === "resident");
    const targetOptions = residentParticipants.map(participant => ({
        value: participant.participant_id,
        label: "Send to " + (participant.display_name || "resident"),
    }));
    const targetSignature = JSON.stringify(targetOptions);
    if (targetSignature !== conversationTargetOptionsSignature) {
        updateHouseUiSurface(conversationTargetSelect, () => {
            if (targetSignature === conversationTargetOptionsSignature) return;
            const fragment = document.createDocumentFragment();
            for (const item of targetOptions) {
                const option = document.createElement("option");
                option.value = item.value;
                option.textContent = item.label;
                fragment.appendChild(option);
            }
            conversationTargetSelect.replaceChildren(fragment);
            conversationTargetOptionsSignature = targetSignature;
        });
    }
    conversationTargetSelect.hidden = residentParticipants.length < 2;
    if (residentParticipants.length) {
        const targetValue = residentParticipants.some(item => item.participant_id === groupTargetResidentId)
            ? groupTargetResidentId : (residentParticipants.some(item => item.participant_id === selectedResidentId)
                ? selectedResidentId : residentParticipants[0].participant_id);
        if (conversationTargetSelect.value !== targetValue) conversationTargetSelect.value = targetValue;
        groupTargetResidentId = targetValue;
    }
    conversationInvitationsButton.hidden = !currentParticipantAvailable;
    addConversationParticipantButton.hidden = !["owner", "user"].includes(currentAccessRole);
    const hasInviteableResident = Boolean(activeConversationId) &&
        conversationParticipants.some(item => item.participant_kind === "resident" && item.status === "accepted");
    addConversationParticipantButton.disabled = !hasInviteableResident;
    addConversationParticipantButton.title = !activeConversationId
        ? "Select a conversation before inviting someone."
        : hasInviteableResident
            ? "Invite a House user who already has access to every resident in this conversation."
            : "This conversation has no accepted resident participants.";
}
async function createConversationThread() {
    if (!selectedResidentId) return;
    const title = window.prompt("Name this conversation:", "New conversation");
    if (title === null) return;
    try {
        const response = await apiFetch(API_BASE_URL + "/conversations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ resident_id: selectedResidentId, summary: title.trim() || "New conversation" })
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not create conversation");
        const conversation = result.data;
        conversations = [conversation, ...conversations.filter(item => item.id !== conversation.id)];
        activeConversationId = conversation.id;
        renderConversationToolbar();
        await loadConversationHistory(conversation.id);
    } catch (error) {
        showSystemMessage("Could not create conversation: " + error.message);
    }
}


async function openAddConversationParticipant() {
    if (!["owner", "user"].includes(currentAccessRole) || !activeConversationId) return;
    const residentIds = conversationParticipants
        .filter(item => item.participant_kind === "resident" && item.status === "accepted")
        .map(item => item.participant_id);
    if (!residentIds.length) {
        showSystemMessage("This conversation has no resident participants to authorize.");
        return;
    }
    const existingUserIds = new Set(conversationParticipants
        .filter(item => item.participant_kind === "user" && ["accepted", "pending"].includes(item.status))
        .map(item => item.participant_id));
    const dialog = document.createElement("dialog");
    dialog.style.cssText = "width:min(520px,calc(100vw - 28px));max-height:85vh;overflow:auto;border:1px solid var(--house-border);border-radius:14px;background:var(--house-surface);color:var(--house-text);padding:20px;";
    const heading = document.createElement("h2");
    heading.textContent = "Add participant to this conversation";
    const list = document.createElement("div");
    list.style.cssText = "display:grid;gap:8px;margin:14px 0;";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn btn-secondary";
    close.textContent = "Close";
    close.addEventListener("click", () => dialog.close());
    actions.appendChild(close);
    dialog.append(heading, list, status, actions);
    document.body.appendChild(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    status.textContent = "Loading users with access to every resident in this conversation…";
    try {
        const url = API_BASE_URL + "/users/available?resident_ids=" + encodeURIComponent(residentIds.join(","));
        const response = await apiFetch(url, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not load eligible users");
        const eligible = (Array.isArray(result.data) ? result.data : [])
            .filter(user => !existingUserIds.has(user.id));
        list.replaceChildren();
        if (!eligible.length) {
            status.textContent = "No additional active users currently have grants for every resident in this conversation.";
            return;
        }
        status.textContent = "Invitees must accept before they can see the existing conversation history.";
        for (const user of eligible) {
            const row = document.createElement("div");
            row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px;border:1px solid var(--house-border);border-radius:9px;";
            const label = document.createElement("span");
            label.textContent = user.display_name + " (" + user.login_name + ")";
            const invite = document.createElement("button");
            invite.type = "button";
            invite.className = "btn btn-primary";
            invite.textContent = "Invite";
            invite.addEventListener("click", async () => {
                invite.disabled = true;
                try {
                    const action = await apiFetch(API_BASE_URL + "/conversations/" + encodeURIComponent(activeConversationId) + "/invitations", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ user_id: user.id })
                    });
                    const outcome = await action.json();
                    if (!action.ok || !outcome.success) throw new Error(outcome.error || "Could not invite user");
                    row.remove();
                    status.textContent = outcome.data?.reason === "already_member"
                        ? user.display_name + " is already a participant."
                        : "Invitation sent to " + user.display_name + ".";
                    if (outcome.data?.invited) {
                        const participant = outcome.data.participants?.find(item =>
                            item.participant_kind === "user" && item.participant_id === user.id);
                        if (participant) conversationParticipants = [
                            ...conversationParticipants.filter(item => !(item.participant_kind === "user" && item.participant_id === user.id)),
                            participant
                        ];
                    }
                    renderConversationToolbar();
                } catch (error) {
                    status.textContent = error.message;
                    invite.disabled = false;
                }
            });
            row.append(label, invite);
            list.appendChild(row);
        }
    } catch (error) {
        status.textContent = "Could not load eligible users: " + error.message;
    }
}

async function openConversationInvitations() {
    if (!currentParticipantAvailable) return;
    const dialog = document.createElement("dialog");
    dialog.style.cssText = "width:min(560px,calc(100vw - 28px));max-height:85vh;overflow:auto;border:1px solid var(--house-border);border-radius:14px;background:var(--house-surface);color:var(--house-text);padding:20px;";
    const heading = document.createElement("h2");
    heading.textContent = "Group conversation invitations";
    const list = document.createElement("div");
    list.style.cssText = "display:grid;gap:10px;margin:12px 0;";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn btn-secondary";
    close.textContent = "Close";
    close.addEventListener("click", () => dialog.close());
    dialog.append(heading, list, status, close);
    document.body.appendChild(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    status.textContent = "Loading invitations…";
    try {
        const response = await apiFetch(API_BASE_URL + "/conversations/invitations", { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not load invitations");
        const invitations = Array.isArray(result.data) ? result.data : [];
        list.replaceChildren();
        if (!invitations.length) {
            status.textContent = "You have no pending invitations.";
            return;
        }
        status.textContent = invitations.length + " pending invitation" + (invitations.length === 1 ? "" : "s");
        for (const invitation of invitations) {
            const card = document.createElement("section");
            card.style.cssText = "padding:12px;border:1px solid var(--house-border);border-radius:10px;";
            const title = document.createElement("strong");
            title.textContent = invitation.summary || "Group conversation";
            const detail = document.createElement("p");
            detail.style.cssText = "color:var(--house-muted);font-size:.9rem;";
            const residentName = residents.find(item => item.id === invitation.resident_id)?.name || "a resident";
            detail.textContent = "Invited by " + (invitation.invited_by_name || "a House user") + " · includes " + residentName;
            const actions = document.createElement("div");
            actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;";
            for (const decision of ["accept", "decline"]) {
                const button = document.createElement("button");
                button.type = "button";
                button.className = decision === "accept" ? "btn btn-primary" : "btn btn-secondary";
                button.textContent = decision === "accept" ? "Accept" : "Decline";
                button.addEventListener("click", async () => {
                    button.disabled = true;
                    try {
                        const action = await apiFetch(
                            API_BASE_URL + "/conversations/" + encodeURIComponent(invitation.conversation_id) + "/invitations/" + decision,
                            { method: "POST" }
                        );
                        const actionResult = await action.json();
                        if (!action.ok || !actionResult.success) throw new Error(actionResult.error || "Could not update invitation");
                        card.remove();
                        status.textContent = decision === "accept" ? "Invitation accepted." : "Invitation declined.";
                        if (decision === "accept") {
                            await selectResident(invitation.resident_id);
                            try {
                                const discovery = await apiFetch(
                                    `${API_BASE_URL}/participant/residents/${encodeURIComponent(invitation.resident_id)}/conversations`,
                                    { cache: "no-store" }
                                );
                                if (!discovery.ok) throw new Error(`Conversation discovery failed: ${discovery.status}`);
                                const discoveryResult = await discovery.json();
                                if (!discoveryResult.success || !Array.isArray(discoveryResult.data)) {
                                    throw new Error(discoveryResult.error || "Conversation discovery returned an invalid response");
                                }
                                const accepted = discoveryResult.data.find(item => item.id === invitation.conversation_id);
                                if (!accepted) throw new Error("The accepted conversation is not available to this participant");
                                const existingIndex = conversations.findIndex(item => item.id === accepted.id);
                                if (existingIndex >= 0) conversations[existingIndex] = accepted;
                                else conversations.push(accepted);
                                renderConversationToolbar();
                                await loadConversationHistory(accepted.id);
                            } catch (discoveryError) {
                                status.textContent = "Invitation accepted, but its conversation could not be opened: " + discoveryError.message;
                            }
                        }
                    } catch (error) {
                        status.textContent = error.message;
                        button.disabled = false;
                    }
                });
                actions.appendChild(button);
            }
            card.append(title, detail, actions);
            list.appendChild(card);
        }
    } catch (error) {
        status.textContent = "Invitations unavailable: " + error.message;
    }
}
async function openNewGroupConversation() {
    if (!selectedResidentId) return;
    let eligibleUsers = [];
    const dialog = document.createElement("dialog");
    dialog.className = "house-group-conversation-dialog";
    dialog.style.cssText = "width:min(560px,calc(100vw - 28px));max-height:85vh;overflow:auto;border:1px solid var(--house-border);border-radius:14px;background:var(--house-surface);color:var(--house-text);padding:20px;";
    const form = document.createElement("form");
    const heading = document.createElement("h2");
    heading.textContent = "Create group conversation";
    const titleLabel = document.createElement("label");
    titleLabel.textContent = "Group name";
    const titleInput = document.createElement("input");
    titleInput.required = true;
    titleInput.maxLength = 120;
    titleInput.value = "Group conversation";
    titleInput.style.cssText = "display:block;width:100%;margin:6px 0 16px;padding:9px;border:1px solid var(--house-border);border-radius:8px;background:var(--house-bg);color:var(--house-text);";
    titleLabel.appendChild(titleInput);

    const residentFieldset = document.createElement("fieldset");
    residentFieldset.style.cssText = "border:1px solid var(--house-border);border-radius:10px;padding:10px;margin:0 0 14px;";
    const residentLegend = document.createElement("legend");
    residentLegend.textContent = "Additional residents";
    residentFieldset.appendChild(residentLegend);
    const residentChoices = new Map();
    for (const resident of residents.filter(item => item.id !== selectedResidentId)) {
        const label = document.createElement("label");
        label.style.cssText = "display:flex;align-items:center;gap:8px;padding:4px 0;";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = resident.id;
        checkbox.addEventListener("change", () => void refreshEligibleGroupUsers());
        label.append(checkbox, document.createTextNode(resident.name));
        residentFieldset.appendChild(label);
        residentChoices.set(resident.id, checkbox);
    }
    if (!residentChoices.size) {
        const note = document.createElement("p");
        note.textContent = "No other residents are available to add.";
        residentFieldset.appendChild(note);
    }

    const userFieldset = document.createElement("fieldset");
    userFieldset.style.cssText = "border:1px solid var(--house-border);border-radius:10px;padding:10px;margin:0 0 16px;";
    const userLegend = document.createElement("legend");
    userLegend.textContent = "Invite other human users";
    const userChoices = document.createElement("div");
    userFieldset.append(userLegend, userChoices);

    async function refreshEligibleGroupUsers() {
        const residentIds = [selectedResidentId, ...Array.from(residentChoices.values()).filter(box => box.checked).map(box => box.value)];
        userChoices.replaceChildren();
        const loading = document.createElement("p");
        loading.textContent = "Checking eligible users…";
        userChoices.appendChild(loading);
        try {
            const url = API_BASE_URL + "/users/available?resident_ids=" + encodeURIComponent(residentIds.join(","));
            const response = await apiFetch(url, { cache: "no-store" });
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || "Could not load users");
            eligibleUsers = Array.isArray(result.data) ? result.data : [];
            userChoices.replaceChildren();
            if (!eligibleUsers.length) {
                const note = document.createElement("p");
                note.textContent = "No other active users have access to every selected resident.";
                userChoices.appendChild(note);
                return;
            }
            for (const user of eligibleUsers) {
                const label = document.createElement("label");
                label.style.cssText = "display:flex;align-items:center;gap:8px;padding:4px 0;";
                const checkbox = document.createElement("input");
                checkbox.type = "checkbox";
                checkbox.name = "group-user";
                checkbox.value = user.id;
                label.append(checkbox, document.createTextNode(user.display_name + " (" + user.login_name + ")"));
                userChoices.appendChild(label);
            }
        } catch (error) {
            userChoices.replaceChildren();
            const note = document.createElement("p");
            note.textContent = "Could not load eligible users: " + error.message;
            userChoices.appendChild(note);
        }
    }

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:14px;";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-secondary";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => dialog.close());
    const create = document.createElement("button");
    create.type = "submit";
    create.className = "btn btn-primary";
    create.textContent = "Create group";
    actions.append(cancel, create);
    form.append(heading, titleLabel, residentFieldset, userFieldset, actions);
    dialog.appendChild(form);
    document.body.appendChild(dialog);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        create.disabled = true;
        try {
            const residentIds = Array.from(residentChoices.values()).filter(box => box.checked).map(box => box.value);
            const userIds = Array.from(userChoices.querySelectorAll('input[name="group-user"]:checked')).map(box => box.value);
            const response = await apiFetch(API_BASE_URL + "/conversations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    resident_id: selectedResidentId,
                    resident_ids: residentIds,
                    user_ids: userIds,
                    participant_resident_ids: residentIds,
                    participant_user_ids: userIds,
                    summary: titleInput.value.trim() || "Group conversation"
                })
            });
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || "Could not create group conversation");
            const conversation = result.data;
            conversations = [conversation, ...conversations.filter(item => item.id !== conversation.id)];
            activeConversationId = conversation.id;
            renderConversationToolbar();
            dialog.close();
            dialog.remove();
            await loadConversationHistory(conversation.id);
            showSystemMessage("Group created. Human invitees must accept before they can view or participate.");
        } catch (error) {
            showSystemMessage("Could not create group: " + error.message);
        } finally {
            create.disabled = false;
        }
    });
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    await refreshEligibleGroupUsers();
}

let residentSelectionRevision = 0;
// Loading and sending are tracked per resident. A slow selection/history request
// for one resident must not leave another resident's composer globally disabled.
const loadingResidentCounts = new Map();
const sendingResidentIds = new Set();

function isResidentLoading(residentId) {
    return (loadingResidentCounts.get(residentId) || 0) > 0;
}

function beginResidentLoad(residentId) {
    loadingResidentCounts.set(residentId, (loadingResidentCounts.get(residentId) || 0) + 1);
}

function endResidentLoad(residentId) {
    const remaining = (loadingResidentCounts.get(residentId) || 0) - 1;
    if (remaining > 0) loadingResidentCounts.set(residentId, remaining);
    else loadingResidentCounts.delete(residentId);
}
let conversationSyncInFlight = false;
let conversationSyncRequested = false;
let activeTurnId = null;
let activeTurnOutcomeUncertain = false;
const pendingConversationInterjections = new Set();
let isCancellingTurn = false;
let runtimeRecoveryStatus = 'none';

// Browser/client lifecycle: compare this page's embedded source fingerprint
// with the server's current fingerprint and reload only when no resident turn
// or meaningful UI interaction would be interrupted.
const HOUSE_CLIENT_VERSION = document.querySelector('meta[name="house-client-version"]')?.content || null;
let clientUpdatePending = false;
let clientReloadScheduled = false;
let clientUpdateBanner = null;

function hasActiveUiWork() {
    const modalOpen = Boolean(document.querySelector(".modal:not(.hidden)"));
    return sendingResidentIds.size > 0 ||
        Boolean(activeTurnId) ||
        activeTurnOutcomeUncertain ||
        isCancellingTurn ||
        Boolean(messageInput.value.trim()) ||
        modalOpen;
}

function showClientUpdateNotice() {
    if (clientUpdateBanner) return;
    const banner = document.createElement("div");
    banner.id = "house-client-update-notice";
    banner.setAttribute("role", "status");
    banner.style.cssText = "position:fixed;z-index:2000;left:50%;bottom:18px;transform:translateX(-50%);max-width:min(680px,calc(100vw - 32px));padding:12px 16px;background:#26384b;border:1px solid #5b83aa;border-radius:8px;box-shadow:0 4px 24px #0009;color:#fff;display:flex;align-items:center;gap:14px;font:14px/1.4 system-ui,sans-serif";
    const message = document.createElement("span");
    message.textContent = "A House interface update is available. The page will reload when current activity is safe.";
    const reload = document.createElement("button");
    reload.type = "button";
    reload.textContent = "Reload now";
    reload.style.cssText = "flex:none;padding:7px 11px;border:0;border-radius:5px;background:#4a90d9;color:white;cursor:pointer";
    reload.addEventListener("click", () => window.location.reload());
    banner.append(message, reload);
    document.body.appendChild(banner);
    clientUpdateBanner = banner;
}

function maybeReloadForClientUpdate() {
    if (!clientUpdatePending || clientReloadScheduled || document.hidden || hasActiveUiWork()) return;
    clientReloadScheduled = true;
    window.setTimeout(() => {
        if (!clientUpdatePending) {
            clientReloadScheduled = false;
            return;
        }
        if (document.hidden || hasActiveUiWork()) {
            clientReloadScheduled = false;
            return;
        }
        window.location.reload();
    }, 1500);
}

async function checkClientVersion() {
    try {
        const response = await fetch("/client-version", {
            cache: "no-store",
            credentials: "same-origin",
            headers: { "Cache-Control": "no-cache" },
        });
        if (!response.ok) return;
        const result = await response.json();
        // A page opened before fingerprint injection has no baseline. Once
        // the endpoint exists, reload it once to acquire the embedded version.
        if (typeof result.version !== "string" ||
            (HOUSE_CLIENT_VERSION && result.version === HOUSE_CLIENT_VERSION)) return;
        clientUpdatePending = true;
        showClientUpdateNotice();
        maybeReloadForClientUpdate();
    } catch (error) {
        // A transient version-check failure must never disrupt a working UI.
        console.debug("House UI version check unavailable:", error.message);
    }
}

// DOM Elements
const residentList = document.getElementById("residentList");
const workspaceResidentName = document.getElementById("workspaceResidentName");
const workspaceResidentMeta = document.getElementById("workspaceResidentMeta");

function updateWorkspaceHeader() {
    const resident = residents.find(item => item.id === selectedResidentId);
    if (workspaceResidentName) {
        workspaceResidentName.textContent = resident?.name || (selectedResidentId ? "Loading resident…" : "Choose a resident");
    }
    if (workspaceResidentMeta) {
        workspaceResidentMeta.textContent = selectedResidentId
            ? (resident?.status && resident.status !== "active" ? "Inactive resident · conversation history" : "Conversation and work space")
            : "Select a resident to begin";
    }
}
const hostResourceStatusToggle = document.getElementById("hostResourceStatusToggle");
const hostResourceStatusLabel = document.getElementById("hostResourceStatusLabel");
const hostResourceStatusChevron = document.getElementById("hostResourceStatusChevron");
const hostResourceStatusDetails = document.getElementById("hostResourceStatusDetails");
const hostResourceStatusSummary = document.getElementById("hostResourceStatusSummary");
const hostResourceStatusMemory = document.getElementById("hostResourceStatusMemory");
const hostResourceStatusStorage = document.getElementById("hostResourceStatusStorage");
const hostResourceStatusReason = document.getElementById("hostResourceStatusReason");
const hostResourceStatusUpdated = document.getElementById("hostResourceStatusUpdated");
let hostResourceStatusRefreshTimer = null;
let hostResourceStatusRefreshInFlight = false;

hostResourceStatusToggle?.addEventListener("click", () => {
    const expanded = hostResourceStatusToggle.getAttribute("aria-expanded") === "true";
    hostResourceStatusToggle.setAttribute("aria-expanded", expanded ? "false" : "true");
    hostResourceStatusDetails.hidden = expanded;
    hostResourceStatusChevron.textContent = expanded ? "Details ▾" : "Hide ▴";
});

const chatContainer = document.getElementById("chatContainer");
const chatLatestButton = document.getElementById("chatLatestButton");
const mainContent = document.getElementById("mainContent");
const inputArea = document.querySelector("#chatWorkspacePanel > .input-area");
if (mainContent && inputArea) {
    const updateComposerOffset = () => {
        const height = inputArea.getBoundingClientRect().height;
        mainContent.style.setProperty("--house-composer-offset", Math.ceil(height) + "px");
    };
    if (typeof ResizeObserver === "function") {
        const composerResizeObserver = new ResizeObserver(updateComposerOffset);
        composerResizeObserver.observe(inputArea);
    }
    updateComposerOffset();
}
let chatFollowingLatest = true;
const CHAT_BOTTOM_THRESHOLD_PX = 96;

function isChatNearBottom() {
    return chatContainer.scrollHeight - chatContainer.scrollTop - chatContainer.clientHeight <= CHAT_BOTTOM_THRESHOLD_PX;
}

function updateChatLatestButton() {
    const awayFromLatest = !isChatNearBottom();
    chatLatestButton?.classList.toggle("visible", awayFromLatest);
    chatLatestButton?.setAttribute("aria-hidden", awayFromLatest ? "false" : "true");
}

function handleChatScroll() {
    chatFollowingLatest = isChatNearBottom();
    updateChatLatestButton();
}

chatContainer.addEventListener("scroll", handleChatScroll, { passive: true });
chatLatestButton?.addEventListener("click", () => {
    chatFollowingLatest = true;
    scrollToBottom({ force: true });
});
const messageInput = document.getElementById("messageInput");
const imageInput = document.getElementById("imageInput");
const attachImageBtn = document.getElementById("attachImageBtn");
const sendBtn = document.getElementById("sendBtn");
const stopBtn = document.getElementById("stopBtn");
const interjectBtn = document.getElementById("interjectBtn");
const addResidentBtn = document.getElementById("addResidentBtn");

// Administration controls
const settingsModal = document.getElementById("houseSettingsModal");
const editModal = document.getElementById("editResidentModal");
const houseSettingsBtn = document.getElementById("houseSettingsBtn");
const modelManagerBtn = document.getElementById("modelManagerBtn");
const modelSpaceBtn = document.getElementById("modelSpaceBtn");
const modelSpaceModal = document.getElementById("modelSpaceModal");
const modelSpaceStatus = document.getElementById("modelSpaceStatus");
const modelSpaceNodeList = document.getElementById("modelSpaceNodeList");
const modelSpaceEnrollmentKeyList = document.getElementById("modelSpaceEnrollmentKeyList");
const modelSpaceEnrollmentKeyForm = document.getElementById("modelSpaceEnrollmentKeyForm");
const modelSpaceEnrollmentKeyLabel = document.getElementById("modelSpaceEnrollmentKeyLabel");
const modelSpaceEnrollmentKeyExpiry = document.getElementById("modelSpaceEnrollmentKeyExpiry");
const modelSpaceEnrollmentSecretPanel = document.getElementById("modelSpaceEnrollmentSecretPanel");
const modelSpaceEnrollmentSecret = document.getElementById("modelSpaceEnrollmentSecret");
const modelSpaceEnrollmentSecretExpiry = document.getElementById("modelSpaceEnrollmentSecretExpiry");
const modelSpaceCopyEnrollmentKeyBtn = document.getElementById("modelSpaceCopyEnrollmentKeyBtn");
const modelSpaceRefreshBtn = document.getElementById("modelSpaceRefreshBtn");
let modelSpaceRefreshInFlight = false;
let modelSpaceEnrollmentSecretValue = "";
const managedModelManagerModal = document.getElementById("managedModelManagerModal");
const managedModelManagerStatus = document.getElementById("managedModelManagerStatus");
const managedModelList = document.getElementById("managedModelList");
const managedModelPullForm = document.getElementById("managedModelPullForm");
const managedModelNameInput = document.getElementById("managedModelName");
const managedModelPullBtn = document.getElementById("managedModelPullBtn");
const managedModelPullCancelBtn = document.getElementById("managedModelPullCancelBtn");
const managedModelPullProgress = document.getElementById("managedModelPullProgress");
const managedModelPullProgressLabel = document.getElementById("managedModelPullProgressLabel");
const managedModelPullProgressBar = document.getElementById("managedModelPullProgressBar");
const managedModelPullHistory = document.getElementById("managedModelPullHistory");
const managedModelPullHistoryList = document.getElementById("managedModelPullHistoryList");
const refreshManagedModelsBtn = document.getElementById("refreshManagedModelsBtn");
const refreshManagedCatalogBtn = document.getElementById("refreshManagedCatalogBtn");
const managedModelSuggestions = document.getElementById("managedModelSuggestions");
const managedModelCatalogStatus = document.getElementById("managedModelCatalogStatus");
const managedModelSelectionDetails = document.getElementById("managedModelSelectionDetails");
let managedModelPullJob = null;
let managedModelPullJobs = [];
let managedModelPullRequestInFlight = false;
let managedModelPullPollTimer = null;
let managedModelPullPollInFlight = false;
let managedModelSearchController = null;
let managedModelSearchTimer = null;
let managedModelSearchSequence = 0;
let managedCatalogModels = [];
const terminalConfiguratorBtn = document.getElementById("terminalConfiguratorBtn");
const terminalHudModal = document.getElementById("terminalHudModal");
const terminalHudPreview = document.getElementById("terminalHudPreview");
const terminalHudStatus = document.getElementById("terminalHudStatus");
const residentManagerBtn = document.getElementById("residentManagerBtn");
const residentManagerModal = document.getElementById("residentManagerModal");
const residentImportBtn = document.getElementById("residentImportBtn");
const residentImportModal = document.getElementById("residentImportModal");
const residentExportBtn = document.getElementById("residentExportBtn");
const residentExportModal = document.getElementById("residentExportModal");
const residentManagerList = document.getElementById("residentManagerList");
const residentManagerStatus = document.getElementById("residentManagerStatus");
const residentManagerSearch = document.getElementById("residentManagerSearch");
const residentImportFileInput = document.getElementById("residentImportFileInput");
const residentImportChooseFileBtn = document.getElementById("residentImportChooseFileBtn");
const residentImportClearBtn = document.getElementById("residentImportClearBtn");
const residentImportStatus = document.getElementById("residentImportStatus");
const residentImportPreview = document.getElementById("residentImportPreview");
const residentExportSelectionList = document.getElementById("residentExportSelectionList");
const residentExportSelectAllBtn = document.getElementById("residentExportSelectAllBtn");
const residentExportSelectNoneBtn = document.getElementById("residentExportSelectNoneBtn");
const residentExportButton = document.getElementById("residentExportButton");
const residentExportStatus = document.getElementById("residentExportStatus");
let residentExportBusy = false;
const residentExportSelectedIds = new Set();
let residentImportPreviewData = null;
let residentImportSourceFile = null;
let residentImportBusy = false;
const residentImportSelectedIds = new Set();
const residentImportChoices = new Map();
const residentImportMappings = new Map();
let residentManagerReturnPending = false;
const toolProposalsBtn = document.getElementById("toolProposalsBtn");
const toolProposalsModal = document.getElementById("toolProposalsModal");
const toolProposalsList = document.getElementById("toolProposalsList");
const toolProposalsStatus = document.getElementById("toolProposalsStatus");
const defaultModelSelect = document.getElementById("defaultModel");
const conversationTurnTimeoutInput = document.getElementById("conversationTurnTimeoutMinutes");
const houseTimeZoneInput = document.getElementById("houseTimeZone");
const inferenceIdleTimeoutInput = document.getElementById("inferenceIdleTimeoutMinutes");
const maxConcurrentInferenceInput = document.getElementById("maxConcurrentInference");
const inferenceContextLengthInput = document.getElementById("inferenceContextLength");
const inferenceFlashAttentionCheckbox = document.getElementById("inferenceFlashAttention");
const inferenceKvCacheTypeSelect = document.getElementById("inferenceKvCacheType");
const inferenceParallelRequestsInput = document.getElementById("inferenceParallelRequests");
const inferenceModelStoreDirectoryInput = document.getElementById("inferenceModelStoreDirectory");
const ownerDisplayNameInput = document.getElementById("ownerDisplayName");
const houseBindAddressInput = document.getElementById("houseBindAddress");
const housePortInput = document.getElementById("housePort");
const houseHttpsEnabledCheckbox = document.getElementById("houseHttpsEnabled");
const houseSecureCookiesCheckbox = document.getElementById("houseSecureCookies");
const houseTlsKeyFileInput = document.getElementById("houseTlsKeyFile");
const houseTlsCertFileInput = document.getElementById("houseTlsCertFile");
const ollamaDbApiKeyInput = document.getElementById("ollamaDbApiKey");
const clearOllamaDbApiKeyCheckbox = document.getElementById("clearOllamaDbApiKey");
const ollamaDbApiKeyStatus = document.getElementById("ollamaDbApiKeyStatus");
let ownerDisplayName = "Owner";
const houseSettingsStatus = document.getElementById("houseSettingsStatus");
clearOllamaDbApiKeyCheckbox.addEventListener("change", () => {
    ollamaDbApiKeyInput.disabled = clearOllamaDbApiKeyCheckbox.checked;
    if (clearOllamaDbApiKeyCheckbox.checked) ollamaDbApiKeyInput.value = "";
});
const terminalHudDefaults = {
    terminal_hud_enabled: false,
    terminal_hud_layout: "stacked",
    terminal_hud_server_pane_percent: 60,
    terminal_hud_refresh_ms: 1000,
    terminal_hud_scrollback_lines: 300,
    terminal_hud_theme: "color",
    terminal_hud_log_level: "info",
    terminal_hud_timestamp_format: "local",
    terminal_hud_show_cpu: true,
    terminal_hud_show_memory: true,
    terminal_hud_show_disk: true,
    terminal_hud_show_gpu: true,
    terminal_hud_show_vram: true,
    terminal_hud_show_gpu_temperature: true,
    terminal_hud_show_health: true,
    terminal_hud_show_inference: true,
    terminal_hud_show_resident: true,
    terminal_hud_show_model: true,
    terminal_hud_show_runtime: true,
    terminal_hud_show_uptime: true,
};
const terminalHudControls = {
    terminal_hud_enabled: document.getElementById("terminalHudEnabled"),
    terminal_hud_layout: document.getElementById("terminalHudLayout"),
    terminal_hud_server_pane_percent: document.getElementById("terminalHudServerPanePercent"),
    terminal_hud_refresh_ms: document.getElementById("terminalHudRefreshMs"),
    terminal_hud_scrollback_lines: document.getElementById("terminalHudScrollbackLines"),
    terminal_hud_theme: document.getElementById("terminalHudTheme"),
    terminal_hud_log_level: document.getElementById("terminalHudLogLevel"),
    terminal_hud_timestamp_format: document.getElementById("terminalHudTimestampFormat"),
    terminal_hud_show_cpu: document.getElementById("terminalHudShowCpu"),
    terminal_hud_show_memory: document.getElementById("terminalHudShowMemory"),
    terminal_hud_show_disk: document.getElementById("terminalHudShowDisk"),
    terminal_hud_show_gpu: document.getElementById("terminalHudShowGpu"),
    terminal_hud_show_vram: document.getElementById("terminalHudShowVram"),
    terminal_hud_show_gpu_temperature: document.getElementById("terminalHudShowGpuTemperature"),
    terminal_hud_show_health: document.getElementById("terminalHudShowHealth"),
    terminal_hud_show_inference: document.getElementById("terminalHudShowInference"),
    terminal_hud_show_resident: document.getElementById("terminalHudShowResident"),
    terminal_hud_show_model: document.getElementById("terminalHudShowModel"),
    terminal_hud_show_runtime: document.getElementById("terminalHudShowRuntime"),
    terminal_hud_show_uptime: document.getElementById("terminalHudShowUptime"),
};
const terminalHudServerPaneOutput = document.getElementById("terminalHudServerPaneOutput");
const editNameInput = document.getElementById("editResidentName");
const editPromptInput = document.getElementById("editResidentPrompt");
const editModelSelect = document.getElementById("editResidentModel");
const editAutonomyCheckbox = document.getElementById("editResidentAutonomy");
const editAutonomyTimeoutInput = document.getElementById("editResidentAutonomyTimeoutMinutes");
const editAutonomyExtendedTimeoutInput = document.getElementById("editResidentAutonomyExtendedTimeoutMinutes");
const editAutonomyHardTimeoutInput = document.getElementById("editResidentAutonomyHardTimeoutMinutes");
const editAutonomyTimeoutStatus = document.getElementById("editResidentAutonomyTimeoutStatus");
const editAutonomyStatus = document.getElementById("editResidentAutonomyStatus");
const editResidentBody = document.getElementById("residentEditorBody");
let residentEditorOriginal = null;
let editingResidentId = null;
let availableModels = [];
let modelOptionDetails = new Map();

async function loadModels() {
    let runtimeData = {};
    let ollamaData = {};

    // Runtime availability is the compatibility baseline. Provider metadata
    // supplements it, but cannot prove that Letta can load a model or use
    // House tools with it.
    try {
        const response = await apiFetch(`${API_BASE_URL}/models`);
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Runtime model catalog unavailable");
        runtimeData = result.data || {};
    } catch (error) {
        console.warn("Runtime model catalog unavailable:", error.message);
    }

    try {
        const response = await apiFetch(`${API_BASE_URL}/providers/ollama/models`);
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Ollama model discovery failed");
        ollamaData = result.data || {};
    } catch (error) {
        console.warn("House Ollama model discovery unavailable:", error.message);
    }

    const catalog = mergeModelCatalogs(runtimeData, ollamaData);
    modelOptionDetails = new Map(catalog.map(model => [model.handle, model]));
    availableModels = catalog.map(model => model.handle);
    if (!availableModels.length) availableModels = ["ollama/qwen3:0.6b"];

    for (const select of [defaultModelSelect, editModelSelect]) {
        const selected = select.value;
        select.replaceChildren();
        for (const model of availableModels) {
            const option = document.createElement("option");
            option.value = model;
            const detail = modelOptionDetails.get(model);
            const providerCapabilities = detail?.ollama?.capabilities || [];
            const statusLabel = detail?.runtimeAvailable
                ? "runtime catalog"
                : (detail?.ollama ? "Ollama installed · runtime compatibility unverified" : "fallback");
            const capabilityLabel = providerCapabilities.length
                ? ` · Ollama advertises: ${providerCapabilities.join(", ")}`
                : "";
            option.textContent = `${model} · ${statusLabel}${capabilityLabel}`;
            if (detail?.ollama) {
                const facts = [
                    detail.runtimeAvailable ? "Listed by runtime catalog" : "Not listed by runtime catalog; compatibility unverified",
                    detail.ollama.loaded ? "Currently loaded" : "Not currently loaded",
                    detail.ollama.advertisedContext ? `Advertised context: ${detail.ollama.advertisedContext.toLocaleString()}` : null,
                    detail.ollama.allocatedContext ? `Allocated context: ${detail.ollama.allocatedContext.toLocaleString()}` : null,
                    detail.ollama.thinking ? `Ollama thinking metadata: ${(Array.isArray(detail.ollama.thinking.values) ? detail.ollama.thinking.values : []).join(", ")} (default: ${detail.ollama.thinking.default ?? "unspecified"})` : null,
                    detail.ollama.capabilities.length ? `Ollama-advertised capabilities (not runtime-verified): ${detail.ollama.capabilities.join(", ")}` : null,
                    detail.ollama.inspectionError ? `Metadata inspection: ${detail.ollama.inspectionError}` : null,
                ].filter(Boolean);
                option.title = facts.join(" · ");
            }
            select.appendChild(option);
        }
        if (selected && availableModels.includes(selected)) select.value = selected;
    }
}

async function loadHouseVersionStatus({ forceRefresh = false } = {}) {
    const installedElement = document.getElementById("houseVersionInstalled");
    const fullCommitElement = document.getElementById("houseVersionFullCommit");
    const statusElement = document.getElementById("houseVersionUpdateStatus");
    const upstreamElement = document.getElementById("houseVersionUpstream");
    const commitList = document.getElementById("houseVersionCommitList");
    const compareLink = document.getElementById("houseVersionCompareLink");
    const checkedAtElement = document.getElementById("houseVersionCheckedAt");
    const refreshButton = document.getElementById("checkHouseVersionBtn");
    if (!installedElement || !statusElement) return;

    statusElement.textContent = forceRefresh
        ? "Checking the upstream repository…"
        : "Loading version information…";
    if (refreshButton) refreshButton.disabled = true;

    try {
        const suffix = forceRefresh ? "?refresh=true" : "";
        const response = await apiFetch(`${API_BASE_URL}/system/version${suffix}`, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || "Could not load House version information");
        }

        const data = result.data || {};
        const installed = data.installed || {};
        const comparison = data.comparison || {};
        const upstream = data.upstream || {};
        if (installed.commit) {
            if (fullCommitElement) fullCommitElement.textContent = installed.commit;
            const branch = installed.branch ? ` on ${installed.branch}` : "";
            const dirty = installed.dirty === true
                ? " · working tree has local changes"
                : installed.dirty === false ? " · clean working tree" : "";
            installedElement.textContent = `Running commit: ${installed.short_commit || installed.commit.slice(0, 8)}${branch}${dirty}`;
        } else {
            installedElement.textContent = "Running commit: unavailable (no embedded build commit or Git checkout was detected).";
            if (fullCommitElement) fullCommitElement.textContent = "";
        }

        const statusMessages = {
            up_to_date: `Up to date with ${upstream.branch || "upstream"}.`,
            update_available: `${Number(comparison.commits_ahead) || 0} newer commit${comparison.commits_ahead === 1 ? "" : "s"} available on ${upstream.branch || "upstream"}.`,
            local_ahead: `This checkout is ${Number(comparison.commits_behind) || 0} commit${comparison.commits_behind === 1 ? "" : "s"} ahead of ${upstream.branch || "upstream"}.`,
            diverged: "This checkout and the upstream branch have diverged. Review the comparison before replacing local work.",
            unknown: "House could not determine whether a newer commit is available.",
        };
        let statusMessage = data.check_status === "unavailable"
            ? `Could not check GitHub: ${data.check_error || "upstream unavailable"}`
            : data.check_status === "installed_revision_unknown"
                ? (data.check_error || "The running commit is unknown; update availability cannot be determined reliably.")
                : (statusMessages[comparison.status] || statusMessages.unknown);
        if (data.refresh_throttled) statusMessage += " A check was run recently; showing the cached result.";
        if (installed.dirty === true) {
            statusMessage += " The comparison uses the committed revision and does not include uncommitted changes.";
        }
        statusElement.textContent = statusMessage;

        if (upstreamElement) {
            if (upstream.commit) {
                const date = upstream.committed_at && parseHouseUiTimestamp(upstream.committed_at)
                    ? ` · ${formatHouseUiDateTime(upstream.committed_at)}`
                    : "";
                upstreamElement.textContent = `Upstream ${upstream.branch || ""}: ${upstream.short_commit || upstream.commit.slice(0, 8)} — ${upstream.message || "Latest commit"}${date}`;
            } else {
                upstreamElement.textContent = data.repository
                    ? `Upstream: ${data.repository}/${upstream.branch || "main"}`
                    : "";
            }
        }

        if (commitList) {
            commitList.replaceChildren();
            const commits = Array.isArray(comparison.recent_commits) ? comparison.recent_commits : [];
            for (const commit of commits) {
                const item = document.createElement("li");
                const label = `${commit.short_sha || String(commit.sha || "").slice(0, 8)} — ${commit.message || "Commit"}`;
                if (typeof commit.url === "string" && commit.url.startsWith("https://github.com/")) {
                    const link = document.createElement("a");
                    link.href = commit.url;
                    link.target = "_blank";
                    link.rel = "noopener noreferrer";
                    link.textContent = label;
                    item.appendChild(link);
                } else {
                    item.textContent = label;
                }
                commitList.appendChild(item);
            }
            commitList.hidden = commits.length === 0 || comparison.status !== "update_available";
        }
        if (compareLink) {
            if (typeof comparison.compare_url === "string" &&
                comparison.compare_url.startsWith("https://github.com/")) {
                compareLink.href = comparison.compare_url;
                compareLink.hidden = false;
            } else {
                compareLink.hidden = true;
                compareLink.removeAttribute("href");
            }
        }
        if (checkedAtElement) {
            checkedAtElement.textContent = data.checked_at && parseHouseUiTimestamp(data.checked_at)
                ? `Last checked: ${formatHouseUiDateTime(data.checked_at)}`
                : "";
        }
    } catch (error) {
        statusElement.textContent = `Version check failed: ${error.message}`;
        if (commitList) commitList.hidden = true;
        if (compareLink) compareLink.hidden = true;
    } finally {
        if (refreshButton) refreshButton.disabled = false;
    }
}

async function openSettings() {
    await loadModels();
    const response = await apiFetch(`${API_BASE_URL}/settings`); const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not load settings");
    ownerDisplayName = result.data.owner_display_name || "Owner";
    ownerDisplayNameInput.value = ownerDisplayName === "Owner" ? "" : ownerDisplayName;
    const model = result.data.default_model || "ollama/qwen3:0.6b";
    if (![...defaultModelSelect.options].some(o => o.value === model)) { const o = document.createElement("option"); o.value=model; o.textContent=model; defaultModelSelect.appendChild(o); }
    defaultModelSelect.value = model;
    conversationTurnTimeoutInput.value = Math.round((result.data.conversation_turn_timeout_ms ?? 0) / 60000);
    houseTimeZoneInput.value = result.data.time_zone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    inferenceIdleTimeoutInput.value = Math.round((result.data.inference_idle_timeout_ms || 1800000) / 60000);
    maxConcurrentInferenceInput.value = result.data.max_concurrent_inference || 1;
    inferenceContextLengthInput.value = result.data.inference_context_length ?? 65536;
    inferenceFlashAttentionCheckbox.checked = result.data.inference_flash_attention !== false;
    inferenceKvCacheTypeSelect.value = result.data.inference_kv_cache_type || "q8_0";
    inferenceParallelRequestsInput.value = result.data.inference_num_parallel_requests ?? 4;
    inferenceModelStoreDirectoryInput.value = result.data.inference_model_store_directory || "";
    houseBindAddressInput.value = result.data.server_bind_address || "127.0.0.1";
    housePortInput.value = result.data.server_port ?? 8000;
    houseHttpsEnabledCheckbox.checked = result.data.server_https_enabled === true;
    houseSecureCookiesCheckbox.checked = result.data.server_secure_cookies === true;
    houseTlsKeyFileInput.value = result.data.server_tls_key_file || "";
    houseTlsCertFileInput.value = result.data.server_tls_cert_file || "";
    ollamaDbApiKeyInput.value = "";
    clearOllamaDbApiKeyCheckbox.checked = false;
    ollamaDbApiKeyInput.disabled = false;
    ollamaDbApiKeyInput.placeholder = result.data.ollamadb_api_key_configured
        ? "A key is saved. Enter a new key to replace it, or leave blank to keep it."
        : "Paste your OllamaDB API key";
    ollamaDbApiKeyStatus.textContent = result.data.ollamadb_api_key_configured
        ? "An OllamaDB API key is saved. The key itself is never returned to this page."
        : "No API key configured. Model catalog suggestions will be unavailable until one is saved.";
    houseSettingsStatus.textContent = "Non-secret settings are stored in settings.env. Credentials are stored separately in the private server.env file. Network listener, HTTPS, and managed-daemon startup changes require a House restart. TLS key contents stay on the server; external Ollama services are not changed.";
    settingsModal.classList.remove("hidden");
    void loadHouseVersionStatus();
}


function formatModelBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return "Size unknown";
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function formatModelParameters(value) {
    const count = Number(value);
    if (!Number.isFinite(count) || count <= 0) return null;
    if (count >= 1e12) return `${(count / 1e12).toFixed(1).replace(/\.0$/, "")}T parameters`;
    if (count >= 1e9) return `${(count / 1e9).toFixed(1).replace(/\.0$/, "")}B parameters`;
    if (count >= 1e6) return `${(count / 1e6).toFixed(0)}M parameters`;
    return `${count.toLocaleString()} parameters`;
}

function managedModelMetadataLine(model) {
    const parts = [
        formatModelParameters(model.params),
        Number.isFinite(Number(model.size)) && Number(model.size) > 0 ? formatModelBytes(model.size) : null,
        Number.isFinite(Number(model.context_length)) && Number(model.context_length) > 0
            ? `${Number(model.context_length).toLocaleString()} context` : null,
        model.quantization || null,
        Array.isArray(model.capability) && model.capability.length ? model.capability.join(", ") : null,
        Number.isFinite(Number(model.pulls)) && Number(model.pulls) > 0
            ? `${Number(model.pulls).toLocaleString()} pulls` : null,
        model.last_updated && parseHouseUiTimestamp(model.last_updated)
            ? `updated ${formatHouseUiDate(model.last_updated)}` : null,
    ].filter(Boolean);
    return parts.join(" · ") || "Model details not available";
}

function mergeManagedCatalogModels(models) {
    const merged = new Map(managedCatalogModels.map(model => [String(model.identifier).toLowerCase(), model]));
    for (const model of Array.isArray(models) ? models : []) {
        if (!model || typeof model.identifier !== "string") continue;
        merged.set(model.identifier.toLowerCase(), model);
    }
    managedCatalogModels = [...merged.values()].slice(-500);
}

function filterManagedCatalogLocally(query) {
    return rankManagedModelSuggestions(managedCatalogModels, query, 12);
}

function hideManagedModelSuggestions() {
    if (!managedModelSuggestions) return;
    managedModelSuggestions.hidden = true;
    managedModelNameInput?.setAttribute("aria-expanded", "false");
}

function selectManagedCatalogModel(model) {
    if (!model || typeof model.identifier !== "string") return;
    managedModelNameInput.value = model.identifier;
    managedModelSelectionDetails.textContent = managedModelMetadataLine(model);
    managedModelSelectionDetails.hidden = false;
    managedModelCatalogStatus.textContent = "Selected from the OllamaDB catalog. Pull will download this exact model tag.";
    hideManagedModelSuggestions();
    managedModelNameInput.focus();
}

function renderManagedModelSuggestionsNow(models, query, source = "cache") {
    if (!managedModelSuggestions) return;
    managedModelSuggestions.replaceChildren();
    if (!models.length) {
        hideManagedModelSuggestions();
        managedModelCatalogStatus.textContent = query.length < 2
            ? "Type at least 2 characters to search model names and tags."
            : "No catalog matches. You can still enter an exact Ollama model name.";
        return;
    }

    for (const model of models) {
        const option = document.createElement("button");
        option.type = "button";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", "false");
        option.style.cssText = "display:grid;width:100%;gap:4px;text-align:left;padding:9px 11px;border:0;border-bottom:1px solid var(--house-border);background:transparent;color:var(--house-text);cursor:pointer";
        const title = document.createElement("strong");
        title.textContent = model.identifier;
        const detail = document.createElement("span");
        detail.style.cssText = "font-size:.75rem;color:var(--house-muted);line-height:1.4";
        detail.textContent = managedModelMetadataLine(model);
        option.append(title, detail);
        if (model.description) {
            const description = document.createElement("span");
            description.style.cssText = "font-size:.75rem;color:var(--house-muted);line-height:1.4";
            description.textContent = model.description;
            option.append(description);
        }
        option.addEventListener("click", () => selectManagedCatalogModel(model));
        managedModelSuggestions.append(option);
    }

    managedModelSuggestions.hidden = false;
    managedModelNameInput.setAttribute("aria-expanded", "true");
    managedModelCatalogStatus.textContent = `${models.length} suggestions from ${source === "cache+ollamadb" ? "OllamaDB" : "the local catalog cache"}.`;
}


let managedModelSuggestionSignature = null;
function renderManagedModelSuggestions(models, query, source = "cache") {
    const signature = JSON.stringify({ models, query, source });
    if (signature === managedModelSuggestionSignature) return;
    updateHouseUiSurface(managedModelSuggestions, () => {
        managedModelSuggestionSignature = signature;
        renderManagedModelSuggestionsNow(models, query, source);
    });
}

function scheduleManagedModelCatalogSearch() {
    const query = managedModelNameInput.value.trim();
    managedModelSelectionDetails.hidden = true;
    managedModelSelectionDetails.textContent = "";
    managedModelSearchSequence += 1;
    if (managedModelSearchTimer) clearTimeout(managedModelSearchTimer);
    managedModelSearchController?.abort();

    if (query.length < 2) {
        hideManagedModelSuggestions();
        managedModelCatalogStatus.textContent = "Type at least 2 characters to search model names and tags.";
        return;
    }

    renderManagedModelSuggestions(filterManagedCatalogLocally(query), query, "cache");
    managedModelSearchTimer = setTimeout(() => {
        void searchManagedModelCatalog(query, managedModelSearchSequence);
    }, 450);
}

async function searchManagedModelCatalog(query, sequence) {
    const controller = new AbortController();
    managedModelSearchController = controller;
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/inference/managed/catalog/search?q=${encodeURIComponent(query)}`,
            { cache: "no-store", signal: controller.signal },
        );
        const result = await response.json().catch(() => ({}));
        if (sequence !== managedModelSearchSequence || controller.signal.aborted) return;
        if (!response.ok || result.success !== true) {
            throw new Error(result.error || "Catalog search failed");
        }
        const data = result.data || {};
        mergeManagedCatalogModels(data.models);
        // Rank live results and cached suggestions together. The catalog
        // provider's relevance/popularity order must not override exact
        // model-name matches in the UI.
        renderManagedModelSuggestions(filterManagedCatalogLocally(query), query, data.source || "cache");
        if (data.error) managedModelCatalogStatus.textContent += ` Catalog refresh unavailable: ${data.error}`;
        if (data.rate_limited) managedModelCatalogStatus.textContent += " Online search is rate-limited; showing cached matches.";
        if (data.status?.key_format_valid === false) {
            managedModelCatalogStatus.textContent += " The saved OllamaDB key should start with odb_; update it in House Settings.";
        } else if (data.status?.configured === false) {
            managedModelCatalogStatus.textContent += " Add an OllamaDB API key in House Settings for online results.";
        }
    } catch (error) {
        if (error.name === "AbortError" || sequence !== managedModelSearchSequence) return;
        managedModelCatalogStatus.textContent = "Catalog search unavailable: " + error.message + ". Cached matches remain available.";
    } finally {
        if (managedModelSearchController === controller) managedModelSearchController = null;
    }
}

async function refreshManagedCatalog(force = false) {
    if (!managedModelCatalogStatus) return;
    managedModelCatalogStatus.textContent = force ? "Refreshing OllamaDB catalog…" : "Loading cached OllamaDB catalog…";
    try {
        const suffix = force ? "?refresh=true" : "";
        const response = await apiFetch(`${API_BASE_URL}/inference/managed/catalog${suffix}`, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) throw new Error(result.error || "Could not load the model catalog");
        const data = result.data || {};
        mergeManagedCatalogModels(data.popular_models);
        mergeManagedCatalogModels(data.recent_models);
        const status = data.status || {};
        if (!status.configured) {
            managedModelCatalogStatus.textContent = managedCatalogModels.length
                ? `Using ${managedCatalogModels.length} cached suggestions. Add an OllamaDB API key in House Settings to search the online catalog.`
                : "OllamaDB API key not configured. Add one in House Settings to enable online model suggestions.";
        } else if (status.key_format_valid === false) {
            managedModelCatalogStatus.textContent = "The saved key should start with odb_. Update it in House Settings.";
        } else {
            managedModelCatalogStatus.textContent = [
                `${managedCatalogModels.length} models cached`,
                status.refreshing ? "Catalog refresh running" : null,
                status.catalog_updated_at && parseHouseUiTimestamp(status.catalog_updated_at)
                    ? `OllamaDB data updated ${formatHouseUiDate(status.catalog_updated_at)}` : null,
                status.cache_updated_at ? `Cache updated ${formatHouseUiDateTime(status.cache_updated_at)}` : null,
                status.last_error ? `Last refresh: ${status.last_error}` : null,
            ].filter(Boolean).join(" · ");
        }
    } catch (error) {
        managedModelCatalogStatus.textContent = "Catalog cache unavailable: " + error.message;
    }
}

async function refreshManagedModels() {
    if (!managedModelList) return;
    managedModelList.textContent = "Loading House model inventory…";
    managedModelManagerStatus.textContent = "Contacting the House-managed Ollama daemon…";
    try {
        const response = await apiFetch(`${API_BASE_URL}/inference/managed/models`, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) {
            if (response.status === 409) {
                managedModelManagerStatus.textContent = result.error || "House-managed Ollama is not running.";
                managedModelList.textContent = "Model management is available only when House is running its bundled Ollama daemon. External Ollama model stores are not modified here.";
                return;
            }
            throw new Error(result.error || "Could not load the House model inventory");
        }

        const inventory = result.data || {};
        const models = Array.isArray(inventory.models) ? inventory.models : [];
        managedModelManagerStatus.textContent = [
            "House-managed Ollama is running",
            inventory.models_directory ? `Model store: ${inventory.models_directory}` : null,
            inventory.pull_in_progress ? "A model download is in progress" : null,
        ].filter(Boolean).join(" · ");
        managedModelList.replaceChildren();

        if (!models.length) {
            managedModelList.textContent = "No models are installed in the House model store yet. Enter a model name above to download one.";
            return;
        }

        for (const model of models) {
            const card = document.createElement("section");
            card.className = "capability-row";
            card.style.cssText = "display:block;padding:13px;margin:8px 0";
            const header = document.createElement("div");
            header.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap";
            const nameBlock = document.createElement("div");
            nameBlock.style.cssText = "min-width:0;flex:1";
            const name = document.createElement("strong");
            name.textContent = model.name || "Unnamed model";
            name.style.cssText = "display:block;overflow-wrap:anywhere;color:var(--house-text,#eee)";
            const details = document.createElement("div");
            details.style.cssText = "color:var(--house-muted,#aaa);font-size:.8rem;margin-top:4px;line-height:1.5";
            details.textContent = [
                formatModelBytes(model.size),
                model.parameter_size || null,
                model.quantization || null,
                model.architecture || null,
            ].filter(Boolean).join(" · ");
            nameBlock.append(name, details);
            const actions = document.createElement("div");
            actions.style.cssText = "display:flex;gap:7px;align-items:center;flex-wrap:wrap";
            const status = document.createElement("span");
            status.style.cssText = "font-size:.76rem;color:" + (model.loaded ? "#a8d8ae" : "var(--house-muted,#aaa)");
            status.textContent = model.loaded ? "Loaded" : "Installed";
            actions.append(status);
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "btn btn-secondary";
            remove.textContent = "Remove";
            remove.disabled = model.removable !== true || isManagedModelPullActive(managedModelPullJob);
            remove.title = Array.isArray(model.removal_blockers) && model.removal_blockers.length
                ? model.removal_blockers.join(" · ")
                : "Remove this model from the House model store";
            remove.addEventListener("click", () => removeManagedModel(model.name));
            actions.append(remove);
            header.append(nameBlock, actions);
            card.append(header);

            const metadata = document.createElement("div");
            metadata.style.cssText = "margin-top:8px;color:var(--house-muted,#aaa);font-size:.8rem;line-height:1.5;overflow-wrap:anywhere";
            const facts = [];
            if (Array.isArray(model.capabilities) && model.capabilities.length) facts.push("Capabilities: " + model.capabilities.join(", "));
            if (model.advertised_context_length) facts.push(`Advertised context: ${Number(model.advertised_context_length).toLocaleString()} tokens`);
            if (model.allocated_context_length) facts.push(`Loaded context: ${Number(model.allocated_context_length).toLocaleString()} tokens`);
            if (model.is_default) facts.push("Default model for new residents");
            if (Array.isArray(model.assigned_residents) && model.assigned_residents.length) facts.push("Assigned to: " + model.assigned_residents.join(", "));
            if (model.inspection_error) facts.push("Metadata inspection: " + model.inspection_error);
            metadata.textContent = facts.join(" · ") || "No additional model metadata reported.";
            card.append(metadata);
            if (Array.isArray(model.removal_blockers) && model.removal_blockers.length) {
                const blockers = document.createElement("div");
                blockers.style.cssText = "margin-top:6px;color:var(--house-muted,#aaa);font-size:.76rem";
                blockers.textContent = "Removal unavailable: " + model.removal_blockers.join("; ");
                card.append(blockers);
            }
            managedModelList.append(card);
        }
    } catch (error) {
        managedModelManagerStatus.textContent = "Model inventory error: " + error.message;
        managedModelList.textContent = "Could not retrieve the House model inventory.";
    }
}

function isManagedModelPullActive(job) {
    return Boolean(job && ["starting", "pulling", "cancelling"].includes(job.status));
}

const managedModelPullHistoryRows = new Map();

function renderManagedModelPullHistory(jobs = managedModelPullJobs) {
    if (!managedModelPullHistory || !managedModelPullHistoryList) return;
    const attempts = Array.isArray(jobs) ? jobs.slice(0, 10) : [];
    managedModelPullHistory.hidden = attempts.length === 0;
    updateHouseUiSurface(managedModelPullHistoryList, () => {
        const wanted = new Set();
        attempts.forEach((job, index) => {
            if (!job || typeof job.id !== "string") return;
            wanted.add(job.id);
            let row = managedModelPullHistoryRows.get(job.id);
            if (!row) {
                row = document.createElement("div");
                row.className = "capability-row";
                row.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px;margin:7px 0";
                const details = document.createElement("div");
                details.style.cssText = "min-width:0;flex:1";
                const heading = document.createElement("strong");
                const meta = document.createElement("div");
                meta.style.cssText = "color:var(--house-muted);font-size:.76rem;margin-top:3px";
                const diagnostic = document.createElement("div");
                diagnostic.style.cssText = "color:var(--house-muted);font-size:.76rem;line-height:1.4;margin-top:4px;overflow-wrap:anywhere";
                details.append(heading, meta, diagnostic);
                const actions = document.createElement("div");
                actions.className = "managed-model-pull-history-actions";
                row.append(details, actions);
                row._houseParts = { heading, meta, diagnostic, actions };
                managedModelPullHistoryRows.set(job.id, row);
            }
            row._houseJob = job;
            const { heading, meta, diagnostic, actions } = row._houseParts;
            setHouseUiText(heading, String(job.model || "Unknown model") + " · " + String(job.status || "unknown"));
            const progress = job.progress && typeof job.progress === "object" ? job.progress : {};
            const total = Number(progress.total);
            const completed = Number(progress.completed);
            const percent = progress.completed !== null && progress.completed !== undefined &&
                Number.isFinite(total) && total > 0 && Number.isFinite(completed)
                ? " · " + Math.max(0, Math.min(100, completed / total * 100)).toFixed(1) + "%"
                : "";
            const timestamp = job.finished_at || job.updated_at || job.created_at;
            const parsedTimestamp = parseHouseUiTimestamp(timestamp)?.getTime() ?? NaN;
            const dateLabel = Number.isFinite(parsedTimestamp)
                ? formatHouseUiDateTime(parsedTimestamp) : "Time unavailable";
            setHouseUiText(meta, dateLabel + percent);
            const message = job.error ? String(job.error) : "";
            setHouseUiText(diagnostic, message.length > 320 ? message.slice(0, 317) + "…" : message);
            diagnostic.title = message;
            diagnostic.hidden = !message;

            const retryable = ["failed", "cancelled", "interrupted"].includes(job.status);
            let retry = actions.querySelector("button[data-retry-model]");
            if (retryable && !retry) {
                retry = document.createElement("button");
                retry.type = "button";
                retry.className = "btn btn-secondary";
                retry.dataset.retryModel = "true";
                retry.addEventListener("click", () => {
                    const latest = retry.closest(".capability-row")?._houseJob;
                    if (!latest) return;
                    managedModelNameInput.value = latest.model || "";
                    void startManagedModelPull(latest.model);
                });
                actions.appendChild(retry);
            } else if (!retryable && retry) {
                retry.remove();
                retry = null;
            }
            if (retry) {
                setHouseUiText(retry, "Retry");
                retry.setAttribute("aria-label", "Retry download of " + String(job.model || "this model"));
                retry.disabled = isManagedModelPullActive(managedModelPullJob) || managedModelPullRequestInFlight;
            }

            const current = managedModelPullHistoryList.children[index] || null;
            if (current !== row) managedModelPullHistoryList.insertBefore(row, current);
        });
        for (const [id, row] of managedModelPullHistoryRows) {
            if (wanted.has(id)) continue;
            row.remove();
            managedModelPullHistoryRows.delete(id);
        }
        if (!attempts.length) managedModelPullHistoryList.textContent = "";
    });
}

function rememberManagedModelPullJob(job) {
    if (!job || typeof job.id !== "string") return;
    managedModelPullJobs = [
        job,
        ...managedModelPullJobs.filter(item => item?.id !== job.id),
    ].slice(0, 10);
    renderManagedModelPullHistory();
}

function renderManagedModelPull(job) {
    managedModelPullJob = job || null;
    const active = isManagedModelPullActive(job);
    managedModelPullBtn.disabled = active || managedModelPullRequestInFlight;
    managedModelPullCancelBtn.disabled = !active || job?.status === "cancelling";
    if (!job) {
        managedModelPullProgress.hidden = true;
        renderManagedModelPullHistory();
        return;
    }

    managedModelPullProgress.hidden = false;
    const progress = job.progress && typeof job.progress === "object" ? job.progress : {};
    const parts = [job.model, progress.status || job.status];
    if (progress.digest) parts.push(String(progress.digest).slice(0, 19));
    if (isManagedModelPullActive(job) && job.last_progress_at) {
        const lastProgressAt = parseHouseUiTimestamp(job.last_progress_at)?.getTime() ?? NaN;
        if (Number.isFinite(lastProgressAt)) {
            parts.push('last update ' + formatHouseUiTime(lastProgressAt));
        }
    }
    const total = Number(progress.total);
    const completed = Number(progress.completed);
    if (Number.isFinite(total) && total > 0 && Number.isFinite(completed) && completed >= 0) {
        const percent = Math.max(0, Math.min(100, completed / total * 100));
        managedModelPullProgressBar.value = job.status === "succeeded" ? 100 : percent;
        setHouseUiText(managedModelPullProgressLabel,
            `${parts.join(" · ")} · ${percent.toFixed(1)}% (${formatModelBytes(completed)} / ${formatModelBytes(total)})`);
    } else {
        managedModelPullProgressBar.removeAttribute("value");
        setHouseUiText(managedModelPullProgressLabel, parts.join(" · "));
    }

    if (["failed", "interrupted", "cancelled"].includes(job.status) &&
        !managedModelNameInput.value.trim()) {
        managedModelNameInput.value = job.model;
    }

    if (job.status === "succeeded") {
        if (managedModelNameInput.value.trim() === job.model) managedModelNameInput.value = "";
        managedModelPullProgressBar.value = 100;
        setHouseUiText(managedModelPullProgressLabel, `Downloaded ${job.model}.`);
        managedModelManagerStatus.textContent = `Model ${job.model} is installed in House Ollama.`;
    } else if (job.status === "failed" || job.status === "interrupted") {
        setHouseUiText(managedModelPullProgressLabel,
            `Download ${job.status}: ${job.error || "No additional details reported."} Retry this exact model tag to let Ollama reuse any retained partial data.`);
        managedModelManagerStatus.textContent = managedModelPullProgressLabel.textContent;
    } else if (job.status === "cancelled") {
        setHouseUiText(managedModelPullProgressLabel,
            `${job.error || "Download cancelled."} Pull the same model tag again to resume any retained partial data.`);
        managedModelManagerStatus.textContent = `The download request for ${job.model} was cancelled.`;
    } else if (job.status === "cancelling") {
        setHouseUiText(managedModelPullProgressLabel, `Cancelling ${job.model}…`);
    } else if (active) {
        managedModelManagerStatus.textContent =
            `House Ollama is downloading ${job.model}. Closing this window or refreshing the page will not stop the download.`;
    }
    renderManagedModelPullHistory();
}

function scheduleManagedModelPullPoll(delayMs = 1000) {
    if (managedModelPullPollTimer) window.clearTimeout(managedModelPullPollTimer);
    if (managedModelManagerModal.classList.contains("hidden") || !isManagedModelPullActive(managedModelPullJob)) return;
    managedModelPullPollTimer = window.setTimeout(() => {
        managedModelPullPollTimer = null;
        void refreshManagedModelPullStatus();
    }, delayMs);
}

async function refreshManagedModelPullStatus() {
    if (managedModelPullPollInFlight) return;
    managedModelPullPollInFlight = true;
    let shouldRefreshInventory = false;
    try {
        const previousStatus = managedModelPullJob?.status || null;
        const response = await apiFetch(`${API_BASE_URL}/inference/managed/models/pull`, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) {
            throw new Error(result.error || "Could not load model download status");
        }
        const status = result.data || {};
        managedModelPullJobs = Array.isArray(status.jobs)
            ? status.jobs.slice(0, 10)
            : [status.active_job || status.latest_job].filter(Boolean);
        renderManagedModelPullHistory();
        const job = status.active_job || status.latest_job || null;
        renderManagedModelPull(job);
        shouldRefreshInventory = previousStatus && isManagedModelPullActive({ status: previousStatus }) &&
            job && !isManagedModelPullActive(job) && job.status === "succeeded";
    } catch (error) {
        managedModelManagerStatus.textContent = "Download status unavailable: " + error.message;
    } finally {
        managedModelPullPollInFlight = false;
        scheduleManagedModelPullPoll(isManagedModelPullActive(managedModelPullJob) ? 1000 : 3000);
    }
    if (shouldRefreshInventory) void refreshManagedModels();
}

async function cancelManagedModelPull() {
    const job = managedModelPullJob;
    if (!job?.id || !isManagedModelPullActive(job)) return;
    managedModelPullCancelBtn.disabled = true;
    managedModelPullProgressLabel.textContent = `Cancelling ${job.model}…`;
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/inference/managed/models/pull/${encodeURIComponent(job.id)}/cancel`,
            { method: "POST" },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) throw new Error(result.error || "Could not cancel the model download");
        rememberManagedModelPullJob(result.data?.job || job);
        renderManagedModelPull(result.data?.job || job);
        scheduleManagedModelPullPoll(250);
    } catch (error) {
        managedModelPullCancelBtn.disabled = false;
        managedModelManagerStatus.textContent = "Could not cancel model download: " + error.message;
    }
}

async function openManagedModelManager() {
    managedModelManagerModal.classList.remove("hidden");
    // Ollama's pull belongs to House, not this modal or browser session.
    // Load its state first so inventory actions are disabled when a pull is active.
    await refreshManagedModelPullStatus();
    const observedJob = managedModelPullJob;
    await Promise.all([refreshManagedModels(), refreshManagedCatalog(false)]);
    // Inventory refresh updates the installed-model list; restore the observed
    // job afterward so its precise state/error remains visible.
    if (observedJob) renderManagedModelPull(observedJob);
    void refreshManagedCatalog(true);
    scheduleManagedModelPullPoll();
}

async function removeManagedModel(model) {
    if (!model || !window.confirm(`Remove ${model} from the House-managed model store? This cannot be undone without downloading it again.`)) return;
    try {
        const response = await apiFetch(`${API_BASE_URL}/inference/managed/models/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success) throw new Error(result.error || "Model removal failed");
        managedModelManagerStatus.textContent = `Removed ${model} from the House model store.`;
        await refreshManagedModels();
    } catch (error) {
        managedModelManagerStatus.textContent = "Model removal failed: " + error.message;
    }
}

async function startManagedModelPull(model) {
    const tag = typeof model === "string" ? model.trim() : "";
    if (!tag || isManagedModelPullActive(managedModelPullJob) || managedModelPullRequestInFlight) return;

    managedModelPullRequestInFlight = true;
    managedModelPullBtn.disabled = true;
    managedModelPullCancelBtn.disabled = true;
    managedModelPullProgress.hidden = false;
    managedModelPullProgressLabel.textContent = "Creating House download job for " + tag + "…";
    managedModelPullProgressBar.removeAttribute("value");
    renderManagedModelPullHistory();

    try {
        const response = await apiFetch(API_BASE_URL + "/inference/managed/models/pull", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: tag }),
        });
        const result = await response.json().catch(() => ({}));
        if (response.status === 409 && result.data?.job) {
            rememberManagedModelPullJob(result.data.job);
            renderManagedModelPull(result.data.job);
            scheduleManagedModelPullPoll();
            return;
        }
        if (!response.ok || result.success !== true) {
            throw new Error(result.error || "House could not start the model download");
        }
        const job = result.data?.job || null;
        if (job) rememberManagedModelPullJob(job);
        renderManagedModelPull(job);
        managedModelManagerStatus.textContent =
            "House accepted the " + tag + " download. It continues independently of this window.";
        scheduleManagedModelPullPoll(250);
    } catch (error) {
        setHouseUiText(managedModelPullProgressLabel, "Download could not be started: " + error.message);
        managedModelManagerStatus.textContent = managedModelPullProgressLabel.textContent;
    } finally {
        managedModelPullRequestInFlight = false;
        managedModelPullBtn.disabled = isManagedModelPullActive(managedModelPullJob);
        renderManagedModelPullHistory();
    }
}

async function pullManagedModel(event) {
    event.preventDefault();
    const model = managedModelNameInput.value.trim();
    await startManagedModelPull(model);
}

function closeManagedModelManager() {
    if (managedModelPullPollTimer) window.clearTimeout(managedModelPullPollTimer);
    managedModelPullPollTimer = null;
    if (managedModelSearchTimer) clearTimeout(managedModelSearchTimer);
    managedModelSearchController?.abort();
    hideManagedModelSuggestions();
    managedModelManagerModal.classList.add("hidden");
}

function modelSpaceBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    return formatModelBytes(bytes);
}

function modelSpaceText(value, fallback = "Not reported") {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function appendModelSpaceLine(parent, label, value) {
    const line = document.createElement("div");
    line.style.cssText = "font-size:.82rem;line-height:1.5;color:var(--house-muted,#aaa);overflow-wrap:anywhere";
    const heading = document.createElement("strong");
    heading.style.color = "var(--house-text,#eee)";
    heading.textContent = label + ": ";
    const detail = document.createElement("span");
    detail.textContent = value;
    line.append(heading, detail);
    parent.append(line);
}

function renderModelSpaceNodes(nodes) {
    if (!modelSpaceNodeList) return;
    modelSpaceNodeList.replaceChildren();
    if (!Array.isArray(nodes) || nodes.length === 0) {
        modelSpaceNodeList.textContent = "No worker machines have been enrolled yet.";
        return;
    }

    for (const node of nodes) {
        const card = document.createElement("section");
        card.className = "capability-row";
        card.style.cssText = "display:block;padding:14px;margin:9px 0";

        const header = document.createElement("div");
        header.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap";
        const identity = document.createElement("div");
        identity.style.cssText = "min-width:0;flex:1";
        const name = document.createElement("strong");
        name.textContent = modelSpaceText(node.name, "Unnamed worker");
        name.style.cssText = "display:block;overflow-wrap:anywhere;color:var(--house-text,#eee)";
        const meta = document.createElement("div");
        meta.style.cssText = "font-size:.78rem;color:var(--house-muted,#aaa);margin-top:3px";
        meta.textContent = [node.platform, node.architecture, node.worker_version].filter(Boolean).join(" · ");
        identity.append(name, meta);

        const status = document.createElement("span");
        status.className = "capability-status";
        status.textContent = modelSpaceText(node.status, "unknown").toUpperCase();
        status.dataset.state = node.status || "unknown";
        header.append(identity, status);
        card.append(header);

        const capabilities = node.capabilities && typeof node.capabilities === "object" ? node.capabilities : {};
        const details = document.createElement("div");
        details.style.cssText = "display:grid;gap:3px;margin-top:10px";
        appendModelSpaceLine(details, "Availability", modelSpaceText(node.availability, "unknown") +
            " · active jobs " + String(Number.isFinite(Number(node.active_jobs)) ? Number(node.active_jobs) : 0));
        const cpu = capabilities.cpu || {};
        const cpuFacts = [
            Number.isFinite(Number(cpu.logical_processors)) && Number(cpu.logical_processors) > 0
                ? Number(cpu.logical_processors).toLocaleString() + " logical processors" : null,
            cpu.architecture ? String(cpu.architecture) : null,
            cpu.model ? String(cpu.model) : null,
        ].filter(Boolean);
        if (cpuFacts.length) appendModelSpaceLine(details, "CPU", cpuFacts.join(" · "));
        const memory = capabilities.memory || {};
        const memoryFacts = [
            modelSpaceBytes(memory.total_bytes) ? "total " + modelSpaceBytes(memory.total_bytes) : null,
            modelSpaceBytes(memory.available_bytes) ? "available " + modelSpaceBytes(memory.available_bytes) : null,
            memory.status && memory.status !== "available" ? String(memory.status) : null,
        ].filter(Boolean);
        if (memoryFacts.length) appendModelSpaceLine(details, "Memory", memoryFacts.join(" · "));

        const gpu = capabilities.gpu || {};
        const devices = Array.isArray(gpu.devices) ? gpu.devices : [];
        if (devices.length) {
            for (const device of devices.slice(0, 8)) {
                const facts = [
                    device.vendor ? String(device.vendor).toUpperCase() : null,
                    device.driver ? "driver " + String(device.driver) : null,
                    device.driver_version ? "driver " + String(device.driver_version) : null,
                    Array.isArray(device.backends) && device.backends.length ? device.backends.join("/") : null,
                    modelSpaceBytes(device.memory_total_bytes) ? modelSpaceBytes(device.memory_total_bytes) + " VRAM" : null,
                    typeof device.utilization_percent === "number" && Number.isFinite(device.utilization_percent) ? Number(device.utilization_percent).toFixed(0) + "% utilization" : null,
                    typeof device.temperature_celsius === "number" && Number.isFinite(device.temperature_celsius) ? Number(device.temperature_celsius).toFixed(0) + "°C" : null,
                ].filter(Boolean);
                appendModelSpaceLine(details, "GPU", modelSpaceText(device.name, "GPU") + (facts.length ? " · " + facts.join(" · ") : ""));
            }
        } else {
            appendModelSpaceLine(details, "GPU", modelSpaceText(gpu.status, "No GPU telemetry") + (gpu.source ? " · " + gpu.source : ""));
        }

        const compute = capabilities.compute || {};
        const availableBackends = Array.isArray(compute.available_backends)
            ? compute.available_backends.filter(value => typeof value === "string") : [];
        if (availableBackends.length) {
            appendModelSpaceLine(details, "Available backends", availableBackends.join(" · "));
        }

        const runtimeInfo = capabilities.runtimes?.house || capabilities.runtimes?.ollama || {};
        const installed = Array.isArray(runtimeInfo.installed_models) ? runtimeInfo.installed_models : [];
        const loaded = Array.isArray(runtimeInfo.loaded_models) ? runtimeInfo.loaded_models : [];
        if (runtimeInfo.status || installed.length || loaded.length) {
            appendModelSpaceLine(details, "House runtime", modelSpaceText(runtimeInfo.status, "unknown") +
                (runtimeInfo.backend ? " · " + String(runtimeInfo.backend).toUpperCase() : "") +
                (runtimeInfo.version ? " · " + runtimeInfo.version : "") +
                (installed.length ? " · " + installed.length + " installed" : ""));
            if (loaded.length) {
                appendModelSpaceLine(details, "Loaded models", loaded.slice(0, 8).map(model => {
                    const vramBytes = model.vram_bytes ?? model.size_vram_bytes;
                    return model.name + (vramBytes ? " (" + modelSpaceBytes(vramBytes) + " VRAM)" : "");
                }).join(", "));
            }
        }
        if (node.last_seen_at) {
            const lastSeen = parseHouseUiTimestamp(node.last_seen_at)?.getTime() ?? NaN;
            appendModelSpaceLine(details, "Last heartbeat", Number.isFinite(lastSeen) ? formatHouseUiDateTime(lastSeen) : String(node.last_seen_at));
        } else {
            appendModelSpaceLine(details, "Last heartbeat", "Not received yet");
        }
        card.append(details);

        const actions = document.createElement("div");
        actions.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;margin-top:12px";
        if (node.status !== "revoked") {
            const toggle = document.createElement("button");
            toggle.type = "button";
            toggle.className = "btn btn-secondary";
            toggle.dataset.modelSpaceAction = node.enabled ? "disable" : "enable";
            toggle.dataset.nodeId = node.id;
            toggle.textContent = node.enabled ? "Pause worker" : "Enable worker";
            actions.append(toggle);

            const revoke = document.createElement("button");
            revoke.type = "button";
            revoke.className = "btn btn-secondary";
            revoke.dataset.modelSpaceAction = "revoke";
            revoke.dataset.nodeId = node.id;
            revoke.textContent = "Revoke access";
            actions.append(revoke);
        } else {
            const revoked = document.createElement("span");
            revoked.style.cssText = "font-size:.8rem;color:var(--house-muted,#aaa)";
            revoked.textContent = "Credential revoked. This worker must be paired again with a new key.";
            actions.append(revoked);
        }
        card.append(actions);
        modelSpaceNodeList.append(card);
    }
}

function renderModelSpaceEnrollmentKeys(keys) {
    if (!modelSpaceEnrollmentKeyList) return;
    modelSpaceEnrollmentKeyList.replaceChildren();
    if (!Array.isArray(keys) || keys.length === 0) {
        modelSpaceEnrollmentKeyList.textContent = "No enrollment keys have been issued.";
        return;
    }
    for (const key of keys) {
        const row = document.createElement("div");
        row.className = "capability-row";
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px;margin:7px 0";
        const info = document.createElement("div");
        info.style.cssText = "min-width:0;flex:1";
        const label = document.createElement("strong");
        label.textContent = modelSpaceText(key.label, "Unlabelled key");
        const meta = document.createElement("div");
        meta.style.cssText = "font-size:.78rem;color:var(--house-muted,#aaa);overflow-wrap:anywhere";
        meta.textContent = [
            "Status: " + modelSpaceText(key.status, "unknown"),
            key.expires_at ? "Expires " + formatHouseUiDateTime(key.expires_at) : null,
            key.node_id ? "Node " + key.node_id : null,
        ].filter(Boolean).join(" · ");
        info.append(label, meta);
        row.append(info);
        if (key.status === "active") {
            const revoke = document.createElement("button");
            revoke.type = "button";
            revoke.className = "btn btn-secondary";
            revoke.textContent = "Revoke key";
            revoke.dataset.modelSpaceKeyAction = "revoke";
            revoke.dataset.keyId = key.id;
            row.append(revoke);
        }
        modelSpaceEnrollmentKeyList.append(row);
    }
}

async function refreshModelSpace() {
    if (!modelSpaceStatus || modelSpaceRefreshInFlight) return;
    modelSpaceRefreshInFlight = true;
    if (modelSpaceRefreshBtn) modelSpaceRefreshBtn.disabled = true;
    modelSpaceStatus.textContent = "Loading enrolled machines and pairing keys…";
    try {
        const response = await apiFetch(`${API_BASE_URL}/model-space`, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) throw new Error(result.error || "Could not load Model Space");
        const snapshot = result.data || {};
        const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
        const online = nodes.filter(node => node.status === "online").length;
        modelSpaceStatus.textContent = `${nodes.length} worker machine${nodes.length === 1 ? "" : "s"} registered · ${online} online · Hardware readings are observations, not reserved capacity.`;
        renderModelSpaceNodes(nodes);
        renderModelSpaceEnrollmentKeys(snapshot.enrollment_keys);
    } catch (error) {
        modelSpaceStatus.textContent = "Model Space could not be loaded: " + error.message;
        if (modelSpaceNodeList) modelSpaceNodeList.textContent = "Worker inventory unavailable.";
    } finally {
        modelSpaceRefreshInFlight = false;
        if (modelSpaceRefreshBtn) modelSpaceRefreshBtn.disabled = false;
    }
}

async function createModelSpaceEnrollmentKey(event) {
    event.preventDefault();
    if (!modelSpaceEnrollmentKeyForm) return;
    const submit = modelSpaceEnrollmentKeyForm.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    modelSpaceStatus.textContent = "Creating a one-time pairing key…";
    try {
        const response = await apiFetch(`${API_BASE_URL}/model-space/enrollment-keys`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                label: modelSpaceEnrollmentKeyLabel?.value.trim() || "",
                expires_in_seconds: Number(modelSpaceEnrollmentKeyExpiry?.value || 900),
            }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) throw new Error(result.error || "Could not create an enrollment key");
        const key = result.data || {};
        modelSpaceEnrollmentSecretValue = typeof key.enrollment_key === "string" ? key.enrollment_key : "";
        modelSpaceEnrollmentSecret.textContent = modelSpaceEnrollmentSecretValue;
        modelSpaceEnrollmentSecretExpiry.textContent = key.expires_at
            ? "This key expires " + formatHouseUiDateTime(key.expires_at) + " and can be used once."
            : "This key can be used once.";
        modelSpaceEnrollmentSecretPanel.hidden = !modelSpaceEnrollmentSecretValue;
        if (modelSpaceEnrollmentKeyLabel) modelSpaceEnrollmentKeyLabel.value = "";
        await refreshModelSpace();
        modelSpaceStatus.textContent = "Pairing key created. Copy it now; House stores only its hash and will not show it again.";
    } catch (error) {
        modelSpaceStatus.textContent = "Could not create pairing key: " + error.message;
    } finally {
        if (submit) submit.disabled = false;
    }
}

async function setModelSpaceNodeAction(nodeId, action) {
    if (!nodeId || !["enable", "disable", "revoke"].includes(action)) return;
    if (action === "revoke" && !window.confirm("Revoke this worker's credential permanently? It will need a new enrollment key to pair again.")) return;
    try {
        const response = await apiFetch(`${API_BASE_URL}/model-space/nodes/${encodeURIComponent(nodeId)}/${action}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) throw new Error(result.error || "Worker update failed");
        await refreshModelSpace();
        modelSpaceStatus.textContent = action === "revoke" ? "Worker credential revoked." : action === "disable" ? "Worker paused; it will stop at its next heartbeat." : "Worker enabled. Start `house-worker run` on that machine to reconnect.";
    } catch (error) {
        modelSpaceStatus.textContent = "Worker update failed: " + error.message;
    }
}

async function revokeModelSpaceEnrollmentKey(keyId) {
    if (!keyId || !window.confirm("Revoke this unused enrollment key?")) return;
    try {
        const response = await apiFetch(`${API_BASE_URL}/model-space/enrollment-keys/${encodeURIComponent(keyId)}`, {
            method: "DELETE",
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) throw new Error(result.error || "Could not revoke the enrollment key");
        await refreshModelSpace();
        modelSpaceStatus.textContent = "Enrollment key revoked.";
    } catch (error) {
        modelSpaceStatus.textContent = "Enrollment-key revocation failed: " + error.message;
    }
}

async function copyModelSpaceEnrollmentKey() {
    if (!modelSpaceEnrollmentSecretValue) return;
    try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable in this browser context.");
        await navigator.clipboard.writeText(modelSpaceEnrollmentSecretValue);
        modelSpaceStatus.textContent = "Pairing key copied. It will not be shown again after this panel closes.";
    } catch (error) {
        modelSpaceStatus.textContent = error.message + " Select the key text and copy it manually.";
    }
}

async function openModelSpaceManager() {
    if (currentAccessRole !== "owner" || !modelSpaceModal) return;
    modelSpaceModal.classList.remove("hidden");
    await refreshModelSpace();
}

function closeModelSpaceManager() {
    if (modelSpaceModal) modelSpaceModal.classList.add("hidden");
    modelSpaceEnrollmentSecretValue = "";
    if (modelSpaceEnrollmentSecret) modelSpaceEnrollmentSecret.textContent = "";
    if (modelSpaceEnrollmentSecretPanel) modelSpaceEnrollmentSecretPanel.hidden = true;
}

function setTerminalHudControls(settings = {}) {
    for (const [key, control] of Object.entries(terminalHudControls)) {
        if (!control) continue;
        const value = settings[key] ?? terminalHudDefaults[key];
        if (control.type === "checkbox") control.checked = value === true;
        else control.value = String(value);
    }
    updateTerminalHudPreview();
}

function terminalHudPreviewLine(value, width = 66) {
    const text = String(value ?? "").replace(/[\r\n]/g, " ");
    return "│ " + text.slice(0, width).padEnd(width) + " │";
}

function updateTerminalHudPreview() {
    if (!terminalHudPreview) return;
    const get = key => terminalHudControls[key]?.type === "checkbox"
        ? terminalHudControls[key].checked
        : terminalHudControls[key]?.value;
    const layout = get("terminal_hud_layout") || "stacked";
    const split = Number(get("terminal_hud_server_pane_percent") || 60);
    const stats = [
        get("terminal_hud_show_cpu") && "CPU 18%",
        get("terminal_hud_show_memory") && "RAM 42/134 GB",
        get("terminal_hud_show_disk") && "DISK 120/950 GB",
        get("terminal_hud_show_gpu") && "GPU 76%",
        get("terminal_hud_show_vram") && "VRAM 7.2/8 GB",
        get("terminal_hud_show_gpu_temperature") && "GPU TEMP 58°C",
    ].filter(Boolean).join("  │  ") || "Resource metrics hidden";
    const status = [
        get("terminal_hud_show_health") && "HOUSE HEALTHY",
        get("terminal_hud_show_inference") && "INFERENCE READY",
        get("terminal_hud_show_resident") && "RESIDENT Jarvis",
        get("terminal_hud_show_model") && "MODEL qwen3",
        get("terminal_hud_show_runtime") && "RUNTIME house-text",
        get("terminal_hud_show_uptime") && "UP 03:24",
    ].filter(Boolean).join("  │  ") || "Status fields hidden";
    const width = 70;
    const inner = width - 4;
    const line = value => terminalHudPreviewLine(value, inner);
    const border = left => left + "─".repeat(width - 2) + (left === "┌" ? "┐" : left === "└" ? "┘" : "┤");
    const rule = title => "├─ " + title + " " + "─".repeat(Math.max(0, width - title.length - 6)) + "┤";
    let rows;
    if (layout === "side_by_side") {
        const leftWidth = Math.floor((width - 3) * split / 100);
        const rightWidth = width - 3 - leftWidth;
        const dualBorder = "┌" + "─".repeat(leftWidth) + "┬" + "─".repeat(rightWidth) + "┐";
        const dualLine = (left, right) => "│" + String(left).slice(0, leftWidth).padEnd(leftWidth) + "│" +
            String(right).slice(0, rightWidth).padEnd(rightWidth) + "│";
        rows = [
            border("┌"),
            line("THE HOUSE  •  TERMINAL MONITOR  •  SIDE BY SIDE"),
            line(stats),
            border("├"),
            dualBorder,
            dualLine(" HOUSE SERVER LOG", " INFERENCE LOG"),
            dualLine(" 02:14:03 Server initialized", " 02:14:04 Model loaded"),
            dualLine(" 02:14:05 Resident connected", " 02:14:08 Generating..."),
            dualLine("", ""),
            dualBorder.replace("┌", "├").replace("┐", "┤").replace("┬", "┴"),
            line(status),
            border("└"),
        ];
    } else {
        rows = [
            border("┌"),
            line("THE HOUSE  •  TERMINAL MONITOR  •  STACKED"),
            line(stats),
            border("├"),
            rule("HOUSE SERVER LOG  •  " + split + "% SPACE"),
            line("02:14:03 Server initialized"),
            line("02:14:05 Resident connected"),
            line("02:14:07 Tool approved"),
            line(""),
            border("├"),
            rule("INFERENCE LOG  •  " + (100 - split) + "% SPACE"),
            line("02:14:04 Model loaded"),
            line("02:14:08 Generating..."),
            line(""),
            border("├"),
            line(status),
            border("└"),
        ];
    }
    terminalHudPreview.textContent = rows.join("\n");
    if (terminalHudServerPaneOutput) terminalHudServerPaneOutput.textContent = split + "%";
}

async function openTerminalConfigurator() {
    const response = await apiFetch(`${API_BASE_URL}/settings`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not load terminal HUD settings");
    setTerminalHudControls(result.data || {});
    terminalHudStatus.textContent = "Settings are stored in the private server settings file. The HUD only activates when House has an interactive terminal; headless launches keep normal logs.";
    terminalHudModal.classList.remove("hidden");
}

async function saveTerminalHudSettings() {
    const payload = {};
    for (const [key, control] of Object.entries(terminalHudControls)) {
        if (!control) continue;
        if (control.type === "checkbox") payload[key] = control.checked;
        else if (control.type === "number" || control.type === "range" || key === "terminal_hud_refresh_ms") payload[key] = Number(control.value);
        else payload[key] = control.value;
    }
    if (!Number.isInteger(payload.terminal_hud_server_pane_percent) ||
        payload.terminal_hud_server_pane_percent < 30 || payload.terminal_hud_server_pane_percent > 70) {
        throw new Error("The server pane share must be between 30% and 70%.");
    }
    if (!Number.isInteger(payload.terminal_hud_scrollback_lines) ||
        payload.terminal_hud_scrollback_lines < 50 || payload.terminal_hud_scrollback_lines > 5000) {
        throw new Error("Scrollback must be between 50 and 5,000 lines per pane.");
    }
    const response = await apiFetch(`${API_BASE_URL}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not save terminal HUD settings");
    setTerminalHudControls(result.data || payload);
    terminalHudStatus.textContent = payload.terminal_hud_enabled
        ? "Configuration saved. The HUD is now active when this server is attached to an interactive terminal; otherwise it will start on the next interactive launch."
        : "Configuration saved. The HUD is disabled; ordinary server and inference logs are shown.";
}

function resetTerminalHudControls() {
    setTerminalHudControls(terminalHudDefaults);
    terminalHudStatus.textContent = "Defaults loaded in the form. Save configuration to persist them.";
}

for (const control of Object.values(terminalHudControls)) {
    control?.addEventListener("input", updateTerminalHudPreview);
    control?.addEventListener("change", updateTerminalHudPreview);
}

const capabilityDisplayNames = {
    house_resident_collaboration: "Resident-to-resident collaboration",
    house_doctor: "Doctor (confidential role)",
    house_steward: "Steward (operational role)",
    house_librarian: "Librarian (catalogue curation)",
    house_developer: "Developer (allowlisted source maintenance)",
    house_library_reader: "Reading Room access",
};
const capabilityDescriptions = {
    house_resident_collaboration: "Allows this resident to send and receive bounded delegation requests with other residents who have also been granted this capability. Each resident keeps their own identity, model, memory, tools, and workspace; recipients decide whether to accept.",
    house_datetime: "Read the current House date and time.",
    house_system_info: "Read basic House system information.",
    house_system_resources: "Read CPU, memory, House data-directory disk space, and supported GPU metrics. Requires approval each time.",
    house_model_inventory: "Read installed and loaded models from the local Ollama service. Requires approval each time.",
    house_process_snapshot: "Read process names/resource use and listening ports without command lines. Requires approval each time.",
    house_list_goals: "View goals belonging to this resident.",
    house_create_goal: "Create goals for this resident.",
    house_list_tasks: "View tasks belonging to this resident.",
    house_create_task: "Create tasks for this resident.",
    house_update_task: "Update this resident's tasks.",
    house_list_checkpoints: "View this resident's saved work checkpoints.",
    house_create_checkpoint: "Save a durable work checkpoint.",
    house_update_checkpoint: "Update this resident's saved work checkpoint.",
    house_manage_interrupted_work: "Review interrupted checkpoints and continue from a fresh bounded work item when House can prove it is safe. Uncertain provider or side-effect outcomes still require owner review.",
    house_doctor: "Appoint this resident as a confidential House Doctor. The Doctor can inspect other residents' operational health and queues only from the Doctor's private House work context, never from patient Social conversations or shared rooms. The Doctor cannot read private conversations, messages, memories, prompts, workspaces, goals, or tasks. One-use owner approval is required for any reconciliation. The role does not grant legal privilege or authority to unpause residents.",
    house_steward: "Allows the active holder of a House Steward role to review filtered House operational issues, acknowledge bounded review batches, record evidence-linked decisions, and request only House's narrowly allowlisted maintenance follow-through. The appointment and this explicit capability grant are both required. This is not general system-administration access and does not expose residents' private records.",
    house_librarian: "Allows an appointed House Librarian to curate the Library catalogue and improve discovery. It does not grant Reading Room access, permission to change original source files, access to private reading progress or bookmarks, or access to resident-private records. The Reading Room permission is separate.",
    house_library_reader: "Enables this resident's Reading Room permission. A House user must also have a separate owner-granted access grant for this resident under People & Memory → Manage Users. This does not grant catalogue-curation powers or access to another resident's reading progress or bookmarks.",
    house_developer: "Allows this resident to inspect owner-allowlisted source repositories, create resident-scoped branches, submit bounded changes, open pull requests, and inspect CI results. Requires the owner-configured private GitHub token and repository allowlist. It does not grant shell access, direct default-branch writes, GitHub Actions/workflow changes, token visibility, or PR merge authority. The owner must review and merge every pull request.",
    house_propose_tool: "Submit a tool proposal for owner review. This does not install or execute code.",
    house_list_capabilities: "Inspect the current House capability inventory and your enabled permissions. This does not prove a capability has successfully executed."
};

const capabilityList = document.getElementById("residentCapabilityList");
const capabilityStatus = document.getElementById("residentCapabilityStatus");

async function loadResidentCapabilities(residentId) {
    capabilityList.replaceChildren();
    capabilityStatus.textContent = "Loading registered House capabilities…";
    const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/capabilities`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not load House capabilities");
    capabilityList.replaceChildren();
    for (const capability of result.data || []) {
        const row = document.createElement("div");
        row.className = "capability-row";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.id = `resident-capability-${capability.capability}`;
        checkbox.checked = capability.enabled === true;
        checkbox.dataset.capability = capability.capability;
        const label = document.createElement("label");
        label.htmlFor = checkbox.id;
        const name = document.createElement("span");
        name.className = "capability-name";
        name.textContent = capabilityDisplayNames[capability.capability] ||
            capability.capability.replace(/^house_/, "").replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
        const description = document.createElement("span");
        description.className = "capability-description";
        description.textContent = capabilityDescriptions[capability.capability] || "House-provided resident capability.";
        label.append(name, description);
        row.append(checkbox, label);
        capabilityList.appendChild(row);
        checkbox.addEventListener("change", () => updateResidentCapability(residentId, checkbox));
    }
    capabilityStatus.textContent = result.data?.length ? "These capabilities are registered for resident sessions. Enabling Doctor appoints this resident to the confidential House Doctor role; the appointment can be revoked here. Enabled permissions are checked again at execution time." : "No House resident capabilities are registered.";
}

async function updateResidentCapability(residentId, checkbox) {
    const previous = !checkbox.checked;
    checkbox.disabled = true;
    capabilityStatus.textContent = `Saving ${checkbox.dataset.capability.replaceAll("_", " ")}…`;
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/capabilities/${encodeURIComponent(checkbox.dataset.capability)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: checkbox.checked })
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not update tool permission");
        const capability = checkbox.dataset.capability;
        if (capability === "house_doctor" && checkbox.checked) {
            if (result.data?.doctor_page_error) {
                capabilityStatus.textContent = `Doctor appointed, but House could not backfill open Doctor incidents: ${result.data.doctor_page_error}`;
            } else if (result.data?.doctor_pages_queued > 0) {
                capabilityStatus.textContent = `Doctor appointed. House queued ${result.data.doctor_pages_queued} private review(s) for open system safety-hold incidents.`;
            } else {
                capabilityStatus.textContent = "Doctor appointed. No open system safety-hold incidents need review."; 
            }
        } else {
            capabilityStatus.textContent = `${capability.replaceAll("_", " ")} ${checkbox.checked ? "enabled" : "revoked"}.`;
        }
    } catch (error) {
        checkbox.checked = previous;
        capabilityStatus.textContent = `Permission change failed: ${error.message}`;
    } finally {
        checkbox.disabled = false;
    }
}

async function loadToolProposals() {
    toolProposalsList.replaceChildren();
    toolProposalsStatus.textContent = "Loading resident proposals…";
    const response = await apiFetch("/api/tools/proposals", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not load tool proposals");
    const proposals = Array.isArray(result.proposals) ? result.proposals : [];
    if (!proposals.length) {
        toolProposalsList.textContent = "No resident tool proposals have been submitted.";
        toolProposalsStatus.textContent = "";
        return;
    }

    // Newest first for review; the registry retains the complete durable history.
    for (const proposal of [...proposals].reverse()) {
        const card = document.createElement("section");
        card.className = "capability-row";
        card.style.display = "block";

        const heading = document.createElement("div");
        heading.style.cssText = "display:flex;justify-content:space-between;gap:12px;align-items:center";
        const title = document.createElement("strong");
        title.textContent = proposal.name || "Unnamed proposal";
        const status = document.createElement("span");
        status.textContent = (proposal.status || "unknown").toUpperCase();
        status.style.cssText = "font-size:0.75rem;color:" + (proposal.status === "pending" ? "#e6c36a" : "#9ab7d4");
        heading.append(title, status);

        const metadata = document.createElement("p");
        metadata.className = "capability-description";
        const proposer = residents.find(item => item.id === proposal.proposedByResidentId)?.name || "Unknown resident";
        metadata.textContent = `Proposed by ${proposer} · ${proposal.createdAt ? formatHouseUiDateTime(proposal.createdAt) : "date unavailable"}`;

        const description = document.createElement("p");
        description.style.cssText = "margin-top:10px;line-height:1.45";
        description.textContent = proposal.description || "No description supplied.";

        const rationale = document.createElement("p");
        rationale.className = "capability-description";
        rationale.textContent = `Rationale: ${proposal.rationale || "Not supplied"}`;

        const schema = document.createElement("pre");
        schema.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;background:#171717;padding:10px;border-radius:5px;margin-top:10px;color:#aaa;font-size:0.75rem";
        schema.textContent = JSON.stringify(proposal.parameters || { type: "object", properties: {} }, null, 2);

        card.append(heading, metadata, description, rationale, schema);

        if (proposal.reviewNote) {
            const note = document.createElement("p");
            note.className = "capability-description";
            note.textContent = `Owner review note: ${proposal.reviewNote}`;
            card.appendChild(note);
        }
        if (proposal.reviewedAt) {
            const reviewed = document.createElement("p");
            reviewed.className = "capability-description";
            reviewed.textContent = `Reviewed ${formatHouseUiDateTime(proposal.reviewedAt)} by ${proposal.reviewedByOwnerId || "unknown owner"}`;
            card.appendChild(reviewed);
        }

        if (proposal.status === "pending") {
            const noteInput = document.createElement("textarea");
            noteInput.className = "form-input";
            noteInput.rows = 2;
            noteInput.maxLength = 4000;
            noteInput.placeholder = "Optional review note";
            noteInput.style.marginTop = "12px";

            const actions = document.createElement("div");
            actions.className = "form-actions";
            actions.style.marginTop = "10px";
            const reject = document.createElement("button");
            reject.className = "btn btn-secondary";
            reject.textContent = "Reject";
            const approve = document.createElement("button");
            approve.className = "btn btn-primary";
            approve.textContent = "Approve for implementation review";
            const decide = async (decision) => {
                approve.disabled = true;
                reject.disabled = true;
                try {
                    const reviewResponse = await apiFetch(`/api/tools/proposals/${encodeURIComponent(proposal.id)}/review`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ decision, reviewNote: noteInput.value.trim() || null })
                    });
                    const reviewResult = await reviewResponse.json();
                    if (!reviewResponse.ok || !reviewResult.proposal) {
                        throw new Error(reviewResult.error || "Could not record proposal decision");
                    }
                    toolProposalsStatus.textContent = `Proposal ${decision}. No code was installed or enabled.`;
                    await loadToolProposals();
                } catch (error) {
                    approve.disabled = false;
                    reject.disabled = false;
                    toolProposalsStatus.textContent = error.message;
                }
            };
            reject.addEventListener("click", () => decide("rejected"));
            approve.addEventListener("click", () => decide("approved"));
            actions.append(reject, approve);
            card.append(noteInput, actions);
        }
        toolProposalsList.appendChild(card);
    }
    toolProposalsStatus.textContent = `${proposals.length} proposal(s). Decisions are recorded as metadata only.`;
}

async function openToolProposals() {
    toolProposalsModal.classList.remove("hidden");
    try {
        await loadToolProposals();
    } catch (error) {
        toolProposalsList.textContent = "Could not load proposals.";
        toolProposalsStatus.textContent = error.message;
    }
}

function residentEditorProfileValues() {
    return {
        name: editNameInput.value.trim(),
        prompt: editPromptInput.value,
        model: editModelSelect.value,
    };
}

function hasUnsavedResidentProfileChanges() {
    if (!residentEditorOriginal) return false;
    const current = residentEditorProfileValues();
    return current.name !== residentEditorOriginal.name ||
        current.prompt !== residentEditorOriginal.prompt ||
        current.model !== residentEditorOriginal.model;
}

function restoreResidentManagerAfterEditor() {
    editingResidentId = null;
    if (!residentManagerReturnPending) return;
    residentManagerReturnPending = false;
    renderResidentManager();
    residentManagerModal.classList.remove("hidden");
}

function closeResidentEditor() {
    if (hasUnsavedResidentProfileChanges() &&
        !window.confirm("Discard unsaved resident profile changes?")) {
        return false;
    }
    editModal.classList.add("hidden");
    restoreResidentManagerAfterEditor();
    return true;
}

async function openResidentEditor(residentId = selectedResidentId) {
    const resident = residents.find(item => item.id === residentId);
    if (!resident) return;
    editingResidentId = resident.id;
    document.getElementById("editResidentTitle").textContent = "Edit " + (resident.name || "Resident");

    await loadModels();
    editNameInput.value = resident.name || "";
    editPromptInput.value = resident.system_prompt || "";
    const model = resident.state?.configuration?.model || "ollama/qwen3:0.6b";
    if (![...editModelSelect.options].some(option => option.value === model)) {
        const option = document.createElement("option");
        option.value = model;
        option.textContent = model;
        editModelSelect.appendChild(option);
    }
    editModelSelect.value = model;
    residentEditorOriginal = residentEditorProfileValues();

    editAutonomyCheckbox.disabled = true;
    editAutonomyCheckbox.checked = false;
    for (const input of [editAutonomyTimeoutInput, editAutonomyExtendedTimeoutInput, editAutonomyHardTimeoutInput]) {
        if (input) input.disabled = true;
    }
    if (editAutonomyTimeoutInput) editAutonomyTimeoutInput.value = "30";
    if (editAutonomyExtendedTimeoutInput) editAutonomyExtendedTimeoutInput.value = "60";
    if (editAutonomyHardTimeoutInput) editAutonomyHardTimeoutInput.value = "120";
    if (editAutonomyTimeoutStatus) editAutonomyTimeoutStatus.textContent = "Loading autonomy time limits…";
    editAutonomyStatus.textContent = "Loading autonomy settings…";
    editModal.classList.remove("hidden");
    editResidentBody.scrollTop = 0;
    const editorContent = editModal.querySelector(".resident-editor-content");
    if (editorContent) editorContent.scrollTop = 0;
    requestAnimationFrame(() => { editResidentBody.scrollTop = 0; });

    try {
        const autonomyResponse = await apiFetch(
            API_BASE_URL + "/residents/" + encodeURIComponent(resident.id) + "/autonomy",
            { cache: "no-store" },
        );
        const autonomyResult = await autonomyResponse.json();
        if (!autonomyResponse.ok || !autonomyResult.success) {
            throw new Error(autonomyResult.error || "Could not load autonomy settings");
        }
        resident.autonomy = autonomyResult.data;
        editAutonomyCheckbox.checked = autonomyResult.data?.enabled === true;
        const autonomySoftMinutes = Math.max(1, Math.round((autonomyResult.data?.timeout_ms ?? 1800000) / 60000));
        const autonomyExtendedMinutes = Math.max(autonomySoftMinutes, Math.round((autonomyResult.data?.extended_timeout_ms ?? 3600000) / 60000));
        const autonomyHardMinutes = Math.max(autonomyExtendedMinutes, Math.round((autonomyResult.data?.hard_timeout_ms ?? 7200000) / 60000));
        if (editAutonomyTimeoutInput) {
            editAutonomyTimeoutInput.value = String(autonomySoftMinutes);
            editAutonomyTimeoutInput.disabled = false;
        }
        if (editAutonomyExtendedTimeoutInput) {
            editAutonomyExtendedTimeoutInput.value = String(autonomyExtendedMinutes);
            editAutonomyExtendedTimeoutInput.disabled = false;
        }
        if (editAutonomyHardTimeoutInput) {
            editAutonomyHardTimeoutInput.value = String(autonomyHardMinutes);
            editAutonomyHardTimeoutInput.disabled = false;
        }
        if (editAutonomyTimeoutStatus) {
            editAutonomyTimeoutStatus.textContent = "Check-ins at " + autonomySoftMinutes +
                " and " + autonomyExtendedMinutes + " minutes; House enforces a hard ceiling at " +
                autonomyHardMinutes + " minutes.";
        }
        editAutonomyStatus.textContent =
            "Changes save immediately. Disabling pauses future scheduled autonomy cycles; it does not erase history or memories.";
    } catch (error) {
        editAutonomyStatus.textContent = "Autonomy settings unavailable: " + error.message;
    } finally {
        editAutonomyCheckbox.disabled = false;
    }

    try {
        await loadResidentCapabilities(resident.id);
    } catch (error) {
        capabilityList.textContent = "House capability loading failed.";
        capabilityStatus.textContent = error.message;
    }
}

function managerDetail(label, value) {
    const detail = document.createElement("div");
    detail.className = "resident-manager-detail";
    const heading = document.createElement("span");
    heading.className = "resident-manager-detail-label";
    heading.textContent = label;
    const content = document.createElement("span");
    content.className = "resident-manager-detail-value";
    content.textContent = value;
    detail.append(heading, content);
    return detail;
}

const residentExportChoiceRows = new Map();
let residentExportEmptyState = null;

function renderResidentExportSelection() {
    if (!residentExportSelectionList) return;
    const availableIds = new Set(residents.map(resident => resident.id));
    for (const selectedId of [...residentExportSelectedIds]) {
        if (!availableIds.has(selectedId)) residentExportSelectedIds.delete(selectedId);
    }

    const ordered = [...residents].sort((left, right) =>
        String(left.name || "").localeCompare(String(right.name || "")),
    );
    const wanted = new Set();
    if (!ordered.length) {
        if (!residentExportEmptyState) {
            residentExportEmptyState = document.createElement("p");
            residentExportEmptyState.className = "resident-editor-section-description";
            residentExportEmptyState.textContent = "There are no residents to export yet.";
        }
        for (const [id, row] of residentExportChoiceRows) {
            row.remove();
            residentExportChoiceRows.delete(id);
        }
        if (residentExportSelectionList.firstElementChild !== residentExportEmptyState) {
            residentExportSelectionList.replaceChildren(residentExportEmptyState);
        }
    } else {
        residentExportEmptyState?.remove();
        ordered.forEach((resident, index) => {
            wanted.add(resident.id);
            let entry = residentExportChoiceRows.get(resident.id);
            if (!entry) {
                const label = document.createElement("label");
                label.className = "resident-export-choice";
                const checkbox = document.createElement("input");
                checkbox.type = "checkbox";
                checkbox.setAttribute("aria-label", "Include " + (resident.name || resident.id) + " in portable export");
                checkbox.addEventListener("change", () => {
                    if (checkbox.checked) residentExportSelectedIds.add(resident.id);
                    else residentExportSelectedIds.delete(resident.id);
                    renderResidentExportSelection();
                });
                const copy = document.createElement("span");
                copy.className = "resident-export-choice-copy";
                const name = document.createElement("strong");
                const meta = document.createElement("span");
                copy.append(name, meta);
                label.append(checkbox, copy);
                entry = { label, checkbox, name, meta };
                residentExportChoiceRows.set(resident.id, entry);
            }
            entry.checkbox.checked = residentExportSelectedIds.has(resident.id);
            entry.checkbox.disabled = residentExportBusy;
            entry.checkbox.setAttribute("aria-label", "Include " + (resident.name || resident.id) + " in portable export");
            setHouseUiText(entry.name, resident.name || "Unnamed resident");
            setHouseUiText(entry.meta, resident.id + " · " + (resident.status || "unknown status"));
            const current = residentExportSelectionList.children[index] || null;
            if (current !== entry.label) residentExportSelectionList.insertBefore(entry.label, current);
        });
        for (const [id, entry] of residentExportChoiceRows) {
            if (wanted.has(id)) continue;
            entry.label.remove();
            residentExportChoiceRows.delete(id);
        }
    }

    if (residentExportButton) {
        residentExportButton.disabled = residentExportBusy || residentExportSelectedIds.size === 0;
        setHouseUiText(residentExportButton, residentExportBusy
            ? "Preparing package…"
            : "Export selected (" + residentExportSelectedIds.size + ")");
    }
    if (residentExportSelectAllBtn) residentExportSelectAllBtn.disabled = residentExportBusy || ordered.length === 0;
    if (residentExportSelectNoneBtn) residentExportSelectNoneBtn.disabled = residentExportBusy || residentExportSelectedIds.size === 0;
}

async function exportSelectedResidents() {
    if (residentExportBusy || residentExportSelectedIds.size === 0) return;
    const selectedIds = [...residentExportSelectedIds];
    residentExportBusy = true;
    if (residentExportStatus) residentExportStatus.textContent =
        "Creating a read-only portable package for " + selectedIds.length + " resident(s)…";
    renderResidentExportSelection();
    try {
        const response = await apiFetch(API_BASE_URL + "/resident-export/package", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ resident_ids: selectedIds }),
        });
        if (!response.ok) {
            const failure = await response.json().catch(() => ({}));
            throw new Error(failure.error || "Resident export failed (" + response.status + ")");
        }
        const blob = await response.blob();
        if (!blob.size) throw new Error("House returned an empty resident package.");
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = objectUrl;
        link.download = "house-residents-export.house.zip";
        link.hidden = true;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
        const digest = response.headers.get("X-House-Package-SHA256");
        if (residentExportStatus) residentExportStatus.textContent =
            "Exported " + selectedIds.length + " resident(s) to house-residents-export.house.zip" +
            (digest ? " · SHA-256 " + digest : "") + ".";
    } catch (error) {
        if (residentExportStatus) residentExportStatus.textContent = "Portable export failed: " + error.message;
    } finally {
        residentExportBusy = false;
        renderResidentExportSelection();
    }
}

let residentManagerRenderSignature = null;
function renderResidentManager() {
    if (!residentManagerList) return;
    const query = (residentManagerSearch?.value || "").trim().toLocaleLowerCase();
    const signature = JSON.stringify({ query, residents });
    if (signature === residentManagerRenderSignature) return;
    residentManagerRenderSignature = signature;
    const ordered = [...residents].sort((left, right) =>
        String(left.name || "").localeCompare(String(right.name || "")),
    );
    const filtered = ordered.filter(resident =>
        !query || [resident.name, resident.id, resident.system_prompt]
            .some(value => String(value || "").toLocaleLowerCase().includes(query)),
    );
    residentManagerList.replaceChildren();

    if (!filtered.length) {
        const empty = document.createElement("p");
        empty.className = "resident-editor-section-description";
        empty.textContent = residents.length
            ? "No residents match this search."
            : "No residents have been created yet.";
        residentManagerList.appendChild(empty);
        if (residentManagerStatus) residentManagerStatus.textContent = "0 residents shown";
        return;
    }

    for (const resident of filtered) {
        const card = document.createElement("section");
        card.className = "resident-manager-card";
        const header = document.createElement("div");
        header.className = "resident-manager-card-header";
        const heading = document.createElement("div");
        heading.className = "resident-manager-card-title";
        heading.textContent = resident.name || "Unnamed resident";
        const meta = document.createElement("div");
        meta.className = "resident-manager-card-meta";
        meta.textContent = resident.id;
        const headingGroup = document.createElement("div");
        headingGroup.append(heading, meta);
        const lifecycle = resident.status === "active"
            ? "Active"
            : resident.status === "deactivated" ? "Deactivated" : (resident.status || "Unknown");
        const autonomyEnabled = resident.autonomy?.enabled === true;
        const model = resident.state?.configuration?.model || "Default / not recorded";
        const softTimeoutMinutes = Math.max(1, Math.round((resident.autonomy?.timeout_ms ?? 1800000) / 60000));
        const extendedTimeoutMinutes = Math.max(softTimeoutMinutes, Math.round((resident.autonomy?.extended_timeout_ms ?? 3600000) / 60000));
        const hardTimeoutMinutes = Math.max(extendedTimeoutMinutes, Math.round((resident.autonomy?.hard_timeout_ms ?? 7200000) / 60000));
        const visible = resident.sidebar_visible !== false;
        const details = document.createElement("div");
        details.className = "resident-manager-details";
        details.append(
            managerDetail("Participation", lifecycle),
            managerDetail("Assigned model", model),
            managerDetail("Scheduled autonomy", autonomyEnabled ? "Enabled" : "Disabled"),
            managerDetail("Autonomy time limits", softTimeoutMinutes + "m / " + extendedTimeoutMinutes + "m / " + hardTimeoutMinutes + "m"),
        );
        header.appendChild(headingGroup);
        card.append(header, details);

        const enabledCapabilities = Array.isArray(resident.enabled_capabilities)
            ? resident.enabled_capabilities : [];
        const permissions = document.createElement("div");
        permissions.className = "resident-manager-prompt";
        const permissionsHeading = document.createElement("strong");
        permissionsHeading.textContent = "Enabled House permissions";
        const permissionsList = document.createElement("div");
        permissionsList.style.marginTop = "5px";
        permissionsList.textContent = enabledCapabilities.length
            ? enabledCapabilities.map(capability =>
                capabilityDisplayNames[capability] ||
                capability.replace(/^house_/, "").replaceAll("_", " ").replace(/^./, c => c.toUpperCase()),
            ).join(" · ")
            : "No House capabilities are currently enabled.";
        permissions.append(permissionsHeading, permissionsList);
        card.appendChild(permissions);

        if (resident.system_prompt) {
            const prompt = document.createElement("p");
            prompt.className = "resident-manager-prompt";
            prompt.textContent = resident.system_prompt.length > 500
                ? resident.system_prompt.slice(0, 500) + "…"
                : resident.system_prompt;
            prompt.title = resident.system_prompt;
            card.appendChild(prompt);
        }

        const actions = document.createElement("div");
        actions.className = "resident-manager-actions";
        const visibilityGroup = document.createElement("div");
        const visibleLabel = document.createElement("label");
        visibleLabel.className = "resident-manager-visible";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = visible;
        checkbox.setAttribute("aria-label", "Show " + (resident.name || "resident") + " in the owner sidebar");
        const labelText = document.createElement("span");
        labelText.textContent = "Visible";
        visibleLabel.append(checkbox, labelText);
        const note = document.createElement("span");
        note.className = "resident-manager-visible-note";
        note.textContent = "Show this resident in the left sidebar. Does not change participation or access.";
        visibilityGroup.append(visibleLabel, note);

        const editButton = document.createElement("button");
        editButton.type = "button";
        editButton.className = "btn btn-secondary";
        editButton.textContent = "Edit profile, autonomy & permissions";
        checkbox.addEventListener("change", () => {
            void updateResidentSidebarVisibility(resident, checkbox);
        });
        editButton.addEventListener("click", () => {
            residentManagerModal.classList.add("hidden");
            residentManagerReturnPending = true;
            openResidentEditor(resident.id).catch(error => {
                residentManagerReturnPending = false;
                residentManagerModal.classList.remove("hidden");
                residentManagerStatus.textContent = "Resident editor could not open: " + error.message;
            });
        });
        if (resident.status === "deactivated") {
            const activateButton = document.createElement("button");
            activateButton.type = "button";
            activateButton.className = "btn btn-primary";
            activateButton.textContent = "Activate resident";
            activateButton.addEventListener("click", () => {
                void activateResidentFromManager(resident, activateButton);
            });
            actions.append(visibilityGroup, activateButton, editButton);
        } else {
            actions.append(visibilityGroup, editButton);
        }
        card.appendChild(actions);
        residentManagerList.appendChild(card);
    }
    if (residentManagerStatus) {
        residentManagerStatus.textContent = filtered.length === residents.length
            ? residents.length + " resident(s)"
            : filtered.length + " of " + residents.length + " resident(s)";
    }
}



async function activateResidentFromManager(resident, button) {
    if (!resident || resident.status !== "deactivated" || button.disabled) return;

    const residentName = resident.name || "Resident";
    const confirmation = [
        "Activate " + residentName + "?",
        "",
        "This restores the resident's participation in House without creating a new identity.",
        "Their existing identity and history remain intact. Their runtime will resume lazily on the next turn.",
        "Scheduled autonomy and House permissions will not be changed.",
    ].join("\n");
    if (!window.confirm(confirmation)) return;

    const originalLabel = button.textContent;
    button.disabled = true;
    button.textContent = "Activating…";
    if (residentManagerStatus) residentManagerStatus.textContent = "Activating " + residentName + "…";

    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(resident.id)}/activate`,
            { method: "POST" },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true || !result.data ||
            (result.data.status && result.data.status !== "active")) {
            throw new Error(result.error || "House did not confirm resident activation.");
        }

        resident.status = result.data.status || "active";
        resident.status_reason = result.data.status_reason ?? null;
        resident.status_updated_at = result.data.status_updated_at ?? null;
        renderResidentList();
        renderResidentManager();
        if (residentManagerStatus) {
            residentManagerStatus.textContent =
                residentName + " is active and can receive turns. Their runtime will start on their next turn.";
        }
    } catch (error) {
        button.disabled = false;
        button.textContent = originalLabel;
        if (residentManagerStatus) {
            residentManagerStatus.textContent = "Activation failed for " + residentName + ": " + error.message;
        }
    }
}

function residentImportChoiceFor(resident) {
    const existing = residentImportChoices.get(resident.id);
    if (existing) return existing;
    const exactId = resident.conflicts?.exact_id_match;
    const sameName = resident.conflicts?.same_name_matches || [];
    const action = exactId ? "skip" : sameName.length ? "import_alongside" : "import";
    const defaultName = (sameName.length || exactId)
        ? String(resident.name || "Resident") + " (Imported)"
        : String(resident.name || "Resident");
    const choice = { action, name: defaultName };
    residentImportChoices.set(resident.id, choice);
    return choice;
}

function encodeResidentImportPlan(plan) {
    const bytes = new TextEncoder().encode(JSON.stringify(plan));
    if (bytes.byteLength > 8 * 1024) {
        throw new Error("The selected import plan is too large. Reduce the selected residents or relationship mappings.");
    }
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function commitResidentImport() {
    const file = residentImportSourceFile;
    const data = residentImportPreviewData;
    if (!file || !data || residentImportBusy) return;
    if (data.import_compatibility?.supported !== true) {
        if (residentImportStatus) residentImportStatus.textContent =
            "Import is unavailable because this source schema has no supported compatibility adapter.";
        return;
    }
    const selected = [...residentImportSelectedIds];
    const selectedResidents = selected.map(sourceId => {
        const resident = data.residents.find(item => item.id === sourceId);
        if (!resident) throw new Error("A selected source resident is no longer present in the preview.");
        const choice = residentImportChoiceFor(resident);
        return {
            source_resident_id: sourceId,
            action: choice.action,
            name: choice.name,
        };
    });
    if (!selectedResidents.some(item => item.action !== "skip")) {
        if (residentImportStatus) residentImportStatus.textContent = "Choose at least one resident to import; skipped residents do not create records.";
        return;
    }
    const selectedIds = new Set(selected);
    const residentMappings = Object.fromEntries(
        [...residentImportMappings.entries()]
            .filter(([sourceId, value]) => !selectedIds.has(sourceId) &&
                typeof value === "string" && value.startsWith("destination:"))
            .map(([sourceId, value]) => [sourceId, value.slice("destination:".length)]),
    );
    const plan = { selected_residents: selectedResidents, resident_mappings: residentMappings };
    let encodedPlan;
    try {
        encodedPlan = encodeResidentImportPlan(plan);
    } catch (error) {
        if (residentImportStatus) residentImportStatus.textContent = error.message;
        return;
    }
    const importingNames = selectedResidents
        .filter(item => item.action !== "skip")
        .map(item => data.residents.find(resident => resident.id === item.source_resident_id)?.name || item.name);
    const confirmation = [
        "Import " + importingNames.length + " resident(s) from " + (data.source_file_name || file.name) + "?",
        "",
        "The selected batch is all-or-nothing. Imported residents will be deactivated and require owner review.",
        "No House users, permissions, capability grants, autonomy, runtime associations, or social consent will transfer.",
    ].join("\n");
    if (!window.confirm(confirmation)) return;

    residentImportBusy = true;
    if (residentImportChooseFileBtn) residentImportChooseFileBtn.disabled = true;
    if (residentImportStatus) residentImportStatus.textContent =
        "Importing " + importingNames.length + " resident(s). The destination transaction will commit as one batch…";
    renderResidentImportPreview();
    let committed = null;
    let failure = null;
    try {
        const portablePackage = isPortableResidentPackageFile(file);
        const response = await apiFetch(API_BASE_URL + (portablePackage
            ? "/resident-import/package/import" : "/resident-import/import"), {
            method: "POST",
            headers: {
                "Content-Type": portablePackage ? "application/zip" : "application/octet-stream",
                "X-House-Upload-Name": file.name,
                "X-House-Import-Plan": encodedPlan,
            },
            body: file,
        });
        const result = await response.json();
        if (!response.ok || result.success !== true || !result.data) {
            throw new Error(result.error || "Resident import failed (" + response.status + ")");
        }
        committed = result.data;
    } catch (error) {
        failure = error;
    } finally {
        residentImportBusy = false;
        if (residentImportChooseFileBtn) residentImportChooseFileBtn.disabled = false;
    }

    if (failure) {
        if (residentImportStatus) residentImportStatus.textContent = "Import failed; no batch changes were committed: " + failure.message;
        renderResidentImportPreview();
        return;
    }

    try {
        await fetchResidents({ quiet: true });
        renderResidentManager();
        renderResidentExportSelection();
    } catch (error) {
        console.warn("Residents were imported, but the resident list could not be refreshed:", error);
    }
    const importedCount = committed.imported?.length || 0;
    const repeatedCount = committed.already_imported?.length || 0;
    const skippedCount = committed.skipped?.length || 0;
    clearResidentImportPreview();
    if (residentImportStatus) {
        residentImportStatus.textContent =
            "Import batch " + committed.batch_id + " committed: " + importedCount + " imported (deactivated), " +
            repeatedCount + " already imported, " + skippedCount + " skipped.";
    }
}

function renderResidentImportPreview() {
    if (!residentImportPreview) return;
    residentImportPreview.replaceChildren();
    residentImportPreview.hidden = !residentImportPreviewData;
    if (!residentImportPreviewData) {
        if (residentImportClearBtn) residentImportClearBtn.hidden = true;
        return;
    }
    if (residentImportClearBtn) residentImportClearBtn.hidden = false;

    const data = residentImportPreviewData;
    const summary = document.createElement("div");
    summary.className = "resident-import-summary";
    const summaryItems = [
        String(data.source_file_name || "Selected database"),
        "House schema: " + String(data.schema?.source_version || "unknown") + " (" + String(data.schema?.compatibility || "unknown") + ")",
        String(data.resident_count) + " resident(s) found",
        "Import adapter: " + (data.import_compatibility?.supported === true ? "supported" : "not supported"),
        data.schema?.integrity?.ok ? "SQLite integrity check passed" : "SQLite integrity needs review",
    ];
    for (const value of summaryItems) {
        const item = document.createElement("span");
        item.textContent = value;
        summary.appendChild(item);
    }
    residentImportPreview.appendChild(summary);

    if (Array.isArray(data.warnings) && data.warnings.length) {
        const warnings = document.createElement("ul");
        warnings.className = "resident-import-warning-list";
        for (const warning of data.warnings) {
            const item = document.createElement("li");
            item.textContent = warning;
            warnings.appendChild(item);
        }
        residentImportPreview.appendChild(warnings);
    }

    const selectionBar = document.createElement("div");
    selectionBar.className = "resident-import-selection-actions";
    const selectedCount = document.createElement("span");
    selectedCount.className = "resident-import-resident-meta";
    selectedCount.textContent = residentImportSelectedIds.size + " of " + data.residents.length + " resident(s) selected";
    const selectAll = document.createElement("button");
    selectAll.type = "button";
    selectAll.className = "btn btn-secondary";
    selectAll.textContent = "Select all";
    selectAll.addEventListener("click", () => {
        for (const resident of data.residents) residentImportSelectedIds.add(resident.id);
        renderResidentImportPreview();
    });
    const selectNone = document.createElement("button");
    selectNone.type = "button";
    selectNone.className = "btn btn-secondary";
    selectNone.textContent = "Select none";
    selectNone.addEventListener("click", () => {
        residentImportSelectedIds.clear();
        renderResidentImportPreview();
    });
    selectionBar.append(selectedCount, selectAll, selectNone);
    residentImportPreview.appendChild(selectionBar);

    const relationshipByResident = new Map(
        (data.relationship_preview || []).map(item => [item.resident_id, item]),
    );
    const residentsInSource = new Map(data.residents.map(resident => [resident.id, resident]));
    const list = document.createElement("div");
    list.className = "resident-import-residents";

    for (const resident of data.residents) {
        const card = document.createElement("div");
        card.className = "resident-import-resident";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = residentImportSelectedIds.has(resident.id);
        checkbox.setAttribute("aria-label", "Select " + resident.name + " for import");
        checkbox.addEventListener("change", () => {
            if (checkbox.checked) residentImportSelectedIds.add(resident.id);
            else residentImportSelectedIds.delete(resident.id);
            renderResidentImportPreview();
        });

        const main = document.createElement("div");
        main.className = "resident-import-resident-main";
        const title = document.createElement("div");
        title.className = "resident-import-resident-title";
        title.textContent = resident.name || "Unnamed resident";
        const meta = document.createElement("div");
        meta.className = "resident-import-resident-meta";
        meta.textContent = resident.id + " · " + (resident.status || "status not recorded");
        main.append(title, meta);

        const exactId = resident.conflicts?.exact_id_match;
        const sameNames = resident.conflicts?.same_name_matches || [];
        const conflict = document.createElement("div");
        conflict.className = "resident-import-conflict";
        if (exactId) {
            conflict.dataset.kind = "error";
            conflict.textContent = "Resident ID already exists in this House as “" + exactId.name +
                "”. Importing requires a new destination ID; it will not overwrite the existing resident.";
        } else if (sameNames.length) {
            conflict.dataset.kind = "warning";
            conflict.textContent = "A resident with this name already exists: " +
                sameNames.map(item => item.name).join(", ") +
                ". They are separate identities; import alongside with a new display name or skip.";
        } else {
            conflict.textContent = "No resident ID or display-name conflict found.";
        }
        main.appendChild(conflict);

        const choice = residentImportChoiceFor(resident);
        const choiceLabel = document.createElement("label");
        choiceLabel.className = "resident-import-reference";
        choiceLabel.textContent = "Duplicate handling";
        const choiceSelect = document.createElement("select");
        choiceSelect.className = "form-input";
        const options = exactId
            ? [
                ["skip", "Skip — ID already exists"],
                ["import_as_new", "Import as a separate resident with a new ID"],
            ]
            : sameNames.length
                ? [
                    ["import_alongside", "Import alongside with a new name"],
                    ["skip", "Skip this resident"],
                ]
                : [
                    ["import", "Import this resident"],
                    ["skip", "Skip this resident"],
                ];
        for (const optionData of options) {
            const option = document.createElement("option");
            option.value = optionData[0];
            option.textContent = optionData[1];
            choiceSelect.appendChild(option);
        }
        choiceSelect.value = choice.action;
        choiceSelect.addEventListener("change", () => {
            choice.action = choiceSelect.value;
            renderResidentImportPreview();
        });
        choiceLabel.appendChild(choiceSelect);
        main.appendChild(choiceLabel);

        if (choice.action === "import_alongside" || choice.action === "import_as_new") {
            const nameLabel = document.createElement("label");
            nameLabel.className = "resident-import-reference";
            nameLabel.textContent = "Destination display name";
            const nameInput = document.createElement("input");
            nameInput.className = "form-input";
            nameInput.type = "text";
            nameInput.maxLength = 100;
            nameInput.value = choice.name;
            nameInput.addEventListener("input", () => { choice.name = nameInput.value; });
            nameLabel.appendChild(nameInput);
            main.appendChild(nameLabel);
        }

        card.append(checkbox, main);

        const relation = relationshipByResident.get(resident.id);
        if (relation?.related_residents?.length) {
            const details = document.createElement("details");
            details.className = "resident-import-related";
            const summaryLabel = document.createElement("summary");
            summaryLabel.textContent = relation.related_residents.length + " related source resident(s)";
            details.appendChild(summaryLabel);
            const relatedList = document.createElement("div");
            relatedList.className = "resident-import-related-list";
            for (const related of relation.related_residents) {
                const item = document.createElement("div");
                item.className = "resident-import-reference";
                const alsoSelected = residentsInSource.has(related.resident_id) &&
                    residentImportSelectedIds.has(related.resident_id);
                const includedInScan = residentsInSource.has(related.resident_id);
                const refs = (related.references || []).map(ref => ref.label || ref.kind).filter(Boolean);
                const destinationMatches = related.destination_matches || {};
                const candidateNames = [
                    ...(destinationMatches.exact_id_match ? [destinationMatches.exact_id_match] : []),
                    ...(destinationMatches.same_name_matches || []),
                ].map(match => match.name + " (" + match.id + ")");
                const sourceState = includedInScan
                    ? (alsoSelected ? "also selected for this batch" : "present in source file")
                    : "not selected in this source preview";
                const referenceCopy = document.createElement("div");
                referenceCopy.textContent = (related.name || "Unknown source resident") + " — " + sourceState +
                    ". " + (refs.join("; ") || "Resident reference") +
                    (candidateNames.length
                        ? " · Possible destination match: " + candidateNames.join(", ")
                        : " · No same-name destination match found");
                item.appendChild(referenceCopy);

                const mappingLabel = document.createElement("label");
                mappingLabel.className = "resident-import-reference";
                mappingLabel.textContent = "Relationship mapping";
                const mappingSelect = document.createElement("select");
                mappingSelect.className = "form-input";
                const unresolvedOption = document.createElement("option");
                unresolvedOption.value = "";
                unresolvedOption.textContent = "Leave unresolved for owner review";
                mappingSelect.appendChild(unresolvedOption);
                if (includedInScan) {
                    const sourceOption = document.createElement("option");
                    sourceOption.value = "source";
                    sourceOption.textContent = "Use source resident (include in this import batch)";
                    mappingSelect.appendChild(sourceOption);
                }
                const destinationOptions = [
                    ...(destinationMatches.exact_id_match ? [destinationMatches.exact_id_match] : []),
                    ...(destinationMatches.same_name_matches || []),
                ];
                const uniqueDestinationOptions = [...new Map(destinationOptions.map(match => [match.id, match])).values()];
                for (const match of uniqueDestinationOptions) {
                    const option = document.createElement("option");
                    option.value = "destination:" + match.id;
                    option.textContent = "Map to existing " + match.name;
                    mappingSelect.appendChild(option);
                }
                const mappingChoice = residentImportMappings.has(related.resident_id)
                    ? residentImportMappings.get(related.resident_id)
                    : (alsoSelected ? "source" : "");
                mappingSelect.value = mappingChoice;
                mappingSelect.addEventListener("change", () => {
                    residentImportMappings.set(related.resident_id, mappingSelect.value);
                    if (mappingSelect.value === "source" && residentsInSource.has(related.resident_id)) {
                        residentImportSelectedIds.add(related.resident_id);
                    }
                    renderResidentImportPreview();
                });
                mappingLabel.appendChild(mappingSelect);
                item.appendChild(mappingLabel);
                relatedList.appendChild(item);
            }
            details.appendChild(relatedList);
            card.appendChild(details);
        }
        if (relation?.truncated) {
            const note = document.createElement("div");
            note.className = "resident-import-reference";
            note.textContent = "Additional related residents were omitted from this preview.";
            card.appendChild(note);
        }
        list.appendChild(card);
    }
    residentImportPreview.appendChild(list);

    const footer = document.createElement("div");
    footer.className = "resident-import-footer";
    const note = document.createElement("span");
    note.className = "resident-import-future-note";
    note.textContent = "Preview only. No resident data, memories, relationships, or permissions have been written.";
    const importButton = document.createElement("button");
    importButton.type = "button";
    importButton.className = "btn btn-primary";
    const compatible = data.import_compatibility?.supported === true;
    const actionable = [...residentImportSelectedIds].some(sourceId => {
        const resident = data.residents.find(item => item.id === sourceId);
        return resident && residentImportChoiceFor(resident).action !== "skip";
    });
    importButton.disabled = residentImportBusy || !compatible || !actionable;
    importButton.textContent = residentImportBusy
        ? "Importing selected residents…"
        : "Import selected residents (" + residentImportSelectedIds.size + ")";
    importButton.title = !compatible
        ? "This source schema is not supported by the current import adapter."
        : !actionable
            ? "Select at least one resident whose duplicate-handling action is not Skip."
            : "Import this batch atomically. New residents will be deactivated and require owner review.";
    importButton.addEventListener("click", () => void commitResidentImport());
    footer.append(note, importButton);
    residentImportPreview.appendChild(footer);
}

function clearResidentImportPreview() {
    residentImportPreviewData = null;
    residentImportSourceFile = null;
    residentImportSelectedIds.clear();
    residentImportChoices.clear();
    residentImportMappings.clear();
    if (residentImportFileInput) residentImportFileInput.value = "";
    if (residentImportStatus) residentImportStatus.textContent = "";
    renderResidentImportPreview();
}

function isPortableResidentPackageFile(file) {
    return /[.]zip$/i.test(file?.name || "") ||
        String(file?.type || "").toLowerCase() === "application/zip";
}

async function scanResidentImportFile(file) {
    if (!file || residentImportBusy) return;
    const portablePackage = isPortableResidentPackageFile(file);
    const databaseFile = /[.](db|sqlite|sqlite3)$/i.test(file.name || "");
    if (!portablePackage && !databaseFile) {
        if (residentImportStatus) residentImportStatus.textContent =
            "Choose a House .db, .sqlite, .sqlite3, or portable .house.zip package.";
        return;
    }
    residentImportBusy = true;
    residentImportPreviewData = null;
    residentImportSelectedIds.clear();
    residentImportChoices.clear();
    residentImportMappings.clear();
    residentImportSourceFile = file;
    renderResidentImportPreview();
    if (residentImportChooseFileBtn) residentImportChooseFileBtn.disabled = true;
    if (residentImportStatus) residentImportStatus.textContent =
        "Uploading " + file.name + " (" + (file.size / (1024 * 1024)).toFixed(1) + " MiB) for read-only " +
        (portablePackage ? "package validation" : "database scanning") + "…";
    try {
        const response = await apiFetch(API_BASE_URL + (portablePackage
            ? "/resident-import/package/scan" : "/resident-import/scan"), {
            method: "POST",
            headers: {
                "Content-Type": portablePackage ? "application/zip" : "application/octet-stream",
                "X-House-Upload-Name": file.name,
            },
            body: file,
        });
        const result = await response.json();
        if (!response.ok || result.success !== true || !result.data) {
            throw new Error(result.error || "Database scan failed (" + response.status + ")");
        }
        residentImportPreviewData = result.data;
        if (residentImportStatus) {
            residentImportStatus.textContent = result.data.resident_count + " resident(s) discovered in " +
                (result.data.source_file_name || file.name) + ". Select the residents and relationship mappings to import as one batch.";
        }
        renderResidentImportPreview();
    } catch (error) {
        if (residentImportStatus) residentImportStatus.textContent = "Database scan failed: " + error.message;
        throw error;
    } finally {
        residentImportBusy = false;
        if (residentImportChooseFileBtn) residentImportChooseFileBtn.disabled = false;
    }
}

async function updateResidentSidebarVisibility(resident, checkbox) {
    const previous = resident.sidebar_visible !== false;
    checkbox.disabled = true;
    if (residentManagerStatus) residentManagerStatus.textContent = "Saving sidebar visibility…";
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(resident.id)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sidebar_visible: checkbox.checked }),
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || "Could not update resident visibility");
        }
        resident.sidebar_visible = result.data?.sidebar_visible !== false;
        const cachedResident = residents.find(item => item.id === resident.id);
        if (cachedResident) cachedResident.sidebar_visible = resident.sidebar_visible;
        renderResidentList();
        renderResidentManager();
        commonRoomWorkspace?.refreshResidentVisibility();
        void houseWorkWorkspace?.refreshResidents?.();
        if (residentManagerStatus) {
            residentManagerStatus.textContent = resident.sidebar_visible
                ? (resident.name || "Resident") + " is visible in the owner sidebar."
                : (resident.name || "Resident") + " is hidden from the owner sidebar.";
        }
    } catch (error) {
        checkbox.checked = previous;
        checkbox.disabled = false;
        if (residentManagerStatus) residentManagerStatus.textContent = "Visibility change failed: " + error.message;
        return;
    }
    checkbox.disabled = false;
}

async function openResidentManager() {
    if (currentAccessRole !== "owner") return;
    residentManagerModal.classList.remove("hidden");
    if (residentManagerSearch) residentManagerSearch.value = "";
    if (residentManagerStatus) residentManagerStatus.textContent = "Loading all residents…";
    renderResidentManager();
    await fetchResidents({ quiet: true });
    renderResidentManager();
}

function openResidentImport() {
    if (currentAccessRole !== "owner") return;
    residentImportModal?.classList.remove("hidden");
}

async function openResidentExport() {
    if (currentAccessRole !== "owner" || !residentExportModal) return;
    residentExportModal.classList.remove("hidden");
    if (residentExportStatus) residentExportStatus.textContent = "Loading residents for export…";
    await fetchResidents({ quiet: true });
    renderResidentExportSelection();
    if (residentExportStatus) {
        residentExportStatus.textContent = residents.length
            ? residents.length + " resident(s) available for export."
            : "";
    }
}

async function updateResidentAutonomy() {
    const resident = residents.find(item => item.id === editingResidentId);
    if (!resident) return;
    const requestedEnabled = editAutonomyCheckbox.checked;
    editAutonomyCheckbox.disabled = true;
    editAutonomyStatus.textContent = requestedEnabled ? "Enabling scheduled autonomy…" : "Disabling scheduled autonomy…";
    try {
        const response = await apiFetch(API_BASE_URL + "/residents/" + encodeURIComponent(resident.id) + "/autonomy", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: requestedEnabled }),
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not update autonomy");
        resident.autonomy = result.data;
        editAutonomyCheckbox.checked = result.data.enabled === true;
        editAutonomyStatus.textContent = result.data.enabled && result.data.last_status === "blocked_uncertain"
            ? "Autonomy is enabled, but a provider-outcome safety hold is blocking execution. Reconcile the interrupted turn before resuming work."
            : result.data.enabled
                ? "Autonomy enabled. Next scheduled cycle: " + (result.data.next_wake_at ? formatHouseUiDateTime(result.data.next_wake_at) : "not scheduled") + "."
                : "Autonomy disabled. Future scheduled cycles are paused; existing history, memories, goals, and tasks are preserved.";
        renderResidentList();
    } catch (error) {
        editAutonomyCheckbox.checked = resident.autonomy?.enabled === true;
        editAutonomyStatus.textContent = "Autonomy change failed: " + error.message;
    } finally {
        editAutonomyCheckbox.disabled = false;
    }
}

editAutonomyCheckbox?.addEventListener("change", updateResidentAutonomy);

async function updateResidentAutonomyTimeout() {
    const resident = residents.find(item => item.id === editingResidentId);
    const inputs = [editAutonomyTimeoutInput, editAutonomyExtendedTimeoutInput, editAutonomyHardTimeoutInput];
    if (!resident || inputs.some(input => !input) || !editAutonomyTimeoutStatus) return;

    const minutes = inputs.map(input => Number(input.value));
    const [softMinutes, extendedMinutes, hardMinutes] = minutes;
    const validValues = minutes.every(value => Number.isInteger(value) && value >= 1 && value <= 720);
    const orderedValues = softMinutes <= extendedMinutes && extendedMinutes <= hardMinutes;
    const restoreValues = () => {
        editAutonomyTimeoutInput.value = String(Math.max(1, Math.round((resident.autonomy?.timeout_ms ?? 1800000) / 60000)));
        editAutonomyExtendedTimeoutInput.value = String(Math.max(1, Math.round((resident.autonomy?.extended_timeout_ms ?? 3600000) / 60000)));
        editAutonomyHardTimeoutInput.value = String(Math.max(1, Math.round((resident.autonomy?.hard_timeout_ms ?? 7200000) / 60000)));
    };
    if (!validValues) {
        editAutonomyTimeoutStatus.textContent = "Choose whole-number minute values between 1 and 720 (12 hours).";
        restoreValues();
        return;
    }
    if (!orderedValues) {
        editAutonomyTimeoutStatus.textContent = "Keep the soft cap at or below the extended-work check-in, and the hard ceiling at or above both.";
        restoreValues();
        return;
    }

    for (const input of inputs) input.disabled = true;
    editAutonomyTimeoutStatus.textContent = "Saving autonomy time limits…";
    try {
        const response = await apiFetch(API_BASE_URL + "/residents/" + encodeURIComponent(resident.id) + "/autonomy", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                timeout_ms: softMinutes * 60_000,
                extended_timeout_ms: extendedMinutes * 60_000,
                hard_timeout_ms: hardMinutes * 60_000,
            }),
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not update autonomy time limits");
        resident.autonomy = result.data;
        restoreValues();
        editAutonomyTimeoutStatus.textContent = "Saved. One-time check-ins occur at " + softMinutes +
            " and " + extendedMinutes + " minutes; House enforces the hard ceiling at " + hardMinutes +
            " minutes. Provider inactivity and cancellation safety remain independent.";
    } catch (error) {
        restoreValues();
        editAutonomyTimeoutStatus.textContent = "Autonomy time-limit change failed: " + error.message;
    } finally {
        for (const input of inputs) input.disabled = false;
    }
}

for (const input of [editAutonomyTimeoutInput, editAutonomyExtendedTimeoutInput, editAutonomyHardTimeoutInput]) {
    input?.addEventListener("change", updateResidentAutonomyTimeout);
}

async function saveSettings() {
    const turnMinutes = Number(conversationTurnTimeoutInput.value);
    const idleMinutes = Number(inferenceIdleTimeoutInput.value);
    const concurrency = Number(maxConcurrentInferenceInput.value);
    const contextLength = Number(inferenceContextLengthInput.value);
    const parallelRequests = Number(inferenceParallelRequestsInput.value);
    const listenerPort = Number(housePortInput.value);
    if (!Number.isInteger(turnMinutes) || turnMinutes < 0 || turnMinutes > 1440) throw new Error("Conversation turn duration must be 0 (no overall deadline) or between 1 and 1440 minutes.");
    if (!houseTimeZoneInput.value.trim() || houseTimeZoneInput.value.trim().length > 100) throw new Error("Enter a valid IANA time-zone identifier, such as America/New_York.");
    try { new Intl.DateTimeFormat("en-US", { timeZone: houseTimeZoneInput.value.trim() }).format(new Date()); } catch { throw new Error("Enter a valid IANA time-zone identifier, such as America/New_York."); }
    if (!Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440) throw new Error("Inference idle timeout must be between 1 and 1440 minutes.");
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error("Concurrent resident turns must be between 1 and 16.");
    if (!Number.isInteger(contextLength) || contextLength < 2048 || contextLength > 1048576) throw new Error("Model context length must be between 2,048 and 1,048,576 tokens.");
    if (!Number.isInteger(parallelRequests) || parallelRequests < 1 || parallelRequests > 16) throw new Error("Parallel model requests must be between 1 and 16.");
    if (!Number.isInteger(listenerPort) || listenerPort < 1 || listenerPort > 65535) throw new Error("House listening port must be between 1 and 65535.");
    if (houseHttpsEnabledCheckbox.checked && (!houseTlsKeyFileInput.value.trim() || !houseTlsCertFileInput.value.trim())) throw new Error("HTTPS requires both TLS private key and certificate file paths.");
    const settingsUpdate = {
        default_model: defaultModelSelect.value,
        owner_display_name: ownerDisplayNameInput.value.trim(),
        conversation_turn_timeout_ms: turnMinutes * 60000,
        time_zone: houseTimeZoneInput.value.trim(),
        inference_idle_timeout_ms: idleMinutes * 60000,
        max_concurrent_inference: concurrency,
        inference_context_length: contextLength,
        inference_flash_attention: inferenceFlashAttentionCheckbox.checked,
        inference_kv_cache_type: inferenceKvCacheTypeSelect.value,
        inference_num_parallel_requests: parallelRequests,
        inference_model_store_directory: inferenceModelStoreDirectoryInput.value.trim(),
        server_bind_address: houseBindAddressInput.value.trim(),
        server_port: listenerPort,
        server_https_enabled: houseHttpsEnabledCheckbox.checked,
        server_secure_cookies: houseSecureCookiesCheckbox.checked,
        server_tls_key_file: houseTlsKeyFileInput.value.trim(),
        server_tls_cert_file: houseTlsCertFileInput.value.trim()
    };
    const newOllamaDbApiKey = ollamaDbApiKeyInput.value.trim();
    if (clearOllamaDbApiKeyCheckbox.checked) settingsUpdate.ollamadb_api_key = "";
    else if (newOllamaDbApiKey) settingsUpdate.ollamadb_api_key = newOllamaDbApiKey;
    const response = await apiFetch(`${API_BASE_URL}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settingsUpdate)
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Could not save settings");
    ownerDisplayName = result.data.owner_display_name || "Owner";
    const catalogCredentialChanged = Object.hasOwn(settingsUpdate, "ollamadb_api_key");
    ollamaDbApiKeyInput.value = "";
    clearOllamaDbApiKeyCheckbox.checked = false;
    ollamaDbApiKeyStatus.textContent = result.data.ollamadb_api_key_configured
        ? "An OllamaDB API key is saved. The key itself is never returned to this page."
        : "No API key configured. Model catalog suggestions will be unavailable until one is saved.";
    for (const message of chatContainer.querySelectorAll(".message-speaker.owner-speaker")) {
        message.textContent = ownerDisplayName;
    }
    settingsModal.classList.add("hidden");
    showSystemMessage("House settings saved." + (catalogCredentialChanged ? (result.data.ollamadb_api_key_configured ? " OllamaDB credential updated." : " OllamaDB credential removed.") : "") + " Any network listener, HTTPS, or managed-daemon startup changes require a House restart. Existing residents keep their assigned models.");
}
async function saveResidentConfiguration() {
    const resident = residents.find(item => item.id === editingResidentId);
    if (!resident) return;

    const response = await apiFetch(`${API_BASE_URL}/residents/${resident.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: editNameInput.value.trim(),
            system_prompt: editPromptInput.value,
            configuration: { model: editModelSelect.value },
        }),
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
        throw new Error(result.error || "Could not update resident");
    }

    Object.assign(resident, result.data);
    residentEditorOriginal = residentEditorProfileValues();
    renderResidentList();
    editModal.classList.add("hidden");
    restoreResidentManagerAfterEditor();
    showSystemMessage("Resident configuration saved and applied to the existing runtime agent.");
}

// Modal elements
const addResidentModal = document.getElementById("addResidentModal");
const closeModalBtn = document.getElementById("closeModalBtn");
const cancelAddBtn = document.getElementById("cancelAddBtn");
const saveResidentBtn = document.getElementById("saveResidentBtn");
const residentNameInput = document.getElementById("residentName");
const residentPromptInput = document.getElementById("residentSystemPrompt");

/**
 * Fetch residents from the API
 */
let residentsRefreshInFlight = false;

async function fetchResidents({ quiet = false } = {}) {
    if (residentsRefreshInFlight) return;
    residentsRefreshInFlight = true;
    try {
        const firstResponse = await apiFetch(`${API_BASE_URL}/residents?page=1&perPage=200`, { cache: "no-store" });
        if (!firstResponse.ok) throw new Error(`Failed to fetch residents: ${firstResponse.status}`);
        const firstResult = await firstResponse.json();
        if (!firstResult.success) throw new Error(firstResult.error || "Resident list unavailable");
        const firstPage = firstResult.data?.data || firstResult.data || [];
        const totalPages = Math.max(1, Number(firstResult.data?.pagination?.total_pages) || 1);
        const allResidents = [...firstPage];
        for (let page = 2; page <= totalPages; page += 1) {
            const response = await apiFetch(`${API_BASE_URL}/residents?page=${page}&perPage=200`, { cache: "no-store" });
            if (!response.ok) throw new Error(`Failed to fetch residents page ${page}: ${response.status}`);
            const result = await response.json();
            if (!result.success) throw new Error(result.error || `Resident page ${page} unavailable`);
            const pageResidents = result.data?.data || result.data || [];
            if (!Array.isArray(pageResidents) || pageResidents.length === 0) break;
            allResidents.push(...pageResidents);
        }
        residents = allResidents;
        residentsLoaded = true;
        renderResidentList();
        commonRoomWorkspace?.refreshResidentVisibility();
        if (residentManagerModal && !residentManagerModal.classList.contains("hidden")) renderResidentManager();
        if (residentExportModal && !residentExportModal.classList.contains("hidden")) renderResidentExportSelection();
        if (currentAccessRole !== "user") void refreshResidentLifecycles();
    } catch (error) {
        console.error("Error fetching residents:", error);
        if (!quiet) showSystemMessage(`Error loading residents: ${error.message}`);
    } finally {
        residentsRefreshInFlight = false;
    }
}

/**
 * Render the resident list in the sidebar
 */
function isResidentActive(residentId) {
    const resident = residents.find(item => item.id === residentId);
    // Older House records without a lifecycle field retain the backend's
    // compatibility behavior and are treated as active.
    return Boolean(resident) && (!resident.status || resident.status === "active");
}

function updateSendButton() {
    const inactive = Boolean(selectedResidentId) && !isResidentActive(selectedResidentId);
    sendBtn.disabled = !selectedResidentId || inactive ||
        isResidentLoading(selectedResidentId) || sendingResidentIds.has(selectedResidentId);
    sendBtn.title = inactive
        ? "This resident is deactivated and cannot receive new messages."
        : "Send a message to the selected resident.";
}

function residentLifecycleControlsSignature(state, busy) {
    if (!state && !busy) return "empty";
    return JSON.stringify({
        owner_paused: state?.owner_paused === true,
        owner_pause_reason: state?.owner_pause_reason || null,
        system_paused: state?.system_paused === true,
        system_pause_reason: state?.system_pause_reason || null,
        reason: state?.reason || null,
        last_system_pause_reason: state?.last_system_pause_reason || null,
        rest_kind: state?.rest_kind || null,
        rest_until: state?.rest_until || null,
        current_action: state?.current_action?.summary || null,
        phase: state?.phase || null,
        pending_work_count: state?.pending_work_count ?? state?.pending_work?.length ?? null,
        last_status: state?.last_status || null,
        last_error: state?.last_error || null,
        busy,
    });
}

function createResidentListItem(resident) {
    const item = document.createElement("div");
    item.className = "resident-item";
    item.dataset.residentId = resident.id;

    const name = document.createElement("div");
    name.className = "resident-name";
    const status = document.createElement("div");
    status.className = "resident-status";
    const pause = document.createElement("div");
    pause.className = "resident-pause-indicator";
    pause.hidden = true;
    const autonomy = document.createElement("div");
    autonomy.className = "resident-autonomy";
    const lifecycleControls = document.createElement("div");
    lifecycleControls.className = "resident-lifecycle-controls-slot";
    const collaborationControls = document.createElement("div");
    collaborationControls.className = "resident-collaboration-slot";
    const workRunControls = document.createElement("div");
    workRunControls.className = "resident-work-runs-slot";
    const workRecoveryControls = document.createElement("div");
    workRecoveryControls.className = "resident-work-recovery-slot";
    const workHistoryGrid = document.createElement("div");
    workHistoryGrid.className = "resident-work-history-grid";
    workHistoryGrid.append(workRunControls, workRecoveryControls);

    item.append(name, status, pause, autonomy, lifecycleControls, collaborationControls, workHistoryGrid);
    item.addEventListener("click", () => selectResident(resident.id));

    return {
        item,
        name,
        status,
        pause,
        autonomy,
        lifecycleControls,
        workRunControls,
        workRecoveryControls,
        collaborationControls,
        lifecycleSignature: null,
        collaborationSignature: undefined,
        workRunSignature: undefined,
        workRecoverySignature: undefined,
    };
}

function updateResidentWorkRunButtonState(entry, resident) {
    if (!entry?.workRunControls) return;
    const busy = workRunControlInFlight.has(resident.id);
    const state = residentLifecycleStates.get(resident.id) || {};
    const residentPaused = state.owner_paused === true || state.system_paused === true;
    for (const button of entry.workRunControls.querySelectorAll("button[data-resident-pause-required='true']")) {
        button.disabled = busy || !residentPaused;
        button.title = residentPaused
            ? (button.dataset.residentPauseTitle || "")
            : "Pause the resident or wait for a House safety hold before reviewing this structural recovery hold.";
    }
    for (const button of entry.workRunControls.querySelectorAll("button[data-resident-work-run-action='true']:not([data-resident-pause-required='true'])")) {
        button.disabled = busy;
    }
}

function updateResidentListItemNow(resident) {
    if (!resident || !resident.id) return;

    let entry = residentListItemCache.get(resident.id);
    if (!entry) {
        entry = createResidentListItem(resident);
        residentListItemCache.set(resident.id, entry);
    }

    entry.item.classList.toggle("active", resident.id === selectedResidentId);
    entry.name.textContent = resident.name || "Unnamed resident";

    const lifecycleState = residentLifecycleStates.get(resident.id) || null;
    const currentStatus = resident.status === "deactivated"
        ? "Deactivated"
        : resident.status && resident.status !== "active"
            ? String(resident.status)
            : currentAccessRole === "user"
                ? (resident.public_status?.status || "")
                : residentLifecycleLabel(lifecycleState);
    entry.status.textContent = currentStatus;
    entry.status.title = currentAccessRole === "user"
        ? "Read-only resident status."
        : residentLifecycleTitle(lifecycleState);
    entry.status.hidden = !currentStatus;
    entry.status.style.display = currentStatus ? "" : "none";

    const userPaused = currentAccessRole === "user" && resident.public_status?.paused === true;
    entry.pause.hidden = currentAccessRole !== "user" || !userPaused;
    entry.pause.dataset.kind = "owner";
    entry.pause.textContent = userPaused ? "Paused" : "";
    entry.pause.title = userPaused ? "Resident is paused." : "";

    const autonomyKnown = currentAccessRole === "user"
        ? typeof resident.public_status?.autonomy_enabled === "boolean"
        : typeof resident.autonomy?.enabled === "boolean";
    const autonomyEnabled = currentAccessRole === "user"
        ? resident.public_status?.autonomy_enabled === true
        : resident.autonomy?.enabled === true;
    const nextWake = currentAccessRole !== "user" && resident.autonomy?.next_wake_at
        ? formatHouseUiDateTime(resident.autonomy.next_wake_at)
        : null;
    if (autonomyKnown) {
        entry.autonomy.className = "resident-autonomy " + (autonomyEnabled ? "enabled" : "disabled");
        entry.autonomy.textContent = "Autonomy: " + (autonomyEnabled ? "Enabled" : "Disabled");
        entry.autonomy.title = autonomyEnabled
            ? "Scheduled autonomy enabled" + (nextWake ? " · Next cycle: " + nextWake : "")
            : "Scheduled autonomy disabled";
    } else {
        entry.autonomy.className = "resident-autonomy unavailable";
        entry.autonomy.textContent = "Autonomy: Unavailable";
        entry.autonomy.title = "House did not return resident autonomy status.";
    }

    if (currentAccessRole !== "user") {
        const lifecycleSignature = residentLifecycleControlsSignature(
            lifecycleState,
            lifecycleControlInFlight.has(resident.id),
        );
        if (entry.lifecycleSignature !== lifecycleSignature) {
            entry.lifecycleControls.replaceChildren();
            appendResidentLifecycleControls(entry.lifecycleControls, resident);
            entry.lifecycleSignature = lifecycleSignature;
        }

        const collaborationSignature = residentCollaborationSignature(resident.id);
        if (entry.collaborationSignature !== collaborationSignature) {
            entry.collaborationControls.replaceChildren();
            appendResidentCollaborationControls(entry.collaborationControls, resident);
            entry.collaborationSignature = collaborationSignature;
        }

        const workRunData = residentWorkRunStates.get(resident.id) || null;
        const workRunSignature = JSON.stringify(workRunData);
        if (entry.workRunSignature !== workRunSignature) {
            entry.workRunControls.replaceChildren();
            appendResidentWorkRunControls(entry.workRunControls, resident);
            entry.workRunSignature = workRunSignature;
        }
        updateResidentWorkRunButtonState(entry, resident);

        const workRecoveryData = residentWorkRecoveryStates.get(resident.id) || null;
        const workRecoverySignature = JSON.stringify(workRecoveryData);
        if (entry.workRecoverySignature !== workRecoverySignature) {
            entry.workRecoveryControls.replaceChildren();
            appendResidentWorkRecoveryControls(entry.workRecoveryControls, resident);
            entry.workRecoverySignature = workRecoverySignature;
        }
        entry.workRecoveryControls.setAttribute(
            "aria-busy",
            String(recoveryActionInFlight.has(resident.id)),
        );
    } else {
        entry.lifecycleControls.replaceChildren();
        entry.collaborationControls.replaceChildren();
        entry.workRunControls.replaceChildren();
        entry.workRecoveryControls.replaceChildren();
        entry.lifecycleSignature = null;
        entry.collaborationSignature = null;
        entry.workRunSignature = null;
        entry.workRecoverySignature = null;
    }

    return entry;
}


function updateResidentListItem(resident) {
    if (!resident?.id) return null;
    const existing = residentListItemCache.get(resident.id);
    if (!existing) return updateResidentListItemNow(resident);
    updateHouseUiSurface(existing.item, () => {
        const latest = residents.find(item => item.id === resident.id) || resident;
        updateResidentListItemNow(latest);
    });
    return existing;
}

/**
 * Render the resident sidebar while retaining stable card and recovery-panel
 * DOM nodes. Live lifecycle events must not replace a user's current text
 * selection inside an expanded recovery panel.
 */
function renderResidentListNow() {
    updateWorkspaceHeader();

    if (residents.length === 0) {
        residentListItemCache.clear();
        residentList.innerHTML = '<div style="padding: 16px; color: #888;">No residents yet. Click "+ Add Resident" to create one.</div>';
        return;
    }

    const visibleResidents = residents.filter(resident =>
        currentAccessRole === "user" || resident.sidebar_visible !== false,
    );
    if (visibleResidents.length === 0) {
        residentListItemCache.clear();
        residentList.textContent = "No residents are visible in this sidebar. Open Resident Manager to show one.";
        return;
    }

    const visibleIds = new Set(visibleResidents.map(resident => resident.id));
    for (const child of [...residentList.children]) {
        if (!child.dataset?.residentId || !visibleIds.has(child.dataset.residentId)) child.remove();
    }
    visibleResidents.forEach((resident, index) => {
        visibleIds.add(resident.id);
        const entry = updateResidentListItem(resident);
        const currentAtIndex = residentList.children[index] || null;
        if (currentAtIndex !== entry.item) {
            residentList.insertBefore(entry.item, currentAtIndex);
        }
    });

    for (const [residentId, entry] of residentListItemCache) {
        if (visibleIds.has(residentId)) continue;
        entry.item.remove();
        residentListItemCache.delete(residentId);
    }
}
function renderResidentList() {
    return updateHouseUiSurface(residentList, renderResidentListNow);
}

function updateResidentLiveActivity(residentId, status) {
    if (typeof residentId !== "string") return;
    const previous = residentLifecycleStates.get(residentId) || {};
    if ((status || null) === (previous.live_turn_status || null)) return;
    const next = { ...previous };
    if (status) next.live_turn_status = status;
    else delete next.live_turn_status;
    residentLifecycleStates.set(residentId, next);
    updateResidentListItem(residents.find(resident => resident.id === residentId));
}

function describeSystemPauseReason(reason) {
    const labels = {
        provider_outcome_uncertain: "provider outcome needs review",
        capability_outcome_uncertain: "capability outcome needs review",
    };
    return labels[reason] || (reason ? String(reason).replaceAll("_", " ") : "safety hold");
}

function residentLifecycleLabel(state) {
    if (!state) return "";
    const liveLabels = {
        thinking: "Thinking",
        responding: "Responding",
        using_tool: "Using a tool",
        awaiting_approval: "Awaiting approval",
        waiting_for_resident_slot: "Waiting for resident slot",
        waiting_for_model_slot: "Waiting for inference slot",
        preparing_runtime: "Preparing runtime",
        outcome_uncertain: "Turn uncertain",
    };
    if (state.live_turn_status && liveLabels[state.live_turn_status]) return liveLabels[state.live_turn_status];
    if (state.scheduler?.inference_queued > 0) return "Queued for inference";
    if (state.scheduler?.deferred_busy) return "Waiting for active turn";
    // Resident-chosen rest is an explicit lifecycle decision, not stale
    // scheduled-autonomy state, and remains visible when autonomy is disabled.
    if (state.rest_kind === "resident_choice") return "Resident resting";
    // Lifecycle phases and queued autonomy work can remain durable after the
    // owner disables autonomy. Do not present those stale scheduler states as
    // current activity; live House turns above remain visible independently.
    if (state.enabled !== true) return "Autonomy disabled";
    if (state.current_action) {
        if (state.phase === "reviewing") return "Reviewing";
        if (state.phase === "saving_memory") return "Saving memory";
        if (state.phase === "dreaming") return "Dreaming";
        return "Working";
    }
    if (state.phase === "dreaming") return "Dreaming";
    if (state.phase === "considering" && state.mode === "awake") return "Considering";

    if (state.pending_work_count > 0 && state.mode === "awake") return "Work queued";
    if (state.mode === "awake") return "Awake";
    if (state.mode === "asleep") return "Resting";
    return state.phase || "Unknown";
}

function residentPauseLabel(state) {
    if (!state) return "";
    const reason = state.reason || state.system_pause_reason;
    const activeSystemHold = ["provider_outcome_uncertain", "capability_outcome_uncertain"].includes(reason);
    const systemPaused = state.system_paused === true || activeSystemHold;
    const ownerPaused = state.owner_paused === true;
    if (ownerPaused && systemPaused) return "Paused by owner + House safety hold";
    if (ownerPaused) return "Paused by owner";
    if (systemPaused) return activeSystemHold
        ? `Paused by House · ${describeSystemPauseReason(reason)}`
        : "Paused by House · review complete; owner resume required";
    return "";
}

function describeResidentLifecycleStatus(status) {
    const labels = {
        yielded_for_human_interaction: "Yielded safely while you were here",
        deferred_human_interaction: "Waiting while you are here",
        deferred_busy: "Waiting for the resident's turn queue",
        deferred_provider_lane: "Waiting for provider/model lane recovery",
        blocked_uncertain: "House safety hold · outcome review required",
    };
    return labels[status] || String(status).replaceAll("_", " ");
}

function residentLifecycleTitle(state) {
    if (!state) return "Lifecycle details have not loaded yet.";
    const details = [
        state.owner_paused ? `Paused by owner${state.owner_pause_reason ? `: ${state.owner_pause_reason}` : ""}` : null,
        state.system_paused ? `Paused by House${state.system_pause_reason ? `: ${describeSystemPauseReason(state.system_pause_reason)}` : ""}` : null,
        state.rest_kind ? `Rest: ${state.rest_kind}` : null,
        state.current_action?.summary ? `Current work: ${state.current_action.summary}` : null,
        state.phase ? `Phase: ${state.phase}` : null,
        Number.isInteger(state.pending_work_count) ? `Queued work: ${state.pending_work_count}` :
            (state.pending_work?.length ? `Queued work: ${state.pending_work.length}` : null),
        state.last_status ? `Last status: ${describeResidentLifecycleStatus(state.last_status)}` : null,
        state.last_error ? `Last error: ${state.last_error}` : null,
    ].filter(Boolean);
    return details.join("\n") || "No additional lifecycle details.";
}

async function refreshResidentLifecycles() {
    const current = [...residents];
    await Promise.allSettled(current.map(async resident => {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(resident.id)}/lifecycle`, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Lifecycle unavailable");
        const previous = residentLifecycleStates.get(resident.id) || {};
        const next = { ...previous, ...result.data };
        if ((result.data.scheduler?.inference_active || 0) > 0) {
            next.live_turn_status = previous.live_turn_status || "thinking";
        } else {
            delete next.live_turn_status;
        }
        residentLifecycleStates.set(resident.id, next);
        try { await refreshResidentWorkRecovery(resident.id); }
        catch (error) { console.warn("Resident work recovery unavailable:", error.message); }
        try { await refreshResidentWorkRuns(resident.id); }
        catch (error) { console.warn("Resident long-running work status unavailable:", error.message); }
        if (currentAccessRole === "owner") {
            try { await refreshResidentCollaboration(resident.id); }
            catch (error) { console.warn("Resident collaboration overview unavailable:", error.message); }
        }
    }));
    renderResidentList();
}

function appendResidentLifecycleControls(residentItem, resident) {
    const state = residentLifecycleStates.get(resident.id) || null;
    const pauseLabel = residentPauseLabel(state);
    if (pauseLabel) {
        const pauseIndicator = document.createElement("div");
        pauseIndicator.className = "resident-pause-indicator";
        const reason = state.reason || state.system_pause_reason;
        pauseIndicator.dataset.kind = state.system_paused === true ||
            ["provider_outcome_uncertain", "capability_outcome_uncertain"].includes(reason)
            ? "safety" : "owner";
        pauseIndicator.textContent = pauseLabel;
        pauseIndicator.title = residentLifecycleTitle(state);
        residentItem.appendChild(pauseIndicator);
    }

    const controls = document.createElement("div");
    controls.style.cssText = "display:flex;gap:5px;flex-wrap:wrap;margin-top:5px";
    const addButton = (action, label, style) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        const activeSystemHold = ["provider_outcome_uncertain", "capability_outcome_uncertain"].includes(state?.reason);
        button.disabled = lifecycleControlInFlight.has(resident.id) || !state || (action === "resume" && activeSystemHold);
        button.title = action === "resume" && activeSystemHold
            ? `House safety hold: ${describeSystemPauseReason(state.reason)}. Resolve the outcome before resuming.`
            : action === "wake"
            ? "Explicitly wake the resident and end their open-ended rest choice."
            : action === "stop"
            ? "Stop autonomous work at a safe boundary and apply an owner pause. This does not page the Doctor."
            : action === "pause" ? "Pause future autonomous work without cancelling the current safe slice. This is an owner pause and will not page the Doctor."
            : state?.system_paused
                ? "House has reconciled the system safety hold. Resume to allow the resident to work again."
                : "Clear the owner pause; resident-chosen rest remains in effect.";
        button.style.cssText = `padding:4px 8px;border:1px solid #555;border-radius:5px;background:${style};color:#eee;font-size:.72rem;cursor:pointer`;
        button.addEventListener("click", event => {
            event.stopPropagation();
            void controlResidentLifecycle(resident.id, action);
        });
        controls.appendChild(button);
    };
    if (state?.owner_paused || state?.system_paused) addButton("resume", "Resume", "#285b38");
    else if (state?.mode === "asleep" &&
        (state?.rest_kind === "resident_choice" || state?.reason === "resident_rest")) {
        addButton("wake", "Wake", "#285b38");
    } else addButton("pause", "Pause", "#51452a");
    addButton("stop", "Stop work", "#702f2f");
    residentItem.appendChild(controls);
}


async function refreshResidentWorkRecovery(residentId) {
    const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-recovery`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Work recovery unavailable");
    residentWorkRecoveryStates.set(residentId, result.data);
}

async function refreshResidentWorkRuns(residentId) {
    const response = await apiFetch(
        `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-runs?limit=20`,
        { cache: "no-store" },
    );
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Work runs unavailable");
    residentWorkRunStates.set(residentId, result.data);
}

function residentDelegationDetailKey(residentId, delegationId) {
    return residentId + "::" + delegationId;
}

function residentCollaborationSignature(residentId) {
    const state = residentCollaborationStates.get(residentId) || null;
    const ids = new Set((state?.delegations || []).map(item => item.id));
    const prefix = residentId + "::";
    return JSON.stringify({
        state,
        busy: collaborationControlInFlight.has(residentId),
        open: [...residentDelegationDetailsOpen].filter(key => key.startsWith(prefix)).sort(),
        loading: [...residentDelegationDetailsLoading].filter(id => ids.has(id)).sort(),
        errors: [...residentDelegationDetailErrors.entries()]
            .filter(([id]) => ids.has(id))
            .sort(([a], [b]) => a.localeCompare(b)),
    });
}

async function refreshResidentCollaboration(residentId) {
    const revision = (residentCollaborationRevisions.get(residentId) || 0) + 1;
    residentCollaborationRevisions.set(residentId, revision);
    const previous = residentCollaborationStates.get(residentId) || {};
    residentCollaborationStates.set(residentId, { ...previous, loading: true, error: null });
    renderResidentList();
    const base = API_BASE_URL + "/residents/" + encodeURIComponent(residentId);
    try {
        const responses = await Promise.all([
            apiFetch(base + "/capabilities", { cache: "no-store" }),
            apiFetch(base + "/delegations?direction=all&limit=100&offset=0", { cache: "no-store" }),
        ]);
        const results = await Promise.all(responses.map(response => response.json()));
        if (revision !== residentCollaborationRevisions.get(residentId)) return;
        if (!responses[0].ok || !results[0].success) {
            throw new Error(results[0].error || "Could not load resident collaboration permission");
        }
        if (!responses[1].ok || !results[1].success) {
            throw new Error(results[1].error || "Could not load delegation history");
        }
        const capability = (results[0].data || []).find(item =>
            item.capability === "house_resident_collaboration"
        );
        const delegations = Array.isArray(results[1].data?.delegations)
            ? results[1].data.delegations : [];
        for (const summary of delegations) {
            const previousDetail = residentDelegationDetails.get(summary.id);
            if (previousDetail && previousDetail.version !== summary.version) {
                residentDelegationDetails.delete(summary.id);
            }
        }
        residentCollaborationStates.set(residentId, {
            enabled: capability?.enabled === true,
            delegations,
            loading: false,
            error: null,
        });
        renderResidentList();
    } catch (error) {
        if (revision !== residentCollaborationRevisions.get(residentId)) return;
        residentCollaborationStates.set(residentId, {
            ...previous,
            loading: false,
            error: error.message || "Collaboration overview unavailable",
        });
        renderResidentList();
        throw error;
    }
}

async function updateResidentCollaborationGrant(residentId, checkbox) {
    if (collaborationControlInFlight.has(residentId)) return;
    const previous = !checkbox.checked;
    collaborationControlInFlight.add(residentId);
    renderResidentList();
    try {
        const response = await apiFetch(
            API_BASE_URL + "/residents/" + encodeURIComponent(residentId) +
                "/capabilities/house_resident_collaboration",
            {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: checkbox.checked }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || "Could not update collaboration permission");
        }
        await refreshResidentCollaboration(residentId);
    } catch (error) {
        const current = residentCollaborationStates.get(residentId) || {};
        residentCollaborationStates.set(residentId, {
            ...current,
            enabled: previous,
            loading: false,
            error: "Permission change failed: " + error.message,
        });
        renderResidentList();
    } finally {
        collaborationControlInFlight.delete(residentId);
        renderResidentList();
    }
}

async function loadResidentDelegationDetails(residentId, delegationId) {
    if (residentDelegationDetailsLoading.has(delegationId)) return;
    residentDelegationDetailsLoading.add(delegationId);
    residentDelegationDetailErrors.delete(delegationId);
    renderResidentList();
    try {
        const url = API_BASE_URL + "/residents/" + encodeURIComponent(residentId) +
            "/delegations/" + encodeURIComponent(delegationId);
        const response = await apiFetch(url, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || "Could not load delegation details");
        }
        residentDelegationDetails.set(delegationId, result.data);
    } catch (error) {
        residentDelegationDetailErrors.set(delegationId, error.message || "Detail inspection failed");
    } finally {
        residentDelegationDetailsLoading.delete(delegationId);
        renderResidentList();
    }
}

function appendDelegationDetailField(container, label, value) {
    if (value === undefined || value === null || value === "") return;
    const field = document.createElement("div");
    field.className = "resident-delegation-detail-field";
    const name = document.createElement("strong");
    name.textContent = label;
    const content = document.createElement("div");
    content.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    field.append(name, content);
    container.appendChild(field);
}

function appendResidentDelegationDetails(container, delegation) {
    const details = document.createElement("div");
    details.className = "resident-delegation-details";
    appendDelegationDetailField(details, "Objective", delegation.objective);
    appendDelegationDetailField(details, "Expected deliverable", delegation.expected_deliverable);
    appendDelegationDetailField(details, "Bounded context supplied by requester", delegation.request_context);
    appendDelegationDetailField(details, "Current status", statusLabel(delegation.status));
    appendDelegationDetailField(details, "Outcome", delegation.outcome);
    appendDelegationDetailField(details, "Latest progress", delegation.progress);
    appendDelegationDetailField(details, "Clarification", delegation.clarification);
    appendDelegationDetailField(details, "Returned result", delegation.result);
    if (Array.isArray(delegation.result_references) && delegation.result_references.length) {
        appendDelegationDetailField(details, "Result references", delegation.result_references.join("\\n"));
    }
    appendDelegationDetailField(details, "Created", delegation.created_at);
    appendDelegationDetailField(details, "Accepted", delegation.accepted_at);
    appendDelegationDetailField(details, "Returned", delegation.returned_at);
    appendDelegationDetailField(details, "Last updated", delegation.updated_at);
    appendDelegationDetailField(details, "Originating private turn", delegation.originating_turn_id);
    appendDelegationDetailField(details, "Originating tool call", delegation.originating_call_id);

    const eventsHeading = document.createElement("h5");
    eventsHeading.textContent = "Immutable event history";
    details.appendChild(eventsHeading);
    const events = Array.isArray(delegation.events) ? delegation.events : [];
    if (!events.length) {
        details.appendChild(document.createTextNode("No event history was returned."));
    } else {
        const list = document.createElement("ol");
        list.className = "resident-delegation-events";
        for (const event of events) {
            const item = document.createElement("li");
            const actor = residents.find(row => row.id === event.actor_resident_id)?.name ||
                event.actor_resident_id || "House";
            const heading = document.createElement("strong");
            heading.textContent = statusLabel(event.event_type) + " · " + actor;
            const time = document.createElement("time");
            time.textContent = event.created_at || "";
            item.append(heading, time);
            if (event.details && Object.keys(event.details).length) {
                const payload = document.createElement("pre");
                payload.textContent = JSON.stringify(event.details, null, 2);
                item.appendChild(payload);
            }
            list.appendChild(item);
        }
        details.appendChild(list);
    }
    container.appendChild(details);
}

function appendResidentCollaborationControls(residentItem, resident) {
    const state = residentCollaborationStates.get(resident.id) || null;
    const wrapper = document.createElement("section");
    wrapper.className = "resident-collaboration-panel";
    wrapper.setAttribute("aria-label", "Resident collaboration and delegation");
    wrapper.addEventListener("click", event => event.stopPropagation());

    const heading = document.createElement("div");
    heading.className = "resident-collaboration-heading";
    const title = document.createElement("strong");
    title.textContent = "Collaboration & delegation";
    heading.appendChild(title);
    const toggleLabel = document.createElement("label");
    toggleLabel.className = "resident-collaboration-grant";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = state?.enabled === true;
    checkbox.disabled = !state || state.loading || collaborationControlInFlight.has(resident.id);
    checkbox.setAttribute("aria-label", "Allow " + (resident.name || "this resident") + " to collaborate with other residents");
    const toggleText = document.createElement("span");
    toggleText.textContent = "Allow resident-to-resident delegation";
    toggleLabel.append(checkbox, toggleText);
    heading.appendChild(toggleLabel);
    wrapper.appendChild(heading);

    const note = document.createElement("p");
    note.className = "resident-collaboration-help";
    note.textContent = "Both residents need this owner-granted permission. Recipients still decide whether to accept, decline, or ask for clarification.";
    wrapper.appendChild(note);
    const permissionStatus = document.createElement("p");
    permissionStatus.className = "resident-collaboration-status";
    permissionStatus.setAttribute("role", "status");
    permissionStatus.textContent = state?.loading
        ? "Loading collaboration state…"
        : state?.error || (state?.enabled ? "Permission enabled." : "Permission disabled.");
    wrapper.appendChild(permissionStatus);
    checkbox.addEventListener("change", () => void updateResidentCollaborationGrant(resident.id, checkbox));

    const records = Array.isArray(state?.delegations) ? state.delegations : [];
    const sectionHeading = document.createElement("div");
    sectionHeading.className = "resident-delegation-list-heading";
    sectionHeading.textContent = "Delegation requests · " + records.length;
    wrapper.appendChild(sectionHeading);

    if (state?.loading && !records.length) {
        wrapper.appendChild(document.createTextNode("Loading delegation summaries…"));
    } else if (state?.error && !records.length) {
        const error = document.createElement("p");
        error.className = "resident-collaboration-error";
        error.textContent = "Could not load delegation summaries: " + state.error;
        wrapper.appendChild(error);
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "resident-delegation-detail-button";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => void refreshResidentCollaboration(resident.id));
        wrapper.appendChild(retry);
    } else if (!records.length) {
        const empty = document.createElement("p");
        empty.className = "resident-collaboration-empty";
        empty.textContent = state?.enabled
            ? "No delegation requests yet."
            : "Grant collaboration to this resident and another resident to enable delegation. Existing history remains available here.";
        wrapper.appendChild(empty);
    } else {
        for (const record of records) {
            const outgoing = record.requester_resident_id === resident.id;
            const counterpartId = outgoing ? record.recipient_resident_id : record.requester_resident_id;
            const counterpart = residents.find(row => row.id === counterpartId)?.name || counterpartId;
            const card = document.createElement("article");
            card.className = "resident-delegation-summary";
            const top = document.createElement("div");
            top.className = "resident-delegation-summary-top";
            const direction = document.createElement("span");
            direction.textContent = (outgoing ? "Sent to " : "Received from ") + counterpart;
            const status = document.createElement("span");
            status.className = "resident-delegation-status " + (record.status || "unknown");
            status.textContent = statusLabel(record.status);
            top.append(direction, status);
            const objective = document.createElement("p");
            objective.className = "resident-delegation-objective";
            objective.textContent = record.objective_summary || "Delegation request";
            const updated = document.createElement("time");
            updated.className = "resident-delegation-updated";
            updated.textContent = "Updated " + (record.updated_at || record.created_at || "date unavailable");
            const detailButton = document.createElement("button");
            detailButton.type = "button";
            detailButton.className = "resident-delegation-detail-button";
            const detailKey = residentDelegationDetailKey(resident.id, record.id);
            const open = residentDelegationDetailsOpen.has(detailKey);
            detailButton.textContent = open ? "Hide full details" : "View full details";
            detailButton.setAttribute("aria-expanded", String(open));
            detailButton.addEventListener("click", () => {
                if (residentDelegationDetailsOpen.has(detailKey)) {
                    residentDelegationDetailsOpen.delete(detailKey);
                    renderResidentList();
                    return;
                }
                residentDelegationDetailsOpen.add(detailKey);
                renderResidentList();
                if (!residentDelegationDetails.has(record.id)) {
                    void loadResidentDelegationDetails(resident.id, record.id);
                }
            });
            card.append(top, objective, updated, detailButton);
            if (open) {
                if (residentDelegationDetailsLoading.has(record.id)) {
                    const loading = document.createElement("p");
                    loading.className = "resident-delegation-detail-state";
                    loading.textContent = "Loading full delegation record…";
                    card.appendChild(loading);
                } else if (residentDelegationDetailErrors.has(record.id)) {
                    const error = document.createElement("p");
                    error.className = "resident-delegation-detail-state";
                    error.textContent = "Could not load full details: " + residentDelegationDetailErrors.get(record.id);
                    const retry = document.createElement("button");
                    retry.type = "button";
                    retry.className = "resident-delegation-detail-button";
                    retry.textContent = "Retry details";
                    retry.addEventListener("click", () => void loadResidentDelegationDetails(resident.id, record.id));
                    card.append(error, retry);
                } else if (residentDelegationDetails.has(record.id)) {
                    appendResidentDelegationDetails(card, residentDelegationDetails.get(record.id));
                }
            }
            wrapper.appendChild(card);
        }
    }
    residentItem.appendChild(wrapper);
}

function appendResidentWorkRunControls(residentItem, resident) {
    const runs = residentWorkRunStates.get(resident.id)?.runs || [];
    const visibleRuns = runs.filter(run =>
        ["queued", "running", "paused", "blocked_uncertain"].includes(run.status)
    ).concat(runs.filter(run =>
        ["completed", "failed", "cancelled", "expired"].includes(run.status)
    ).slice(0, 2));
    if (!visibleRuns.length) {
        residentWorkRunsOpen.delete(resident.id);
        return;
    }

    const blockedCount = visibleRuns.filter(run => run.status === "blocked_uncertain").length;
    const panelId = `resident-work-runs-${resident.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const wrapper = document.createElement("div");
    wrapper.className = "resident-work-runs";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "resident-work-recovery-toggle";
    const open = residentWorkRunsOpen.has(resident.id);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-controls", panelId);
    toggle.textContent = `Long-running work · ${visibleRuns.length}${blockedCount ? ` · ${blockedCount} need review` : ""}`;
    if (blockedCount) toggle.classList.add("resident-work-recovery-attention");
    toggle.addEventListener("click", event => {
        event.stopPropagation();
        const nextOpen = !residentWorkRunsOpen.has(resident.id);
        if (nextOpen) residentWorkRunsOpen.add(resident.id);
        else residentWorkRunsOpen.delete(resident.id);
        toggle.setAttribute("aria-expanded", String(nextOpen));
        panel.hidden = !nextOpen;
    });
    wrapper.appendChild(toggle);

    const panel = document.createElement("section");
    panel.id = panelId;
    panel.className = "resident-work-runs-panel";
    panel.hidden = !open;
    panel.setAttribute("aria-label", "Long-running work runs");
    panel.addEventListener("click", event => event.stopPropagation());

    for (const run of visibleRuns) {
        const card = document.createElement("article");
        card.className = `resident-work-run ${run.status}`;
        const heading = document.createElement("strong");
        heading.textContent = run.title || "Long-running work";
        card.appendChild(heading);

        const status = document.createElement("div");
        status.className = "resident-work-run-status";
        status.textContent = run.status === "blocked_uncertain"
            ? "Blocked · outcome needs reconciliation"
            : run.status.replaceAll("_", " ");
        card.appendChild(status);

        const deadline = parseHouseUiTimestamp(run.deadline_at)
            ? formatHouseUiDateTime(run.deadline_at) : "Unknown";
        const meta = document.createElement("div");
        meta.className = "resident-work-run-meta";
        meta.textContent = `Slices completed: ${Number(run.completed_slices) || 0} · Deadline: ${deadline}`;
        card.appendChild(meta);
        if (run.next_action) {
            const next = document.createElement("div");
            next.className = "resident-work-run-meta";
            next.textContent = `Next: ${run.next_action}`;
            card.appendChild(next);
        }
        if (run.error) {
            const error = document.createElement("div");
            error.className = "resident-work-run-meta";
            error.textContent = run.error;
            card.appendChild(error);
        }

        const actions = document.createElement("div");
        actions.className = "resident-work-run-actions";
        const busy = workRunControlInFlight.has(resident.id);
        const addAction = (action, label, title) => {
            const button = document.createElement("button");
            button.type = "button";
            button.dataset.residentWorkRunAction = "true";
            button.textContent = label;
            button.title = title;
            button.disabled = busy;
            button.addEventListener("click", event => {
                event.stopPropagation();
                void controlResidentWorkRun(resident.id, run, action);
            });
            actions.appendChild(button);
        };
        if (["queued", "running", "paused"].includes(run.status)) {
            const interject = document.createElement("button");
            interject.type = "button";
            interject.dataset.residentWorkRunAction = "true";
            interject.textContent = "Interject";
            interject.title = run.status === "paused"
                ? "Queue guidance for the next slice after this work run is resumed."
                : "Add guidance for the next slice. The current slice is allowed to finish.";
            interject.disabled = busy;
            interject.addEventListener("click", event => {
                event.stopPropagation();
                void interjectResidentWorkRun(resident.id, run);
            });
            actions.appendChild(interject);
        }
        if (["queued", "running"].includes(run.status)) {
            addAction("pause", "Pause", "Finish the current bounded slice, then pause this work run.");
            addAction("cancel", "Cancel", "Cancel this run and attempt to stop its active slice.");
        } else if (run.status === "paused") {
            addAction("resume", "Resume", "Resume this run from its latest durable checkpoint.");
            addAction("cancel", "Cancel", "Cancel this paused work run.");
        } else if (run.status === "blocked_uncertain") {
            const note = document.createElement("div");
            note.className = "resident-work-run-meta";
            note.textContent = run.recovery_requires_owner_attestation === true
                ? "House cannot safely reconcile this work run from its durable lease/turn records. No automatic retry is allowed; owner review must verify provider state."
                : "Automatic resume is disabled because a prior operation may have an unresolved provider or tool outcome. Review interrupted work before continuing.";
            actions.appendChild(note);
            if (run.recovery_requires_owner_attestation === true) {
                const residentState = residentLifecycleStates.get(resident.id) || {};
                const residentPaused = residentState.owner_paused === true || residentState.system_paused === true;
                const addRecoveryDecision = (decision, label, title) => {
                    const button = document.createElement("button");
                    button.type = "button";
                    button.dataset.residentWorkRunAction = "true";
                    button.dataset.residentPauseRequired = "true";
                    button.dataset.residentPauseTitle = title;
                    button.textContent = label;
                    button.title = residentPaused ? title : "Pause the resident or wait for a House safety hold before reviewing this structural recovery hold.";
                    button.disabled = busy || !residentPaused;
                    button.addEventListener("click", event => {
                        event.stopPropagation();
                        void reconcileResidentWorkRunRecovery(resident.id, run, decision);
                    });
                    actions.appendChild(button);
                };
                addRecoveryDecision(
                    "confirmed_provider_idle",
                    "I verified the provider is idle",
                    "Record an explicit owner attestation after independently verifying that the provider is no longer processing this work run.",
                );
                addRecoveryDecision(
                    "unable_to_determine",
                    "Cannot determine yet",
                    "Record that provider state cannot currently be determined; the work run remains blocked.",
                );
                addRecoveryDecision(
                    "deferred",
                    "Defer review",
                    "Record that you are deferring structural recovery review; the work run remains blocked.",
                );
            }
        }
        if (actions.childElementCount) card.appendChild(actions);
        panel.appendChild(card);
    }

    wrapper.appendChild(panel);
    residentItem.appendChild(wrapper);
}

async function interjectResidentWorkRun(residentId, run) {
    const content = window.prompt("Send guidance to incorporate at the next safe work-run boundary (up to 2000 characters):", "");
    if (content === null || !content.trim()) return;
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-runs/${encodeURIComponent(run.id)}/interjections`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content: content.trim() }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not queue interjection");
        await refreshResidentWorkRuns(residentId);
        renderResidentList();
        window.alert("Interjection queued. The current slice will finish; The resident will receive your guidance in the next slice.");
    } catch (error) {
        window.alert(`Could not interject: ${error.message}`);
    }
}

async function controlResidentWorkRun(residentId, run, action) {
    if (workRunControlInFlight.has(residentId)) return;
    if (action === "cancel" &&
        !window.confirm("Cancel this long-running work run? The current bounded slice will be asked to stop; an uncertain provider outcome will block further work.")) return;
    workRunControlInFlight.add(residentId);
    renderResidentList();
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-runs/${encodeURIComponent(run.id)}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || `Could not ${action} work run`);
        }
        await refreshResidentWorkRuns(residentId);
        await refreshResidentLifecycles();
    } catch (error) {
        window.alert(`Could not ${action} work run: ${error.message}`);
    } finally {
        workRunControlInFlight.delete(residentId);
        renderResidentList();
    }
}

async function reconcileResidentWorkRunRecovery(residentId, run, decision) {
    if (workRunControlInFlight.has(residentId)) return;
    if (decision === "confirmed_provider_idle" &&
        !window.confirm("Have you independently verified that no provider operation from this work run is still processing? House has placed this run on hold because its durable recovery records are ambiguous. It cannot verify provider state automatically.")) return;
    const evidenceNote = window.prompt(
        decision === "confirmed_provider_idle"
            ? "Record how you verified the provider is idle (up to 4000 characters):"
            : decision === "unable_to_determine"
                ? "Record why provider state cannot currently be determined:"
                : "Record why you are deferring this work-run recovery review:",
    );
    if (typeof evidenceNote !== "string" || !evidenceNote.trim()) return;
    workRunControlInFlight.add(residentId);
    renderResidentList();
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-runs/${encodeURIComponent(run.id)}/recovery`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    decision,
                    ...(decision === "confirmed_provider_idle" ? { confirmation: "I_VERIFIED_PROVIDER_IDLE" } : {}),
                    evidence_note: evidenceNote.trim(),
                }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            const blockers = result.data?.provider_outcomes?.length || result.data?.capability_outcomes?.length;
            throw new Error(result.error || (blockers ? "Resolve the listed turn-linked outcomes in Interrupted work first." : "Work-run recovery review failed"));
        }
        await Promise.all([
            refreshResidentWorkRuns(residentId),
            refreshResidentLifecycles(),
            refreshResidentWorkRecovery(residentId),
        ]);
        if (decision === "confirmed_provider_idle") {
            window.alert("Owner review recorded. The work run is now paused, and the resident remains paused. Resume the run deliberately after clearing the resident pause.");
        } else {
            window.alert("Owner review recorded. The structural safety hold remains in place.");
        }
    } catch (error) {
        window.alert(`Could not review structural work-run recovery: ${error.message}`);
    } finally {
        workRunControlInFlight.delete(residentId);
        renderResidentList();
    }
}

function classifyResidentRecoveryRecord(record) {
    const calls = record.tool_calls || [];
    if (record.provider_outcome_uncertain === true || record.provider_recovery ||
        record.turn?.outcome_uncertain === true ||
        record.turn?.status === "uncertain" ||
        calls.some(call => ["failed", "uncertain", "executing"].includes(call.status) &&
            call.owner_review_required && !call.owner_review_resolved)) {
        return { key: "uncertain", label: "Outcome uncertain", needs_attention: true };
    }
    if (record.resident_provider_outcome_hold === true && record.provider_outcome_uncertain !== true) {
        return { key: "review", label: "Waiting on other provider reviews", needs_attention: false };
    }
    if (record.resident_capability_outcome_hold === true) {
        return { key: "review", label: "Waiting on other capability reviews", needs_attention: false };
    }
    if (record.blockers?.length ||
        calls.some(call => call.owner_review_required && !call.owner_review_resolved)) {
        return { key: "review", label: "Review needed", needs_attention: true };
    }
    return { key: "preserved", label: "Checkpoint preserved", needs_attention: false };
}

function appendResidentWorkRecoveryControls(residentItem, resident) {
    const recovery = residentWorkRecoveryStates.get(resident.id);
    const allRecords = recovery?.items || [];
    const records = allRecords.filter(record => record.defer_display_until_owner_work_settles !== true);
    const capabilityOutcomes = recovery?.capability_outcomes || [];
    const providerOutcomes = recovery?.provider_outcomes || [];
    const standaloneProviderOutcomes = getStandaloneProviderOutcomes(allRecords, providerOutcomes);
    const standaloneCapabilityOutcomes = getStandaloneCapabilityOutcomes(allRecords, capabilityOutcomes);
    const itemCount = records.length + standaloneProviderOutcomes.length + standaloneCapabilityOutcomes.length;
    if (!itemCount) {
        residentWorkRecoveryOpen.delete(resident.id);
        return;
    }

    const attentionCount = records.filter(record =>
        classifyResidentRecoveryRecord(record).needs_attention === true
    ).length + standaloneProviderOutcomes.length + standaloneCapabilityOutcomes.length;
    const panelId = `resident-work-recovery-${resident.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const wrapper = document.createElement("div");
    wrapper.className = "resident-work-recovery";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "resident-work-recovery-toggle";
    toggle.setAttribute("aria-expanded", String(residentWorkRecoveryOpen.has(resident.id)));
    toggle.setAttribute("aria-controls", panelId);
    toggle.setAttribute("aria-label",
        `Recovery: ${itemCount} item${itemCount === 1 ? "" : "s"}` +
        (attentionCount ? `; ${attentionCount} need attention` : ""));
    toggle.title = attentionCount
        ? `${itemCount} recovery item(s); ${attentionCount} need attention`
        : `${itemCount} preserved recovery item(s)`;
    const icon = document.createElement("span");
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "▤";
    const count = document.createElement("span");
    count.className = "resident-work-recovery-count";
    count.textContent = String(itemCount);
    toggle.append(icon, count);
    if (attentionCount) {
        const attention = document.createElement("span");
        attention.className = "resident-work-recovery-attention";
        attention.textContent = `${attentionCount} need attention`;
        toggle.appendChild(attention);
    }
    toggle.addEventListener("click", event => {
        event.stopPropagation();
        const open = !residentWorkRecoveryOpen.has(resident.id);
        if (open) residentWorkRecoveryOpen.add(resident.id);
        else residentWorkRecoveryOpen.delete(resident.id);
        const expanded = String(open);
        toggle.setAttribute("aria-expanded", expanded);
        panel.hidden = !open;
    });
    wrapper.appendChild(toggle);

    const panel = document.createElement("section");
    panel.id = panelId;
    panel.className = "resident-work-recovery-panel";
    panel.hidden = !residentWorkRecoveryOpen.has(resident.id);
    panel.setAttribute("aria-label", "Interrupted work details");
    panel.addEventListener("click", event => event.stopPropagation());
    appendLegacyProviderBatchReview(panel, resident.id, providerOutcomes);

    const waitingCheckpoints = records.filter(record =>
        record.resident_capability_outcome_hold === true
    );
    if (waitingCheckpoints.length) {
        const remaining = Math.max(...waitingCheckpoints.map(record =>
            Number(record.resident_capability_outcomes_remaining) || 0
        ));
        const notice = document.createElement("div");
        notice.className = "resident-work-recovery-meta";
        notice.textContent = `${waitingCheckpoints.length} checkpoint${waitingCheckpoints.length === 1 ? " is" : "s are"} also blocked by ${remaining} other capability outcome${remaining === 1 ? "" : "s"}. Review the operation cards above; any unresolved call shown inside a checkpoint still needs its own review.`;
        panel.appendChild(notice);
    }
    appendCapabilityRecoveryGroups(panel, resident.id, standaloneCapabilityOutcomes);

    if (records.length) {
        const checkpointHeading = document.createElement("strong");
        checkpointHeading.textContent = `Interrupted checkpoints · ${records.length}`;
        panel.appendChild(checkpointHeading);
    }
    for (const record of records) {
        const classification = classifyResidentRecoveryRecord(record);
        const card = document.createElement("article");
        card.className = `resident-work-recovery-record ${classification.key}`;
        const heading = document.createElement("strong");
        heading.textContent = record.checkpoint?.intent || "Interrupted work checkpoint";
        card.appendChild(heading);
        const identity = document.createElement("div");
        identity.className = "resident-work-recovery-meta";
        identity.textContent = `Checkpoint ${record.checkpoint?.id || "unknown"} · work item ${record.work_item?.id || "unknown"}`;
        card.appendChild(identity);

        const state = document.createElement("div");
        state.className = "resident-work-recovery-state";
        state.textContent = classification.label;
        card.appendChild(state);
        if (record.resident_provider_outcome_hold === true && record.provider_outcome_uncertain !== true) {
            const waiting = document.createElement("div");
            waiting.className = "resident-work-recovery-meta";
            const remaining = Number(record.resident_provider_outcomes_remaining) || 0;
            waiting.textContent = record.turn?.owner_confirmed_provider_idle === true
                ? `This checkpoint's provider outcome is confirmed idle. ${remaining} other provider outcome${remaining === 1 ? ' remains' : 's remain'} before any checkpoint can continue.`
                : `This checkpoint is waiting on ${remaining} other unresolved provider outcome${remaining === 1 ? '' : 's'} before any checkpoint can continue.`;
            card.appendChild(waiting);
        }
        if (record.checkpoint?.next_action) {
            const next = document.createElement("div");
            next.className = "resident-work-recovery-meta";
            next.textContent = `Next: ${record.checkpoint.next_action}`;
            card.appendChild(next);
        }
        const checkpointEvidence = {
            completed_steps: record.checkpoint?.completed_steps || [],
            findings: record.checkpoint?.findings || [],
            unresolved_questions: record.checkpoint?.unresolved_questions || [],
        };
        if (checkpointEvidence.completed_steps.length || checkpointEvidence.findings.length ||
            checkpointEvidence.unresolved_questions.length) {
            const details = document.createElement("details");
            details.style.cssText = "margin-top:6px;font-size:.75rem";
            const summary = document.createElement("summary");
            summary.textContent = "Checkpoint findings and remaining questions";
            const pre = document.createElement("pre");
            pre.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto";
            pre.textContent = JSON.stringify(checkpointEvidence, null, 2);
            details.append(summary, pre);
            card.appendChild(details);
        }
        if (record.turn) {
            const turn = document.createElement("div");
            turn.className = "resident-work-recovery-meta";
            turn.textContent = record.turn.owner_confirmed_provider_idle === true
                ? `Original turn: ${record.turn.status} · Provider idle confirmed by owner`
                : `Original turn: ${record.turn.status}${record.turn.error ? ` · ${record.turn.error}` : ""}`;
            card.appendChild(turn);
        }
        if (record.provider_recovery) {
            appendProviderRecoveryCard(card, resident.id, record.provider_recovery);
        }
        for (const call of record.tool_calls || []) {
            const callRow = document.createElement("div");
            callRow.className = "resident-work-recovery-call";
            const callLabel = document.createElement("div");
            callLabel.textContent = `${call.capability} · ${call.status}${call.effect_class === "house_mutation" ? " · House mutation" : ""}`;
            callRow.appendChild(callLabel);
            const evidenceDetails = document.createElement("details");
            evidenceDetails.style.cssText = "margin-top:5px;font-size:.75rem";
            const evidenceSummary = document.createElement("summary");
            evidenceSummary.textContent = "Arguments and recorded result";
            const evidencePre = document.createElement("pre");
            evidencePre.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto";
            evidencePre.textContent = JSON.stringify({
                arguments: call.arguments ?? {},
                result: call.result ?? null,
                error: call.error ?? null,
            }, null, 2);
            evidenceDetails.append(evidenceSummary, evidencePre);
            callRow.appendChild(evidenceDetails);
            if (call.latest_owner_review) {
                const prior = document.createElement("div");
                prior.className = "resident-work-recovery-meta";
                prior.textContent = `Latest owner review: ${call.latest_owner_review.decision} — ${call.latest_owner_review.evidence_note}`;
                callRow.appendChild(prior);
            }
            if (call.owner_review_required && !call.owner_review_resolved &&
                ["failed", "uncertain", "executing"].includes(call.status)) {
                const reviewButtons = document.createElement("div");
                reviewButtons.className = "resident-work-recovery-actions";
                for (const [decision, label] of [
                    ["confirmed_applied", "Confirmed applied"],
                    ["confirmed_not_applied", "Confirmed not applied"],
                    ["unable_to_determine", "Can't determine"],
                    ["deferred", "Defer review"],
                ]) {
                    const button = document.createElement("button");
                    button.type = "button";
                    button.textContent = label;
                    button.disabled = !record.can_review_tool_calls || recoveryActionInFlight.has(resident.id);
                    button.title = "Owner reconciliation is available only after the originating turn and work lease have settled.";
                    button.addEventListener("click", event => {
                        event.stopPropagation();
                        void reviewResidentRecoveryToolCall(resident.id, record, call, decision);
                    });
                    reviewButtons.appendChild(button);
                }
                callRow.appendChild(reviewButtons);
            }
            card.appendChild(callRow);
        }
        const visibleBlockers = (record.blockers || []).filter(blocker =>
            !(record.resident_capability_outcome_hold === true &&
                /other capability outcome.*need owner review before any checkpoint can continue/i.test(blocker))
        );
        if (visibleBlockers.length) {
            const blockers = document.createElement("div");
            blockers.className = "resident-work-recovery-blockers";
            blockers.textContent = visibleBlockers.join(" ");
            card.appendChild(blockers);
        }

        const actions = document.createElement("div");
        actions.className = "resident-work-recovery-actions";
        const resume = document.createElement("button");
        resume.type = "button";
        resume.textContent = "Continue this checkpoint once";
        resume.disabled = !record.safe_to_continue || recoveryActionInFlight.has(resident.id);
        resume.title = "Creates one new bounded continuation and runs only that item. The resident stays owner-paused; unrelated work remains queued.";
        resume.addEventListener("click", event => {
            event.stopPropagation();
            void continueResidentWorkFromCheckpoint(resident.id, record);
        });
        actions.appendChild(resume);
        const archive = document.createElement("button");
        archive.type = "button";
        archive.textContent = "Close as reviewed";
        archive.disabled = record.safe_to_archive !== true || recoveryActionInFlight.has(resident.id);
        archive.title = record.safe_to_archive === true
            ? "Close this reviewed checkpoint without another inference cycle. Its audit history is preserved."
            : (record.archive_blockers || []).join(" ") || "Checkpoint closure is not currently available.";
        archive.addEventListener("click", event => {
            event.stopPropagation();
            void archiveResidentWorkCheckpoint(resident.id, record);
        });
        actions.appendChild(archive);
        const archiveOnlyBlockers = (record.archive_blockers || []).filter(blocker =>
            !(record.blockers || []).includes(blocker)
        );
        if (record.safe_to_archive !== true && archiveOnlyBlockers.length) {
            const archiveNotice = document.createElement("div");
            archiveNotice.className = "resident-work-recovery-meta";
            archiveNotice.textContent = `Cannot close as reviewed yet: ${archiveOnlyBlockers.join(" ")}`;
            card.appendChild(archiveNotice);
        }
        card.appendChild(actions);
        panel.appendChild(card);
    }

    for (const providerRecovery of standaloneProviderOutcomes) {
        appendProviderRecoveryCard(panel, resident.id, providerRecovery);
    }
    wrapper.appendChild(panel);
    residentItem.appendChild(wrapper);
}

function appendLegacyProviderBatchReview(container, residentId, providerOutcomes) {
    const eligible = (providerOutcomes || []).filter(record =>
        record.legacy_untracked_dispatch === true &&
        (record.attempts || []).length === 0 &&
        record.can_reconcile === true
    );
    if (!eligible.length) return;
    const card = document.createElement("section");
    card.className = "resident-work-recovery-record review";
    const heading = document.createElement("strong");
    heading.textContent = `Legacy provider reviews · ${eligible.length} remaining`;
    const explanation = document.createElement("div");
    explanation.className = "resident-work-recovery-meta";
    explanation.textContent = "These interrupted turns predate House’s per-request provider journal. You can record one owner confirmation for this group. This does not include newer journaled requests.";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Confirm provider idle for all ${eligible.length} legacy turn${eligible.length === 1 ? "" : "s"}`;
    button.disabled = recoveryActionInFlight.has(residentId);
    button.addEventListener("click", event => {
        event.stopPropagation();
        void reconcileResidentLegacyProviderOutcomes(residentId, eligible);
    });
    card.append(heading, explanation, button);
    container.appendChild(card);
}

async function reconcileResidentLegacyProviderOutcomes(residentId, eligible) {
    if (recoveryActionInFlight.has(residentId) || !Array.isArray(eligible) || !eligible.length) return;
    const count = eligible.length;
    if (!window.confirm(
        `This will record your provider-idle confirmation for all ${count} remaining legacy interrupted turns. These turns have no per-request provider journal; newer journaled requests are excluded. Have you verified that the provider is idle now?`
    )) return;
    const note = window.prompt(
        "Record how you verified that the provider is idle:",
        "Verified that Ollama has no active inference requests.",
    );
    if (typeof note !== "string" || !note.trim()) return;
    recoveryActionInFlight.add(residentId);
    renderResidentList();
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/runtime-recovery/reconcile-legacy`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    turn_ids: eligible.map(record => record.turn_id),
                    confirmation: "I_VERIFIED_PROVIDER_IDLE",
                    evidence_note: note.trim(),
                }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Legacy provider recovery failed");
        await refreshResidentWorkRecovery(residentId);
        if (typeof refreshResidentWorkRuns === "function") await refreshResidentWorkRuns(residentId).catch(() => {});
        const remaining = Number(result.data?.provider_outcomes_remaining || 0) +
            Number(result.data?.capability_outcomes_remaining || 0);
        window.alert(
            `Recorded provider-idle confirmation for ${Number(result.data?.resolved_count) || count} legacy turns. ${remaining ? `${remaining} other unresolved outcome(s) still block continuation.` : "The provider safety hold is clear. The resident remains paused."}`
        );
    } catch (error) {
        window.alert(`Could not reconcile legacy provider outcomes: ${error.message}`);
    } finally {
        recoveryActionInFlight.delete(residentId);
        renderResidentList();
    }
}

function appendProviderRecoveryCard(container, residentId, recovery) {
    const card = document.createElement("section");
    card.className = "resident-work-recovery-record uncertain";
    const title = document.createElement("strong");
    title.textContent = "Provider operation · owner review required";
    card.appendChild(title);
    const turnId = document.createElement("div");
    turnId.className = "resident-work-recovery-meta";
    turnId.textContent = `House turn ${String(recovery.turn_id || "unknown").slice(0, 8)}`;
    card.appendChild(turnId);
    const explanation = document.createElement("div");
    explanation.className = "resident-work-recovery-meta";
    explanation.textContent = "House stopped consuming the stream, but cannot ask Ollama to prove that backend generation ended.";
    card.appendChild(explanation);
    for (const attempt of recovery.attempts || []) {
        const detail = document.createElement("div");
        detail.className = "resident-work-recovery-meta";
        detail.textContent = `${attempt.provider_id}/${attempt.model_id} · ${attempt.status} · request ${attempt.request_id}`;
        card.appendChild(detail);
        if (attempt.latest_owner_review?.evidence_note) {
            const prior = document.createElement("div");
            prior.className = "resident-work-recovery-meta";
            prior.textContent = `Previous review: ${attempt.latest_owner_review.decision} — ${attempt.latest_owner_review.evidence_note}`;
            card.appendChild(prior);
        }
    }
    if (recovery.legacy_untracked_dispatch) {
        const legacy = document.createElement("div");
        legacy.className = "resident-work-recovery-meta";
        legacy.textContent = "Legacy turn has no per-request dispatch record; House is treating it as uncertain rather than guessing.";
        card.appendChild(legacy);
    }
    const hint = document.createElement("div");
    hint.className = "resident-work-recovery-meta";
    hint.textContent = recovery.can_reconcile
        ? "Only confirm after independently checking that the provider is no longer processing this request."
        : "A paused resident and settled House execution are required before reconciliation.";
    card.appendChild(hint);
    const actions = document.createElement("div");
    actions.className = "resident-work-recovery-actions";
    const refreshStatus = document.createElement("button");
    refreshStatus.type = "button";
    refreshStatus.textContent = "Refresh status";
    refreshStatus.disabled = recoveryActionInFlight.has(residentId);
    refreshStatus.title = "Recheck whether House execution has fully drained and provider review can proceed.";
    refreshStatus.addEventListener("click", async event => {
        event.stopPropagation();
        refreshStatus.disabled = true;
        try {
            await refreshResidentWorkRecovery(residentId);
            renderResidentList();
        } catch (error) {
            showSystemMessage(`Could not refresh provider recovery status: ${error.message}`);
            refreshStatus.disabled = false;
        }
    });
    actions.appendChild(refreshStatus);
    const addAction = (decision, label) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.disabled = !recovery.can_reconcile || recoveryActionInFlight.has(residentId);
        button.addEventListener("click", event => {
            event.stopPropagation();
            void reconcileResidentProviderOutcome(residentId, recovery, decision);
        });
        actions.appendChild(button);
    };
    addAction("confirmed_provider_idle", "I verified the provider is idle");
    addAction("unable_to_determine", "Cannot determine yet");
    addAction("deferred", "Defer review");
    card.appendChild(actions);
    container.appendChild(card);
}

async function reconcileResidentProviderOutcome(residentId, recovery, decision) {
    if (recoveryActionInFlight.has(residentId)) return;
    if (decision === "confirmed_provider_idle" &&
        !window.confirm("Have you independently verified that the provider is no longer processing this interrupted request? House cannot verify this automatically.")) return;
    const note = window.prompt(
        decision === "confirmed_provider_idle"
            ? "Record how you verified the provider is idle:"
            : "Record why the provider remains unresolved or why you are deferring review:",
    );
    if (typeof note !== "string" || !note.trim()) return;
    recoveryActionInFlight.add(residentId);
    renderResidentList();
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/runtime-recovery/reconcile`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    turn_id: recovery.turn_id,
                    decision,
                    ...(decision === "confirmed_provider_idle" ? { confirmation: "I_VERIFIED_PROVIDER_IDLE" } : {}),
                    evidence_note: note.trim(),
                }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Provider recovery review failed");
        await refreshResidentWorkRecovery(residentId);
        if (typeof refreshResidentWorkRuns === "function") await refreshResidentWorkRuns(residentId).catch(() => {});
        const remaining = Number(result.data?.provider_outcomes_remaining || 0) +
            Number(result.data?.capability_outcomes_remaining || 0);
        window.alert(decision === "confirmed_provider_idle"
            ? (remaining ? "Provider idle was recorded. Other unresolved outcomes still block new work." : "Provider idle was recorded. The resident remains paused.")
            : "Your review was recorded. The provider safety hold remains in place.");
    } catch (error) {
        window.alert(`Could not reconcile provider outcome: ${error.message}`);
    } finally {
        recoveryActionInFlight.delete(residentId);
        renderResidentList();
    }
}

function appendCapabilityRecoveryGroups(container, residentId, outcomes) {
    if (!Array.isArray(outcomes) || outcomes.length === 0) return;
    const section = document.createElement("section");
    section.className = "resident-work-recovery-record review";
    const heading = document.createElement("strong");
    heading.textContent = `Other operations needing review · ${outcomes.length}`;
    section.appendChild(heading);
    const explanation = document.createElement("div");
    explanation.className = "resident-work-recovery-meta";
    explanation.textContent = "These operations are not already shown inside the interrupted checkpoints. Only possible House changes without a confirmed outcome appear here; read-only calls and approvals that never ran are excluded.";
    section.appendChild(explanation);

    const groups = new Map();
    for (const outcome of outcomes) {
        const key = outcome.turn_id || "unknown";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(outcome);
    }
    for (const [turnId, items] of groups) {
        const group = document.createElement("div");
        group.className = "resident-work-recovery-group";
        const title = document.createElement("strong");
        title.textContent = `Turn ${String(turnId).slice(0, 8)} · ${items.length} operation${items.length === 1 ? "" : "s"}`;
        group.appendChild(title);
        for (const outcome of items) appendCapabilityRecoveryCard(group, residentId, outcome);
        section.appendChild(group);
    }
    container.appendChild(section);
}

function appendCapabilityRecoveryCard(container, residentId, outcome) {
    const card = document.createElement("section");
    card.className = "resident-work-recovery-record review";
    const heading = document.createElement("strong");
    heading.textContent = `Possible House change · ${outcome.call?.capability || "Unknown operation"}`;
    card.appendChild(heading);
    const detail = document.createElement("div");
    detail.className = "resident-work-recovery-meta";
    detail.textContent = `${outcome.call?.status || "unknown"} · ${outcome.call?.effect_class === "house_mutation" ? "May have changed House data" : "Effect type needs inspection"} · turn ${String(outcome.turn_id).slice(0, 8)}`;
    card.appendChild(detail);
    const explanation = document.createElement("div");
    explanation.className = "resident-work-recovery-meta";
    explanation.textContent = outcome.call?.status === "failed"
        ? "House reported a failure, but a partial change cannot be ruled out. Check the relevant House data before deciding."
        : "This operation started without a confirmed final result. Check the relevant House data before deciding whether it took effect.";
    card.appendChild(explanation);
    const evidence = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Operation details";
    const pre = document.createElement("pre");
    pre.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto";
    pre.textContent = JSON.stringify({
        arguments: outcome.call?.arguments ?? {},
        result: outcome.call?.result ?? null,
        error: outcome.call?.error ?? null,
        latest_owner_review: outcome.call?.latest_owner_review ?? null,
    }, null, 2);
    evidence.append(summary, pre);
    card.appendChild(evidence);
    const actions = document.createElement("div");
    actions.className = "resident-work-recovery-actions";
    for (const [decision, label] of [
        ["confirmed_applied", "Confirmed applied"],
        ["confirmed_not_applied", "Confirmed not applied"],
        ["unable_to_determine", "Can't determine"],
        ["deferred", "Defer review"],
    ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.disabled = !outcome.can_review_tool_calls || recoveryActionInFlight.has(residentId);
        button.addEventListener("click", event => {
            event.stopPropagation();
            const record = {
                turn: { id: outcome.turn_id, conversation_id: outcome.conversation_id },
                can_review_tool_calls: outcome.can_review_tool_calls,
            };
            void reviewResidentRecoveryToolCall(residentId, record, outcome.call, decision);
        });
        actions.appendChild(button);
    }
    card.appendChild(actions);
    container.appendChild(card);
}

async function reviewResidentRecoveryToolCall(residentId, record, call, decision) {
    if (recoveryActionInFlight.has(residentId)) return;
    const evidenceNote = window.prompt(
        `Record the evidence supporting “${decision}” for ${call.capability}. This is an audit note, not permission to replay the call.`,
    );
    if (typeof evidenceNote !== "string" || !evidenceNote.trim()) return;
    recoveryActionInFlight.add(residentId);
    try {
        const url = `${API_BASE_URL}/conversations/${encodeURIComponent(record.turn.conversation_id)}/turns/${encodeURIComponent(record.turn.id)}/tool-calls/${encodeURIComponent(call.call_id)}/reviews`;
        const response = await apiFetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision, evidence_note: evidenceNote.trim() }),
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Owner review could not be saved");
        await refreshResidentWorkRecovery(residentId);
    } catch (error) {
        window.alert(`Could not save owner review: ${error.message}`);
    } finally {
        recoveryActionInFlight.delete(residentId);
        renderResidentList();
    }
}

async function continueResidentWorkFromCheckpoint(residentId, record) {
    if (recoveryActionInFlight.has(residentId)) return;
    recoveryActionInFlight.add(residentId);
    renderResidentList();
    try {
        const url = `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/checkpoints/${encodeURIComponent(record.checkpoint.id)}/continue`;
        const response = await apiFetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            const blockers = result.data?.blockers?.join(" ") || result.error;
            throw new Error(blockers || "Checkpoint continuation failed");
        }
        await refreshResidentWorkRecovery(residentId);
        showSystemMessage(result.data?.run_once_authorized
            ? "One bounded continuation is authorized. The resident remains paused; unrelated work stays queued. The original turn and tool calls are never replayed."
            : "This checkpoint already has a continuation. No duplicate work was queued.");
    } catch (error) {
        showSystemMessage(`Could not continue from checkpoint: ${error.message}`);
    } finally {
        recoveryActionInFlight.delete(residentId);
        renderResidentList();
    }
}

async function archiveResidentWorkCheckpoint(residentId, record) {
    if (recoveryActionInFlight.has(residentId) || !record?.checkpoint?.id) return;
    recoveryActionInFlight.add(residentId);
    renderResidentList();
    try {
        const url = `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/checkpoints/${encodeURIComponent(record.checkpoint.id)}/archive`;
        const response = await apiFetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            const blockers = result.data?.blockers?.join(" ") || result.error;
            throw new Error(blockers || "Checkpoint closure failed");
        }
        await refreshResidentWorkRecovery(residentId);
        showSystemMessage(`Closed ${result.data?.archived_count || 1} checkpoint record(s). The audit history is preserved; no inference was started.`);
    } catch (error) {
        showSystemMessage(`Could not close checkpoint: ${error.message}`);
    } finally {
        recoveryActionInFlight.delete(residentId);
        renderResidentList();
    }
}

async function controlResidentLifecycle(residentId, action) {
    if (lifecycleControlInFlight.has(residentId)) return;
    if (action === "stop" && !window.confirm("Stop the resident's current autonomous work? The resident will remain paused by your explicit stop command. This will not page the Doctor. Any interrupted work may require review before retry.")) return;
    lifecycleControlInFlight.add(residentId);
    renderResidentList();
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/lifecycle`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action }),
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Lifecycle control failed");
        const refresh = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/lifecycle`, { cache: "no-store" });
        const refreshed = await refresh.json();
        if (!refresh.ok || !refreshed.success) throw new Error(refreshed.error || "Could not refresh lifecycle state");
        residentLifecycleStates.set(residentId, refreshed.data);
        await refreshResidentWorkRecovery(residentId).catch(error =>
            console.warn("Resident work recovery refresh failed:", error.message));
        if (action !== "resume") {
            showSystemMessage(action === "stop"
                ? "Resident stopped and paused by your explicit command. The Doctor is not paged for owner-requested pauses."
                : "Resident paused by you. This is an intentional owner pause; it does not page the Doctor.");
        }
    } catch (error) {
        window.alert(`Could not ${action} resident: ${error.message}`);
    } finally {
        lifecycleControlInFlight.delete(residentId);
        renderResidentList();
    }
}


const inferenceUsagePanel = document.getElementById("inferenceUsagePanel");
const inferenceUsageSummary = document.getElementById("inferenceUsageSummary");
const inferenceUsageToggle = document.getElementById("inferenceUsageToggle");
const inferenceUsageDetails = document.getElementById("inferenceUsageDetails");
const inferenceUsageMetrics = document.getElementById("inferenceUsageMetrics");
const inferenceUsageHistory = document.getElementById("inferenceUsageHistory");

inferenceUsageToggle?.addEventListener("click", () => {
    const expanded = inferenceUsageToggle.getAttribute("aria-expanded") !== "true";
    inferenceUsageToggle.setAttribute("aria-expanded", String(expanded));
    inferenceUsageToggle.textContent = expanded ? "Hide details" : "Details";
    inferenceUsageDetails.hidden = !expanded;
});
function formatUsageNumber(value) {
    return Number.isFinite(Number(value)) ? Number(value).toLocaleString() : "—";
}
function formatUsageDuration(value) {
    if (!Number.isFinite(Number(value)) || Number(value) <= 0) return "—";
    const ms = Number(value);
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}
const inferenceUsageMetricNodes = new Map();
const inferenceUsageRows = new Map();
let inferenceUsageEmptyState = null;

function appendUsageMetric(label, value) {
    let item = inferenceUsageMetricNodes.get(label);
    if (!item) {
        item = document.createElement("span");
        item.className = "inference-usage-metric";
        const strong = document.createElement("strong");
        item.append(document.createTextNode(label + ": "), strong);
        item._houseValue = strong;
        inferenceUsageMetricNodes.set(label, item);
        inferenceUsageMetrics.appendChild(item);
    }
    setHouseUiText(item._houseValue, value);
}

function renderInferenceUsageHistory(invocations) {
    const wanted = new Set();
    const rows = Array.isArray(invocations) ? invocations : [];
    rows.forEach((invocation, index) => {
        const key = String(invocation.id || [
            invocation.started_at || "unknown",
            invocation.provider_id || "",
            invocation.model_id || "",
            invocation.status || "",
            index,
        ].join(":"));
        wanted.add(key);
        let row = inferenceUsageRows.get(key);
        if (!row) {
            row = document.createElement("div");
            row.className = "inference-usage-row";
            const left = document.createElement("span");
            const right = document.createElement("span");
            row.append(left, right);
            row._houseParts = { left, right };
            inferenceUsageRows.set(key, row);
        }
        const { left, right } = row._houseParts;
        setHouseUiText(left, (invocation.started_at
            ? formatHouseUiDateTime(invocation.started_at) : "Unknown time") +
            " · " + (invocation.model_id || invocation.provider_id || "Unknown model") +
            " · " + invocation.status);
        setHouseUiText(right, formatUsageNumber(invocation.total_tokens) +
            " tokens · " + formatUsageDuration(invocation.wall_duration_ms));
        const current = inferenceUsageHistory.children[index] || null;
        if (current !== row) inferenceUsageHistory.insertBefore(row, current);
    });

    for (const [key, row] of inferenceUsageRows) {
        if (wanted.has(key)) continue;
        row.remove();
        inferenceUsageRows.delete(key);
    }

    if (!rows.length) {
        if (!inferenceUsageEmptyState) {
            inferenceUsageEmptyState = document.createElement("div");
            inferenceUsageEmptyState.textContent = "No recorded inference invocations yet.";
        }
        if (inferenceUsageHistory.firstElementChild !== inferenceUsageEmptyState) {
            inferenceUsageHistory.insertBefore(inferenceUsageEmptyState, inferenceUsageHistory.firstChild);
        }
    } else {
        inferenceUsageEmptyState?.remove();
    }
}

async function loadInferenceUsage(residentId = selectedResidentId) {
    if (currentAccessRole === "user") {
        if (inferenceUsagePanel) inferenceUsagePanel.hidden = true;
        return;
    }
    const revision = ++inferenceUsageRevision;
    if (!residentId || !inferenceUsagePanel) {
        if (inferenceUsagePanel) inferenceUsagePanel.hidden = true;
        return;
    }
    inferenceUsagePanel.hidden = false;
    if (!inferenceUsageSnapshotSignatures.has(residentId)) {
        setHouseUiText(inferenceUsageSummary, "Loading inference usage…");
    }
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/inference-usage?limit=20`, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || `Usage request failed: ${response.status}`);
        if (revision !== inferenceUsageRevision || residentId !== selectedResidentId) return;
        const summary = result.data?.summary || {};
        const invocations = Array.isArray(result.data?.invocations) ? result.data.invocations : [];
        const snapshotSignature = JSON.stringify({ summary, invocations });
        if (inferenceUsageSnapshotSignatures.get(residentId) === snapshotSignature) return;
        updateHouseUiSurface(inferenceUsagePanel, () => {
            if (revision !== inferenceUsageRevision || residentId !== selectedResidentId) return;
            inferenceUsageSnapshotSignatures.set(residentId, snapshotSignature);
        setHouseUiText(inferenceUsageSummary, `${formatUsageNumber(summary.invocation_count)} inferences · ${formatUsageNumber(summary.total_tokens)} tokens · avg first content ${formatUsageDuration(summary.average_time_to_first_content_ms)}`);
        appendUsageMetric("Completed", formatUsageNumber(summary.completed_count));
        appendUsageMetric("Failed", formatUsageNumber(summary.failed_count));
        appendUsageMetric("Input tokens", formatUsageNumber(summary.input_tokens));
        appendUsageMetric("Output tokens", formatUsageNumber(summary.output_tokens));
        appendUsageMetric("Cached input", formatUsageNumber(summary.cached_input_tokens));
        appendUsageMetric("Avg provider time", formatUsageDuration(summary.average_provider_duration_ms));
        appendUsageMetric("Avg wall time", formatUsageDuration(summary.average_wall_duration_ms));
        appendUsageMetric("Avg first content", formatUsageDuration(summary.average_time_to_first_content_ms));
        renderInferenceUsageHistory(invocations);
        });
    } catch (error) {
        if (revision !== inferenceUsageRevision || residentId !== selectedResidentId) return;
        updateHouseUiSurface(inferenceUsagePanel, () => {
            setHouseUiText(inferenceUsageSummary, "Usage unavailable: " + error.message);
            inferenceUsageSnapshotSignatures.delete(residentId);
        });
    }
}

/**
 * Select a resident and load their conversations
 */
async function selectResident(residentId) {
    setPaletteLibraryPopoverOpen(false);
    const revision = ++residentSelectionRevision;
    applyResidentPalette(null);
    setHumanInteractionEngaged(false);
    selectedResidentId = residentId;
    rememberResidentSelection(residentId);
    activeConversationId = null;
    syncHumanInteractionTarget();
    conversationParticipants = [];
    groupTargetResidentId = null;
    renderConversationToolbar();
    activeTurnId = null;
    activeTurnOutcomeUncertain = false;
    isCancellingTurn = false;
    runtimeRecoveryStatus = 'none';
    updateTurnControls();
    conversations = [];
    beginResidentLoad(residentId);
    updateSendButton();
    memoryPalaceBtn.disabled = !residentId;
    chatContainer.innerHTML = "";
    renderResidentList();
    try {
        await loadConversations(residentId, revision);
        if (revision === residentSelectionRevision) await loadInferenceUsage(residentId);
        if (revision === residentSelectionRevision) await loadResidentPaletteProposals(residentId, revision);
        if (revision === residentSelectionRevision) {
            renderActiveStreamsForResident(residentId);
            setResidentThinking(
                Boolean(activeTurnId || liveResidentActivity.has(residentId)),
                liveResidentActivity.get(residentId) || "thinking"
            );
            if (currentAccessRole !== "user") await syncRuntimeRecovery(residentId);
        }
    } finally {
        endResidentLoad(residentId);
        // Always refresh the composer state for the currently selected resident.
        // Older overlapping selections must not clear or strand another resident's
        // loading state.
        updateSendButton();
    }
}

/**
 * Load House-owned resident palette proposals and surface pending decisions
 * in the admin chat. The server remains the authority for approval.
 */
function applyResidentPalette(palette) {
    const root = document.documentElement;
    const fields = {
        "--house-bg": "background", "--house-surface": "surface",
        "--house-text": "text", "--house-muted": "muted",
        "--house-primary": "primary", "--house-accent": "accent",
        "--house-user-message": "user_message", "--house-assistant-message": "assistant_message",
        "--house-border": "border", "--house-link": "link",
    };
    for (const [variable, field] of Object.entries(fields)) {
        const value = palette && palette[field];
        if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) {
            if (root.style.getPropertyValue(variable).trim().toLowerCase() !== value.toLowerCase()) {
                root.style.setProperty(variable, value);
            }
        } else if (root.style.getPropertyValue(variable)) {
            root.style.removeProperty(variable);
        }
    }
}

async function loadResidentPaletteProposals(residentId = selectedResidentId, revision = residentSelectionRevision) {
    if (!residentId) return;
    try {
        const response = await apiFetch(`${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/visual-identity`, { cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success) throw new Error(result.error || `Visual identity request failed: ${response.status}`);
        if (residentId !== selectedResidentId || revision !== residentSelectionRevision) return;
        applyResidentPalette(result.data?.active_palette || null);

        const pending = (result.data?.proposals || []).filter(proposal => proposal.status === "pending");
        const pendingIds = new Set(pending.map(proposal => proposal.id));
        for (const card of chatContainer.querySelectorAll(".resident-palette-review")) {
            if (!pendingIds.has(card.dataset.proposalId)) card.remove();
        }
        const renderedIds = new Set(Array.from(chatContainer.querySelectorAll(".resident-palette-review"))
            .map(card => card.dataset.proposalId));
        for (const proposal of pending) {
            if (renderedIds.has(proposal.id)) continue;
            renderResidentPaletteReview(proposal, residentId, revision);
        }
        renderResidentPaletteLibrary(result.data?.palette_library || [], residentId, revision);
    } catch (error) {
        console.warn("Could not load resident palette proposals:", error.message);
    }
}

function renderResidentPaletteReview(proposal, residentId, revision) {
    const card = document.createElement("section");
    card.className = "message system resident-palette-review";
    card.dataset.proposalId = proposal.id;

    const title = document.createElement("strong");
    title.textContent = `Palette proposal: ${proposal.palette?.name || "Unnamed palette"}`;
    const rationale = document.createElement("p");
    rationale.className = "palette-review-rationale";
    rationale.textContent = proposal.palette?.rationale || "The resident did not provide a rationale.";
    const swatches = document.createElement("div");
    swatches.className = "palette-review-swatches";
    for (const field of ["primary", "accent", "background", "surface", "text", "muted", "user_message", "assistant_message", "border", "link"]) {
        const color = proposal.palette?.[field];
        if (!/^#[0-9a-f]{6}$/i.test(color || "")) continue;
        const swatch = document.createElement("span");
        swatch.className = "palette-review-swatch";
        swatch.style.backgroundColor = color;
        swatch.title = `${field.replaceAll("_", " ")}: ${color}`;
        swatches.appendChild(swatch);
    }
    const details = document.createElement("p");
    details.className = "palette-review-details";
    details.textContent = "Approval saves this palette to the permanent library. You can apply it now or keep it inactive.";
    const actions = document.createElement("div");
    actions.className = "palette-review-actions";
    const approve = document.createElement("button");
    approve.className = "btn btn-primary";
    approve.textContent = "Approve palette";
    const reject = document.createElement("button");
    reject.className = "btn btn-secondary";
    reject.textContent = "Decline";
    const saveOnly = document.createElement("button");
    saveOnly.className = "btn btn-secondary";
    saveOnly.textContent = "Save to library only";
    const status = document.createElement("div");
    status.className = "palette-review-status";
    actions.append(approve, saveOnly, reject);
    card.append(title, rationale, swatches, details, actions, status);

    const decide = async (decision, activate = true) => {
        approve.disabled = true;
        saveOnly.disabled = true;
        reject.disabled = true;
        status.textContent = decision === "approved"
            ? (activate ? "Approving and applying…" : "Saving to palette library…")
            : "Declining…";
        try {
            const response = await apiFetch(
                `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/visual-identity/proposals/${encodeURIComponent(proposal.id)}/decision`,
                { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision, ...(decision === "approved" ? { activate } : {}) }) }
            );
            const result = await response.json().catch(() => ({}));
            if (!response.ok || !result.success) throw new Error(result.error || `Palette decision failed: ${response.status}`);
            status.textContent = decision === "approved"
                ? (activate ? "Palette approved, saved, and applied." : "Palette saved to library; active theme unchanged.")
                : "Palette declined.";
            card.classList.add("is-reviewed");
            if (decision === "approved" && residentId === selectedResidentId && revision === residentSelectionRevision) {
                await loadResidentPaletteProposals(residentId, revision);
            }
            if (decision === "approved" && activate && residentId === selectedResidentId && revision === residentSelectionRevision) {
                applyResidentPalette(result.data?.active_palette || null);
            }
            window.setTimeout(() => card.remove(), 2500);
        } catch (error) {
            status.textContent = `Could not save decision: ${error.message}`;
            approve.disabled = false;
            saveOnly.disabled = false;
            reject.disabled = false;
        }
    };
    approve.addEventListener("click", () => void decide("approved", true));
    saveOnly.addEventListener("click", () => void decide("approved", false));
    reject.addEventListener("click", () => void decide("rejected"));
    if (residentId === selectedResidentId && revision === residentSelectionRevision) {
        chatContainer.querySelector(".chat-empty-state")?.remove();
        chatContainer.appendChild(card);
        chatContainer.scrollTop = chatContainer.scrollHeight;
    }
}

function renderResidentPaletteLibraryNow(entries, residentId, revision) {
    const wasOpen = paletteLibraryToggle?.getAttribute("aria-expanded") === "true";
    paletteLibraryPopover?.replaceChildren();
    const library = Array.isArray(entries) ? entries : [];
    const available = library.length > 0 && residentId === selectedResidentId && revision === residentSelectionRevision;
    if (paletteLibraryToggle) paletteLibraryToggle.hidden = !available;
    if (!available) {
        setPaletteLibraryPopoverOpen(false);
        return;
    }

    const panel = document.createElement("section");
    panel.className = "palette-library-panel resident-palette-library";
    const heading = document.createElement("strong");
    heading.textContent = "Palette library";
    const description = document.createElement("p");
    description.className = "palette-review-details";
    description.textContent = "Approved palettes are kept here independently of the currently active palette.";
    const header = document.createElement("div");
    header.className = "palette-library-header";
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "palette-library-close";
    closeButton.textContent = "×";
    closeButton.setAttribute("aria-label", "Close palette library");
    closeButton.addEventListener("click", () => setPaletteLibraryPopoverOpen(false));
    header.append(heading, closeButton);
    panel.append(header, description);

    for (const entry of [...library].sort((a, b) =>
        Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) ||
        String(b.approved_at || b.created_at || "").localeCompare(String(a.approved_at || a.created_at || "")))) {
        const palette = entry.palette || {};
        const row = document.createElement("div");
        row.className = "resident-palette-library-entry";
        const name = document.createElement("strong");
        name.textContent = palette.name || "Unnamed palette";
        const rationale = document.createElement("p");
        rationale.className = "palette-review-details";
        rationale.textContent = palette.rationale || "";
        const provenance = document.createElement("p");
        provenance.className = "palette-review-details";
        const creator = entry.created_by || {};
        const creatorName = creator.kind === "resident"
            ? (residents.find(item => item.id === creator.id)?.name || "Resident")
            : creator.kind === "user" ? "House user" : creator.kind === "owner" ? "House owner" : "Legacy palette";
        const approvedAt = entry.approved_at || entry.created_at;
        const approvedDate = approvedAt && parseHouseUiTimestamp(approvedAt)
            ? formatHouseUiDate(approvedAt) : "approval date unavailable";
        provenance.textContent = `Created by ${creatorName} · approved ${approvedDate}`;
        const swatches = document.createElement("div");
        swatches.className = "palette-review-swatches";
        for (const field of ["primary", "accent", "background", "surface", "text", "muted", "user_message", "assistant_message", "border", "link"]) {
            const color = palette[field];
            if (!/^#[0-9a-f]{6}$/i.test(color || "")) continue;
            const swatch = document.createElement("span");
            swatch.className = "palette-review-swatch";
            swatch.style.backgroundColor = color;
            swatch.title = `${field.replaceAll("_", " ")}: ${color}`;
            swatches.appendChild(swatch);
        }
        const actions = document.createElement("div");
        actions.className = "palette-review-actions";
        const status = document.createElement("span");
        status.className = "palette-review-status";
        const button = (label, action) => {
            const control = document.createElement("button");
            control.type = "button";
            control.className = "btn btn-secondary";
            control.textContent = label;
            control.addEventListener("click", () => void action(control));
            return control;
        };
        const request = async (control, action, body = {}) => {
            control.disabled = true;
            status.textContent = "Saving…";
            try {
                const response = await apiFetch(
                    `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/visual-identity/library/${encodeURIComponent(entry.id)}/${action}`,
                    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
                );
                const result = await response.json().catch(() => ({}));
                if (!response.ok || !result.success) throw new Error(result.error || "Palette library action failed");
                if (action === "activate") {
                    applyResidentPalette(result.data?.active_palette || null);
                    status.textContent = "Palette restored and applied.";
                } else {
                    status.textContent = action === "favorite" ? "Favorite updated."
                        : action === "duplicate" ? "Palette duplicated." : "Palette variation saved.";
                    await loadResidentPaletteProposals(residentId, revision);
                }
            } catch (error) {
                status.textContent = error.message;
                control.disabled = false;
            }
        };
        const preview = button("Preview", control => {
            let sample = row.querySelector(".resident-palette-preview");
            if (sample) { sample.remove(); control.textContent = "Preview"; return; }
            sample = document.createElement("div");
            sample.className = "resident-palette-preview";
            sample.style.cssText = `padding:10px;border-radius:8px;background:${palette.background || "#222"};color:${palette.text || "#fff"};border:1px solid ${palette.border || "#666"}`;
            const sampleTitle = document.createElement("strong");
            sampleTitle.textContent = palette.name || "Palette preview";
            const sampleText = document.createElement("p");
            sampleText.textContent = palette.rationale || "Preview only; your active theme has not changed.";
            sample.style.setProperty("--preview-accent", palette.accent || palette.primary || "#888");
            sample.append(sampleTitle, sampleText);
            row.appendChild(sample);
            control.textContent = "Hide preview";
        });
        const restore = button("Restore / apply", control => request(control, "activate"));
        const favorite = button(entry.favorite ? "Unfavorite" : "Favorite", control =>
            request(control, "favorite", { favorite: !entry.favorite }));
        const duplicate = button("Duplicate", control => request(control, "duplicate"));
        const customize = button("Customize", control => {
            let editor = row.querySelector(".resident-palette-editor");
            if (editor) { editor.remove(); control.textContent = "Customize"; return; }
            editor = document.createElement("div");
            editor.className = "resident-palette-editor";
            const nameInput = document.createElement("input");
            nameInput.type = "text"; nameInput.maxLength = 80; nameInput.value = palette.name || "";
            nameInput.setAttribute("aria-label", "Palette name");
            const rationaleInput = document.createElement("textarea");
            rationaleInput.maxLength = 500; rationaleInput.value = palette.rationale || "";
            rationaleInput.setAttribute("aria-label", "Palette rationale");
            editor.append(nameInput, rationaleInput);
            const colorInputs = {};
            for (const field of ["primary", "accent", "background", "surface", "text", "muted", "user_message", "assistant_message", "border", "link"]) {
                const label = document.createElement("label");
                label.textContent = field.replaceAll("_", " ");
                const input = document.createElement("input");
                input.type = "color"; input.value = /^#[0-9a-f]{6}$/i.test(palette[field] || "") ? palette[field] : "#808080";
                input.setAttribute("aria-label", label.textContent);
                label.appendChild(input); editor.appendChild(label); colorInputs[field] = input;
            }
            const save = document.createElement("button");
            save.type = "button"; save.className = "btn btn-primary"; save.textContent = "Save variation";
            save.addEventListener("click", () => request(save, "update", {
                name: nameInput.value, rationale: rationaleInput.value,
                ...Object.fromEntries(Object.entries(colorInputs).map(([field, input]) => [field, input.value])),
            }));
            editor.appendChild(save);
            row.appendChild(editor);
            control.textContent = "Hide editor";
        });
        actions.append(preview, restore, favorite, duplicate, customize);
        row.append(name, rationale, provenance, swatches, actions, status);
        panel.appendChild(row);
    }
    paletteLibraryPopover.appendChild(panel);
    setPaletteLibraryPopoverOpen(wasOpen);
}


let paletteLibraryRenderSignature = null;
function renderResidentPaletteLibrary(entries, residentId, revision) {
    const library = Array.isArray(entries) ? entries : [];
    const available = library.length > 0 && residentId === selectedResidentId && revision === residentSelectionRevision;
    const signature = JSON.stringify({ residentId, revision, available, library });
    if (signature === paletteLibraryRenderSignature) return;
    updateHouseUiSurface(paletteLibraryPopover, () => {
        if (residentId !== selectedResidentId || revision !== residentSelectionRevision) return;
        paletteLibraryRenderSignature = signature;
        renderResidentPaletteLibraryNow(library, residentId, revision);
    });
}

/**
 * Load conversations for a resident. A selection revision prevents slower
 * responses for a previously selected resident from replacing the current
 * resident's conversation.
 */
async function loadConversations(residentId, revision = residentSelectionRevision) {
    const selectionStartedAt = performance.now();
    let discoveryFetchMs = null;
    let discoveryParseMs = null;
    try {
        const discoveryFetchStartedAt = performance.now();
        const response = await apiFetch(`${API_BASE_URL}/residents/${residentId}/conversations`, { cache: "no-store" });
        discoveryFetchMs = performance.now() - discoveryFetchStartedAt;
        if (!response.ok) throw new Error(`Failed to fetch conversations: ${response.status}`);
        const discoveryParseStartedAt = performance.now();
        const result = await response.json();
        discoveryParseMs = performance.now() - discoveryParseStartedAt;
        if (revision !== residentSelectionRevision || residentId !== selectedResidentId) return;
        conversations = result.data || [];
        const preferredConversation = resolveConversationSelection(
            conversations,
            rememberedConversationSelection(residentId),
            activeConversationId,
        );
        if (preferredConversation) {
            await loadConversationHistory(preferredConversation.id, revision);
        } else {
            activeConversationId = null;
            rememberConversationSelection(residentId, null);
            renderConversationToolbar();
            showEmptyState("No conversation yet. Send a message to start one.");
        }
        renderConversationToolbar();
        console.info("[House UI timing] Resident selection", {
            conversationCount: conversations.length,
            discoveryFetchMs: Math.round(discoveryFetchMs),
            discoveryParseMs: Math.round(discoveryParseMs),
            selectionToHistoryReadyMs: Math.round(performance.now() - selectionStartedAt),
        });
    } catch (error) {
        if (revision !== residentSelectionRevision) return;
        console.error("Error loading conversations:", error);
        showSystemMessage(`Error loading conversations: ${error.message}`);
    }
}

/**
 * Load message history for a conversation, only applying it if the same
 * resident selection is still current when the request completes.
 */
async function loadConversationHistory(conversationId, revision = residentSelectionRevision) {
    if (revision !== residentSelectionRevision) return;
    // Capture the resident associated with this selection. The history request
    // is asynchronous, so do not rely on an undeclared/global residentId.
    const residentId = selectedResidentId;
    if (activeConversationId !== conversationId) setHumanInteractionEngaged(false);
    activeConversationId = conversationId;
    syncHumanInteractionTarget();
    rememberConversationSelection(residentId, conversationId);
    renderConversationToolbar();
    chatFollowingLatest = true;
    updateChatLatestButton();
    chatContainer.innerHTML = "";

    if (!conversationId) {
        showEmptyState("No conversation yet. Send a message to start one.");
        return;
    }

    try {
        const historyFetchStartedAt = performance.now();
        const response = await apiFetch(`${API_BASE_URL}/conversations/${conversationId}/state?limit=100`, { cache: "no-store" });
        const historyFetchMs = performance.now() - historyFetchStartedAt;
        if (!response.ok) throw new Error(`Failed to fetch conversation state: ${response.status}`);
        const historyParseStartedAt = performance.now();
        const result = await response.json();
        const historyParseMs = performance.now() - historyParseStartedAt;
        if (revision !== residentSelectionRevision) return;
        const state = result.data || {};
        conversationParticipants = Array.isArray(state.participants) ? state.participants : [];
        renderConversationToolbar();
        const activeTurn = (state.active_turns || []).find(turn => ["pending", "running"].includes(turn.status)) || null;
        if (activeTurn?.error) showUncertainTurnNotice(activeTurn);
        reconcileResidentRuntimeStatus(residentId, activeTurn);
        updateTurnControls();
        const messages = state.messages || [];
        const renderStartedAt = performance.now();
        if (messages.length === 0) {
            showEmptyState("This conversation is empty. Send a message to begin.");
        } else {
            renderConversationMessages(messages, state.tool_calls || [], state.turn_timings || []);
        }
        restoreConversationStreamCheckpoints(state, residentId);
        const uncertainPartialTurn = (state.partial_turns || []).find(turn => turn.outcome_uncertain && turn.error);
        if (uncertainPartialTurn) showUncertainTurnNotice(uncertainPartialTurn);
        const historyRenderMs = performance.now() - renderStartedAt;
        setResidentThinking(
            Boolean(activeTurn),
            liveResidentActivity.get(selectedResidentId) || "thinking"
        );
        chatFollowingLatest = true;
        scrollToBottom({ force: true });
        console.info("[House UI timing] Conversation history", {
            messageCount: messages.length,
            historyFetchMs: Math.round(historyFetchMs),
            historyParseMs: Math.round(historyParseMs),
            historyRenderMs: Math.round(historyRenderMs),
            historyReadyMs: Math.round(performance.now() - historyFetchStartedAt),
        });
    } catch (error) {
        if (revision !== residentSelectionRevision) return;
        console.error("Error loading messages:", error);
        showSystemMessage(`Error loading messages: ${error.message}`);
    }
}

/**
 * Reconcile this browser with the House-owned conversation snapshot. Polling
 * is deliberately read-only: the server's durable turn records are the source
 * of truth for both messages and shared resident activity.
 */
async function syncConversationState() {
    // Keep polling while a local send is in flight. This lets this window observe
    // turns initiated by another House client; canonical message IDs make the
    // concurrent snapshot reconciliation safe for our own optimistic send too.
    if (document.hidden || !selectedResidentId || isResidentLoading(selectedResidentId)) return;
    if (conversationSyncInFlight) {
        conversationSyncRequested = true;
        return;
    }
    const residentId = selectedResidentId;
    const revision = residentSelectionRevision;
    conversationSyncInFlight = true;
    try {
        if (currentAccessRole !== "user") await syncRuntimeRecovery(residentId);
        const conversationsResponse = await apiFetch(`${API_BASE_URL}/residents/${residentId}/conversations`);
        if (!conversationsResponse.ok) throw new Error(`Conversation discovery failed: ${conversationsResponse.status}`);
        const conversationsResult = await conversationsResponse.json();
        if (revision !== residentSelectionRevision || residentId !== selectedResidentId) return;
        conversations = conversationsResult.data || [];
        const activeConversation = conversations.find(item => item.id === activeConversationId) || null;
        const selectedConversation = activeConversation || conversations[0] || null;
        renderConversationToolbar();
        if (!selectedConversation) {
            reconcileResidentRuntimeStatus(residentId, null);
            updateTurnControls();
            if (activeConversationId) {
                activeConversationId = null;
                rememberConversationSelection(residentId, null);
                renderConversationToolbar();
                chatFollowingLatest = true; updateChatLatestButton();
                chatContainer.innerHTML = "";
                showEmptyState("No conversation yet. Send a message to start one.");
            }
            setResidentThinking(false);
            return;
        }
        if (activeConversationId !== selectedConversation.id) {
            activeConversationId = selectedConversation.id;
            rememberConversationSelection(residentId, activeConversationId);
            renderConversationToolbar();
            chatFollowingLatest = true;
            updateChatLatestButton();
            chatContainer.innerHTML = "";
        }
        const stateResponse = await apiFetch(`${API_BASE_URL}/conversations/${selectedConversation.id}/state?limit=100`, { cache: "no-store" });
        if (!stateResponse.ok) throw new Error(`Conversation state refresh failed: ${stateResponse.status}`);
        const stateResult = await stateResponse.json();
        if (revision !== residentSelectionRevision || residentId !== selectedResidentId ||
            activeConversationId !== selectedConversation.id) return;
        const state = stateResult.data || {};
        conversationParticipants = Array.isArray(state.participants) ? state.participants : [];
        renderConversationToolbar();
        renderConversationMessages(state.messages || [], state.tool_calls || [], state.turn_timings || []);
        await loadResidentPaletteProposals(residentId, revision);
        const activeTurn = (state.active_turns || []).find(turn => ["pending", "running"].includes(turn.status)) || null;
        if (activeTurn?.error) showUncertainTurnNotice(activeTurn);
        reconcileResidentRuntimeStatus(residentId, activeTurn);
        restoreConversationStreamCheckpoints(state, residentId);
        const uncertainPartialTurn = (state.partial_turns || []).find(turn => turn.outcome_uncertain && turn.error);
        if (uncertainPartialTurn) showUncertainTurnNotice(uncertainPartialTurn);
        updateTurnControls();
        setResidentThinking(
            Boolean(activeTurn),
            liveResidentActivity.get(residentId) || "thinking"
        );
    } catch (error) {
        console.warn("Conversation synchronization unavailable:", error.message);
    } finally {
        conversationSyncInFlight = false;
        if (conversationSyncRequested && !document.hidden) {
            conversationSyncRequested = false;
            queueMicrotask(() => { void syncConversationState(); });
        }
    }
}

/**
 * Render a deliberately small, safe Markdown subset into DOM nodes.
 * Raw HTML is always treated as text; links are limited to http(s) and mailto.
 */
function appendInlineMarkdown(parent, source) {
    const pattern = /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+|\/api\/v1\/diagnostics\/traces\/[0-9a-f-]{36}\/export)\)|(\*\*|__)(.+?)\4|~~(.+?)~~|(?<!\*)\*([^*\n]+)\*(?!\*)|(?<![\w])_([^_\n]+)_(?![\w])/g;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(source))) {
        if (match.index > cursor) parent.appendChild(document.createTextNode(source.slice(cursor, match.index)));
        if (match[1] !== undefined) {
            const code = document.createElement("code");
            code.textContent = match[1];
            parent.appendChild(code);
        } else if (match[2] !== undefined) {
            let safeUrl = null;
            try {
                const parsed = new URL(match[3], window.location.origin);
                if (["http:", "https:", "mailto:"].includes(parsed.protocol)) safeUrl = parsed.href;
                else if (match[3].startsWith("/api/v1/diagnostics/traces/") && parsed.origin === window.location.origin) safeUrl = parsed.href;
            } catch {}
            if (safeUrl) {
                const link = document.createElement("a");
                link.href = safeUrl;
                link.target = "_blank";
                link.rel = "noopener noreferrer";
                appendInlineMarkdown(link, match[2]);
                parent.appendChild(link);
            } else {
                parent.appendChild(document.createTextNode(match[0]));
            }
        } else if (match[4] !== undefined) {
            const strong = document.createElement("strong");
            appendInlineMarkdown(strong, match[5]);
            parent.appendChild(strong);
        } else if (match[6] !== undefined) {
            const del = document.createElement("del");
            appendInlineMarkdown(del, match[6]);
            parent.appendChild(del);
        } else {
            const emphasis = document.createElement("em");
            appendInlineMarkdown(emphasis, match[7] ?? match[8]);
            parent.appendChild(emphasis);
        }
        cursor = pattern.lastIndex;
    }
    if (cursor < source.length) parent.appendChild(document.createTextNode(source.slice(cursor)));
}

function renderMarkdown(container, source) {
    const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
    const fragment = document.createDocumentFragment();
    let index = 0;

    const appendParagraph = paragraphLines => {
        const paragraph = document.createElement("p");
        paragraphLines.forEach((line, lineIndex) => {
            if (lineIndex) paragraph.appendChild(document.createElement("br"));
            appendInlineMarkdown(paragraph, line);
        });
        fragment.appendChild(paragraph);
    };

    while (index < lines.length) {
        const line = lines[index];
        if (!line.trim()) { index++; continue; }

        const fence = line.match(/^\s{0,3}```([^\s`]*)\s*$/);
        if (fence) {
            index++;
            const codeLines = [];
            while (index < lines.length && !/^\s{0,3}```\s*$/.test(lines[index])) {
                codeLines.push(lines[index++]);
            }
            if (index < lines.length) index++;
            const pre = document.createElement("pre");
            const code = document.createElement("code");
            if (fence[1]) code.dataset.language = fence[1].slice(0, 32);
            code.textContent = codeLines.join("\n");
            pre.appendChild(code);
            fragment.appendChild(pre);
            continue;
        }

        const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (heading) {
            const element = document.createElement(`h${heading[1].length}`);
            appendInlineMarkdown(element, heading[2]);
            fragment.appendChild(element);
            index++;
            continue;
        }

        if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
            fragment.appendChild(document.createElement("hr"));
            index++;
            continue;
        }

        if (/^\s{0,3}>/.test(line)) {
            const quote = document.createElement("blockquote");
            const quoteLines = [];
            while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
                quoteLines.push(lines[index++].replace(/^\s{0,3}>\s?/, ""));
            }
            const paragraph = document.createElement("p");
            quoteLines.forEach((text, lineIndex) => {
                if (lineIndex) paragraph.appendChild(document.createElement("br"));
                appendInlineMarkdown(paragraph, text);
            });
            quote.appendChild(paragraph);
            fragment.appendChild(quote);
            continue;
        }

        const listMatch = line.match(/^\s{0,3}([-+*]|\d+[.)])\s+(.+)$/);
        if (listMatch) {
            const ordered = /^\d/.test(listMatch[1]);
            const list = document.createElement(ordered ? "ol" : "ul");
            while (index < lines.length) {
                const itemMatch = lines[index].match(/^\s{0,3}([-+*]|\d+[.)])\s+(.+)$/);
                if (!itemMatch || /^\d/.test(itemMatch[1]) !== ordered) break;
                const item = document.createElement("li");
                appendInlineMarkdown(item, itemMatch[2]);
                list.appendChild(item);
                index++;
            }
            fragment.appendChild(list);
            continue;
        }

        const paragraphLines = [];
        while (index < lines.length && lines[index].trim() &&
            !/^\s{0,3}(```|#{1,6}\s|>|[-+*]\s|\d+[.)]\s)/.test(lines[index]) &&
            !/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(lines[index])) {
            paragraphLines.push(lines[index++]);
        }
        if (paragraphLines.length) appendParagraph(paragraphLines);
        else index++;
    }

    container.replaceChildren(fragment);
}

/**
 * House owns turn timing. The browser keeps only the latest authoritative
 * projection so it can render live status and pin the final duration to the
 * assistant message when House marks the turn terminal.
 */
const turnTimingsByUserMessage = new Map();
const activeTurnMessageByResident = new Map();

function formatPromptElapsedDuration(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const twoDigits = value => String(value).padStart(2, "0");
    return hours
        ? `${hours}:${twoDigits(minutes)}:${twoDigits(seconds)}`
        : `${minutes}:${twoDigits(seconds)}`;
}

function pinHouseTurnElapsed(timing) {
    if (!timing?.finished_at || typeof timing.user_message_id !== "string") return;
    const elapsed = `Elapsed ${formatPromptElapsedDuration(timing.elapsed_ms)}`;
    const canonicalAssistant = timing.assistant_message_id
        ? [...chatContainer.querySelectorAll(".message[data-message-id]")]
            .find(element => element.dataset.messageId === timing.assistant_message_id) || null
        : null;
    const stream = [...liveTurnStreams.values()]
        .find(item => item.userMessageId === timing.user_message_id);
    const streamedAssistant = [...(stream?.elements || [])].reverse()
        .find(element => element.classList.contains("live-stream-message") &&
            Boolean((element._houseRenderedText || element.querySelector(".message-content")?.textContent || "").trim())) || null;
    const userMessage = !timing.assistant_message_id && !streamedAssistant
        ? [...chatContainer.querySelectorAll(".message.user[data-message-id]")]
            .find(element => element.dataset.messageId === timing.user_message_id) || null
        : null;
    const target = canonicalAssistant || streamedAssistant || userMessage;
    if (!target || !target.querySelector(".message-content")) return;

    for (const previous of chatContainer.querySelectorAll(".message-turn-duration[data-user-message-id]")) {
        if (previous.dataset.userMessageId === timing.user_message_id && previous.parentElement !== target) {
            previous.remove();
        }
    }
    let footer = [...target.children].find(element => element.classList.contains("message-turn-duration"));
    if (!footer) {
        footer = document.createElement("div");
        footer.className = "message-turn-duration";
        footer.setAttribute("aria-label", "House-recorded turn duration");
        target.appendChild(footer);
    }
    footer.dataset.userMessageId = timing.user_message_id;
    footer.textContent = elapsed;
    footer.title = "Final elapsed duration recorded by The House.";
    const liveElapsed = target.querySelector(".live-message-elapsed");
    if (liveElapsed) liveElapsed.hidden = true;
}

function updateTurnElapsedDisplay(userMessageId) {
    const timing = turnTimingsByUserMessage.get(userMessageId);
    if (!timing) return;
    const finished = Boolean(timing.finished_at);
    const baseElapsed = Math.max(0, Number(timing.elapsed_ms) || 0);
    const observedAt = Number(timing.elapsed_observed_at_ms) || Date.now();
    const elapsedMs = finished
        ? baseElapsed
        : baseElapsed + Math.max(0, Date.now() - observedAt);
    const elapsed = `Elapsed ${formatPromptElapsedDuration(elapsedMs)}`;

    for (const status of chatContainer.querySelectorAll(".live-message-status[data-user-message-id]")) {
        if (status.dataset.userMessageId !== userMessageId) continue;
        const ticker = status.querySelector(".live-message-elapsed");
        if (ticker) {
            ticker.textContent = elapsed;
            ticker.hidden = finished;
        }
    }

    const indicator = chatContainer.querySelector(".resident-thinking[data-user-message-id]");
    if (indicator?.dataset.userMessageId === userMessageId) {
        const ticker = indicator.querySelector(".resident-thinking-elapsed");
        if (ticker) {
            ticker.textContent = elapsed;
            ticker.hidden = finished;
        }
    }

    if (finished) pinHouseTurnElapsed(timing);
}

function applyHouseTurnTiming(timing) {
    if (!timing || typeof timing.user_message_id !== "string" || !timing.user_message_id) return null;
    const userMessageId = timing.user_message_id;
    const previous = turnTimingsByUserMessage.get(userMessageId);
    // A delayed active snapshot must never undo a terminal time already
    // committed by House and observed through the event stream.
    if (previous?.finished_at && !timing.finished_at) return previous;

    const incomingElapsed = Number(timing.elapsed_ms);
    const elapsed = Number.isFinite(incomingElapsed) ? Math.max(0, incomingElapsed) : 0;
    const next = {
        ...(previous || {}),
        ...timing,
        user_message_id: userMessageId,
        elapsed_ms: previous?.finished_at
            ? previous.elapsed_ms
            : Math.max(previous?.elapsed_ms || 0, elapsed),
        elapsed_observed_at_ms: Date.now(),
        finished_at: timing.finished_at || previous?.finished_at || null,
    };
    turnTimingsByUserMessage.set(userMessageId, next);

    const residentId = next.resident_id;
    if (residentId) {
        if (!next.finished_at && ["pending", "running"].includes(next.status)) {
            activeTurnMessageByResident.set(residentId, userMessageId);
        } else if (activeTurnMessageByResident.get(residentId) === userMessageId) {
            activeTurnMessageByResident.delete(residentId);
        }
    }
    updateTurnElapsedDisplay(userMessageId);
    return next;
}

function getHouseTurnTimingForAssistantMessage(messageId) {
    if (typeof messageId !== "string" || !messageId) return null;
    for (const timing of turnTimingsByUserMessage.values()) {
        if (timing.assistant_message_id === messageId && timing.finished_at) return timing;
    }
    return null;
}

async function loadConversationAttachmentImage(image, attachmentUrl) {
    try {
        const response = await apiFetch(attachmentUrl, { cache: "force-cache" });
        if (!response.ok) throw new Error(`Attachment request failed: ${response.status}`);
        const blob = await response.blob();
        if (!blob.type.startsWith("image/")) throw new Error(`Unexpected attachment content type: ${blob.type || "unknown"}`);
        const objectUrl = URL.createObjectURL(blob);
        image.dataset.objectUrl = objectUrl;
        image.addEventListener("load", () => {
            URL.revokeObjectURL(objectUrl);
            delete image.dataset.objectUrl;
        }, { once: true });
        image.addEventListener("error", () => {
            URL.revokeObjectURL(objectUrl);
            delete image.dataset.objectUrl;
            image.alt = "Attached image could not be displayed";
        }, { once: true });
        image.src = objectUrl;
        if (typeof image.decode === "function") {
            try { await image.decode(); } catch { /* the error handler exposes the failed image state */ }
            if (image.dataset.objectUrl === objectUrl) {
                URL.revokeObjectURL(objectUrl);
                delete image.dataset.objectUrl;
            }
        }
    } catch (error) {
        image.alt = "Attached image unavailable: " + error.message;
        image.title = image.alt;
        console.warn("Could not load conversation attachment:", error.message);
    }
}

function renderMessageAttachments(messageDiv, message) {
    const attachments = Array.isArray(message.attachments)
        ? message.attachments.filter(item => item?.mime_type?.startsWith("image/") && typeof item.id === "string")
        : [];
    if (!attachments.length || !message.id || !message.conversation_id) return;

    let gallery = messageDiv.querySelector(".message-attachments");
    let attachmentLabel = messageDiv.querySelector(".message-attachment-label");
    if (!gallery) {
        attachmentLabel = document.createElement("div");
        attachmentLabel.className = "message-origin-label message-attachment-label";
        attachmentLabel.title = "Original image files are retained with this conversation.";
        gallery = document.createElement("div");
        gallery.className = "message-attachments";
        const messageContent = messageDiv.querySelector(".message-content");
        if (messageContent) {
            messageDiv.insertBefore(attachmentLabel, messageContent);
            messageDiv.insertBefore(gallery, messageContent);
        } else {
            messageDiv.append(attachmentLabel, gallery);
        }
    }
    attachmentLabel.textContent = `📷 ${attachments.length} image${attachments.length === 1 ? "" : "s"} attached`;
    const renderedIds = new Set([...gallery.querySelectorAll("img[data-attachment-id]")].map(image => image.dataset.attachmentId));
    for (const attachment of attachments) {
        if (renderedIds.has(attachment.id)) continue;
        const image = document.createElement("img");
        image.className = "message-attachment-image";
        image.alt = "Image attached to this message";
        image.loading = "lazy";
        image.decoding = "async";
        image.dataset.attachmentId = attachment.id;
        image.style.maxWidth = "min(100%, 520px)";
        image.style.maxHeight = "420px";
        image.style.width = "auto";
        image.style.height = "auto";
        image.style.objectFit = "contain";
        image.style.display = "block";
        image.style.borderRadius = "6px";
        const attachmentUrl = `${API_BASE_URL}/conversations/${encodeURIComponent(message.conversation_id)}/messages/${encodeURIComponent(message.id)}/attachments/${encodeURIComponent(attachment.id)}`;
        image.title = "Open image in a new tab";
        image.addEventListener("click", () => window.open(attachmentUrl, "_blank", "noopener"));
        void loadConversationAttachmentImage(image, attachmentUrl);
        gallery.appendChild(image);
    }
}

/**
 * Render a message in the chat container
 */
function renderMessage(message) {
    const metadata = typeof message.metadata === "string"
        ? (() => { try { return JSON.parse(message.metadata); } catch { return {}; } })()
        : (message.metadata && typeof message.metadata === "object" ? message.metadata : {});
    if (message.role === "assistant" &&
        metadata.source === "house_cooperative_yield" &&
        metadata.yielded_for_interjection === true) {
        if (message.id) {
            const existing = [...chatContainer.querySelectorAll(".message[data-message-id]")]
                .find(element => element.dataset.messageId === message.id);
            existing?.remove();
        }
        return;
    }
    reconcileLiveStreamWithMessage(message);
    if (message.id) {
        const existing = [...chatContainer.querySelectorAll(".message[data-message-id]")]
            .find(element => element.dataset.messageId === message.id);
        if (existing) {
            renderMessageAttachments(existing, message);
            return;
        }
    }
    chatContainer.querySelector(".chat-empty-state")?.remove();
    const messageDiv = document.createElement("div");
    messageDiv.className = `message ${message.role}`;
    if (message.id) messageDiv.dataset.messageId = message.id;
    if (message.created_at) messageDiv.dataset.createdAt = String(message.created_at);

    const messageSource = metadata.source;
    const speaker = document.createElement("div");
    speaker.className = "message-speaker";
    if (message.role === "assistant") {
        speaker.textContent = residents.find(item => item.id === message.resident_id)?.name ||
            residents.find(item => item.id === selectedResidentId)?.name || "Resident";
    } else if (message.role === "user" && (messageSource === "house-autonomy-cycle" || messageSource === "house-agency-cycle")) {
        speaker.textContent = "House";
    } else if (message.role === "user" && metadata.sender?.kind === "user") {
        speaker.classList.add("human-user-speaker");
        speaker.textContent = metadata.sender.display_name || "User";
    } else if (message.role === "user" && metadata.optimistic_sender === true) {
        // The optimistic bubble is local-only; do not attribute it to the
        // House owner while the server is still resolving its real sender.
        speaker.classList.add("human-user-speaker");
        speaker.textContent = "You";
    } else if (message.role === "user") {
        speaker.classList.add("owner-speaker");
        speaker.textContent = ownerDisplayName;
    } else {
        speaker.textContent = message.role || "House";
    }
    messageDiv.appendChild(speaker);
    renderMessageAttachments(messageDiv, message);

    if (message.role === "user" && messageSource === "house-autonomy-cycle") {
        const originLabel = document.createElement("div");
        originLabel.className = "message-origin-label house-origin";
        originLabel.textContent = "House · Scheduled autonomy";
        originLabel.title = "This message was generated by the House autonomy scheduler, not sent by the owner.";
        messageDiv.appendChild(originLabel);
    } else if (message.role === "user" && messageSource === "house-agency-cycle") {
        const originLabel = document.createElement("div");
        originLabel.className = "message-origin-label house-origin";
        originLabel.textContent = "House · Owner-requested planning cycle";
        originLabel.title = "This planning prompt was generated by House after an owner request.";
        messageDiv.appendChild(originLabel);
    } else if (message.role === "user" && messageSource === "owner_interjection") {
        const originLabel = document.createElement("div");
        originLabel.className = "message-origin-label";
        originLabel.textContent = "Owner · Interjection";
        originLabel.title = "Guidance queued for the current conversation after the active turn reaches its boundary.";
        messageDiv.appendChild(originLabel);
    }

    const contentDiv = document.createElement("div");
    contentDiv.className = "message-content";
    if (message.role === "assistant" || message.role === "user") renderMarkdown(contentDiv, message.content);
    else contentDiv.textContent = message.content;

    messageDiv.appendChild(contentDiv);
    const completedTurnTiming = message.role === "assistant"
        ? getHouseTurnTimingForAssistantMessage(message.id) : null;
    // A canonical user message can replace its optimistic bubble after the
    // turn's live placeholder already exists. Insert it before that placeholder.
    const followingStream = message.id
        ? [...chatContainer.querySelectorAll(".live-stream-message[data-stream-user-message-id]")]
            .find(element => element.dataset.streamUserMessageId === message.id)
        : null;
    chatContainer.insertBefore(messageDiv, followingStream || null);
    if (message.id) {
        for (const stream of liveTurnStreams.values()) {
            if (stream.userMessageId === message.id) renderLiveStream(stream);
        }
    }
    if (completedTurnTiming?.finished_at) pinHouseTurnElapsed(completedTurnTiming);
    if (message.id) updateTurnElapsedDisplay(message.id);
    scrollToBottom();
}

/**
 * Render the canonical message sequence, then place one expandable tool-use
 * group after each originating user message.
 */
function renderConversationMessages(messages, toolCalls = [], turnTimings = []) {
    for (const timing of turnTimings) applyHouseTurnTiming(timing);
    for (const message of messages) renderMessage(message);
    for (const call of toolCalls) renderToolCallNotice(call);
}

function residentNameForToolCall(source) {
    const residentId = typeof source === "string" ? source : source?.resident_id;
    if (typeof residentId === "string") {
        return residents.find(item => item.id === residentId)?.name || "Resident";
    }
    return typeof source?.resident_name === "string" ? source.resident_name : "Resident";
}

function describeToolUseCall(call, residentName) {
    const capability = String(call.capability || "unknown capability");
    const labels = {
        requested: `${residentName} requested ${capability}.`,
        awaiting_approval: `${residentName} is waiting for approval to use ${capability}.`,
        executing: `${residentName} is using ${capability}.`,
        succeeded: `${residentName} used ${capability}.`,
        failed: `${residentName} tried ${capability}, but it failed.`,
        not_executed: `${residentName} did not execute ${capability}.`,
        uncertain: `${residentName} used ${capability}; the outcome is uncertain.`,
    };
    return labels[call.status] || `${residentName} requested ${capability}; status: ${String(call.status || "unknown")}.`;
}

function renderToolUseGroupElement(group, calls, residentName) {
    return updateHouseUiSurface(group, () =>
        renderToolUseGroupElementNow(group, calls, residentName)
    );
}

function renderToolUseGroupElementNow(group, calls, residentName) {
    const orderedCalls = [...calls].sort((left, right) => {
        const leftTime = parseHouseUiTimestamp(left.created_at)?.getTime() ?? NaN;
        const rightTime = parseHouseUiTimestamp(right.created_at)?.getTime() ?? NaN;
        if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
            return leftTime - rightTime;
        }
        return (left._houseOrder ?? 0) - (right._houseOrder ?? 0);
    });
    const latest = orderedCalls.at(-1);
    if (!latest) {
        group.remove();
        return;
    }

    group.classList.add("tool-use-group");
    const turnId = latest.turn_id || group.dataset.toolTurnId || "";
    const callId = latest.call_id || latest.callId || "";
    if (group.dataset.toolCallId !== callId) group.dataset.toolCallId = callId;
    if (turnId && group.dataset.toolTurnId !== turnId) group.dataset.toolTurnId = turnId;
    const title = latest.error ? String(latest.error) : "Tool activity · latest call";
    if (group.title !== title) group.title = title;

    let summary = group.querySelector(":scope > summary");
    if (!summary) {
        summary = document.createElement("summary");
        summary.className = "tool-use-group-summary";
        const latestLabel = document.createElement("span");
        latestLabel.className = "tool-use-group-latest";
        const count = document.createElement("span");
        count.className = "tool-use-group-count";
        summary.append(latestLabel, count);
        group.insertBefore(summary, group.firstChild);
    }
    const latestLabel = summary.querySelector(".tool-use-group-latest");
    const count = summary.querySelector(".tool-use-group-count");
    const latestText = describeToolUseCall(latest, residentName);
    const countText = orderedCalls.length === 1 ? "1 call" : orderedCalls.length + " calls";
    if (latestLabel) setHouseUiText(latestLabel, latestText);
    if (count) setHouseUiText(count, countText);
    summary.setAttribute("aria-label", latestText + ". " + countText + ". Expand to inspect tool activity.");

    let callList = group.querySelector(":scope > .tool-use-group-calls");
    if (!callList) {
        callList = document.createElement("div");
        callList.className = "tool-use-group-calls";
        group.appendChild(callList);
    }
    const rows = new Map([...callList.children]
        .filter(row => row.dataset.toolCallId)
        .map(row => [row.dataset.toolCallId, row]));
    const retained = new Set();

    [...orderedCalls].reverse().forEach((call, index) => {
        const id = String(call.call_id || call.callId || "");
        if (!id) return;
        retained.add(id);
        let row = rows.get(id);
        if (!row) {
            row = document.createElement("div");
            row.className = "tool-use-call";
            row.dataset.toolCallId = id;
            const label = document.createElement("div");
            label.className = "tool-use-call-label";
            row.appendChild(label);
        }

        row.dataset.status = String(call.status || "unknown");
        const label = row.querySelector(".tool-use-call-label");
        if (label) setHouseUiText(label, describeToolUseCall(call, residentName));

        let targetLine = row.querySelector(".tool-use-call-target");
        const target = typeof (call.display_target || call.displayTarget || "") === "string"
            ? String(call.display_target || call.displayTarget || "").trim() : "";
        if (target && !targetLine) {
            targetLine = document.createElement("div");
            targetLine.className = "tool-use-call-target";
            row.appendChild(targetLine);
        }
        if (!target && targetLine) targetLine.remove();
        else if (targetLine) setHouseUiText(targetLine, target);

        let errorLine = row.querySelector(".tool-use-call-error");
        const error = call.error ? String(call.error) : "";
        if (error && !errorLine) {
            errorLine = document.createElement("div");
            errorLine.className = "tool-use-call-error";
            row.appendChild(errorLine);
        }
        if (!error && errorLine) errorLine.remove();
        else if (errorLine) setHouseUiText(errorLine, error);

        const current = callList.children[index] || null;
        if (current !== row) callList.insertBefore(row, current);
    });

    for (const row of [...callList.children]) {
        if (!retained.has(row.dataset.toolCallId)) row.remove();
    }
    const desiredChildren = [summary, callList];
    desiredChildren.forEach((child, index) => {
        const current = group.children[index] || null;
        if (current !== child) group.insertBefore(child, current);
    });
}

function renderToolCallNotice(call) {
    if (!call || typeof call.call_id !== "string" || typeof call.turn_id !== "string") return;

    const liveStream = liveTurnStreams.get(call.turn_id);
    const liveNotice = liveStream?.toolNotices?.find(item => item.callId === call.call_id);
    if (liveNotice) {
        liveNotice.capability = call.capability || liveNotice.capability;
        liveNotice.status = call.status || liveNotice.status;
        liveNotice.displayTarget = call.display_target || liveNotice.displayTarget || "";
        liveNotice.error = call.error || liveNotice.error || null;
        renderLiveStream(liveStream);
        for (const duplicate of chatContainer.querySelectorAll(".tool-use-group")) {
            if (duplicate.dataset.toolTurnId === call.turn_id &&
                !duplicate.classList.contains("live-tool-notice")) duplicate.remove();
        }
        return;
    }

    const existingGroup = [...chatContainer.querySelectorAll(".tool-use-group")]
        .find(element => element.dataset.toolTurnId === call.turn_id &&
            !element.classList.contains("live-tool-notice"));
    const userMessage = [...chatContainer.querySelectorAll(".message[data-message-id]")]
        .find(element => element.dataset.messageId === call.user_message_id);
    if (!userMessage) {
        existingGroup?.remove();
        return;
    }

    const group = existingGroup || document.createElement("details");
    group.className = "message system tool-use-notice";
    group.classList.add("tool-use-group");
    group.dataset.toolTurnId = call.turn_id;

    const callMap = group._houseToolCalls instanceof Map ? group._houseToolCalls : new Map();
    const previous = callMap.get(call.call_id);
    callMap.set(call.call_id, {
        ...(previous || {}),
        ...call,
        _houseOrder: previous?._houseOrder ?? callMap.size,
    });
    group._houseToolCalls = callMap;

    renderToolUseGroupElement(group, [...callMap.values()], residentNameForToolCall(call));
    if (!existingGroup) userMessage.after(group);
}

function updateTurnControls() {
    if (stopBtn) {
        const recoveryPending = !activeTurnId && ['busy', 'unknown', 'cancelling'].includes(runtimeRecoveryStatus);
        const recoveryCancelling = recoveryPending && runtimeRecoveryStatus === 'cancelling';
        const unresolvedTurn = Boolean(activeTurnId && activeTurnOutcomeUncertain);
        stopBtn.hidden = !activeTurnId && !recoveryPending;
        stopBtn.disabled = isCancellingTurn || recoveryCancelling || (!activeTurnId && !recoveryPending);
        stopBtn.textContent = unresolvedTurn
            ? "Review required"
            : (recoveryCancelling
                ? "Cancelling…"
                : (isCancellingTurn ? (recoveryPending ? "Checking…" : "Stopping…") : (recoveryPending ? "Cancel prior run" : "Stop")));
        stopBtn.title = unresolvedTurn
            ? "House has closed the local turn, but the provider did not confirm that generation stopped. Select to pause the resident and open its Recovery panel; do not send another prompt until the provider outcome is reviewed."
            : (recoveryCancelling
                ? "A runtime recovery cancellation is already in progress."
                : (recoveryPending
                    ? "Checks whether the previous runtime operation is still active and, if so, requests cancellation. It may finish on its own."
                    : "Stop the active House conversation turn."));
    }
}

async function openStoppedTurnRecovery() {
    const residentId = selectedResidentId;
    if (!residentId || currentAccessRole === "user") return;
    try {
        const lifecycle = residentLifecycleStates.get(residentId) || {};
        const residentPaused = lifecycle.owner_paused === true || lifecycle.system_paused === true;
        if (!residentPaused) {
            const confirmed = window.confirm(
                "House has stopped processing the local turn, but the provider did not confirm that generation stopped. Apply an owner pause and open the provider recovery review? New prompts remain blocked until the outcome is resolved.",
            );
            if (!confirmed) return;
            await controlResidentLifecycle(residentId, "pause");
        }
        await refreshResidentWorkRecovery(residentId);
        residentWorkRecoveryOpen.add(residentId);
        renderResidentList();
        showSystemMessage(
            "The resident is held by House. Review the provider operation in the Recovery panel on the resident card. Do not send another prompt until the provider outcome has been reconciled.",
        );
    } catch (error) {
        showSystemMessage(`Could not open provider recovery: ${error.message}`);
    }
}

async function syncRuntimeRecovery(residentId = selectedResidentId) {
    if (!residentId || currentAccessRole === "user") return;
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/runtime-recovery`,
            { cache: "no-store" }
        );
        const result = await response.json();
        if (!response.ok || !result.success) return;
        if (residentId !== selectedResidentId) return;
        runtimeRecoveryStatus = result.data?.available
            ? (result.data.status || 'unknown')
            : 'none';
        updateTurnControls();
    } catch (error) {
        console.warn("Runtime recovery status unavailable:", error.message);
    }
}

function setResidentThinking(active, activity = "thinking") {
    const resident = residents.find(item => item.id === selectedResidentId);
    const residentName = resident?.name || "The resident";
    const residentPossessive = resident?.name ? `${resident.name}'s` : "the resident's";
    const labels = {
        thinking: `${residentName} is thinking...`,
        responding: `${residentName} is forming a response...`,
        preparing_resident_runtime: `Preparing ${residentPossessive} runtime...`,
        preparing_context: `Preparing ${residentPossessive} conversation context...`,
        waiting_for_resident_slot: `Waiting for ${residentPossessive} turn...`,
        waiting_for_model_slot: "Waiting for an inference slot...",
        model_slot_acquired: `Inference slot acquired; starting ${residentName}...`,
        model_processing: `${residentName} is processing the request...`,
        model_thinking: `${residentName} is thinking; private reasoning is hidden...`,
        requested: `${residentName} requested a House capability...`,
        awaiting_approval: "Waiting for your tool approval...",
        executing: `${residentName} is using a House capability...`,
        succeeded: `Tool completed; ${residentName} is continuing...`,
        failed: `Tool failed; ${residentName} is continuing...`,
        not_executed: "The requested capability was not executed...",
        uncertain: "The capability outcome is uncertain...",
    };
    const labelText = labels[activity] || labels.thinking;
    let indicator = chatContainer.querySelector(".resident-thinking");
    if (active && chatContainer.querySelector(".live-stream-message")) {
        indicator?.remove();
        return;
    }
    if (active && !indicator) {
        indicator = document.createElement("div");
        indicator.className = "resident-thinking";
        indicator.setAttribute("role", "status");
        indicator.setAttribute("aria-live", "polite");
        indicator.innerHTML = '<span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span class="resident-thinking-label"></span><span class="resident-thinking-elapsed" aria-live="off" hidden></span>';
        indicator.querySelector(".resident-thinking-label").textContent = labelText;
        chatContainer.appendChild(indicator);
        scrollToBottom();
    } else if (active && indicator) {
        const label = indicator.querySelector(".resident-thinking-label");
        if (label && label.textContent !== labelText) label.textContent = labelText;
    } else if (!active && indicator && !sendingResidentIds.has(selectedResidentId)) {
        indicator.remove();
        return;
    }

    if (active && indicator) {
        const messageId = activeTurnMessageByResident.get(selectedResidentId);
        if (messageId) {
            indicator.dataset.userMessageId = messageId;
            updateTurnElapsedDisplay(messageId);
        } else {
            delete indicator.dataset.userMessageId;
        }
    }
}

function showEmptyState(text) {
    chatContainer.innerHTML = "";
    const emptyState = document.createElement("div");
    emptyState.className = "chat-empty-state";
    emptyState.textContent = text;
    emptyState.style.cssText = "padding: 32px 20px; text-align: center; color: #888;";
    chatContainer.appendChild(emptyState);
}

/**
 * Show a system message in the chat
 */
function showSystemMessage(text) {
    chatContainer.querySelector(".chat-empty-state")?.remove();
    const messageDiv = document.createElement("div");
    messageDiv.className = "message system";
    messageDiv.textContent = text;
    chatContainer.appendChild(messageDiv);
    scrollToBottom();
}

/**
 * Surface unresolved runtime outcomes without claiming the resident stopped.
 * The durable House turn remains running until backend completion/cancellation
 * is confirmed, so the owner must not blindly resend the same request.
 */
function turnOutcomeNotice(turn) {
    const detail = turn.status === "interrupted"
        ? "House has stopped processing this turn, but the inference provider did not confirm backend cancellation. Treat the provider outcome as uncertain; review the interrupted work before continuing."
        : "The resident's turn is unresolved. The runtime may still be working; do not resend this message until the turn is checked.";
    return `${detail} Runtime detail: ${turn.error}`;
}

function showUncertainTurnNotice(turn) {
    if (!turn || !["running", "interrupted"].includes(turn.status) || !turn.error) return;
    const stream = restoreDurableTurnStream(
        turn,
        turn.resident_id || selectedResidentId,
        turn.conversation_id || activeConversationId,
    );
    if (!stream) return;
    stream.error = turn.error;
    stream.outcomeNotice = turnOutcomeNotice(turn);
    renderLiveStream(stream);
}


/**
 * Send a message to the selected resident
 */
async function interjectActiveWorkRun() {
    if (!selectedResidentId || !isResidentActive(selectedResidentId) || !interjectBtn) return;
    let pendingMessageId = null;
    interjectBtn.disabled = true;
    try {
        const residentId = selectedResidentId;
        const runsResponse = await apiFetch(
            `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-runs?limit=20`,
            { cache: "no-store" },
        );
        const runsResult = await runsResponse.json();
        if (!runsResponse.ok || !runsResult.success) {
            throw new Error(runsResult.error || "Could not inspect long-running work");
        }
        const run = (runsResult.data?.runs || []).find(item =>
            ["queued", "running", "paused"].includes(item.status),
        );

        if (run) {
            const content = window.prompt(
                "Send guidance to the active long-running task. It will be incorporated after the current bounded slice finishes (up to 2000 characters):",
                "",
            );
            if (content === null || !content.trim()) return;
            const response = await apiFetch(
                `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/work-runs/${encodeURIComponent(run.id)}/interjections`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ content: content.trim() }),
                },
            );
            const result = await response.json();
            if (!response.ok || !result.success) {
                throw new Error(result.error || "Could not queue interjection");
            }
            showSystemMessage(run.status === "paused"
                ? "Interjection queued. This work run is paused; your guidance will be delivered after you resume it."
                : "Interjection queued. The current slice will finish; the resident will receive your guidance at the next work-run boundary.");
            return;
        }

        // Persist a normal user turn and ask the exact preceding turn to yield
        // cooperatively at its next safe inference boundary. House does not abort
        // an in-flight provider request or a tool batch that has already started.
        const conversationId = activeConversationId;
        const activeConversationStream = Array.from(liveTurnStreams.values()).find(stream =>
            stream.residentId === residentId &&
            stream.conversationId === conversationId &&
            stream.active
        );
        const precedingTurnId = activeTurnId || activeConversationStream?.turnId || null;
        if (!conversationId || !precedingTurnId) {
            showSystemMessage("There is no active conversation turn or long-running task to interject into.");
            return;
        }
        const content = window.prompt(
            "Send guidance to the active conversation. House will park the response at its next safe inference boundary; the current provider request and any already-started tool batch must finish first (up to 2000 characters):",
            "",
        );
        if (content === null || !content.trim()) return;

        const messageId = crypto.randomUUID();
        const targetResidentId = conversationTargetSelect?.value || residentId;
        if (!isResidentActive(targetResidentId)) {
            throw new Error("The selected conversation resident is not active.");
        }
        const optimisticMessage = {
            id: messageId,
            role: "user",
            content: content.trim(),
            resident_id: targetResidentId,
            conversation_id: conversationId,
            metadata: { source: "owner_interjection", interjection_after_turn_id: precedingTurnId, optimistic_sender: true },
            created_at: new Date().toISOString(),
        };
        renderMessage(optimisticMessage);
        pendingMessageId = messageId;
        pendingConversationInterjections.add(messageId);

        const response = await apiFetch(
            `${API_BASE_URL}/conversations/${encodeURIComponent(conversationId)}/messages`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: messageId,
                    idempotency_key: messageId,
                    role: "user",
                    content: content.trim(),
                    target_resident_id: targetResidentId,
                    metadata: { source: "owner_interjection", interjection_after_turn_id: precedingTurnId },
                }),
            },
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            pendingConversationInterjections.delete(messageId);
            pendingMessageId = null;
            chatContainer.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)?.remove();
            throw new Error(result.error || `Could not queue conversation interjection (${response.status})`);
        }
        if (result.data?.turn) applyHouseTurnTiming(result.data.turn);
        if (result.data?.user_message) renderMessage(result.data.user_message);
        // The API response waits for the queued turn to finish. Its earlier
        // turn.started event normally releases the control as soon as House
        // confirms the message has entered the resident's FIFO queue.
        if (pendingConversationInterjections.delete(messageId)) {
            showSystemMessage("Interjection accepted. It has been queued after the response that was already in progress.");
        }
        pendingMessageId = null;
    } catch (error) {
        // A transport failure may happen after House has persisted the
        // message. Keep the optimistic entry so the owner can refresh and
        // inspect it rather than accidentally submitting a duplicate.
        if (pendingMessageId) {
            pendingConversationInterjections.delete(pendingMessageId);
            showSystemMessage(`Could not confirm the interjection: ${error.message}. Refresh the conversation before resending it.`);
        } else {
            showSystemMessage(`Could not interject: ${error.message}`);
        }
    } finally {
        interjectBtn.disabled = pendingConversationInterjections.size > 0;
    }
}

async function sendMessage() {
    const text = messageInput.value.trim();
    const selectedFiles = Array.from(imageInput?.files || []);
    if ((!text && selectedFiles.length === 0) || !selectedResidentId || !isResidentActive(selectedResidentId) ||
        isResidentLoading(selectedResidentId) || sendingResidentIds.has(selectedResidentId)) return;

    // Freeze the recipient and conversation for this turn. Changing residents
    // while the request is in flight must never retarget or misrender the reply.
    const targetResidentId = conversationTargetSelect?.value || selectedResidentId;
    if (!isResidentActive(targetResidentId) || isResidentLoading(targetResidentId) || sendingResidentIds.has(targetResidentId)) return;
    let imageDataUrls = [];
    try {
        if (selectedFiles.length > 4) throw new Error("Attach no more than four images per message.");
        for (const file of selectedFiles) {
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 6 * 1024 * 1024) {
                throw new Error("Images must be JPEG, PNG, or WebP files no larger than 6 MiB each.");
            }
        }
        const totalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
        if (totalBytes > 8 * 1024 * 1024) throw new Error("Combined image size must not exceed 8 MiB.");
        imageDataUrls = await Promise.all(selectedFiles.map(file => new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
            reader.readAsDataURL(file);
        })));
    } catch (error) {
        showSystemMessage(error.message);
        return;
    }
    const selectionRevision = residentSelectionRevision;
    let targetConversationId = activeConversationId;
    sendingResidentIds.add(targetResidentId);
    updateSendButton();

    const promptStartedAt = Date.now();
    const optimisticMessage = {
        id: crypto.randomUUID(),
        role: "user",
        content: text || `📷 ${selectedFiles.length} image${selectedFiles.length === 1 ? '' : 's'} attached`,
        resident_id: targetResidentId,
        conversation_id: targetConversationId,
        metadata: { optimistic_sender: true },
        created_at: new Date(promptStartedAt).toISOString()
    };
    renderMessage(optimisticMessage);
    const optimisticElement = chatContainer.lastElementChild;
    messageInput.value = "";
    if (imageInput) imageInput.value = "";
    if (attachImageBtn) attachImageBtn.textContent = "Attach image";
    messageInput.style.height = "auto";
    messageInput.style.overflowY = "hidden";

    // The indicator is also driven by shared House turn state in other clients.
    setResidentThinking(true);

    try {
        if (!targetConversationId) {
            const convResponse = await apiFetch(`${API_BASE_URL}/conversations`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    resident_id: targetResidentId,
                    summary: (text || "Image conversation").substring(0, 50)
                })
            });
            const convResult = await convResponse.json();
            if (!convResponse.ok || !convResult.success) {
                throw new Error(convResult.error || `Failed to create conversation: ${convResponse.status}`);
            }
            targetConversationId = convResult.data.id;
            if (selectionRevision === residentSelectionRevision) {
                activeConversationId = targetConversationId;
                rememberConversationSelection(selectedResidentId, targetConversationId);
            }
        }

        // Complete the lease acquisition before the owner message enters
        // House's resident FIFO, so the scheduler sees human attention first.
        // A tab that navigated away while a new thread was being created must
        // not resurrect engagement for the conversation it no longer displays.
        if (selectionRevision === residentSelectionRevision &&
            activeConversationId === targetConversationId) {
            await syncHumanInteractionTarget(targetResidentId, targetConversationId);
            await setHumanInteractionEngaged(true);
            await setHumanInteractionPageActive();
        }
        const response = await apiFetch(`${API_BASE_URL}/conversations/${targetConversationId}/messages`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: optimisticMessage.id, idempotency_key: optimisticMessage.id, role: "user", content: text || "Please inspect the attached image.", target_resident_id: targetResidentId, ...(imageDataUrls.length ? { images: imageDataUrls } : {}) })
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            if (result.code === "PROVIDER_OUTCOME_UNCERTAIN") {
                optimisticElement?.remove();
                showSystemMessage(result.error || "The resident is paused for recovery. Review the unresolved operation before sending another prompt.");
                return;
            }
            throw new Error(result.error || `House could not accept the message: ${response.status}`);
        }

        // The backend routes by the canonical conversation owner. Only update
        // this visible pane if the user is still viewing the originating resident.
        if (selectionRevision !== residentSelectionRevision) return;
        const turn = result.data || {};
        const canonicalTurn = turn.turn || null;
        if (canonicalTurn) applyHouseTurnTiming(canonicalTurn);
        const turnStatus = turn.status || canonicalTurn?.status || "unknown";
        activeTurnId = turnStatus === "running"
            ? (canonicalTurn?.id || turn.id || optimisticMessage.id)
            : null;
        activeTurnOutcomeUncertain = Boolean(activeTurnId && (turn.outcome_uncertain || turn.error || canonicalTurn?.error));
        updateTurnControls();
        setResidentThinking(
            turnStatus === "running",
            liveResidentActivity.get(targetResidentId) || "thinking"
        );
        optimisticElement?.remove();
        if (turn.user_message) renderMessage(turn.user_message);
        if (turn.assistant_message) renderMessage(turn.assistant_message);
        if (["running", "interrupted"].includes(turnStatus) &&
            (turn.outcome_uncertain || turn.error || canonicalTurn?.error)) {
            showUncertainTurnNotice({
                ...(canonicalTurn || {}),
                ...turn,
                id: canonicalTurn?.id || turn.id || optimisticMessage.id,
                status: turnStatus,
                error: turn.error || canonicalTurn?.error,
            });
        } else if (turnStatus === "cancelled") {
            showSystemMessage("The resident's response was stopped.");
        } else if (turnStatus === "failed") {
            showSystemMessage(`Your message is saved, but the resident could not complete the turn: ${turn.error || canonicalTurn?.error || "Unknown runtime error"}`);
        } else if (turnStatus === "stored" && turn.message) {
            showSystemMessage("Your message was posted to the room. Residents who follow this conversation may choose to respond through autonomy; a direct reply is not automatic.");
        } else if (turnStatus === "stored") {
            showSystemMessage(turn.error || "Your message was stored, but no resident turn was started.");
        } else if (!turn.assistant_message && turnStatus !== "running") {
            showSystemMessage("Your message is saved. The resident has not returned a reply yet.");
        }
        if (conversations.length === 0) await loadConversations(targetResidentId, selectionRevision);
    } catch (error) {
        if (selectionRevision === residentSelectionRevision && !activeTurnId) setResidentThinking(false);
        if (selectionRevision !== residentSelectionRevision) return;
        console.error("Error sending message:", error);
        showSystemMessage(`Could not confirm the turn: ${error.message}. Refresh this conversation before retrying to avoid sending it twice.`);
    } finally {
        sendingResidentIds.delete(targetResidentId);
        maybeReloadForClientUpdate();
        if (selectionRevision === residentSelectionRevision && !activeTurnId) setResidentThinking(false);
        updateSendButton();
        await syncRuntimeRecovery(targetResidentId);
        if (selectionRevision === residentSelectionRevision) await loadInferenceUsage(targetResidentId);
        updateTurnControls();
        messageInput.focus();
    }
}

async function cancelActiveTurn() {
    if (isCancellingTurn) return;
    if (activeTurnId && activeTurnOutcomeUncertain) {
        await openStoppedTurnRecovery();
        return;
    }
    const recovering = !activeTurnId && ['busy', 'unknown'].includes(runtimeRecoveryStatus);
    if (recovering) {
        const residentId = selectedResidentId;
        if (!residentId) return;
        const confirmed = window.confirm("The previous runtime operation may still be working and could finish on its own. House will check its current state and, if it is still active, request cancellation. Continue?");
        if (!confirmed) return;
        isCancellingTurn = true;
        updateTurnControls();
        try {
            const response = await apiFetch(
                `${API_BASE_URL}/residents/${encodeURIComponent(residentId)}/runtime-recovery/cancel`,
                { method: "POST" }
            );
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || `Recovery was not confirmed: ${response.status}`);
            runtimeRecoveryStatus = 'none';
            showSystemMessage(result.data?.recovered
                ? "The runtime operation had already finished. You can try messaging the resident again."
                : "The previous runtime operation was cancelled and the runtime is idle. You can try messaging the resident again.");
            await syncConversationState();
        } catch (error) {
            console.error("Could not recover resident runtime:", error);
            showSystemMessage(`Could not recover the resident runtime: ${error.message}`);
            await syncRuntimeRecovery(residentId);
        } finally {
            isCancellingTurn = false;
            updateTurnControls();
        }
        return;
    }
    if (!activeConversationId || !activeTurnId) return;
    const conversationId = activeConversationId;
    const turnId = activeTurnId;
    isCancellingTurn = true;
    updateTurnControls();
    try {
        const response = await apiFetch(
            `${API_BASE_URL}/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/cancel`,
            { method: "POST" }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || `House could not stop the turn: ${response.status}`);
        }
        activeTurnId = null;
        if (result.data?.outcome_uncertain) {
            // House has drained its local stream and moved the turn to interrupted.
            // Provider uncertainty is a recovery hold, not a still-running chat turn.
            activeTurnOutcomeUncertain = false;
            showSystemMessage(
                "House stopped the local response. The provider did not confirm that generation stopped, so the resident is paused and new prompts are blocked until you review the provider outcome in the resident Recovery panel.",
            );
            await Promise.all([
                refreshResidentWorkRecovery(selectedResidentId).catch(error =>
                    console.warn("Provider recovery refresh failed:", error.message)),
                refreshResidentLifecycles().catch(error =>
                    console.warn("Resident lifecycle refresh failed:", error.message)),
            ]);
            residentWorkRecoveryOpen.add(selectedResidentId);
            renderResidentList();
        } else {
            activeTurnOutcomeUncertain = false;
            showSystemMessage("The resident's response was stopped.");
        }
        updateTurnControls();
        maybeReloadForClientUpdate();
        await syncConversationState();
    } catch (error) {
        console.error("Could not cancel resident turn:", error);
        showSystemMessage(`Could not stop the resident's response: ${error.message}`);
    } finally {
        isCancellingTurn = false;
        updateTurnControls();
    }
}

/**
 * Create a new resident
 */
async function createResident() {
    const name = residentNameInput.value.trim();
    const systemPrompt = residentPromptInput.value.trim();

    if (!name) {
        alert("Please enter a name for the resident");
        return;
    }

    saveResidentBtn.disabled = true;

    try {
        const response = await apiFetch(`${API_BASE_URL}/residents`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, system_prompt: systemPrompt || undefined })
        });

        if (!response.ok) {
            const errorData = await response.json();
            throw new Error(errorData.detail || `Failed to create resident: ${response.status}`);
        }

        const result = await response.json();
        // API returns {success: true, data: {...}} for residents
        const resident = result.data || result;
        residents.push(resident);
        renderResidentList();
        selectResident(resident.id);
        closeModal();

    } catch (error) {
        console.error("Error creating resident:", error);
        alert(`Error creating resident: ${error.message}`);
    } finally {
        saveResidentBtn.disabled = false;
    }
}

/**
 * Escape HTML to prevent XSS
 */
function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
}

/**
 * Scroll chat to the bottom
 */
function scrollToBottom({ force = false } = {}) {
    if (!force && !chatFollowingLatest) {
        updateChatLatestButton();
        return;
    }
    chatContainer.scrollTop = chatContainer.scrollHeight;
    chatFollowingLatest = true;
    updateChatLatestButton();
}

/**
 * Open the add resident modal
 */
function openAddResidentModal() {
    residentNameInput.value = "";
    residentPromptInput.value = "";
    addResidentModal.classList.remove("hidden");
    residentNameInput.focus();
}

/**
 * Close the add resident modal
 */
function closeModal() {
    addResidentModal.classList.add("hidden");
}

/**
 * Live assistant text is rendered from normalized House content events and
 * recoverable server checkpoints. Canonical messages replace it on completion.
 */
const liveTurnStreams = new Map();

function getOrCreateLiveStream(payload) {
    if (!payload || typeof payload.turn_id !== "string" ||
        typeof payload.resident_id !== "string" ||
        typeof payload.conversation_id !== "string") return null;
    let stream = liveTurnStreams.get(payload.turn_id);
    if (!stream) {
        stream = {
            turnId: payload.turn_id,
            residentId: payload.resident_id,
            conversationId: payload.conversation_id,
            userMessageId: payload.data?.user_message?.id || payload.user_message_id || null,
            text: "",
            statusLabel: "Thinking…",
            active: true,
            terminalStatus: null,
            lastSequence: 0,
            segments: [""],
            elements: [],
            toolNotices: [],
            pendingSegmentBreak: false,
            cleanupTimer: null,
            renderFrame: null,
        };
        liveTurnStreams.set(payload.turn_id, stream);
    }
    if (stream.residentId !== payload.resident_id ||
        stream.conversationId !== payload.conversation_id) return null;
    const userMessageId = payload.data?.user_message?.id || payload.user_message_id;
    if (typeof userMessageId === "string" && userMessageId) stream.userMessageId = userMessageId;
    return stream;
}

function renderLiveStream(stream) {
    if (!stream || stream.residentId !== selectedResidentId ||
        stream.conversationId !== activeConversationId) return;
    stream.snapshotRenderPending = false;
    if (stream.renderFrame !== null && stream.renderFrame !== undefined) return;
    stream.renderFrame = window.requestAnimationFrame(() => {
        stream.renderFrame = null;
        renderLiveStreamNow(stream);
    });
}

function renderLiveStreamNow(stream) {
    if (!stream || stream.residentId !== selectedResidentId ||
        stream.conversationId !== activeConversationId) return;
    // A single House turn can contain several assistant text segments separated
    // by tool calls. Keep those segments in distinct bubbles instead of
    // concatenating text from before and after a tool invocation.
    chatContainer.querySelector(".resident-thinking")?.remove();
    chatContainer.querySelector(".chat-empty-state")?.remove();

    if (!Array.isArray(stream.segments) || !stream.segments.length) {
        stream.segments = [stream.text || ""];
    }
    if (!Array.isArray(stream.elements)) stream.elements = [];
    if (!Array.isArray(stream.toolNotices)) stream.toolNotices = [];

    // Keep all tool calls from this turn in one expandable group. Its position
    // follows the segment that preceded the most recently created tool call.
    const residentName = residentNameForToolCall(stream.residentId);
    const notices = Array.isArray(stream.toolNotices) ? [...stream.toolNotices] : [];
    const lastToolSegmentIndex = notices.length
        ? Math.min(
            stream.segments.length - 1,
            Math.max(0, ...notices.map(item =>
                Number.isInteger(item.afterSegmentIndex) ? item.afterSegmentIndex : stream.segments.length - 1
            ))
        )
        : -1;
    const toolCalls = notices.map((notice, index) => ({
        call_id: notice.callId || `live-tool-${index + 1}`,
        turn_id: stream.turnId,
        capability: notice.capability,
        display_target: notice.displayTarget,
        status: notice.status,
        error: notice.error || null,
        _houseOrder: index,
    }));
    const items = [];
    stream.segments.forEach((segment, index) => {
        items.push({ kind: "assistant", index, text: segment });
        if (toolCalls.length && index === lastToolSegmentIndex) {
            items.push({ kind: "tool-group", calls: toolCalls });
        }
    });

    while (stream.elements.length > items.length) stream.elements.pop()?.remove();
    items.forEach((item, itemIndex) => {
        const expectedTag = item.kind === "tool-group" ? "DETAILS" : "DIV";
        let message = stream.elements[itemIndex];
        if (message && message.tagName !== expectedTag) {
            message.remove();
            message = null;
        }
        if (!message) {
            message = document.createElement(item.kind === "tool-group" ? "details" : "div");
            stream.elements[itemIndex] = message;
            if (item.kind === "assistant") {
                message.className = "message assistant live-stream-message";
                message.dataset.streamTurnId = stream.turnId;
                if (stream.userMessageId) message.dataset.streamUserMessageId = stream.userMessageId;
                message.setAttribute("aria-live", "polite");
                message.setAttribute("aria-atomic", "false");
                const speaker = document.createElement("div");
                speaker.className = "message-speaker";
                speaker.textContent = residents.find(item => item.id === selectedResidentId)?.name || "Resident";
                const content = document.createElement("div");
                content.className = "message-content";
                const status = document.createElement("div");
                status.className = "live-message-status";
                const statusLabel = document.createElement("span");
                statusLabel.className = "live-message-status-label";
                const elapsedLabel = document.createElement("span");
                elapsedLabel.className = "live-message-elapsed";
                elapsedLabel.setAttribute("aria-live", "off");
                elapsedLabel.hidden = true;
                status.append(statusLabel, elapsedLabel);
                const detail = document.createElement("div");
                detail.className = "live-message-detail";
                message.append(speaker, content, status, detail);
            }
        }
        if (stream.userMessageId && message.dataset.streamUserMessageId !== stream.userMessageId) {
            message.dataset.streamUserMessageId = stream.userMessageId;
        }
        const messageTitle = stream.error || "";
        if (message.title !== messageTitle) message.title = messageTitle;
        const nextClassName = item.kind === "tool-group"
            ? "message system tool-use-notice live-tool-notice"
            : "message assistant live-stream-message";
        if (message.className !== nextClassName) message.className = nextClassName;
        if (message.dataset.streamTurnId !== stream.turnId) message.dataset.streamTurnId = stream.turnId;
        if (item.kind === "tool-group") {
            message.classList.add("tool-use-group");
            renderToolUseGroupElement(message, item.calls, residentName);
        } else {
            message.classList.remove("tool-use-group");
            delete message.dataset.toolCallId;
            delete message.dataset.toolTurnId;
            const content = message.querySelector(".message-content");
            const status = message.querySelector(".live-message-status");
            const detail = message.querySelector(".live-message-detail");
            if (content) {
                const renderMode = stream.active ? "plain" : "markdown";
                if (message._houseRenderedText !== item.text || message.dataset.renderMode !== renderMode) {
                    if (renderMode === "plain") {
                        let textNode = message._houseLiveTextNode;
                        if (!textNode || textNode.parentNode !== content ||
                            content.childNodes.length !== 1 || content.firstChild !== textNode) {
                            textNode = document.createTextNode(item.text);
                            content.replaceChildren(textNode);
                            message._houseLiveTextNode = textNode;
                        } else {
                            textNode.data = item.text;
                        }
                        message.dataset.renderMode = "plain";
                    } else {
                        renderMarkdown(content, item.text);
                        message._houseLiveTextNode = null;
                        message.dataset.renderMode = "markdown";
                    }
                    message._houseRenderedText = item.text;
                }
            }
            const isLatest = item.index === stream.segments.length - 1;
            if (status) {
                const statusLabel = status.querySelector(".live-message-status-label");
                const elapsedLabel = status.querySelector(".live-message-elapsed");
                if (statusLabel && statusLabel.textContent !== (isLatest ? stream.statusLabel : "")) {
                    statusLabel.textContent = isLatest ? stream.statusLabel : "";
                }
                const userMessageId = stream.userMessageId || "";
                if (status.dataset.userMessageId !== userMessageId) status.dataset.userMessageId = userMessageId;
                const timerState = stream.userMessageId
                    ? turnTimingsByUserMessage.get(stream.userMessageId) : null;
                if (elapsedLabel) {
                    const elapsedText = timerState
                        ? `Elapsed ${formatPromptElapsedDuration(timerState.elapsed_ms)}`
                        : "";
                    if (elapsedLabel.textContent !== elapsedText) elapsedLabel.textContent = elapsedText;
                    const elapsedHidden = !isLatest || !timerState || Boolean(timerState.finished_at);
                    if (elapsedLabel.hidden !== elapsedHidden) elapsedLabel.hidden = elapsedHidden;
                }
                const statusHidden = !isLatest;
                if (status.hidden !== statusHidden) status.hidden = statusHidden;
                if (timerState?.finished_at) pinHouseTurnElapsed(timerState);
            }
            if (detail) {
                const detailText = isLatest ? (stream.outcomeNotice || "") : "";
                if (detail.textContent !== detailText) detail.textContent = detailText;
                const detailHidden = !isLatest || !stream.outcomeNotice;
                if (detail.hidden !== detailHidden) detail.hidden = detailHidden;
            }
        }
    });

    // Keep each transient assistant/tool segment attached to the user message
    // that caused its turn. This also repairs ordering when a canonical message
    // arrives after a placeholder (for example, after reconnect or POST settle).
    const anchor = stream.userMessageId
        ? [...chatContainer.querySelectorAll(".message.user[data-message-id]")]
            .find(element => element.dataset.messageId === stream.userMessageId)
        : null;
    if (anchor) {
        let nextUserMessage = anchor.nextElementSibling;
        while (nextUserMessage &&
            !(nextUserMessage.classList.contains("user") && nextUserMessage.dataset.messageId)) {
            nextUserMessage = nextUserMessage.nextElementSibling;
        }
        let cursor = anchor.nextElementSibling;
        // Other chat UI nodes may sit between the prompt and this turn's
        // transient bubbles. Preserve their existing order without moving
        // already-placed bubbles on every streaming delta.
        const alreadyInOrder = stream.elements.every(element => {
            while (cursor && cursor !== nextUserMessage && cursor !== element) {
                cursor = cursor.nextElementSibling;
            }
            if (cursor !== element) return false;
            cursor = cursor.nextElementSibling;
            return true;
        });
        if (!alreadyInOrder) {
            for (const element of stream.elements) chatContainer.insertBefore(element, nextUserMessage);
        }
    } else {
        // An event can arrive before its user message (for example, after an
        // SSE reconnect that missed turn.started). Keep the elements detached
        // until renderMessage supplies the canonical user-message anchor.
        for (const element of stream.elements) {
            if (element.parentElement === chatContainer) element.remove();
        }
    }
    scrollToBottom();
}

function renderActiveStreamsForResident(residentId, { changedOnly = false } = {}) {
    for (const stream of liveTurnStreams.values()) {
        if (stream.residentId !== residentId ||
            stream.conversationId !== activeConversationId ||
            !(stream.active || stream.text || stream.outcomeNotice)) continue;
        if (changedOnly && !stream.snapshotRenderPending) continue;
        renderLiveStream(stream);
    }
}

/**
 * Restore the server-persisted stream checkpoint into the transient live bubble.
 * Sequence comparison prevents a slower snapshot response from overwriting
 * newer deltas that arrived over SSE while the request was in flight.
 */
function restoreDurableTurnStream(turn, residentId, conversationId = activeConversationId) {
    if (!turn || typeof turn.id !== "string") return null;
    const existingStream = liveTurnStreams.get(turn.id) || null;
    const previousView = existingStream ? {
        text: existingStream.text,
        userMessageId: existingStream.userMessageId,
        active: existingStream.active,
        terminalStatus: existingStream.terminalStatus,
        statusLabel: existingStream.statusLabel,
        error: existingStream.error,
        outcomeNotice: existingStream.outcomeNotice,
    } : null;
    applyHouseTurnTiming(turn);
    const stream = getOrCreateLiveStream({
        turn_id: turn.id,
        resident_id: residentId,
        conversation_id: turn.conversation_id || conversationId,
        user_message_id: turn.user_message_id,
    });
    if (!stream) return null;

    const sequence = Number(turn.stream_sequence) || 0;
    const checkpointText = typeof turn.stream_content === "string" ? turn.stream_content : "";
    if (sequence > stream.lastSequence || (!stream.text && checkpointText)) {
        if (checkpointText.startsWith(stream.text) && Array.isArray(stream.segments) && stream.segments.length) {
            // Preserve already observed tool boundaries when a newer durable
            // checkpoint merely extends the text received over SSE.
            stream.segments[stream.segments.length - 1] += checkpointText.slice(stream.text.length);
        } else {
            // If the checkpoint cannot be reconciled with the visible prefix,
            // prefer the canonical text over potentially incomplete segments.
            stream.segments = [checkpointText];
        }
        stream.text = checkpointText;
        stream.pendingSegmentBreak = false;
        stream.lastSequence = sequence;
    }

    const active = ["pending", "running"].includes(turn.status);
    const terminalAlreadyObserved = ["completed", "failed", "cancelled", "interrupted"]
        .includes(stream.terminalStatus);
    if (active && !terminalAlreadyObserved) {
        stream.active = true;
        if (turn.error) {
            stream.terminalStatus = "uncertain";
            stream.statusLabel = "Turn outcome uncertain · partial output preserved";
        } else if (!stream.text) {
            stream.statusLabel = "Thinking…";
        } else if (["Thinking…", "Restoring saved live output…"].includes(stream.statusLabel)) {
            stream.statusLabel = "Resuming live response…";
        }
    } else if (active) {
        // A slower snapshot must not resurrect a turn that this browser has
        // already observed reaching a terminal state.
        stream.active = false;
    } else {
        stream.active = false;
        stream.terminalStatus = turn.status;
        stream.statusLabel = ({
            interrupted: turn.outcome_uncertain
                ? "Response interrupted · provider outcome uncertain · partial output preserved"
                : "Response interrupted · partial output preserved",
            failed: "Response failed · partial output preserved",
            cancelled: "Response stopped · partial output preserved",
        })[turn.status] || "Partial response preserved";
    }
    if (turn.error && ["running", "interrupted"].includes(turn.status)) {
        stream.error = turn.error;
        stream.outcomeNotice = turnOutcomeNotice(turn);
    } else {
        stream.outcomeNotice = "";
        if (!turn.error) stream.error = null;
    }
    const viewChanged = !previousView ||
        previousView.text !== stream.text ||
        previousView.userMessageId !== stream.userMessageId ||
        previousView.active !== stream.active ||
        previousView.terminalStatus !== stream.terminalStatus ||
        previousView.statusLabel !== stream.statusLabel ||
        previousView.error !== stream.error ||
        previousView.outcomeNotice !== stream.outcomeNotice;
    if (viewChanged) stream.snapshotRenderPending = true;
    return stream;
}

function restoreConversationStreamCheckpoints(state, residentId) {
    for (const turn of state?.active_turns || []) {
        restoreDurableTurnStream(turn, residentId);
    }
    for (const turn of state?.partial_turns || []) {
        restoreDurableTurnStream(turn, residentId);
    }
    renderActiveStreamsForResident(residentId, { changedOnly: true });
}

function removeLiveStream(turnId) {
    const stream = liveTurnStreams.get(turnId);
    if (!stream) return;
    if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer);
    if (stream.renderFrame !== null && stream.renderFrame !== undefined) {
        window.cancelAnimationFrame(stream.renderFrame);
        stream.renderFrame = null;
    }
    for (const element of stream.elements || []) element.remove();
    liveTurnStreams.delete(turnId);
}

function reconcileLiveStreamWithMessage(message) {
    if (message?.role !== "assistant" || typeof message.content !== "string") return;
    for (const [turnId, stream] of liveTurnStreams) {
        if (stream.residentId === selectedResidentId &&
            stream.conversationId === activeConversationId &&
            stream.text && stream.text === message.content) {
            removeLiveStream(turnId);
        }
    }
}

/**
 * Canonical House snapshots repair missed/lost SSE terminal events. A running
 * turn keeps its current activity label; absence of a running turn clears stale
 * activity and any transient partial stream for that resident.
 */
function reconcileResidentRuntimeStatus(residentId, activeTurn) {
    if (residentId !== selectedResidentId) return;
    if (activeTurn && ["pending", "running"].includes(activeTurn.status)) {
        activeTurnId = activeTurn.id;
        activeTurnOutcomeUncertain = Boolean(activeTurn.error || activeTurn.outcome_uncertain);
        if (!liveResidentActivity.has(residentId)) liveResidentActivity.set(residentId, "thinking");
        // Rebuild a visible placeholder from canonical active-turn state after
        // a page load or SSE reconnect that missed the original turn.started.
        const stream = restoreDurableTurnStream(activeTurn, residentId, activeConversationId);
        if (stream && !stream.text) stream.statusLabel = "Thinking…";
        return;
    }
    activeTurnId = null;
    activeTurnOutcomeUncertain = false;
    liveResidentActivity.delete(residentId);
    for (const [turnId, stream] of liveTurnStreams) {
        // A completed stream may still be waiting for its canonical message to
        // become visible. Only discard active streams when the snapshot proves
        // the turn is no longer running.
        if (stream.residentId === residentId &&
            stream.conversationId === activeConversationId &&
            stream.active) removeLiveStream(turnId);
    }
}

/**
 * Subscribe to role-scoped House normalized events. Durable conversation snapshots remain
 * canonical; terminal events trigger immediate reconciliation, with a slower
 * periodic refresh as a recovery safety net.
 */
let houseEventSource = null;
const liveResidentActivity = new Map();
let eventStreamHasOpened = false;
let eventAuthProbeInFlight = false;
let lastEventAuthProbeAt = 0;
let terminalSyncTimer = null;
let houseEventCount = 0;
let houseEventLastAt = null;
let houseEventLastType = null;

function setHouseEventStreamStatus(state, detail = "") {
    const indicator = document.getElementById("houseEventStreamStatus");
    if (!indicator) return;
    indicator.dataset.state = state;
    if (state === "connected") {
        indicator.textContent = houseEventCount
            ? `Live updates: connected · ${houseEventCount} events`
            : "Live updates: connected";
    } else if (state === "reconnecting") {
        indicator.textContent = "Live updates: reconnecting…";
    } else if (state === "error") {
        indicator.textContent = "Live updates: unavailable";
    } else {
        indicator.textContent = "Live updates: connecting…";
    }
    const lastEvent = houseEventLastAt
        ? `Last event: ${formatHouseUiTime(houseEventLastAt)} (${houseEventLastType || "unknown"})`
        : "No House events received in this browser session yet.";
    indicator.title = [detail || `Event stream ${state}.`, lastEvent].join("\n");
}

function noteHouseEventReceived(type, event = null) {
    houseEventCount += 1;
    houseEventLastAt = new Date();
    houseEventLastType = type;
    const cursor = event?.lastEventId || (() => {
        try { return JSON.parse(event?.data || "{}")?.stream_cursor; } catch { return null; }
    })();
    if (cursor && /^\d+$/.test(String(cursor))) {
        try { sessionStorage.setItem("houseEventCursor", String(cursor)); } catch {}
    }
    if (houseEventSource?.readyState === EventSource.OPEN) {
        setHouseEventStreamStatus("connected");
    }
}

function getParticipantSocialEventWorkspace() {
    if (currentAccessRole === "user") {
        return directMessagesWorkspace?.visible ? directMessagesWorkspace : socialWorkspace;
    }
    // Owner Social Oversight remains administrative. Linked human events belong
    // only to the separately scoped Direct Messages workspace.
    return currentParticipantAvailable && directMessagesWorkspace?.role === "user"
        ? directMessagesWorkspace
        : null;
}

function connectHouseEventStream() {
    if (houseEventSource) return;
    if (typeof EventSource !== "function") {
        setHouseEventStreamStatus("error", "This browser does not support EventSource.");
        return;
    }
    setHouseEventStreamStatus("connecting");
    let savedCursor = null;
    try { savedCursor = sessionStorage.getItem("houseEventCursor"); } catch {}
    const eventUrl = savedCursor && /^\d+$/.test(savedCursor)
        ? `/api/v1/events?after=${encodeURIComponent(savedCursor)}`
        : "/api/v1/events";
    const source = new EventSource(eventUrl, { withCredentials: true });
    houseEventSource = source;
    const socialWorkspaceEventTypes = [
        "social.contact_request.created",
        "social.contact_request.accepted",
        "social.contact_request.declined",
        "social.message_request.created",
        "social.message_request.accepted",
        "social.message_request.declined",
        "social.contact_request.withdrawn",
        "social.contact_request.expired",
        "social.contact.removed",
        "social.actor.blocked",
        "social.actor.unblocked",
        "social.message_request.withdrawn",
        "social.message_request.expired",
        "social.direct_message.queued",
        "social.direct_message.delivery_status_changed",
        "social.direct_message.created",
    ];
    for (const type of socialWorkspaceEventTypes) {
        source.addEventListener(type, () => {
            getParticipantSocialEventWorkspace()?.handleSocialEvent(type);
        });
    }
    source.addEventListener("client.update_available", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        if (typeof payload?.data?.version !== "string" ||
            (HOUSE_CLIENT_VERSION && payload.data.version === HOUSE_CLIENT_VERSION)) return;
        clientUpdatePending = true;
        showClientUpdateNotice();
        maybeReloadForClientUpdate();
    });

    source.addEventListener("house.replay.reset", event => {
        getParticipantSocialEventWorkspace()?.handleReplayReset();
        noteHouseEventReceived("house.replay.reset", event);
        // The requested cursor aged out of the bounded journal. Reconcile from
        // canonical House state; this is not a turn failure or a restart.
        void syncConversationState();
        if (currentAccessRole !== "user") {
            void refreshResidentLifecycles();
            if (selectedResidentId) void syncRuntimeRecovery(selectedResidentId);
        }
    });

    source.addEventListener("doctor.page.created", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        noteHouseEventReceived("doctor.page.created", event);
        if (currentAccessRole !== "owner" || !payload?.data) return;
        upsertDoctorReport(payload.data);
    });

    source.addEventListener("resident.lifecycle.changed", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        const residentId = payload?.resident_id;
        const lifecycle = payload?.data?.lifecycle;
        if (typeof residentId !== "string" || !lifecycle || typeof lifecycle !== "object") return;
        const previous = residentLifecycleStates.get(residentId) || {};
        residentLifecycleStates.set(residentId, { ...previous, ...lifecycle });
        updateResidentListItem(residents.find(resident => resident.id === residentId));
    });

    source.addEventListener("turn.started", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        if (!payload?.resident_id || !payload?.turn_id) return;
        applyHouseTurnTiming({
            ...(payload.data || {}),
            turn_id: payload.turn_id,
            resident_id: payload.resident_id,
            user_message_id: payload.user_message_id || payload.data?.user_message?.id || null,
        });
        const startedMessageId = payload.data?.user_message?.id;
        if (startedMessageId && pendingConversationInterjections.delete(startedMessageId)) {
            interjectBtn.disabled = pendingConversationInterjections.size > 0;
            if (payload.resident_id === selectedResidentId &&
                payload.conversation_id === activeConversationId) {
                showSystemMessage("Interjection accepted. The previous response has yielded or completed; the resident is receiving your guidance now.");
            }
        }
        updateResidentLiveActivity(payload.resident_id, "thinking");
        if (payload.resident_id !== selectedResidentId ||
            payload.conversation_id !== activeConversationId) return;
        // The durable user message travels in the same ordered event as
        // turn.started, so every connected client can place it before activity
        // even when its independent history refresh has not completed yet.
        if (payload.data?.user_message) {
            renderMessage(payload.data.user_message);
        }
        liveResidentActivity.set(payload.resident_id, "thinking");
        activeTurnOutcomeUncertain = false;
        // Resolve the turn ID and conversation from canonical House state.
        // Event IDs identify turns, but the selected chat may not be that turn's
        // conversation (for example, a scheduled autonomy turn).
        runtimeRecoveryStatus = "none";
        setResidentThinking(true, "thinking");
        const stream = getOrCreateLiveStream(payload);
        if (stream) {
            stream.statusLabel = "Thinking…";
            renderLiveStream(stream);
        }
        void syncConversationState();
    });

    source.addEventListener("turn.progress", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        if (!payload?.resident_id) return;
        applyHouseTurnTiming({
            ...(payload.data || {}),
            // The event's status is its progress phase; the durable turn state
            // is supplied separately by House as turn_status.
            status: payload.data?.turn_status || payload.data?.status || "running",
            turn_id: payload.turn_id,
            resident_id: payload.resident_id,
            user_message_id: payload.user_message_id || null,
        });
        const status = payload.data?.status;
        if (payload.data?.timer_tick || !status) return;
        const activity = ({
            waiting_for_resident_slot: "waiting_for_resident_slot",
            waiting_for_model_slot: "waiting_for_model_slot",
            preparing_resident_runtime: "preparing_runtime",
            preparing_context: "preparing_runtime",
        })[status] || "thinking";
        updateResidentLiveActivity(payload.resident_id, activity);
        if (payload.resident_id !== selectedResidentId ||
            payload.conversation_id !== activeConversationId) return;
        const resident = residents.find(item => item.id === payload.resident_id);
        const residentName = resident?.name || "The resident";
        const residentPossessive = resident?.name ? `${resident.name}'s` : "the resident's";
        const labels = {
            preparing_resident_runtime: `Preparing ${residentPossessive} runtime…`,
            preparing_context: `Preparing ${residentPossessive} conversation context…`,
            waiting_for_resident_slot: `Waiting for ${residentPossessive} turn…`,
            waiting_for_model_slot: "Waiting for an inference slot…",
            model_slot_acquired: `Inference slot acquired · starting ${residentName}…`,
            model_processing: `${residentName} is processing…`,
            model_thinking: `${residentName} is thinking · private reasoning hidden…`,
            vision_model_handoff: `Preparing image analysis for ${residentName}…`,
            resident_model_handoff: `${residentName} is consulting a specialist…`,
            resident_model_returned: `Specialist work complete · ${residentName} is continuing…`,
            resident_model_handoff_failed: `Specialist unavailable · ${residentName} is continuing…`,
            vision_analysis_failed: `Image analysis unavailable · ${residentName} is continuing…`,
        };
        const label = labels[status];
        if (!label) return;
        liveResidentActivity.set(payload.resident_id, status);
        setResidentThinking(true, status);
        const stream = getOrCreateLiveStream(payload);
        if (stream) {
            stream.statusLabel = label;
            renderLiveStream(stream);
        }
    });

    source.addEventListener("tool.call.status", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        if (!payload?.resident_id) return;
        const status = payload.data?.status;
        if (status === "awaiting_approval") updateResidentLiveActivity(payload.resident_id, "awaiting_approval");
        else if (["requested", "executing"].includes(status)) updateResidentLiveActivity(payload.resident_id, "using_tool");
        else if (["succeeded", "failed", "not_executed", "uncertain"].includes(status)) updateResidentLiveActivity(payload.resident_id, "thinking");
        if (payload.resident_id !== selectedResidentId ||
            !["requested", "awaiting_approval", "executing", "succeeded", "failed", "not_executed", "uncertain"].includes(status)) return;
        const stream = getOrCreateLiveStream(payload);
        if (payload.conversation_id === activeConversationId) {
            liveResidentActivity.set(payload.resident_id, status);
            setResidentThinking(true, status);
        }
        if (stream) {
            stream.statusLabel = ({
                requested: "Tool request received…",
                awaiting_approval: "Waiting for your approval…",
                executing: "Using a House capability…",
                succeeded: "Tool finished · Continuing…",
                failed: "Tool failed · Continuing…",
                not_executed: "Tool was not executed…",
                uncertain: "Tool outcome uncertain…",
            })[status] || "Working…";
            // Create a visible notice at the first lifecycle event, then update
            // that same notice through approval, execution, and its final outcome.
            // This keeps pending calls visible and avoids duplicate bubbles.
            const capability = payload.data?.capability || "unknown capability";
            const rawTarget = payload.data?.display_target || payload.data?.arguments?.path ||
                payload.data?.arguments?.directory || payload.data?.arguments?.relative_path ||
                payload.data?.arguments?.query || "";
            const target = typeof rawTarget === "string" ? rawTarget.trim().slice(0, 180) : "";
            const callId = String(payload.data?.call_id || payload.data?.tool_call_id || `missing-call-id:${capability}`);
            const notices = stream.toolNotices || (stream.toolNotices = []);
            let notice = notices.find(item => item.callId === callId);
            if (!notice) {
                notice = {
                    callId,
                    capability,
                    displayTarget: target,
                    afterSegmentIndex: Math.max(0, (stream.segments?.length || 1) - 1),
                    status,
                    error: payload.data?.error || null,
                    _houseOrder: notices.length,
                };
                notices.push(notice);
            } else {
                notice.status = status;
                notice.capability = capability || notice.capability;
                notice.displayTarget = target || notice.displayTarget;
                notice.error = payload.data?.error || notice.error || null;
            }
            for (const duplicate of chatContainer.querySelectorAll(".tool-use-group")) {
                if (duplicate.dataset.toolTurnId === stream.turnId &&
                    !duplicate.classList.contains("live-tool-notice")) duplicate.remove();
            }
            // Defer the split until assistant text resumes, but never hide the
            // individual call while it is waiting for approval or execution.
            if (stream.segments?.at(-1)) stream.pendingSegmentBreak = true;
            renderLiveStream(stream);
        }
        if (status === "awaiting_approval") void pollToolApprovalQueue();
    });

    source.addEventListener("assistant.content.delta", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        const delta = payload?.data?.text;
        if (typeof delta !== "string" || delta.length === 0) return;
        updateResidentLiveActivity(payload.resident_id, "responding");
        const stream = getOrCreateLiveStream(payload);
        if (!stream) return;
        if (Number.isInteger(payload.sequence) && payload.sequence <= stream.lastSequence) return;
        if (Number.isInteger(payload.sequence)) stream.lastSequence = payload.sequence;
        stream.text += delta;
        if (!Array.isArray(stream.segments) || !stream.segments.length) stream.segments = [""];
        if (stream.pendingSegmentBreak && stream.segments.at(-1)) stream.segments.push("");
        stream.pendingSegmentBreak = false;
        stream.segments[stream.segments.length - 1] += delta;
        stream.statusLabel = "Writing…";
        if (payload.resident_id === selectedResidentId &&
            payload.conversation_id === activeConversationId) {
            liveResidentActivity.set(payload.resident_id, "responding");
            setResidentThinking(true, "responding");
            renderLiveStream(stream);
        }
    });

    source.addEventListener("turn.uncertain", event => {
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        applyHouseTurnTiming({
            ...(payload.data || {}),
            turn_id: payload.turn_id,
            resident_id: payload.resident_id,
            user_message_id: payload.user_message_id || null,
        });
        updateResidentLiveActivity(payload.resident_id, "outcome_uncertain");
        showUncertainTurnNotice({
            id: payload.turn_id,
            resident_id: payload.resident_id,
            conversation_id: payload.conversation_id,
            user_message_id: payload.user_message_id || null,
            status: "interrupted",
            outcome_uncertain: true,
            error: payload.data?.error ||
                "The inference provider did not confirm backend cancellation.",
        });
        if (payload.resident_id !== selectedResidentId ||
            payload.conversation_id !== activeConversationId) return;
        liveResidentActivity.delete(payload.resident_id);
        // Local House execution is drained; retain provider uncertainty in the
        // recovery record instead of leaving a phantom active Stop control.
        activeTurnId = null;
        activeTurnOutcomeUncertain = false;
        setResidentThinking(false);
        updateTurnControls();
        void syncConversationState();
        if (currentAccessRole !== "user") {
            void Promise.all([
                refreshResidentWorkRecovery(payload.resident_id),
                refreshResidentLifecycles(),
            ]).then(() => {
                residentWorkRecoveryOpen.add(payload.resident_id);
                renderResidentList();
            }).catch(error => console.warn("Provider recovery refresh failed:", error.message));
        }
    });

    for (const type of ["turn.completed", "turn.failed", "turn.cancelled"]) {
        source.addEventListener(type, event => {
            let payload;
            try { payload = JSON.parse(event.data); } catch { return; }
            applyHouseTurnTiming({
                ...(payload.data || {}),
                turn_id: payload.turn_id,
                resident_id: payload.resident_id,
                user_message_id: payload.user_message_id || null,
            });
            liveResidentActivity.delete(payload.resident_id);
            updateResidentLiveActivity(payload.resident_id, null);
            if (payload.resident_id === selectedResidentId &&
                payload.conversation_id === activeConversationId &&
                activeTurnId === payload.turn_id) {
                activeTurnId = null;
                activeTurnOutcomeUncertain = false;
                updateTurnControls();
                setResidentThinking(false);
            }
            const stream = liveTurnStreams.get(payload.turn_id);
            if (type === "turn.completed" && payload.data?.yielded_for_interjection === true) {
                removeLiveStream(payload.turn_id);
            } else if (type !== "turn.completed" && stream?.text) {
                stream.active = false;
                stream.terminalStatus = type === "turn.cancelled" ? "cancelled" : "failed";
                stream.statusLabel = type === "turn.cancelled"
                    ? "Response stopped · partial output preserved"
                    : "Response failed · partial output preserved";
                renderLiveStream(stream);
            } else if (type !== "turn.completed") {
                removeLiveStream(payload.turn_id);
            } else if (stream) {
                stream.active = false;
                stream.terminalStatus = "completed";
                stream.statusLabel = stream.text ? "Finishing response…" : "Finishing…";
                if (payload.resident_id === selectedResidentId &&
                    payload.conversation_id === activeConversationId) renderLiveStream(stream);
                // The adapter emits completion just before House persists the
                // returned assistant message. Give canonical storage time to
                // catch up, then reconcile; never make the transient bubble
                // itself authoritative.
                if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer);
                stream.cleanupTimer = setTimeout(() => removeLiveStream(payload.turn_id), 10_000);
            }
            if (payload.resident_id !== selectedResidentId ||
                payload.conversation_id !== activeConversationId) return;
            // The originating browser receives the final POST result and owns
            // its detailed notice. Other open clients still need a truthful
            // terminal-status signal without treating provider failure as proof
            // that the House turn itself is terminal.
            if (!sendingResidentIds.has(payload.resident_id)) {
                if (type === "turn.failed") {
                    const detail = payload.data?.error;
                    showSystemMessage(detail
                        ? `The resident runtime reported an issue: ${detail}. House is checking the turn outcome.`
                        : "The resident runtime reported an issue. House is checking the turn outcome.");
                } else if (type === "turn.cancelled") {
                    showSystemMessage("The resident's response was stopped in another House window.");
                }
            }
            if (terminalSyncTimer) clearTimeout(terminalSyncTimer);
            terminalSyncTimer = setTimeout(() => {
                terminalSyncTimer = null;
                void syncConversationState();
            }, 300);
            if (type === "turn.completed") {
                // The turn's durable completion also closes lifecycle controls
                // such as house_rest. Refresh the canonical resident state now
                // instead of waiting for the periodic lifecycle poll.
                if (currentAccessRole !== "user") void refreshResidentLifecycles();
            }
            if (type === "turn.completed" && stream) {
                setTimeout(() => {
                    if (liveTurnStreams.has(payload.turn_id) && payload.resident_id === selectedResidentId) {
                        void syncConversationState();
                    }
                }, 1_500);
            }
        });
    }

    for (const type of [
        "resident.lifecycle.changed", "turn.started", "turn.progress", "tool.call.status", "assistant.content.delta",
        "turn.completed", "turn.failed", "turn.cancelled", "turn.uncertain", "house.replay.reset",
    ]) {
        source.addEventListener(type, event => noteHouseEventReceived(type, event));
    }

    source.onopen = () => {
        setHouseEventStreamStatus("connected");
        // The server checkpoints each assistant delta. Keep the visible prefix
        // while the canonical snapshot refreshes it to the latest durable
        // sequence; never throw away text merely because SSE reconnected.
        if (eventStreamHasOpened) {
            for (const stream of liveTurnStreams.values()) {
                if (stream.active) stream.statusLabel = "Restoring saved live output…";
                renderLiveStream(stream);
            }
        }
        eventStreamHasOpened = true;
        // Reconcile canonical state after initial connect and every reconnect.
        void checkClientVersion(); // Reconcile updates missed while disconnected.
        void syncConversationState();
        if (currentAccessRole !== "user") {
            void refreshResidentLifecycles();
            if (selectedResidentId) void syncRuntimeRecovery(selectedResidentId);
        }
    };

    source.onerror = () => {
        setHouseEventStreamStatus("reconnecting",
            "The browser lost the House event connection and is retrying automatically. Session authentication is checked separately.");
        const now = Date.now();
        if (eventAuthProbeInFlight || now - lastEventAuthProbeAt < 30_000) return;
        lastEventAuthProbeAt = now;
        eventAuthProbeInFlight = true;
        apiFetch(`${API_BASE_URL}/residents`, { cache: "no-store" })
            .catch(error => console.warn("House event stream authentication check failed:", error.message))
            .finally(() => { eventAuthProbeInFlight = false; });
    };

    window.addEventListener("beforeunload", () => {
        void humanInteractionLeaseController.dispose();
        source.close();
        if (houseEventSource === source) houseEventSource = null;
    }, { once: true });
}

const memoryPalaceBtn = document.getElementById("memoryPalaceBtn");
const memoryPalaceModal = document.getElementById("memoryPalaceModal");
const closeMemoryPalaceBtn = document.getElementById("closeMemoryPalaceBtn");
const memoryPalaceSearch = document.getElementById("memoryPalaceSearch");
const memoryPalaceSearchBtn = document.getElementById("memoryPalaceSearchBtn");
const memoryPalaceClearBtn = document.getElementById("memoryPalaceClearBtn");
const memoryPalaceStatus = document.getElementById("memoryPalaceStatus");
const memoryPalaceShelves = document.getElementById("memoryPalaceShelves");
const memoryPalaceDetail = document.getElementById("memoryPalaceDetail");
const memoryPalaceStatusFilter = document.getElementById("memoryPalaceStatusFilter");
const memoryShelfNames = {
    fact: "Knowledge", preference: "Preferences", goal: "Intentions",
    task: "Tasks", working_note: "Working Notes & Reflections",
    conversation_entry: "Conversation Memories"
};
let activePalaceMemory = null;

function palaceElement(tag, className, textContent) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (textContent !== undefined && textContent !== null) element.textContent = String(textContent);
    return element;
}

async function palaceRequest(path, options = {}) {
    const response = await apiFetch(path, { cache: "no-store", ...options });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "Memory operation failed");
    return result.data;
}

function palaceAction(label, handler, variant = "btn-secondary") {
    const button = palaceElement("button", "btn " + variant, label);
    button.type = "button";
    button.addEventListener("click", () => Promise.resolve(handler()).catch(error => {
        memoryPalaceStatus.textContent = "Memory action failed: " + error.message;
    }));
    return button;
}

async function showPalaceHistory(memory) {
    const path = API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) +
        "/memories/" + encodeURIComponent(memory.id) + "/history";
    const history = await palaceRequest(path);
    const panel = palaceElement("section", "palace-history");
    panel.appendChild(palaceElement("h4", "", "Revision history"));
    for (const revision of history) {
        const entry = palaceElement("article", "palace-history-entry");
        entry.append(
            palaceElement("strong", "", "Revision " + revision.revision + " · " + revision.status),
            palaceElement("small", "", (revision.created_at || "Unknown date") + " · " + revision.created_by + " · " + revision.change_kind),
            palaceElement("p", "palace-detail-content", revision.content),
            palaceElement("small", "", revision.change_reason || "No change reason recorded")
        );
        panel.appendChild(entry);
    }
    memoryPalaceDetail.appendChild(panel);
}

async function showPalaceLinks(memory) {
    const path = API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) +
        "/memory-links?memory_id=" + encodeURIComponent(memory.id);
    const links = await palaceRequest(path);
    const panel = palaceElement("section", "palace-links");
    panel.appendChild(palaceElement("h4", "", "Memory relationships"));
    if (!links.length) panel.appendChild(palaceElement("p", "palace-detail-meta", "No relationships recorded."));
    for (const link of links) {
        const isSource = link.source_memory_id === memory.id;
        const entry = palaceElement("article", "palace-history-entry");
        entry.append(
            palaceElement("strong", "", link.relation + " · " + link.status),
            palaceElement("p", "palace-detail-content", isSource ? link.target_content : link.source_content),
            palaceElement("small", "", [link.notes, link.evidence_ids?.length ? "Evidence: " + link.evidence_ids.join(", ") : null].filter(Boolean).join(" · "))
        );
        if (currentAccessRole === "owner" && link.status === "active") {
            entry.appendChild(palaceAction("Retract relationship", async () => {
                const reason = window.prompt("Why should this relationship be retracted?");
                if (!reason || !reason.trim()) return;
                await palaceRequest(API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) +
                    "/memory-links/" + encodeURIComponent(link.id) + "/retract", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ reason })
                });
                memoryPalaceDetail.replaceChildren();
                await showPalaceLinks(memory);
                memoryPalaceStatus.textContent = "Relationship retracted. Any superseded memory with no remaining active superseding link was restored.";
            }));
        }
        panel.appendChild(entry);
    }
    memoryPalaceDetail.appendChild(panel);
}

async function palaceChangeStatus(memory, status, reason) {
    const path = API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) +
        "/memories/" + encodeURIComponent(memory.id) + "/status";
    await palaceRequest(path, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, reason })
    });
    activePalaceMemory = null;
    await loadMemoryPalace();
}

function showPalaceMemory(memory) {
    activePalaceMemory = memory;
    memoryPalaceDetail.replaceChildren();
    const heading = palaceElement("h3", "", memory.metadata?.dreaming_type
        ? "Reflection · " + memory.metadata.dreaming_type
        : (memoryShelfNames[memory.type] || memory.type));
    const status = palaceElement("span", "palace-memory-status", memory.status || "active");
    const content = palaceElement("p", "palace-detail-content", memory.content);
    const meta = palaceElement("div", "palace-detail-meta");
    const details = [
        "Saved: " + (memory.created_at || "unknown"),
        "Updated: " + (memory.updated_at || memory.created_at || "unknown"),
        "Revision: " + (memory.revision || 1),
        memory.metadata?.source ? "Source: " + memory.metadata.source : null,
        Array.isArray(memory.metadata?.source_experience_ids) ? "Evidence: " + memory.metadata.source_experience_ids.join(", ") : null,
        Array.isArray(memory.metadata?.source_ids) ? "Dreaming sources: " + memory.metadata.source_ids.join(", ") : null,
        Array.isArray(memory.tags) && memory.tags.length ? "Tags: " + memory.tags.join(", ") : null
    ].filter(Boolean);
    meta.textContent = details.join("\n");
    memoryPalaceDetail.append(heading, status, content, meta);

    const actions = palaceElement("div", "palace-memory-actions");
    actions.appendChild(palaceAction("Relationships", () => showPalaceLinks(memory)));
    actions.appendChild(palaceAction("Revision history", () => showPalaceHistory(memory)));
    if (currentAccessRole === "owner") {
        if (memory.status !== "deleted" && memory.status !== "superseded") {
            actions.appendChild(palaceAction("Revise", async () => {
                const nextContent = window.prompt("Corrected memory content:", memory.content);
                if (nextContent === null || !nextContent.trim()) return;
                const reason = window.prompt("Why is this memory changing?");
                if (reason === null || !reason.trim()) return;
                const path = API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) + "/memories/" + encodeURIComponent(memory.id);
                await palaceRequest(path, {
                    method: "PUT", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ content: nextContent.trim(), reason })
                });
                activePalaceMemory = null;
                await loadMemoryPalace();
                memoryPalaceStatus.textContent = "Memory revised. The previous version remains in history.";
            }));
            actions.appendChild(palaceAction("Manage tags", async () => {
                const existing = (memory.tags || []).join(", ");
                const value = window.prompt("Tags (comma-separated):", existing);
                if (value === null) return;
                const tags = value.split(",").map(item => item.trim()).filter(Boolean);
                const path = API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) + "/memories/" + encodeURIComponent(memory.id) + "/tags";
                const current = (memory.tags || []).map(tag => tag.toLowerCase());
                const next = tags.map(tag => tag.toLowerCase());
                const add = tags.filter(tag => !current.includes(tag.toLowerCase()));
                const remove = (memory.tags || []).filter(tag => !next.includes(tag.toLowerCase()));
                if (add.length) await palaceRequest(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "add", tags: add }) });
                if (remove.length) await palaceRequest(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "remove", tags: remove }) });
                activePalaceMemory = null;
                await loadMemoryPalace();
                memoryPalaceStatus.textContent = "Memory tags updated.";
            }));
            actions.appendChild(palaceAction("Link memory", async () => {
                const target = window.prompt("Target memory ID:");
                if (!target || !target.trim()) return;
                const relation = window.prompt("Relationship (supports, contradicts, derived_from, refines, supersedes, related_to, part_of, caused_by, corroborates, expands):", "related_to");
                if (!relation) return;
                const notes = window.prompt("Optional explanation:", "") || "";
                await palaceRequest(API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) + "/memory-links", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ source_memory_id: memory.id, target_memory_id: target.trim(), relation: relation.trim(), notes })
                });
                await showPalaceLinks(memory);
            }));
        }
        if (memory.status === "active") {
            actions.appendChild(palaceAction("Dispute", async () => {
                const reason = window.prompt("Why is this memory disputed?");
                if (reason && reason.trim()) await palaceChangeStatus(memory, "disputed", reason);
            }));
            actions.appendChild(palaceAction("Archive", async () => {
                if (window.confirm("Archive this memory? It will remain preserved but leave ordinary recall.")) {
                    await palaceChangeStatus(memory, "archived", "Archived from the owner Memory Palace.");
                }
            }));
            actions.appendChild(palaceAction("Delete", async () => {
                if (window.confirm("Move this memory to Deleted? Its revision history will be retained.")) {
                    await palaceChangeStatus(memory, "deleted", "Moved to Deleted from the owner Memory Palace.");
                }
            }, "btn-danger"));
        } else if (["disputed", "archived", "deleted"].includes(memory.status)) {
            actions.appendChild(palaceAction("Restore", async () => {
                const reason = window.prompt("Why should this memory return to active recall?");
                if (reason && reason.trim()) await palaceChangeStatus(memory, "active", reason);
            }));
        }
    }
    memoryPalaceDetail.appendChild(actions);
}

function renderMemoryPalace(memories) {
    memoryPalaceShelves.replaceChildren();
    memoryPalaceDetail.replaceChildren(
        palaceElement("h3", "", "Memory details"),
        palaceElement("p", "palace-detail-content", "Choose a memory to inspect its content, evidence, history, and relationships.")
    );
    if (!memories.length) {
        memoryPalaceShelves.appendChild(palaceElement("div", "palace-empty", "No memories match this view yet."));
        return;
    }
    const groups = new Map();
    for (const memory of memories) {
        const key = memory.type || "other";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(memory);
    }
    for (const [type, items] of groups) {
        const shelf = palaceElement("section", "palace-shelf");
        shelf.appendChild(palaceElement("h3", "", memoryShelfNames[type] || type));
        for (const memory of items) {
            const button = palaceElement("button", "palace-memory");
            button.type = "button";
            const text = palaceElement("span", "", memory.content.length > 180 ? memory.content.slice(0, 177) + "…" : memory.content);
            const date = palaceElement("small", "", (memory.status || "active") + " · rev " + (memory.revision || 1) + " · " + (memory.updated_at || memory.created_at || "Date unavailable"));
            button.append(text, date);
            button.addEventListener("click", () => showPalaceMemory(memory));
            shelf.appendChild(button);
        }
        memoryPalaceShelves.appendChild(shelf);
    }
}

async function loadMemoryPalace() {
    if (!selectedResidentId) { memoryPalaceStatus.textContent = "Select a resident first."; return; }
    const resident = residents.find(item => item.id === selectedResidentId);
    memoryPalaceStatus.textContent = "Exploring " + (resident?.name || "resident") + "'s memory shelves…";
    memoryPalaceShelves.replaceChildren();
    try {
        const params = new URLSearchParams({ limit: "200" });
        const search = memoryPalaceSearch.value.trim();
        if (search) params.set("search", search);
        const status = memoryPalaceStatusFilter?.value || "active,disputed";
        if (status) params.set("status", status);
        const result = await palaceRequest(API_BASE_URL + "/residents/" + encodeURIComponent(selectedResidentId) + "/memories?" + params, { cache: "no-store" });
        const memories = Array.isArray(result) ? result : [];
        renderMemoryPalace(memories);
        memoryPalaceStatus.textContent = memories.length + " memory record(s) · " + (resident?.name || "Resident") + "'s private palace";
    } catch (error) {
        memoryPalaceStatus.textContent = "Memory Palace unavailable: " + error.message;
    }
}
function openMemoryPalace() {
    if (!selectedResidentId) return;
    memoryPalaceModal.classList.remove("hidden");
    memoryPalaceSearch.value = "";
    if (memoryPalaceStatusFilter) memoryPalaceStatusFilter.value = "active,disputed";
    activePalaceMemory = null;
    void loadMemoryPalace();
}
function closeMemoryPalace() { memoryPalaceModal.classList.add("hidden"); }
/**
 * Initialize the UI
 */

const manageUsersBtn = document.getElementById("manageUsersBtn");
const manageUsersModal = document.getElementById("manageUsersModal");
const houseUsersList = document.getElementById("houseUsersList");
const houseUsersStatus = document.getElementById("houseUsersStatus");
const createHouseUserForm = document.getElementById("createHouseUserForm");
const createHouseUserBtn = document.getElementById("createHouseUserBtn");
const houseUserKeyReveal = document.getElementById("houseUserKeyReveal");
const houseUserKeyValue = document.getElementById("houseUserKeyValue");

function userManagementElement(tag, className, textContent) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (textContent !== undefined) element.textContent = textContent;
    return element;
}

function revealHouseUserKey(key, description = "This credential will only be shown once.") {
    houseUserKeyValue.value = key;
    document.getElementById("houseUserKeyRevealNote").textContent = description;
    houseUserKeyReveal.hidden = false;
    houseUserKeyValue.focus();
    houseUserKeyValue.select();
}

async function loadHouseUserManagement() {
    if (currentAccessRole !== "owner") return;
    houseUsersStatus.textContent = "Loading accounts and access grants…";
    houseUsersList.replaceChildren();
    try {
        const [usersResponse, allResidents] = await Promise.all([
            apiFetch(API_BASE_URL + "/users", { cache: "no-store" }),
            loadAllResidentAccessOptions({ apiFetch, apiBaseUrl: API_BASE_URL, perPage: 200 }),
        ]);
        const usersResult = await usersResponse.json();
        if (!usersResponse.ok || !usersResult.success) throw new Error(usersResult.error || "Could not load users");
        const users = Array.isArray(usersResult.data) ? usersResult.data : [];
        if (!users.length) {
            houseUsersStatus.textContent = "No human user accounts have been created.";
            return;
        }
        houseUsersStatus.textContent = users.length + " account" + (users.length === 1 ? "" : "s");
        for (const user of users) {
            const [accessResponse, keysResponse] = await Promise.all([
                apiFetch(API_BASE_URL + "/users/" + encodeURIComponent(user.id) + "/resident-access", { cache: "no-store" }),
                apiFetch(API_BASE_URL + "/users/" + encodeURIComponent(user.id) + "/api-keys", { cache: "no-store" }),
            ]);
            const accessResult = await accessResponse.json();
            const keysResult = await keysResponse.json();
            if (!accessResponse.ok || !accessResult.success) throw new Error(accessResult.error || "Could not load resident grants");
            if (!keysResponse.ok || !keysResult.success) throw new Error(keysResult.error || "Could not load account keys");
            const granted = new Set((accessResult.data || []).map(item => item.resident_id));
            const card = userManagementElement("section", "house-card");
            card.style.cssText = "border:1px solid var(--house-border);border-radius:12px;padding:14px;background:var(--house-surface);";
            const heading = userManagementElement("div");
            heading.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;";
            const identity = userManagementElement("div");
            identity.append(
                userManagementElement("strong", "", user.display_name),
                userManagementElement("div", "", "@" + user.login_name),
            );
            identity.lastChild.style.cssText = "font-size:.84rem;color:var(--house-muted);margin-top:3px;";
            const actions = userManagementElement("div");
            actions.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;align-items:center;";
            actions.appendChild(userManagementElement("span", "", user.status === "active" ? "Active" : "Disabled"));
            const toggle = userManagementElement("button", "btn btn-secondary", user.status === "active" ? "Disable account" : "Enable account");
            toggle.type = "button";
            toggle.addEventListener("click", async () => {
                toggle.disabled = true;
                try {
                    const response = await apiFetch(API_BASE_URL + "/users/" + encodeURIComponent(user.id), {
                        method: "PATCH", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ status: user.status === "active" ? "disabled" : "active" }),
                    });
                    const result = await response.json();
                    if (!response.ok || !result.success) throw new Error(result.error || "Could not update account");
                    await loadHouseUserManagement();
                } catch (error) {
                    houseUsersStatus.textContent = error.message;
                    toggle.disabled = false;
                }
            });
            const addKey = userManagementElement("button", "btn btn-secondary", "Add key");
            addKey.type = "button";
            addKey.disabled = user.status !== "active";
            addKey.addEventListener("click", async () => {
                const label = window.prompt("Label for this new key:", "Additional key");
                if (label === null) return;
                try {
                    const response = await apiFetch(API_BASE_URL + "/users/" + encodeURIComponent(user.id) + "/api-keys", {
                        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label }),
                    });
                    const result = await response.json();
                    if (!response.ok || !result.success) throw new Error(result.error || "Could not create key");
                    revealHouseUserKey(result.data.api_key, "New key for " + user.display_name + ". Copy it now; only its prefix will remain visible in the account list.");
                    await loadHouseUserManagement();
                } catch (error) { houseUsersStatus.textContent = error.message; }
            });
            actions.append(addKey, toggle);
            heading.append(identity, actions);
            card.appendChild(heading);

            const grants = userManagementElement("fieldset");
            grants.style.cssText = "border:1px solid var(--house-border);border-radius:9px;padding:10px;margin:14px 0;";
            grants.appendChild(userManagementElement("legend", "", "Resident access"));
            if (!allResidents.length) grants.appendChild(userManagementElement("p", "", "Create a resident before granting access."));
            for (const resident of allResidents) {
                const label = userManagementElement("label");
                label.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 0;";
                const checkbox = userManagementElement("input");
                checkbox.type = "checkbox";
                checkbox.checked = granted.has(resident.id);
                checkbox.disabled = user.status !== "active";
                checkbox.addEventListener("change", async () => {
                    const nextChecked = checkbox.checked;
                    checkbox.disabled = true;
                    try {
                        const method = nextChecked ? "PUT" : "DELETE";
                        const response = await apiFetch(
                            API_BASE_URL + "/users/" + encodeURIComponent(user.id) + "/resident-access/" + encodeURIComponent(resident.id),
                            { method }
                        );
                        const result = await response.json();
                        if (!response.ok || !result.success) throw new Error(result.error || "Could not change resident access");
                        houseUsersStatus.textContent = (nextChecked ? "Granted " : "Revoked ") + resident.name + " for " + user.display_name + ".";
                        await loadHouseUserManagement();
                    } catch (error) {
                        checkbox.checked = !nextChecked;
                        checkbox.disabled = false;
                        houseUsersStatus.textContent = error.message;
                    }
                });
                label.append(checkbox, document.createTextNode(resident.name + (resident.status === "deactivated" ? " · deactivated" : "")));
                grants.appendChild(label);
            }
            card.appendChild(grants);

            const keySection = userManagementElement("div");
            keySection.style.cssText = "display:grid;gap:6px;";
            keySection.appendChild(userManagementElement("strong", "", "API keys"));
            const keys = Array.isArray(keysResult.data) ? keysResult.data : [];
            if (!keys.length) keySection.appendChild(userManagementElement("p", "", "No keys registered."));
            for (const key of keys) {
                const row = userManagementElement("div");
                row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:.84rem;";
                const details = userManagementElement("span", "", key.label + " · " + key.key_prefix + "… · " + (key.revoked_at ? "Revoked" : "Active") + (key.last_used_at ? " · Last used " + formatHouseUiDateTime(key.last_used_at) : ""));
                row.appendChild(details);
                if (!key.revoked_at) {
                    const revoke = userManagementElement("button", "btn btn-secondary", "Revoke");
                    revoke.type = "button";
                    revoke.addEventListener("click", async () => {
                        if (!window.confirm("Revoke this key? Existing browser sessions remain valid until they expire. Disable the account to end sessions immediately.")) return;
                        try {
                            const response = await apiFetch(API_BASE_URL + "/users/" + encodeURIComponent(user.id) + "/api-keys/" + encodeURIComponent(key.id), { method: "DELETE" });
                            const result = await response.json();
                            if (!response.ok || !result.success) throw new Error(result.error || "Could not revoke key");
                            await loadHouseUserManagement();
                        } catch (error) { houseUsersStatus.textContent = error.message; }
                    });
                    row.appendChild(revoke);
                }
                keySection.appendChild(row);
            }
            card.appendChild(keySection);
            houseUsersList.appendChild(card);
        }
    } catch (error) {
        houseUsersStatus.textContent = "User management unavailable: " + error.message;
    }
}

function openHouseUserManagement() {
    if (currentAccessRole !== "owner") return;
    houseUserKeyReveal.hidden = true;
    houseUserKeyValue.value = "";
    manageUsersModal.classList.remove("hidden");
    void loadHouseUserManagement();
}

manageUsersBtn?.addEventListener("click", openHouseUserManagement);
document.getElementById("closeManageUsersBtn")?.addEventListener("click", () => manageUsersModal.classList.add("hidden"));
document.getElementById("closeManageUsersFooterBtn")?.addEventListener("click", () => manageUsersModal.classList.add("hidden"));
document.getElementById("refreshHouseUsersBtn")?.addEventListener("click", () => void loadHouseUserManagement());
manageUsersModal?.addEventListener("click", event => {
    if (event.target === manageUsersModal) manageUsersModal.classList.add("hidden");
});
document.getElementById("copyHouseUserKeyBtn")?.addEventListener("click", async () => {
    const key = houseUserKeyValue.value;
    try {
        await navigator.clipboard.writeText(key);
        houseUsersStatus.textContent = "Key copied.";
    } catch {
        houseUserKeyValue.focus();
        houseUserKeyValue.select();
        houseUsersStatus.textContent = "Clipboard access was unavailable; copy the selected key manually.";
    }
});
document.getElementById("dismissHouseUserKeyBtn")?.addEventListener("click", () => {
    houseUserKeyReveal.hidden = true;
    houseUserKeyValue.value = "";
});
createHouseUserForm?.addEventListener("submit", async event => {
    event.preventDefault();
    if (currentAccessRole !== "owner") return;
    createHouseUserBtn.disabled = true;
    houseUsersStatus.textContent = "Creating account…";
    try {
        const response = await apiFetch(API_BASE_URL + "/users", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                login_name: document.getElementById("houseUserLoginName").value.trim(),
                display_name: document.getElementById("houseUserDisplayName").value.trim(),
                key_label: document.getElementById("houseUserKeyLabel").value.trim() || "Primary key",
            }),
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || "Could not create user");
        revealHouseUserKey(result.data.key.api_key,
            "Created " + result.data.user.display_name + ". Copy this key and deliver it securely. No resident access has been granted yet.");
        createHouseUserForm.reset();
        document.getElementById("houseUserKeyLabel").value = "Primary key";
        await loadHouseUserManagement();
        houseUsersStatus.textContent = "Account created. It has no resident access until you grant it.";
    } catch (error) {
        houseUsersStatus.textContent = error.message;
    } finally {
        createHouseUserBtn.disabled = false;
    }
});

async function init() {
    try {
        const sessionResponse = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
        const session = sessionResponse.ok ? await sessionResponse.json() : null;
        if (session?.data?.authenticated) {
            setAccessRole(session.data.role, session.data.participant);
            if (currentAccessRole === "user") await loadUserTimeZone();
        } else {
            // A House restart invalidates its in-memory browser sessions. Do not
            // rely on the first protected API request to happen to produce a
            // 401 before showing the key prompt: make unauthenticated startup
            // an explicit, blocking authentication step.
            await requestOwnerLogin();
            ownerLoginInProgress = null;
            if (currentAccessRole === "owner") startToolApprovalWatch();
        }
    } catch {}
    await fetchResidents();
    mountDirectoryAccessManager({
        button: document.getElementById("directoryAccessManagerBtn"),
        modal: document.getElementById("directoryAccessManagerModal"),
        apiFetch,
        apiBaseUrl: API_BASE_URL,
        getAccessRole: () => currentAccessRole,
    });
    try {
        if (currentAccessRole !== "user") {
            const settingsResponse = await apiFetch(`${API_BASE_URL}/settings`, { cache: "no-store" });
            const settingsResult = await settingsResponse.json();
            if (settingsResponse.ok && settingsResult.success) {
                ownerDisplayName = settingsResult.data.owner_display_name || "Owner";
            }
        }
    } catch (error) {
        console.debug("Owner display name unavailable; using Owner:", error.message);
    }
    houseSettingsBtn?.addEventListener('click', () => openSettings().catch(e => alert(e.message)));
    document.getElementById("checkHouseVersionBtn")?.addEventListener("click", () => {
        void loadHouseVersionStatus({ forceRefresh: true });
    });
    terminalConfiguratorBtn?.addEventListener("click", () => openTerminalConfigurator().catch(error => alert(error.message)));
    document.getElementById("closeTerminalHudBtn")?.addEventListener("click", () => terminalHudModal.classList.add("hidden"));
    document.getElementById("cancelTerminalHudBtn")?.addEventListener("click", () => terminalHudModal.classList.add("hidden"));
    document.getElementById("saveTerminalHudBtn")?.addEventListener("click", () => saveTerminalHudSettings().catch(error => {
        terminalHudStatus.textContent = error.message;
    }));
    document.getElementById("resetTerminalHudBtn")?.addEventListener("click", resetTerminalHudControls);
    terminalHudModal?.addEventListener("click", event => {
        if (event.target === terminalHudModal) terminalHudModal.classList.add("hidden");
    });
    toolProposalsBtn.addEventListener("click", openToolProposals);
    document.getElementById("closeToolProposalsBtn").addEventListener("click", () => toolProposalsModal.classList.add("hidden"));
    toolProposalsModal.addEventListener("click", (event) => {
        if (event.target === toolProposalsModal) toolProposalsModal.classList.add("hidden");
    });
    residentManagerBtn?.addEventListener("click", () => {
        openResidentManager().catch(error => {
            residentManagerStatus.textContent = "Resident Manager could not load: " + error.message;
        });
    });
    document.getElementById("closeResidentManagerBtn")?.addEventListener("click", () => residentManagerModal.classList.add("hidden"));
    residentManagerModal?.addEventListener("click", event => {
        if (event.target === residentManagerModal) residentManagerModal.classList.add("hidden");
    });
    residentImportBtn?.addEventListener("click", openResidentImport);
    document.getElementById("closeResidentImportBtn")?.addEventListener("click", () => residentImportModal?.classList.add("hidden"));
    residentImportModal?.addEventListener("click", event => {
        if (event.target === residentImportModal) residentImportModal.classList.add("hidden");
    });
    residentExportBtn?.addEventListener("click", () => {
        openResidentExport().catch(error => {
            if (residentExportStatus) residentExportStatus.textContent = "Resident export could not load: " + error.message;
        });
    });
    document.getElementById("closeResidentExportBtn")?.addEventListener("click", () => residentExportModal?.classList.add("hidden"));
    residentExportModal?.addEventListener("click", event => {
        if (event.target === residentExportModal) residentExportModal.classList.add("hidden");
    });
    residentManagerSearch?.addEventListener("input", renderResidentManager);
    residentExportSelectAllBtn?.addEventListener("click", () => {
        for (const resident of residents) residentExportSelectedIds.add(resident.id);
        renderResidentExportSelection();
    });
    residentExportSelectNoneBtn?.addEventListener("click", () => {
        residentExportSelectedIds.clear();
        renderResidentExportSelection();
    });
    residentExportButton?.addEventListener("click", () => void exportSelectedResidents());
    residentImportChooseFileBtn?.addEventListener("click", () => {
        if (!residentImportBusy) residentImportFileInput?.click();
    });
    residentImportFileInput?.addEventListener("change", () => {
        const file = residentImportFileInput.files?.[0] || null;
        if (!file) return;
        scanResidentImportFile(file).catch(error => {
            console.warn("Resident database scan failed:", error);
        });
    });
    residentImportClearBtn?.addEventListener("click", clearResidentImportPreview);
    memoryPalaceBtn.addEventListener("click", openMemoryPalace);
    closeMemoryPalaceBtn.addEventListener("click", closeMemoryPalace);
    memoryPalaceModal.addEventListener("click", event => { if (event.target === memoryPalaceModal) closeMemoryPalace(); });
    memoryPalaceSearchBtn.addEventListener("click", () => void loadMemoryPalace());
    memoryPalaceClearBtn.addEventListener("click", () => { memoryPalaceSearch.value = ""; void loadMemoryPalace(); });
    memoryPalaceSearch.addEventListener("keydown", event => { if (event.key === "Enter") void loadMemoryPalace(); });
    memoryPalaceStatusFilter?.addEventListener('change', () => void loadMemoryPalace());
    document.getElementById('closeSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));
    modelSpaceBtn?.addEventListener("click", () => openModelSpaceManager().catch(error => {
        modelSpaceStatus.textContent = "Model Space could not open: " + error.message;
    }));
    document.getElementById("closeModelSpaceBtn")?.addEventListener("click", closeModelSpaceManager);
    modelSpaceModal?.addEventListener("click", event => {
        if (event.target === modelSpaceModal) closeModelSpaceManager();
    });
    modelSpaceRefreshBtn?.addEventListener("click", () => void refreshModelSpace());
    modelSpaceEnrollmentKeyForm?.addEventListener("submit", event => void createModelSpaceEnrollmentKey(event));
    modelSpaceCopyEnrollmentKeyBtn?.addEventListener("click", () => void copyModelSpaceEnrollmentKey());
    modelSpaceNodeList?.addEventListener("click", event => {
        const button = event.target.closest("button[data-model-space-action]");
        if (!button || !modelSpaceNodeList.contains(button)) return;
        void setModelSpaceNodeAction(button.dataset.nodeId, button.dataset.modelSpaceAction);
    });
    modelSpaceEnrollmentKeyList?.addEventListener("click", event => {
        const button = event.target.closest("button[data-model-space-key-action]");
        if (!button || !modelSpaceEnrollmentKeyList.contains(button)) return;
        if (button.dataset.modelSpaceKeyAction === "revoke") void revokeModelSpaceEnrollmentKey(button.dataset.keyId);
    });
    modelManagerBtn?.addEventListener("click", () => openManagedModelManager().catch(error => {
        managedModelManagerStatus.textContent = "Model manager could not open: " + error.message;
    }));
    const modelPrefillParams = new URLSearchParams(window.location.search);
    const requestedModelPrefill = modelPrefillParams.get("model");
    if (currentAccessRole === "owner" && requestedModelPrefill &&
        /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/.test(requestedModelPrefill) &&
        !requestedModelPrefill.split("/").some(part => part === "..")) {
        managedModelNameInput.value = requestedModelPrefill;
        modelPrefillParams.delete("model");
        const remainingQuery = modelPrefillParams.toString();
        const cleanUrl = window.location.pathname +
            (remainingQuery ? "?" + remainingQuery : "") + window.location.hash;
        window.history.replaceState(window.history.state, "", cleanUrl);
        activateSidebarMenuDestination("modelManagerBtn", { openMenu: true });
        void openManagedModelManager().catch(error => {
            managedModelManagerStatus.textContent = "Model manager could not open: " + error.message;
        });
    }
    managedModelNameInput?.addEventListener("input", scheduleManagedModelCatalogSearch);
    managedModelNameInput?.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            hideManagedModelSuggestions();
            return;
        }
        if (event.key === "ArrowDown" && !managedModelSuggestions.hidden) {
            event.preventDefault();
            managedModelSuggestions.querySelector("button[role=option]")?.focus();
        }
        if (event.key === "Enter" && !managedModelSuggestions.hidden) {
            const first = managedModelSuggestions.querySelector("button[role=option]");
            if (first) {
                event.preventDefault();
                first.click();
            }
        }
    });
    managedModelSuggestions?.addEventListener("keydown", event => {
        const options = [...managedModelSuggestions.querySelectorAll("button[role=option]")];
        const index = options.indexOf(document.activeElement);
        if (event.key === "Escape") {
            event.preventDefault();
            hideManagedModelSuggestions();
            managedModelNameInput.focus();
        } else if (event.key === "ArrowDown" && options.length) {
            event.preventDefault();
            options[Math.min(options.length - 1, index + 1)]?.focus();
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (index <= 0) managedModelNameInput.focus();
            else options[index - 1]?.focus();
        } else if (event.key === "Enter" && index >= 0) {
            event.preventDefault();
            options[index]?.click();
        }
    });
    document.addEventListener("pointerdown", event => {
        if (!managedModelSuggestions?.contains(event.target) && event.target !== managedModelNameInput) {
            hideManagedModelSuggestions();
        }
    });
    refreshManagedCatalogBtn?.addEventListener("click", () => refreshManagedCatalog(true));
    document.getElementById("closeManagedModelManagerBtn")?.addEventListener("click", closeManagedModelManager);
    managedModelPullForm?.addEventListener("submit", pullManagedModel);
    managedModelPullCancelBtn?.addEventListener("click", () => void cancelManagedModelPull());
    refreshManagedModelsBtn?.addEventListener("click", () => refreshManagedModels());
    managedModelManagerModal?.addEventListener("click", event => {
        if (event.target === managedModelManagerModal) closeManagedModelManager();
    });
    document.getElementById('cancelSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));
    document.getElementById('saveSettingsBtn').addEventListener('click', () => saveSettings().catch(e => alert(e.message)));
    document.getElementById("closeEditResidentBtn").addEventListener("click", closeResidentEditor);
    document.getElementById("cancelEditResidentBtn").addEventListener("click", closeResidentEditor);
    document.getElementById("saveEditResidentBtn").addEventListener("click", () => saveResidentConfiguration().catch(error => alert(error.message)));
    editModal.addEventListener("click", event => {
        if (event.target === editModal) closeResidentEditor();
    });

    // Live House events drive activity transitions; slower canonical-state
    // reconciliation remains as a recovery safety net.
    connectHouseEventStream();
    window.setInterval(syncConversationState, 15_000);
    // Interpolate from the latest House-authoritative snapshot locally. This
    // keeps the visible elapsed timer moving without emitting one-second SSE
    // heartbeats or changing the durable turn timing record.
    window.setInterval(() => {
        if (document.hidden) return;
        for (const userMessageId of new Set(activeTurnMessageByResident.values())) {
            updateTurnElapsedDisplay(userMessageId);
        }
    }, 1000);
    if (currentAccessRole !== "user") {
        window.setInterval(() => {
            if (!document.hidden && selectedResidentId) void loadInferenceUsage(selectedResidentId);
        }, 15_000);
    }
    void checkClientVersion();
    // Lifecycle and Doctor follow-up state are durable House records; refresh
    // them while the owner workspace is visible so approvals and outcomes do not
    // remain stale after the live event that created the original report.
    window.setInterval(() => {
        if (document.hidden) return;
        void fetchResidents({ quiet: true });
        if (currentAccessRole === "owner") void loadDoctorReports();
    }, 30_000);
    document.addEventListener("visibilitychange", () => {
        setHumanInteractionPageActive();
        if (!document.hidden) {
            syncConversationState();
            if (currentAccessRole === "owner") {
                void refreshHostResourceStatus();
                void loadDoctorReports();
            }
            maybeReloadForClientUpdate();
        }
    });
    window.addEventListener("focus", () => {
        setHumanInteractionPageActive();
        void checkClientVersion();
        maybeReloadForClientUpdate();
    });
    window.addEventListener("blur", () => setHumanInteractionPageActive());

    // Restore the last resident and their last conversation when possible.
    if (residents.length > 0) {
        const initialResident = resolveResidentSelection(residents, rememberedResidentSelection());
        if (initialResident) await selectResident(initialResident.id);
    }
    setHumanInteractionPageActive();

    // Keep a compact single-line composer that expands with multiline input.
    const resizeComposer = () => {
        messageInput.style.height = "auto";
        const maxHeight = Math.min(240, Math.max(48, Math.floor(window.innerHeight * 0.38)));
        const nextHeight = Math.max(48, Math.min(messageInput.scrollHeight, maxHeight));
        messageInput.style.height = `${nextHeight}px`;
        messageInput.style.overflowY = messageInput.scrollHeight > maxHeight ? "auto" : "hidden";
    };
    messageInput.addEventListener("input", () => {
        resizeComposer();
        updateSendButton();
    });
    window.addEventListener("resize", resizeComposer);
    resizeComposer();

    // Event listeners
    sendBtn.addEventListener("click", sendMessage);
    attachImageBtn?.addEventListener("click", () => imageInput?.click());
    imageInput?.addEventListener("change", () => {
        const count = imageInput.files?.length || 0;
        if (attachImageBtn) attachImageBtn.textContent = count ? `Images (${count})` : "Attach image";
    });
    stopBtn?.addEventListener("click", cancelActiveTurn);
    interjectBtn?.addEventListener("click", interjectActiveWorkRun);
    messageInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            sendMessage();
        }
    });

    addResidentBtn.addEventListener("click", openAddResidentModal);
    closeModalBtn.addEventListener("click", closeModal);
    cancelAddBtn.addEventListener("click", closeModal);
    saveResidentBtn.addEventListener("click", createResident);

    // Close modal on outside click
    addResidentModal.addEventListener("click", (e) => {
        if (e.target === addResidentModal) {
            closeModal();
        }
    });
}

// Initialize when DOM is ready
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
} else {
    init();
}


// Per-invocation diagnostic tool approvals. This is owner-only UI; the server
// independently authenticates every read and decision endpoint.
const toolApprovalsModal = document.getElementById("toolApprovalsModal");
const closeToolApprovalsBtn = document.getElementById("closeToolApprovalsBtn");
const toolApprovalsList = document.getElementById("toolApprovalsList");
const toolApprovalsStatus = document.getElementById("toolApprovalsStatus");
let toolApprovalRefreshTimer = null;
let toolApprovalRenderSignature = null;

const toolApprovalCards = new Map();
let toolApprovalEmptyState = null;


function displayToolApprovalArguments(value) {
    if (Array.isArray(value)) return value.map(displayToolApprovalArguments);
    if (value && typeof value === "object") {
        const residentNameForId = new Map(residents.map(resident => [resident.id, resident.name]));
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [
            key,
            /resident.?id/i.test(key) && typeof item === "string"
                ? (residentNameForId.get(item) || item)
                : displayToolApprovalArguments(item),
        ]));
    }
    return value;
}

function createToolApprovalCard(request) {
    const card = document.createElement("section");
    card.className = "capability-row";
    card.style.display = "block";
    card.style.padding = "14px";

    const heading = document.createElement("strong");
    const description = document.createElement("p");
    description.style.cssText = "color:#bbb;margin:8px 0;line-height:1.45";
    const argsLabel = document.createElement("div");
    argsLabel.style.cssText = "font-size:.8rem;color:#999;margin:8px 0 4px";
    argsLabel.textContent = "Exact arguments for this invocation";
    const args = document.createElement("pre");
    args.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;background:#171717;padding:10px;border-radius:5px;font-size:.8rem;max-height:180px;overflow:auto";
    const expiry = document.createElement("small");
    expiry.style.color = "#999";

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;margin-top:12px";
    const approve = document.createElement("button");
    approve.className = "btn btn-primary";
    approve.textContent = "Approve once";
    const approveSession = document.createElement("button");
    approveSession.className = "btn btn-secondary";
    approveSession.textContent = "Allow all of this type for this session";
    const deny = document.createElement("button");
    deny.className = "btn btn-secondary";
    deny.textContent = "Deny";

    const decide = async decision => {
        const current = card._houseRequest;
        if (!current) return;
        approve.disabled = true;
        approveSession.disabled = true;
        deny.disabled = true;
        let reason = "";
        if (decision === "deny") reason = window.prompt("Optional reason to send to the resident:", "") || "";
        try {
            const resultResponse = await apiFetch(
                API_BASE_URL + "/tool-approvals/" + encodeURIComponent(current.id) + "/decision",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ decision, reason }),
                },
            );
            const outcome = await resultResponse.json();
            if (!resultResponse.ok || !outcome.success) {
                throw new Error(outcome.error || "Decision was not accepted");
            }
            setHouseUiText(toolApprovalsStatus, decision === "approve_session"
                ? "Approved " + current.tool_name + " for this conversation session."
                : "Request " + (decision === "approve" ? "approved once" : "denied") + ".");
            await loadToolApprovals();
        } catch (error) {
            setHouseUiText(toolApprovalsStatus, error.message);
            approve.disabled = false;
            approveSession.disabled = !card._houseRequest?.session_id;
            deny.disabled = false;
        }
    };

    approve.addEventListener("click", () => void decide("approve"));
    approveSession.addEventListener("click", () => void decide("approve_session"));
    deny.addEventListener("click", () => void decide("deny"));
    actions.append(approve, approveSession, deny);
    card.append(heading, description, argsLabel, args, expiry, actions);
    card._houseParts = { heading, description, args, expiry, approveSession };
    return card;
}

function updateToolApprovalCard(card, request) {
    card._houseRequest = request;
    const { heading, description, args, expiry, approveSession } = card._houseParts;
    setHouseUiText(heading, request.resident_name + " requests " + request.tool_name);
    setHouseUiText(description, request.description || "");
    setHouseUiText(args, JSON.stringify(displayToolApprovalArguments(request.arguments), null, 2));
    setHouseUiText(expiry, "Expires " + formatHouseUiTime(request.expires_at));
    approveSession.disabled = !request.session_id;
    approveSession.title = request.session_id
        ? "Automatically approve this exact tool type for this resident in this conversation only."
        : "This request has no conversation session, so a session grant is unavailable.";
}

async function loadToolApprovals() {
    if (!toolApprovalsList) return;
    try {
        const response = await apiFetch(API_BASE_URL + "/tool-approvals", { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || "Could not load pending tool requests");
        }
        const pending = Array.isArray(result.data) ? result.data : [];
        const signature = JSON.stringify(pending);
        if (signature === toolApprovalRenderSignature) {
            setHouseUiText(toolApprovalsStatus, pending.length
                ? pending.length + " request(s) awaiting a decision. Requests expire automatically."
                : "");
            return;
        }

        updateHouseUiSurface(toolApprovalsList, () => {
            if (signature === toolApprovalRenderSignature) return;
            toolApprovalRenderSignature = signature;
            const wanted = new Set();
            if (!pending.length) {
                for (const [id, card] of toolApprovalCards) {
                    card.remove();
                    toolApprovalCards.delete(id);
                }
                if (!toolApprovalEmptyState) {
                    toolApprovalEmptyState = document.createElement("p");
                    toolApprovalEmptyState.textContent = "There are no pending resident tool requests.";
                }
                if (toolApprovalsList.firstElementChild !== toolApprovalEmptyState) {
                    toolApprovalsList.replaceChildren(toolApprovalEmptyState);
                }
                setHouseUiText(toolApprovalsStatus, "");
                return;
            }

            toolApprovalEmptyState?.remove();
            pending.forEach((request, index) => {
                if (!request || typeof request.id !== "string") return;
                wanted.add(request.id);
                let card = toolApprovalCards.get(request.id);
                if (!card) {
                    card = createToolApprovalCard(request);
                    toolApprovalCards.set(request.id, card);
                }
                updateToolApprovalCard(card, request);
                const current = toolApprovalsList.children[index] || null;
                if (current !== card) toolApprovalsList.insertBefore(card, current);
            });

            for (const [id, card] of toolApprovalCards) {
                if (wanted.has(id)) continue;
                card.remove();
                toolApprovalCards.delete(id);
            }
            setHouseUiText(toolApprovalsStatus,
                pending.length + " request(s) awaiting a decision. Requests expire automatically.");
        });
    } catch (error) {
        toolApprovalRenderSignature = null;
        setHouseUiText(toolApprovalsStatus, "Approval queue unavailable. Pending calls will fail closed on timeout.");
        if (!toolApprovalCards.size) setHouseUiText(toolApprovalsList, error.message);
    }
}
const toolApprovalDialogFocus = createDialogFocusManager(toolApprovalsModal, {
    onEscape: closeToolApprovals,
});
function openToolApprovals() {
    if (!toolApprovalsModal) return;
    toolApprovalsModal.classList.remove("hidden");
    toolApprovalDialogFocus.activate({ initialFocus: closeToolApprovalsBtn });
}
function closeToolApprovals() {
    toolApprovalsModal?.classList.add("hidden");
    toolApprovalDialogFocus.deactivate({ restoreFocus: true });
}
closeToolApprovalsBtn?.addEventListener("click", closeToolApprovals);
toolApprovalsModal?.addEventListener("click", event => {
    if (event.target === toolApprovalsModal) closeToolApprovals();
});


// Keep pending approvals visible while this browser has an owner session.
// Route polling through apiFetch so an expired eight-hour session invokes the
// same in-page owner login flow as every other protected UI operation.
let toolApprovalPollInFlight = false;

async function pollToolApprovalQueue() {
    if (toolApprovalPollInFlight) return;
    toolApprovalPollInFlight = true;
    try {
        const response = await apiFetch(`${API_BASE_URL}/tool-approvals`, { cache: "no-store" });
        if (!response.ok) {
            if (!toolApprovalsModal?.classList.contains("hidden") && toolApprovalsStatus) {
                toolApprovalsStatus.textContent = `Could not check pending approvals (HTTP ${response.status}).`;
            }
            return;
        }
        const result = await response.json();
        if (!result.success) throw new Error(result.error || "Could not check pending approvals");
        const pending = Array.isArray(result.data) ? result.data : [];
        if (pending.length && toolApprovalsModal?.classList.contains("hidden")) {
            openToolApprovals();
        }
        if (!toolApprovalsModal?.classList.contains("hidden")) await loadToolApprovals();
    } catch (error) {
        // Transient browser/network failures never change the server-side
        // fail-closed decision. Keep polling; surface the issue if the panel is open.
        if (!toolApprovalsModal?.classList.contains("hidden") && toolApprovalsStatus) {
            toolApprovalsStatus.textContent = `Approval check temporarily unavailable: ${error.message}`;
        }
    } finally {
        toolApprovalPollInFlight = false;
    }
}

function renderHostResourceStatus(payload) {
    if (!hostResourceStatusToggle) return;
    const status = describeHostResourceStatus(payload);
    hostResourceStatusToggle.dataset.mode = status.mode;
    hostResourceStatusToggle.setAttribute("aria-label", `${status.label}. ${status.summary}`);
    hostResourceStatusLabel.textContent = status.label;
    hostResourceStatusSummary.textContent = status.summary;
    hostResourceStatusMemory.textContent = `RAM: ${status.memory}`;
    hostResourceStatusStorage.textContent = `House storage: ${status.storage}`;
    hostResourceStatusReason.textContent = status.reason;
    hostResourceStatusReason.hidden = !status.reason;
    hostResourceStatusUpdated.textContent = status.updated;
    hostResourceStatusToggle.title = `${status.summary} Select to show or hide capacity details.`;
}

async function refreshHostResourceStatus() {
    if (hostResourceStatusRefreshInFlight || document.hidden) return;
    hostResourceStatusRefreshInFlight = true;
    try {
        const response = await apiFetch(`${API_BASE_URL}/health`, { cache: "no-store" });
        const result = await response.json();
        renderHostResourceStatus(result);
        if (!response.ok) {
            console.debug(`Host resource status unavailable (HTTP ${response.status}).`);
        }
    } catch (error) {
        renderHostResourceStatus(null);
        console.debug("Host resource status refresh unavailable:", error.message);
    } finally {
        hostResourceStatusRefreshInFlight = false;
    }
}

function startHostResourceStatusWatch() {
    if (hostResourceStatusRefreshTimer) return;
    void refreshHostResourceStatus();
    hostResourceStatusRefreshTimer = window.setInterval(() => {
        if (!document.hidden) void refreshHostResourceStatus();
    }, 60_000);
}

function startToolApprovalWatch() {
    if (currentAccessRole === "user") return;
    startHostResourceStatusWatch();
    if (toolApprovalRefreshTimer) return;
    void pollToolApprovalQueue();
    toolApprovalRefreshTimer = setInterval(pollToolApprovalQueue, 2000);
}

fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" })
    .then(response => response.ok ? response.json() : null)
    .then(result => {
        const role = result?.data?.authenticated ? result.data.role : null;
        if (role) setAccessRole(role, result?.data?.participant);
        if (role === "owner") startToolApprovalWatch();
    })
    .catch(() => {});
