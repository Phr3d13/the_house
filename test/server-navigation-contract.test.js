import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
    SERVER_ADMIN_DESTINATIONS,
    SERVER_NAVIGATION_CATEGORIES,
} from "../src/ui/navigation-model.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const controller = await readFile(new URL("../src/ui/client.js", import.meta.url), "utf8");
const ownerAdminPages = await readFile(new URL("../src/ui/owner-admin-pages.js", import.meta.url), "utf8");

test("built-in WebUI markup contains every destination declared by its navigation model", () => {
    for (const category of SERVER_NAVIGATION_CATEGORIES) {
        assert.ok(html.includes(`id="${category.tabId}"`), `missing category tab ${category.tabId}`);
        assert.ok(html.includes(`id="${category.panelId}"`), `missing category panel ${category.panelId}`);
    }
    for (const destination of SERVER_ADMIN_DESTINATIONS) {
        assert.ok(html.includes(`id="${destination.buttonId}"`), `missing destination button ${destination.buttonId}`);
        assert.ok(html.includes(`id="${destination.modalId}"`), `missing destination view ${destination.modalId}`);
    }
});

test("Resident Manager separates import and export into their own People & Memory pages", () => {
    const panelStart = html.indexOf('<section class="sidebar-menu-category-panel" id="peopleMemoryMenuPanel"');
    const panelEnd = html.indexOf("</section>", panelStart);
    const peoplePanel = html.slice(panelStart, panelEnd);
    for (const id of ["residentManagerBtn", "residentImportBtn", "residentExportBtn"]) {
        assert.ok(peoplePanel.includes('id="' + id + '"'), "missing People & Memory subcategory " + id);
    }

    const managerStart = html.indexOf('<div class="modal hidden" id="residentManagerModal"');
    const importStart = html.indexOf('<div class="modal hidden" id="residentImportModal"');
    const exportStart = html.indexOf('<div class="modal hidden" id="residentExportModal"');
    assert.ok(importStart > managerStart && exportStart > managerStart);
    const firstSeparateModalStart = Math.min(importStart, exportStart);
    const managerMarkup = html.slice(managerStart, firstSeparateModalStart);
    assert.ok(managerMarkup.includes('id="residentManagerList"'));
    assert.ok(!managerMarkup.includes('id="residentExportHeading"'));
    assert.ok(!managerMarkup.includes('id="residentImportHeading"'));
    assert.ok(!managerMarkup.includes('id="residentImportFileInput"'));
    assert.ok(!managerMarkup.includes('id="residentExportSelectionList"'));

    for (const [modalStart, titleId, primaryId] of [
        [importStart, "residentImportTitle", "residentImportFileInput"],
        [exportStart, "residentExportTitle", "residentExportSelectionList"],
    ]) {
        assert.ok(modalStart > managerStart);
        const nextModalStart = html.indexOf('<div class="modal hidden"', modalStart + 1);
        const modalMarkup = html.slice(modalStart, nextModalStart > modalStart ? nextModalStart : html.length);
        assert.ok(modalMarkup.includes('id="' + titleId + '"'));
        assert.ok(modalMarkup.includes('id="' + primaryId + '"'));
    }

    assert.ok(controller.includes("function openResidentImport()"));
    assert.ok(controller.includes("async function openResidentExport()"));
    assert.ok(controller.includes("renderResidentExportSelection();"));
});

test("embedded Resident Manager lets the unified menu own vertical scrolling", () => {
    const listStart = html.indexOf(".sidebar-menu-view-host .resident-manager-list {");
    const listEnd = html.indexOf("}", listStart);
    assert.ok(listStart >= 0 && listEnd > listStart,
        "embedded Resident Manager has a dedicated scroll behavior");
    const embeddedListStyles = html.slice(listStart, listEnd);
    for (const declaration of [
        "flex: 0 0 auto;",
        "min-height: auto;",
        "overflow: visible;",
        "overscroll-behavior: auto;",
    ]) {
        assert.ok(embeddedListStyles.includes(declaration),
            "embedded Resident Manager does not trap scrolling with " + declaration);
    }

    const menuPanelStart = html.indexOf(".sidebar-menu-panel {");
    const menuPanelEnd = html.indexOf("}", menuPanelStart);
    assert.ok(html.slice(menuPanelStart, menuPanelEnd).includes("overflow-y: auto;"),
        "the unified menu panel receives vertical scrolling from the resident information area");
});

