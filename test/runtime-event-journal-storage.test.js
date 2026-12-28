import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';

test('runtime event journal migration creates the table and supports ordered replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-runtime-events-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const columns = storage.getDatabase().prepare('PRAGMA table_info(house_runtime_events)').all();
  assert.ok(columns.some(column => column.name === 'cursor'));
  const first = {
    schema_version: 1, event_id: 'event-one', type: 'turn.started',
    turn_id: 'turn-one', resident_id: 'resident-one', data: { prompt: 'hello' },
  };
  const second = { ...first, event_id: 'event-two', type: 'assistant.content.delta', data: { text: 'world' } };
  const cursorOne = storage.appendHouseRuntimeEvent(first);
  assert.equal(storage.appendHouseRuntimeEvent(first), cursorOne,
    'an exact event retry returns its original cursor without creating a duplicate');
  assert.throws(() => storage.appendHouseRuntimeEvent({
    ...first, data: { prompt: 'different payload' },
  }), /Conflicting House event identity/);
  const cursorTwo = storage.appendHouseRuntimeEvent(second);
  assert.ok(cursorTwo > cursorOne);
  assert.deepEqual(storage.listHouseRuntimeEventsAfter(cursorOne).map(event => event.event_id), ['event-two']);
  assert.deepEqual(storage.getHouseRuntimeEventBounds(), {
    oldest_cursor: cursorOne, latest_cursor: cursorTwo,
  });
});


test('Steward issue lookup and scan cursor skip only verified issue-free journal ranges', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-steward-scan-cursor-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const residentId = 'steward-scan-resident';
  storage.createResident({
    id: residentId,
    name: 'Steward Scan Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const role = storage.createRole({
    id: 'steward-scan-role',
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Reviews canonical House issues.',
  });
  storage.assignResidentToRole(role.id, residentId, 'house-owner');

  const unrelated = storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: 'steward-scan-unrelated-before',
    type: 'turn.completed',
    turn_id: 'turn-before-issue',
    resident_id: residentId,
    data: {},
  });
  const firstScan = storage.advanceRoleReviewScanCursor(role.id, unrelated);
  assert.equal(firstScan.scan_through_cursor, unrelated);
  assert.equal(firstScan.reviewed_through_cursor, 0,
    'system scan progress must not impersonate a Steward review');

  const issueEvent = {
    schema_version: 1,
    event_id: 'steward-scan-issue-opened',
    type: 'house.issue.opened',
    turn_id: null,
    resident_id: 'house',
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    data: {
      issue: {
        issue_id: 'health:steward-scan',
        revision: 1,
        first_seen_at: '2026-12-28T12:00:00.000Z',
        status: 'open',
        severity: 'warning',
        owner_action_required: false,
      },
    },
  };
  const issueCursor = storage.appendHouseRuntimeEvent(issueEvent);
  const afterIssue = storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: 'steward-scan-unrelated-after',
    type: 'turn.completed',
    turn_id: 'turn-after-issue',
    resident_id: residentId,
    data: {},
  });

  const candidates = storage.listHouseIssueRuntimeEventsAfter(unrelated);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].event_id, issueEvent.event_id);
  assert.equal(candidates[0].stream_cursor, issueCursor);
  assert.throws(
    () => storage.advanceRoleReviewScanCursor(role.id, afterIssue),
    error => error.code === 'STEWARD_SCAN_CURSOR_UNREVIEWED_ISSUE',
  );

  const reviewed = storage.advanceRoleReviewCheckpoint(role.id, residentId, {
    reviewed_through_cursor: issueCursor,
    reviewed_through_event_id: issueEvent.event_id,
    expected_revision: 0,
    reviewed_event_ids: [issueEvent.event_id],
  });
  assert.equal(reviewed.reviewed_through_cursor, issueCursor);
  assert.equal(reviewed.scan_through_cursor, issueCursor);
  assert.equal(reviewed.revision, 1);

  assert.deepEqual(storage.listHouseIssueRuntimeEventsAfter(issueCursor), []);
  const settledScan = storage.advanceRoleReviewScanCursor(role.id, afterIssue);
  assert.equal(settledScan.scan_through_cursor, afterIssue);
  assert.equal(settledScan.reviewed_through_cursor, issueCursor);
});
