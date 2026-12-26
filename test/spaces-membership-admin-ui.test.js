import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL("../" + path, import.meta.url), "utf8");

test("Spaces & Membership is an owner-only House Admin destination", async () => {
  const [html, navigation, admin] = await Promise.all([
    read("index.html"),
    read("src/ui/navigation-model.js"),
    read("src/ui/owner-admin-pages.js"),
  ]);
  const entry = navigation.match(/\{ id: "spaces-membership", buttonId: "spacesMembershipBtn", category: "house", modalId: "spacesMembershipModal", access: "owner" \}/);
  assert.ok(entry, "the destination belongs to House Admin and is owner-only");
  const housePanel = html.indexOf('id="houseMenuPanel"');
  const button = html.indexOf('id="spacesMembershipBtn"');
  assert.ok(housePanel >= 0 && button > housePanel, "the entry lives under the existing House category");
  assert.ok(html.includes('id="spacesMembershipModal"'), "the admin menu has a dedicated Spaces & Membership view");

  const start = admin.indexOf("// ------------------------- Spaces & Membership");
  const end = admin.indexOf("// -------------------------------- Library", start);
  assert.ok(start >= 0 && end > start, "the directory is a distinct owner-admin page");
  const page = admin.slice(start, end);
  assert.ok(page.includes('api("/rooms")'), "the page reads the room metadata directory");
  assert.ok(page.includes('api("/rooms/" + encodeURIComponent(room.id) + "/members")'),
    "membership detail uses the server's room-member projection");
  assert.ok(page.includes('if (!isOwner()) return;'), "opening the page is owner-gated");
  assert.ok(page.includes("public-identity projections only"));
  assert.ok(page.includes("does not read conversations"));
  assert.ok(page.includes("private memories, Personal Space"));
  assert.ok(page.includes("accountable host"));
  assert.doesNotMatch(page, /api\([^\n]*(?:conversations|room-invitations|membership-events|personal-space)/i,
    "the owner directory never requests private content or host-only invitation/audit records");
  assert.doesNotMatch(page, /method:\s*["'](?:POST|PUT|PATCH|DELETE)["']/,
    "the first directory slice exposes no unsupported owner mutation controls");
});

test("Spaces & Membership styling keeps directory cards and public identity rows responsive", async () => {
  const css = await read("src/ui/design-system.css");
  assert.ok(css.includes(".owner-admin-space-list"));
  assert.ok(css.includes(".owner-admin-space-summary"));
  assert.ok(css.includes(".owner-admin-space-member-list"));
  assert.match(css, /@media\s*\(max-width:\s*560px\)/);
});
