import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('browser client subscribes to House normalized runtime events', () => {
  assert.match(source, /new EventSource\("\/api\/v1\/events"/);
  for (const type of ['turn.started', 'assistant.content.delta', 'turn.completed', 'turn.failed', 'turn.cancelled']) {
    assert.ok(source.includes(`addEventListener("${type}"`) || source.includes(`["turn.completed", "turn.failed", "turn.cancelled"]`),
      `expected browser event handling for ${type}`);
  }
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

test('browser renders normalized assistant deltas as transient safe text', () => {
  assert.match(source, /const delta = payload\?\.data\?\.text/);
  assert.match(source, /stream\.text \+= delta/);
  assert.match(source, /content\.textContent = stream\.text/);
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
