import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-steward-learning-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForStewardLearningTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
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

function createResident(server, name) {
  return server.storage.createResident({
    id: randomUUID(),
    name,
    system_prompt: 'Test-only Steward resident.',
    state: {},
  });
}

async function request(baseUrl, path, { method = 'GET', body, apiKey = TEST_OWNER_API_KEY } = {}) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function issueEvent(issueId, revision, type, overrides = {}) {
  const timestamp = `2026-12-26T12:0${revision}:00.000Z`;
  return {
    schema_version: 1,
    event_id: `steward-learning:${issueId}:${revision}`,
    type,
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
        title: 'Storage capacity incident',
        summary: 'A bounded storage probe found degraded capacity.',
        status: type === 'house.issue.resolved' ? 'resolved' : 'open',
        observed_status: type === 'house.issue.resolved' ? 'healthy' : 'degraded',
        severity: 'high',
        owner_action_required: false,
        owner_action: null,
        first_seen_at: '2026-12-26T12:00:00.000Z',
        last_seen_at: timestamp,
        last_updated_at: timestamp,
        ...overrides,
      },
    },
  };
}

test('schema 1.71 creates append-only Steward retrospectives and owner-reviewed improvements', () => {
  assert.equal(SCHEMA_VERSION, '1.71.0');
  const migration = DATABASE_MIGRATIONS.find(item => item.version === '1.71.0');
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_role_steward_retrospectives/);
  assert.match(migration.up, /CREATE TABLE house_role_steward_improvement_proposals/);
  assert.match(migration.up, /CREATE TABLE house_role_steward_improvement_reviews/);
  assert.match(migration.up, /Steward retrospective records are immutable/);
  assert.match(migration.up, /Steward improvement proposals are immutable/);
  assert.match(migration.up, /Owner improvement review history is append-only/);
});

