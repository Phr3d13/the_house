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
});
