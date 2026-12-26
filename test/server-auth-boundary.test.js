import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { ToolRegistry } from '../src/tool/registry.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { proposeResidentPalette, reviewResidentPalette } from '../src/identity/resident-visual-identity.js';
import { ResidentDelegationService } from '../src/collaboration/resident-delegation-service.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-http-auth-'));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
  });
  // Use an OS-assigned port and initialize only House storage. This test is
  // about the HTTP trust boundary; it must not start a Letta process or Ollama.
  server.port = 0;
  server.initialize = async function initializeForHttpAuthTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };

  await server.start();
  const port = server.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

test('server HTTP fixtures ignore production bind and TLS environment defaults', () => {
  const saved = {
    host: process.env.HOUSE_HOST,
    tls: process.env.HOUSE_TLS_ENABLED,
    tlsKeyFile: process.env.HOUSE_TLS_KEY_FILE,
    tlsCertFile: process.env.HOUSE_TLS_CERT_FILE,
    insecure: process.env.HOUSE_ALLOW_INSECURE_REMOTE,
    cookies: process.env.HOUSE_COOKIE_SECURE,
  };
  process.env.HOUSE_HOST = '0.0.0.0';
  process.env.HOUSE_TLS_ENABLED = 'true';
  // Operational settings are validated when the server fixture updates its
  // HUD, even though the fixture explicitly disables TLS on the actual server.
  // Supply internally consistent placeholder paths so this test does not
  // depend on the developer having a private server.env file.
  process.env.HOUSE_TLS_KEY_FILE = '/test-only/house-server.key';
  process.env.HOUSE_TLS_CERT_FILE = '/test-only/house-server.crt';
  process.env.HOUSE_ALLOW_INSECURE_REMOTE = 'true';
  process.env.HOUSE_COOKIE_SECURE = 'true';
  try {
    const server = new HouseServer({ dataDir: '/tmp/house-test-env-isolation' });
    assert.equal(server.host, '127.0.0.1');
    assert.equal(server.tlsEnabled, false);
    assert.equal(server.allowInsecureRemote, false);
    assert.equal(server.secureCookies, false);
  } finally {
    for (const [key, value] of Object.entries({
      HOUSE_HOST: saved.host,
      HOUSE_TLS_ENABLED: saved.tls,
      HOUSE_TLS_KEY_FILE: saved.tlsKeyFile,
      HOUSE_TLS_CERT_FILE: saved.tlsCertFile,
      HOUSE_ALLOW_INSECURE_REMOTE: saved.insecure,
      HOUSE_COOKIE_SECURE: saved.cookies,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('House refuses non-loopback HTTP binds unless the operator explicitly accepts the risk', () => {
  assert.throws(
    () => new HouseServer({ host: '0.0.0.0' }),
    /HOUSE_ALLOW_INSECURE_REMOTE=true/
  );
  assert.throws(
    () => new HouseServer({ host: '192.168.1.20' }),
    /unencrypted/
  );
});

test('human users receive lifecycle, autonomy, and pause summaries only for granted residents', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const awake = server.storage.createResident({
    id: 'user-status-awake', name: 'Awake Resident',
    system_prompt: 'Test resident', state: {},
  });
  const resting = server.storage.createResident({
    id: 'user-status-resting', name: 'Resting Resident',
    system_prompt: 'Test resident', state: {},
  });
  const paused = server.storage.createResident({
    id: 'user-status-paused', name: 'Paused Resident',
    system_prompt: 'Test resident', state: {},
  });
  const unshared = server.storage.createResident({
    id: 'user-status-unshared', name: 'Unshared Resident',
    system_prompt: 'Test resident', state: {},
  });
  const user = server.storage.createHouseUser({
    login_name: 'status-viewer', display_name: 'Status Viewer',
  });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Resident status test',
  });
  for (const resident of [awake, resting, paused]) {
    server.storage.grantHouseUserResidentAccess(user.id, resident.id);
  }

  const awakeSettings = server.storage.getResidentAutonomySettings(awake.id);
  server.storage.updateResidentAutonomySettings(awake.id, { ...awakeSettings, enabled: true });
  const pausedSettings = server.storage.getResidentAutonomySettings(paused.id);
  server.storage.updateResidentAutonomySettings(paused.id, { ...pausedSettings, enabled: true });
  const unsharedSettings = server.storage.getResidentAutonomySettings(unshared.id);
  server.storage.updateResidentAutonomySettings(unshared.id, { ...unsharedSettings, enabled: true });

  server.api.workStack = {
    list: residentId => residentId === awake.id
      ? { mode: 'awake', phase: 'considering', items: [], intentions: [], desires: [] }
      : residentId === resting.id
        ? { mode: 'asleep', phase: 'asleep', items: [], intentions: [], desires: [] }
        : residentId === paused.id
          ? {
            mode: 'awake', phase: 'considering',
            owner_paused: true, owner_pause_reason: 'private owner note',
            items: [], intentions: [], desires: [],
          }
          : null,
  };

  const response = await fetch(`${baseUrl}/api/v1/residents`, {
    headers: { 'X-API-Key': credential.key },
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.deepEqual(
    result.data.data.map(row => ({ id: row.id, public_status: row.public_status })),
    [
      { id: awake.id, public_status: { status: 'Considering', autonomy_enabled: true, paused: false } },
      { id: paused.id, public_status: { status: 'Considering', autonomy_enabled: true, paused: true } },
      { id: resting.id, public_status: { status: 'Resting', autonomy_enabled: false, paused: false } },
    ],
  );
  assert.equal(result.data.data[0].autonomy, undefined);
  assert.equal(result.data.data[0].lifecycle, undefined);
  assert.equal(result.data.data[1].public_status.owner_pause_reason, undefined);
  assert.equal(result.data.data.some(row => row.id === unshared.id), false);

  const ownerOnlyLifecycle = await fetch(
    `${baseUrl}/api/v1/residents/${awake.id}/lifecycle`,
    { headers: { 'X-API-Key': credential.key } },
  );
  assert.equal(ownerOnlyLifecycle.status, 403,
    'the public summary does not grant access to the full lifecycle endpoint');
  const ownerOnlyAutonomy = await fetch(
    `${baseUrl}/api/v1/residents/${awake.id}/autonomy`,
    { headers: { 'X-API-Key': credential.key } },
  );
  assert.equal(ownerOnlyAutonomy.status, 403,
    'the public summary does not grant access to owner-controlled autonomy settings');
});


test('House HTTP API fails closed without a valid owner credential', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);

  const missing = await fetch(`${baseUrl}/api/v1/residents`);
  assert.equal(missing.status, 401);

  const invalid = await fetch(`${baseUrl}/api/v1/residents`, {
    headers: { 'X-API-Key': 'incorrect-owner-key' },
  });
  assert.equal(invalid.status, 401);

  const valid = await fetch(`${baseUrl}/api/v1/residents`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).success, true);
  assert.equal(valid.headers.get('cache-control'), 'no-store');
  assert.equal(valid.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(valid.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(valid.headers.get('x-frame-options'), 'DENY');

  server.ownerApiKey = null;
  const unconfigured = await fetch(`${baseUrl}/api/v1/residents`);
  assert.equal(unconfigured.status, 503);
});

test('owner login endpoint rate-limits failed credentials and clears the bucket after success', async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const login = async apiKey => fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey }),
  });

  for (let attempt = 0; attempt < 9; attempt += 1) {
    const response = await login('incorrect-owner-key');
    assert.equal(response.status, 401);
  }
  const successfulLogin = await login(TEST_OWNER_API_KEY);
  assert.equal(successfulLogin.status, 200);

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await login('incorrect-owner-key');
    assert.equal(response.status, 401);
  }
  const limited = await login('incorrect-owner-key');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
});

test('browser owner sessions reject cross-origin login, mutations, and logout', async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const attackerOrigin = 'https://attacker.example';

  const forgedLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: attackerOrigin },
    body: JSON.stringify({ api_key: TEST_OWNER_API_KEY }),
  });
  assert.equal(forgedLogin.status, 403);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ api_key: TEST_OWNER_API_KEY }),
  });
  assert.equal(login.status, 200);
  const loginData = (await login.clone().json()).data;
  assert.equal(loginData.authenticated, true);
  assert.equal(loginData.role, 'owner');
  assert.deepEqual(loginData.participant, { kind: 'human', available: true },
    'the same login immediately reports the linked participant capability');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const cookieHeader = { Cookie: cookie };

  const cookieAttributes = login.headers.get('set-cookie');
  assert.match(cookieAttributes, /HttpOnly/i);
  assert.match(cookieAttributes, /SameSite=Strict/i);

  const forgedMutation = await fetch(`${baseUrl}/api/v1/residents`, {
    method: 'POST',
    headers: {
      ...cookieHeader,
      'Content-Type': 'application/json',
      Origin: attackerOrigin,
    },
    body: JSON.stringify({ name: 'Must not be created' }),
  });
  assert.equal(forgedMutation.status, 403);

  const allowedMutation = await fetch(`${baseUrl}/api/v1/residents`, {
    method: 'POST',
    headers: {
      ...cookieHeader,
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ name: 'Allowed owner-created resident', system_prompt: 'A test resident.' }),
  });
  assert.equal(allowedMutation.status, 201);
  assert.equal((await allowedMutation.json()).success, true);

  const forgedLogout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { ...cookieHeader, Origin: attackerOrigin },
  });
  assert.equal(forgedLogout.status, 403);

  const stillAuthenticated = await fetch(`${baseUrl}/api/auth/session`, {
    headers: cookieHeader,
  });
  assert.equal((await stillAuthenticated.json()).data.authenticated, true);

  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { ...cookieHeader, Origin: baseUrl },
  });
  assert.equal(logout.status, 200);

  const afterLogout = await fetch(`${baseUrl}/api/auth/session`, {
    headers: cookieHeader,
  });
  assert.equal((await afterLogout.json()).data.authenticated, false);
});


test('server signal handlers are removed on stop and never terminate the host process', async (t) => {
  const baselineInt = process.listenerCount('SIGINT');
  const baselineTerm = process.listenerCount('SIGTERM');
  const { server } = await startIsolatedServer(t);

  assert.equal(process.listenerCount('SIGINT'), baselineInt + 1);
  assert.equal(process.listenerCount('SIGTERM'), baselineTerm + 1);
  assert.equal(typeof server.signalHandlers.SIGINT, 'function');
  assert.equal(typeof server.signalHandlers.SIGTERM, 'function');

  await server.stop();

  assert.equal(server.signalHandlers, null);
  assert.equal(process.listenerCount('SIGINT'), baselineInt);
  assert.equal(process.listenerCount('SIGTERM'), baselineTerm);
});


test('owner HTTP API can revoke a shared conversation member through the canonical route', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({ id: 'http-owner', name: 'Owner', system_prompt: 'Test', state: {} });
  server.storage.createResident({ id: 'http-member', name: 'Member', system_prompt: 'Test', state: {} });
  const conversation = server.storage.createSharedConversation({
    title: 'HTTP membership test',
    created_by_resident_id: 'http-owner',
    member_resident_ids: ['http-member'],
  });
  server.storage.addSharedMessage({
    conversation_id: conversation.id,
    sender_resident_id: 'http-member',
    content: 'Historical message remains.',
  });

  const response = await fetch(
    `${baseUrl}/api/v1/residents/http-owner/shared-conversations/${conversation.id}/members/http-member`,
    { method: 'DELETE', headers: { 'X-API-Key': TEST_OWNER_API_KEY } },
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.deepEqual(
    result.data.members.map(member => member.resident_id),
    ['http-owner'],
  );

  assert.equal(server.storage.listSharedMessages(conversation.id, 'http-member'), null);
  assert.equal(server.storage.listSharedMessages(conversation.id, 'http-owner')[0].content, 'Historical message remains.');
});


test('resident reactivation is exposed as an explicit authenticated lifecycle route', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'http-reactivation-resident',
    name: 'Paused Resident',
    system_prompt: 'Test',
    state: {},
  });
  server.storage.deactivateResident('http-reactivation-resident', 'Paused for maintenance');

  const response = await fetch(
    `${baseUrl}/api/v1/residents/http-reactivation-resident/activate`,
    { method: 'POST', headers: { 'X-API-Key': TEST_OWNER_API_KEY } },
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'active');
  assert.equal(result.data.status_reason, null);
});


