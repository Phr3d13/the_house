import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('resident editor keeps its title and save controls outside the scrolling form body', () => {
  assert.match(html, /class="modal-content resident-editor-content"/);
  assert.match(html, /class="modal-header resident-editor-header"/);
  assert.match(html, /class="resident-editor-body" id="residentEditorBody"/);
  assert.match(html, /class="resident-editor-footer"/);
  assert.match(html, /\.resident-editor-content\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(html, /\.resident-editor-body\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(html, /\.resident-editor-footer\s*\{[^}]*border-top:/s);
});

test('resident editor stacks above the body-level Admin overlay', () => {
  const adminLayer = html.match(/\.sidebar-menu\s*\{[\\s\\S]*?z-index:\\s*(\\d+)/);
  const residentEditorLayer = html.match(/#editResidentModal\\s*\\{[^}]*z-index:\\s*(\\d+)/);
  assert.ok(adminLayer, 'the Admin overlay declares its stacking level');
  assert.ok(residentEditorLayer, 'the Resident Editor declares a dedicated stacking level');
  assert.ok(
    Number(residentEditorLayer[1]) > Number(adminLayer[1]),
    'the Resident Editor must paint above the Admin overlay that launched it',
  );
});

test('resident editor starts at the top whenever it opens', () => {
  assert.match(client, /editModal\.classList\.remove\("hidden"\);\s*editResidentBody\.scrollTop = 0;/);
  assert.match(client, /requestAnimationFrame\(\(\) => \{ editResidentBody\.scrollTop = 0; \}\)/);
});

test('closing the resident editor protects unsaved profile changes', () => {
  assert.match(client, /function hasUnsavedResidentProfileChanges\(\)/);
  assert.match(client, /window\.confirm\("Discard unsaved resident profile changes\?"\)/);
  assert.match(client, /addEventListener\("click", closeResidentEditor\)/);
  assert.match(client, /if \(event\.target === editModal\) closeResidentEditor\(\)/);
});

test('resident editor groups settings and distinguishes immediate-save controls', () => {
  assert.match(html, /aria-labelledby="residentProfileHeading"/);
  assert.match(html, /aria-labelledby="residentAutonomyHeading"/);
  assert.match(html, /aria-labelledby="residentToolsHeading"/);
  assert.match(html, /Profile changes save together\. Autonomy and capability permissions save immediately\./);
});

test('resident editor exposes the soft cap, extended-work check-in, and hard ceiling', () => {
  for (const id of [
    'editResidentAutonomyTimeoutMinutes',
    'editResidentAutonomyExtendedTimeoutMinutes',
    'editResidentAutonomyHardTimeoutMinutes',
  ]) {
    assert.match(html, new RegExp('id="' + id + '"'));
    assert.match(client, new RegExp('getElementById\\("' + id + '"\\)'));
  }
  assert.match(html, /Soft cap \(minutes\)/);
  assert.match(html, /Extended-work check-in \(minutes\)/);
  assert.match(html, /Hard ceiling \(minutes\)/);
  assert.match(client, /soft_timeout_ms|timeout_ms: softMinutes/);
  assert.match(client, /extended_timeout_ms: extendedMinutes/);
  assert.match(client, /hard_timeout_ms: hardMinutes/);
  assert.match(client, /softMinutes <= extendedMinutes && extendedMinutes <= hardMinutes/);
});

test('resident rest remains visible when scheduled autonomy is disabled', () => {
  assert.match(client, /if \(state\.rest_kind === "resident_choice"\) return "Resident resting"/);
  assert.ok(
    client.indexOf('if (state.live_turn_status && liveLabels[state.live_turn_status])') <
    client.indexOf('if (state.rest_kind === "resident_choice") return "Resident resting"'),
  );
  assert.ok(
    client.indexOf('if (state.rest_kind === "resident_choice") return "Resident resting"') <
    client.indexOf('if (state.enabled !== true) return "Autonomy disabled"'),
  );
  assert.match(client, /if \(type === "turn.completed"\) \{[\s\S]*?void refreshResidentLifecycles\(\);/);
  assert.match(client, /deferred_provider_lane: "Waiting for provider\/model lane recovery"/);
});

test('resident manager replaces the selected-only editor action and exposes all-resident visibility controls', () => {
  assert.match(html, /id="residentManagerBtn"[^>]*>Resident Manager/);
  assert.doesNotMatch(html, /id="editResidentBtn"|Edit Selected Resident/);
  assert.match(html, /id="residentManagerModal"/);
  assert.match(html, /id="residentManagerSearch"/);
  assert.match(html, /id="residentManagerList"/);
  assert.match(client, /function renderResidentManager\(\)/);
  assert.match(client, /function updateResidentSidebarVisibility\(resident, checkbox\)/);
  assert.match(client, /body: JSON\.stringify\(\{ sidebar_visible: checkbox\.checked \}\)/);
  assert.match(client, /currentAccessRole === "user" \|\| resident\.sidebar_visible !== false/);
  assert.match(client, /async function openResidentEditor\(residentId = selectedResidentId\)/);
  assert.match(client, /const resident = residents\.find\(item => item\.id === editingResidentId\)/);
  assert.match(client, /Edit profile, autonomy & permissions/);
  assert.match(client, /does not change participation or access/i);
});

test('resident manager loads every paginated resident instead of only the first page', () => {
  assert.match(client, /residents\?page=1&perPage=200/);
  assert.match(client, /page=\$\{page\}&perPage=200/);
  assert.match(client, /for \(let page = 2; page <= totalPages; page \+= 1\)/);
});

test('changing access roles re-renders visibility without hiding granted human-user residents', () => {
  const roleStart = client.indexOf('function setAccessRole(role, participant = null)');
  const roleEnd = client.indexOf('\n}', roleStart) + 2;
  const roleHandler = client.slice(roleStart, roleEnd);
  assert.match(roleHandler, /renderResidentList\(\)/);
  assert.match(client, /currentAccessRole === "user" \|\| resident\.sidebar_visible !== false/);
});

test('resident manager shows the actual House capability grants on each resident card', () => {
  assert.match(client, /const enabledCapabilities = Array\.isArray\(resident\.enabled_capabilities\)/);
  assert.match(client, /Enabled House permissions/);
  assert.match(client, /capabilityDisplayNames\[capability\]/);
  assert.match(client, /No House capabilities are currently enabled/);
  assert.match(html, /resident-manager-visible/);
});

test('resident manager offers explicit activation for deactivated residents', () => {
  assert.match(client, /if \(resident\.status === "deactivated"\) \{/);
  assert.match(client, /activateButton\.textContent = "Activate resident"/);
  assert.match(client, /activateResidentFromManager\(resident, activateButton\)/);

  const activationStart = client.indexOf('async function activateResidentFromManager(resident, button)');
  const activationEnd = client.indexOf('function residentImportChoiceFor(resident)', activationStart);
  const activation = client.slice(activationStart, activationEnd);
  assert.ok(activationStart >= 0 && activationEnd > activationStart);
  assert.ok(activation.indexOf('window.confirm(confirmation)') < activation.indexOf('apiFetch('),
    'owner confirmation must happen before the activation request');
  assert.match(activation, /\/activate/);
  assert.match(activation, /method: "POST"/);
  assert.match(activation, /Scheduled autonomy and House permissions will not be changed/);
  assert.match(activation, /runtime will resume lazily on the next turn/);
  assert.match(activation, /resident\.status = result\.data\.status \|\| "active"/);
  assert.match(activation, /renderResidentList\(\)/);
  assert.match(activation, /renderResidentManager\(\)/);
  assert.match(activation, /Activation failed for/);
});


test('live resident lifecycle updates preserve stable recovery panel DOM and text selection', () => {
  const renderStart = client.indexOf('function createResidentListItem(resident)');
  const renderEnd = client.indexOf('\nfunction updateResidentLiveActivity', renderStart);
  const renderer = client.slice(renderStart, renderEnd);
  assert.ok(renderStart >= 0 && renderEnd > renderStart);
  assert.match(client, /const residentListItemCache = new Map\(\)/);
  assert.match(renderer, /function createResidentListItem\(resident\)/);
  assert.match(renderer, /function updateResidentListItem\(resident\)/);
  assert.match(renderer, /workRecoveryControls\.replaceChildren\(\)/);
  assert.match(renderer, /const workRecoverySignature = JSON\.stringify\(workRecoveryData\)/);
  assert.match(renderer, /residentList\.insertBefore\(entry\.item, currentAtIndex\)/);
  assert.doesNotMatch(renderer, /residentList\.innerHTML\s*=\s*["']["']/);

  const liveStart = client.indexOf('function updateResidentLiveActivity(residentId, status)');
  const liveEnd = client.indexOf('\nfunction describeSystemPauseReason', liveStart);
  const liveUpdater = client.slice(liveStart, liveEnd);
  assert.match(liveUpdater, /updateResidentListItem\(/);
  assert.doesNotMatch(liveUpdater, /renderResidentList\(\)/);

  assert.match(client, /residentLifecycleStates\.set\(residentId, \{ \.\.\.previous, \.\.\.lifecycle \}\);\s*updateResidentListItem\(/);
});


test('background UI refreshes preserve edits without treating passive hover as use', () => {
  assert.match(client, /function houseUiSurfaceIsInUse\(surface\)/);
  assert.match(client, /surface\.matches\("\[data-house-hover-lock\]:hover"\)/);
  assert.match(client, /surface\.querySelector\("\[data-house-hover-lock\]:hover"\)/);
  assert.doesNotMatch(client, /surface\.matches\(":hover"\)/);
  assert.match(client, /const editingControl = active\.matches\(/);
  assert.match(client, /\[contenteditable='true'\]/);
  assert.match(html, /id="paletteLibraryPopover"[^>]*data-house-hover-lock/);
  assert.match(html, /id="managedModelSuggestions"[^>]*data-house-hover-lock/);
  assert.match(client, /selection\.anchorNode/);
  assert.match(client, /function updateHouseUiSurface\(surface, update\)/);
  assert.match(client, /deferredHouseUiUpdates\.set\(surface, update\)/);
  assert.match(client, /function flushDeferredHouseUiUpdates\(\)/);
  assert.match(client, /document\.addEventListener\("selectionchange", \(\) => \{/);
  assert.match(client, /function setHouseUiText\(element, value\)/);
  assert.match(client, /element\.dataset\.housePendingText/);
});

test('poll-driven dynamic surfaces retain stable resident, tool, and model-history nodes', () => {
  assert.match(client, /function renderResidentList\(\)\s*\{\s*return updateHouseUiSurface\(residentList, renderResidentListNow\)/);
  assert.match(client, /function updateResidentListItem\(resident\)[\s\S]*?updateHouseUiSurface\(existing\.item/);
  assert.match(client, /function renderToolUseGroupElement\(group, calls, residentName\)[\s\S]*?renderToolUseGroupElementNow/);
  assert.match(client, /tool-use-call-target/);
  assert.match(client, /managedModelPullHistoryRows = new Map\(\)/);
  assert.match(client, /managedModelPullHistoryList\.insertBefore\(row, current\)/);
  assert.match(client, /toolApprovalRenderSignature/);
  assert.match(client, /inferenceUsageSnapshotSignatures/);
  assert.match(client, /paletteLibraryRenderSignature/);
});




test('live chat and menu reconciliations retain stable DOM on unchanged state', () => {
  assert.match(client, /function renderResidentList\(\)\s*\{\s*return updateHouseUiSurface\(residentList, renderResidentListNow\)/);
  assert.match(client, /function renderToolUseGroupElement\(group, calls, residentName\)[\s\S]*?renderToolUseGroupElementNow/);
  assert.match(client, /managedModelPullHistoryRows = new Map\(\)/);
  assert.match(client, /toolApprovalRenderSignature/);
  assert.match(client, /inferenceUsageSnapshotSignatures/);
  assert.match(client, /paletteLibraryRenderSignature/);
  assert.match(client, /managedModelSuggestionSignature/);
  assert.match(client, /conversationThreadSelect, \(\) =>/);
  assert.match(client, /residentManagerRenderSignature/);
});


test('approval queue and inference history reconcile keyed rows instead of replacing whole panels', () => {
  assert.match(client, /const toolApprovalCards = new Map\(\)/);
  assert.match(client, /function updateToolApprovalCard\(card, request\)/);
  assert.match(client, /toolApprovalsList\.insertBefore\(card, current\)/);
  assert.match(client, /const inferenceUsageMetricNodes = new Map\(\)/);
  assert.match(client, /const inferenceUsageRows = new Map\(\)/);
  assert.match(client, /function renderInferenceUsageHistory\(invocations\)/);
  const historyStart = client.indexOf('function renderInferenceUsageHistory(invocations)');
  const historyEnd = client.indexOf('async function loadInferenceUsage', historyStart);
  assert.doesNotMatch(client.slice(historyStart, historyEnd), /inferenceUsageHistory\.replaceChildren/);
});


test('resident recovery panels compare durable content signatures, not fresh response object identity', () => {
  assert.match(client, /const workRunSignature = JSON\.stringify\(workRunData\)/);
  assert.match(client, /const workRecoverySignature = JSON\.stringify\(workRecoveryData\)/);
  assert.doesNotMatch(client, /entry\.workRecoveryData !== workRecoveryData/);
  assert.doesNotMatch(client, /entry\.workRunData !== workRunData/);
  assert.match(client, /function updateResidentWorkRunButtonState\(entry, resident\)/);
  assert.match(client, /data-resident-pause-required/);
  assert.match(client, /entry\.workRecoveryControls\.setAttribute\(\s*"aria-busy"/);
});


test('keyboard-focused controls and export multi-select rows retain stable DOM during state changes', () => {
  assert.match(client, /const editingControl = active\.matches\(/);
  assert.match(client, /input, textarea, select, \[contenteditable='true'\]/);
  assert.match(client, /const residentExportChoiceRows = new Map\(\)/);
  const exportStart = client.indexOf('function renderResidentExportSelection()');
  const exportEnd = client.indexOf('async function exportSelectedResidents', exportStart);
  const exportRenderer = client.slice(exportStart, exportEnd);
  assert.match(exportRenderer, /residentExportChoiceRows\.get\(resident\.id\)/);
  assert.match(exportRenderer, /residentExportSelectionList\.insertBefore\(entry\.label, current\)/);
  assert.doesNotMatch(exportRenderer, /residentExportSelectionList\.replaceChildren\(\)/);
  assert.match(client, /if \(!inferenceUsageSnapshotSignatures\.has\(residentId\)\)/);
});


test('resident sidebar card reconciliation keeps all authorized residents visible to human users', () => {
  const updateStart = client.indexOf('function updateResidentListItemNow(resident)');
  const updateEnd = client.indexOf('\\nfunction updateResidentLiveActivity', updateStart);
  const updater = client.slice(updateStart, updateEnd);
  assert.doesNotMatch(updater, /currentAccessRole === "user" && resident\\.sidebar_visible === false/);
  assert.match(client, /currentAccessRole === "user" \\|\\| resident\\.sidebar_visible !== false/);
});

