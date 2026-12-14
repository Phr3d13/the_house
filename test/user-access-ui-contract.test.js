import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = await readFile(path.join(root, 'index.html'), 'utf8');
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
  assert.match(html, /\.composer-side-actions\s*\{[\s\S]*?grid-template-rows:\s*repeat\(2/);
  assert.match(html, /\.composer-side-actions\s*\{[\s\S]*?height:\s*48px/);
  assert.match(html, /\.composer-input-row \.message-input\s*\{[\s\S]*?max-height:\s*min\(240px,\s*38vh\)/);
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

test('server sidebar keeps management actions behind a collapsed accessible menu', () => {
  const sidebar = html.slice(html.indexOf('<aside class="sidebar">'), html.indexOf('</aside>', html.indexOf('<aside class="sidebar">')));
  assert.match(sidebar, /id="sidebarMenuToggle"[^>]*aria-expanded="false"[^>]*aria-controls="sidebarMenu"[^>]*hidden/);
  assert.match(sidebar, /<nav class="sidebar-menu" id="sidebarMenu"[^>]*hidden>/);
  for (const id of ['houseSettingsBtn', 'terminalConfiguratorBtn', 'toolProposalsBtn', 'manageUsersBtn',
    'toolApprovalsBtn', 'editResidentBtn', 'memoryPalaceBtn']) {
    assert.match(sidebar, new RegExp('id="' + id + '"'));
    assert.ok(sidebar.indexOf('id="' + id + '"') > sidebar.indexOf('id="sidebarMenu"'),
      id + ' should be inside the collapsed menu');
  }
  assert.ok(sidebar.indexOf('id="residentList"') > sidebar.indexOf('id="sidebarMenu"'),
    'Residents should follow the collapsible menu and rise when it is hidden');
  assert.match(html, /\.sidebar-menu\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(client, /const sidebarMenuToggle = document\.getElementById\("sidebarMenuToggle"\)/);
  assert.match(client, /sidebarMenuToggle\?\.addEventListener\("click"/);
  assert.match(client, /sidebarMenu\.hidden = expanded/);
  assert.match(client, /"sidebarMenuToggle", "houseSettingsBtn"/);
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
  assert.ok(allowList.includes('visual-identity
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
  assert.ok(client.includes('insertionAnchor.nextElementSibling !== notice'));
  assert.ok(client.includes('if (notice.textContent !== noticeText) notice.textContent = noticeText;'));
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
  assert.ok(handler.includes('resident_model_handoff: "Handing work to a specialist model…"'));
  assert.ok(handler.includes('resident_model_returned: "Returning to the assigned model…"'));
});

  assert.match(allowList, /visual-identity\\/proposals\\/\[\^\/\]\+\\/decision/);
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
));
  assert.ok(allowList.includes('decision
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
  assert.ok(client.includes('insertionAnchor.nextElementSibling !== notice'));
  assert.ok(client.includes('if (notice.textContent !== noticeText) notice.textContent = noticeText;'));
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
  assert.ok(handler.includes('resident_model_handoff: "Handing work to a specialist model…"'));
  assert.ok(handler.includes('resident_model_returned: "Returning to the assigned model…"'));
});

  assert.match(allowList, /visual-identity\\/proposals\\/\[\^\/\]\+\\/decision/);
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
));
  assert.match(allowList, /visual-identity\\/proposals\\/\\[\\^\\/\\]\\+\\/decision/);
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
  assert.ok(client.includes('insertionAnchor.nextElementSibling !== notice'));
  assert.ok(client.includes('if (notice.textContent !== noticeText) notice.textContent = noticeText;'));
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
  assert.ok(handler.includes('resident_model_handoff: "Handing work to a specialist model…"'));
  assert.ok(handler.includes('resident_model_returned: "Returning to the assigned model…"'));
});

  assert.match(allowList, /visual-identity\\/proposals\\/\[\^\/\]\+\\/decision/);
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