test('conversation routes forward the Idempotency-Key header into the durable turn pipeline', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'http-idempotency-resident',
    name: 'HTTP Idempotency Resident',
    system_prompt: 'Test',
    state: {},
  });
  const conversation = server.storage.createConversation({
    id: 'http-idempotency-conversation',
    resident_id: resident.id,
  });
  const endpoint = `${baseUrl}/api/v1/conversations/${conversation.id}/messages`;
  const headers = {
    'X-API-Key': TEST_OWNER_API_KEY,
    'Content-Type': 'application/json',
    'Idempotency-Key': 'http-turn-retry-001',
  };
  const body = JSON.stringify({ role: 'user', content: 'Persist this once.' });

  const firstResponse = await fetch(endpoint, { method: 'POST', headers, body });
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json();
  assert.equal(first.success, true);
  assert.equal(first.data.status, 'failed'); // No runtime is attached in this HTTP-boundary fixture.
  assert.equal(first.data.turn.idempotency_key, 'http-turn-retry-001');

  const retryResponse = await fetch(endpoint, { method: 'POST', headers, body });
  assert.equal(retryResponse.status, 201);
  const retry = await retryResponse.json();
  assert.equal(retry.success, true);
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.turn.id, first.data.turn.id);
  assert.equal(server.storage.listConversationMessages(conversation.id).length, 1);
});


test('native tool-call journal is owner-authenticated and scoped to its conversation turn', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'http-tool-journal-resident', name: 'Journal Resident', system_prompt: 'Test', state: {},
  });
  const conversation = server.storage.createConversation({
    id: 'http-tool-journal-conversation', resident_id: resident.id,
  });
  const otherConversation = server.storage.createConversation({
    id: 'http-tool-journal-other-conversation', resident_id: resident.id,
  });
  const created = server.storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'http-tool-journal-turn',
    user_message: { id: 'http-tool-journal-user', content: 'Inspect the journal', metadata: {} },
  });
  server.storage.startConversationTurn(created.turn.id);
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-1', capability: 'house_datetime',
    arguments: {}, status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-1', capability: 'house_datetime',
    arguments: {}, status: 'executing',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-1', capability: 'house_datetime',
    arguments: {}, status: 'succeeded', result: { success: true, data: '2026-12-09T12:00:00.000Z' },
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-requested', capability: 'house_datetime',
    arguments: {}, status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-executing', capability: 'house_datetime',
    arguments: {}, status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-executing', capability: 'house_datetime',
    arguments: {}, status: 'executing',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-not-executed', capability: 'house_datetime',
    arguments: {}, status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'journal-call-not-executed', capability: 'house_datetime',
    arguments: {}, status: 'not_executed', error: 'Recovered before execution',
  });
  for (const [callId, finalStatus] of [
    ['journal-call-uncertain', 'uncertain'],
    ['journal-call-failed', 'failed'],
  ]) {
    server.storage.recordConversationTurnToolCall({
      turn_id: created.turn.id, call_id: callId, capability: 'house_datetime',
      arguments: {}, status: 'requested',
    });
    server.storage.recordConversationTurnToolCall({
      turn_id: created.turn.id, call_id: callId, capability: 'house_datetime',
      arguments: {}, status: 'executing',
    });
    server.storage.recordConversationTurnToolCall({
      turn_id: created.turn.id, call_id: callId, capability: 'house_datetime',
      arguments: {}, status: finalStatus,
      ...(finalStatus === 'failed' ? { error: 'Simulated failure', result: { success: false } } : {}),
    });
  }

  const endpoint = baseUrl + '/api/v1/conversations/' + conversation.id + '/turns/' + created.turn.id + '/tool-calls';
  const unauthorized = await fetch(endpoint);
  assert.equal(unauthorized.status, 401);

  const response = await fetch(endpoint, { headers: { 'X-API-Key': TEST_OWNER_API_KEY } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.turn_id, created.turn.id);
  assert.equal(result.data.calls.length, 6);
  assert.equal(result.data.calls[0].status, 'succeeded');
  assert.deepEqual(result.data.calls[0].result, { success: true, data: '2026-12-09T12:00:00.000Z' });
  assert.equal(result.data.automatic_retry, false);
  const byId = Object.fromEntries(result.data.calls.map(call => [call.call_id, call]));
  assert.equal(byId['journal-call-1'].reconciliation.classification, 'execution_confirmed');
  assert.equal(byId['journal-call-1'].reconciliation.automatic_resolution, false);
  assert.equal(byId['journal-call-requested'].reconciliation.classification, 'not_started');
  assert.equal(byId['journal-call-executing'].reconciliation.classification, 'in_progress_or_interrupted');
  assert.equal(byId['journal-call-executing'].reconciliation.owner_review_required, true);
  assert.equal(byId['journal-call-not-executed'].reconciliation.classification, 'execution_not_started');
  assert.equal(byId['journal-call-not-executed'].reconciliation.owner_review_required, false);
  assert.equal(byId['journal-call-uncertain'].reconciliation.classification, 'outcome_unknown');
  assert.equal(byId['journal-call-uncertain'].reconciliation.owner_review_required, true);
  assert.match(byId['journal-call-uncertain'].reconciliation.recommended_review, /Do not retry/);
  assert.equal(byId['journal-call-uncertain'].reconciliation.automatic_retry, false);
  assert.equal(byId['journal-call-failed'].reconciliation.classification, 'execution_reported_failure');
  assert.equal(byId['journal-call-failed'].reconciliation.owner_review_required, true);

  const mismatched = await fetch(
    baseUrl + '/api/v1/conversations/' + otherConversation.id + '/turns/' + created.turn.id + '/tool-calls',
    { headers: { 'X-API-Key': TEST_OWNER_API_KEY } },
  );
  assert.equal(mismatched.status, 404);
  assert.equal((await mismatched.json()).success, false);
});


test('native tool-call owner reconciliation is append-only, authenticated, and never authorizes retry', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'http-tool-review-resident', name: 'Review Resident', system_prompt: 'Test', state: {},
  });
  const conversation = server.storage.createConversation({
    id: 'http-tool-review-conversation', resident_id: resident.id,
  });
  const created = server.storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'http-tool-review-turn',
    user_message: { id: 'http-tool-review-user', content: 'Review this call', metadata: {} },
  });
  server.storage.startConversationTurn(created.turn.id);
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'review-call', capability: 'house_datetime',
    arguments: {}, status: 'requested',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'review-call', capability: 'house_datetime',
    arguments: {}, status: 'executing',
  });
  server.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'review-call', capability: 'house_datetime',
    arguments: {}, status: 'uncertain', error: 'Simulated interrupted execution',
  });
  // Owner reconciliation is intentionally unavailable while the originating
  // turn is active, even if the individual tool call already looks uncertain.
  server.storage.failConversationTurn(created.turn.id, 'Simulated interrupted turn');

  const endpoint = `${baseUrl}/api/v1/conversations/${conversation.id}/turns/${created.turn.id}/tool-calls/review-call/reviews`;
  const payload = {
    decision: 'unable_to_determine',
    evidence_note: 'Checked the available target-system history; it does not establish whether the operation took effect.',
    external_reference: 'incident-123',
  };
  const unauthorized = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(unauthorized.status, 401);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.review.decision, 'unable_to_determine');
  assert.equal(result.data.review.reviewed_by, 'owner');
  assert.equal(result.data.journal_status_unchanged, true);
  assert.equal(result.data.retry_authorized, false);
  assert.equal(server.storage.getConversationTurnToolCall(created.turn.id, 'review-call').status, 'uncertain');

  const invalid = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'retry_now', evidence_note: 'Try again' }),
  });
  assert.equal(invalid.status, 400);

  const journal = await fetch(
    `${baseUrl}/api/v1/conversations/${conversation.id}/turns/${created.turn.id}/tool-calls`,
    { headers: { 'X-API-Key': TEST_OWNER_API_KEY } },
  );
  const journalResult = await journal.json();
  assert.equal(journalResult.data.calls[0].status, 'uncertain');
  assert.equal(journalResult.data.calls[0].owner_reviews.length, 1);
  assert.equal(journalResult.data.calls[0].owner_reviews[0].external_reference, 'incident-123');
});

test('schedule action routes resolve the schedule ID before the operation suffix', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const schedule = { id: 'schedule-route-test', name: 'Route test', action: { type: 'custom', payload: {} } };
  server.scheduleRegistry.getSchedule = (id) => id === schedule.id ? schedule : null;
  let triggeredId = null;
  server.actionScheduler.triggerSchedule = async (value) => {
    triggeredId = value.id;
    return { success: true, schedule_id: value.id };
  };

  const response = await fetch(
    `${baseUrl}/api/actions/schedules/${schedule.id}/trigger`,
    {
      method: 'PATCH',
      headers: { 'X-API-Key': TEST_OWNER_API_KEY },
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, schedule_id: schedule.id });
  assert.equal(triggeredId, schedule.id);
});


test('crash recovery clear route preserves the complete resident ID', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const residentId = 'crash-recovery-route-resident';
  server.storage.createResident({
    id: residentId,
    name: 'Crash Recovery Route',
    system_prompt: 'Test',
    state: {},
  });
  server.storage.setCrashRecovery(residentId, true);

  const response = await fetch(
    `${baseUrl}/api/v1/residents/${residentId}/crash-recovery/cleared`,
    { method: 'POST', headers: { 'X-API-Key': TEST_OWNER_API_KEY } },
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.id, residentId);
  assert.equal(server.storage.getCrashRecoveryList().length, 0);
});


test('tool and schedule stats routes are matched before generic ID routes', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.toolExecutor.getStats = () => ({ route: 'tool-stats' });
  server.actionScheduler.getStats = () => ({ route: 'schedule-stats' });
  const headers = { 'X-API-Key': TEST_OWNER_API_KEY };

  const toolStats = await fetch(`${baseUrl}/api/tools/tools/stats`, { headers });
  assert.equal(toolStats.status, 200);
  assert.deepEqual(await toolStats.json(), { route: 'tool-stats' });

  const scheduleStats = await fetch(`${baseUrl}/api/actions/schedules/stats`, { headers });
  assert.equal(scheduleStats.status, 200);
  assert.deepEqual(await scheduleStats.json(), { route: 'schedule-stats' });
});


test('owner-triggered agency route forwards idempotency keys into canonical turns', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const residentId = 'http-agency-cycle-resident';
  server.storage.createResident({
    id: residentId, name: 'HTTP Agency Cycle', system_prompt: 'Test', state: {},
  });
  let runtimeCalls = 0;
  server.api.runtime = {
    isInitialized: true,
    adapterId: 'house-text',
    activeSessions: new Map(),
    runtimeId: 'http-agency-runtime',
    async provisionResident() { return { association: {} }; },
    async restoreResident() { return { association: {} }; },
    async executeTurn(request) {
      runtimeCalls += 1;
      request.options.onRuntimeDispatchStarted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.options.onRuntimeDispatchAccepted?.({ turnId: request.turn_id, residentId: request.resident_id });
      request.execution_context?.markDispatched?.();
      return { content: 'I reviewed my work and chose to wait.' };
    },
    async deleteResident() {},
    async stop() {},
  };

  const endpoint = `${baseUrl}/api/v1/residents/${residentId}/agency/cycle`;
  const headers = {
    'X-API-Key': TEST_OWNER_API_KEY,
    'Content-Type': 'application/json',
    'Idempotency-Key': 'http-agency-cycle-001',
  };
  const firstResponse = await fetch(endpoint, { method: 'POST', headers, body: '{}' });
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.equal(first.success, true);
  assert.equal(first.data.turn.idempotency_key, 'http-agency-cycle-001');

  const retryResponse = await fetch(endpoint, { method: 'POST', headers, body: '{}' });
  assert.equal(retryResponse.status, 200);
  const retry = await retryResponse.json();
  assert.equal(retry.success, true);
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.owner_triggered, true);
  assert.equal(runtimeCalls, 1);
});


