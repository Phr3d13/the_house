import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readSpaceRailRoute,
  buildSpaceRailRouteUrl,
  resolveSpaceRailReturnDestination,
} from "../src/ui/space-rail.js";
import { normalizeLibraryReaderResidents } from "../src/ui/library-reader.js";
import { HouseServer, TEST_OWNER_API_KEY } from "./helpers/server.js";
import { createUserApiKey } from "../src/security/user-api-key.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const client = await readFile(new URL("../src/ui/client.js", import.meta.url), "utf8");
const htmlSource = html;
const serverSource = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
const mountSource = await readFile(new URL("../src/ui/space-rail.js", import.meta.url), "utf8");
const railSource = mountSource;
const commonRoomSource = await readFile(new URL("../src/ui/common-room.js", import.meta.url), "utf8");
const storageSource = await readFile(new URL("../src/storage/index.js", import.meta.url), "utf8");
const socialWorkspaceSource = await readFile(new URL("../src/ui/social-workspace.js", import.meta.url), "utf8");
const inviteOnlySource = await readFile(new URL("../src/ui/invite-only-spaces.js", import.meta.url), "utf8");
const houseSpaceSource = await readFile(new URL("../src/ui/house-space.js", import.meta.url), "utf8");
const libraryReaderSource = await readFile(new URL("../src/ui/library-reader.js", import.meta.url), "utf8");
const workWorkspaceSource = await readFile(new URL("../src/ui/work-workspace.js", import.meta.url), "utf8");
const css = await readFile(new URL("../src/ui/space-rail.css", import.meta.url), "utf8");


async function startIsolatedSpaceRailServer(t) {
  const directory = await mkdtemp(join(tmpdir(), "house-space-rail-"));
  const server = new HouseServer({ dataDir: directory });
  server.port = 0;
  server.initialize = async function initializeSpaceRailTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

function createHouseUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

async function apiRequest(baseUrl, path, { method = "GET", key, body } = {}) {
  const response = await fetch(baseUrl + "/api/v1/" + path, {
    method,
    headers: { "Content-Type": "application/json", ...(key ? { "X-API-Key": key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("Space Rail defaults to Common Room but preserves legacy query and fragment links", () => {
  assert.equal(readSpaceRailRoute(new URL("https://house.test/")), "common-room");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?model=qwen3")), "legacy");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/#existing-anchor")), "legacy");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?house_space=legacy")), "legacy");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?house_space=room&house_room=room-123")), "room");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?house_space=work")), "work");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?house_space=create-space")), "create-space");
  assert.equal(readSpaceRailRoute(new URL("https://house.test/?house_room=orphan")), "legacy");
});

test("returning from Legacy restores the last valid new-shell destination", () => {
  assert.deepEqual(
    resolveSpaceRailReturnDestination({ route: "common-room" }),
    { route: "common-room", roomId: null },
  );
  assert.deepEqual(
    resolveSpaceRailReturnDestination({ route: "library" }),
    { route: "library", roomId: null },
  );
  assert.deepEqual(
    resolveSpaceRailReturnDestination({ route: "room", roomId: "private-room-7" }),
    { route: "room", roomId: "private-room-7" },
  );
  assert.deepEqual(
    resolveSpaceRailReturnDestination({ route: "room", roomId: " " }),
    { route: "common-room", roomId: null },
  );
  assert.deepEqual(
    resolveSpaceRailReturnDestination({ route: "legacy" }),
    { route: "common-room", roomId: null },
  );
  assert.deepEqual(
    resolveSpaceRailReturnDestination({ route: "direct-messages" }),
    { route: "direct-messages", roomId: null },
  );
});

test("space routes preserve unrelated query parameters and fragments", () => {
  const url = new URL("https://house.test/?model=qwen3&house_space=common-room#details");
  assert.equal(readSpaceRailRoute(url), "common-room");
  assert.equal(buildSpaceRailRouteUrl(url, "direct-messages"), "/?model=qwen3&house_space=direct-messages#details");
  assert.throws(() => buildSpaceRailRouteUrl(url, "private-memory"), /Unknown House space route/);
  assert.equal(
    buildSpaceRailRouteUrl(url, "room", "room-123"),
    "/?model=qwen3&house_space=room&house_room=room-123#details",
  );
  assert.throws(() => buildSpaceRailRouteUrl(url, "room"), /accepted room ID/);
  assert.equal(
    buildSpaceRailRouteUrl(new URL("https://house.test/?house_space=room&house_room=room-123"), "common-room"),
    "/?house_space=common-room",
  );
});

test("the Space Rail is a separate layer and leaves the legacy app mounted", () => {
  const app = html.indexOf('<div class="app">');
  const oldMain = html.indexOf('<main class="main" id="mainContent"');
  const shell = html.indexOf('<div class="house-space-shell" id="houseSpaceShell"');
  assert.ok(app >= 0 && oldMain > app && shell > oldMain);
  assert.ok(html.includes('id="chatWorkspacePanel"'));
  assert.ok(html.includes('id="productNavigationMenu"'));
  assert.ok(html.includes('data-house-space-shell hidden'));
  assert.ok(client.includes('mountProductNavigation()'));
  assert.ok(client.includes("spaceRail.setAccessRole(currentAccessRole, currentParticipantAvailable)"));
});

