import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getStandaloneCapabilityOutcomes, getStandaloneProviderOutcomes } from '../src/ui/work-recovery-counts.js';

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

test('work recovery routes use the shared actionable-checkpoint selector for both UIs', async () => {
  const recovery = await readFile(new URL('../src/tool/interrupted-work-recovery.js', import.meta.url), 'utf8');
  assert.match(server, /residents.*work-recovery/);
  assert.match(server, /checkpoints.*continue/);
  assert.doesNotMatch(server, /work-recovery.*replay/);
  assert.match(api, /listResidentInterruptedWorkCheckpoints/);
  assert.match(api, /resolveCheckpointSourceTurn/);
  assert.match(recovery, /!\['failed', 'cancelled', 'pending'\]\.includes\(sourceItem\.status\)/);
  assert.match(recovery, /seenAttemptKeys/);
  assert.match(recovery, /exclude_work_runs: true/);
  assert.match(api, /original_turn_replayed: false/);
  assert.match(api, /automatic_retry: false/);
});


test('interrupted work is tucked behind an accessible neutral control and classified without auto-resuming', () => {
  assert.match(client, /classifyResidentRecoveryRecord/);
  assert.match(client, /Checkpoint preserved/);
  assert.match(client, /Review needed/);
  assert.match(client, /Outcome uncertain/);
  assert.match(client, /record\.provider_outcome_uncertain === true/);
  assert.match(client, /appendProviderRecoveryCard/);
  assert.match(client, /runtime-recovery\/reconcile/);
  assert.match(api, /#listResidentProviderRecovery/);
  assert.match(server, /runtime-recovery.*reconcile/);
  assert.match(client, /aria-expanded/);
  assert.match(client, /residentWorkRecoveryOpen/);
  assert.match(client, /panel\.hidden = !open/);
  assert.match(client, /Continue from checkpoint/);
  assert.match(client, /panel.addEventListener\("click", event => event.stopPropagation\(\)\)/);
});


test('House owner UI lists and controls long-running work runs without exposing run mutation in the standalone client', () => {
  assert.match(client, /refreshResidentWorkRuns/);
  assert.match(client, /appendResidentWorkRunControls/);
  assert.match(client, /controlResidentWorkRun/);
  assert.match(client, /work-runs/);
  assert.match(client, /blocked_uncertain/);
  assert.match(client, /Resume this run from its latest durable checkpoint/);
  assert.match(client, /Finish the current bounded slice, then pause this work run/);
  assert.match(server, /residents.*work-runs/);
  assert.match(api, /listResidentWorkRuns/);
  assert.match(api, /controlResidentWorkRun/);
  assert.match(api, /WORK_RUN_BLOCKED_UNCERTAIN/);
  assert.match(api, /reconcileResidentWorkRunRecovery/);
  assert.match(api, /recovery_requires_owner_attestation/);
  assert.match(server, /work-runs.*recovery/);
  assert.match(client, /reconcileResidentWorkRunRecovery/);
});


test('every work-run-linked continuation inherits the long-running slice and action budgets', () => {
  assert.match(api, /const workRunId = typeof workItem\?\.payload\?\.work_run_id === 'string'/);
  assert.match(api, /const isWorkRunSlice = Boolean\([\s\S]*linkedWorkRun\.resident_id === residentId[\s\S]*\['queued', 'running'\]\.includes\(linkedWorkRun\.status\)/);
  assert.match(api, /const maxToolMutations = isWorkRunSlice \? 16 : 1/);
  assert.match(api, /const maxTimeout = isWorkRunSlice \? 30 \* 60 \* 1000 : 600000/);
  assert.match(api, /maxToolMutations,/);
  assert.match(api, /Work only within this bounded slice/);
  assert.match(api, /keep exactly one active linked intention/);
});

test('both owner surfaces can start the same durable background work-run workflow', () => {
  assert.match(client, /startResidentWorkRun/);
  assert.match(client, /max_duration_ms: 6 \* 60 \* 60 \* 1000/);
  assert.match(client, /slice_timeout_ms: 30 \* 60 \* 1000/);
  assert.match(client, /closing this page will not cancel it/);
  assert.match(server, /startResidentWorkRun\(match\[1\], body \|\| \{\}\)/);
  assert.match(api, /async startResidentWorkRun\(residentId, body = \{\}\)/);
  assert.match(api, /durable_background_slices/);
});

test('server UI exposes safe-boundary work-run interjections', () => {
  assert.match(client, /interjectResidentWorkRun/);
  assert.match(client, /next slice/);
  assert.match(server, /work-runs.*interjections/);
  assert.match(api, /interjectResidentWorkRun/);
  assert.match(api, /next_slice_boundary/);
  assert.match(api, /OWNER INTERJECTIONS/);
});

test('server UI allows interjecting paused work runs and explains deferred delivery', () => {
  assert.match(client, /\["queued", "running", "paused"\]\.includes\(run\.status\)/);
  assert.match(client, /run\.status === "paused"\s*\?\s*"Queue guidance for the next slice after this work run is resumed\."/);
  assert.match(client, /\["queued", "running"\]\.includes\(run\.status\)/);
});

test('recovery UI exposes capability-only interrupted outcomes without a checkpoint card', () => {
  assert.match(client, /appendCapabilityRecoveryCard/);
  assert.match(client, /capability_outcomes/);
  assert.match(client, /confirmed_not_applied/);
});


test('recovery badge counts only provider and capability outcomes rendered outside checkpoint cards', () => {
  const records = [{
    turn: { id: 'turn-a' },
    tool_calls: [{ call_id: 'call-a' }],
  }];
  const providerOutcomes = [
    { turn_id: 'turn-a' },
    { turn_id: 'turn-b' },
  ];
  const capabilityOutcomes = [
    { turn_id: 'turn-a', call: { call_id: 'call-a' } },
    { turn_id: 'turn-a', call: { call_id: 'call-b' } },
    { turn_id: 'turn-b', call: { call_id: 'call-c' } },
  ];

  assert.deepEqual(
    getStandaloneProviderOutcomes(records, providerOutcomes).map(outcome => outcome.turn_id),
    ['turn-b'],
  );
  assert.deepEqual(
    getStandaloneCapabilityOutcomes(records, capabilityOutcomes).map(outcome => outcome.call.call_id),
    ['call-b', 'call-c'],
  );
  assert.match(client, /records\.length \+ standaloneProviderOutcomes\.length \+ standaloneCapabilityOutcomes\.length/);
  assert.match(client, /records\.filter\(record =>[\s\S]*classifyResidentRecoveryRecord\(record\)\.needs_attention === true[\s\S]*standaloneProviderOutcomes\.length \+ standaloneCapabilityOutcomes\.length/);
  assert.match(client, /record\.resident_capability_outcome_hold === true/);
  assert.match(client, /Waiting on other capability reviews/);
  assert.match(client, /for \(const providerRecovery of standaloneProviderOutcomes\)/);
  assert.match(client, /appendCapabilityRecoveryGroups\(panel, resident\.id, standaloneCapabilityOutcomes\)/);
  assert.match(client, /function appendCapabilityRecoveryGroups\(container, residentId, outcomes\)/);
  assert.match(client, /for \(const outcome of outcomes\)/);
  assert.match(client, /for \(const outcome of items\) appendCapabilityRecoveryCard\(group, residentId, outcome\)/);
});