test('agency cancellation route is owner-authenticated and rejects nonexistent cycles', async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const endpoint = `${baseUrl}/api/v1/residents/resident-no-cycle/agency/cycle/cancel`;

  const unauthenticated = await fetch(endpoint, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);

  const ownerResponse = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(ownerResponse.status, 409);
  const result = await ownerResponse.json();
  assert.equal(result.success, false);
  assert.equal(result.code, 'NO_AGENCY_CYCLE');
});


test('owner can invite an eligible House user into a chat conversation', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'owner-invite-resident',
    name: 'Owner Invite Resident',
    system_prompt: 'Test resident',
    state: { status: 'active' },
  });
  const eligibleUser = server.storage.createHouseUser({
    login_name: 'eligible-invitee',
    display_name: 'Eligible Invitee',
  });
  server.storage.grantHouseUserResidentAccess(eligibleUser.id, resident.id);
  const conversation = server.storage.createConversation({
    id: 'owner-invite-conversation',
    resident_id: resident.id,
    summary: 'Owner-created conversation',
  });
  const endpoint = `${baseUrl}/api/v1/conversations/${conversation.id}/invitations`;

  const unauthenticated = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: eligibleUser.id }),
  });
  assert.equal(unauthenticated.status, 401);

  const invited = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ user_id: eligibleUser.id }),
  });
  assert.equal(invited.status, 201);
  const result = await invited.json();
  assert.equal(result.success, true);
  assert.equal(result.data.invited, true);
  const pending = server.storage.listPendingConversationInvitations(eligibleUser.id);
  assert.equal(pending[0]?.conversation_id, conversation.id);
  assert.equal(pending[0]?.invited_by_name, 'House owner');

  const ungrantedUser = server.storage.createHouseUser({
    login_name: 'ungranted-invitee',
    display_name: 'Un-granted Invitee',
  });
  const rejected = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ user_id: ungrantedUser.id }),
  });
  assert.equal(rejected.status, 403);
  const rejection = await rejected.json();
  assert.equal(rejection.success, false);
  assert.match(rejection.error, /grants for every resident/i);
});

test('every sensitive HTTP API namespace requires owner authentication', async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const protectedRoutes = [
    ['GET', '/api/v1/settings'],
    ['PATCH', '/api/v1/settings'],
    ['GET', '/api/v1/models'],
    ['GET', '/api/v1/residents'],
    ['GET', '/api/v1/residents/resident-a/memories'],
    ['GET', '/api/v1/residents/resident-a/conversations'],
    ['GET', '/api/v1/residents/resident-a/goals'],
    ['GET', '/api/v1/residents/resident-a/capabilities'],
    ['GET', '/api/v1/residents/resident-a/delegations'],
    ['GET', '/api/v1/residents/resident-a/delegations/delegation-a'],
    ['PATCH', '/api/v1/residents/resident-a/capabilities/house_create_goal'],
    ['POST', '/api/v1/residents/resident-a/agency/cycle'],
    ['POST', '/api/v1/residents/resident-a/agency/cycle/cancel'],
    ['GET', '/api/v1/conversations/conversation-a/messages'],
    ['POST', '/api/v1/conversations/conversation-a/messages'],
    ['GET', '/api/v1/memories/memory-a'],
    ['DELETE', '/api/v1/memories/memory-a'],
    ['GET', '/api/tools/tools'],
    ['GET', '/api/tools/proposals'],
    ['POST', '/api/tools/proposals/proposal-example/review'],
    ['POST', '/api/tools/tools'],
    ['POST', '/api/tools/tools/example/execute'],
    ['GET', '/api/actions/schedules'],
    ['POST', '/api/actions/schedules'],
    ['PATCH', '/api/actions/schedules/example/trigger'],
  ];

  for (const [method, route] of protectedRoutes) {
    const response = await fetch(`${baseUrl}${route}`, { method });
    assert.equal(
      response.status,
      401,
      `${method} ${route} must reject unauthenticated access`,
    );
  }
});

test('health and authentication-status endpoints expose only their intended public status', async (t) => {
  const { baseUrl } = await startIsolatedServer(t);

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).success, true);

  const session = await fetch(`${baseUrl}/api/auth/session`);
  assert.equal(session.status, 200);
  assert.deepEqual((await session.json()).data, { authenticated: false, role: null });
});


test('HTTP listener bounds ordinary request bodies and headers without timing out long-lived worker streams', async (t) => {
  const { server } = await startIsolatedServer(t);
  // Model Space holds a full-duplex request open for the lifetime of the
  // worker connection. Ordinary JSON bodies retain their own bounded timeout.
  assert.equal(server.server.requestTimeout, 0);
  assert.equal(server.requestBodyTimeoutMs, 120000);
  assert.equal(server.server.headersTimeout, 30000);
  assert.equal(server.server.keepAliveTimeout, 5000);
  assert.equal(server.server.maxHeadersCount, 100);
});


test('owner delegation overview is summary-only by default and full details require an explicit owner read', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const requester = server.storage.createResident({
    id: 'http-delegation-requester', name: 'Delegation Requester',
    system_prompt: 'Test resident', state: {},
  });
  const recipient = server.storage.createResident({
    id: 'http-delegation-recipient', name: 'Delegation Recipient',
    system_prompt: 'Test resident', state: {},
  });
  for (const resident of [requester, recipient]) {
    server.storage.setResidentCapabilityEnabled(resident.id, 'house_resident_collaboration', true);
  }
  const conversation = server.storage.createConversation({
    id: 'http-delegation-private-autonomy', resident_id: requester.id, kind: 'autonomy',
  });
  const service = new ResidentDelegationService(server.storage);
  const delegation = service.createRequest(requester.id, {
    recipient_resident_id: recipient.id,
    objective: 'Review this one bounded change.',
    expected_deliverable: 'A concise review with risks.',
    request_context: 'Only inspect the stated change; do not read unrelated private data.',
  }, {
    agency_cycle: true,
    conversation_id: conversation.id,
    turn_id: 'http-delegation-turn',
    call_id: 'http-delegation-call',
  });

  const endpoint = baseUrl + '/api/v1/residents/' + requester.id + '/delegations';
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };
  assert.equal(server.api.delegationService, null, 'HouseAPI is constructed before SQLite initialization');
  const summaryResponse = await fetch(endpoint, { headers: ownerHeaders });
  assert.ok(server.api.delegationService, 'The owner request initializes delegation service lazily after SQLite starts');
  assert.equal(summaryResponse.status, 200);
  const summaryBody = await summaryResponse.json();
  assert.equal(summaryBody.success, true);
  assert.equal(summaryBody.data.delegations[0].id, delegation.id);
  assert.equal(summaryBody.data.delegations[0].status, 'requested');
  assert.equal(Object.hasOwn(summaryBody.data.delegations[0], 'request_context'), false);
  assert.equal(Object.hasOwn(summaryBody.data.delegations[0], 'events'), false);

  const detailResponse = await fetch(endpoint + '/' + delegation.id, { headers: ownerHeaders });
  assert.equal(detailResponse.status, 200);
  const detailBody = await detailResponse.json();
  assert.equal(detailBody.success, true);
  assert.equal(detailBody.data.request_context, 'Only inspect the stated change; do not read unrelated private data.');
  assert.equal(detailBody.data.events.length, 1);

  const user = server.storage.createHouseUser({
    login_name: 'delegation-viewer', display_name: 'Delegation Viewer',
  });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Delegation overview boundary test',
  });
  const capabilityResponse = await fetch(
    baseUrl + '/api/v1/residents/' + requester.id + '/capabilities',
    { headers: { 'X-API-Key': credential.key } },
  );
  assert.equal(capabilityResponse.status, 403);
  const userResponse = await fetch(endpoint, {
    headers: { 'X-API-Key': credential.key },
  });
  assert.equal(userResponse.status, 403);
  const userDetailResponse = await fetch(endpoint + '/' + delegation.id, {
    headers: { 'X-API-Key': credential.key },
  });
  assert.equal(userDetailResponse.status, 403);
});

test('owner can inspect and revoke a resident capability through the HTTP API', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const residentId = '00000000-0000-4000-8000-000000000010';
  const created = await server.api.createResident({
    id: residentId,
    name: 'HTTP Capability Resident',
    system_prompt: 'Test resident',
  });
  assert.equal(created.success, true);

  const headers = { 'X-API-Key': TEST_OWNER_API_KEY };
  const listed = await fetch(`${baseUrl}/api/v1/residents/${residentId}/capabilities`, { headers });
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.success, true);
  assert.equal(listBody.data.find(item => item.capability === 'house_create_goal').enabled, true);

  const revoked = await fetch(`${baseUrl}/api/v1/residents/${residentId}/capabilities/house_create_goal`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).data.enabled, false);

  const after = await fetch(`${baseUrl}/api/v1/residents/${residentId}/capabilities`, { headers });
  const afterBody = await after.json();
  assert.equal(afterBody.data.find(item => item.capability === 'house_create_goal').enabled, false);
});
test('owner can inspect and review resident tool proposals without installing executable tools', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const proposalDataDir = await mkdtemp(join(tmpdir(), 'house-tool-review-route-'));
  t.after(() => rm(proposalDataDir, { recursive: true, force: true }));
  server.toolRegistry = new ToolRegistry();
  await server.toolRegistry.initialize(proposalDataDir);

  const proposal = await server.toolRegistry.createToolProposal('resident-route-alpha', {
    name: 'bounded_document_lookup',
    description: 'Look up documents in an owner-approved workspace.',
    rationale: 'The resident needs to find project references.',
  });

  const unauthenticated = await fetch(baseUrl + '/api/tools/proposals');
  assert.equal(unauthenticated.status, 401);

  const headers = { 'X-API-Key': TEST_OWNER_API_KEY };
  const listed = await fetch(baseUrl + '/api/tools/proposals?status=pending', { headers });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).proposals[0].id, proposal.id);

  const reviewed = await fetch(baseUrl + '/api/tools/proposals/' + proposal.id + '/review', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'approved',
      reviewNote: 'Approved for a separate implementation review.',
    }),
  });
  assert.equal(reviewed.status, 200);
  const body = await reviewed.json();
  assert.equal(body.proposal.status, 'approved');
  assert.equal(body.proposal.reviewedByOwnerId, 'house-owner');
  assert.ok(body.proposal.reviewedAt);
  assert.equal(server.toolRegistry.getTool(proposal.id), null);
  assert.equal(server.toolExecutor.getTool(proposal.id), null);
});

test('Ollama model discovery is owner-authenticated and uses the injected House provider service', async (t) => {
  let discoveryCalls = 0;
  const expected = {
    provider: 'ollama',
    models: [{ name: 'qwen3:0.6b', capabilities: ['completion', 'tools'] }],
  };
  const server = new HouseServer({
    dataDir: await mkdtemp(join(tmpdir(), 'house-ollama-route-')),
    ownerApiKey: TEST_OWNER_API_KEY,
    ollamaDiscovery: {
      async discover() {
        discoveryCalls += 1;
        return expected;
      },
    },
  });
  server.port = 0;
  server.initialize = async function initializeForOllamaRouteTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  const directory = server.dataDir;
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const denied = await fetch(`${baseUrl}/api/v1/providers/ollama/models`);
  assert.equal(denied.status, 401);
  assert.equal(discoveryCalls, 0, 'unauthenticated requests must not reach the provider');

  const response = await fetch(`${baseUrl}/api/v1/providers/ollama/models`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.deepEqual(body.data, expected);
  assert.equal(typeof body.timestamp, 'string');
  assert.equal(discoveryCalls, 1);
});


test('House runtime event stream is owner-authenticated and closes during shutdown', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);

  const unauthorized = await fetch(`${baseUrl}/api/v1/events`);
  assert.equal(unauthorized.status, 401);

  const response = await fetch(`${baseUrl}/api/v1/events`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(server.eventBus.subscriberCount, 3,
    'the owner SSE stream, resident Social admission listener, and House issue manager are subscribed');

  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.match(new TextDecoder().decode(first.value), /house-event-stream/);

  await server.eventBus.publish({
    schema_version: 1,
    event_id: 'sse-http-turn:1',
    turn_id: 'sse-http-turn',
    resident_id: 'sse-http-resident',
    sequence: 1,
    type: 'turn.started',
    occurred_at: new Date().toISOString(),
    source: { kind: 'runtime_adapter', adapter_id: 'test-adapter' },
    data: {},
  });
  await server.eventBus.publish({
    schema_version: 1,
    event_id: 'sse-http-doctor-report:1',
    turn_id: 'sse-http-doctor-report',
    resident_id: 'sse-http-doctor',
    type: 'doctor.page.created',
    occurred_at: new Date().toISOString(),
    source: { kind: 'house', adapter_id: 'doctor' },
    scope: 'owner',
    data: { diagnosis: 'OWNER_ONLY_DOCTOR_DIAGNOSIS' },
  });

  let received = '';
  while (!received.includes('event: turn.started')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    received += new TextDecoder().decode(chunk.value);
  }
  assert.match(received, /sse-http-turn:1/);
  while (!received.includes('event: doctor.page.created')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    received += new TextDecoder().decode(chunk.value);
  }
  assert.match(received, /OWNER_ONLY_DOCTOR_DIAGNOSIS/,
    'the authenticated owner stream must receive the Doctor report payload');

  await server.stop();
  assert.equal(server.eventBus.subscriberCount, 0);
  assert.equal(server.eventStreams.size, 0);
  await reader.cancel();
});




