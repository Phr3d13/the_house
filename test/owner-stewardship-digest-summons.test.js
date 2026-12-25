import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-owner-stewardship-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  if (server.hostHealthMonitor) {
    server.hostHealthMonitor.start = async () => ({ status: 'healthy' });
    server.hostHealthMonitor.stop = async () => {};
  }
  server.initialize = async function initializeForOwnerStewardshipTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.api.issueManager = this.issueManager;
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

async function request(baseUrl, path, { method = 'GET', body, apiKey = TEST_OWNER_API_KEY } = {}) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

function createResident(server, name) {
  return server.storage.createResident({
    id: randomUUID(),
    name,
    system_prompt: 'Test-only Steward role resident.',
    state: {},
  });
}

function issueEvent(issueId, revision, eventType, overrides = {}) {
  const timestamp = `2026-12-25T12:0${revision}:00.000Z`;
  return {
    schema_version: 1,
    event_id: `owner-stewardship:${issueId}:${revision}`,
    type: eventType,
    turn_id: issueId,
    resident_id: 'house',
    timestamp,
    scope: 'owner',
    source: { kind: 'house', component: 'issue_manager' },
    data: {
      issue: {
        issue_id: issueId,
        source: 'host_health',
        subsystem: 'storage',
        revision,
        title: 'Storage requires outside intervention',
        summary: 'House exhausted its bounded safe cleanup.',
        status: 'owner_action_required',
        observed_status: 'degraded',
        severity: 'high',
        owner_action_required: true,
        owner_action: 'Provide additional storage or approve a separate retention decision.',
        first_seen_at: '2026-12-25T11:59:00.000Z',
        last_seen_at: timestamp,
        last_updated_at: timestamp,
        ...overrides,
      },
    },
  };
}

