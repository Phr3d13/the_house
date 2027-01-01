import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('the built-in composer uses normal Send for exact active-turn corrections', () => {
  assert.doesNotMatch(html, /id="interjectBtn"/);
  assert.doesNotMatch(client, /interjectActiveWorkRun/);
  assert.match(client, /activeConversationTurnFor\(targetResidentId, activeConversationId\)/);
  assert.match(client, /interjection_after_turn_id: interjectionTargetTurnId/);
  assert.match(client, /TURN_INTERRUPTION_PENDING/);
});

test('Send remains available while a response can be interrupted', () => {
  assert.match(client, /const canInterrupt = Boolean\(activeConversationTurnFor/);
  assert.match(client, /busy && !canInterrupt/);
  assert.match(client, /correction; the active response will be interrupted and reconsidered/);
});