test('human user event streams deliver only authorized conversation updates', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const allowedResident = server.storage.createResident({
    id: 'user-sse-allowed-resident',
    name: 'Allowed Resident',
    system_prompt: 'Test',
    state: {},
  });
  server.storage.createResident({
    id: 'user-sse-private-resident',
    name: 'Private Resident',
    system_prompt: 'Test',
    state: {},
  });
  const user = server.storage.createHouseUser({
    login_name: 'sse-user',
    display_name: 'SSE User',
  });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Test key',
  });
  server.storage.grantHouseUserResidentAccess(user.id, allowedResident.id);
  const accessibleConversation = server.storage.createConversation({
    id: 'user-sse-accessible-conversation',
    resident_id: allowedResident.id,
    created_by_user_id: user.id,
  });
  const inaccessibleConversation = server.storage.createConversation({
    id: 'user-sse-inaccessible-conversation',
    resident_id: 'user-sse-private-resident',
  });
  const streamStartCursor = server.storage.getHouseRuntimeEventBounds().latest_cursor;
  const cursorFrame = cursor => 'id: ' + cursor + '\n\n';

  const unauthenticated = await fetch(`${baseUrl}/api/v1/events`);
  assert.equal(unauthenticated.status, 401);
  const response = await fetch(`${baseUrl}/api/v1/events`, {
    headers: {
      'X-API-Key': credential.key,
      'Last-Event-ID': String(streamStartCursor),
    },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.match(new TextDecoder().decode(first.value), /house-event-stream/);

  const eventBase = {
    schema_version: 1,
    resident_id: allowedResident.id,
    sequence: 1,
    occurred_at: new Date().toISOString(),
    source: { kind: 'runtime_adapter', adapter_id: 'test-adapter' },
  };
  await server.eventBus.publish({
    ...eventBase,
    event_id: 'user-sse-allowed:1',
    turn_id: 'user-sse-allowed',
    conversation_id: accessibleConversation.id,
    type: 'assistant.content.delta',
    data: { text: 'AUTHORIZED_DELTA' },
  });
  await server.eventBus.publish({
    ...eventBase,
    event_id: 'user-sse-private:1',
    turn_id: 'user-sse-private',
    resident_id: 'user-sse-private-resident',
    conversation_id: inaccessibleConversation.id,
    type: 'assistant.content.delta',
    data: { text: 'PRIVATE_CONVERSATION_PAYLOAD' },
  });
  await server.eventBus.publish({
    ...eventBase,
    event_id: 'user-sse-tool:1',
    turn_id: 'user-sse-tool',
    conversation_id: accessibleConversation.id,
    type: 'tool.call.status',
    data: { arguments: { path: '/SECRET/TOOL/ARG' } },
  });
  await server.eventBus.publish({
    ...eventBase,
    event_id: 'user-sse-doctor-report:1',
    turn_id: 'user-sse-doctor-report',
    type: 'doctor.page.created',
    scope: 'owner',
    data: { diagnosis: 'USER_MUST_NOT_SEE_DOCTOR_DIAGNOSIS' },
  });

  let received = '';
  while (!received.includes(cursorFrame(streamStartCursor + 4))) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    received += new TextDecoder().decode(chunk.value);
  }
  assert.match(received, /event: assistant\.content\.delta/);
  assert.match(received, /AUTHORIZED_DELTA/);
  assert.ok(received.includes(cursorFrame(streamStartCursor + 2)));
  assert.ok(received.includes(cursorFrame(streamStartCursor + 3)));
  assert.ok(received.includes(cursorFrame(streamStartCursor + 4)));
  assert.doesNotMatch(received, /PRIVATE_CONVERSATION_PAYLOAD|SECRET\/TOOL\/ARG|event: tool\.call\.status|USER_MUST_NOT_SEE_DOCTOR_DIAGNOSIS|event: doctor\.page\.created/);
  server.storage.setHouseUserStatus(user.id, 'disabled');
  await server.eventBus.publish({
    ...eventBase,
    event_id: 'user-sse-disabled:1',
    turn_id: 'user-sse-disabled',
    sequence: 2,
    conversation_id: accessibleConversation.id,
    type: 'assistant.content.delta',
    data: { text: 'DISABLED_USER_PAYLOAD' },
  });
  let afterDisable = '';
  while (!afterDisable.includes(cursorFrame(streamStartCursor + 5))) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    afterDisable += new TextDecoder().decode(chunk.value);
  }
  assert.doesNotMatch(afterDisable, /DISABLED_USER_PAYLOAD/);
  await reader.cancel();
});

test('owner HTTP approval queue exposes pending invocations and accepts one-shot decisions', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);

  const approvalPromise = server.toolApprovalManager.request({
    residentId: 'approval-resident',
    residentName: 'Jarvis',
    toolName: 'house_system_resources',
    description: 'Read system resource metrics.',
    arguments: { includeGpu: true },
  });
  const [pending] = server.toolApprovalManager.listPending();
  assert.ok(pending);

  const unauthenticatedQueue = await fetch(`${baseUrl}/api/v1/tool-approvals`);
  assert.equal(unauthenticatedQueue.status, 401);

  const queue = await fetch(`${baseUrl}/api/v1/tool-approvals`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(queue.status, 200);
  const queueResult = await queue.json();
  assert.equal(queueResult.success, true);
  assert.equal(queueResult.data.length, 1);
  assert.equal(queueResult.data[0].id, pending.id);
  assert.deepEqual(queueResult.data[0].arguments, { includeGpu: true });

  const unauthorizedDecision = await fetch(
    `${baseUrl}/api/v1/tool-approvals/${pending.id}/decision`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    },
  );
  assert.equal(unauthorizedDecision.status, 401);

  const decision = await fetch(
    `${baseUrl}/api/v1/tool-approvals/${pending.id}/decision`,
    {
      method: 'POST',
      headers: {
        'X-API-Key': TEST_OWNER_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'approve' }),
    },
  );
  assert.equal(decision.status, 200);
  assert.equal((await decision.json()).success, true);
  assert.equal((await approvalPromise).approved, true);
  assert.equal(server.toolApprovalManager.listPending().length, 0);

  const deniedPromise = server.toolApprovalManager.request({
    residentId: 'approval-resident',
    toolName: 'house_model_inventory',
  });
  const [denied] = server.toolApprovalManager.listPending();
  const denial = await fetch(
    `${baseUrl}/api/v1/tool-approvals/${denied.id}/decision`,
    {
      method: 'POST',
      headers: {
        'X-API-Key': TEST_OWNER_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'deny', reason: 'Not now' }),
    },
  );
  assert.equal(denial.status, 200);
  const deniedResult = await deniedPromise;
  assert.equal(deniedResult.approved, false);
  assert.equal(deniedResult.reason, 'owner_denied');
});