test('Steward precedents, retrospectives, and proposals use canonical verification and owner disposition', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const { storage, eventBus } = server;
  const steward = createResident(server, 'Learning Steward');
  const role = storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
    charter: 'Review House operations, learn from evidence, and propose bounded improvements.',
  });
  storage.assignResidentToRole(role.id, steward.id, 'house-owner');
  storage.setResidentCapabilityEnabled(steward.id, 'house_steward', true);
  const autonomy = storage.createConversation({
    resident_id: steward.id,
    kind: 'autonomy',
    summary: 'Private Steward learning work.',
  });

  const opened = issueEvent('health:storage', 1, 'house.issue.opened');
  await eventBus.publish(opened);
  const latestOpened = storage.getLatestHouseIssueTransition('health:storage');
  const reviewedEventIds = storage.listHouseRuntimeEventsAfter(0, 5000)
    .filter(event => event.type === 'house.issue.opened' &&
      event.stream_cursor <= latestOpened.cursor)
    .map(event => event.event_id);
  const checkpoint = storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: latestOpened.cursor,
    reviewed_through_event_id: latestOpened.event_id,
    expected_revision: 0,
    reviewed_event_ids: reviewedEventIds,
  });
  assert.equal(checkpoint.advanced, true);

  const decision = storage.recordRoleStewardDecision(role.id, steward.id, {
    issue_id: 'health:storage',
    issue_revision: 1,
    source_event_ids: [opened.event_id],
    decision: 'maintain_safe_hold',
    rationale: 'Preserve the existing safe boundary while the storage probe remains degraded.',
    authority_basis: 'The Steward may maintain a safe hold but cannot enlarge storage or change retention policy.',
    planned_action: 'Keep the existing containment and wait for the next canonical health assessment.',
    turn_id: 'learning-decision-turn',
    call_id: 'learning-decision-call',
  });
  const resolved = issueEvent('health:storage', 2, 'house.issue.resolved', {
    status: 'resolved',
    observed_status: 'healthy',
  });
  await eventBus.publish(resolved);
  storage.recordRoleStewardDecisionVerificationFromIssueEvent(resolved.event_id);
  const verification = storage.listRoleStewardDecisionVerifications(decision.id, { limit: 1 })[0];
  assert.ok(verification);
  assert.equal(verification.status, 'verified');

  const verifiedContext = storage.getRoleStewardDecisionVerification(decision.id, verification.id);
  assert.equal(verifiedContext.issue_source, 'host_health');
  assert.equal(verifiedContext.issue_subsystem, 'storage');
  assert.equal(verifiedContext.event_type, 'house.issue.resolved');

  const provenance = {
    agency_cycle: true,
    house_native_runtime: true,
    conversation_id: autonomy.id,
    turn_id: 'learning-retrospective-turn',
    call_id: 'learning-retrospective-call',
  };
  const precedents = await server.toolExecutor.executeResidentCapability(
    steward.id, 'house_steward',
    { action: 'precedents', decision_id: decision.id, verification_id: verification.id },
    createResidentPrincipal(steward.id), null, provenance,
  );
  assert.equal(precedents.success, true, precedents.error);
  assert.equal(precedents.data.issue_subsystem, 'storage');
  assert.deepEqual(precedents.data.precedents, []);

  const retrospective = await server.toolExecutor.executeResidentCapability(
    steward.id, 'house_steward',
    {
      action: 'record_retrospective',
      decision_id: decision.id,
      verification_id: verification.id,
      assessment: 'partially_effective',
      summary: 'House returned to healthy storage state, but the Steward decision itself did not cause the recovery.',
      what_worked: 'The safe hold preserved the current data while House telemetry continued.',
      what_failed: 'The decision did not identify or remove the underlying capacity pressure.',
      reusable_lesson: 'Use the safe hold as containment only; require a separate, verified operational improvement before treating the incident as prevented.',
      recurrence_signal: 'The same storage pressure has appeared in earlier House health assessments.',
      improvement_needed: true,
      improvement_theme: 'Improve early storage-pressure detection and recurrence tracking.',
    },
    createResidentPrincipal(steward.id), null,
    { ...provenance, turn_id: 'learning-retrospective-turn', call_id: 'learning-retrospective-call' },
  );
  assert.equal(retrospective.success, true, retrospective.error);
  assert.equal(retrospective.data.assessment, 'partially_effective');
  assert.equal(retrospective.data.improvement_needed, true);
  assert.equal(retrospective.data.verification_event_id, resolved.event_id);

  const precedentLookup = await server.toolExecutor.executeResidentCapability(
    steward.id, 'house_steward',
    { action: 'precedents', decision_id: decision.id, verification_id: verification.id },
    createResidentPrincipal(steward.id), null,
    { ...provenance, turn_id: 'learning-precedent-turn', call_id: 'learning-precedent-call' },
  );
  assert.equal(precedentLookup.success, true);
  assert.equal(precedentLookup.data.precedents.length, 1);
  assert.equal(precedentLookup.data.precedents[0].reusable_lesson, retrospective.data.reusable_lesson);
  assert.equal(precedentLookup.data.precedents[0].prior_decision.decision, 'maintain_safe_hold');

  const proposal = await server.toolExecutor.executeResidentCapability(
    steward.id, 'house_steward',
    {
      action: 'propose_improvement',
      retrospective_id: retrospective.data.id,
      category: 'monitoring',
      title: 'Track recurring storage pressure earlier',
      problem: 'Current health reviews detect sustained degradation but do not surface a concise recurrence trend before storage becomes constrained.',
      proposed_change: 'Add a bounded recurrence summary to the existing storage health projection, sourced only from canonical issue events.',
      expected_benefit: 'The Steward can distinguish a first occurrence from repeated pressure and prioritize evidence gathering sooner.',
      risk_notes: 'Do not retain raw filesystem listings or private resident content in the trend summary.',
      implementation_boundary: 'Do not change capability grants, retention policy, owner-action thresholds, cleanup eligibility, or existing storage-integrity safeguards.',
    },
    createResidentPrincipal(steward.id), null,
    { ...provenance, turn_id: 'learning-proposal-turn', call_id: 'learning-proposal-call' },
  );
  assert.equal(proposal.success, true, proposal.error);
  assert.equal(proposal.data.review_status, 'proposed');
  assert.equal(storage.getRoleStewardImprovementProposalByRetrospective(role.id, retrospective.data.id).id, proposal.data.id);

  const ownerList = await request(baseUrl, 'owner/stewardship/improvements?status=proposed');
  assert.equal(ownerList.status, 200);
  assert.equal(ownerList.body.success, true);
  assert.equal(ownerList.body.data.total, 1);
  assert.equal(ownerList.body.data.proposals[0].id, proposal.data.id);

  const user = storage.createHouseUser({ login_name: 'steward-review-reader', display_name: 'Steward Review Reader' });
  const userKey = createUserApiKey();
  storage.createHouseUserApiKey({
    user_id: user.id, key_hash: userKey.key_hash, key_prefix: userKey.key_prefix,
  });
  const denied = await request(baseUrl, 'owner/stewardship/improvements', { apiKey: userKey.key });
  assert.equal(denied.status, 403, 'ordinary House users cannot review owner-only Steward proposals');

  const accepted = await request(baseUrl, `owner/stewardship/improvements/${proposal.data.id}/review`, {
    method: 'POST',
    body: {
      decision: 'accepted_for_planning',
      note: 'Worth scoping as a future owner-directed engineering change; implementation remains separately reviewed.',
    },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.data.review_status, 'accepted_for_planning');
  const duplicateReview = storage.recordHouseStewardImprovementReview(
    proposal.data.id,
    'house-owner',
    'accepted_for_planning',
    'Worth scoping as a future owner-directed engineering change; implementation remains separately reviewed.',
  );
  assert.equal(duplicateReview.review_duplicate, true);

  const digest = await request(baseUrl, 'owner/stewardship/digest');
  assert.equal(digest.status, 200);
  assert.equal(
    digest.body.data.stewardship.improvement_proposals.proposals[0].review_status,
    'accepted_for_planning',
  );

  assert.throws(() => storage.db.prepare(
    'UPDATE house_role_steward_retrospectives SET summary = ? WHERE id = ?',
  ).run('tampered retrospective', retrospective.data.id), /immutable/i);
  assert.throws(() => storage.db.prepare(
    'DELETE FROM house_role_steward_improvement_proposals WHERE id = ?',
  ).run(proposal.data.id), /immutable/i);
  assert.throws(() => storage.db.prepare(
    'UPDATE house_role_steward_improvement_reviews SET note = ? WHERE proposal_id = ?',
  ).run('tampered owner note', proposal.data.id), /append-only/i);
});

