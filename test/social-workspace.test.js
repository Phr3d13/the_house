import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL("../" + path, import.meta.url), "utf8");

test("built-in WebUI keeps Social Oversight inside the unified menu without replacing resident chat", async () => {
  const html = await read("index.html");
  const client = await read("src/ui/client.js");
  const social = await read("src/ui/social-workspace.js");
  assert.match(html, /id="chatWorkspacePanel"/);
  assert.match(html, /id="socialWorkspaceRoot"/);
  assert.match(html, /id="socialWorkspaceTab"/);
  assert.match(html, /id="workspaceMenuPanel"/);
  assert.match(html, /<div class="sidebar-menu-social-root" id="socialWorkspaceRoot" hidden><\/div>/);
  assert.equal(html.includes('id="socialWorkspacePanel"'), false);
  assert.match(client, /new HouseSocialWorkspace/);
  assert.ok(client.includes('function setSocialMenuOpen(open)'));
  assert.ok(social.includes('this.role === "owner" ? "Social Oversight" : "Social"'),
    'owner navigation retains the dedicated Social Oversight destination');
  assert.ok(client.includes('const open = socialWorkspaceRoot?.hidden !== false;'));
  assert.ok(client.includes('setSocialMenuOpen(open);'));
  assert.ok(client.includes('tabElement: socialWorkspaceTab'), "notification count remains on the Social menu entry");
  assert.ok(client.includes('if (!expanded) {'));
  assert.ok(client.includes('setSocialMenuOpen(false)'), "closing navigation hides Social without touching Chat & Work");
  assert.ok(client.includes('clearSidebarMenuDestination()'), "closing navigation clears any embedded admin view");
  assert.ok(client.includes('socialWorkspaceRoot?.contains(action)'), "interacting with Social keeps the unified menu open");
  assert.equal(client.includes("setWorkspaceMode("), false, "Social never swaps out the resident chat workspace");
  assert.ok(client.includes('socialWorkspaceEventTypes'), "the existing House stream subscribes to Social events");
  for (const eventType of [
    "social.contact_request.withdrawn", "social.contact_request.expired",
    "social.message_request.withdrawn", "social.message_request.expired",
    "social.contact.removed", "social.actor.blocked", "social.actor.unblocked",
    "social.direct_message.queued", "social.direct_message.delivery_status_changed",
  ]) assert.ok(client.includes('"' + eventType + '"'), "live House stream subscribes to " + eventType);
  const eventWorkspaceStart = client.indexOf("function getParticipantSocialEventWorkspace() {");
  const eventWorkspaceEnd = client.indexOf("\n}", eventWorkspaceStart);
  const eventWorkspace = client.slice(eventWorkspaceStart, eventWorkspaceEnd + 2);
  assert.ok(eventWorkspace.includes('return directMessagesWorkspace?.visible ? directMessagesWorkspace : socialWorkspace;'),
    "ordinary human sessions retain their existing Social/Direct Messages event target");
  assert.ok(eventWorkspace.includes('return currentParticipantAvailable && directMessagesWorkspace?.role === "user"\n        ? directMessagesWorkspace\n        : null;'),
    "the linked owner receives participant events only through the separately scoped human workspace");
  assert.ok(client.includes('getParticipantSocialEventWorkspace()?.handleSocialEvent(type);'),
    "Social events refresh the participant workspace without targeting owner Social Oversight");
  assert.ok(client.includes('getParticipantSocialEventWorkspace()?.handleReplayReset();'),
    "replay resets reconcile participant notifications without refreshing owner Social Oversight");
});