test('granted human users can review pending palettes only for residents granted to their account', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'palette-visible-resident',
    name: 'Palette Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const palette = (name, primary) => ({
    name,
    rationale: 'A readable resident-authored palette.',
    primary,
    accent: '#f2b84b',
    background: '#101820',
    surface: '#1b2836',
    text: '#f5f7fa',
    muted: '#b8c4d1',
    user_message: '#263445',
    assistant_message: '#1b2836',
    border: '#526273',
    link: '#8fc4ff',
  });
  const approved = proposeResidentPalette(server.storage, resident.id, palette('Approved Theme', '#62a0ea'));
  reviewResidentPalette(server.storage, resident.id, approved.id, 'approved');
  const pendingApproval = proposeResidentPalette(server.storage, resident.id, palette('Pending Approval', '#6aa6e8'));
  const pendingRejection = proposeResidentPalette(server.storage, resident.id, palette('Pending Rejection', '#72b2e9'));

  const user = server.storage.createHouseUser({ login_name: 'palette-reviewer', display_name: 'Palette Reviewer' });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Palette review test key',
  });
  server.storage.grantHouseUserResidentAccess(user.id, resident.id);

  const visible = await fetch(baseUrl + '/api/v1/residents/' + resident.id + '/visual-identity', {
    headers: { 'X-API-Key': credential.key },
  });
  assert.equal(visible.status, 200);
  const visibleResult = await visible.json();
  assert.equal(visibleResult.success, true);
  assert.equal(visibleResult.data.active_palette.name, 'Approved Theme');
  assert.deepEqual(
    visibleResult.data.proposals.map(item => item.id).sort(),
    [pendingApproval.id, pendingRejection.id].sort(),
    'human users see pending proposals for granted residents, but not approved history',
  );
  assert.ok(visibleResult.data.proposals.every(item => item.status === 'pending'));

  const approveResponse = await fetch(
    baseUrl + '/api/v1/residents/' + resident.id + '/visual-identity/proposals/' + pendingApproval.id + '/decision',
    {
      method: 'POST',
      headers: { 'X-API-Key': credential.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        decision: 'approved',
        actor: { kind: 'owner', subjectId: 'spoofed-owner' },
      }),
    },
  );
  assert.equal(approveResponse.status, 200);
  const approveResult = await approveResponse.json();
  assert.equal(approveResult.success, true);
  assert.equal(approveResult.data.proposal.status, 'approved');
  assert.equal(approveResult.data.active_palette.name, 'Pending Approval');

  const rejectResponse = await fetch(
    baseUrl + '/api/v1/residents/' + resident.id + '/visual-identity/proposals/' + pendingRejection.id + '/decision',
    {
      method: 'POST',
      headers: { 'X-API-Key': credential.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'rejected' }),
    },
  );
  assert.equal(rejectResponse.status, 200);
  const rejectResult = await rejectResponse.json();
  assert.equal(rejectResult.success, true);
  assert.equal(rejectResult.data.proposal.status, 'rejected');
  const reviewActivity = server.storage.listAgencyActivity(resident.id)
    .find(item => item.details?.proposal_id === pendingApproval.id);
  assert.equal(reviewActivity.details.actor, 'house-user');
  assert.equal(reviewActivity.details.actor_id, user.id,
    'the audit trail records the authenticated reviewer, not a client-supplied actor');

  const ownerView = await fetch(baseUrl + '/api/v1/residents/' + resident.id + '/visual-identity', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(ownerView.status, 200);
  const ownerResult = await ownerView.json();
  assert.equal(ownerResult.data.proposals.length, 3,
    'the owner retains full visibility into approved and rejected proposal history');

  const otherResident = server.storage.createResident({
    id: 'palette-hidden-resident',
    name: 'Unshared Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const hiddenProposal = proposeResidentPalette(server.storage, otherResident.id, palette('Hidden Theme', '#62a0ea'));
  const hidden = await fetch(baseUrl + '/api/v1/residents/' + otherResident.id + '/visual-identity', {
    headers: { 'X-API-Key': credential.key },
  });
  assert.equal(hidden.status, 404, 'a user cannot infer palette state for an ungranted resident');

  const forbiddenDecision = await fetch(
    baseUrl + '/api/v1/residents/' + otherResident.id + '/visual-identity/proposals/' + hiddenProposal.id + '/decision',
    {
      method: 'POST',
      headers: { 'X-API-Key': credential.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' }),
    },
  );
  assert.equal(forbiddenDecision.status, 404, 'a user cannot review a palette for an ungranted resident');
});

test('Model Space enrollment and heartbeats use single-use keys and node-scoped credentials', async (t) => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const ownerHeaders = {
    'Content-Type': 'application/json',
    'X-API-Key': TEST_OWNER_API_KEY,
  };
  assert.equal((await fetch(`${baseUrl}/api/v1/model-space`)).status, 401);

  const user = server.storage.createHouseUser({
    login_name: 'model-space-user',
    display_name: 'Model Space User',
  });
  const userCredential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: userCredential.key_hash,
    key_prefix: userCredential.key_prefix,
    label: 'Model Space boundary test',
  });
  const userSnapshot = await fetch(`${baseUrl}/api/v1/model-space`, {
    headers: { 'X-API-Key': userCredential.key },
  });
  assert.equal(userSnapshot.status, 403);
  const userKeyCreation = await fetch(`${baseUrl}/api/v1/model-space/enrollment-keys`, {
    method: 'POST',
    headers: { 'X-API-Key': userCredential.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'should be denied' }),
  });
  assert.equal(userKeyCreation.status, 403);

  const keyResponse = await fetch(`${baseUrl}/api/v1/model-space/enrollment-keys`, {
    method: 'POST', headers: ownerHeaders,
    body: JSON.stringify({ label: 'test worker', expires_in_seconds: 900 }),
  });
  assert.equal(keyResponse.status, 201);
  const key = (await keyResponse.json()).data;
  assert.equal(typeof key.enrollment_key, 'string');

  const node = {
    name: 'test-node', worker_version: '0.1.0', platform: 'linux',
    architecture: 'amd64', availability: 'available',
    capabilities: {
      cpu: { logical_processors: 8 },
      memory: { status: 'available', total_bytes: 16000000000, available_bytes: 8000000000 },
      gpu: { status: 'unknown', source: 'nvidia-smi', devices: [] },
      runtimes: { ollama: { status: 'unavailable', endpoint: 'http://127.0.0.1:11434', installed_models: [], loaded_models: [] } },
    },
  };
  const enrollResponse = await fetch(`${baseUrl}/api/v1/model-space/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollment_key: key.enrollment_key, node }),
  });
  assert.equal(enrollResponse.status, 200);
  const credentials = await enrollResponse.json();
  assert.ok(credentials.node_id && credentials.node_token);
  assert.equal(credentials.heartbeat_interval_seconds, 30);

  const duplicate = await fetch(`${baseUrl}/api/v1/model-space/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollment_key: key.enrollment_key, node }),
  });
  assert.equal(duplicate.status, 401);

  const heartbeatPath = `${baseUrl}/api/v1/model-space/nodes/${credentials.node_id}/heartbeat`;
  const heartbeatBody = { worker_version: '0.1.0', availability: 'available', active_jobs: 0, capabilities: node.capabilities };
  const invalid = await fetch(heartbeatPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer not-the-node-token' },
    body: JSON.stringify(heartbeatBody),
  });
  assert.equal(invalid.status, 404);

  const heartbeat = await fetch(heartbeatPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.node_token}` },
    body: JSON.stringify(heartbeatBody),
  });
  assert.equal(heartbeat.status, 200);
  assert.equal((await heartbeat.json()).enabled, true);

  const snapshotResponse = await fetch(`${baseUrl}/api/v1/model-space`, { headers: { 'X-API-Key': TEST_OWNER_API_KEY } });
  assert.equal(snapshotResponse.status, 200);
  const snapshot = (await snapshotResponse.json()).data;
  assert.equal(snapshot.nodes.length, 1);
  assert.equal(snapshot.nodes[0].status, 'online');
  assert.equal(snapshot.nodes[0].name, 'test-node');
  assert.equal(JSON.stringify(snapshot).includes(credentials.node_token), false);

  const disabled = await fetch(`${baseUrl}/api/v1/model-space/nodes/${credentials.node_id}/disable`, {
    method: 'POST', headers: ownerHeaders,
  });
  assert.equal(disabled.status, 200);
  const disabledHeartbeat = await fetch(heartbeatPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.node_token}` },
    body: JSON.stringify(heartbeatBody),
  });
  assert.equal(disabledHeartbeat.status, 200);
  assert.equal((await disabledHeartbeat.json()).enabled, false);

  const revoked = await fetch(`${baseUrl}/api/v1/model-space/nodes/${credentials.node_id}/revoke`, {
    method: 'POST', headers: ownerHeaders,
  });
  assert.equal(revoked.status, 200);
  const afterRevoke = await fetch(heartbeatPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.node_token}` },
    body: JSON.stringify(heartbeatBody),
  });
  assert.equal(afterRevoke.status, 404);
});

test('Model Space enrollment attempts are rate-limited by remote address', async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const node = {
    name: 'rate-limit-test',
    worker_version: '0.1.0',
    platform: 'linux',
    architecture: 'amd64',
    availability: 'available',
    capabilities: { cpu: { logical_processors: 2 } },
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/v1/model-space/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enrollment_key: 'invalid-enrollment-key-'.padEnd(40, 'x'), node }),
    });
    assert.equal(response.status, 401);
  }
  const limited = await fetch(`${baseUrl}/api/v1/model-space/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollment_key: 'invalid-enrollment-key-'.padEnd(40, 'x'), node }),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});


test('Social event stream delivers request metadata only to the two involved human actors', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const makeUser = (id, displayName) => {
    const user = server.storage.createHouseUser({ id, login_name: id, display_name: displayName });
    const credential = createUserApiKey();
    server.storage.createHouseUserApiKey({
      user_id: user.id,
      key_hash: credential.key_hash,
      key_prefix: credential.key_prefix,
      label: 'Social SSE isolation test',
    });
    return { user, key: credential.key };
  };
  const sender = makeUser('social-sse-sender', 'Sender');
  const recipient = makeUser('social-sse-recipient', 'Recipient');
  const outsider = makeUser('social-sse-outsider', 'Outsider');
  server.api.socialService.updateMessagePreferences(
    { kind: 'user', id: recipient.user.id },
    { message_request_policy: 'open' },
  );

  const openStream = async key => {
    const response = await fetch(baseUrl + '/api/v1/events', {
      headers: { 'X-API-Key': key },
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const initial = await reader.read();
    assert.equal(initial.done, false, 'SSE stream should send its initial comment frame');
    return { reader, output: new TextDecoder().decode(initial.value) };
  };
  const muteResponse = await fetch(baseUrl + '/api/v1/social/mutes/actors/user/' + sender.user.id, {
    method: 'PUT',
    headers: { 'X-API-Key': recipient.key, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(muteResponse.status, 200);
  const listedMutes = await fetch(baseUrl + '/api/v1/social/mutes', {
    headers: { 'X-API-Key': recipient.key },
  });
  assert.equal(listedMutes.status, 200);
  assert.equal((await listedMutes.json()).data.length, 1);
  const unmuteResponse = await fetch(baseUrl + '/api/v1/social/mutes/actors/user/' + sender.user.id, {
    method: 'DELETE',
    headers: { 'X-API-Key': recipient.key, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(unmuteResponse.status, 200);

  const [senderStream, recipientStream, outsiderStream, ownerStream] = await Promise.all([
    openStream(sender.key),
    openStream(recipient.key),
    openStream(outsider.key),
    openStream(TEST_OWNER_API_KEY),
  ]);

  const request = server.api.socialService.sendMessageRequest(
    { kind: 'user', id: sender.user.id },
    { kind: 'user', id: recipient.user.id },
    'PRIVATE_SOCIAL_REQUEST_TEXT',
  );
  assert.equal(request.created, true);
  await new Promise(resolve => setImmediate(resolve));

  const readUntilEvent = async (stream, expected) => {
    let output = stream.output;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await Promise.race([
        stream.reader.read(),
        new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1500)),
      ]);
      if (result.timeout || result.done) break;
      output += new TextDecoder().decode(result.value);
      if (expected.test(output)) break;
    }
    await stream.reader.cancel().catch(() => {});
    return output;
  };
  const [senderOutput, recipientOutput, outsiderOutput, ownerOutput] = await Promise.all([
    readUntilEvent(senderStream, /event: social\.message_request\.created/),
    readUntilEvent(recipientStream, /event: social\.message_request\.created/),
    readUntilEvent(outsiderStream, /(?:^|\n)id: \d+\n\n/),
    readUntilEvent(ownerStream, /(?:^|\n)id: \d+\n\n/),
  ]);
  for (const output of [senderOutput, recipientOutput]) {
    assert.match(output, /event: social\.message_request\.created/);
    assert.match(output, new RegExp(request.request.id));
    assert.doesNotMatch(output, /PRIVATE_SOCIAL_REQUEST_TEXT/);
  }
  assert.doesNotMatch(outsiderOutput, /social\.message_request\.created/);
  assert.doesNotMatch(outsiderOutput, /PRIVATE_SOCIAL_REQUEST_TEXT/);
  assert.doesNotMatch(ownerOutput, /social\.message_request\.created/,
    'owner event stream must not bypass the separately audited Social transcript inspector');
  assert.doesNotMatch(ownerOutput, /PRIVATE_SOCIAL_REQUEST_TEXT/);
});

test('owner has audited read-only oversight of resident-to-resident Social DMs', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({ id: 'owner-view-http-r1', name: 'Resident One', system_prompt: 'Private', state: {} });
  server.storage.createResident({ id: 'owner-view-http-r2', name: 'Resident Two', system_prompt: 'Private', state: {} });
  const conversationId = 'owner-view-http-direct';
  server.storage.db.prepare("INSERT INTO conversations (id,resident_id,room_id,summary,kind,created_at,updated_at) VALUES (?,NULL,NULL,'Resident private DM','social_direct',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(conversationId);
  for (const residentId of ['owner-view-http-r1', 'owner-view-http-r2']) {
    server.storage.db.prepare("INSERT INTO house_conversation_participants (conversation_id,participant_kind,participant_id,role,status) VALUES (?,'resident',?,'member','accepted')").run(conversationId, residentId);
  }
  server.storage.db.prepare("INSERT INTO house_social_direct_pairs (conversation_id,pair_first_kind,pair_first_id,pair_second_kind,pair_second_id) VALUES (?,'resident','owner-view-http-r1','resident','owner-view-http-r2')").run(conversationId);
  server.storage.createConversationMessage({
    id: 'owner-view-http-message', conversation_id: conversationId, role: 'user',
    content: 'Private resident exchange.',
    metadata: { source: 'house_social_direct', sender: { kind: 'resident', id: 'owner-view-http-r1' } },
  });

  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };
  const inboxResponse = await fetch(baseUrl + '/api/v1/social/owner/resident-direct', { headers: ownerHeaders });
  assert.equal(inboxResponse.status, 200);
  const inbox = await inboxResponse.json();
  assert.equal(inbox.success, true);
  assert.equal(inbox.data[0].conversation_id, conversationId);

  const transcriptResponse = await fetch(baseUrl + '/api/v1/social/owner/resident-direct/' + conversationId + '/messages', { headers: ownerHeaders });
  assert.equal(transcriptResponse.status, 200);
  const transcript = await transcriptResponse.json();
  assert.equal(transcript.data[0].content, 'Private resident exchange.');

  const ownerPost = await fetch(baseUrl + '/api/v1/social/owner/resident-direct/' + conversationId + '/messages', {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Owner reply', id: 'owner-reply' }),
  });
  assert.equal(ownerPost.status, 405);

  const genericMetadata = await fetch(baseUrl + '/api/v1/conversations/' + conversationId, { headers: ownerHeaders });
  assert.equal(genericMetadata.status, 404, 'generic conversation metadata must not expose Social direct records');
  const genericRead = await fetch(baseUrl + '/api/v1/conversations/' + conversationId + '/messages', { headers: ownerHeaders });
  assert.equal(genericRead.status, 404, `Generic message route leaked a non-404 response: ${await genericRead.clone().text()}`);
  const genericPost = await fetch(baseUrl + '/api/v1/conversations/' + conversationId + '/messages', {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'user', content: 'Must not be injected.' }),
  });
  assert.equal(genericPost.status, 404);
  const genericState = await fetch(baseUrl + '/api/v1/conversations/' + conversationId + '/state', { headers: ownerHeaders });
  assert.equal(genericState.status, 404);

  const human = server.storage.createHouseUser({ login_name: 'owner-view-human', display_name: 'Human' });
  const userKey = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: human.id, key_hash: userKey.key_hash, key_prefix: userKey.key_prefix, label: 'Social owner-view test',
  });
  const humanOwnerView = await fetch(baseUrl + '/api/v1/social/owner/resident-direct', { headers: { 'X-API-Key': userKey.key } });
  assert.equal(humanOwnerView.status, 403);

  const accessLogResponse = await fetch(baseUrl + '/api/v1/social/owner/resident-direct/access-log', { headers: ownerHeaders });
  assert.equal(accessLogResponse.status, 200);
  const accessLog = await accessLogResponse.json();
  assert.ok(accessLog.data.some(item => item.action === 'viewed_resident_direct_transcript'));
  assert.equal(JSON.stringify(accessLog.data).includes('Private resident exchange'), false);
  assert.deepEqual(server.storage.getConversationParticipants(conversationId).map(item => item.last_read_at), [null, null]);
});