test("Resident Editor interactions do not dismiss the underlying administration menu", () => {
    const pointerdownStart = controller.indexOf('document.addEventListener("pointerdown", event => {\n    if (sidebarMenu?.hidden');
    const pointerdownEnd = controller.indexOf("\n});", pointerdownStart);
    assert.ok(pointerdownStart >= 0 && pointerdownEnd > pointerdownStart,
        "the administration menu has an outside-click guard");
    const pointerdownHandler = controller.slice(pointerdownStart, pointerdownEnd);
    assert.ok(pointerdownHandler.includes("editModal?.contains(event.target)"),
        "interactions inside the Resident Editor are treated as part of the open administration flow");
    assert.ok(controller.includes('const editModal = document.getElementById("editResidentModal");'));
    assert.ok(controller.includes('editButton.addEventListener("click"'));
});

test("Tool Approvals opens as a standalone popup instead of an admin-menu page", () => {
    assert.equal(SERVER_ADMIN_DESTINATIONS.some(entry => entry.buttonId === "toolApprovalsBtn"), false);
    assert.equal(html.includes('id="toolApprovalsBtn"'), false,
        "Tool Approvals is not presented as an Operations subtab");

    const modalStart = html.indexOf('<div class="modal hidden" id="toolApprovalsModal"');
    const mainEnd = html.indexOf("</main>", html.indexOf('<main class="main" id="mainContent"'));
    assert.ok(modalStart > mainEnd, "the popup stays outside the admin navigation and workspace content");
    const modalOpening = html.slice(modalStart, html.indexOf(">", modalStart) + 1);
    assert.ok(modalOpening.includes('role="dialog"') && modalOpening.includes('aria-modal="true"'));
    assert.ok(modalOpening.includes('aria-labelledby="toolApprovalsTitle"'));

    assert.ok(controller.includes("const toolApprovalDialogFocus = createDialogFocusManager(toolApprovalsModal"));
    assert.ok(controller.includes("function openToolApprovals()"));
    assert.ok(controller.includes("openToolApprovals();"));
    assert.ok(!controller.includes('activateSidebarMenuDestination("toolApprovalsBtn"'));
    assert.ok(!controller.includes('const toolApprovalsBtn = document.getElementById("toolApprovalsBtn")'));
});

test("Memory Palace search toolbar keeps the search field flexible and status filter compact", () => {
    const searchStyleStart = html.indexOf(".palace-toolbar #memoryPalaceSearch {");
    const searchStyleEnd = html.indexOf("}", searchStyleStart);
    const filterStyleStart = html.indexOf(".palace-toolbar #memoryPalaceStatusFilter {");
    const filterStyleEnd = html.indexOf("}", filterStyleStart);
    const buttonStyleStart = html.indexOf(".palace-toolbar button {");
    const buttonStyleEnd = html.indexOf("}", buttonStyleStart);

    assert.ok(searchStyleStart >= 0 && filterStyleStart > searchStyleStart && buttonStyleStart > filterStyleStart);
    const searchStyles = html.slice(searchStyleStart, searchStyleEnd);
    const filterStyles = html.slice(filterStyleStart, filterStyleEnd);
    const buttonStyles = html.slice(buttonStyleStart, buttonStyleEnd);

    assert.ok(searchStyles.includes("flex: 1 1 20rem;"));
    assert.ok(searchStyles.includes("width: auto;"));
    assert.ok(searchStyles.includes("min-width: 12rem;"));
    assert.ok(filterStyles.includes("flex: 0 1 13rem;"));
    assert.ok(filterStyles.includes("width: auto;"));
    assert.ok(filterStyles.includes("max-width: 13rem;"));
    assert.ok(buttonStyles.includes("flex: 0 0 auto;"));
    assert.ok(html.includes(".palace-toolbar { flex-wrap: wrap; }"),
        "the controls can wrap cleanly on narrow screens");
});

