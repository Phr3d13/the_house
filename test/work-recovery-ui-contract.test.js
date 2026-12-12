import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const client = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/api/v1.js', import.meta.url), 'utf8');

test('server client exposes interrupted checkpoint review and guarded continuation', () => {
  assert.match(client, /refreshResidentWorkRecovery/);
  assert.match(client, /appendResidentWorkRecoveryControls/);
  assert.match(client, /reviewResidentRecoveryToolCall/);
  assert.match(client, /continueResidentWorkFromCheckpoint/);
  assert.match(client, /confirmed_applied/);
  assert.match(client, /confirmed_not_applied/);
  assert.match(client, /unable_to_determine/);
  assert.match(client, /deferred/);
  assert.match(client, /original turn will not be replayed/);
});

test('work recovery routes are owner API routes and do not expose a replay endpoint', () => {
  assert.match(server, /residents.*work-recovery/);
  assert.match(server, /checkpoints.*continue/);
  assert.doesNotMatch(server, /work-recovery.*replay/);
  assert.match(api, /original_turn_replayed: false/);
  assert.match(api, /automatic_retry: false/);
});


test('interrupted work is tucked behind an accessible neutral control and classified without auto-resuming', () => {
  assert.match(client, /classifyResidentRecoveryRecord/);
  assert.match(client, /Checkpoint preserved/);
  assert.match(client, /Review needed/);
  assert.match(client, /Outcome uncertain/);
  assert.match(client, /aria-expanded/);
  assert.match(client, /residentWorkRecoveryOpen/);
  assert.match(client, /panel\.hidden = !open/);
  assert.match(client, /Continue from checkpoint/);
  assert.doesNotMatch(client.slice(client.indexOf('function appendResidentWorkRecoveryControls'), client.indexOf('async function reviewResidentRecoveryToolCall')), /continueResidentWorkFromCheckpoint\([^\n]*\);\s*$/);
});
