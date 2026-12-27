import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  SERVER_ADMIN_DESTINATIONS,
  SERVER_NAVIGATION_CATEGORIES,
  SERVER_OWNER_ONLY_ELEMENT_IDS,
} from '../src/ui/navigation-model.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = await readFile(path.join(root, 'index.html'), 'utf8');
const designSystemCss = await readFile(path.join(root, 'src/ui/design-system.css'), 'utf8');
const client = await readFile(path.join(root, 'src/ui/client.js'), 'utf8');
const server = await readFile(path.join(root, 'src/server.js'), 'utf8');
const storage = await readFile(path.join(root, 'src/storage/index.js'), 'utf8');




test('composer places Attach, expanding input, Send, and stacked Interject/Stop in one row', () => {
  const rowStart = html.indexOf('<div class="composer-input-row">');
  assert.ok(rowStart >= 0, 'composer input row exists');
  const attach = html.indexOf('id="attachImageBtn"', rowStart);
  const input = html.indexOf('id="messageInput"', rowStart);
  const send = html.indexOf('id="sendBtn"', rowStart);
  const stack = html.indexOf('class="composer-side-actions"', rowStart);
  const interject = html.indexOf('id="interjectBtn"', stack);
  const stop = html.indexOf('id="stopBtn"', stack);
  assert.ok(attach < input && input < send && send < stack && stack < interject && interject < stop,
    'composer order is Attach, message, Send, Interject, Stop');
  assert.match(designSystemCss, /\.composer-side-actions\s*\{[\s\S]*?grid-template-rows:\s*repeat\(2/);
  assert.match(designSystemCss, /\.composer-side-actions\s*\{[\s\S]*?height:\s*48px/);
  assert.match(designSystemCss, /\.composer-input-row \.message-input\s*\{[\s\S]*?max-height:\s*min\(240px,\s*38vh\)/);
  assert.match(client, /const resizeComposer = \(\) =>/);
  assert.match(client, /messageInput\.style\.overflowY = messageInput\.scrollHeight > maxHeight \? "auto" : "hidden"/);
  assert.match(client, /interjectBtn\?\.addEventListener\("click", interjectActiveWorkRun\)/);
});

test('inference metrics and Details share the conversation thread toolbar', () => {
  assert.match(client, /conversationToolbar\.append\([\s\S]*?conversationInvitationsButton, inferenceUsagePanel\)/);
  assert.match(client, /inferenceUsagePanel\.hidden = false/);
  assert.match(client, /inferenceUsageDetails\.hidden = !expanded/);
  assert.match(html, /\.house-conversation-toolbar \.inference-usage\s*\{[\s\S]*?flex: 1 1 320px/);
  assert.match(html, /\.house-conversation-toolbar \.inference-usage-summary > span\s*\{[\s\S]*?text-overflow: ellipsis/);
  assert.match(html, /\.house-conversation-toolbar \.inference-usage-details\s*\{[\s\S]*?padding: 8px 0 2px/);
});

test('server navigation uses a bottom-anchored administration button and unified category/destination tabs', () => {
  const sidebarStart = html.indexOf('<aside class="sidebar">');
  const sidebarEnd = html.indexOf('</aside>', sidebarStart);
  const sidebar = html.slice(sidebarStart, sidebarEnd);
  const railStart = html.indexOf('<nav class="house-admin-rail" id="houseAdminRail"');
  const railEnd = html.indexOf('</nav>', railStart);
  const rail = html.slice(railStart, railEnd);
  assert.ok(railStart > 0 && railEnd > railStart, 'the persistent administration rail precedes the resident sidebar');
  assert.ok(rail.includes('class="house-admin-rail-spacer"'));
  assert.ok(rail.indexOf('class="house-admin-rail-spacer"') < rail.indexOf('id="houseAdminMenuButton"'),
    'the Administration button is pushed to the bottom of the vertical rail');
  assert.ok(rail.includes('id="houseAdminMenuButton"'));
  assert.ok(rail.includes('aria-label="Open administration menu"'));
  assert.ok(rail.includes('aria-controls="sidebarMenu"'));
  assert.ok(!rail.includes('data-house-admin-category'), 'admin categories are no longer separate rail buttons');
  assert.ok(!sidebar.includes('sidebarMenuToggle'), 'the resident sidebar does not own the administration menu trigger');
  assert.ok(!sidebar.includes('class="sidebar-menu"') && !sidebar.includes('id="sidebarMenu"'),
    'the navigation overlay must not occupy space inside the resident sidebar');

  const overlayStart = html.indexOf('<div class="sidebar-menu" id="sidebarMenu"');
  const mainStart = html.indexOf('<main class="main"', overlayStart);
  const overlay = html.slice(overlayStart, mainStart);
  assert.ok(overlayStart > sidebarEnd && mainStart > overlayStart,
    'the navigation overlay is a top-level app sibling above the main workspace');
  assert.ok(overlay.includes('role="dialog"') && overlay.includes('aria-modal="true"'));
  assert.ok(overlay.includes('class="sidebar-menu-panel"'));
  assert.ok(overlay.includes('role="tablist" aria-label="Navigation categories"'));
  for (const category of ['house', 'operations', 'people-memory']) {
    assert.ok(overlay.includes('data-sidebar-menu-view-host="' + category + '"'),
      category + ' hosts its destination view inside the unified menu');
  }
  assert.ok(overlay.includes('<div class="sidebar-menu-social-root" id="socialWorkspaceRoot" hidden></div>'),
    'Social content is mounted inside the unified Workspace menu panel');
  assert.ok(!html.includes('id="socialWorkspacePanel"'),
    'Social is no longer a separate panel that replaces resident chat');
  for (const category of ['workspace', 'house', 'operations', 'people-memory']) {
    assert.ok(overlay.includes('data-sidebar-menu-category="' + category + '"'), category + ' category tab exists');
    assert.ok(overlay.includes('data-sidebar-menu-panel="' + category + '"'), category + ' destination panel exists');
  }
  assert.ok(overlay.includes('Workspace') && overlay.includes('House') &&
    overlay.includes('Operations') && overlay.includes('People &amp; Memory'));

  for (const id of [
    'socialWorkspaceTab',
    'houseSettingsBtn', 'modelManagerBtn', 'modelSpaceBtn', 'directoryAccessManagerBtn',
    'terminalConfiguratorBtn', 'toolProposalsBtn',
    'manageUsersBtn', 'residentManagerBtn', 'memoryPalaceBtn',
  ]) {
    assert.ok(overlay.includes('id="' + id + '"'), id + ' destination exists');
  }
  assert.ok(!overlay.includes('id="toolApprovalsBtn"'),
    'Tool Approvals is no longer an Operations destination');
  const toolApprovalsModalStart = html.indexOf('<div class="modal hidden" id="toolApprovalsModal"');
  const mainEnd = html.indexOf('</main>', html.indexOf('<main class="main" id="mainContent"'));
  assert.ok(toolApprovalsModalStart > mainEnd,
    'Tool Approvals is mounted as a standalone popup outside the administration menu');
  const toolApprovalsModalOpening = html.slice(toolApprovalsModalStart, html.indexOf('>', toolApprovalsModalStart) + 1);
  assert.ok(toolApprovalsModalOpening.includes('role="dialog"') &&
    toolApprovalsModalOpening.includes('aria-modal="true"') &&
    toolApprovalsModalOpening.includes('aria-labelledby="toolApprovalsTitle"'));
  assert.ok(client.includes('function openToolApprovals()'));
  assert.ok(client.includes('openToolApprovals();'));
  assert.ok(client.includes('const toolApprovalDialogFocus = createDialogFocusManager(toolApprovalsModal'));

  assert.ok(!overlay.includes('id="chatWorkspaceTab"'));
  assert.doesNotMatch(overlay, /Chat &amp; Work/,
    'Chat & Work is the base workspace and is not repeated as a menu entry');
  assert.ok(html.includes('.sidebar-menu-category-tabs'));
  assert.ok(html.includes('.sidebar-menu-category-tab[aria-selected="true"]'));
  assert.ok(html.includes('.sidebar-menu-subtabs'));
  assert.ok(html.includes('.sidebar-menu-category-panel[hidden]'));
  assert.ok(html.includes('@media (max-width: 600px)'));
  assert.ok(html.includes('grid-template-columns: repeat(2, minmax(0, 1fr));'));
  assert.match(html, /\.sidebar-menu\[hidden\]\s*\{\s*display:\s*none !important;/);

  assert.ok(sidebar.includes('id="residentList"'),
    'the resident list stays in the sidebar underneath the overlay');
  assert.ok(!html.includes('<nav class="house-workspace-tabs"'),
    'separate top-level workspace tabs remain removed');

  assert.ok(client.includes('const houseAdminMenuButton = document.getElementById("houseAdminMenuButton")'));
  assert.ok(client.includes('houseAdminMenuButton?.addEventListener("click", () => {'));
  assert.ok(client.includes('setSidebarMenuOpen(opening, { restoreFocus: !opening })'));
  assert.ok(client.includes('houseAdminMenuButton.setAttribute("aria-expanded"'));
  assert.ok(!client.includes('houseAdminRailButtons'), 'the controller no longer binds rail buttons to admin categories');
  assert.ok(!client.includes('sidebarMenuToggle'), 'the controller no longer depends on the removed legacy toggle');
  assert.ok(client.includes('sidebarMenu.hidden = !expanded'));
  assert.ok(client.includes('sidebarMenu.setAttribute("aria-hidden", String(!expanded))'));
  assert.ok(client.includes('from "./dialog-focus.js"'));
  assert.match(client, /createDialogFocusManager\(sidebarMenu,\s*\{\s*onEscape:/);
  assert.ok(client.includes("sidebarMenuFocusManager.activate();"));
  assert.ok(client.includes("sidebarMenuFocusManager.deactivate("));
  assert.ok(client.includes('onEscape: () => closeSidebarMenu({ restoreFocus: true })'),
    "Escape closes the navigation dialog and restores focus to its opener");
  assert.ok(client.includes('function setSidebarMenuCategory(category)'));
  assert.ok(client.includes('function activateSidebarMenuCategory(tab)'));
  assert.ok(client.includes('function setSocialMenuOpen(open)'));
  assert.ok(client.includes('function mountSidebarMenuDestinations()'));
  assert.ok(client.includes('function activateSidebarMenuDestination(buttonId, { openMenu = false } = {})'));
  assert.ok(client.includes('modal.setAttribute("role", "region")'));
  assert.ok(client.includes('host.append(modal)'));
  assert.ok(client.includes('data-sidebar-menu-entry'));
  assert.ok(html.includes('.sidebar-menu-view-host .modal .modal-content'));
  assert.ok(client.includes('const sidebarMenuDestinationConfig = SERVER_ADMIN_DESTINATIONS;'),
    'the controller consumes the canonical navigation destination manifest');
  for (const destination of SERVER_ADMIN_DESTINATIONS) {
    assert.ok(overlay.includes('id="' + destination.buttonId + '"'),
      destination.buttonId + ' remains in its declared navigation category');
    assert.ok(html.includes('id="' + destination.modalId + '"'),
      destination.modalId + ' exists as a mountable view');
    assert.ok(SERVER_NAVIGATION_CATEGORIES.some(category => category.id === destination.category),
      destination.id + ' belongs to a declared navigation category');
  }
  assert.ok(client.includes('function mountSidebarMenuDestinations()'));
  assert.ok(client.includes('host.append(modal)'),
    'destination views are moved into their category hosts when the navigation mounts');
  assert.ok(client.includes('if (action.id === "socialWorkspaceTab") {'));
  assert.ok(client.includes('if (socialWorkspaceRoot?.contains(action)) return;'));
  assert.ok(!client.includes('setWorkspaceMode('), 'Social does not replace Chat & Work');
  assert.ok(client.includes('if (action.hasAttribute("data-sidebar-menu-category")) return;'));
  assert.ok(client.includes('button[data-sidebar-menu-entry]'));
  assert.ok(client.includes('activateSidebarMenuDestination(action.dataset.sidebarMenuEntry)'));
  assert.ok(client.includes('action.closest(".sidebar-menu-view-host")'));
  assert.ok(client.includes('closeSidebarMenu({ restoreFocus: true })'));

  assert.ok(client.includes('for (const entry of SERVER_NAVIGATION_CATEGORIES)'),
    'category visibility is derived from navigation metadata');
  assert.ok(client.includes('for (const id of SERVER_OWNER_ONLY_ELEMENT_IDS)'),
    'owner-only oversight visibility is derived from the canonical manifest');
  for (const category of SERVER_NAVIGATION_CATEGORIES) {
    assert.ok(overlay.includes('id="' + category.tabId + '"'), category.tabId + ' category tab exists');
    assert.ok(overlay.includes('id="' + category.panelId + '"'), category.panelId + ' category panel exists');
    assert.ok(category.access === 'any' || category.access === 'owner',
      category.id + ' declares an explicit supported access class');
  }
  for (const id of ['houseAdminRail', 'socialWorkspaceTab', 'workspaceMenuCategoryTab']) {
    assert.ok(!SERVER_OWNER_ONLY_ELEMENT_IDS.includes(id),
      id + ' remains available as appropriate to authenticated workspace navigation');
  }
  for (const destination of SERVER_ADMIN_DESTINATIONS) {
    assert.ok(SERVER_OWNER_ONLY_ELEMENT_IDS.includes(destination.buttonId),
      destination.buttonId + ' remains owner-only');
  }
  assert.ok(client.includes('if (houseAdminRail) houseAdminRail.hidden = false'),
    'the Administration menu opener remains available to authenticated users');
  assert.ok(client.includes('if (tab) tab.hidden = !available'),
    'category-tab visibility follows each category access class');
  assert.ok(client.includes('sidebarMenu?.addEventListener("click"'));
});

test('server UI exposes owner-only account management with one-time key reveal', () => {
  assert.match(html, /id="manageUsersBtn"/);
  assert.match(html, /id="manageUsersModal"/);
  assert.match(html, /id="createHouseUserForm"/);
  assert.match(html, /id="houseUserKeyReveal"/);
  assert.match(client, /function openHouseUserManagement\(\)/);
  assert.match(client, /revealHouseUserKey\(result\.data\.key\.api_key/);
  assert.match(client, /API_BASE_URL \+ "\/users\/".*\/resident-access/);
  assert.match(client, /\/api-keys/);
  assert.match(client, /if \(currentAccessRole !== "owner"\) return;/);
});

test('owner and user key exchanges establish mutually exclusive sessions', () => {
  assert.match(server, /requestPath === '\/api\/auth\/user\/login'/);
  assert.match(server, /house_user_session=.*Max-Age=0/);
  assert.match(server, /house_owner_session=.*Max-Age=0/);
  assert.match(server, /this\.userSessions\.revoke\(previousUserToken\)/);
  assert.match(server, /this\.ownerSessions\.revoke\(previousOwnerToken\)/);
});

test('granted user sessions can review pending resident palettes without seeing full proposal history', () => {
  const allowListStart = server.indexOf('const allowed =');
  const allowListEnd = server.indexOf('if (!allowed)', allowListStart);
  const allowList = server.slice(allowListStart, allowListEnd);
  assert.ok(allowList.includes('visual-identity$'));
  assert.ok(allowList.includes('decision$'));
  assert.ok(allowList.replaceAll(String.fromCharCode(92), "").includes("visual-identity/proposals/"));
  assert.ok(allowList.includes("req.method === 'GET'"));
  assert.ok(allowList.includes("req.method === 'POST'"));
  const identityRouteStart = server.indexOf('// Resident-authored visual identity is House-owned.');
  const identityRouteEnd = server.indexOf('// Owner-readable resident lifecycle state', identityRouteStart);
  const identityRoute = server.slice(identityRouteStart, identityRouteEnd);
  assert.ok(identityRoute.includes("principal?.kind === 'user'"));
  assert.ok(identityRoute.includes('isHouseUserGrantedResident(principal.subjectId, residentId)'));
  assert.ok(identityRoute.includes("filter(item => item.status === 'pending')"));
  assert.ok(identityRoute.includes('this.api.reviewResidentVisualPalette(residentId, proposalMatch[2], body || {}, principal)'));
  const loaderStart = client.indexOf('async function loadResidentPaletteProposals(');
  const loaderEnd = client.indexOf('function renderResidentPaletteReview(', loaderStart);
  const loader = client.slice(loaderStart, loaderEnd);
  assert.ok(loader.includes('if (!residentId) return;'));
  assert.ok(loader.includes('applyResidentPalette(result.data?.active_palette || null)'));
  assert.ok(loader.includes('(result.data?.proposals || []).filter(proposal => proposal.status === "pending")'));
  assert.ok(!loader.includes('currentAccessRole === "user" ? []'));
});
test('human user API surface excludes resident administration and House settings', () => {
  const allowList = server.match(/const allowed =([\s\S]*?)if \(!allowed\)/)?.[1] || '';
  assert.match(allowList, /users\/me/);
  assert.match(allowList, /conversations/);
  assert.doesNotMatch(allowList, /settings|resident-access|api-keys|tool-approvals|memory/);
  assert.match(server, /principal\?\.kind === 'user'\)[\s\S]{0,180}listResidentsForHouseUser/);
});

test('human account timezone remains separate from House settings and uses the authenticated profile', () => {
  assert.match(client, /async function loadUserTimeZone\(\)/);
  assert.match(client, /apiFetch\(\`\$\{API_BASE_URL\}\/users\/me/);
  assert.match(client, /time_zone_mode: "auto"/);
  assert.match(client, /setHouseUiTimeZone\(currentAccessRole === "user" \? getBrowserTimeZone\(\) : null\)/);
  assert.match(client, /formatHouseUiDateTime\(/);
  assert.match(server, /if \(path === 'users\/me' && principal\?\.kind === 'user'\)/);
});

test('group conversation storage persists accepted resident members and pending human invitees', () => {
  assert.match(storage, /':status': userId === created_by_user_id \? 'accepted' : 'pending'/);
  assert.match(storage, /':status': 'accepted', ':invited_by': created_by_user_id/);
  assert.match(storage, /acceptConversationInvitation\(conversationId, userId\)/);
  assert.match(storage, /isHouseUserAuthorizedForConversation\(userId, conversationId\)/);
});

test('server chat UI supports thread switching, group creation, invitations, and resident targeting', () => {
  assert.match(client, /houseConversationThreadSelect/);
  assert.match(client, /async function createConversationThread\(\)/);
  assert.match(client, /async function openNewGroupConversation\(\)/);
  assert.match(client, /async function openConversationInvitations\(\)/);
  assert.match(client, /target_resident_id: targetResidentId/);
  assert.match(client, /conversations\.find\(item => item\.id === activeConversationId\)/);
  assert.match(client, /conversation\.unread_count/);
});

test('owner and user can add participants from the server chat UI', () => {
  assert.ok(client.includes('addConversationParticipantButton.hidden = !["owner", "user"].includes(currentAccessRole);'));
  assert.ok(client.includes('addConversationParticipantButton.disabled = !hasInviteableResident;'));
  assert.ok(client.includes('if (!["owner", "user"].includes(currentAccessRole) || !activeConversationId) return;'));
});

test('linked owner participant can open the group conversation invitation inbox', () => {
  assert.ok(client.includes('conversationInvitationsButton.hidden = !currentParticipantAvailable;'),
    'the invitation inbox is available to the linked human owner when that identity is active');
  assert.ok(client.includes('async function openConversationInvitations() {\\n    if (!currentParticipantAvailable) return;'),
    'the handler requires a human participant identity, not a separately authenticated user account');
  assert.ok(server.includes("participantPath === 'conversations/invitations' && method === 'GET'"),
    'the server routes owner invitation discovery through the linked participant principal');
});

test('user conversation sync does not call owner-only runtime recovery APIs', () => {
  assert.match(client, /if \(currentAccessRole !== "user"\) await syncRuntimeRecovery\(residentId\)/);
  assert.match(client, /function startToolApprovalWatch\(\) \{\s*if \(currentAccessRole === "user"\) return;\s*startHostResourceStatusWatch\(\);/);
});

test('human prompts show House-owned elapsed timing that freezes when the turn ends', () => {
  assert.ok(client.includes('const turnTimingsByUserMessage = new Map()'));
  assert.ok(client.includes('function applyHouseTurnTiming(timing)'));
  assert.ok(client.includes('function updateTurnElapsedDisplay(userMessageId)'));
  assert.ok(client.includes('function pinHouseTurnElapsed(timing)'));
  assert.ok(client.includes('state.turn_timings || []'));
  assert.ok(client.includes('turn_timings'));
  assert.ok(client.includes('message-turn-duration'));
  assert.ok(client.includes('House-recorded turn duration'));
  assert.ok(!client.includes('registerPromptElapsedTicker('), 'the browser must not own a prompt timer');
  assert.ok(!client.includes('updatePromptElapsedTicker('), 'the browser must not run a local elapsed interval');
});

test('live chat updates preserve DOM nodes and skip unchanged snapshot work', () => {
  const renderStart = client.indexOf('function renderLiveStreamNow(stream)');
  const renderEnd = client.indexOf('function renderActiveStreamsForResident', renderStart);
  const liveRenderer = client.slice(renderStart, renderEnd);
  assert.ok(liveRenderer.includes('const renderMode = stream.active ? "plain" : "markdown"'));
  assert.ok(liveRenderer.includes('textNode.data = item.text'));
  assert.ok(liveRenderer.includes('if (elapsedLabel.textContent !== elapsedText) elapsedLabel.textContent = elapsedText;'));
  assert.ok(liveRenderer.includes('if (detail.textContent !== detailText) detail.textContent = detailText;'));
  assert.ok(liveRenderer.includes('if (message.title !== messageTitle) message.title = messageTitle;'));
  assert.ok(liveRenderer.includes('renderMarkdown(content, item.text)'));
  assert.ok(html.includes('.live-stream-message[data-render-mode="plain"] .message-content { white-space: pre-wrap; }'));
  assert.ok(client.includes('if (changedOnly && !stream.snapshotRenderPending) continue;'));
  assert.ok(client.includes('renderActiveStreamsForResident(residentId, { changedOnly: true })'));
  assert.ok(liveRenderer.includes('const alreadyInOrder = stream.elements.every(element => {'));
  assert.ok(liveRenderer.includes('if (!alreadyInOrder) {'),
    'stream nodes should only be repositioned when their turn order is actually wrong');
  assert.ok(liveRenderer.includes('renderToolUseGroupElement(message, item.calls, residentName)'),
    'live tool notices should update through the persistent grouped tool renderer');
  assert.ok(client.includes('threadSignature !== conversationThreadOptionsSignature'));
  assert.ok(client.includes('targetSignature !== conversationTargetOptionsSignature'));
});
test('admin interject queues guidance behind an ordinary active conversation turn', () => {
  const start = client.indexOf('async function interjectActiveWorkRun()');
  const end = client.indexOf('async function sendMessage()', start);
  const handler = client.slice(start, end);
  assert.ok(handler.includes('const precedingTurnId = activeTurnId || activeConversationStream?.turnId || null;'));
  assert.ok(handler.includes('if (!conversationId || !precedingTurnId) {'));
  assert.ok(handler.includes('/conversations/${encodeURIComponent(conversationId)}/messages'));
  assert.ok(handler.includes('idempotency_key: messageId'));
  assert.ok(handler.includes('source: "owner_interjection"'));
  assert.ok(handler.includes('pendingConversationInterjections.add(messageId)'));
  assert.ok(client.includes('pendingConversationInterjections.delete(startedMessageId)'));
  assert.ok(client.includes('Owner · Interjection'));
  assert.ok(!handler.includes('/cancel'), 'normal interjections must queue rather than cancel the active turn');
});

test('resident palette reconciliation does not rewrite unchanged CSS variables', () => {
  const start = client.indexOf('function applyResidentPalette(palette)');
  const end = client.indexOf('\n}', start) + 2;
  const applyPalette = client.slice(start, end);
  assert.ok(applyPalette.includes('root.style.getPropertyValue(variable).trim().toLowerCase() !== value.toLowerCase()'));
  assert.ok(applyPalette.includes('else if (root.style.getPropertyValue(variable))'));
});
test('uncertain stop ends the active chat turn and opens provider recovery', () => {
  const controlsStart = client.indexOf('function updateTurnControls()');
  const controlsEnd = client.indexOf('async function syncRuntimeRecovery', controlsStart);
  const controls = client.slice(controlsStart, controlsEnd);
  assert.ok(controls.includes('"Review required"'));
  assert.ok(controls.includes('openStoppedTurnRecovery'));
  assert.ok(!controls.includes('"Stop requested"'));
  const cancelStart = client.indexOf('async function cancelActiveTurn()');
  const cancelEnd = client.indexOf('\n/**\n * Create a new resident', cancelStart);
  const cancel = client.slice(cancelStart, cancelEnd);
  assert.ok(cancel.includes('await openStoppedTurnRecovery()'));
  assert.ok(cancel.includes('House stopped the local response.'));
  assert.ok(cancel.includes('residentWorkRecoveryOpen.add(selectedResidentId)'));
  const recoveryStart = client.indexOf('async function openStoppedTurnRecovery()');
  const recoveryEnd = client.indexOf('async function syncRuntimeRecovery', recoveryStart);
  const recovery = client.slice(recoveryStart, recoveryEnd);
  assert.ok(recovery.includes('controlResidentLifecycle(residentId, "pause")'));
  assert.ok(recovery.includes('refreshResidentWorkRecovery(residentId)'));
  const sendStart = client.indexOf('async function sendMessage()');
  const sendEnd = client.indexOf('async function cancelActiveTurn()', sendStart);
  const send = client.slice(sendStart, sendEnd);
  assert.ok(send.includes('result.code === "PROVIDER_OUTCOME_UNCERTAIN"'));
  assert.ok(send.includes('optimisticElement?.remove()'));
});

test('optimistic message bubbles hydrate persisted image attachments', () => {
  const renderStart = client.indexOf('function renderMessage(message)');
  const renderEnd = client.indexOf('function renderConversationMessages', renderStart);
  const renderer = client.slice(renderStart, renderEnd);
  assert.ok(renderer.includes('renderMessageAttachments(existing, message)'),
    'a canonical message must hydrate an already-rendered optimistic bubble');
  assert.ok(renderer.includes('renderMessageAttachments(messageDiv, message)'));
  const helperStart = client.indexOf('function renderMessageAttachments(messageDiv, message)');
  const helperEnd = client.indexOf('\n}', helperStart) + 2;
  const helper = client.slice(helperStart, helperEnd);
  assert.ok(helper.includes('message.attachments'));
  assert.ok(helper.includes('image.dataset.attachmentId = attachment.id'));
  assert.ok(helper.includes('renderedIds.has(attachment.id)'), 'repeated snapshots must not duplicate images');
  assert.ok(helper.includes('loadConversationAttachmentImage(image, attachmentUrl)'));
  assert.ok(html.includes('.message-attachments {'));
  assert.ok(html.includes('.message-attachment-image {'));
});

test('uncertain turn events clear the Stop control and open recovery', () => {
  const start = client.indexOf('source.addEventListener("turn.uncertain"');
  const end = client.indexOf('for (const type of ["turn.completed", "turn.failed", "turn.cancelled"])', start);
  const handler = client.slice(start, end);
  assert.ok(handler.includes("activeTurnId = null;"));
  assert.ok(handler.includes("activeTurnOutcomeUncertain = false;"));
  assert.ok(handler.includes("setResidentThinking(false);"));
  assert.ok(handler.includes('status: "interrupted"'));

  assert.ok(handler.includes("residentWorkRecoveryOpen.add(payload.resident_id)"));
  assert.ok(!handler.includes("activeTurnOutcomeUncertain = true;"),
    "provider uncertainty belongs in recovery state, not the active-turn control");
});

test('progress events preserve the runtime phase and canonical turn state', () => {
  const start = client.indexOf('source.addEventListener("turn.progress"');
  const end = client.indexOf('source.addEventListener("tool.call.status"', start);
  const handler = client.slice(start, end);
  assert.ok(handler.includes("payload.data?.turn_status || payload.data?.status || \"running\""));
  assert.ok(handler.includes("const status = payload.data?.status;"),
    "the live label must use the actual progress phase");
  assert.ok(handler.includes("resident_model_handoff: `${residentName} is consulting a specialist…`"));
  assert.ok(handler.includes("resident_model_returned: `Specialist work complete · ${residentName} is continuing…`"));
});



test('owner resident cards expose a wake action for current and legacy resident-chosen rest', () => {
  const start = client.indexOf('function appendResidentLifecycleControls(');
  const end = client.indexOf('async function refreshResidentWorkRecovery', start);
  const controls = client.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(controls, /state\?\.mode === "asleep"/);
  assert.match(controls, /state\?\.rest_kind === "resident_choice" \|\| state\?\.reason === "resident_rest"/);
  assert.match(controls, /addButton\("wake", "Wake"/);
  assert.match(controls, /Explicitly wake the resident and end their open-ended rest choice/);
});


test('server resident cards show lifecycle, autonomy, and pause state to human users without owner controls', () => {
  const start = client.indexOf('function updateResidentListItemNow(resident)');
  const end = client.indexOf('function updateResidentListItem(resident)', start);
  const renderer = client.slice(start, end);
  const createStart = client.indexOf('function createResidentListItem(resident)');
  const createEnd = client.indexOf('function updateResidentWorkRunButtonState', createStart);
  const creator = client.slice(createStart, createEnd);
  assert.ok(start >= 0 && end > start);
  assert.match(renderer, /resident\.public_status\?\.status/);
  assert.match(renderer, /resident\.public_status\?\.paused === true/);
  assert.match(renderer, /resident\.public_status\?\.autonomy_enabled/);
  assert.match(renderer, /entry\.pause\.textContent = userPaused \? "Paused" : ""/);
  assert.match(renderer, /entry\.autonomy\.textContent = "Autonomy: " \+ \(autonomyEnabled \? "Enabled" : "Disabled"\)/);
  assert.match(creator, /item\.append\(name, status, pause, autonomy,/);
  assert.match(renderer, /if \(currentAccessRole !== "user"\)/);
  assert.match(renderer, /entry\.lifecycleControls\.replaceChildren\(\)/);
});

test('server UI prompts for a key before loading residents when startup has no valid session', () => {
  const initStart = client.indexOf('async function init()');
  const residentLoad = client.indexOf('await fetchResidents();', initStart);
  assert.ok(initStart >= 0 && residentLoad > initStart, 'startup authentication precedes resident loading');
  const bootstrap = client.slice(initStart, residentLoad);
  assert.match(bootstrap, /if \(session\?\.data\?\.authenticated\)[\s\S]*setAccessRole\(session\.data\.role,\s*session\.data\.participant\)[\s\S]*\}\s*else\s*\{[\s\S]*await requestOwnerLogin\(\);[\s\S]*ownerLoginInProgress = null;/);
  assert.match(server, /requestPath === '\/api\/auth\/session'[\s\S]*authenticated: false, role: null/);
});