test("built-in WebUI controller consumes the navigation model rather than duplicating destination lists", () => {
    assert.ok(controller.includes('from "./navigation-model.js"'));
    assert.ok(controller.includes("const sidebarMenuDestinationConfig = SERVER_ADMIN_DESTINATIONS;"));
    assert.ok(controller.includes("SERVER_NAVIGATION_CATEGORIES.find(entry => entry.id === category)"));
    assert.ok(controller.includes("getVisibleNavigationEntries([entry], currentAccessRole)"));
});

test("built-in WebUI delegates category-tab keyboard movement to the shared navigation model", () => {
    assert.ok(controller.includes("resolveNextNavigationEntryId("));
    assert.ok(controller.includes("tab.dataset.sidebarMenuCategory"));
    assert.ok(controller.includes("nextTab.focus()"));
});

test("built-in administration menu starts with category tabs and omits the redundant heading block", () => {
    const overlayStart = html.indexOf('<div class="sidebar-menu" id="sidebarMenu"');
    const panelStart = html.indexOf('<div class="sidebar-menu-panel">', overlayStart);
    const mainStart = html.indexOf('<main class="main"', panelStart);
    const panelContent = html.slice(panelStart + '<div class="sidebar-menu-panel">'.length, mainStart).trimStart();
    const navigationStart = panelContent.indexOf('<nav class="sidebar-menu-navigation"');
    const closeButton = panelContent.indexOf('class="sidebar-menu-close"');
    const categoryTabs = panelContent.indexOf('class="sidebar-menu-category-tabs"');
    assert.ok(panelStart >= 0 && panelContent.startsWith('<nav class="sidebar-menu-navigation"'),
        "category navigation is the first content inside the menu panel");
    assert.ok(closeButton > navigationStart && closeButton < categoryTabs,
        "the close control shares the top navigation row without taking a separate header row");
    assert.ok(!panelContent.includes('class="sidebar-menu-header"'));
    assert.ok(!panelContent.includes('sidebar-menu-kicker'));
    assert.ok(!panelContent.includes('sidebar-menu-heading'));
    assert.ok(!panelContent.includes('sidebar-menu-description'));
    assert.ok(!panelContent.includes('Choose a workspace or an administration area.'));
    const navigationCssStart = html.indexOf(".sidebar-menu-navigation {");
    const navigationCssEnd = html.indexOf("}", navigationCssStart);
    const closeCssStart = html.indexOf(".sidebar-menu-close {");
    const closeCssEnd = html.indexOf("}", closeCssStart);
    const desktopTabsStart = html.indexOf(".sidebar-menu-category-tabs {");
    const desktopTabsEnd = html.indexOf("}", desktopTabsStart);
    const mobileStart = html.indexOf("@media (max-width: 600px)");
    const mobileTabsStart = html.indexOf(".sidebar-menu-category-tabs {", mobileStart);
    const mobileTabsEnd = html.indexOf("}", mobileTabsStart);
    assert.ok(html.slice(navigationCssStart, navigationCssEnd).includes("position: relative;"));
    assert.ok(html.slice(closeCssStart, closeCssEnd).includes("position: sticky;"),
        "the close control stays pinned with the sticky category row");
    assert.ok(html.slice(desktopTabsStart, desktopTabsEnd).includes("padding: 0 54px 4px 0;"));
    assert.ok(html.slice(mobileTabsStart, mobileTabsEnd).includes("padding-right: 48px;"));
    assert.ok(html.includes("gap: 12px;"), "desktop menu sections use a tighter vertical gap");
    assert.ok(html.includes("padding: 8px 2px 4px;"), "desktop subcategory row has reduced vertical padding");
    assert.ok(html.includes("min-height: 40px;"), "category and subcategory controls remain compact but touch-friendly");
    assert.ok(html.includes("padding-top: 6px;"), "mobile subcategory row has reduced vertical padding");
});