test('Steward cannot retrospectively rewrite an older verification after a newer canonical outcome', async t => {
  const { server } = await startIsolatedServer(t);
  const { storage, eventBus } = server;
  const steward = createResident(server, 'Verification Order Steward');
  const role = storage.createRole({
    slug: 'house-steward',
    name: 'House Steward',
  });
  storage.assignResidentToRole(role.id, steward.id, 'house-owner');
  storage.setResidentCapabilityEnabled(steward.id, 'house_steward', true);

  const opened = issueEvent('health:storage', 1, 'house.issue.opened');
  await eventBus.publish(opened);
  const latestOpened = storage.getLatestHouseIssueTransition('health:storage');
  const issueEvents = storage.listHouseRuntimeEventsAfter(0, 5000)
    .filter(event => event.type === 'house.issue.opened' && event.stream_cursor <= latestOpened.cursor);
  storage.advanceRoleReviewCheckpoint(role.id, steward.id, {
    reviewed_through_cursor: latestOpened.cursor,
    reviewed_through_event_id: latestOpened.event_id,
    expected_revision: 0,
    reviewed_event_ids: issueEvents.map(event => event.event_id),
  });
  const decision = storage.recordRoleStewardDecision(role.id, steward.id, {
    issue_id: 'health:storage',
    issue_revision: 1,
    source_event_ids: [opened.event_id],
    decision: 'continue_investigation',
    rationale: 'A further canonical assessment is required.',
    authority_basis: 'The Steward can continue investigation without changing House authority.',
    planned_action: 'Wait for the next health assessment.',
    turn_id: 'verification-order-decision',
    call_id: 'verification-order-call',
  });
  const resolved = issueEvent('health:storage', 2, 'house.issue.resolved');
  await eventBus.publish(resolved);
  storage.recordRoleStewardDecisionVerificationFromIssueEvent(resolved.event_id);
  const olderVerification = storage.listRoleStewardDecisionVerifications(decision.id, { limit: 1 })[0];

  const regressed = issueEvent('health:storage', 3, 'house.issue.updated', {
    status: 'open',
    observed_status: 'degraded',
    severity: 'high',
  });
  await eventBus.publish(regressed);
  storage.recordRoleStewardDecisionVerificationFromIssueEvent(regressed.event_id);
  const latestVerification = storage.listRoleStewardDecisionVerifications(decision.id, { limit: 1 })[0];
  assert.notEqual(latestVerification.id, olderVerification.id);
  assert.throws(() => storage.recordRoleStewardRetrospective(role.id, steward.id, {
    decision_id: decision.id,
    verification_id: olderVerification.id,
    assessment: 'effective',
    summary: 'The issue was resolved.',
    reusable_lesson: 'This is stale.',
    turn_id: 'stale-retro-turn',
    call_id: 'stale-retro-call',
  }), error => error.code === 'STEWARD_RETROSPECTIVE_VERIFICATION_STALE');
});
