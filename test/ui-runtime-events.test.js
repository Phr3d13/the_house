import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const apiSource = await readFile(new URL('../src/api/v1.js', import.meta.url), 'utf8');

test('browser client subscribes to House normalized runtime events', () => {
  assert.ok(source.includes(String.raw`const eventUrl = savedCursor && /^\d+$/.test(savedCursor)`));
  assert.match(source, /\/api\/v1\/events\?after=\$\{encodeURIComponent\(savedCursor\)\}/);
  assert.match(source, /: "\/api\/v1\/events"/);
  assert.match(source, /new EventSource\(eventUrl,\s*\{\s*withCredentials: true\s*\}\)/);
  for (const type of ['resident.lifecycle.changed', 'turn.started', 'assistant.content.delta', 'turn.completed', 'turn.failed', 'turn.cancelled']) {
    assert.ok(source.includes(`addEventListener("${type}"`) || source.includes(`["turn.completed", "turn.failed", "turn.cancelled"]`),
      `expected browser event handling for ${type}`);
  }
});

test('human user clients connect to the role-scoped House event stream', () => {
  const streamStart = source.indexOf('function connectHouseEventStream()');
  const streamEnd = source.indexOf('function init()', streamStart);
  const stream = source.slice(streamStart, streamEnd);
  assert.match(stream, /function connectHouseEventStream\(\) \{\s*if \(houseEventSource\) return;/);
  assert.doesNotMatch(stream, /currentAccessRole === "user" \|\| houseEventSource/);
  assert.match(stream, /if \(currentAccessRole !== "user"\) \{\s*void refreshResidentLifecycles\(\);/);
  assert.match(stream, /if \(type === "turn\.completed"\)[\s\S]*?if \(currentAccessRole !== "user"\) void refreshResidentLifecycles\(\);/);
  assert.match(source, /connectHouseEventStream\(\);\s*window\.setInterval\(syncConversationState/);
});

test('resident lifecycle changes update sidebar state live and reconcile after SSE reconnect', () => {
  assert.match(source, /addEventListener\("resident\.lifecycle\.changed"/);
  assert.match(source, /residentLifecycleStates\.set\(residentId, \{ \.\.\.previous, \.\.\.lifecycle \}\)/);
  assert.match(source, /void refreshResidentLifecycles\(\)/);
  assert.match(source, /if \(state\.phase === "reviewing"\) return "Reviewing"/);
  assert.match(source, /waiting_for_model_slot: "Waiting for inference slot"/);
  assert.match(source, /live_turn_status = status/);
});

test('browser activity labels distinguish thinking from actual assistant content', () => {
  assert.match(source, /turn\.started[\s\S]*?setResidentThinking\(true, "thinking"\)/);
  assert.match(source, /assistant\.content\.delta[\s\S]*?setResidentThinking\(true, "responding"\)/);
  assert.match(source, /liveResidentActivity\.get\(selectedResidentId\) \|\| "thinking"/);
});

test('browser retains canonical-state reconciliation at a lower fallback frequency', () => {
  assert.match(source, /window\.setInterval\(syncConversationState, 15_000\)/);
  assert.doesNotMatch(source, /window\.setInterval\(syncConversationState, 1500\)/);
});

test('browser renders normalized assistant deltas through the safe Markdown renderer', () => {
  assert.match(source, /const delta = payload\?\.data\?\.text/);
  assert.match(source, /stream\.text \+= delta/);
  assert.match(source, /renderMarkdown\(content, item\.text\)/);
  assert.match(source, /function renderMarkdown\(container, source\)/);
  assert.match(source, /document\.createTextNode/);
  assert.match(source, /code\.textContent = codeLines\.join\("\\n"\)/);
  assert.doesNotMatch(source, /container\.innerHTML\s*=\s*source/);
  assert.match(source, /message\.className = "message assistant live-stream-message"/);
  assert.match(source, /message\.dataset\.streamTurnId = stream\.turnId/);
});

test('browser deduplicates stream events and replaces transient text with canonical messages', () => {
  assert.match(source, /payload\.sequence <= stream\.lastSequence/);
  assert.match(source, /stream\.text === message\.content/);
  assert.match(source, /function reconcileLiveStreamWithMessage/);
  assert.match(source, /renderActiveStreamsForResident\(residentId\)/);
});

test('browser treats completion as transient until canonical persistence catches up', () => {
  assert.match(source, /type !== "turn\.completed"/);
  assert.match(source, /stream\.cleanupTimer = setTimeout\(\(\) => removeLiveStream\(payload\.turn_id\), 10_000\)/);
  assert.match(source, /void syncConversationState\(\)/);
});

test('turn start remembers activity and resolves turn controls from canonical House state', () => {
  assert.match(source, /if \(payload\.resident_id !== selectedResidentId \|\|[\s\S]*?payload\.conversation_id !== activeConversationId\) return;[\s\S]*?liveResidentActivity\.set\(payload\.resident_id, "thinking"\);[\s\S]*?runtimeRecoveryStatus = "none"/);
  assert.match(source, /Resolve the turn ID and conversation from canonical House state/);
  assert.match(source, /void syncConversationState\(\)/);
});

test('send response reads the nested canonical turn and preserves unresolved running status', () => {
  assert.match(source, /const canonicalTurn = turn\.turn \|\| null/);
  assert.match(source, /const turnStatus = turn\.status \|\| canonicalTurn\?\.status \|\| "unknown"/);
  assert.match(source, /activeTurnId = turnStatus === "running"/);
  assert.match(source, /canonicalTurn\?\.id \|\| turn\.id \|\| optimisticMessage\.id/);
  assert.match(source, /status: turnStatus/);
});

test('canonical snapshots clear stale activity when no House turn remains', () => {
  assert.match(source, /function reconcileResidentRuntimeStatus\(residentId, activeTurn\)/);
  assert.match(source, /if \(activeTurn && \["pending", "running"\]\.includes\(activeTurn\.status\)\)/);
  assert.match(source, /liveResidentActivity\.delete\(residentId\)/);
  assert.match(source, /if \(stream\.residentId === residentId &&[\s\S]*?stream\.conversationId === activeConversationId &&[\s\S]*?stream\.active\) removeLiveStream\(turnId\)/);
  assert.match(source, /reconcileResidentRuntimeStatus\(residentId, activeTurn\)/);
});

test('runtime recovery cancellation remains visible while status is cancelling', () => {
  assert.match(source, /\['busy', 'unknown', 'cancelling'\]\.includes\(runtimeRecoveryStatus\)/);
  assert.match(source, /"Cancelling…"/);
});

test('event stream reconnect triggers canonical status reconciliation', () => {
  assert.match(source, /source\.onopen = \(\) => \{[\s\S]*?void syncConversationState\(\)/);
  assert.match(source, /if \(selectedResidentId\) void syncRuntimeRecovery\(selectedResidentId\)/);
});

test('pending and running turns both participate in resident activity state', () => {
  assert.equal((source.match(/\["pending", "running"\]\.includes\(turn\.status\)/g) || []).length, 3);
  assert.match(source, /activeTurn && \["pending", "running"\]\.includes\(activeTurn\.status\)/);
});

test('a recovery cancellation already in progress is visible and cannot be started twice', () => {
  assert.match(source, /const recoveryCancelling = recoveryPending && runtimeRecoveryStatus === 'cancelling'/);
  assert.match(source, /stopBtn\.disabled = isCancellingTurn \|\| recoveryCancelling/);
  assert.match(source, /"A runtime recovery cancellation is already in progress\."/);
});

test('SSE reconnect preserves the visible prefix while restoring the durable server checkpoint', () => {
  assert.match(source, /Restoring saved live output…/);
  assert.match(source, /restoreConversationStreamCheckpoints\(state, residentId\)/);
  assert.match(source, /if \(eventStreamHasOpened\) \{[\s\S]*?for \(const stream of liveTurnStreams\.values\(\)\) \{[\s\S]*?stream\.statusLabel = "Restoring saved live output…";[\s\S]*?renderLiveStream\(stream\)/);
});

test('resident sidebar uses the status slot for live activity and only flags deactivation', () => {
  assert.match(source, /const lifecycleState = residentLifecycleStates\.get\(resident\.id\) \|\| null/);
  assert.match(source, /const currentStatus = resident\.status === "deactivated"[\s\S]*?residentLifecycleLabel\(lifecycleState\)/);
  assert.match(source, /residentLifecycleLabel\(state\)[\s\S]*?state\.live_turn_status && liveLabels\[state\.live_turn_status\]/);
  assert.doesNotMatch(source, /Participation: \$\{escapeHtml\(lifecycleLabel\)\}/);
  assert.match(source, /function residentPauseLabel\(state\)/);
  assert.match(source, /className = "resident-pause-indicator"/);
});

test('resident lifecycle labels refresh quietly without relying on activity events', () => {
  assert.match(source, /async function fetchResidents\(\{ quiet = false \} = \{\}\)/);
  assert.match(source, /if \(!quiet\) showSystemMessage/);
  assert.match(source, /window\.setInterval\(\(\) => \{[\s\S]*?fetchResidents\(\{ quiet: true \}\)[\s\S]*?\}, 30_000\)/);
});

test('deactivated residents cannot receive new messages from the browser composer', () => {
  assert.match(source, /function isResidentActive\(residentId\)/);
  assert.match(source, /resident\.status === "active"/);
  assert.match(source, /const inactive = Boolean\(selectedResidentId\) && !isResidentActive\(selectedResidentId\)/);
  assert.match(source, /!isResidentActive\(selectedResidentId\)/);
});

test('uncertain turns route Review required to provider recovery without issuing duplicate cancellation', () => {
  assert.match(source, /let activeTurnOutcomeUncertain = false/);
  assert.match(source, /const unresolvedTurn = Boolean\(activeTurnId && activeTurnOutcomeUncertain\)/);
  assert.match(source, /stopBtn\.disabled = isCancellingTurn \|\| recoveryCancelling \|\| \(!activeTurnId && !recoveryPending\)/);
  assert.match(source, /stopBtn\.textContent = unresolvedTurn[\s\S]*?"Review required"/);
  assert.match(source, /if \(activeTurnId && activeTurnOutcomeUncertain\) \{\s*await openStoppedTurnRecovery\(\);\s*return;/);
  assert.match(source, /provider did not confirm that generation stopped/);
  assert.match(source, /Do not send another prompt/);
});

test('remote clients receive failure and cancellation status without false terminal claims', () => {
  assert.match(source, /if \(!sendingResidentIds\.has\(payload\.resident_id\)\)/);
  assert.ok(source.includes("The resident runtime reported an issue: ${detail}. House is checking the turn outcome."));
  assert.match(source, /The resident's response was stopped in another House window\./);
});

test('conversation history reconciles runtime status for the selected resident', () => {
  const historyLoader = source.match(/async function loadConversationHistory\([\s\S]*?\n}\n\n\/\*\*/)?.[0] || '';
  assert.match(historyLoader, /const residentId = selectedResidentId/);
  assert.match(historyLoader, /reconcileResidentRuntimeStatus\(residentId, activeTurn\)/);
  assert.doesNotMatch(historyLoader, /reconcileResidentRuntimeStatus\(selectedResidentId, activeTurn\)/);
});


test('live assistant bubbles are scoped to the originating conversation', () => {
  assert.match(source, /typeof payload\.conversation_id !== "string"\) return null/);
  assert.match(source, /conversationId: payload\.conversation_id/);
  assert.match(source, /stream\.conversationId !== activeConversationId/);
  assert.match(source, /stream\.conversationId === activeConversationId/);
});

test('the WebUI creates a live message placeholder with content and status regions', () => {
  assert.match(source, /statusLabel: "Thinking…"/);
  assert.match(source, /message\.className = "message assistant live-stream-message"/);
  assert.match(source, /content\.className = "message-content"/);
  assert.match(source, /status\.className = "live-message-status"/);
  assert.match(source, /message\.append\(speaker, content, status, detail\)/);
  assert.match(source, /function renderLiveStream\(stream\)/);
  assert.match(source, /const stream = getOrCreateLiveStream\(payload\);[\s\S]*?renderLiveStream\(stream\)/);
});

test('live message bubbles survive terminal reconciliation until canonical text arrives', () => {
  assert.match(source, /stream\.active = false/);
  assert.match(source, /stream\.conversationId === activeConversationId &&[\s\S]*?stream\.active\) removeLiveStream\(turnId\)/);
  assert.match(source, /renderActiveStreamsForResident\(residentId\)/);
});

test('live assistant messages show progress through tool approval and execution', () => {
  assert.match(source, /Waiting for your approval…/);
  assert.match(source, /Using a House capability…/);
  assert.match(source, /Continuing…/);
});


test('running turns do not show a premature no-reply notice while live content is arriving', () => {
  assert.match(source, /!turn\.assistant_message && turnStatus !== "running"/);
});


test('canonical active-turn snapshots rebuild live placeholders after missed SSE start events', () => {
  assert.match(source, /Rebuild a visible placeholder from canonical active-turn state/);
  assert.match(source, /restoreDurableTurnStream\(activeTurn, residentId, activeConversationId\)/);
  assert.match(source, /reconcileResidentRuntimeStatus\(residentId, activeTurn\)/);
  assert.match(source, /restoreConversationStreamCheckpoints\(state, residentId\)/);
  assert.match(source, /function restoreConversationStreamCheckpoints\(state, residentId\)[\s\S]*?renderActiveStreamsForResident\(residentId, \{ changedOnly: true \}\)/);
});


test('browser restores streamed text and sequence while preserving recoverable segment boundaries', () => {
  assert.match(source, /function restoreDurableTurnStream\(turn, residentId, conversationId = activeConversationId\)/);
  assert.match(source, /turn\.stream_sequence/);
  assert.match(source, /turn\.stream_content/);
  assert.match(source, /if \(sequence > stream\.lastSequence \|\| \(!stream\.text && checkpointText\)\)/);
  assert.match(source, /checkpointText\.startsWith\(stream\.text\)/);
  assert.match(source, /stream\.segments\[stream\.segments\.length - 1\] \+= checkpointText\.slice\(stream\.text\.length\)/);
  assert.match(source, /stream\.segments = \[checkpointText\]/);
  assert.match(source, /stream\.lastSequence = sequence/);
  assert.match(source, /for \(const turn of state\?\.active_turns \|\| \[\]\)/);
  assert.match(source, /for \(const turn of state\?\.partial_turns \|\| \[\]\)/);
});

test('browser retains partial output after failed, cancelled, or uncertain turns', () => {
  assert.match(source, /Turn outcome uncertain · partial output preserved/);
  assert.match(source, /Response stopped · partial output preserved/);
  assert.match(source, /Response failed · partial output preserved/);
  assert.match(source, /if \(type !== "turn\.completed" && stream\?\.text\)/);
});


test('interjection-yield messages and partial response bubbles remain visible', () => {
  const renderer = source.match(/function renderMessage\(message\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(renderer, /metadata\.source === "house_cooperative_yield"/);
  assert.match(renderer, /metadata\.yielded_for_interjection === true/);
  assert.match(renderer, /messageDiv\.classList\.add\("message-interrupted"\)/);
  assert.match(renderer, /originLabel\.textContent = "Response interrupted"/);
  assert.doesNotMatch(renderer, /existing\?\.remove\(\)/);
  assert.match(source, /stream\.terminalStatus = "interrupted"/);
  assert.match(source, /Response interrupted · partial output preserved/);
});

test('a live-state refresh requested during another refresh is not dropped', () => {
  assert.match(source, /let conversationSyncRequested = false/);
  assert.match(source, /if \(conversationSyncInFlight\) \{\s*conversationSyncRequested = true;\s*return;/);
  assert.match(source, /if \(conversationSyncRequested && !document\.hidden\) \{[\s\S]*?queueMicrotask\(\(\) => \{ void syncConversationState\(\); \}\)/);
});

test('a live message bubble replaces the duplicate generic thinking indicator', () => {
  assert.match(source, /if \(active && chatContainer\.querySelector\("\.live-stream-message"\)\) \{\s*indicator\?\.remove\(\);\s*return;/);
});

test('resident activity status labels resolve the active resident instead of saying Model', () => {
  const thinkingStart = source.indexOf('function setResidentThinking(');
  const thinkingEnd = source.indexOf('\n}', thinkingStart) + 2;
  const thinking = source.slice(thinkingStart, thinkingEnd);
  assert.ok(thinking.includes('residents.find(item => item.id === selectedResidentId)'));
  assert.ok(thinking.includes('model_processing: `${residentName} is processing the request...`'));
  assert.ok(thinking.includes('model_thinking: `${residentName} is thinking; private reasoning is hidden...`'));
  assert.ok(thinking.includes('waiting_for_model_slot: "Waiting for an inference slot..."'));
  assert.ok(!thinking.includes('The model') && !thinking.includes('Model is'));
  const progressStart = source.indexOf('source.addEventListener("turn.progress"');
  const progressEnd = source.indexOf('source.addEventListener("tool.call.status"', progressStart);
  const progress = source.slice(progressStart, progressEnd);
  assert.ok(progress.includes('residents.find(item => item.id === payload.resident_id)'));
  assert.ok(progress.includes('model_processing: `${residentName} is processing…`'));
  assert.ok(progress.includes('model_thinking: `${residentName} is thinking · private reasoning hidden…`'));
  assert.ok(progress.includes('waiting_for_model_slot: "Waiting for an inference slot…"'));
});

test('browser renders resident preparation, queue, inference, and requested-tool progress', () => {
  assert.match(source, /addEventListener\("turn\.progress"/);
  assert.ok(source.includes('preparing_resident_runtime: `Preparing ${residentPossessive} runtime…`'));
  assert.ok(source.includes('waiting_for_resident_slot: `Waiting for ${residentPossessive} turn…`'));
  for (const label of ['Waiting for an inference slot…', 'Tool request received…']) {
    assert.ok(source.includes(label), `expected visible progress label ${label}`);
  }
  assert.match(source, /"requested", "awaiting_approval", "executing"/);
});


test('tool calls render as one expandable per-turn group with the latest call and total count visible', () => {
  assert.match(source, /function renderToolUseGroupElement\(group, calls, residentName\)/);
  assert.match(source, /const latest = orderedCalls\.at\(-1\)/);
  assert.match(source, /tool-use-group-count/);
  assert.match(source, /orderedCalls\.length === 1 \? "1 call"/);
  assert.match(source, /kind: "tool-group"/);
  assert.match(html, /\.tool-use-group > summary/);
  assert.match(html, /\.tool-use-group-calls/);
});

test('conversation history restores durable tool-use notices after reload and sync', () => {
  assert.match(source, /renderConversationMessages\(messages, state\.tool_calls \|\| \[\], state\.turn_timings \|\| \[\]\)/);
  assert.match(source, /renderConversationMessages\(state\.messages \|\| \[\], state\.tool_calls \|\| \[\], state\.turn_timings \|\| \[\]\)/);
  assert.match(source, /function renderToolCallNotice\(call\)/);
  assert.match(source, /const callId = latest\.call_id \|\| latest\.callId \|\| ""/);
  assert.match(source, /if \(group\.dataset\.toolCallId !== callId\) group\.dataset\.toolCallId = callId/);
  assert.ok(source.includes("${residentName} used ${capability}."));
  assert.match(source, /userMessage\.after\(group\)/);
  assert.match(source, /tool-use-notice/);
});

test('House runtime events carry the originating user message ID from turn creation', () => {
  assert.equal((apiSource.match(/userMessageId: userMessage\.id/g) || []).length, 2);
  assert.match(apiSource, /userMessageId: turn\.user_message_id/);
  assert.match(apiSource, /#createTurnEventEmitter\(\{ turnId, residentId, conversationId, userMessageId, adapterId \}\)/);
});

test('tool notices wait for their originating prompt and reconcile with live call IDs', () => {
  assert.match(source, /payload\.data\?\.user_message\?\.id \|\| payload\.user_message_id/);
  assert.match(source, /const callId = latest\.call_id \|\| latest\.callId \|\| ""/);
  assert.match(source, /if \(group\.dataset\.toolCallId !== callId\) group\.dataset\.toolCallId = callId/);
  assert.match(source, /tool-use-notice live-tool-notice/);
  assert.match(source, /const liveNotice = liveStream\?\.toolNotices\?\.find/);
  assert.match(source, /if \(!userMessage\) \{\s*existingGroup\?\.remove\(\);\s*return;/);
  assert.doesNotMatch(source, /else chatContainer\.appendChild\(notice\)/);
  assert.match(source, /Keep the elements detached[\s\S]*?renderMessage supplies the canonical user-message anchor/);
  assert.match(source, /if \(element\.parentElement === chatContainer\) element\.remove\(\)/);
});


test('Markdown underscore emphasis does not consume underscores inside capability identifiers', () => {
  const delimiter = "(?<![\\w])_([^_\\n]+)_(?![\\w])";
  assert.ok(source.includes(delimiter), 'expected underscore emphasis to respect word boundaries');
  const emphasis = new RegExp("(?<![\\w])_([^_\\n]+)_(?![\\w])", "g");
  assert.equal('house_thing_thing'.replace(emphasis, '<em>$1</em>'), 'house_thing_thing');
  assert.equal('_italic text_'.replace(emphasis, '<em>$1</em>'), '<em>italic text</em>');
});
test('server admin chat loads and reviews resident-authored palette proposals', () => {
  assert.match(source, /loadResidentPaletteProposals\(residentId, revision\)/);
  assert.match(source, /visual-identity\/proposals/);
  assert.match(source, /Approve palette/);
  assert.match(source, /Decline/);
  assert.match(source, /resident-palette-review/);
  assert.match(source, /result\.success/);
  assert.match(source, /Palette approved, saved, and applied\./);
  assert.match(source, /Palette saved to library; active theme unchanged\./);
  assert.match(source, /Palette declined\./);
});

test('server admin chat applies the approved resident palette and resets between residents', () => {
  assert.match(source, /function applyResidentPalette\(palette\)/);
  assert.match(source, /--house-user-message/);
  assert.match(source, /--house-assistant-message/);
  assert.match(source, /applyResidentPalette\(result\.data\?\.active_palette \|\| null\)/);
  assert.match(source, /applyResidentPalette\(null\);[\s\S]*?selectedResidentId = residentId/);
  assert.match(source, /await loadResidentPaletteProposals\(residentId, revision\)/);
});


test('turn-start event renders its canonical user message before creating the live assistant stream', () => {
  assert.match(source, /if \(payload\.data\?\.user_message\) \{[\s\S]*?renderMessage\(payload\.data\.user_message\);[\s\S]*?\}/);
  assert.match(source, /userMessageId: payload\.data\?\.user_message\?\.id/);
  assert.match(source, /streamUserMessageId/);
  assert.match(source, /insertBefore\(element, nextUserMessage\)/);
});
test('browser shows each tool call from request through its terminal outcome', () => {
  assert.match(source, /Create a visible notice at the first lifecycle event/);
  assert.match(source, /let notice = notices\.find\(item => item\.callId === callId\)/);
  for (const status of ['requested', 'awaiting_approval', 'executing', 'succeeded', 'failed', 'not_executed', 'uncertain']) {
    assert.ok(source.includes(`${status}:`), `expected a visible label for ${status}`);
  }
});

test('uncertain provider outcome detail stays inside the originating live turn bubble', () => {
  assert.ok(source.includes('function turnOutcomeNotice(turn)'));
  assert.ok(source.includes('function showUncertainTurnNotice(turn)'));
  const notice = source.match(/function showUncertainTurnNotice\(turn\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(notice.includes('restoreDurableTurnStream'));
  assert.ok(notice.includes('renderLiveStream(stream)'));
  assert.ok(!notice.includes('showSystemMessage'));
  assert.ok(source.includes('stream.outcomeNotice = turnOutcomeNotice(turn)'));
  assert.ok(source.includes('detail.className = "live-message-detail"'));
  assert.ok(source.includes('const detailText = isLatest ? (stream.outcomeNotice || "") : ""'));
  assert.ok(source.includes('if (detail.textContent !== detailText) detail.textContent = detailText;'));
  assert.ok(source.includes('(stream.active || stream.text || stream.outcomeNotice)'));
  const uncertainStart = source.indexOf('source.addEventListener("turn.uncertain"');
  const uncertainEnd = source.indexOf('for (const type of ["turn.completed"', uncertainStart);
  const uncertainHandler = source.slice(uncertainStart, uncertainEnd);
  assert.ok(uncertainHandler.includes('showUncertainTurnNotice'));
  assert.ok(uncertainHandler.includes('status: "interrupted"'));
  assert.ok(uncertainHandler.includes('outcome_uncertain: true'));
  assert.ok(!uncertainHandler.includes('showSystemMessage'));
});


test('turn duration is owned by House and pinned beneath the final assistant message', () => {
  assert.match(source, /const turnTimingsByUserMessage = new Map\(\)/);
  assert.match(source, /function applyHouseTurnTiming\(timing\)/);
  assert.match(source, /elapsed_observed_at_ms: Date\.now\(\)/);
  assert.match(source, /const baseElapsed = Math\.max\(0, Number\(timing\.elapsed_ms\) \|\| 0\)/);
  assert.match(source, /baseElapsed \+ Math\.max\(0, Date\.now\(\) - observedAt\)/);
  assert.match(source, /window\.setInterval\(\(\) => \{[\s\S]*?for \(const userMessageId of new Set\(activeTurnMessageByResident\.values\(\)\)\) \{[\s\S]*?updateTurnElapsedDisplay\(userMessageId\);[\s\S]*?\}, 1000\)/);
  assert.match(source, /state\.turn_timings \|\| \[\]/);
  assert.match(source, /payload\.data\?\.timer_tick/);
  assert.match(source, /getHouseTurnTimingForAssistantMessage/);
  assert.match(source, /assistant_message_id/);
  assert.match(source, /finished_at/);
  assert.match(source, /message-turn-duration/);
  assert.match(source, /element\._houseRenderedText \|\| element\.querySelector\("\.message-content"\)\?\.textContent \|\| ""/);
  assert.ok(source.includes('const userMessageId = stream.userMessageId || ""'));
  assert.ok(source.includes('if (status.dataset.userMessageId !== userMessageId) status.dataset.userMessageId = userMessageId;'));
  assert.match(source, /resident-thinking-elapsed/);
  assert.match(source, /live-message-elapsed/);
  assert.doesNotMatch(source, /promptElapsedTimers|activePromptByResident|registerPromptElapsedTicker|finishPromptElapsedTicker|registerPromptElapsedForMessage|setInterval\(tickPromptElapsedTimers/);
  assert.match(apiSource, /projectHouseTurnTiming/);
  assert.doesNotMatch(apiSource, /setInterval\(\(\) => \{[\s\S]*?timer_tick: true/);
  assert.match(apiSource, /emit\.stopElapsedPulse = \(\) => false/);
  assert.match(apiSource, /turn_timings: turnTimings/);
});

test('live response rendering batches updates and preserves unchanged message nodes', () => {
  assert.match(source, /stream\.renderFrame = window\.requestAnimationFrame\(\(\) => \{[\s\S]*?renderLiveStreamNow\(stream\)/);
  assert.match(source, /message\._houseRenderedText !== item\.text/);
  assert.match(source, /const alreadyInOrder = stream\.elements\.every/);
  assert.match(source, /window\.cancelAnimationFrame\(stream\.renderFrame\)/);
});


test('live responses are static and already-placed stream bubbles are never moved per delta', () => {
  assert.ok(!html.includes("@keyframes house-soft-arrive"));
  assert.ok(!html.includes("animation:"));
  assert.ok(source.includes("while (cursor && cursor !== nextUserMessage && cursor !== element)"));
});


test('manual owner lifecycle pauses are explicitly quiet and do not page the Doctor', () => {
  assert.match(source, /This is an intentional owner pause; it does not page the Doctor/);
  assert.match(source, /The Doctor is not paged for owner-requested pauses/);
  assert.doesNotMatch(source, /No Doctor is currently appointed/);
});

test('owner-only Doctor reports are hydrated from durable state and live events without Social exposure', () => {
  assert.match(source, /source\.addEventListener\("doctor\.page\.created"/);
  assert.match(source, /currentAccessRole !== "owner" \|\| !payload\?\.data/);
  assert.match(source, /function loadDoctorReports\(\)/);
  assert.match(source, /\/doctor-reports\?limit=50/);
  assert.match(source, /function acknowledgeDoctorReport\(/);
  assert.match(source, /\/acknowledge/);
  assert.match(source, /function renderDoctorReports\(\)/);
  assert.match(source, /House inspection verified for this review/);
  assert.match(apiSource, /inspection_verified:/);
  assert.match(html, /id="doctorReportNotifications"[^>]*aria-live="polite"/);
  assert.match(html, /\.doctor-report-card\.is-emergency/);
  assert.match(apiSource, /listDoctorReports\(/);
  assert.match(apiSource, /acknowledgeDoctorReport\(/);
});

test('interjection bubbles render after the exact turn they interrupt', () => {
  assert.match(source, /function placeInterjectionAfterTargetTurn\(messageElement, targetTurnId\)/);
  assert.match(source, /timing\.turn_id === targetTurnId/);
  assert.match(source, /liveTurnStreams\.get\(targetTurnId\)/);
  assert.match(source, /cursor\.dataset\.streamTurnId === targetTurnId/);
  assert.match(source, /cursor\.dataset\.toolTurnId === targetTurnId/);
  assert.match(source, /dataset\.interjectionAfterTurnId = metadata\.interjection_after_turn_id/);
  assert.match(source, /placeInterjectionAfterTargetTurn\(messageDiv, interjectionTargetTurnId\)/);
  assert.match(source, /for \(const interjection of chatContainer\.querySelectorAll\("\.message\.user\[data-interjection-after-turn-id\]"\)\)/);
  assert.match(source, /originLabel\.textContent = "Interjection"/);
});
