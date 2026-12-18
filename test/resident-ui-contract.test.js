import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const ui = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/api/v1.js', import.meta.url), 'utf8');

test('server distinguishes owner pauses from House safety holds in resident status', () => {
  assert.match(ui, /Paused by owner/);
  assert.match(ui, /Paused by House/);
  assert.match(ui, /provider outcome needs review/);
  assert.match(ui, /action === "resume" && activeSystemHold/);
  assert.match(ui, /state.live_turn_status && liveLabels\[state.live_turn_status\]/);
  assert.match(ui, /capability outcome needs review/);
  assert.match(ui, /This is an owner pause and will not page the Doctor/);
});

test('server UI attributes persisted and live tool notices to their originating resident', () => {
  assert.match(ui, /function residentNameForToolCall/);
  assert.match(ui, /residentNameForToolCall\(call\)/);
  assert.match(ui, /residentNameForToolCall\(stream\.residentId\)/);
  assert.doesNotMatch(ui, /Jarvis (?:requested|used|is using|tried|did not execute|is waiting)/);
  assert.match(api, /resident_id: turn\.resident_id/);
  assert.match(api, /Persisted user message differs from runtime handoff/);
  assert.match(api, /content: persistedUserContent/);
  assert.doesNotMatch(api, /console\.warn\([^\n]*userMessage\.content/);
});

test('server palette library opens from the workspace header instead of the message history', () => {
  assert.ok(html.includes('id="paletteLibraryToggle"'));
  assert.ok(html.includes('id="paletteLibraryPopover"'));
  assert.ok(ui.includes('paletteLibraryPopover.appendChild(panel)'));
  const start = ui.indexOf('function renderResidentPaletteLibrary(');
  const end = ui.indexOf('Load conversations for a resident', start);
  const renderer = ui.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(!renderer.includes('chatContainer.appendChild(panel)'));
  assert.ok(ui.includes('event.key !== "Escape"'));
});

test('server restores the last selected resident and valid conversation across reloads', () => {
  assert.ok(ui.includes('rememberResidentSelection(residentId)'));
  assert.ok(ui.includes('rememberedResidentSelection()'));
  assert.ok(ui.includes('resolveResidentSelection(residents, rememberedResidentSelection())'));
  assert.ok(ui.includes('resolveConversationSelection('));
  assert.ok(ui.includes('rememberConversationSelection(selectedResidentId, targetConversationId)'));
  assert.ok(ui.includes('readActiveConversationId('));
  assert.ok(!ui.includes('sessionStorage.getItem("house.activeConversation.'));
});
test('server UI exposes the complete resident palette library workflow', () => {
  for (const label of ['Preview', 'Restore / apply', 'Favorite', 'Duplicate', 'Customize', 'Save variation', 'Save to library only']) {
    assert.ok(ui.includes(label), `missing palette library control: ${label}`);
  }
  assert.match(ui, /visual-identity\/library/);
  assert.match(ui, /created_by/);
  assert.match(ui, /approvedDate/);
  assert.match(ui, /Created by/);
  assert.match(ui, /visual-identity\/proposals/);
});
