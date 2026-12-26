import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSpaceRailRoute, buildSpaceRailRouteUrl } from "../src/ui/space-rail.js";
import { HouseServer } from "./helpers/server.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const client = await readFile(new URL("../src/ui/client.js", import.meta.url), "utf8");
const serverSource = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
const css = await readFile(new URL("../src/ui/space-rail.css", import.meta.url), "utf8");

test("Space Rail defaults to Common Room but preserves legacy query and fragment links", () => {
  assert.equal(readSpaceRailRoute(new URL("https://house.test/")), "common-room");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?model=qwen3")), "legacy");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/#existing-anchor")), "legacy");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?house_space=legacy")), "legacy");
});

test("space routes preserve unrelated query parameters and fragments", () => {
  const url = new URL("https://house.test/?model=qwen3&house_space=common-room#details");
  assert.equal(readSpaceRailRoute(url), "common-room");
  assert.equal(buildSpaceRailRouteUrl(url, "direct-messages"), "/?model=qwen3&house_space=direct-messages#details");
  assert.throws(() => buildSpaceRailRouteUrl(url, "private-memory"), /Unknown House space route/);
});

test("the Space Rail is separate and leaves the legacy app mounted", () => {
  const app = html.indexOf('<div class="app">');
  const oldMain = html.indexOf('<main class="main" id="mainContent"');
  const shell = html.indexOf('<div class="house-space-shell" id="houseSpaceShell"');
  assert.ok(app >= 0 && oldMain > app && shell > oldMain);
  assert.ok(html.includes('id="chatWorkspacePanel"'));
  assert.ok(html.includes('id="productNavigationMenu"'));
  assert.ok(html.includes('data-house-space-shell hidden'));
  assert.ok(client.includes('mountProductNavigation()'));
  assert.ok(client.includes("spaceRail.setAccessRole(currentAccessRole)"));
});

test("the rail contains House destinations, the invite-only divider, Legacy, DMs and owner Admin", () => {
  for (const route of ["common-room", "library", "house-space", "legacy", "direct-messages"]) {
    assert.ok(html.includes('data-space-route="' + route + '"'));
  }
  assert.ok(html.includes('aria-label="Invite-only spaces"'));
  assert.ok(html.includes('id="houseSpacePeoplePanel"'));
  assert.ok(html.includes('id="houseSpaceAdminButton"'));
  assert.ok(client.includes("onOpenAdmin: () => houseAdminMenuButton?.click()"));
});

test("the shell has responsive layouts and a separate People drawer", () => {
  assert.match(css, /@media\s*\(max-width:\s*760px\)/);
  assert.match(css, /@media\s*\(max-width:\s*480px\)/);
  assert.match(css, /\.house-space-people-panel\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.house-space-shell\[hidden\]\s*\{\s*display:\s*none\s*!important/);
});

test("House serves and fingerprints both Space Rail assets", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "house-space-rail-"));
  const server = await HouseServer.create({ dataDir });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const page = await server.handleRequest({ method: "GET", url: "/" });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /space-rail\.css\?v=[a-f0-9]{64}/);
  const module = await server.handleRequest({ method: "GET", url: "/src/ui/space-rail.js" });
  assert.equal(module.statusCode, 200);
  assert.match(module.headers["Content-Type"], /javascript/);
  assert.match(module.body, /export function mountSpaceRail/);
  const stylesheet = await server.handleRequest({ method: "GET", url: "/src/ui/space-rail.css" });
  assert.equal(stylesheet.statusCode, 200);
  assert.match(stylesheet.headers["Content-Type"], /text\/css/);
  assert.match(stylesheet.body, /\.house-space-shell/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/space-rail\.js'\)/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/space-rail\.css'\)/);
  assert.match(serverSource, /from "\.\/space-rail\.js"/);
});