test("built-in administration menu keeps all three navigation rows sticky and stacked", () => {
    const categoryTabsStart = html.indexOf(".sidebar-menu-category-tabs {");
    const categoryTabsEnd = html.indexOf("}", categoryTabsStart);
    const subtabsStart = html.indexOf(".sidebar-menu-subtabs {");
    const subtabsEnd = html.indexOf("}", subtabsStart);
    const pageHeaderStart = html.indexOf(".sidebar-menu-view-host .modal .modal-header {");
    const pageHeaderEnd = html.indexOf("}", pageHeaderStart);
    const navigationStart = html.indexOf(".sidebar-menu-navigation {");
    const navigationEnd = html.indexOf("}", navigationStart);
    const navigationCss = html.slice(navigationStart, navigationEnd);
    assert.ok(navigationCss.includes("flex: 0 0 auto;"),
        "the navigation wrapper retains its full content height so sticky children remain in scope");

    const menuCloseStart = html.indexOf(".sidebar-menu-close {");
    const menuCloseEnd = html.indexOf("}", menuCloseStart);
    const categoryTabsCss = html.slice(categoryTabsStart, categoryTabsEnd);
    const subtabsCss = html.slice(subtabsStart, subtabsEnd);
    const pageHeaderCss = html.slice(pageHeaderStart, pageHeaderEnd);
    const menuCloseCss = html.slice(menuCloseStart, menuCloseEnd);

    assert.ok(categoryTabsCss.includes("position: sticky;") && categoryTabsCss.includes("top: 0;"));
    assert.ok(subtabsCss.includes("position: sticky;") &&
        subtabsCss.includes("top: var(--sidebar-menu-category-sticky-height, 0px);"));
    assert.ok(pageHeaderCss.includes("position: sticky;") &&
        pageHeaderCss.includes("var(--sidebar-menu-category-sticky-height, 0px)") &&
        pageHeaderCss.includes("var(--sidebar-menu-subtabs-sticky-height, 0px)"));
    assert.ok(menuCloseCss.includes("position: sticky;"),
        "the top-right menu close control stays alongside the category row");
    assert.ok(controller.includes("function updateSidebarMenuStickyOffsets()"));
    assert.ok(controller.includes("new ResizeObserver(updateSidebarMenuStickyOffsets)"));
    assert.ok(controller.includes('setProperty("--sidebar-menu-category-sticky-height"'));
    assert.ok(controller.includes('setProperty("--sidebar-menu-subtabs-sticky-height"'));
    assert.ok(controller.includes("updateSidebarMenuStickyOffsets();"));
});

test("sticky form action buttons float without an opaque or blocking bar", () => {
    const actionsStart = html.indexOf(".sidebar-menu-view-host .modal .form-actions {");
    const actionsEnd = html.indexOf("}", actionsStart);
    const actionsCss = html.slice(actionsStart, actionsEnd);
    const childrenStart = html.indexOf(".sidebar-menu-view-host .modal .form-actions > * {");
    const childrenEnd = html.indexOf("}", childrenStart);
    const childrenCss = html.slice(childrenStart, childrenEnd);

    assert.ok(actionsCss.includes("position: sticky;") && actionsCss.includes("bottom: 0;"),
        "form action buttons remain pinned to the bottom while the modal content scrolls");
    assert.ok(actionsCss.includes("background: transparent;"),
        "the action row does not paint an opaque strip over form content");
    assert.ok(actionsCss.includes("pointer-events: none;"),
        "empty space in the invisible action row does not block the underlying form");
    assert.ok(childrenCss.includes("pointer-events: auto;"),
        "the Cancel and Save controls remain interactive");
});

