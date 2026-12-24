import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
    HOUSE_PRODUCT_NAVIGATION_AREAS,
    PRODUCT_NAVIGATION_STATUS_LABELS,
} from "../src/ui/product-navigation-plan.js";
import { SERVER_OWNER_ONLY_ELEMENT_IDS } from "../src/ui/navigation-model.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const controller = await readFile(new URL("../src/ui/client.js", import.meta.url), "utf8");
const navigationController = await readFile(new URL("../src/ui/product-navigation.js", import.meta.url), "utf8");

test("product navigation keeps User, Client, and Resident areas separate from Admin", () => {
    assert.deepEqual(
        HOUSE_PRODUCT_NAVIGATION_AREAS.map(area => area.id),
        ["user", "client", "resident"],
    );
    assert.ok(HOUSE_PRODUCT_NAVIGATION_AREAS.every(area => area.destinations.length > 0));
    for (const area of HOUSE_PRODUCT_NAVIGATION_AREAS) {
        assert.ok(area.label);
        assert.ok(area.summary);
        for (const destination of area.destinations) {
            assert.ok(destination.id && destination.label && destination.description);
            assert.ok(Object.hasOwn(PRODUCT_NAVIGATION_STATUS_LABELS, destination.status));
        }
    }
    assert.equal(SERVER_OWNER_ONLY_ELEMENT_IDS.includes("houseAdminMenuButton"), true,
        "the Admin hamburger is an owner-only entry point");
});

test("the shared rail presents three product menus above the separate bottom Admin hamburger", () => {
    const railStart = html.indexOf('<nav class="house-admin-rail" id="houseAdminRail"');
    const railEnd = html.indexOf("</nav>", railStart);
    assert.ok(railStart >= 0 && railEnd > railStart);
    const rail = html.slice(railStart, railEnd);

    const productAreas = [...rail.matchAll(/data-product-navigation-area="([^"]+)"/g)]
        .map(match => match[1]);
    assert.deepEqual(productAreas, ["user", "client", "resident"]);

    const spacer = rail.indexOf('class="house-admin-rail-spacer"');
    const adminButton = rail.indexOf('id="houseAdminMenuButton"');
    assert.ok(spacer > rail.indexOf('data-product-navigation-area="resident"'));
    assert.ok(adminButton > spacer, "Admin remains below the shared product navigation");
    assert.ok(rail.includes('aria-label="Open administration menu"'));
    assert.ok(rail.includes('aria-controls="sidebarMenu"'));
    const mobileRailRuleStart = html.indexOf("/* Keep product navigation together; leave the Admin control at the far end. */");
    assert.ok(mobileRailRuleStart >= 0);
    const mobileRailRuleEnd = html.indexOf("}", mobileRailRuleStart);
    const mobileRailRule = html.slice(mobileRailRuleStart, mobileRailRuleEnd + 1);
    assert.ok(mobileRailRule.includes(".house-admin-rail .house-product-rail-button { margin: 0 2px; }"));
    assert.ok(mobileRailRule.includes("#houseAdminMenuButton { margin: 0 4px 0 auto; }"));
    assert.ok(html.includes('id="productNavigationMenu"'));
    assert.ok(html.includes('aria-controls="productNavigationMenu"'));
});

test("the product navigation map is its own accessible view, not part of the Admin menu", () => {
    const productMenuStart = html.indexOf('<div class="product-navigation-menu" id="productNavigationMenu"');
    const adminMenuStart = html.indexOf('<div class="sidebar-menu" id="sidebarMenu"');
    const mainStart = html.indexOf('<main class="main" id="mainContent"');
    assert.ok(productMenuStart >= 0 && adminMenuStart >= 0 && mainStart > productMenuStart);
    assert.ok(productMenuStart > adminMenuStart,
        "the separate product navigation view is declared after the Admin menu");
    const productMarkup = html.slice(productMenuStart, mainStart);
    assert.ok(productMarkup.includes('role="dialog"'));
    assert.ok(productMarkup.includes('aria-modal="true"'));
    assert.ok(productMarkup.includes('id="productNavigationTabs"'));
    assert.ok(productMarkup.includes('id="productNavigationPanels"'));
    assert.ok(productMarkup.includes("not a live feature directory or permission grant"));
    assert.ok(!productMarkup.includes('data-sidebar-menu-entry='));
});

test("the product navigation controller mounts a shared area map and keeps Admin separate", () => {
    assert.ok(controller.includes('import { mountProductNavigation } from "./product-navigation.js"'));
    assert.ok(controller.includes("mountProductNavigation();"));
    assert.ok(navigationController.includes("HOUSE_PRODUCT_NAVIGATION_AREAS"));
    assert.ok(navigationController.includes("createDialogFocusManager"));
    assert.ok(navigationController.includes("resolveNextNavigationEntryId"));
    assert.ok(navigationController.includes('data-product-navigation-area'));
    assert.ok(navigationController.includes('role", "tab"'));
    assert.ok(navigationController.includes("PRODUCT_NAVIGATION_STATUS_LABELS"));
    assert.ok(navigationController.includes('button.addEventListener("click", () => open(button.dataset.productNavigationArea))'));
});