test('authenticated human can send a Social DM to a resident without resident-home access', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const resident = server.storage.createResident({
    id: 'http-social-dm-resident',
    name: 'Social DM Resident',
    system_prompt: 'Private resident prompt.',
    state: {},
  });
  server.storage.setResidentCapabilityEnabled(resident.id, 'house_social_messages', true);
  server.api.socialService.updateMessagePreferences(
    { kind: 'resident', id: resident.id },
    { message_request_policy: 'open' },
  );

  const human = server.storage.createHouseUser({
    id: 'http-social-dm-human',
    login_name: 'http-social-dm-human',
    display_name: 'Social DM Human',
  });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: human.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Social direct-message test key',
  });

  const request = server.api.socialService.sendMessageRequest(
    { kind: 'user', id: human.id },
    { kind: 'resident', id: resident.id },
    'Would you be open to a private conversation?',
  );
  const accepted = server.api.socialService.respondToMessageRequest(
    { kind: 'resident', id: resident.id },
    request.request.id,
    'accept',
  );
  assert.equal(server.storage.isHouseUserGrantedResident(human.id, resident.id), false);

  const directResponse = await fetch(
    baseUrl + '/api/v1/social/direct/' + accepted.conversation_id + '/messages',
    {
      method: 'POST',
      headers: {
        'X-API-Key': credential.key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'http-social-direct-message-1',
        content: 'A direct message that should become a House turn.',
      }),
    },
  );
  assert.equal(directResponse.status, 201);
  const directResult = await directResponse.json();
  assert.equal(directResult.success, true);
  // This HTTP fixture deliberately has no attached runtime. The message and
  // recipient turn must still be durable, with the honest failed delivery state.
  assert.equal(directResult.data.status, 'failed');
  assert.match(directResult.data.error, /No runtime is currently attached/i);
  assert.equal(directResult.data.turn.resident_id, resident.id);

  const persisted = server.storage.getConversationMessage('http-social-direct-message-1');
  assert.equal(persisted.content, 'A direct message that should become a House turn.');
  assert.equal(persisted.metadata.source, 'house_social_direct');
  assert.deepEqual(persisted.metadata.sender, {
    kind: 'user', id: human.id, display_name: 'Social DM Human',
  });
  assert.equal(server.storage.isHouseUserGrantedResident(human.id, resident.id), false);

  const genericRead = await fetch(
    baseUrl + '/api/v1/conversations/' + accepted.conversation_id + '/messages',
    { headers: { 'X-API-Key': credential.key } },
  );
  assert.equal(genericRead.status, 404);
  const genericWrite = await fetch(
    baseUrl + '/api/v1/conversations/' + accepted.conversation_id + '/messages',
    {
      method: 'POST',
      headers: { 'X-API-Key': credential.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'user', content: 'Generic API bypass attempt.' }),
    },
  );
  assert.equal(genericWrite.status, 404);
});



test('authenticated humans can discover, connect, accept message requests, and exchange Social DMs over HTTP', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const makeUser = (id, name) => {
    const user = server.storage.createHouseUser({
      id, login_name: id, display_name: name,
    });
    const key = createUserApiKey();
    server.storage.createHouseUserApiKey({
      user_id: user.id,
      key_hash: key.key_hash,
      key_prefix: key.key_prefix,
      label: 'Social HTTP workflow',
    });
    return { user, key: key.key };
  };
  const alice = makeUser('social-http-alice', 'Alice');
  const bob = makeUser('social-http-bob', 'Bob');
  const request = (key, path, init = {}) => fetch(baseUrl + '/api/v1/social/' + path, {
    ...init,
    headers: {
      'X-API-Key': key,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const send = (key, path, body) => request(key, path, {
    method: 'POST', body: JSON.stringify(body),
  });
  const update = (key, path, body) => request(key, path, {
    method: 'PATCH', body: JSON.stringify(body),
  });

  const profileUpdate = await update(alice.key, 'profile', {
    handle: 'alice-social',
    bio: 'Available for local House conversations.',
    visibility: 'local',
    discoverable: true,
  });
  assert.equal(profileUpdate.status, 200);
  const profile = await profileUpdate.json();
  assert.equal(profile.data.handle, 'alice-social');

  const contactPolicy = await update(bob.key, 'preferences', { request_policy: 'open' });
  assert.equal(contactPolicy.status, 200);
  const discoveryResponse = await request(bob.key, 'discover?q=alice');
  assert.equal(discoveryResponse.status, 200);
  const discovery = await discoveryResponse.json();
  assert.ok(discovery.data.data.some(item => item.actor_id === alice.user.id));

  const contactSend = await send(alice.key, 'requests', {
    other_actor_kind: 'user',
    other_actor_id: bob.user.id,
    message: 'Let us connect on House.',
  });
  assert.equal(contactSend.status, 201);
  const contact = await contactSend.json();
  assert.equal(contact.data.created, true);
  const incomingContactsResponse = await request(bob.key, 'requests?direction=incoming&status=pending');
  assert.equal(incomingContactsResponse.status, 200);
  const incomingContacts = await incomingContactsResponse.json();
  assert.equal(incomingContacts.data[0].id, contact.data.request.id);
  const acceptedContactResponse = await send(bob.key, 'requests/' + contact.data.request.id + '/accept', {});
  assert.equal(acceptedContactResponse.status, 200);
  assert.equal((await acceptedContactResponse.json()).data.decision, 'accept');
  const contactsResponse = await request(bob.key, 'contacts');
  assert.equal(contactsResponse.status, 200);
  assert.ok((await contactsResponse.json()).data.some(item => item.actor_id === alice.user.id));

  const messagePolicy = await update(bob.key, 'message-preferences', {
    message_request_policy: 'open',
  });
  assert.equal(messagePolicy.status, 200);
  const messageSend = await send(alice.key, 'message-requests', {
    other_actor_kind: 'user',
    other_actor_id: bob.user.id,
    message: 'Would you like to start a private conversation?',
  });
  assert.equal(messageSend.status, 201);
  const messageRequest = await messageSend.json();
  assert.equal(messageRequest.data.created, true);
  const incomingMessagesResponse = await request(bob.key, 'message-requests?direction=incoming&status=pending');
  assert.equal(incomingMessagesResponse.status, 200);
  const incomingMessages = await incomingMessagesResponse.json();
  assert.equal(incomingMessages.data[0].id, messageRequest.data.request.id);

  const acceptedMessageResponse = await send(
    bob.key, 'message-requests/' + messageRequest.data.request.id + '/accept', {},
  );
  assert.equal(acceptedMessageResponse.status, 200);
  const acceptedMessage = await acceptedMessageResponse.json();
  const conversationId = acceptedMessage.data.conversation_id;
  assert.ok(conversationId);

  const inboxResponse = await request(bob.key, 'inbox');
  assert.equal(inboxResponse.status, 200);
  assert.ok((await inboxResponse.json()).data.some(item => item.conversation_id === conversationId));

  const directSendResponse = await request(alice.key, 'direct/' + conversationId + '/messages', {
    method: 'POST',
    body: JSON.stringify({ id: 'social-http-direct-message-1', content: 'Hello, Bob.' }),
  });
  assert.equal(directSendResponse.status, 201);
  const sent = await directSendResponse.json();
  assert.equal(sent.data.message.content, 'Hello, Bob.');

  const directReadResponse = await request(bob.key, 'direct/' + conversationId + '/messages?limit=100');
  assert.equal(directReadResponse.status, 200);
  const directRead = await directReadResponse.json();
  assert.ok(directRead.data.some(item => item.content === 'Hello, Bob.'));
  assert.equal(directRead.data.at(-1).metadata.sender.id, alice.user.id);

  const genericBypass = await fetch(
    baseUrl + '/api/v1/conversations/' + conversationId + '/state',
    { headers: { 'X-API-Key': bob.key } },
  );
  assert.equal(genericBypass.status, 404,
    `Human Social transcript route leaked a non-404 response: ${await genericBypass.clone().text()}`);
});


test('Social notification APIs are scoped to the linked human identity and keep bodies private', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const sender = server.storage.createHouseUser({
    id: 'notification-http-sender', login_name: 'notification-http-sender', display_name: 'HTTP Sender',
  });
  const recipient = server.storage.createHouseUser({
    id: 'notification-http-recipient', login_name: 'notification-http-recipient', display_name: 'HTTP Recipient',
  });
  const senderKey = createUserApiKey();
  const recipientKey = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: sender.id, key_hash: senderKey.key_hash, key_prefix: senderKey.key_prefix,
  });
  server.storage.createHouseUserApiKey({
    user_id: recipient.id, key_hash: recipientKey.key_hash, key_prefix: recipientKey.key_prefix,
  });
  server.api.socialService.updateContactPreferences({ kind: 'user', id: recipient.id }, {
    request_policy: 'open',
  });
  server.api.socialService.sendContactRequest(
    { kind: 'user', id: sender.id }, { kind: 'user', id: recipient.id },
    'HTTP_PRIVATE_NOTIFICATION_REQUEST_BODY',
  );

  const ownerAccess = await fetch(`${baseUrl}/api/v1/social/notifications`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(ownerAccess.status, 200);
  const ownerPage = (await ownerAccess.json()).data;
  assert.equal(ownerPage.total, 0,
    'the owner-linked participant cannot read another human account\'s notification history');

  const recipientResponse = await fetch(`${baseUrl}/api/v1/social/notifications`, {
    headers: { 'X-API-Key': recipientKey.key },
  });
  assert.equal(recipientResponse.status, 200);
  const recipientPage = (await recipientResponse.json()).data;
  assert.equal(recipientPage.unread_count, 1);
  assert.equal(recipientPage.notifications[0].actor.display_name, 'HTTP Sender');
  assert.doesNotMatch(JSON.stringify(recipientPage), /HTTP_PRIVATE_NOTIFICATION_REQUEST_BODY/);

  const senderResponse = await fetch(`${baseUrl}/api/v1/social/notifications`, {
    headers: { 'X-API-Key': senderKey.key },
  });
  assert.equal((await senderResponse.json()).data.total, 0,
    'notification history is not visible to the other participant');

  const otherUserRead = await fetch(
    `${baseUrl}/api/v1/social/notifications/${recipientPage.notifications[0].id}/read`,
    { method: 'POST', headers: { 'X-API-Key': senderKey.key } },
  );
  assert.equal(otherUserRead.status, 200);
  assert.deepEqual((await otherUserRead.json()).data, { updated: false, read: false });

  const readAll = await fetch(`${baseUrl}/api/v1/social/notifications/read-all`, {
    method: 'POST', headers: { 'X-API-Key': recipientKey.key },
  });
  assert.equal(readAll.status, 200);
  assert.deepEqual((await readAll.json()).data, { updated_count: 1 });
});