test("built-in navigation declares horizontal tabs with consistent mobile touch targets", () => {
    assert.ok(html.includes('role="tablist" aria-label="Navigation categories" aria-orientation="horizontal"'));
    assert.match(html, /\.sidebar-menu-category-tab\s*\{[\s\S]*?min-height:\s*40px/);
    assert.match(html, /@media \(max-width:\s*600px\)\s*\{[\s\S]*?\.sidebar-menu-category-tab\s*\{[^}]*min-height:\s*40px/);
    assert.match(html, /@media \(max-width:\s*600px\)\s*\{[\s\S]*?\.sidebar-menu \.btn\.sidebar-menu-subtab\s*\{[^}]*min-height:\s*40px/);
});

test("built-in admin category row scrolls horizontally instead of wrapping", () => {
    const shellStart = html.indexOf('<style id="house-admin-shell-overrides">');
    const shellEnd = html.indexOf("</style>", shellStart);
    const shellStyles = shellStart >= 0 && shellEnd > shellStart
        ? html.slice(shellStart, shellEnd)
        : "";
    const tabsStart = shellStyles.indexOf(".sidebar-menu-category-tabs {");
    const tabsEnd = shellStyles.indexOf("}", tabsStart);
    const tabStart = shellStyles.indexOf(".sidebar-menu-category-tab {", tabsEnd);
    const tabEnd = shellStyles.indexOf("}", tabStart);
    const tabsCss = shellStyles.slice(tabsStart, tabsEnd);
    const tabCss = shellStyles.slice(tabStart, tabEnd);

    assert.ok(tabsStart >= 0 && tabsEnd > tabsStart);
    assert.ok(tabsCss.includes("flex-wrap: nowrap;"),
        "category labels remain on one row rather than adding vertical navigation rows");
    assert.ok(tabsCss.includes("overflow-x: auto;") && tabsCss.includes("overflow-y: hidden;"),
        "narrow screens can reach every category with horizontal scrolling");
    assert.ok(tabsCss.includes("overscroll-behavior-x: contain;"),
        "horizontal navigation does not chain into the surrounding page");
    assert.ok(tabsCss.includes("scrollbar-width: thin;"));
    assert.ok(tabCss.includes("flex: 0 0 auto;"),
        "category labels keep their natural width and do not shrink");
});

test("built-in WebUI exposes a keyboard skip link to its focusable main workspace", async () => {
    const css = await readFile(new URL("../src/ui/design-system.css", import.meta.url), "utf8");
    assert.ok(html.includes('<a class="house-skip-link" href="#mainContent">Skip to main content</a>'));
    assert.ok(html.includes('<main class="main" id="mainContent" tabindex="-1">'));
    assert.match(css, /\.house-skip-link\s*\{[\s\S]*?transform:\s*translateY\(calc\(-100% - 20px\)\)/);
    assert.match(css, /\.house-skip-link:focus,\s*\.house-skip-link:focus-visible\s*\{[^}]*transform:\s*translateY\(0\)/);
});


test("built-in WebUI provides one bottom-anchored administration menu button", () => {
    assert.ok(html.includes('<nav class="house-admin-rail" id="houseAdminRail" aria-label="Product and administration navigation" hidden>'));
    const railStart = html.indexOf('<nav class="house-admin-rail" id="houseAdminRail"');
    const railEnd = html.indexOf('</nav>', railStart);
    const rail = html.slice(railStart, railEnd);
    assert.ok(rail.indexOf('class="house-admin-rail-spacer"') < rail.indexOf('id="houseAdminMenuButton"'),
        "the flexible spacer keeps the administration button at the bottom of the vertical rail");
    assert.ok(rail.includes('aria-label="Open administration menu"'));
    assert.ok(rail.includes('title="Administration"'));
    assert.ok(rail.includes('aria-expanded="false" aria-haspopup="dialog" aria-controls="sidebarMenu"'));
    assert.ok(!rail.includes('data-house-admin-category'), "category buttons live only inside the unified menu");
    assert.ok(html.includes('.house-admin-rail-spacer { flex: 1 1 auto;'));
    assert.ok(controller.includes('const houseAdminMenuButton = document.getElementById("houseAdminMenuButton")'));
    assert.ok(controller.includes('houseAdminMenuButton?.addEventListener("click", () => {'));
    assert.ok(controller.includes('setSidebarMenuOpen(opening, { restoreFocus: !opening })'));
    assert.ok(controller.includes('houseAdminMenuButton.setAttribute("aria-expanded"'));
    assert.ok(!controller.includes("houseAdminRailButtons"));
    assert.ok(!controller.includes("sidebarMenuToggle"));
});

test("built-in WebUI keeps the chat composer pinned while only message history scrolls", () => {
    const styleStart = html.indexOf('<style id="house-admin-shell-overrides">');
    const styleEnd = html.indexOf("</style>", styleStart);
    const shellStyles = styleStart >= 0 && styleEnd > styleStart ? html.slice(styleStart, styleEnd) : "";
    assert.ok(shellStyles.includes("#mainContent {"));
    assert.ok(shellStyles.includes("#chatWorkspacePanel {"));
    assert.ok(shellStyles.includes("#chatContainer {"));
    assert.ok(shellStyles.includes("#chatWorkspacePanel > .input-area {"));
    assert.ok(shellStyles.includes("min-height: 0;"));
    assert.ok(shellStyles.includes("overflow-y: auto;"));
    assert.ok(shellStyles.includes("flex: 0 0 auto;"));
    assert.ok(shellStyles.includes("::-webkit-scrollbar-thumb"));
    assert.ok(shellStyles.includes("scrollbar-color:"));
    assert.ok(controller.includes("new ResizeObserver(updateComposerOffset)"));
});

test("sidebar menu preserves interactions when a dynamic admin view rerenders", () => {
    assert.ok(controller.includes("event.composedPath().some("));
    assert.ok(controller.includes('target?.classList?.contains("sidebar-menu-view-host")'));
});

test("owner Stewardship and Roles & Offices are wired into the built-in Admin menu", () => {
    for (const [buttonId, modalId] of [
        ["ownerStewardshipBtn", "ownerStewardshipModal"],
        ["rolesOfficesBtn", "rolesOfficesModal"],
        ["houseLibraryBtn", "houseLibraryModal"],
        ["developerAccessBtn", "developerAccessModal"],
        ["spacesMembershipBtn", "spacesMembershipModal"],
    ]) {
        assert.ok(html.includes('id="' + buttonId + '"'), "missing owner admin destination " + buttonId);
        assert.ok(html.includes('id="' + modalId + '"'), "missing owner admin view " + modalId);
        assert.ok(controller.includes("mountOwnerAdminPages"));
    }

    assert.ok(html.includes('id="ownerStewardshipBadge"'),
        "Stewardship exposes a small count for outstanding owner requests");
    assert.ok(ownerAdminPages.includes("/owner/stewardship/digest"));
    assert.ok(ownerAdminPages.includes("/owner/summons?status=all&limit=100"));
    assert.ok(ownerAdminPages.includes("/acknowledge"));
    assert.ok(ownerAdminPages.includes("/resolve"));
    assert.ok(ownerAdminPages.includes("decision_needed"));
    assert.ok(ownerAdminPages.includes("owner_reason"));
    assert.ok(ownerAdminPages.includes("safe_state"));
    assert.ok(ownerAdminPages.includes("function loadLibraryCataloguePage(requestedOffset = 0)"));
    assert.ok(ownerAdminPages.includes('api("/library?limit=" + libraryPageSize + "&offset=" + safeOffset)'));
    assert.ok(ownerAdminPages.includes('api("/library/source"'));
    assert.ok(ownerAdminPages.includes('api("/library/scan"'));
    assert.ok(ownerAdminPages.includes("Original files stay read-only"));

    assert.ok(ownerAdminPages.includes("/roles?include_retired=true"));
    assert.ok(ownerAdminPages.includes("/assignments/current/end"));
    assert.ok(ownerAdminPages.includes("house_steward"));
    assert.ok(ownerAdminPages.includes("house_doctor"));
    assert.ok(ownerAdminPages.includes("Role charter and appointment history"));
    assert.ok(ownerAdminPages.includes("Reading Room access"));
    assert.ok(ownerAdminPages.includes("Enable each resident's Reading Room permission"));
    assert.ok(ownerAdminPages.includes("Ordinary House user accounts also need that resident explicitly granted"));
    assert.ok(ownerAdminPages.includes("The linked owner human participant does not need that extra user grant"));
    assert.ok(ownerAdminPages.includes("MOBI content is not supported by the Reading Room"));
    assert.ok(ownerAdminPages.includes("house_library_reader"));
    assert.ok(ownerAdminPages.includes('api("/rooms")'));
    assert.ok(ownerAdminPages.includes('api("/rooms/" + encodeURIComponent(room.id) + "/members")'));
    assert.ok(ownerAdminPages.includes("does not read conversations"));
    assert.ok(ownerAdminPages.includes("private memories, Personal Space"));
    assert.ok(ownerAdminPages.includes("accountable room hosts"));
    assert.ok(ownerAdminPages.includes("Spaces & Membership"));
    assert.ok(ownerAdminPages.includes('api("/residents?page=1&perPage=200")'));
    assert.ok(ownerAdminPages.includes('"/capabilities/house_library_reader"'));
    assert.ok(ownerAdminPages.includes("independent of role appointments"));
    assert.ok(ownerAdminPages.includes("Revoking it does not erase private reading progress"));
});

test("Library catalogue and MOBI conversion calls use absolute API paths", () => {
    assert.ok(ownerAdminPages.includes('await api("/library/items/" + encodeURIComponent(item.id) + "/convert"'));
    assert.ok(ownerAdminPages.includes('api("/library?limit=" + libraryPageSize + "&offset=" + safeOffset)'));
    assert.ok(ownerAdminPages.includes("await loadLibraryCataloguePage(0);"));
    assert.ok(!ownerAdminPages.includes('await api("library/'));
    assert.ok(!ownerAdminPages.includes('await api("library?'));
});

test("resident role and Reading Room capability controls explain their separate authority", () => {
    for (const capability of ["house_steward", "house_librarian", "house_library_reader"]) {
        assert.ok(controller.includes(capability + ":"),
            "missing owner-facing capability metadata for " + capability);
    }
    assert.ok(controller.includes("This is not general system-administration access"),
        "Steward capability scope is clearly bounded");
    assert.ok(controller.includes("It does not grant Reading Room access"),
        "Librarian curation is distinguished from reader permission");
    assert.ok(ownerAdminPages.includes("People & Memory → Manage Users"),
        "Reading Room explains the separate human-user-to-resident grant");
    assert.ok(ownerAdminPages.includes("Reader capability enabled"));
    assert.ok(ownerAdminPages.includes("Enable Reading Room"));
});

test("Stewardship owner requests expose older pages beyond the first 100 records", () => {
    assert.ok(ownerAdminPages.includes("let summonsTotal = 0"));
    assert.ok(ownerAdminPages.includes('api("/owner/summons?status=all&limit=100&offset=" + offset)'));
    assert.ok(ownerAdminPages.includes('"Load older requests"'));
    assert.match(ownerAdminPages, /"Showing " \+ summons\.length \+ " of " \+ summonsTotal/);
    assert.ok(ownerAdminPages.includes("appendOlderRequestsControl(content)"));
    assert.ok(ownerAdminPages.includes("revision !== stewardshipLoadRevision"));
});

test("Roles & Offices exposes safe role editing and retirement controls", () => {
    assert.ok(ownerAdminPages.includes('method: "PATCH"'));
    assert.ok(ownerAdminPages.includes('api("/roles/" + encodeURIComponent(role.id)'));
    assert.ok(ownerAdminPages.includes('"/retire"'));
    assert.ok(ownerAdminPages.includes('method: "POST"'));
    assert.ok(ownerAdminPages.includes("End the current appointment before retiring this role"));
    assert.ok(ownerAdminPages.includes("Its office, charter, and appointment history will remain"));
    assert.ok(ownerAdminPages.includes('button("Edit role"'));
    assert.ok(ownerAdminPages.includes('button("Retire role"'));
});

test("House Library catalogue exposes next and previous pages beyond the first 50 entries", () => {
    assert.ok(ownerAdminPages.includes("const libraryPageSize = 50"));
    assert.ok(ownerAdminPages.includes('api("/library?limit=" + libraryPageSize + "&offset=" + safeOffset)'));
    assert.ok(ownerAdminPages.includes("function renderLibraryPagination(items)"));
    assert.ok(ownerAdminPages.includes('button("Previous"'));
    assert.ok(ownerAdminPages.includes('button("Next"'));
    assert.ok(ownerAdminPages.includes("void changeLibraryPage(libraryOffset + libraryPageSize)"));
    assert.match(ownerAdminPages, /"Showing " \+ first \+ "–" \+ last \+ " of " \+ total/);
});

test("House Library page loads cannot commit stale data after the owner session changes", () => {
    assert.ok(ownerAdminPages.includes("const revision = libraryLoadRevision;"));
    assert.ok(ownerAdminPages.includes("if (revision !== libraryLoadRevision || !isOwner()) return null;"));
    assert.match(ownerAdminPages, /if \(revision === libraryLoadRevision\) \{\s+libraryLoading = false;/);
    assert.ok(ownerAdminPages.includes("libraryLoading = false;\n            libraryOffset = 0;\n            libraryData = null;"));
});

test("Stewardship Activity renders the complete bounded digest instead of truncating it again", () => {
    assert.ok(ownerAdminPages.includes("for (const item of items) {"));
    assert.ok(ownerAdminPages.includes("The digest already bounds each source to its latest 20 records"));
    assert.ok(!ownerAdminPages.includes("items.slice(0, 40)"));
});


test("Developer Access is an owner-only Operations page with a secret-safe configuration view", () => {
    assert.ok(SERVER_ADMIN_DESTINATIONS.some(entry =>
        entry.buttonId === "developerAccessBtn" &&
        entry.modalId === "developerAccessModal" &&
        entry.category === "operations" &&
        entry.access === "owner"));
    assert.ok(ownerAdminPages.includes('api("/developer/status")'));
    assert.ok(ownerAdminPages.includes("credential_present"));
    assert.ok(ownerAdminPages.includes("repository_count"));
    assert.ok(ownerAdminPages.includes("local configuration check only"));
    assert.ok(ownerAdminPages.includes("Residents can open pull requests, but cannot merge them"));
    assert.ok(ownerAdminPages.includes("HOUSE_DEVELOPER_GITHUB_TOKEN"));
    assert.ok(ownerAdminPages.includes("HOUSE_DEVELOPER_REPOSITORIES"));
    assert.ok(ownerAdminPages.includes("developerStatusRevision"));
    assert.ok(ownerAdminPages.includes('developerRoot.classList.add("hidden")'));
    assert.ok(controller.includes('house_developer: "Developer (allowlisted source maintenance)"'));
    assert.ok(controller.includes("The owner must review and merge every pull request."));
});