test('owner stewardship inbox deduplicates canonical issues and preserves owner acknowledgment across replay', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const { storage, eventBus, issueManager } = server;
  await issueManager.start();

  const opened = issueEvent('health:storage', 1, 'house.issue.opened', {
    private_sentinel: 'do-not-leak',
    evidence: { raw_stack: 'do-not-leak-either' },
  });
  await eventBus.publish(opened);
  const firstList = storage.listHouseOwnerSummons({ status: 'open' });
  assert.equal(firstList.total, 1);
  const summonId = firstList.summons[0].id;
  assert.equal(firstList.summons[0].issue_id, 'health:storage');
  assert.equal(firstList.summons[0].decision_needed,
    'Provide additional storage or approve a separate retention decision.');

  await eventBus.publish(issueEvent('health:storage', 2, 'house.issue.updated', {
    title: 'Storage still requires outside intervention',
    owner_action: 'Add storage capacity or decide whether to retain the current data set.',
  }));
  const afterUpdate = storage.listHouseOwnerSummons({ status: 'open' });
  assert.equal(afterUpdate.total, 1, 'a new issue revision updates the existing episode instead of creating another summons');
  assert.equal(afterUpdate.summons[0].id, summonId);
  assert.equal(afterUpdate.summons[0].issue_revision, 2);
  assert.equal(storage.listHouseOwnerSummonEvents(summonId).length, 2);

  const steward = createResident(server, 'Digest Steward');
  const stewardRole = storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Owns House operational review and decisions.',
  });
  storage.assignResidentToRole(stewardRole.id, steward.id, 'house-owner');
  const latestTransition = storage.getLatestHouseIssueTransition('health:storage');
  const reviewedEventIds = storage.listHouseRuntimeEventsAfter(0, 5000)
    .filter(event => [
      'house.issue.opened', 'house.issue.updated', 'house.issue.resolved',
    ].includes(event.type) && event.stream_cursor <= latestTransition.cursor)
    .map(event => event.event_id);
  const checkpoint = storage.advanceRoleReviewCheckpoint(stewardRole.id, steward.id, {
    reviewed_through_cursor: latestTransition.cursor,
    reviewed_through_event_id: latestTransition.event_id,
    expected_revision: 0,
    reviewed_event_ids: reviewedEventIds,
  });
  assert.equal(checkpoint.advanced, true);
  const decision = storage.recordRoleStewardDecision(stewardRole.id, steward.id, {
    issue_id: 'health:storage',
    issue_revision: 2,
    source_event_ids: ['owner-stewardship:health:storage:2'],
    decision: 'maintain_safe_hold',
    rationale: 'The evidence still supports preserving the current safe boundary.',
    authority_basis: 'The Steward charter permits maintaining a safe hold while owner intervention is pending.',
    planned_action: 'Keep the existing containment in place and await the owner decision.',
    turn_id: 'owner-digest-test-turn',
    call_id: 'owner-digest-test-call',
  });
  assert.equal(decision.duplicate, false);

  const ownerSummons = await request(baseUrl, 'owner/summons');
  assert.equal(ownerSummons.status, 200);
  assert.equal(ownerSummons.body.success, true);
  assert.equal(ownerSummons.body.data.total, 1);

  const digest = await request(baseUrl, 'owner/stewardship/digest');
  assert.equal(digest.status, 200);
  assert.equal(digest.body.success, true);
  assert.equal(digest.body.data.summons.open.length, 1);
  assert.equal(digest.body.data.operational.history_complete, true);
  assert.equal(digest.body.data.stewardship.role.id, stewardRole.id);
  assert.equal(digest.body.data.stewardship.role.holder_name, 'Digest Steward');
  assert.equal(digest.body.data.stewardship.decisions.length, 1);
  assert.equal(digest.body.data.stewardship.decisions[0].id, decision.id);
  assert.equal(JSON.stringify(digest.body).includes('private_sentinel'), false);
  assert.equal(JSON.stringify(digest.body).includes('do-not-leak-either'), false);

  const { user, key } = createUser(server, 'stewardship-reader');
  const denied = await request(baseUrl, 'owner/summons', { apiKey: key });
  assert.equal(denied.status, 403, 'a normal user cannot access owner intervention records');

  const acknowledged = await request(baseUrl, `owner/summons/${summonId}/acknowledge`, { method: 'POST' });
  assert.equal(acknowledged.status, 200);
  assert.equal(acknowledged.body.data.summon.status, 'acknowledged');
  assert.equal(acknowledged.body.data.summon.acknowledged_by_user_id, 'house-owner');

  await issueManager.stop();
  await issueManager.start();
  const replayed = storage.getHouseOwnerSummon(summonId);
  assert.equal(replayed.status, 'acknowledged',
    'replaying canonical issue events must not undo a later owner acknowledgment');
  assert.equal(storage.listHouseOwnerSummonEvents(summonId).length, 3,
    'replay of the same source event IDs must not duplicate audit entries');

  await eventBus.publish(issueEvent('health:storage', 3, 'house.issue.updated', {
    status: 'open',
    owner_action_required: false,
    owner_action: null,
  }));
  const withdrawn = storage.getHouseOwnerSummon(summonId);
  assert.equal(withdrawn.status, 'withdrawn',
    'when House no longer needs the intervention, the open request is withdrawn without deleting its history');

  await eventBus.publish(issueEvent('health:memory', 1, 'house.issue.opened', {
    subsystem: 'memory',
    title: 'Uncorrectable memory hardware errors',
    owner_action: 'Arrange physical memory diagnostics or replacement.',
  }));
  const secondList = storage.listHouseOwnerSummons({ status: 'open' });
  assert.equal(secondList.total, 1);
  const secondId = secondList.summons[0].id;
  const resolved = await request(baseUrl, `owner/summons/${secondId}/resolve`, {
    method: 'POST',
    body: { resolution_note: 'Physical memory was replaced and follow-up diagnostics passed.' },
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.data.summon.status, 'resolved');
  assert.equal(resolved.body.data.summon.resolved_by_user_id, 'house-owner');

  const detail = await request(baseUrl, `owner/summons/${secondId}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detail.body.data.events.map(event => event.event_type),
    ['resolved', 'created'],
  );
  assert.ok(detail.body.data.events.every(event => event.actor_kind === 'house' || event.actor_kind === 'owner'));

  await eventBus.publish(issueEvent('health:gpu', 1, 'house.issue.opened', {
    subsystem: 'gpu',
    status: 'open',
    owner_action_required: false,
    owner_action: null,
  }));
  assert.equal(storage.listHouseOwnerSummons({ status: 'all' }).total, 2,
    'ordinary managed health issues do not create owner summons');
  assert.equal(storage.listHouseOwnerSummons({ status: 'all' }).counts.resolved, 1);
  assert.equal(storage.listHouseOwnerSummons({ status: 'all' }).counts.withdrawn, 1);
  assert.ok(storage.getHouseUser(user.id));
  await issueManager.stop();
});