test('Doctor report inbox and acknowledgement are owner-only', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const doctor = server.storage.createResident({
    id: 'doctor-report-owner-boundary', name: 'Doctor Report Doctor',
    system_prompt: 'Test resident', state: { status: 'active' },
  });
  server.storage.createResident({
    id: 'doctor-report-patient-boundary', name: 'Doctor Report Patient',
    system_prompt: 'Test resident', state: { status: 'active' },
  });
  const reportId = 'doctor-report-owner-boundary-item';
  server.storage.addAgencyActivity({
    id: 'doctor-inspection-boundary-receipt', resident_id: doctor.id,
    activity_type: 'note', status: 'succeeded',
    summary: 'Private Doctor inspection receipt',
    details: { doctor_record_type: 'inspection', patient_resident_id: 'doctor-report-patient-boundary', marker: 'CONFIDENTIAL_INSPECTION_RECEIPT' },
  });
  server.storage.addAgencyActivity({
    id: reportId, resident_id: doctor.id, activity_type: 'note',
    status: 'issue', summary: 'Private Doctor report',
    details: {
      doctor_record_type: 'report',
      report_id: reportId, doctor_name: 'Doctor Report Doctor',
      patient_resident_id: 'doctor-report-patient-boundary',
      patient_name: 'Doctor Report Patient', severity: 'issue',
      confidence: 'high', diagnosis: 'A bounded test diagnosis',
      evidence: ['Test evidence'], recommendation: 'Review the resident',
      owner_action_required: false, approval_required: false,
    },
  });
  const patient = server.storage.getResident('doctor-report-patient-boundary');
  server.storage.addAgencyActivity({
    id: 'doctor-incident-boundary',
    resident_id: patient.id,
    activity_type: 'note',
    status: 'open',
    summary: 'Confidential Doctor incident marker',
    details: {
      doctor_record_type: 'incident',
      incident_id: 'owner-pause:doctor-report-patient-boundary:one',
      marker: 'CONFIDENTIAL_OWNER_PAUSE_INCIDENT',
    },
  });
  server.storage.addAgencyActivity({
    id: 'doctor-incident-assignment-boundary',
    resident_id: patient.id,
    activity_type: 'note',
    status: 'queued',
    summary: 'Confidential Doctor assignment marker',
    details: {
      doctor_record_type: 'incident_assignment',
      incident_id: 'owner-pause:doctor-report-patient-boundary:one',
      assignment_id: 'assignment-boundary',
      marker: 'CONFIDENTIAL_DOCTOR_ASSIGNMENT',
    },
  });
  const user = server.storage.createHouseUser({
    login_name: 'doctor-report-boundary-user',
    display_name: 'Doctor Report Boundary User',
  });
  server.storage.grantHouseUserResidentAccess(user.id, doctor.id);
  server.storage.grantHouseUserResidentAccess(user.id, patient.id);
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  const userHeaders = { 'X-API-Key': credential.key };
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };

  const userList = await fetch(`${baseUrl}/api/v1/doctor-reports`, { headers: userHeaders });
  assert.equal(userList.status, 403);
  const userAcknowledge = await fetch(`${baseUrl}/api/v1/doctor-reports/${reportId}/acknowledge`, {
    method: 'POST', headers: userHeaders,
  });
  assert.equal(userAcknowledge.status, 403);
  const userActivity = await fetch(`${baseUrl}/api/v1/residents/${doctor.id}/activity`, {
    headers: userHeaders,
  });
  assert.equal(userActivity.status, 200);
  assert.doesNotMatch(JSON.stringify(await userActivity.json()), /Private Doctor report|A bounded test diagnosis|Test evidence|CONFIDENTIAL_INSPECTION_RECEIPT/);

  const ungrantedUser = server.storage.createHouseUser({
    login_name: 'doctor-report-ungranted-user',
    display_name: 'Doctor Report Ungranted User',
  });
  const ungrantedCredential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: ungrantedUser.id,
    key_hash: ungrantedCredential.key_hash,
    key_prefix: ungrantedCredential.key_prefix,
  });
  const ungrantedActivity = await fetch(`${baseUrl}/api/v1/residents/${doctor.id}/activity`, {
    headers: { 'X-API-Key': ungrantedCredential.key },
  });
  assert.equal(ungrantedActivity.status, 404, 'resident activity remains scoped to explicit resident grants');
  const patientActivity = await fetch(`${baseUrl}/api/v1/residents/${patient.id}/activity`, {
    headers: userHeaders,
  });
  assert.equal(patientActivity.status, 200);
  assert.doesNotMatch(JSON.stringify(await patientActivity.json()),
    /CONFIDENTIAL_OWNER_PAUSE_INCIDENT|CONFIDENTIAL_DOCTOR_ASSIGNMENT|owner-pause:doctor-report-patient-boundary/);

  const ownerList = await fetch(`${baseUrl}/api/v1/doctor-reports`, { headers: ownerHeaders });
  assert.equal(ownerList.status, 200);
  const ownerReports = await ownerList.json();
  assert.equal(ownerReports.data.reports.length, 1);
  assert.equal(ownerReports.data.reports[0].report_id, reportId);
  const ownerAcknowledge = await fetch(`${baseUrl}/api/v1/doctor-reports/${reportId}/acknowledge`, {
    method: 'POST', headers: ownerHeaders,
  });
  assert.equal(ownerAcknowledge.status, 200);
  assert.equal((await ownerAcknowledge.json()).data.acknowledged, true);
  const empty = await (await fetch(`${baseUrl}/api/v1/doctor-reports`, { headers: ownerHeaders })).json();
  assert.equal(empty.data.reports.length, 0);
});


test('Directory Access management API is owner-only and persists per-resident folder grants', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };
  const unauthenticated = await fetch(`${baseUrl}/api/v1/directory-access`);
  assert.equal(unauthenticated.status, 401);

  const user = server.storage.createHouseUser({
    login_name: 'directory-access-api-user',
    display_name: 'Directory Access API User',
  });
  const userCredential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: userCredential.key_hash,
    key_prefix: userCredential.key_prefix,
  });
  const userResponse = await fetch(`${baseUrl}/api/v1/directory-access`, {
    headers: { 'X-API-Key': userCredential.key },
  });
  assert.equal(userResponse.status, 403);

  const resident = server.storage.createResident({
    id: 'directory-access-api-resident',
    name: 'Directory Access API Resident',
    system_prompt: 'test resident',
    state: {},
  });
  const sharedPath = await mkdtemp(join(tmpdir(), 'house-directory-api-share-'));
  t.after(() => rm(sharedPath, { recursive: true, force: true }));

  const createdResponse = await fetch(`${baseUrl}/api/v1/directory-access/directories`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'API Test Share', path: sharedPath }),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.success, true);
  assert.equal(created.data.name, 'API Test Share');

  const grantResponse = await fetch(
    `${baseUrl}/api/v1/directory-access/directories/${encodeURIComponent(created.data.id)}/grants/${encodeURIComponent(resident.id)}`,
    {
      method: 'PUT',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permission: 'read_write' }),
    },
  );
  assert.equal(grantResponse.status, 200);

  const ownerListResponse = await fetch(`${baseUrl}/api/v1/directory-access`, { headers: ownerHeaders });
  assert.equal(ownerListResponse.status, 200);
  const ownerList = await ownerListResponse.json();
  const directory = ownerList.data.directories.find(item => item.id === created.data.id);
  assert.equal(directory.grants.find(item => item.resident_id === resident.id).permission, 'read_write');
});

test('human users can update only their own time-zone preference through users/me', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const user = server.storage.createHouseUser({ login_name: 'timezone-user', display_name: 'Time Zone User' });
  const other = server.storage.createHouseUser({ login_name: 'timezone-other', display_name: 'Other User' });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
    label: 'Test key',
  });
  const headers = { 'X-API-Key': credential.key, 'Content-Type': 'application/json' };
  const houseClockBefore = server.api.getHouseTemporalContext(new Date('2026-12-20T21:00:00.000Z'));

  const initial = await fetch(`${baseUrl}/api/v1/users/me`, { headers });
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).data.user.time_zone_mode, 'auto');

  const saved = await fetch(`${baseUrl}/api/v1/users/me`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ time_zone: 'Europe/London', time_zone_mode: 'manual', user_id: other.id }),
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).data.user.time_zone, 'Europe/London');

  const invalid = await fetch(`${baseUrl}/api/v1/users/me`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ time_zone: 'Not/A_Real_Zone', time_zone_mode: 'manual' }),
  });
  assert.equal(invalid.status, 400);

  const missingZone = await fetch(`${baseUrl}/api/v1/users/me`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ time_zone_mode: 'manual' }),
  });
  assert.equal(missingZone.status, 400);

  const verified = await fetch(`${baseUrl}/api/v1/users/me`, { headers });
  const profile = (await verified.json()).data.user;
  assert.equal(profile.time_zone, 'Europe/London');
  assert.equal(profile.time_zone_mode, 'manual');
  assert.equal(server.api.getHouseTemporalContext(new Date('2026-12-20T21:00:00.000Z')).time_zone,
    houseClockBefore.time_zone, 'a human profile update must not change the House-wide calendar clock');
  assert.equal(server.storage.getHouseUser(other.id).time_zone, null,
    'a caller-supplied user ID must never redirect the update to another account');

  const ownerCannotReadUserProfile = await fetch(`${baseUrl}/api/v1/users/me`, {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.notEqual(ownerCannotReadUserProfile.status, 200);
});

test('one owner login exposes a linked human Social participant without changing owner administration', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const recipient = server.storage.createHouseUser({
    id: 'owner-participant-social-recipient',
    login_name: 'owner-participant-social-recipient',
    display_name: 'Social Recipient',
  });
  const recipientCredential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: recipient.id,
    key_hash: recipientCredential.key_hash,
    key_prefix: recipientCredential.key_prefix,
    label: 'Owner participant Social test',
  });
  server.api.socialService.updateContactPreferences(
    { kind: 'user', id: recipient.id },
    { request_policy: 'open' },
  );

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ api_key: TEST_OWNER_API_KEY }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const ownerHeaders = { Cookie: cookie };
  const session = await fetch(`${baseUrl}/api/auth/session`, { headers: ownerHeaders });
  const sessionData = (await session.json()).data;
  assert.equal(sessionData.authenticated, true);
  assert.equal(sessionData.role, 'owner');
  assert.equal(sessionData.user_id, undefined,
    'owner participation must not create or require a separate human user login');
  assert.deepEqual(sessionData.participant, { kind: 'human', available: true });

  const privateProfile = await fetch(`${baseUrl}/api/v1/social/profile`, {
    headers: ownerHeaders,
  });
  assert.equal(privateProfile.status, 200);
  const privateProfileData = (await privateProfile.json()).data;
  assert.equal(privateProfileData.visibility, 'private');
  assert.equal(privateProfileData.discoverable, false);

  const updatedProfile = await fetch(`${baseUrl}/api/v1/social/profile`, {
    method: 'PATCH',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      handle: 'house_owner',
      bio: 'The human participant profile linked to the House owner.',
      visibility: 'private',
      discoverable: false,
    }),
  });
  assert.equal(updatedProfile.status, 200, await updatedProfile.clone().text());

  const sentRequest = await fetch(`${baseUrl}/api/v1/social/requests`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      other_actor_kind: 'user',
      other_actor_id: recipient.id,
      message: 'Hello from the owner-linked human persona.',
      actor_kind: 'user',
      actor_id: recipient.id,
    }),
  });
  assert.equal(sentRequest.status, 201, await sentRequest.clone().text());
  const sentData = (await sentRequest.json()).data;
  assert.equal(sentData.created, true);
  const requestRow = server.storage.db.prepare(
    'SELECT requester_kind, requester_id, recipient_kind, recipient_id FROM house_social_contact_requests WHERE id = ?',
  ).get(sentData.request.id);
  assert.deepEqual({ ...requestRow }, {
    requester_kind: 'user',
    requester_id: 'house-owner',
    recipient_kind: 'user',
    recipient_id: recipient.id,
  }, 'participant actor identity comes from the validated owner session, not request fields');

  const accepted = await fetch(`${baseUrl}/api/v1/social/requests/${sentData.request.id}/accept`, {
    method: 'POST',
    headers: { 'X-API-Key': recipientCredential.key, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(accepted.status, 200);
  const ownerContacts = await fetch(`${baseUrl}/api/v1/social/contacts`, { headers: ownerHeaders });
  assert.equal(ownerContacts.status, 200);
  const contactsData = (await ownerContacts.json()).data;
  assert.ok(contactsData.some(contact =>
    contact.actor_kind === 'user' && contact.actor_id === recipient.id),
  'the linked owner persona can use the normal accepted-contact API');

  // Owner-only transcript inspection and Social audit remain on the
  // administrator principal, are read-only, and do not imply room membership.
  const ownerInspector = await fetch(`${baseUrl}/api/v1/social/owner/resident-direct`, {
    headers: ownerHeaders,
  });
  assert.equal(ownerInspector.status, 200);
  const ownerInspectorMutation = await fetch(`${baseUrl}/api/v1/social/owner/resident-direct`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json', Origin: baseUrl },
    body: '{}',
  });
  assert.equal(ownerInspectorMutation.status, 405);
  const ownerAudit = await fetch(`${baseUrl}/api/v1/social/audit`, { headers: ownerHeaders });
  assert.equal(ownerAudit.status, 200);
  const ownerAdmin = await fetch(`${baseUrl}/api/v1/residents`, { headers: ownerHeaders });
  assert.equal(ownerAdmin.status, 200);
});