test("the legacy server client has an accessible switch back to the new client", () => {
  assert.match(html, /id="houseOpenNewClientButton"[^>]*aria-label="Open the new Client experience"[^>]*title="New Client"/);
  assert.ok(html.includes("house-space-mode-button"));
  assert.match(client, /houseOpenNewClientButton[\s\S]*?spaceRail\?\.returnToNewShell\(\)/);
  assert.ok(mountSource.includes("function returnToNewShell()"));
  assert.ok(mountSource.includes("lastNewDestination = resolveSpaceRailReturnDestination"));
  assert.ok(mountSource.includes("if (nextRoute !== \"legacy\")"));
  assert.ok(mountSource.includes("if (route !== \"legacy\")"));
  assert.ok(mountSource.includes("returnToNewShell, getRoute"));
  assert.match(html, /data-space-route="legacy"[^>]*title="Open legacy Chat &amp; Work"/);
});

test("the rail contains House destinations, the invite-only divider, Legacy, DMs and owner Admin", () => {
  for (const route of ["common-room", "library", "house-space", "work", "legacy", "direct-messages"]) {
    assert.ok(html.includes('data-space-route="' + route + '"'));
  }
  assert.ok(html.includes('aria-label="Invite-only spaces"'));
  assert.ok(html.includes('id="houseSpacePeoplePanel"'));
  assert.ok(html.includes('id="houseSpaceDirectMessagesArea"'));
  assert.ok(html.includes('id="houseSpaceDirectMessagesRoot"'));
  assert.ok(html.includes('id="houseSpaceDirectMessagesButton"'));
  assert.ok(html.includes('id="socialWorkspaceRoot"'));
  assert.ok(client.includes('root: directMessagesRoot'));
  assert.ok(client.includes('title: "Direct Messages"'));
  assert.ok(client.includes('directMessagesWorkspace.show()'));
  assert.ok(client.includes('if (!directMessagesWorkspace.visible) directMessagesWorkspace.show()'));
  assert.ok(client.includes('function getParticipantSocialEventWorkspace() {'));
  assert.ok(client.includes('return directMessagesWorkspace?.visible ? directMessagesWorkspace : socialWorkspace;'),
    "ordinary human sessions preserve the existing Social/Direct Messages event target");
  assert.ok(html.includes('id="houseSpaceDirectMessagesButton" type="button" data-space-route="direct-messages" aria-current="false" hidden'));
  assert.ok(client.includes('getParticipantSocialEventWorkspace()?.handleSocialEvent(type)'));
  assert.ok(client.includes('getParticipantSocialEventWorkspace()?.handleReplayReset()'));
  assert.ok(socialWorkspaceSource.includes('title = null, description = null'));
  assert.ok(socialWorkspaceSource.includes('hide({ clearContent = false } = {})'));
  assert.ok(html.includes('id="houseSpaceConversationList"'));
  assert.ok(html.includes('id="houseSpaceMainContent"'));
  assert.ok(html.includes('id="houseSpacePeopleList"'));
  assert.ok(html.includes('id="houseSpaceInviteRooms"'));
  assert.ok(html.includes('id="houseSpaceCreateSpaceButton"'));
  assert.ok(html.includes('id="houseSpaceInvitationsButton"'));
  assert.ok(html.includes('data-space-route="invitations"'));
  assert.ok(mountSource.includes('requested === "room" && requestedRoomId'));
  assert.ok(mountSource.includes('button.dataset.roomId === roomId'));
  assert.ok(inviteOnlySource.includes('await refresh();'));
  assert.ok(client.includes('mountInviteOnlySpaces({'));
  assert.ok(inviteOnlySource.includes('/room-invitations'));
  assert.ok(inviteOnlySource.includes('api("/rooms", {'));
  assert.ok(inviteOnlySource.includes('onNavigate("create-space")'));
  assert.ok(inviteOnlySource.includes('route === "create-space"'));
  assert.ok(inviteOnlySource.includes('/rooms'));
  assert.ok(inviteOnlySource.includes('onNavigate("room", { roomId: invitation.room_id })'));
  assert.ok(inviteOnlySource.includes("status.textContent = invitationFeedback"));
  assert.ok(inviteOnlySource.includes("invitationFeedbackState = \"error\""));
  assert.ok(inviteOnlySource.includes('const enteringInbox = nextRoute === "invitations" && (!visible || route !== "invitations")'));
  assert.ok(inviteOnlySource.includes("if (enteringInbox) {"));
  assert.ok(inviteOnlySource.includes("let invitationLoadError = \"\";"));
  assert.ok(inviteOnlySource.includes("status.textContent = invitationFeedback || invitationLoadError"));
  assert.ok(inviteOnlySource.includes('else if (invitationLoadError) status.dataset.state = "error"'));
  assert.ok(inviteOnlySource.includes('invitationLoadError = error.message || "Room invitations could not be loaded."'));
  assert.ok(inviteOnlySource.includes("invitationLoadError = \"\";"));
  assert.ok(client.includes('mountCommonRoomWorkspace({'));
  assert.ok(client.includes('onRouteChange: (route, visible, roomId) => {'));
  assert.ok(client.includes('commonRoomWorkspace.setRoute(route, visible, roomId)'));
  assert.ok(client.includes('inviteOnlySpaces?.setRoute(route, visible, roomId)'));
  assert.ok(commonRoomSource.includes('onLeaveRoom = () => {}'));
  assert.ok(commonRoomSource.includes("onRoomAccessLost()"));
  assert.ok(commonRoomSource.includes('"/management"'));
  assert.ok(commonRoomSource.includes('"/invitations"'));
  assert.ok(commonRoomSource.includes('"/members/user/"'));
  assert.ok(commonRoomSource.includes('member.role !== "admin"'));
  assert.ok(commonRoomSource.includes("renderRoomManagement"));
  assert.ok(commonRoomSource.includes('"/management"'));
  assert.ok(commonRoomSource.includes('method: "PATCH"'));
  assert.ok(commonRoomSource.includes("saveRoomDetails(nameInput.value, descriptionInput.value)"));
  assert.ok(commonRoomSource.includes("settings_history"));
  assert.ok(commonRoomSource.includes('maxLength = 80'));
  assert.ok(commonRoomSource.includes('maxLength = 500'));
  assert.ok(client.includes("onRoomUpdated: () => {"));
  assert.ok(serverSource.includes("['GET', 'PATCH'].includes(req.method)"));
  assert.ok(serverSource.includes("updateRoomDetails(match[1], body || {}, principal)"));
  assert.ok(css.includes(".house-room-details-form{"));
  assert.ok(css.includes(".house-room-settings-history-list"));
  assert.ok(storageSource.includes("room_details_updated"));
  assert.ok(commonRoomSource.includes('"/role"'));
  assert.ok(commonRoomSource.includes('nextRole === "admin" ? "Make admin" : "Remove admin"'));
  assert.ok(commonRoomSource.includes("isCurrentUserRoomOwner()"));
  assert.ok(serverSource.includes("updateRoomMemberRole(match[1]"));
  assert.ok(serverSource.includes("getRoomManagement(match[1], principal)"));
  assert.ok(css.includes(".house-room-management{"));
  assert.ok(css.includes(".house-room-create-card"));
  assert.match(css, /\.house-room-thread\{[^}]*width:100%;max-width:none/);
  assert.match(css, /\.house-room-message\{max-width:min\(94%,1200px\)/);
  assert.match(css, /\.house-room-main-content:has\(\.house-room-thread\)\{padding:18px clamp\(16px,2vw,28px\);min-height:0;overflow:hidden\}/);
  assert.match(css, /@media\(max-width:760px\)\{\.house-room-thread\{min-height:0\}/);
  assert.match(css, /\.house-room-thread\{[^}]*min-height:0/);
  assert.match(css, /\.house-room-messages\{[^}]*min-height:0/);
  assert.match(css, /\.house-room-composer\{[^}]*flex:0 0 auto/);
  assert.ok(commonRoomSource.includes('filePicker.accept = "image/jpeg,image/png,image/webp"'));
  assert.ok(commonRoomSource.includes('payload.images = images'));
  assert.ok(commonRoomSource.includes("renderRoomMessageAttachments(article, message)"));
  assert.ok(commonRoomSource.includes('"Attach images"'));
  assert.ok(client.includes('onRoomAccessLost: () => {'));
  assert.ok(commonRoomSource.includes('"/membership"'));
  assert.ok(commonRoomSource.includes("getHiddenResidentIds"));
  assert.ok(commonRoomSource.includes("isResidentSidebarVisible"));
  assert.match(commonRoomSource, /getAccessRole\(\) !== "owner"\) return true/);
  assert.ok(commonRoomSource.includes("refreshResidentVisibility"));
  assert.match(commonRoomSource, /invitation\.invitee_kind !== "resident" \|\|\s*isResidentSidebarVisible\(invitation\.invitee_id\)/);
  assert.ok(client.includes("commonRoomWorkspace?.refreshResidentVisibility()"));
  assert.match(workWorkspaceSource, /accessRole !== "owner" \|\| resident\.sidebar_visible !== false/);
  assert.ok(workWorkspaceSource.includes("refreshResidents"));
  assert.ok(commonRoomSource.includes('currentRoute === "room" ? "INVITE ONLY" : "COMMON ROOM"'));
  assert.match(commonRoomSource, /textarea\.addEventListener\("keydown", event => \{[\s\S]*?composer\.requestSubmit\(send\)/);
  assert.match(commonRoomSource, /event\.shiftKey \|\| event\.isComposing \|\| event\.keyCode === 229/);
  assert.ok(commonRoomSource.includes('leaveRoomStatus.hidden = true'));
  assert.ok(html.includes('id="houseSpaceLeaveRoomButton"'));
  assert.ok(html.includes('id="houseSpaceLeaveRoomStatus"'));
  assert.ok(commonRoomSource.includes('/rooms?type=commons'));
  assert.ok(commonRoomSource.includes('/conversations/'));
  assert.ok(commonRoomSource.includes('houseRoomMessages'));
  assert.ok(commonRoomSource.includes("Do not leave previously authorized conversation text mounted"));
  assert.ok(commonRoomSource.includes("void loadRoom()"));
  assert.ok(html.includes('id="houseSpaceContextToggle"'));
  assert.ok(mountSource.includes('root.classList.toggle("is-context-open", open)'));
  assert.ok(html.includes('id="houseSpaceAdminButton"'));
  assert.ok(client.includes("onOpenAdmin: () => setSidebarMenuOpen(Boolean(sidebarMenu?.hidden)"));
  assert.ok(client.includes("houseSpaceAdminButton?.contains(event.target)"));
  assert.ok(client.includes("document.body.append(sidebarMenu)"));
  assert.ok(client.includes("houseSpaceAdminButton?.setAttribute(\"aria-expanded\""));
  assert.ok(mountSource.includes("legacyApp.inert = shellVisible"));
  assert.ok(mountSource.includes('skipLink.href = shellVisible ? "#houseSpaceMain" : "#mainContent"'));
  assert.equal((client.match(/const houseAdminMenuButton =/g) || []).length, 1);
});


test("House Space is a dedicated read-only reader for intentionally shared content", () => {
  assert.ok(client.includes('import { mountHouseSpaceWorkspace } from "./house-space.js"'));
  assert.ok(client.includes("houseSpaceWorkspace = mountHouseSpaceWorkspace({"));
  assert.ok(client.includes("houseSpaceWorkspace?.setRoute(route, visible)"));
  assert.ok(houseSpaceSource.includes('"/house-space?limit=100"'));
  assert.ok(houseSpaceSource.includes('"/house-space/search?q="'));
  assert.ok(houseSpaceSource.includes('"/house-space/items/"'));
  assert.ok(houseSpaceSource.includes("textContent = item.content"));
  assert.ok(houseSpaceSource.includes("Private Personal Space material stays private"));
  assert.ok(houseSpaceSource.includes("function setRoute(route, shellVisible)"));
  assert.ok(!houseSpaceSource.includes("created_by_resident_id"));
  assert.ok(!houseSpaceSource.includes("git_commit"));
  assert.ok(!houseSpaceSource.includes('method: "POST"'));
  assert.ok(!houseSpaceSource.includes('method: "PATCH"'));
  assert.ok(css.includes(".house-space-reader-search"));
  assert.ok(css.includes(".house-space-reader-document"));
  assert.ok(railSource.includes('"SHARED LIBRARY"'));
  assert.ok(railSource.includes("explicitly published for the household"));
});

test("New Work is a separate resident-scoped read-only destination", () => {
  assert.ok(railSource.includes('"work": ["HOUSE WORK", "Work"'));
  assert.ok(html.includes('data-space-route="work"'));
  assert.ok(html.includes('id="houseSpaceWorkArea"'));
  assert.ok(html.includes('id="houseSpaceWorkRoot"'));
  assert.ok(html.includes('id="houseSpaceWorkContext"'));
  assert.ok(html.includes('id="houseSpaceWorkResidentList"'));
  assert.ok(client.includes('import { mountHouseWorkWorkspace } from "./work-workspace.js"'));
  assert.ok(client.includes("houseWorkWorkspace = mountHouseWorkWorkspace({"));
  assert.ok(client.includes("houseWorkWorkspace?.setRoute(route, visible, currentAccessRole)"));
  assert.ok(workWorkspaceSource.includes('"/goals?limit=100&offset=0"'));
  assert.ok(workWorkspaceSource.includes('"/tasks?limit=100&offset=0"'));
  assert.ok(workWorkspaceSource.includes('"/projects"'));
  assert.ok(workWorkspaceSource.includes("textContent"));
  assert.ok(!workWorkspaceSource.includes("innerHTML"));
  assert.ok(!workWorkspaceSource.includes("/work-runs"));
  assert.ok(!workWorkspaceSource.includes("/work-recovery"));
  assert.ok(!workWorkspaceSource.includes("/activity"));
  assert.ok(!workWorkspaceSource.includes('method: "POST"'));
  assert.ok(!workWorkspaceSource.includes('method: "PATCH"'));
  assert.ok(css.includes(".house-space-work-area"));
  assert.ok(css.includes(".house-work-resident-button"));
  assert.ok(serverSource.includes("/src/ui/work-workspace.js"));
  assert.ok(serverSource.includes("isHouseUserGrantedResident(principal.subjectId, residentId)"));
});

test("Agency work records are limited to residents explicitly granted to a human user", async t => {
  const { server, baseUrl } = await startIsolatedSpaceRailServer(t);
  const residentA = server.storage.createResident({
    id: "new-work-resident-a", name: "Work A", system_prompt: "A", state: {},
  });
  const residentB = server.storage.createResident({
    id: "new-work-resident-b", name: "Work B", system_prompt: "B", state: {},
  });
  const goal = server.storage.createGoal({ resident_id: residentA.id, title: "Plan the next milestone", rationale: "Private planning rationale" });
  const task = server.storage.createTask({
    resident_id: residentA.id, goal_id: goal.id, title: "Prepare the first step",
    next_action: "Gather the inputs", provenance: { internal_tool_note: "not for human projection" },
  });
  server.storage.createProject({ owner_resident_id: residentA.id, title: "Resident A project", shared_context: { internal_notes: "not for human projection" } });
  const user = createHouseUser(server, "new-work-user");
  server.storage.grantHouseUserResidentAccess(user.user.id, residentA.id);

  const ownerGoals = await apiRequest(baseUrl, "residents/" + residentB.id + "/goals", { key: TEST_OWNER_API_KEY });
  assert.equal(ownerGoals.status, 200);
  const grantedGoals = await apiRequest(baseUrl, "residents/" + residentA.id + "/goals?limit=100", { key: user.key });
  assert.equal(grantedGoals.status, 200);
  assert.equal(grantedGoals.body.data[0].title, goal.title);
  assert.equal(Object.hasOwn(grantedGoals.body.data[0], "rationale"), false);
  assert.equal(Object.hasOwn(grantedGoals.body.data[0], "resident_id"), false);
  const grantedTasks = await apiRequest(baseUrl, "residents/" + residentA.id + "/tasks?limit=100", { key: user.key });
  assert.equal(grantedTasks.status, 200);
  assert.equal(grantedTasks.body.data[0].title, task.title);
  assert.equal(Object.hasOwn(grantedTasks.body.data[0], "provenance"), false);
  assert.equal(Object.hasOwn(grantedTasks.body.data[0], "resident_id"), false);
  const grantedProjects = await apiRequest(baseUrl, "residents/" + residentA.id + "/projects", { key: user.key });
  assert.equal(grantedProjects.status, 200);
  assert.equal(grantedProjects.body.data[0].title, "Resident A project");
  assert.equal(Object.hasOwn(grantedProjects.body.data[0], "shared_context"), false);
  assert.equal(Object.hasOwn(grantedProjects.body.data[0], "members"), false);
  assert.equal(Object.hasOwn(grantedProjects.body.data[0], "owner_resident_id"), false);

  for (const collection of ["goals", "tasks", "projects", "activity"]) {
    const denied = await apiRequest(baseUrl, "residents/" + residentB.id + "/" + collection, { key: user.key });
    assert.equal(denied.status, 404, collection + " must hide ungranted resident records");
  }
  const deniedCreate = await apiRequest(baseUrl, "residents/" + residentA.id + "/goals", {
    method: "POST", key: user.key, body: { title: "Unauthorized goal" },
  });
  assert.equal(deniedCreate.status, 403, "human work records remain read-only even for ungranted residents");
  const deniedUpdate = await apiRequest(baseUrl, "residents/" + residentA.id + "/tasks/" + task.id, {
    method: "PATCH", key: user.key, body: { status: "completed" },
  });
  assert.equal(deniedUpdate.status, 403, "human users cannot update work records");
  assert.equal((await apiRequest(baseUrl, "residents/" + residentA.id + "/goals")).status, 401);

  server.storage.revokeHouseUserResidentAccess(user.user.id, residentA.id);
  const revoked = await apiRequest(baseUrl, "residents/" + residentA.id + "/tasks", { key: user.key });
  assert.equal(revoked.status, 404, "the grant is rechecked for each request");
});

test("Connected Common Room and Direct Messages destinations do not advertise placeholder states", () => {
  assert.ok(railSource.includes('"HOUSE-WIDE ROOM"'));
  assert.ok(railSource.includes("Start conversations, see the public member roster"));
  assert.ok(!railSource.includes("SHELL FOUNDATION"));
  assert.ok(!railSource.includes("Live room conversations and membership will be connected in the next slices"));
  assert.ok(railSource.includes('"PRIVATE SOCIAL"'));
  assert.ok(railSource.includes("Contact requests and consent controls live here"));
  assert.ok(!railSource.includes("NOT CONNECTED YET"));
  assert.ok(!railSource.includes("Private conversations will appear here when Direct Messages are connected"));
  assert.ok(client.includes("mountCommonRoomWorkspace"));
  assert.ok(client.includes("new HouseSocialWorkspace"));
});

test("Library reader accepts owner-participant arrays and ordinary paginated resident payloads", () => {
  const ownerResidents = [{ id: "reader-resident", name: "Reader" }];
  const userResidents = [{ id: "shared-resident", name: "Shared" }];
  assert.deepEqual(normalizeLibraryReaderResidents(ownerResidents), ownerResidents);
  assert.deepEqual(normalizeLibraryReaderResidents({ data: userResidents }), userResidents);
  assert.deepEqual(normalizeLibraryReaderResidents({ data: null }), []);
});

test("Library Space supports the linked human participant without exposing resident reading state", () => {
  assert.ok(client.includes('import { mountHouseLibraryWorkspace } from "./library-reader.js"'));
  assert.ok(client.includes("houseLibraryWorkspace = mountHouseLibraryWorkspace({"));
  assert.ok(client.includes("houseLibraryWorkspace?.setRoute(route, visible, currentAccessRole)"));
  assert.ok(client.includes("houseLibraryWorkspace?.setAccessRole(currentAccessRole, currentParticipantAvailable)"));
  assert.ok(client.includes("getParticipantAvailable: () => currentParticipantAvailable"));
  assert.ok(libraryReaderSource.includes('api("/residents")'));
  assert.ok(libraryReaderSource.includes('api("/participant/reading-room/residents")'));
  assert.ok(libraryReaderSource.includes("participantReaderMode"));
  assert.ok(libraryReaderSource.includes('"Library access through"'));
  assert.ok(libraryReaderSource.includes('"HUMAN READING"'));
  assert.ok(libraryReaderSource.includes('"Save my place"'));
  assert.ok(libraryReaderSource.includes('"Bookmark my place"'));
  assert.ok(libraryReaderSource.includes("your progress and bookmarks are saved to your House account"));
  assert.ok(!libraryReaderSource.includes("if (participantReaderMode) return null;"));
  assert.ok(libraryReaderSource.includes('"/reading-room?limit=100&offset=0&shelf_limit=100&shelf_offset=0"'));
  assert.ok(libraryReaderSource.includes('"/reading-room/search?q="'));
  assert.ok(libraryReaderSource.includes('"/reading-room/items/"'));
  assert.ok(libraryReaderSource.includes('base + "/progress?item_id="'));
  assert.ok(libraryReaderSource.includes('method: "PUT"'));
  assert.ok(libraryReaderSource.includes('method: "POST"'));
  assert.ok(libraryReaderSource.includes('method: "DELETE"'));
  assert.ok(libraryReaderSource.includes("LIBRARY_READER_CAPABILITY_REQUIRED"));
  assert.ok(libraryReaderSource.includes("house_library_reader"));
  assert.ok(libraryReaderSource.includes("ownerNotice()"));
  assert.ok(libraryReaderSource.includes("textContent = chunk.text ||"));
  assert.ok(!libraryReaderSource.includes("innerHTML"));
  assert.ok(!libraryReaderSource.includes('api("/library'));
  assert.ok(railSource.includes('"READING ROOM"'));
  assert.ok(css.includes(".house-library-reader"));
  assert.ok(css.includes(".house-library-reading-text"));
});

test("Direct Messages is a human-participant Social surface and leaves owner Admin separate", () => {
  const shellIndex = html.indexOf('id="houseSpaceShell"');
  const legacySocialIndex = html.indexOf('id="socialWorkspaceRoot"');
  const newSocialIndex = html.indexOf('id="houseSpaceDirectMessagesRoot"');
  assert.ok(legacySocialIndex > 0 && legacySocialIndex < shellIndex);
  assert.ok(newSocialIndex > shellIndex);
  assert.ok(html.includes('id="houseSpaceDirectMessagesArea"'));
  assert.ok(html.includes('id="houseSpaceDirectMessagesButton" type="button" data-space-route="direct-messages" aria-current="false" hidden'));
  assert.ok(client.includes("directMessagesWorkspace = new HouseSocialWorkspace"));
  assert.ok(client.includes('setAccessRole(session.data.role, session.data.participant)'));
  assert.ok(client.includes('setAccessRole(result.data?.role || "owner", result.data?.participant)'));
  assert.ok(client.includes('root: directMessagesRoot'));
  assert.ok(client.includes('title: "Direct Messages"'));
  assert.ok(client.includes('directMessagesWorkspace.hide({ clearContent: true })'));
  assert.ok(client.includes("existingDirectMessagesWorkspace.setRole(\n        currentParticipantAvailable ? \"user\" : null,\n        { includeAccountSettings: currentAccessRole === \"user\" },") );
  assert.ok(client.includes('getParticipantSocialEventWorkspace()?.handleSocialEvent(type)'));
  assert.ok(client.includes('getParticipantSocialEventWorkspace()?.handleReplayReset()'));
  assert.ok(railSource.includes("let participantAvailable = accessRole === \"user\";"));
  assert.ok(railSource.includes("directMessagesButton.hidden = !participantAvailable"));
  assert.ok(railSource.includes("function setAccessRole(role, linkedParticipantAvailable = role === \"user\")"));
  assert.ok(railSource.includes("if (!participantAvailable && route === \"direct-messages\")"));
  assert.ok(client.includes("let currentParticipantAvailable = false;"));
  assert.ok(client.includes("function setAccessRole(role, participant = null)"));
  assert.ok(client.includes("currentParticipantAvailable = currentAccessRole === \"user\" || participant?.available === true;"));
  assert.ok(client.includes("spaceRail.setAccessRole(currentAccessRole, currentParticipantAvailable)"));
  assert.ok(client.includes('currentParticipantAvailable ? "user" : null'));
  assert.ok(client.includes('const directMessagesActive = Boolean(visible && route === "direct-messages" && currentParticipantAvailable)'));
  assert.ok(client.includes("socialWorkspace?.setRole(currentAccessRole)"),
    "the separate owner oversight workspace must retain the administrator role");
  assert.ok(client.includes('includeAccountSettings: currentAccessRole === "user"'));
  assert.ok(client.includes('{ includeAccountSettings: currentAccessRole === "user" }'));
  assert.ok(socialWorkspaceSource.includes("includeAccountSettings = true"));
  assert.ok(socialWorkspaceSource.includes('this.role === "user" && this.includeAccountSettings ? this.api("users/me") : Promise.resolve(null)'),
    "the linked owner participant does not attempt to load or edit a separate managed-user account");
  assert.ok(railSource.includes('navigate("common-room", { replace: true, focus: false })'));
  assert.ok(css.includes('.house-space-shell.is-social-route .house-space-context{display:none}'));
  assert.ok(css.includes('.house-space-main-content[hidden]{display:none!important}'));
  assert.ok(socialWorkspaceSource.includes('title = null, description = null'));
  assert.ok(socialWorkspaceSource.includes('this.surfaceTitle || "House Social"'));
  assert.ok(socialWorkspaceSource.includes('hide({ clearContent = false } = {})'));
});

test("the shell has responsive layouts and a separate People drawer", () => {
  assert.match(css, /@media\s*\(max-width:\s*760px\)/);
  assert.match(css, /@media\s*\(max-width:\s*480px\)/);
  assert.match(css, /\.house-space-rail-utility\{margin-top:0;margin-left:auto\}/,
    "the horizontal phone rail resets the desktop bottom-push margin and keeps utilities at the far end");
  assert.match(css, /\.house-space-people-panel\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.house-space-people-panel>#houseSpacePeopleList\{flex:1 1 auto;min-height:0;overflow-y:auto;/,
    "the People drawer keeps its member list scrollable within the viewport");
  assert.match(css, /\.house-space-shell\[hidden\]\s*\{\s*display:\s*none\s*!important/);

  assert.match(css, /\.house-space-invites\{display:flex;flex:0 0 auto;align-items:center/);
  assert.match(css, /\.house-space-invite-room-list\{flex-direction:row;align-items:center/);
  assert.match(css, /\.house-space-admin-room-grants\{display:flex;flex:0 0 auto;align-items:center/,
    "invite-only rooms and owner grant controls stay in the horizontal phone rail");
});

test("House serves and fingerprints both Space Rail assets", async t => {
  const { baseUrl } = await startIsolatedSpaceRailServer(t);
  const pageResponse = await fetch(baseUrl + "/");
  const page = await pageResponse.text();
  assert.equal(pageResponse.status, 200);
  assert.match(page, /space-rail\.css\?v=[a-f0-9]{64}/);

  const clientResponse = await fetch(baseUrl + "/src/ui/client.js?v=space-rail-test");
  const clientSource = await clientResponse.text();
  assert.equal(clientResponse.status, 200);
  assert.match(clientSource, /from "\.\/space-rail\.js\?v=[a-f0-9]{64}"/);
  assert.match(clientSource, /from "\.\/common-room\.js\?v=[a-f0-9]{64}"/);
  assert.match(clientSource, /from "\.\/invite-only-spaces\.js\?v=[a-f0-9]{64}"/);
  assert.match(clientSource, /from "\.\/house-space\.js\?v=[a-f0-9]{64}"/);
  assert.match(clientSource, /from "\.\/library-reader\.js\?v=[a-f0-9]{64}"/);
  assert.match(clientSource, /from "\.\/work-workspace\.js\?v=[a-f0-9]{64}"/);

  const workResponse = await fetch(baseUrl + "/src/ui/work-workspace.js");
  const workModule = await workResponse.text();
  assert.equal(workResponse.status, 200);
  assert.match(workModule, /export function mountHouseWorkWorkspace/);

  const libraryResponse = await fetch(baseUrl + "/src/ui/library-reader.js");
  const libraryModule = await libraryResponse.text();
  assert.equal(libraryResponse.status, 200);
  assert.match(libraryModule, /export function mountHouseLibraryWorkspace/);

  const houseSpaceResponse = await fetch(baseUrl + "/src/ui/house-space.js");
  const houseSpaceModule = await houseSpaceResponse.text();
  assert.equal(houseSpaceResponse.status, 200);
  assert.match(houseSpaceModule, /export function mountHouseSpaceWorkspace/);

  const inviteResponse = await fetch(baseUrl + "/src/ui/invite-only-spaces.js");
  const inviteSource = await inviteResponse.text();
  assert.equal(inviteResponse.status, 200);
  assert.match(inviteSource, /export function mountInviteOnlySpaces/);

  const commonRoomResponse = await fetch(baseUrl + "/src/ui/common-room.js");
  const commonRoomModule = await commonRoomResponse.text();
  assert.equal(commonRoomResponse.status, 200);
  assert.match(commonRoomModule, /export function mountCommonRoomWorkspace/);

  const moduleResponse = await fetch(baseUrl + "/src/ui/space-rail.js");
  const moduleSource = await moduleResponse.text();
  assert.equal(moduleResponse.status, 200);
  assert.match(moduleResponse.headers.get("Content-Type"), /javascript/);
  assert.match(moduleSource, /export function mountSpaceRail/);

  const cssResponse = await fetch(baseUrl + "/src/ui/space-rail.css");
  const cssSource = await cssResponse.text();
  assert.equal(cssResponse.status, 200);
  assert.match(cssResponse.headers.get("Content-Type"), /text\/css/);
  assert.match(cssSource, /\.house-space-shell/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/space-rail\.js'\)/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/house-space\.js'\)/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/library-reader\.js'\)/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/space-rail\.css'\)/);
});

test("the linked owner participant uses the existing invite-only rooms and Common Room UI", () => {
  assert.ok(client.includes("inviteOnlySpaces?.setAccessRole(currentAccessRole, currentParticipantAvailable)"),
    "the room rail receives participant availability separately from the owner role");
  assert.ok(inviteOnlySource.includes("function isHumanParticipant()"));
  assert.ok(inviteOnlySource.includes('accessRole === "owner" && participantAvailable'));
  assert.ok(inviteOnlySource.includes("function participantScopedPath(path, init = {})"));
  assert.ok(inviteOnlySource.includes('return "/participant/rooms" + query'));
  assert.ok(inviteOnlySource.includes('pathname.replace(/^\\/rooms/, "/participant/rooms") + query'));
  assert.ok(inviteOnlySource.includes("function setAccessRole(role, linkedParticipantAvailable = role === \"user\")"));
  assert.ok(inviteOnlySource.includes("if (!isHumanParticipant() || !roomId)"));

  assert.ok(client.includes("getParticipantAvailable: () => currentParticipantAvailable"));
  assert.ok(commonRoomSource.includes("getParticipantAvailable = () => getAccessRole() === \"user\""));
  assert.ok(commonRoomSource.includes("function isHumanParticipantSession()"));
  assert.ok(commonRoomSource.includes("function participantScopedPath(path, init = {})"));
  assert.ok(commonRoomSource.includes('return "/participant/rooms" + query'));
  assert.ok(commonRoomSource.includes("currentUserId = \"house-owner\""));
  assert.ok(commonRoomSource.includes("ownerManagedCommonRoomCreation"));
  assert.ok(commonRoomSource.includes('role === "owner" && !getParticipantAvailable()'),
    "the owner-managed creation fallback is reserved for sessions without a linked participant");
  assert.ok(commonRoomSource.includes('"Invite participants"'),
    "Common Room conversation creation offers people and residents in one shared chooser");
  assert.ok(commonRoomSource.includes('const inviteableResidents = isHumanParticipantSession() ? residentMembers() : []'),
    "additional residents remain available only to a linked human participant");
  assert.ok(commonRoomSource.includes('user_ids: selectedUsers'),
    "human invitees use the participant conversation creation API");
  assert.ok(commonRoomSource.includes('body: JSON.stringify({ resident_id: inviteeResidentId })'),
    "additional residents use the existing consent-based invitation API");
  assert.ok(commonRoomSource.includes('"/conversations/" +\n        encodeURIComponent(conversation.id) + "/participants"'),
    "an open thread loads its own accepted and pending participant roster");
  assert.ok(commonRoomSource.includes("inviteConversationParticipant"),
    "the open thread exposes participant invitations after conversation creation");
  assert.ok(commonRoomSource.includes("{ user_id: inviteeId }") &&
    commonRoomSource.includes("{ resident_id: inviteeId }"),
    "existing threads can invite either a person or a resident through typed consent routes");
  assert.ok(commonRoomSource.includes('"Invite to conversation"'),
    "the active Common Room or Invite Only conversation has an explicit invitation action");
  assert.ok(commonRoomSource.includes('setAttribute("aria-label", "Invite people or residents to this conversation")'));
  assert.ok(commonRoomSource.includes("participantDetails.open = true"));
  assert.ok(commonRoomSource.includes('"Conversation participants"'),
    "the invitation panel is clearly scoped to the selected conversation");
  assert.ok(commonRoomSource.includes('"Manage space & invitations"'),
    "space owners receive a direct invitation-management entry from the room conversation");
  assert.ok(commonRoomSource.includes('room?.owner_kind === "house"'),
    "Admin-owned rooms explain why the linked human participant is not automatically a room manager");
  assert.ok(railSource.includes('route === "room" ? "People & invitations" : "People"'),
    "the invite-only People drawer is labelled to expose its invitation-management contents");
  assert.ok(railSource.includes('Open space people and invitation management'),
    "the room drawer has an accessible invitation-management name");
  assert.ok(css.includes(".house-room-thread-participants{"),
    "the active conversation participant panel has a visible management surface");
  assert.ok(commonRoomSource.includes('profile?.user?.id || null'),
    "ordinary human participants resolve their own identity so the composer excludes self-invitations");
  assert.ok(serverSource.includes("ownerParticipantRoomConversation &&") &&
    serverSource.includes("invitations$/.test(participantPath) && method === 'POST'"),
    "linked owner conversations route resident invitations through the human participant identity");
  assert.ok(commonRoomSource.includes("isCurrentUserRoomOwner() || members.some(member =>"));
  assert.ok(commonRoomSource.includes('Invite a person or resident'),
    "human room managers can invite both actor types");
  assert.ok(commonRoomSource.includes('invitee_kind: inviteeKind'));
  assert.ok(commonRoomSource.includes('data.resident_invitees'));
  assert.ok(commonRoomSource.includes('member.member_kind + "/" + encodeURIComponent(member.member_id)'),
    "room managers can remove either kind of participant through the typed membership route");

});


test("Common Room and invite-only spaces present people and residents in unified member controls", () => {
  assert.ok(commonRoomSource.includes("const visibleMembers = [...humanMembers(), ...residentMembers()]"),
    "the People drawer renders one mixed member collection");
  assert.ok(commonRoomSource.includes('"Members · " + visibleMembers.length'),
    "the roster has one member count rather than separate People and Residents sections");
  assert.ok(commonRoomSource.includes('const kindLabel = member.member_kind === "resident" ? "Resident" : "Person"'),
    "actor kind stays visible on each unified roster row");
  assert.ok(commonRoomSource.includes('el("legend", "house-room-form-label", "Invite participants")'),
    "Common Room invitations use one mixed participant chooser");
  assert.ok(commonRoomSource.includes('checkbox.dataset.inviteeKind = invitee.inviteeKind'),
    "each selected participant retains its typed invitation route");
  assert.ok(commonRoomSource.includes('invitee.kind === "resident" ? "Resident · " : "Person · "'),
    "invite-only space invitations use one selector with clear inline type labels");
  assert.ok(!commonRoomSource.includes('addGroup("People", humans)'));
  assert.ok(!commonRoomSource.includes('addGroup("Residents", residents)'));
  assert.ok(!commonRoomSource.includes('"Invite people"'));
  assert.ok(!commonRoomSource.includes('"Invite additional residents"'));
});

test("mobile context drawer closes on Escape and restores focus to its trigger", () => {
  assert.ok(railSource.includes('event.key !== "Escape" || !root.classList.contains("is-context-open")'),
    "Escape dismisses an open contextual navigation drawer");
  assert.match(railSource, /closeContext\(\);\s*contextToggle\?\.focus\(\);/,
    "dismissing the drawer resets its expanded state and returns focus to Contents");
});

test("People drawer labels its region and manages keyboard focus on open and dismissal", () => {
  assert.ok(html.includes('aria-controls="houseSpacePeoplePanel"'),
    "the People control identifies the drawer it opens");
  assert.ok(html.includes('aria-labelledby="houseSpacePeopleTitle"'));
  assert.ok(html.includes('aria-describedby="houseSpacePeopleDescription"'));
  assert.ok(html.includes('id="houseSpacePeopleTitle">People</h2>'));
  assert.ok(railSource.includes("peopleClose?.focus();"),
    "opening the drawer moves focus to its close control");
  assert.ok(railSource.includes("event.key !== \"Escape\" || !peopleOpen"),
    "Escape dismisses the drawer while it is open");
  assert.ok(railSource.includes("closePeople({ restoreFocus: true })"),
    "explicit dismissal restores focus to the People control");
  assert.ok(railSource.includes("if (peopleWasOpen || contextWasOpen) {"),
    "browser back/forward restores focus after closing either responsive drawer");
});

test("browser history dismissal moves focus out of the hidden context drawer", () => {
  assert.ok(railSource.includes('const contextWasOpen = root.classList.contains("is-context-open");'),
    "popstate records whether the contextual drawer was open");
  assert.ok(railSource.includes("if (peopleWasOpen || contextWasOpen) {"),
    "back/forward restores focus after closing either responsive drawer");
});