test("Social workspace covers inbox, consent requests, contacts, discovery, profile, blocks, and mutes", async () => {
  const [source, html] = await Promise.all([
    read("src/ui/social-workspace.js"),
    read("index.html"),
  ]);
  assert.ok(html.includes(".house-social-message-delivery"), "delivery status labels have a compact transcript style");
  assert.ok(html.includes(".house-social-delivery-summary"), "delivery summaries have a compact inbox-card style");
  for (const path of [
    "social/inbox",
    "social/notifications?limit=",
    "social/notifications/read-all",
    "social/notifications/",
    "social/requests?direction=incoming",
    "social/message-requests?direction=incoming",
    "social/contacts",
    "social/discover?q=",
    "social/profile",
    "social/preferences",
    "social/message-preferences",
    "social/blocks",
    "social/mutes",
    "social/direct/",
  ]) assert.ok(source.includes(path), "Missing Social endpoint: " + path);
  assert.match(source, /Accept/);
  assert.match(source, /Decline/);
  assert.match(source, /Withdraw/);
  assert.match(source, /Send message/);
  assert.match(source, /input\.addEventListener\("keydown", event => \{[\s\S]*?form\.requestSubmit\(send\)/);
  assert.match(source, /event\.shiftKey \|\| event\.isComposing \|\| event\.keyCode === 229/);
  assert.ok(source.includes("/messages?limit=100&offset="), "human direct history is paginated");
  assert.ok(source.includes("sender?.id === this.selfProfile?.actor_id"), "message alignment follows the authenticated sender identity");
  assert.ok(source.includes('resident turn ended as " + delivery'), "failed recipient turns are not reported as sent");
  assert.ok(source.includes("message.delivery_status"), "transcript messages render the durable recipient-turn status");
  assert.ok(source.includes("Outcome uncertain — do not resend"), "uncertain outcomes explicitly prevent blind resend");
  assert.ok(source.includes("message.delivery_updated_at"), "status timestamps survive reconnects with transcript snapshots");
  assert.ok(source.includes("house-social-message-delivery"), "delivery state has its own accessible label");
  assert.ok(source.includes("item.last_delivery_status"), "conversation cards expose the latest durable delivery result");
  assert.ok(source.includes("house-social-delivery-summary"), "inbox delivery summaries have an accessible label");
  assert.ok(source.includes('["notifications", "Notifications"]'), "human navigation includes a notification center");
  assert.ok(source.includes("handleSocialEvent(type)"), "Social events trigger canonical unread reconciliation");
  assert.ok(source.includes("handleReplayReset()"), "expired event cursors trigger canonical notification reconciliation");
  assert.ok(source.includes("Doctor appointments are identified in Social"), "Doctor appointments are visible to Social participants");
  assert.ok(source.includes("participant-only"), "Social explains Doctor-patient confidentiality boundaries");
  assert.ok(source.includes("roleGeneration !== this.roleGeneration"), "late requests cannot leak unread state across account changes");
  assert.ok(source.includes("requestGeneration !== this.notificationRequestGeneration"), "older unread responses cannot replace newer snapshots");
  assert.ok(source.includes("this.viewGeneration = 0") && source.includes("isCurrentView(generation)"),
    "late section responses cannot overwrite a newer Social view");
  assert.ok(source.includes("pendingDirectMessageSubmissions") && source.includes("id: submission.id"),
    "ambiguous direct-message retries reuse the same idempotency key");
  assert.equal(source.includes("setInterval("), false, "Social view no longer polls on a timer");
  assert.ok(source.includes('type === "social.message_request.accepted"'), "accepted message requests refresh an open inbox");
  assert.ok(source.includes('(type === "social.contact_request.accepted" || contactRelationshipEvent) && this.section === "contacts"'), "accepted contact requests refresh an open contact list");
  assert.ok(source.includes('type.startsWith("social.contact_request.")'), "withdrawn and expired contact requests refresh the request list");
  assert.ok(source.includes('type.startsWith("social.message_request.")'), "withdrawn and expired message requests refresh the request list");
  assert.ok(source.includes('type === "social.actor.blocked" || type === "social.actor.unblocked"'), "block changes refresh contacts and safety views");
  assert.ok(source.includes('type === "social.direct_message.delivery_status_changed"'), "direct-message delivery changes refresh an open inbox");
  assert.ok(source.includes('this.role !== "user") return;'), "notifications UI discards results after a role change");
});

test("Social profile stores and applies the authenticated user's local time zone", async () => {
  const source = await read("src/ui/social-workspace.js");
  const client = await read("src/ui/client.js");
  assert.ok(source.includes('this.api("users/me")'));
  assert.ok(source.includes('field("Time zone (IANA identifier)", timeZoneInput)'));
  assert.ok(source.includes('this.patch("users/me"'));
  assert.ok(source.includes('time_zone_mode: timeZoneMode'));
  assert.ok(source.includes('setHouseUiTimeZone(savedAccount.user?.time_zone'));
  assert.ok(source.includes('formatHouseUiDateTime(value)'));
  assert.ok(client.includes('async function loadUserTimeZone()'));
  assert.ok(client.includes('setHouseUiTimeZone(timeZone)'));
});

test("owner inspection history is dedicated to transcript openings", async () => {
  const source = await read("src/ui/social-workspace.js");
  const start = source.indexOf("  async ownerConversations()");
  const end = source.indexOf("  async ownerAccessLog()", start);
  const ownerView = source.slice(start, end);
  const accessLogView = source.slice(end);
  assert.ok(ownerView.includes("social/owner/resident-direct?limit=200"));
  assert.ok(ownerView.includes("/messages?limit=200"));
  assert.ok(ownerView.includes("does not mark messages read"));
  assert.equal(ownerView.includes("resident-direct/access-log"), false,
    "resident conversations do not fetch duplicate inspection history");
  assert.equal(ownerView.includes("Recent inspection history"), false,
    "resident conversations do not render a second inspection history list");
  assert.equal(ownerView.includes("house-social-owner-history"), false);
  assert.equal(ownerView.includes("this.post("), false);
  assert.equal(ownerView.includes("method: \"POST\""), false);
  assert.ok(ownerView.includes("/messages?limit=200&offset="), "owner transcripts are paginated");
  assert.ok(accessLogView.includes('social/owner/resident-direct/access-log?limit=500'),
    "the dedicated inspection history section still loads transcript inspections");
  assert.ok(accessLogView.includes("Owner inspection history"));
  assert.ok(accessLogView.includes("Audited read-only resident-to-resident transcript openings."));
  assert.ok(accessLogView.includes("No transcripts opened yet."));
  assert.ok(accessLogView.includes('this.card("Transcript opened"'));
  assert.equal(accessLogView.includes("Conversation list viewed"), false,
    "the history view never presents list/menu openings as inspections");
});

test("Social browser content uses textContent and is served and fingerprinted as a first-party asset", async () => {
  const [source, server] = await Promise.all([
    read("src/ui/social-workspace.js"),
    read("src/server.js"),
  ]);
  assert.ok(server.includes("ui/date-time.js"), "timestamp helper is fingerprinted");
  assert.ok(server.includes("/src/ui/date-time.js"), "timestamp helper is served");
  assert.ok(server.includes('from "./date-time.js?v='), "Social imports the versioned timestamp helper");
  assert.ok(source.includes('from "./date-time.js"'));
  assert.ok(source.includes("node.textContent = String(text)"));
  assert.equal(source.includes(".innerHTML"), false);
  assert.ok(server.includes("ui/social-workspace.js"));
  assert.ok(server.includes("/src/ui/social-workspace.js"));
  assert.ok(server.includes('from "./social-workspace.js?v='));
});

test("Social unread-count and event refreshes preserve menu nodes while in use", async () => {
  const source = await read("src/ui/social-workspace.js");
  assert.match(source, /this\.navButtons = new Map\(\)/);
  assert.match(source, /renderNav\(\) \{[\s\S]*?this\.nav\.insertBefore\(item, current\)/);
  assert.doesNotMatch(source, /renderNav\(\) \{\s*this\.nav\.replaceChildren\(\)/);
  assert.match(source, /queueBackgroundRefresh\(\)/);
  assert.match(source, /surfaceIsInUse\(surface = this\.content\)/);
  assert.match(source, /this\.queueBackgroundRefresh\(\)/);
  const eventStart = source.indexOf("  handleSocialEvent(type) {");
  const replayStart = source.indexOf("  handleReplayReset() {", eventStart);
  const eventHandler = source.slice(eventStart, replayStart);
  assert.match(eventHandler, /this\.queueBackgroundRefresh\(\)/);
  assert.doesNotMatch(eventHandler, /void this\.open\(this\.section\)/);
  assert.ok(source.includes('surface.matches("[data-house-hover-lock]:hover")'));
  assert.ok(source.includes('surface.querySelector("[data-house-hover-lock]:hover")'));
  assert.ok(source.includes('active.matches('));
  assert.ok(source.includes("[contenteditable='true']"));
  assert.equal(source.includes('surface.matches(":hover") || surface.querySelector(":hover")'), false);
});

test("the linked owner participant edits a Social profile without a separate managed-user account", async () => {
  const source = await read("src/ui/social-workspace.js");
  const client = await read("src/ui/client.js");
  assert.ok(source.includes("includeAccountSettings = true"));
  assert.ok(source.includes('this.role === "user" && this.includeAccountSettings ? this.api("users/me") : Promise.resolve(null)'));
  assert.ok(source.includes("...(account ? [field(\"Time zone (IANA identifier)\""));
  assert.ok(client.includes('includeAccountSettings: currentAccessRole === "user"'));
  assert.ok(client.includes('{ includeAccountSettings: currentAccessRole === "user" }'));
  assert.match(client, /existingDirectMessagesWorkspace\.setRole\(\s*currentParticipantAvailable \? "user" : null,\s*\{ includeAccountSettings: currentAccessRole === "user" \},?\s*\)/);
});
