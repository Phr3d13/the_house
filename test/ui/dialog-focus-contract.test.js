import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
const controller = await readFile(new URL("../../src/ui/client.js", import.meta.url), "utf8");

test("built-in navigation dialog uses the shared focus manager for trapping, Escape, and restoration", () => {
    assert.ok(controller.includes('from "./dialog-focus.js"'));
    assert.match(controller, /createDialogFocusManager\(sidebarMenu,\s*\{\s*onEscape:/);
    assert.ok(controller.includes("sidebarMenuFocusManager.activate();"));
    assert.ok(controller.includes("sidebarMenuFocusManager.deactivate("));
    assert.ok(html.includes('role="dialog" aria-label="House navigation"'));
    assert.ok(!controller.includes("getSidebarMenuFocusableActions"));
});

test("built-in owner authentication dialog moves focus into the dialog and restores it after success", () => {
    assert.match(controller, /createDialogFocusManager\(ownerLoginModal\)/);
    assert.ok(controller.includes("ownerLoginDialogFocus.activate({ initialFocus: ownerApiKeyInput });"));
    assert.ok(controller.includes("ownerLoginDialogFocus.deactivate();"));
});
