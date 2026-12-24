import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
    SERVER_ADMIN_DESTINATIONS,
    SERVER_NAVIGATION_CATEGORIES,
} from "../src/ui/navigation-model.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const controller = await readFile(new URL("../src/ui/client.js", import.meta.url), "utf8");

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

test("built-in navigation declares horizontal tabs with consistent mobile touch targets", () => {
    assert.ok(html.includes('role="tablist" aria-label="Navigation categories" aria-orientation="horizontal"'));
    assert.match(html, /\.sidebar-menu-category-tab\s*\{[\s\S]*?min-height:\s*46px/);
    assert.match(html, /@media \(max-width:\s*600px\)\s*\{[\s\S]*?\.sidebar-menu-category-tab\s*\{[^}]*min-height:\s*44px/);
    assert.match(html, /@media \(max-width:\s*600px\)\s*\{[\s\S]*?\.sidebar-menu \.btn\.sidebar-menu-subtab\s*\{[^}]*min-height:\s*44px/);
});

test("built-in WebUI exposes a keyboard skip link to its focusable main workspace", async () => {
    const css = await readFile(new URL("../src/ui/design-system.css", import.meta.url), "utf8");
    assert.ok(html.includes('<a class="house-skip-link" href="#mainContent">Skip to main content</a>'));
    assert.ok(html.includes('<main class="main" id="mainContent" tabindex="-1">'));
    assert.match(css, /\.house-skip-link\s*\{[\s\S]*?transform:\s*translateY\(calc\(-100% - 20px\)\)/);
    assert.match(css, /\.house-skip-link:focus,\s*\.house-skip-link:focus-visible\s*\{[^}]*transform:\s*translateY\(0\)/);
});


test("built-in WebUI has a primary destination rail before the resident context sidebar", () => {
    const appStart = html.indexOf('<div class="app">');
    const railStart = html.indexOf('<nav class="server-destination-rail"', appStart);
    const sidebarStart = html.indexOf('<aside class="sidebar">', railStart);
    const mainStart = html.indexOf('<main class="main"', sidebarStart);
    assert.ok(appStart >= 0 && railStart > appStart && sidebarStart > railStart && mainStart > sidebarStart,
        "the server shell is ordered destination rail, resident sidebar, then main workspace");
    for (const category of SERVER_NAVIGATION_CATEGORIES) {
        assert.ok(html.includes(`data-server-destination="${category.id}"`),
            `missing primary destination button for ${category.id}`);
    }
    assert.match(controller, /renderServerDestinationNavigation\(\)/);
    assert.match(controller, /serverDestinationNav\?\.addEventListener\("click"/);
    assert.match(controller, /activeServerDestinationId = category/);
});

test("built-in chat workspace anchors the composer and scrolls only the transcript", async () => {
    const css = await readFile(new URL("../src/ui/design-system.css", import.meta.url), "utf8");
    assert.match(css, /\.house-workspace-panel\s*\{[^}]*overflow:\s*hidden/);
    assert.match(css, /\.chat-container\s*\{[^}]*flex:\s*1 1 0[^}]*overflow-y:\s*auto/);
    assert.match(css, /\.input-area\s*\{[^}]*flex:\s*0 0 auto/);
    assert.match(css, /\.chat-container::-webkit-scrollbar-thumb/);
    assert.match(css, /\.server-destination-rail\s*\{[^}]*flex:\s*0 0 76px/);
});

