import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalResidentSnapshotJson,
  normalizeResidentSnapshotInput,
  normalizeResidentSnapshotPayload,
  normalizeResidentSnapshotSourceRefs,
  RESIDENT_SNAPSHOT_MAX_BYTES,
  RESIDENT_SNAPSHOT_TRIGGER_TYPES,
  RESIDENT_SNAPSHOT_VERSION,
} from '../../src/continuity/resident-snapshot-contract.js';

test('resident snapshot contract has a stable version and bounded semantic trigger set', () => {
  assert.equal(RESIDENT_SNAPSHOT_VERSION, 1);
  assert.ok(RESIDENT_SNAPSHOT_TRIGGER_TYPES.includes('work_slice_complete'));
  assert.ok(RESIDENT_SNAPSHOT_TRIGGER_TYPES.includes('interruption'));
  assert.equal(RESIDENT_SNAPSHOT_MAX_BYTES, 64 * 1024);
});

test('snapshot payload normalizes concise semantic fields and omits unset sections safely', () => {
  const payload = normalizeResidentSnapshotPayload({
    objective: '  Finish the resident import  ',
    progress: 'Preview and transactional import are complete.',
    milestones: ['Phase 3 complete', 'Phase 4 complete', 'Phase 3 complete'],
    findings: ['The source scanner stays read-only.'],
    decisions: ['Imported residents begin deactivated.'],
    next_action: 'Add automatic snapshot triggers.',
  });

  assert.equal(payload.objective, 'Finish the resident import');
  assert.equal(payload.approach, null);
  assert.deepEqual(payload.milestones, ['Phase 3 complete', 'Phase 4 complete']);
  assert.deepEqual(payload.unresolved_questions, []);
  assert.equal(payload.next_action, 'Add automatic snapshot triggers.');
});

test('snapshot payload rejects private reasoning fields and unknown extension fields', () => {
  assert.throws(() => normalizeResidentSnapshotPayload({
    objective: 'Continue work',
    chain_of_thought: 'Private reasoning must not be persisted.',
  }), /Unsupported resident snapshot field/);
  assert.throws(() => normalizeResidentSnapshotPayload({
    objective: 'Continue work',
    hidden_reasoning: 'private',
  }), /Unsupported resident snapshot field/);
});

test('snapshot payload enforces field lengths, list bounds, and meaningful content', () => {
  assert.throws(() => normalizeResidentSnapshotPayload({}), /meaningful continuity/);
  assert.throws(() => normalizeResidentSnapshotPayload({
    objective: 'x'.repeat(2001),
  }), /exceeds 2000 characters/);
  assert.throws(() => normalizeResidentSnapshotPayload({
    findings: Array.from({ length: 51 }, (_, index) => 'Finding ' + index),
  }), /at most 50 entries/);
  assert.throws(() => normalizeResidentSnapshotPayload({
    progress: 'x'.repeat(70_000),
  }), /exceeds 6000 characters/);
});

test('snapshot source references accept only known canonical record collections', () => {
  const refs = normalizeResidentSnapshotSourceRefs({
    memory_ids: ['memory-a', 'memory-b', 'memory-a'],
    work_run_ids: ['run-a'],
  });
  assert.deepEqual(refs.memory_ids, ['memory-a', 'memory-b']);
  assert.deepEqual(refs.work_run_ids, ['run-a']);
  assert.deepEqual(refs.conversation_ids, []);
  assert.throws(() => normalizeResidentSnapshotSourceRefs({
    directory_ids: ['private-path'],
  }), /Unsupported resident snapshot source reference/);
  assert.throws(() => normalizeResidentSnapshotSourceRefs({
    memory_ids: [''],
  }), /invalid ID/);
});

test('snapshot record validates trigger provenance and rejects unrecognized metadata', () => {
  const input = {
    resident_id: 'resident-a',
    trigger_type: 'discovery',
    trigger_event_id: 'event-a',
    source_event_cursor: 42,
    source_event_ids: ['event-a', 'event-b'],
    source_refs: { memory_ids: ['memory-a'] },
    payload: { objective: 'Understand the source database', findings: ['The source remains read-only.'] },
  };
  const normalized = normalizeResidentSnapshotInput(input);
  assert.equal(normalized.snapshot_version, 1);
  assert.equal(normalized.trigger_event_id, 'event-a');
  assert.equal(normalized.source_event_cursor, 42);
  assert.deepEqual(normalized.source_event_ids, ['event-a', 'event-b']);
  assert.throws(() => normalizeResidentSnapshotInput({
    ...input,
    trigger_event_id: 'event-not-captured',
  }), /must be included in source_event_ids/);
  assert.throws(() => normalizeResidentSnapshotInput({
    ...input,
    internal_reasoning: 'not a snapshot field',
  }), /Unsupported resident snapshot record field/);
  assert.throws(() => normalizeResidentSnapshotInput({
    ...input,
    trigger_type: 'tool_call_count',
  }), /Unsupported resident snapshot trigger type/);
});

test('canonical snapshot JSON is stable across object key order', () => {
  assert.equal(
    canonicalResidentSnapshotJson({ z: 1, a: { y: 2, x: 3 } }),
    canonicalResidentSnapshotJson({ a: { x: 3, y: 2 }, z: 1 }),
  );
});