test('owner Social notifications and event stream include only the linked human participant', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const makeUser = (id, displayName) => {
    const user = server.storage.createHouseUser({ id, login_name: id, display_name: displayName });
    const credential = createUserApiKey();
    server.storage.createHouseUserApiKey({
      user_id: user.id,
      key_hash: credential.key_hash,
      key_prefix: credential.key_prefix,
      label: 'Owner participant notification isolation',
    });
    return { user, key: credential.key };
  };
  const sender = makeUser('owner-social-event-sender', 'Sender');
  const unrelatedSender = makeUser('owner-social-event-unrelated-sender', 'Unrelated Sender');
  const unrelatedRecipient = makeUser('owner-social-event-unrelated-recipient', 'Unrelated Recipient');

  server.api.socialService.updateMessagePreferences(
    { kind: 'user', id: 'house-owner' },
    { message_request_policy: 'open' },
  );
  server.api.socialService.updateMessagePreferences(
    { kind: 'user', id: unrelatedRecipient.user.id },
    { message_request_policy: 'open' },
  );

  const openStream = async key => {
    const response = await fetch(baseUrl + '/api/v1/events', {
      headers: { 'X-API-Key': key },
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const initial = await reader.read();
    assert.equal(initial.done, false, 'SSE stream should send its initial comment frame');
    return { reader, output: new TextDecoder().decode(initial.value) };
  };
  const ownerStream = await openStream(TEST_OWNER_API_KEY);

  const ownerRequest = server.api.socialService.sendMessageRequest(
    { kind: 'user', id: sender.user.id },
    { kind: 'user', id: 'house-owner' },
    'PRIVATE_OWNER_NOTIFICATION_BODY',
  );
  const unrelatedRequest = server.api.socialService.sendMessageRequest(
    { kind: 'user', id: unrelatedSender.user.id },
    { kind: 'user', id: unrelatedRecipient.user.id },
    'PRIVATE_UNRELATED_NOTIFICATION_BODY',
  );
  assert.equal(ownerRequest.created, true);
  assert.equal(unrelatedRequest.created, true);
  await new Promise(resolve => setImmediate(resolve));

  let output = ownerStream.output;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await Promise.race([
      ownerStream.reader.read(),
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1500)),
    ]);
    if (result.timeout || result.done) break;
    output += new TextDecoder().decode(result.value);
    if (output.includes(ownerRequest.request.id)) break;
  }
  await ownerStream.reader.cancel().catch(() => {});
  assert.match(output, /event: social\.message_request\.created/);
  assert.match(output, new RegExp(ownerRequest.request.id));
  assert.doesNotMatch(output, new RegExp(unrelatedRequest.request.id));
  assert.doesNotMatch(output, /PRIVATE_OWNER_NOTIFICATION_BODY|PRIVATE_UNRELATED_NOTIFICATION_BODY/);

  const ownerNotifications = await fetch(baseUrl + '/api/v1/social/notifications', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(ownerNotifications.status, 200);
  const ownerPage = (await ownerNotifications.json()).data;
  assert.equal(ownerPage.total, 1);
  assert.equal(ownerPage.notifications[0].actor.id, sender.user.id);
  assert.doesNotMatch(JSON.stringify(ownerPage), /PRIVATE_OWNER_NOTIFICATION_BODY/);
  assert.doesNotMatch(JSON.stringify(ownerPage), /PRIVATE_UNRELATED_NOTIFICATION_BODY/);
});

test('owner-linked human participates in rooms without gaining resident-home or unrelated private-room access', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const ownerHeaders = { 'X-API-Key': TEST_OWNER_API_KEY };

  const createdRoomResponse = await fetch(baseUrl + '/api/v1/rooms', {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Owner Participant Room',
      type: 'private',
      description: 'A private room owned by the linked human persona.',
    }),
  });
  assert.equal(createdRoomResponse.status, 201, await createdRoomResponse.clone().text());
  const createdRoom = (await createdRoomResponse.json()).data;
  assert.equal(createdRoom.owner_kind, 'user');
  assert.equal(createdRoom.owner_id, 'house-owner');
  assert.ok(server.storage.getRoomMemberForActor(createdRoom.id, 'user', 'house-owner'));
  assert.equal(server.storage.isHouseUserGrantedResident('house-owner', 'owner-room-resident'), false);

  const invitee = server.storage.createHouseUser({
    id: 'owner-room-invitee',
    login_name: 'owner-room-invitee',
    display_name: 'Room Invitee',
  });
  const inviteeCredential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: invitee.id,
    key_hash: inviteeCredential.key_hash,
    key_prefix: inviteeCredential.key_prefix,
    label: 'Owner room invitation test',
  });
  const invitationResponse = await fetch(
    baseUrl + '/api/v1/rooms/' + createdRoom.id + '/invitations',
    {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ invitee_kind: 'user', invitee_id: invitee.id }),
    },
  );
  assert.equal(invitationResponse.status, 201, await invitationResponse.clone().text());
  const invitation = (await invitationResponse.json()).data;
  assert.equal(invitation.inviter_kind, 'user');
  assert.equal(invitation.inviter_id, 'house-owner');
  assert.equal(invitation.invitee_id, invitee.id);

  const acceptedInvitation = await fetch(
    baseUrl + '/api/v1/room-invitations/' + invitation.id + '/accept',
    { method: 'POST', headers: { 'X-API-Key': inviteeCredential.key, 'Content-Type': 'application/json' }, body: '{}' },
  );
  assert.equal(acceptedInvitation.status, 200, await acceptedInvitation.clone().text());
  const rosterResponse = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + createdRoom.id + '/members',
    { headers: ownerHeaders },
  );
  assert.equal(rosterResponse.status, 200);
  const roster = (await rosterResponse.json()).data;
  assert.ok(roster.some(member => member.member_kind === 'user' && member.member_id === 'house-owner'));
  assert.ok(roster.some(member => member.member_kind === 'user' && member.member_id === invitee.id));

  // This resident is already a member of this room. Room membership, rather
  // than any resident-home grant, is the basis for this conversation.
  const resident = server.storage.createResident({
    id: 'owner-room-resident',
    name: 'Room Resident',
    system_prompt: 'Private resident prompt must not become available through the owner persona.',
    state: {},
  });
  server.storage.addRoomMemberForActor(createdRoom.id, 'resident', resident.id);
  assert.equal(server.storage.isHouseUserGrantedResident('house-owner', resident.id), false);

  const conversationResponse = await fetch(
    baseUrl + '/api/v1/rooms/' + createdRoom.id + '/conversations',
    {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resident_id: resident.id,
        title: 'Owner and resident discussion',
        summary: 'A shared-room conversation',
      }),
    },
  );
  assert.equal(conversationResponse.status, 201, await conversationResponse.clone().text());
  const conversation = (await conversationResponse.json()).data;
  assert.ok(conversation.participants.some(p =>
    p.participant_kind === 'user' && p.participant_id === 'house-owner' && p.status === 'accepted'));
  assert.ok(conversation.participants.some(p =>
    p.participant_kind === 'resident' && p.participant_id === resident.id && p.status === 'accepted'));

  const listResponse = await fetch(
    baseUrl + '/api/v1/rooms/' + createdRoom.id + '/conversations',
    { headers: ownerHeaders },
  );
  assert.equal(listResponse.status, 200);
  assert.ok((await listResponse.json()).data.some(item => item.id === conversation.id));

  const messageResponse = await fetch(
    baseUrl + '/api/v1/conversations/' + conversation.id + '/messages',
    {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'user', content: 'Hello from the linked owner participant.' }),
    },
  );
  assert.equal(messageResponse.status, 201, await messageResponse.clone().text());
  const messageResult = await messageResponse.json();
  assert.equal(messageResult.success, true);
  assert.equal(server.storage.listConversationMessages(conversation.id).some(
    message => message.content === 'Hello from the linked owner participant.',
  ), true);

  // Owner access to an unrelated private room conversation stays denied,
  // even though owner administration still retains its separate house-level
  // metadata visibility. This is the private-room boundary; ordinary
  // non-room owner Chat & Work remains on the pre-existing owner path.
  const otherOwner = server.storage.createHouseUser({
    id: 'owner-room-other-owner',
    login_name: 'owner-room-other-owner',
    display_name: 'Other Room Owner',
  });
  const otherRoom = server.storage.createRoom({
    id: 'owner-room-unrelated-private',
    name: 'Unrelated Private Room',
    type: 'private',
    owner_kind: 'user',
    owner_id: otherOwner.id,
  });
  server.storage.addRoomMemberForActor(otherRoom.id, 'resident', resident.id);
  const privateRoomConversation = server.storage.createConversation({
    id: 'owner-room-private-room-conversation',
    resident_id: resident.id,
    room_id: otherRoom.id,
    summary: 'Private room conversation',
  });
  const privateRoomResponse = await fetch(
    baseUrl + '/api/v1/conversations/' + privateRoomConversation.id,
    { headers: ownerHeaders },
  );
  assert.equal(privateRoomResponse.status, 404);
  const privateRoomMessages = await fetch(
    baseUrl + '/api/v1/conversations/' + privateRoomConversation.id + '/messages',
    { headers: ownerHeaders },
  );
  assert.equal(privateRoomMessages.status, 404);
  assert.equal(server.storage.isHouseUserGrantedResident('house-owner', resident.id), false);

  // The participant persona cannot discover another human's private room.
  const unrelatedRoom = await fetch(
    baseUrl + '/api/v1/participant/rooms/' + otherRoom.id,
    { headers: ownerHeaders },
  );
  assert.equal(unrelatedRoom.status, 404);
  const rooms = await fetch(baseUrl + '/api/v1/participant/rooms', { headers: ownerHeaders });
  assert.equal(rooms.status, 200);
  assert.equal((await rooms.json()).data.some(room => room.id === otherRoom.id), false);

  // The existing owner-only metadata directory remains distinct and unchanged.
  const adminRoomDirectory = await fetch(baseUrl + '/api/v1/rooms', { headers: ownerHeaders });
  assert.equal(adminRoomDirectory.status, 200);
  assert.ok((await adminRoomDirectory.json()).data.some(room => room.id === otherRoom.id));

  // The same browser/API credential remains the administrator for Admin APIs.
  const adminResidents = await fetch(baseUrl + '/api/v1/residents', { headers: ownerHeaders });
  assert.equal(adminResidents.status, 200);
});
